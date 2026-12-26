from argparse import Namespace
from queue import Queue
from subprocess import CompletedProcess

import pytest

from packages.core.adapters.agy import AgyAdapter, wrapper
from packages.core.adapters.registry import get_adapter
from packages.core.adapters.base import CliAdapter
from packages.core.session import Session


def test_registration_only_exposes_supported_settings():
    adapter = get_adapter("agy")
    assert isinstance(adapter, CliAdapter)
    assert adapter.supported_settings == adapter.permission_modes == adapter.supported_models == []
    assert adapter.supports_fork is False
    assert adapter.supports_native_steer is True
    assert adapter.supports_steer_receipt is True
    assert adapter.session_config_options is True
    assert adapter.takeover_command(None) == []


@pytest.mark.parametrize("damage_record", [False, True])
def test_catalog_does_not_reopen_without_verified_retirement(tmp_path, monkeypatch, damage_record):
    from contextlib import contextmanager
    from packages.core.adapters.agy import catalog

    class Client:
        capabilities = {}
        retirement_confirmed = False

        def _advertises(self, name):
            return False

        def _rpc(self, method, params):
            assert method == "session/new"
            return {"sessionId": "owned-catalog", "configOptions": []}

    starts = []

    @contextmanager
    def unconfirmed(*args, **kwargs):
        starts.append(1)
        yield Client()
        raise wrapper.TransportError("AGY process cleanup could not be confirmed.")

    monkeypatch.setattr(catalog.session, "SESSION_DIR", tmp_path / "sessions")
    monkeypatch.setattr(catalog, "gettempdir", lambda: str(tmp_path))
    monkeypatch.setattr(catalog, "native_client", unconfirmed)
    scope = (("synthetic",), "synthetic", 0, 0, "test-profile")
    assert "cleanup could not be confirmed" in catalog.Catalog().read(["synthetic"], scope)["catalogError"]
    if damage_record:
        record, = (tmp_path / "agy-catalog").glob("*.json")
        record.write_text("null", encoding="utf-8")
    expected = "workspace changed" if damage_record else "retirement is unconfirmed"
    assert expected in catalog.Catalog().read(["synthetic"], scope)["catalogError"]
    assert starts == [1]


@pytest.mark.parametrize("version,available", [(b"1.6.4\n", True), (b"1.5.9", False), (b"unknown", False)])
def test_standalone_terminal_uses_supported_no_server_flag(monkeypatch, version, available):
    from packages.core.adapters.agy import adapter as agy

    monkeypatch.setattr(AgyAdapter, "resolved_cli_argv", lambda self: ["agy.exe"])
    monkeypatch.setattr(agy.shutil, "which", lambda path: path)
    seen = []

    def probe(command, *args):
        seen.append((command, args))
        return CompletedProcess(command, 0, stdout=version)

    monkeypatch.setattr(agy, "_isolated_probe", probe)
    if available:
        assert AgyAdapter().standalone_terminal_command() == [
            "agy.exe", "--no-server", "--settings", '{"agentViewOnStart":false}',
        ]
    else:
        with pytest.raises(ValueError, match="agy-standalone-version-required"):
            AgyAdapter().standalone_terminal_command()
    assert seen == [(["agy.exe"], ("--version",))]


def test_agy_attachment_content_checks_capability_path_mime_and_bounds(tmp_path):
    from packages.core.adapters.agy.prompt_content import (
        AttachmentError, PER_ATTACHMENT, prompt_content, validate_attachment_metadata,
    )

    path = tmp_path / "notes.txt"
    path.write_bytes(b"private first line\nselected second line\n")
    text = {"type": "attachment", "__serverPath": str(path), "mimeType": "text/plain; charset=utf-8",
            "displayName": "notes.txt", "line": 2, "size": path.stat().st_size}
    with pytest.raises(AttachmentError, match="cannot include"):
        prompt_content("Review the attachment", [text], {})
    blocks = prompt_content("Review the attachment", [text], {"embeddedContext": True})
    assert blocks[-1]["resource"] == {
        "uri": path.as_uri(), "mimeType": "text/plain", "text": "selected second line\n",
    }
    with pytest.raises(AttachmentError, match="registered media type"):
        prompt_content("Review", [{**text, "mimeType": "image/png", "line": None}], {"image": True})
    with pytest.raises(AttachmentError, match="30 MiB"):
        validate_attachment_metadata([{**text, "size": PER_ATTACHMENT}] * 2)
    with path.open("r+b") as stream:
        stream.truncate(PER_ATTACHMENT + 1)
    with pytest.raises(AttachmentError, match="20 MiB"):
        prompt_content("Review", [text], {"embeddedContext": True})
    path.unlink()
    with pytest.raises(AttachmentError, match="no longer readable"):
        prompt_content("Review", [text], {"embeddedContext": True})


def test_mcp_projection_is_session_scoped_and_keeps_headers_off_the_command(tmp_path, monkeypatch):
    monkeypatch.setattr(AgyAdapter, "probe_cli", staticmethod(lambda _: None))
    session = Session(id="synthetic", name="test", adapter="agy", workdir=str(tmp_path))
    session.adapter_config["mcp_servers"] = [
        {"name": "fixture", "type": "http", "url": "http://127.0.0.1:9910",
         "headers": {"X-Test": "fixture-header"}},
    ]
    adapter = AgyAdapter()
    assert "fixture-header" not in " ".join(adapter.build_spawn_args(session))
    import json
    assert json.loads(adapter.spawn_environment(session)[wrapper.MCP_ENV]) == [{
        "name": "fixture", "type": "http", "url": "http://127.0.0.1:9910",
        "headers": [{"name": "X-Test", "value": "fixture-header"}],
    }]


@pytest.mark.parametrize("mode, methods, failure", [
    ("resume", ["initialize", "session/resume", "session/prompt"], None),
    ("no-reopen", ["initialize"], "does not support reopening"),
    ("reopen-rejected", ["initialize", "session/load"], "saved session is unavailable"),
    ("mismatched-id", ["initialize", "session/load"], "different session ID"),
    ("timeout", ["initialize", "session/load", "session/prompt"], "before timeout"),
    ("wrong-protocol", ["initialize"], "did not negotiate ACP v1"),
])
def test_reconnect_gates_and_unconfirmed_prompt(monkeypatch, mode, methods, failure):
    events, sent = [], []
    monkeypatch.setattr(wrapper, "emit", events.append)
    monkeypatch.setattr(wrapper, "TURN_TIMEOUT", 0.06)

    class FakeConnection:
        closed = False

        def __init__(self, command: list[str], inbox: Queue, *, cwd=None):
            assert cwd is None  # The ordinary Worker still opens ACP in its own workdir.
            self.inbox = inbox

        def send(self, **frame):
            sent.append(frame)
            method = frame["method"]
            payload = {}
            if method == "initialize":
                payload = {
                    "protocolVersion": 2 if mode == "wrong-protocol" else 1,
                    "agentCapabilities": {
                        "loadSession": mode != "no-reopen",
                        "sessionCapabilities": {"resume": {}} if mode == "resume" else {},
                    },
                }
            elif method == "session/load":
                if mode == "reopen-rejected":
                    self.inbox.put((self, {"jsonrpc": "2.0", "id": frame["id"],
                                           "error": {"code": -32002, "message": "Session not found"}}))
                    return
                if mode == "mismatched-id":
                    payload = {"sessionId": "different"}
            elif method == "session/prompt":
                if mode == "timeout":
                    return
                payload = {"stopReason": "end_turn"}
            self.inbox.put((self, {"jsonrpc": "2.0", "id": frame["id"], "result": payload}))

        def close(self):
            type(self).closed = True

    monkeypatch.setattr(wrapper, "Connection", FakeConnection)
    bridge = wrapper.Bridge(Namespace(command=["synthetic", "acp"], session_id="official-id"), [])
    bridge._turn("message")
    assert [call["method"] for call in sent] == methods
    assert bridge.session_id == "official-id"
    if failure:
        assert events[-1]["is_error"] and failure in events[-1]["result"]
        assert FakeConnection.closed and bridge.connection is None
        bridge._turn("another message")
        assert [call["method"] for call in sent] == methods
    else:
        assert events[0]["session_id"] == "official-id"
        assert events[-1]["is_error"] is False
        bridge._close()


def test_bypass_mode_spawn_args_and_capability_check(monkeypatch):
    import json

    monkeypatch.setattr(AgyAdapter, "probe_cli", staticmethod(lambda _: None))
    monkeypatch.setattr(AgyAdapter, "probe_bypass_cli", staticmethod(lambda _: None))
    session = Session(id="s1", name="bypass", adapter="agy", model="m1", permission_mode="bypass")
    session.adapter_config["effort"] = "high"
    args = AgyAdapter().build_spawn_args(session)
    assert args[-2:] == ["acp", "--dangerously-skip-permissions"]
    cfg_arg = next(a for a in args if a.startswith("--config-options="))
    assert json.loads(cfg_arg.split("=", 1)[1]) == {"model": "m1", "thought_level": "high"}

    monkeypatch.setattr(
        AgyAdapter, "probe_bypass_cli",
        staticmethod(lambda _: "This Antigravity CLI version does not expose --dangerously-skip-permissions for agy acp."),
    )
    with pytest.raises(OSError, match="--dangerously-skip-permissions"):
        AgyAdapter().build_spawn_args(session)


def test_steer_immediate_receipt_and_turn_interleaving(monkeypatch):
    events, sent = [], []
    monkeypatch.setattr(wrapper, "emit", events.append)

    class FakeConn:
        def __init__(self, inbox):
            self.inbox = inbox

        def send(self, **frame):
            sent.append(frame)
            if frame["method"] == "session/prompt":
                if frame["params"]["prompt"][0]["text"] == "primary":
                    self.inbox.put((self, {"jsonrpc": "2.0", "method": "session/update", "params": {
                        "sessionId": "sid", "update": {"sessionUpdate": "agent_message_chunk",
                                                       "content": {"type": "text", "text": "pre "}},
                    }}))
                    self.inbox.put(("pan", {"type": "steer", "text": "adjust", "requestId": "steer-1"}))
                else:
                    self.inbox.put((self, {"jsonrpc": "2.0", "method": "session/update", "params": {
                        "sessionId": "sid", "update": {"sessionUpdate": "agent_message_chunk",
                                                       "content": {"type": "text", "text": "post"}},
                    }}))
                    self.inbox.put((self, {"jsonrpc": "2.0", "id": frame["id"], "result": {"stopReason": "end_turn"}}))
                    self.inbox.put((self, {"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "end_turn"}}))

    bridge = wrapper.Bridge(Namespace(command=["agy", "acp"], session_id="sid"), [])
    bridge.connection = FakeConn(bridge.inbox)
    bridge.active = True
    bridge._turn("primary")

    finals = [e for e in events if e.get("type") == "assistant" and e.get("final")]
    assert [e["content"] for e in finals] == ["pre ", "post"]
    assert finals[0]["item_id"] != finals[1]["item_id"]
    receipts = [e for e in events if e.get("type") == "pan.steer_receipt"]
    assert receipts == [{"type": "pan.steer_receipt", "requestId": "steer-1", "ok": True, "outcome": "accepted", "error": ""}]
    assert events[-1]["type"] == "result" and events[-1]["result"] == "pre post"


def test_steer_deferred_response_waits_for_all_active_prompts(monkeypatch):
    events = []
    monkeypatch.setattr(wrapper, "emit", events.append)

    class FakeConn:
        def __init__(self, inbox):
            self.inbox = inbox

        def send(self, **frame):
            if frame["params"]["prompt"][0]["text"] == "primary":
                self.inbox.put(("pan", {"type": "steer", "text": "later", "requestId": "steer-2"}))
            else:
                # Primary resolves before the steer prompt responds.
                self.inbox.put((self, {"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "end_turn"}}))
                self.inbox.put((self, {"jsonrpc": "2.0", "method": "session/update", "params": {
                    "sessionId": "sid", "update": {"sessionUpdate": "agent_message_chunk",
                                                   "content": {"type": "text", "text": "deferred-answer"}},
                }}))
                self.inbox.put((self, {"jsonrpc": "2.0", "id": frame["id"], "result": {"stopReason": "end_turn"}}))

    bridge = wrapper.Bridge(Namespace(command=["agy", "acp"], session_id="sid"), [])
    bridge.connection = FakeConn(bridge.inbox)
    bridge.active = True
    bridge._turn("primary")

    assert any(e.get("type") == "pan.steer_receipt" and e["outcome"] == "accepted" for e in events)
    assert events[-1]["result"] == "deferred-answer"


@pytest.mark.parametrize("state,expected", [
    ("permission", "permission or question"),
    ("elicitation", "permission or question"),
    ("cancel", "being cancelled"),
    ("rpc_error", "rejected"),
])
def test_steer_preflight_rejections_and_rpc_error(monkeypatch, state, expected):
    events, sent = [], []
    monkeypatch.setattr(wrapper, "emit", events.append)

    class FakeConn:
        def __init__(self, inbox):
            self.inbox = inbox

        def send(self, **frame):
            sent.append(frame)
            if frame.get("method") == "session/prompt":
                if frame["params"]["prompt"][0]["text"] == "primary":
                    self.inbox.put(("pan", {"type": "steer", "text": "nudge", "requestId": "req-x"}))
                    self.inbox.put((self, {"jsonrpc": "2.0", "id": frame["id"], "result": {"stopReason": "end_turn"}}))
                else:
                    self.inbox.put((self, {"jsonrpc": "2.0", "id": frame["id"],
                                           "error": {"code": -32603, "message": "busy"}}))

    bridge = wrapper.Bridge(Namespace(command=["agy", "acp"], session_id="sid"), [])
    bridge.connection = FakeConn(bridge.inbox)
    bridge.active = True
    if state == "permission":
        bridge.permissions["tok"] = ("perm-1", {"accept": "once"}, 9999999999.0)
    elif state == "elicitation":
        bridge.elicitations["tok"] = ("elic-1", {"type": "object", "properties": {}, "required": []}, 9999999999.0)
    elif state == "cancel":
        bridge.cancel_requested = True

    turn = wrapper.Turn()
    if state == "cancel":
        bridge.inbox.put(("pan", {"type": "steer", "text": "nudge", "requestId": "req-x"}))
        bridge.inbox.put((bridge.connection, {"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "cancelled"}}))
        bridge._rpc("session/prompt", {"sessionId": "sid", "prompt": [{"type": "text", "text": "primary"}]}, turn=turn)
    else:
        bridge._rpc("session/prompt", {"sessionId": "sid", "prompt": [{"type": "text", "text": "primary"}]}, turn=turn)

    receipts = [e for e in events if e.get("type") == "pan.steer_receipt"]
    assert len(receipts) == 1
    assert receipts[0]["ok"] is False and receipts[0]["outcome"] == "rejected"
    assert expected in receipts[0]["error"]
    if state == "rpc_error":
        assert len([f for f in sent if f.get("method") == "session/prompt"]) == 2
    else:
        assert len([f for f in sent if f.get("method") == "session/prompt"]) == 1


def test_steer_disconnect_emits_unknown_receipt(monkeypatch):
    events = []
    monkeypatch.setattr(wrapper, "emit", events.append)

    class FakeConn:
        def __init__(self, inbox):
            self.inbox = inbox

        def send(self, **frame):
            if frame["params"]["prompt"][0]["text"] == "primary":
                self.inbox.put(("pan", {"type": "steer", "text": "nudge", "requestId": "req-lost"}))
            else:
                self.inbox.put((self, None))

        def close(self):
            pass

    bridge = wrapper.Bridge(Namespace(command=["agy", "acp"], session_id="sid"), [])
    bridge.connection = FakeConn(bridge.inbox)
    bridge.active = True
    bridge._turn("primary")

    receipts = [e for e in events if e.get("type") == "pan.steer_receipt"]
    assert receipts and receipts[0]["requestId"] == "req-lost"
    assert receipts[0]["ok"] is False and receipts[0]["outcome"] == "unknown"
