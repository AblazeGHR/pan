"""Structured AttachmentRef/parts contract tests (no protected service ports)."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from packages.core import session as _sess  # noqa: E402
from packages.core.attachment_projection import (  # noqa: E402
    AttachmentProjectionError,
    project_message_parts,
)
import packages.web.server as srv  # noqa: E402


def _setup(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(srv, "ATTACHMENTS_DIR", tmp_path / "attachments")
    _sess._cache.clear()
    first = _sess.Session(id="ses_parts_a", name="A", workdir=str(tmp_path))
    second = _sess.Session(id="ses_parts_b", name="B", workdir=str(tmp_path))
    _sess._cache[first.id] = first
    _sess._cache[second.id] = second
    return first, second


async def _noop_save_async(_session):
    return None


def test_structured_parts_canonicalize_and_preserve_queue_shape(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(_sess, "save_async", _noop_save_async)
    monkeypatch.setattr(srv.worker, "_schedule_session_recovery", lambda _sid: None)
    target = srv._attachment_session_dir(first.id)
    target.mkdir(parents=True)
    stored = target / "upload_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt"
    stored.write_text("body", encoding="utf-8")
    srv._register_attachment(first.id, stored.name, {
        "source": "upload", "displayName": "真实名称.txt", "storageFilename": stored.name,
        "path": str(stored), "size": 4, "mimeType": "text/plain",
    })

    result = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "text": "client text must not win",
        "parts": [
            {"type": "text", "text": "前置 "},
            {"type": "attachment", "attachmentId": stored.name,
             "displayName": "伪造名称.txt", "href": "C:/client/path.txt"},
            {"type": "text", "text": " 后置"},
        ],
        "clientMessageId": "parts-1",
    }))
    assert result["ok"] is True
    item = first.queue_pending[0]
    assert item["parts"][1]["attachmentId"] == stored.name
    assert item["parts"][1]["displayName"] == "真实名称.txt"
    assert item["text"] == (
        f"前置 [真实名称.txt](/api/attachments/{stored.name}?session_id={first.id}) 后置"
    )
    assert result["item"]["parts"][1] == {
        key: value for key, value in item["parts"][1].items() if key != "__serverPath"
    }
    assert "__serverPath" not in result["item"]["parts"][1]


def test_structured_parts_reject_cross_session_stale_and_incomplete(monkeypatch, tmp_path):
    first, second = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(_sess, "save_async", _noop_save_async)
    monkeypatch.setattr(srv.worker, "_schedule_session_recovery", lambda _sid: None)
    second_dir = srv._attachment_session_dir(second.id)
    second_dir.mkdir(parents=True)
    foreign = second_dir / "upload_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.txt"
    foreign.write_text("foreign", encoding="utf-8")
    srv._register_attachment(second.id, foreign.name, {
        "source": "upload", "displayName": "foreign.txt", "storageFilename": foreign.name,
        "path": str(foreign), "size": 7,
    })

    # A structured part is a pending chip/inline node: it never adopts another
    # Session's upload (DEC-002).  The rejected request must not enqueue, must
    # not write a target-side registry receipt and must not copy the bytes.
    cross = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "parts": [{"type": "attachment", "attachmentId": foreign.name}],
    }))
    assert cross == {"ok": False, "error": {
        "code": "attachment_session_mismatch",
        "message": "Attachment belongs to another session",
    }}
    assert first.queue_pending == []
    assert foreign.name not in srv._read_attachment_registry(first.id)
    assert not (srv._attachment_session_dir(first.id) / foreign.name).exists()

    incomplete = "att_" + "c" * 32
    srv._register_attachment(first.id, incomplete, {
        "source": "server_file", "displayName": "pending.txt",
        "path": str(tmp_path / "pending.txt"), "completed": False,
    })
    pending = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "parts": [{"type": "attachment", "attachmentId": incomplete}],
    }))
    assert pending["error"]["code"] == "attachment_incomplete"

    stale = "att_" + "d" * 32
    srv._register_attachment(first.id, stale, {
        "source": "server_file", "displayName": "gone.txt",
        "path": str(tmp_path / "gone.txt"),
    })
    missing = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "parts": [{"type": "attachment", "attachmentId": stale}],
    }))
    assert missing["error"]["code"] == "attachment_not_found"


def test_server_file_registration_rejects_directory(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    directory = tmp_path / "directory"
    directory.mkdir()
    with pytest.raises(HTTPException) as error:
        asyncio.run(srv.register_server_file_attachment(first.id, {"path": str(directory)}))
    assert error.value.status_code == 400
    assert "Directories" in str(error.value.detail)


def test_worker_projection_uses_canonical_path_and_never_api_href(tmp_path):
    target = tmp_path / "real file.txt"
    target.write_text("body", encoding="utf-8")
    projected = project_message_parts([
        {"type": "text", "text": "请读取 "},
        {
            "type": "attachment",
            "displayName": "client-name.txt",
            "href": "/api/fs/read?path=C%3A%2Fclient%2Ffake.txt&download=1",
            "__serverPath": str(target),
        },
    ], "fallback")
    assert projected == f'请读取 @"{target.resolve()}"'
    assert "/api/" not in projected
    with pytest.raises(AttachmentProjectionError):
        project_message_parts([{
            "type": "attachment", "displayName": "gone.txt",
            "__serverPath": str(tmp_path / "gone.txt"),
        }], "fallback")


def test_cross_session_server_reference_is_imported_without_copying_bytes(monkeypatch, tmp_path):
    """DEC-002: an editor/正文 server-file reference stays reusable across Sessions."""
    first, second = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(_sess, "save_async", _noop_save_async)
    monkeypatch.setattr(srv.worker, "_schedule_session_recovery", lambda _sid: None)
    source = tmp_path / "source.md"
    source.write_text("source", encoding="utf-8")
    attachment_id = "att_" + "e" * 32
    srv._register_attachment(first.id, attachment_id, {
        "source": "server_file", "displayName": "source.md", "path": str(source),
        "size": source.stat().st_size, "mimeType": "text/markdown",
    })

    result = asyncio.run(srv.api_session_queue_enqueue(second.id, {
        "text": "ignored",
        "parts": [{"type": "attachment", "attachmentId": attachment_id}],
    }))

    assert result["ok"] is True
    part = second.queue_pending[0]["parts"][0]
    # Only a server-file reference keeps the cross-Session reuse path.
    assert part["source"] == "server_file"
    assert part["__serverPath"] == str(source.resolve())
    assert not (srv._attachment_session_dir(second.id) / source.name).exists()
    assert second.queue_pending[0]["text"] == (
        f"[source.md](/api/attachments/ref/{attachment_id}?session_id={first.id})"
    )


def test_legacy_markdown_attachment_is_upgraded_for_worker_projection(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(_sess, "save_async", _noop_save_async)
    # A real recovery spawn would launch a subprocess whose Windows Proactor
    # waiter cannot observe cancellation, so the test loop would never close.
    # Sibling tests in this file stub the same hook for that reason.
    monkeypatch.setattr(srv.worker, "_schedule_session_recovery", lambda _sid: None)
    source = tmp_path / "legacy file.md"
    source.write_text("legacy", encoding="utf-8")
    href = srv._fs_download_href(first.id, str(source))

    result = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "text": f"请读取 [旧链接]({href})",
    }))

    assert result["ok"] is True
    item = first.queue_pending[0]
    assert item["parts"][0] == {"type": "text", "text": "请读取 "}
    assert item["parts"][1]["type"] == "attachment"
    assert item["parts"][1]["__serverPath"] == str(source.resolve())
    assert "/api/fs/read" not in item["text"]


def test_unknown_cross_session_reference_is_rejected(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(_sess, "save_async", _noop_save_async)
    result = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "parts": [{"type": "attachment", "attachmentId": "att_" + "0" * 32}],
    }))
    assert result["ok"] is False
    assert result["error"]["code"] == "attachment_not_found"


def test_queue_edit_updates_plain_composer_parts_and_delivery(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(_sess, "save_async", _noop_save_async)
    monkeypatch.setattr(srv.worker, "_schedule_session_recovery", lambda _sid: None)
    result = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "parts": [{"type": "text", "text": "original"}],
    }))
    item_id = result["item"]["id"]
    edit_token = "attachment-edit-token"
    locked = asyncio.run(srv.api_session_queue_edit_lock(first.id, item_id, {
        "editToken": edit_token, "expectedRevision": 1,
    }))
    assert locked["ok"] is True
    edited = asyncio.run(srv.api_session_queue_update(first.id, item_id, {
        "text": "edited", "expectedRevision": 1, "editToken": edit_token,
    }))
    assert edited["ok"] is True
    assert edited["item"]["text"] == "edited"
    target = next(item for item in first.queue_pending if item["id"] == item_id)
    assert target["parts"] == [{"type": "text", "text": "edited"}]
    assert srv.worker.project_message_parts(target["parts"], target["text"]) == "edited"
    assert first.queue_delivery_ledger[item_id]["parts"] == target["parts"]


def test_queue_edit_cannot_make_text_disagree_with_parts(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    monkeypatch.setattr(_sess, "save_async", _noop_save_async)
    monkeypatch.setattr(srv.worker, "_schedule_session_recovery", lambda _sid: None)
    # Keep the path construction explicit on Windows; this test is intended
    # to cover only the queue contract.
    stored = srv._attachment_session_dir(first.id) / ("upload_" + "f" * 32 + ".txt")
    stored.parent.mkdir(parents=True)
    stored.write_text("body", encoding="utf-8")
    srv._register_attachment(first.id, stored.name, {
        "source": "upload", "displayName": "file.txt", "storageFilename": stored.name,
        "path": str(stored), "size": 4, "mimeType": "text/plain",
    })
    result = asyncio.run(srv.api_session_queue_enqueue(first.id, {
        "parts": [{"type": "attachment", "attachmentId": stored.name}],
    }))
    item_id = result["item"]["id"]
    edit_token = "attachment-conflict-token"
    locked = asyncio.run(srv.api_session_queue_edit_lock(first.id, item_id, {
        "editToken": edit_token, "expectedRevision": 1,
    }))
    assert locked["ok"] is True
    before = json.loads(json.dumps(first.queue_pending))
    conflict = asyncio.run(srv.api_session_queue_update(first.id, item_id, {
        "text": "different", "expectedRevision": 1, "editToken": edit_token,
    }))
    assert conflict["ok"] is False
    # The current structured editor returns the full JSON template. Plain text
    # is invalid input, not a competing canonical-text field in the old API.
    assert locked["bodyFormat"] == "parts"
    assert conflict["error"]["code"] == "invalid_queue_body"
    assert first.queue_pending == before
    assert srv.worker.queue_item_edit_locked(first, item_id) is True

    edited_parts = json.loads(locked["text"])
    attachment_before = next(part for part in edited_parts if part["type"] == "attachment")
    forged = json.loads(locked["text"])
    next(part for part in forged if part["type"] == "attachment")["attachmentId"] = "foreign"
    refused = asyncio.run(srv.api_session_queue_update(first.id, item_id, {
        "text": json.dumps(forged), "expectedRevision": 1, "editToken": edit_token,
    }))
    assert refused["error"]["code"] == "invalid_queue_body"
    assert first.queue_pending == before

    edited_parts[0]["text"] = "prefix "
    accepted = asyncio.run(srv.api_session_queue_update(first.id, item_id, {
        "text": json.dumps(edited_parts), "expectedRevision": 1, "editToken": edit_token,
    }))
    assert accepted["ok"] is True
    after_attachment = next(part for part in first.queue_pending[0]["parts"]
                            if part["type"] == "attachment")
    assert {key: value for key, value in after_attachment.items()
            if key != "__serverPath"} == attachment_before
    assert first.queue_pending[0]["text"].startswith("prefix ")


def test_history_projects_existing_local_link_to_opaque_editor_reference(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    source = tmp_path / "docs" / "readme.md"
    source.parent.mkdir()
    source.write_text("one\ntwo\nthree\nfour", encoding="utf-8")
    projected = srv._api_history(first.id, [{
        "role": "assistant",
        "content": "See [readme](docs/readme.md#L2-L3) and [web](https://example.test)",
    }])
    content = projected[0]["content"]
    assert "/api/attachments/editor/att_" in content
    assert "#L2-L3" in content
    assert "docs/readme.md" not in content
    assert "https://example.test" in content


def test_live_result_and_stream_projection_match_history_projection(monkeypatch, tmp_path):
    first, _second = _setup(tmp_path, monkeypatch)
    source = tmp_path / "docs" / "live.md"
    source.parent.mkdir()
    source.write_text("one\ntwo\nthree", encoding="utf-8")
    content = "See [live](docs/live.md#L2-L3) and [web](https://example.test)"

    stream = srv._project_worker_event({
        "type": "worker.stream",
        "sessionId": first.id,
        "event": {"type": "assistant", "message": {"content": content}},
    })
    stream_content = stream["event"]["message"]["content"]
    result = srv._project_worker_event({
        "type": "worker.result",
        "sessionId": first.id,
        "result": content,
    })

    for projected in (stream_content, result["result"]):
        assert "/api/attachments/editor/att_" in projected
        assert "docs/live.md" not in projected
        assert "https://example.test" in projected

    first.history.append({"role": "assistant", "content": content})
    first.last_result = {"status": "done", "result": content}
    api = srv._session_to_api(first)
    assert "/api/attachments/editor/att_" in api["lastResult"]["result"]
    # Summary previews are deliberately raw/bounded. Attachment/editor
    # projection remains limited to history/full-result views because summary
    # GET must not touch the registry or stat local paths.
    assert srv._session_summary(first)["lastMessage"] == content
    assert "/api/attachments/editor/att_" not in srv._session_summary(first)["lastMessage"]


def test_editor_projection_does_not_resolve_unrelated_registry_paths(monkeypatch, tmp_path):
    first, _ = _setup(tmp_path, monkeypatch)
    source = tmp_path / "live.md"
    source.write_text("body", encoding="utf-8")
    canonical = str(source.resolve())
    registry = {
        f"att_{index:032x}": {
            "source": "server_file", "path": str(tmp_path / f"missing-{index}.md"),
            "line": None, "endLine": None, "completed": True,
        } for index in range(1000)
    }
    identity = "att_" + "f" * 32
    registry[identity] = {"source": "server_file", "path": canonical,
                          "line": None, "endLine": None, "completed": True}
    monkeypatch.setattr(srv, "_read_attachment_registry", lambda _sid: registry)
    original = Path.resolve
    resolved = []

    def resolve(path, *args, **kwargs):
        resolved.append(str(path))
        assert "missing-" not in str(path), "unrelated registry path touched"
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", resolve)
    assert srv._editor_reference_id(first.id, canonical, None, None) == identity
    assert resolved == [canonical]


def test_repeated_live_links_resolve_once_per_content(monkeypatch, tmp_path):
    first, _ = _setup(tmp_path, monkeypatch)
    source = tmp_path / "repeat.md"
    source.write_text("body", encoding="utf-8")
    original = srv._resolve_attachment_source_path
    calls = []

    def resolve(sid, path):
        calls.append(path)
        return original(sid, path)

    monkeypatch.setattr(srv, "_resolve_attachment_source_path", resolve)
    content = " ".join(f"[label-{i}](repeat.md)" for i in range(100))
    result = srv._project_editor_links(first.id, content)
    assert calls == ["repeat.md"]
    assert result.count("/api/attachments/editor/att_") == 100
    assert "label-99" in result
    assert len(srv._read_attachment_registry(first.id)) == 1


def test_live_link_projection_keeps_event_loop_responsive(monkeypatch):
    main_thread = threading.get_ident()
    threads = []

    def project(data):
        threads.append(threading.get_ident())
        time.sleep(0.1)  # Model a slow filesystem path without touching one.
        return data

    monkeypatch.setattr(srv, "_project_worker_event", project)
    monkeypatch.setattr(srv, "_attach_session_summary_patch", lambda data: data)
    monkeypatch.setattr(srv, "ws_clients", set())
    monkeypatch.setattr(srv, "agent_clients", set())

    async def scenario():
        task = asyncio.create_task(srv.broadcast({
            "type": "worker.stream", "sessionId": "with-link",
            "event": {"type": "assistant", "content": "[file](test.md)"},
        }))
        await asyncio.sleep(0.02)
        try:
            assert not task.done(), "projection blocked the event loop"
            assert (await srv.health())["status"] == "ok"
        finally:
            await task

    asyncio.run(scenario())
    assert threads and all(thread != main_thread for thread in threads)


def test_plain_worker_delta_bypasses_saturated_link_projection(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    release = threading.Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        occupied = pool.submit(release.wait)
        monkeypatch.setattr(srv, "_LINK_PROJECTION_EXECUTOR", pool)
        monkeypatch.setattr(srv, "ws_clients", set())
        monkeypatch.setattr(srv, "agent_clients", set())

        async def scenario():
            await asyncio.wait_for(srv.broadcast({
                "type": "worker.stream", "sessionId": "plain",
                "event": {"type": "content.part", "delta": True,
                          "stream_text": "plain text", "part": {"type": "text", "text": "text"}},
            }), timeout=0.5)
            assert not occupied.done()

        try:
            asyncio.run(scenario())
        finally:
            release.set()


def test_concurrent_editor_projections_reuse_one_reference(monkeypatch, tmp_path):
    first, _ = _setup(tmp_path, monkeypatch)
    source = tmp_path / "concurrent.md"
    source.write_text("body", encoding="utf-8")

    async def scenario():
        return await asyncio.gather(*[
            asyncio.to_thread(srv._project_editor_links, first.id,
                              "[file](concurrent.md#L1)") for _ in range(8)
        ])

    results = asyncio.run(scenario())
    assert len(set(results)) == 1
    assert len(srv._read_attachment_registry(first.id)) == 1


def test_attachment_source_rejects_relative_workdir_escape(tmp_path):
    session = _sess.Session(id="ses_escape", name="Escape", workdir=str(tmp_path / "work"))
    session.workdir and Path(session.workdir).mkdir()
    _sess._cache[session.id] = session
    with pytest.raises(ValueError, match="escapes"):
        srv._resolve_attachment_source_path(session.id, "..\\outside.txt")


def test_editor_destination_parser_covers_paths_ranges_and_external_urls():
    assert srv._parse_editor_destination("docs/My%20File.md#L2-L4") == (
        "docs/My File.md", 2, 4,
    )
    assert srv._parse_editor_destination("C:%5Cwork%5Creadme.md:7") == (
        "C:/work/readme.md", 7, None,
    )
    assert srv._parse_editor_destination("/D:/work/readme.md#L3") == (
        "D:/work/readme.md", 3, None,
    )
    assert srv._parse_editor_destination("file://server/share/readme.md#L5") == (
        "//server/share/readme.md", 5, None,
    )
    assert srv._parse_editor_destination("https://example.test/readme.md#L5") is None
    assert srv._parse_editor_destination("http://example.test/readme.md") is None


def test_text_fallback_cannot_use_a_foreign_session_attachment_link(monkeypatch, tmp_path):
    first, second = _setup(tmp_path, monkeypatch)
    source = tmp_path / "source.md"
    source.write_text("source", encoding="utf-8")
    attachment_id = "att_" + "1" * 32
    srv._register_attachment(first.id, attachment_id, {
        "source": "server_file", "displayName": "source.md", "path": str(source),
        "size": source.stat().st_size, "mimeType": "text/markdown",
    })
    foreign_href = f"/api/attachments/editor/{attachment_id}?session_id={first.id}#L1"
    assert srv._attachment_reference_error(second.id, foreign_href) == {
        "code": "attachment_session_mismatch",
        "message": "Attachment belongs to another session",
    }

def test_raw_body_survives_history_and_live_projection(monkeypatch, tmp_path):
    first, _ = _setup(tmp_path, monkeypatch)
    (tmp_path / 'raw.md').write_text('file', encoding='utf-8')
    raw = '```html\n<b>literal</b>\n```\n[local](raw.md) [web](https://example.test/x)'
    history = srv._api_history(first.id, [{'role': 'assistant', 'content': raw}])
    assert history[0]['rawContent'] == raw
    assert '/api/attachments/editor/' in history[0]['content']
    stream = srv._project_worker_event({'type': 'worker.stream', 'sessionId': first.id,
        'event': {'type': 'assistant', 'content': raw}})
    assert stream['event']['rawEvent']['content'] == raw
    result = srv._project_worker_event({'type': 'worker.result', 'sessionId': first.id, 'result': raw})
    assert result['rawResult'] == raw

@pytest.mark.parametrize('body', [b'\xff\xfe\x80', b'UTF8\x00binary'])
def test_binary_preview_rejected_download_preserves_bytes(monkeypatch, tmp_path, body):
    first, _ = _setup(tmp_path, monkeypatch)
    target = tmp_path / 'binary.bin'
    target.write_bytes(body)
    assert asyncio.run(srv.api_fs_read(first.id, 'binary.bin')) == {'error': 'Cannot read binary file'}
    response = asyncio.run(srv.api_fs_read(first.id, 'binary.bin', download=True))
    assert Path(response.path).read_bytes() == body
