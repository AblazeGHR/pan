"""Selected terminal errors persist Illegal with the original owner and queue."""
import asyncio
import copy
import json
from unittest.mock import AsyncMock

import pytest

from packages.core import config, legal_offline as offline, queue_locks, session, worker
from packages.core.adapters import CodexAdapter
from packages.core import terminal_behavior

RAW = {"type": "result", "is_error": True, "error": {"code": "quota_exhausted", "message": "Synthetic quota"}}
SELECTED = ["cli.error/quota_exhausted"]


@pytest.fixture(autouse=True)
def isolated_registry(monkeypatch):
    for name in ("workers", "_workers_by_session", "_queue_locks", "_spawn_locks", "_task_status"):
        monkeypatch.setattr(worker, name, {})
    monkeypatch.setattr(worker, "_broadcast", None)
    monkeypatch.setattr(worker, "_schedule_session_recovery", lambda *a, **kw: None)
    monkeypatch.setattr(worker, "_record_terminal_error_sample", AsyncMock())


def configure(types=SELECTED):
    config.CONFIG_FILE.write_text(json.dumps({"ui": {"behavior": {"autoLockIllegalQueue": False},
        "terminalBehavior": {"illegalByErrorType": types}}, "session_lifecycle": {"wakeMessage": "Resume configured"}}), encoding="utf-8")


async def terminal(types=SELECTED, manual=False):
    configure(types)
    s = session.create("policy", adapter="codex")
    w = worker.Worker(worker_id="policy-worker", session_id=s.id, adapter=CodexAdapter(),
                      status="running", pending_signal=asyncio.Queue())
    w._execution_seq = 3
    w._current_seq = 2
    worker.workers[w.worker_id] = w
    worker._register_worker(w)
    offline.begin(s, offline.owner(w))
    await worker._persist_task_item(s, "old", "user", None, None, "old", auto_force=False)
    if manual:
        await worker._persist_task_item(s, "manual", "user", None, None, "manual", auto_force=False, locked=True)
    result = await worker._persist_terminal_state(w, s, "error", "original terminal", expected_owner=offline.owner(w),
        error_context={"cli_raw": copy.deepcopy(RAW)})
    return s, w, result


def test_catalog_matching_and_invalid_config():
    assert terminal_behavior.matched_illegal_types(RAW, {"illegalByErrorType": SELECTED}) == SELECTED
    assert terminal_behavior.matched_illegal_types(RAW, {"illegalByErrorType": ["kind/terminal_error"]}) == ["kind/terminal_error"]
    assert terminal_behavior.matched_illegal_types(RAW, {"illegalByErrorType": ["cli.error/unavailable"]}) == []
    assert terminal_behavior.matched_illegal_types({"result": "quota_exhausted"}, {"illegalByErrorType": SELECTED}) == []
    with pytest.raises(ValueError):
        terminal_behavior.normalize({"illegalByErrorType": ["invented/type"]}, strict=True)


def test_policy_terminal_forces_old_and_new_locks_and_same_incident_wake():
    async def run():
        s, w, result = await terminal()
        assert offline.is_illegal(s)
        assert result["status"] == "error" and w._policy_stop_pending
        assert s.last_result["result"] == "original terminal"
        assert all(queue_locks.source(row) == "illegal" for row in s.queue_pending)
        # Even auto-lock disabled cannot release later arrivals for this policy.
        await worker.enqueue_user_message(s.id, "later", "later")
        assert all(queue_locks.source(row) == "illegal" for row in s.queue_pending)
        saved = json.loads(session._path(s.id).read_text(encoding="utf-8"))
        assert saved["last_result"]["terminalKey"] == result["terminalKey"]
        assert all(row["queueLockSource"] == "illegal" for row in saved["queue_pending"])
        snapshot = offline.current_incident(s)
        assert snapshot["runtimeIssue"]["classification"] == "codex_quota_exhausted"
        assert "observation" not in snapshot["runtimeIssue"]
        # Old owner can neither dispatch an unlocked wake nor clear the incident.
        wake = await worker.wake_session(s.id, client_message_id="same-incident", expected_incident=snapshot)
        assert wake["status"] == "queued"
        assert s.queue_pending[0]["text"] == "Resume configured"
        assert not worker.queue_item_eligible(s, s.queue_pending[0])
        assert offline.is_illegal(s)
        worker.workers.clear(); worker._workers_by_session.clear()
        offline.activate(s, {"token": "successor", "generation": 2}, remember=lambda row: None)
        assert not offline.is_illegal(s)
        assert [row["text"] for row in s.queue_pending] == ["Resume configured", "old", "later"]
        assert all(queue_locks.source(row) is None for row in s.queue_pending)
        repeat = await worker.wake_session(s.id, client_message_id="same-incident", expected_incident=snapshot)
        assert repeat["queueItemId"] == wake["queueItemId"] and len(s.queue_pending) == 3
    asyncio.run(run())


@pytest.mark.parametrize("change", ["unlock", "recover", "policy", "replacement", "epoch", "terminal", "status", "edit", "delete", "wake-message", "during-write"])
def test_stale_wake_has_no_partial_queue_or_receipt(monkeypatch, change):
    async def run():
        s, w, _ = await terminal()
        expected = offline.current_incident(s)
        if change == "unlock":
            queue_locks.set_lock(s.queue_pending[0], None); s.queue_revision += 1
            assert offline.current_incident(s) is None
        elif change == "recover":
            offline.clear_illegal(s, remember=lambda row: None)
        elif change == "policy":
            configure(["kind/terminal_error"])
        elif change == "replacement":
            s.operation_revision += 1
        elif change == "epoch":
            s.history_epoch = "new-epoch"
        elif change == "terminal":
            s.last_result["terminalKey"] = "later-terminal"
        elif change == "status":
            s.last_result["status"] = "done"
        elif change == "edit":
            s.queue_pending[0]["revision"] += 1
        elif change == "delete":
            s.queue_pending.clear()
        elif change == "wake-message":
            value = json.loads(config.CONFIG_FILE.read_text(encoding="utf-8"))
            value["session_lifecycle"]["wakeMessage"] = "edited Wake"
            config.CONFIG_FILE.write_text(json.dumps(value), encoding="utf-8")
        else:
            original = session._persist_async_outcome
            async def race(sid, commit, *args, **kwargs):
                s.operation_revision += 1
                return await original(sid, commit, *args, **kwargs)
            monkeypatch.setattr(session, "_persist_async_outcome", race)
        before = copy.deepcopy(s.queue_pending)
        result = await worker.wake_session(s.id, client_message_id="stale", expected_incident=expected)
        assert result["status"] == "error"
        assert s.queue_pending == before
        assert "stale" not in s.accepted_input_ids
    asyncio.run(run())


def test_locked_arrival_does_not_invalidate_same_incident_wake():
    async def run():
        s, w, _ = await terminal()
        expected = offline.current_incident(s)
        await worker.enqueue_user_message(s.id, "arrival during quota sample", "arrival")
        assert offline.current_incident(s) == expected
        result = await worker.wake_session(s.id, client_message_id="wake", expected_incident=expected)
        assert result["status"] == "queued"
    asyncio.run(run())


def test_ordinary_restart_does_not_clear_selected_incident():
    async def run():
        s, w, _ = await terminal()
        offline.activate(s, {"token": "ordinary-restart", "generation": 2}, remember=lambda row: None)
        assert offline.is_illegal(s)
        assert all(queue_locks.source(row) == "illegal" for row in s.queue_pending)
    asyncio.run(run())


def test_unconfigured_error_preserves_legacy_safe_terminal():
    async def run():
        s, w, _ = await terminal([])
        assert not offline.is_illegal(s) and not w._policy_stop_pending
        assert not s.illegal_batches
        assert queue_locks.source(s.queue_pending[0]) is None
    asyncio.run(run())


def test_manual_lock_survives_policy_and_wake():
    async def run():
        s, w, _ = await terminal(manual=True)
        assert queue_locks.source(s.queue_pending[1]) == "manual"
        result = await worker.wake_session(s.id, client_message_id="wake", expected_incident=offline.current_incident(s))
        assert result["status"] == "queued"
        offline.activate(s, {"token": "successor", "generation": 2}, remember=lambda row: None)
        assert queue_locks.source(s.queue_pending[-1]) == "manual"
    asyncio.run(run())


def test_failed_terminal_replace_preserves_original_owner(monkeypatch):
    async def run():
        configure()
        s = session.create("failed-terminal", adapter="codex")
        w = worker.Worker(worker_id="failed-worker", session_id=s.id, adapter=CodexAdapter(),
            status="running", pending_signal=asyncio.Queue())
        w._execution_seq = 1
        worker.workers[w.worker_id] = w
        offline.begin(s, offline.owner(w))
        original = copy.deepcopy(s.offline_run)
        def fail(*args, **kwargs):
            raise OSError("synthetic replace failure")
        monkeypatch.setattr(session, "_replace_session_metadata", fail)
        with pytest.raises(OSError, match="replace failure"):
            await worker._persist_terminal_state(w, s, "error", "failure", error_context={"cli_raw": RAW})
        assert s.offline_run == original and not s.illegal_batches
        assert s.last_result is None and not w._terminal_handled
        assert not s.legal_offline
    asyncio.run(run())


def test_unconfirmed_stop_and_reused_worker_id_retain_ownership(monkeypatch):
    async def run():
        s, w, _ = await terminal()
        owner = copy.deepcopy(s.offline_owner)
        stop = AsyncMock(return_value="stop unknown")
        monkeypatch.setattr(worker, "kill_worker", stop)
        await worker._stop_policy_worker(w)
        assert s.offline_owner == owner and offline.is_illegal(s)
        replacement = worker.Worker(worker_id=w.worker_id, session_id=s.id, adapter=CodexAdapter())
        worker.workers[w.worker_id] = replacement
        await worker._stop_policy_worker(w)
        assert stop.await_count == 1 and worker.workers[w.worker_id] is replacement
    asyncio.run(run())


@pytest.mark.parametrize("failure", ["cancel_publish", "report_failure"])
def test_persisted_policy_stop_survives_post_commit_cancel_and_report_failure(monkeypatch, failure):
    async def run():
        configure()
        s = session.create("post-commit-failure", adapter="codex")
        w = worker.Worker(worker_id="post-commit-worker", session_id=s.id,
                          adapter=CodexAdapter(), status="running", pending_signal=asyncio.Queue())
        w._execution_seq = 1
        worker.workers[w.worker_id] = w
        offline.begin(s, offline.owner(w))
        calls = []
        entered = asyncio.Event()
        release = asyncio.Event()
        async def publish(*args, **kwargs):
            entered.set()
            if failure == "cancel_publish":
                await release.wait()
        async def report(*args, **kwargs):
            calls.append("report")
            if failure == "report_failure":
                raise RuntimeError("synthetic report delivery failure")
        async def stop(worker_id, **kwargs):
            calls.append("stop")
            return None
        monkeypatch.setattr(worker, "_publish_terminal_events", publish)
        monkeypatch.setattr(worker, "_enqueue_report", report)
        monkeypatch.setattr(worker, "kill_worker", stop)
        task = asyncio.create_task(worker._finish_task_error(w, s, "synthetic quota",
            error_context={"cli_raw": copy.deepcopy(RAW)}))
        await entered.wait()
        assert s.illegal_batches and w._policy_stop_pending
        if failure == "cancel_publish":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            with pytest.raises(RuntimeError, match="report delivery"):
                await task
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert calls[-1] == "stop"
        assert offline.is_illegal(s)
        assert s.offline_owner["token"] == w.offline_token
    asyncio.run(run())


def test_persisted_policy_stop_waits_until_report_after_normal_publish(monkeypatch):
    async def run():
        configure()
        s = session.create("post-commit-order", adapter="codex")
        w = worker.Worker(worker_id="order-worker", session_id=s.id,
                          adapter=CodexAdapter(), status="running", pending_signal=asyncio.Queue())
        w._execution_seq = 1
        worker.workers[w.worker_id] = w
        offline.begin(s, offline.owner(w))
        calls = []
        async def publish(*args, **kwargs): calls.append("publish")
        async def report(*args, **kwargs): calls.append("report")
        async def stop(worker_id, **kwargs): calls.append("stop")
        monkeypatch.setattr(worker, "_publish_terminal_events", publish)
        monkeypatch.setattr(worker, "_enqueue_report", report)
        monkeypatch.setattr(worker, "kill_worker", stop)
        await worker._finish_task_error(w, s, "synthetic quota",
            error_context={"cli_raw": copy.deepcopy(RAW)})
        await asyncio.sleep(0); await asyncio.sleep(0)
        assert calls[:2] == ["publish", "report"] and calls[-1] == "stop"
    asyncio.run(run())



def test_same_incident_wake_during_old_worker_stop_is_consumed_once(monkeypatch):
    async def run():
        configure()
        s = session.create("wake-during-stop", adapter="codex")
        w = worker.Worker(worker_id="wake-stop-worker", session_id=s.id,
                          adapter=CodexAdapter(), status="running", pending_signal=asyncio.Queue())
        w._execution_seq = 1
        worker.workers[w.worker_id] = w
        offline.begin(s, offline.owner(w))
        await worker._persist_task_item(s, "old", "user", None, None, "old", auto_force=False)
        terminal = await worker._persist_terminal_state(w, s, "error", "synthetic quota",
            expected_owner=offline.owner(w), error_context={"cli_raw": copy.deepcopy(RAW)})
        expected = offline.current_incident(s)
        calls = []
        async def stop(worker_id, **kwargs):
            calls.append("stop-start")
            wake = await worker.wake_session(s.id, client_message_id="during-stop", expected_incident=expected)
            assert wake["status"] == "queued"
            calls.append("wake-queued")
            return None
        monkeypatch.setattr(worker, "kill_worker", stop)
        await worker._stop_policy_worker(w)
        assert calls == ["stop-start", "wake-queued"]
        wake_rows = [row for row in s.queue_pending if row.get("clientMessageId") == "during-stop"]
        assert len(wake_rows) == 1 and wake_rows[0].get("wakeMessage") is True
        worker.workers.clear(); worker._workers_by_session.clear()
        offline.activate(s, {"token": "successor", "generation": 2}, remember=lambda row: None)
        assert len([row for row in s.queue_pending if row.get("clientMessageId") == "during-stop"]) == 1
    asyncio.run(run())


def test_committed_save_waiter_cancellation_still_stops_once(monkeypatch):
    async def run():
        configure()
        s = session.create("cancel-save-waiter", adapter="codex")
        w = worker.Worker(worker_id="cancel-save-worker", session_id=s.id,
                          adapter=CodexAdapter(), status="running", pending_signal=asyncio.Queue())
        w._execution_seq = 1
        worker.workers[w.worker_id] = w
        offline.begin(s, offline.owner(w))
        original = worker._flush_history_now
        async def committed_then_cancel(*args, **kwargs):
            await original(*args, **kwargs)
            assert kwargs["outcome"].succeeded
            raise asyncio.CancelledError()
        stop = AsyncMock(return_value="stop unknown")
        monkeypatch.setattr(worker, "_flush_history_now", committed_then_cancel)
        monkeypatch.setattr(worker, "kill_worker", stop)
        with pytest.raises(asyncio.CancelledError):
            await worker._finish_task_error(w, s, "synthetic quota", error_context={"cli_raw": copy.deepcopy(RAW)})
        assert w._policy_stop_pending and w._terminal_handled
        await w._policy_stop_task
        worker._schedule_policy_stop(w)
        assert stop.await_count == 1
        assert offline.is_illegal(s) and s.last_result["status"] == "error"
        assert s.offline_owner["token"] == w.offline_token
    asyncio.run(run())


@pytest.mark.parametrize("entry", ["helper", "stream-process-dead"])
def test_unconfigured_terminal_completes_inside_outer_exception(monkeypatch, entry):
    async def run():
        configure([])
        s = session.create("outer-spawn-exception", adapter="codex")
        w = worker.Worker(worker_id="outer-error-worker", session_id=s.id,
                          adapter=CodexAdapter(), status="running", pending_signal=asyncio.Queue())
        w._execution_seq = 1
        w._current_task_id = "original-task"
        w._current_task_idempotent = True
        w._task_done = asyncio.Event()
        worker._task_status["original-task"] = {"status": "running"}
        worker.workers[w.worker_id] = w
        offline.begin(s, offline.owner(w))
        published = AsyncMock()
        report = AsyncMock()
        monkeypatch.setattr(worker, "_publish_terminal_events", published)
        monkeypatch.setattr(worker, "_enqueue_report", report)
        try:
            raise RuntimeError("synthetic outer exception")
        except RuntimeError:
            if entry == "helper":
                await worker._finish_task_error(w, s, "synthetic preflight failure")
            else:
                await worker._consumer_stream(w, "synthetic input", "user", s)
        assert published.await_count == report.await_count == 1
        assert w._current_task_id is None
        assert w._task_done.is_set() and not w._terminal_finishing
        assert worker._task_status["original-task"]["status"] == "error"
        assert s.last_result["status"] == "error" and not offline.is_illegal(s)
    asyncio.run(run())
