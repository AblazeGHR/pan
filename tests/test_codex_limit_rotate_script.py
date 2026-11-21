"""Isolated HTTP and fake bridge checks; never contacts an installed provider."""
import copy
import json
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest

from scripts import codex_limit_rotate as rotate


def issue(i="issue-1", **changes):
    correlation = {"sessionId": "s1", "workerId": "w1", "runtimeEpoch": "e1",
                   "generation": 1, "taskSeq": 2, "executionSeq": 3, "taskId": "t1"}
    payload = {"issueId": i, "adapter": "codex", "classification": "codex_quota_exhausted",
               "confidence": "structured", "correlation": correlation}
    payload.update(changes)
    return {"id": i, "type": "runtime.issue.v1", "payload": payload,
            "system": {"sessionId": "s1", "workerId": "w1", "taskId": "t1"}}


def detail(event):
    c = event["payload"]["correlation"]
    return {"id": "s1", "adapter": "codex", "workerId": "w1", "workerStatus": "idle",
            "historyEpoch": "history1", "historyRevision": 7,
            "queueRevision": 9, "queuePendingCount": 0, "queuePaused": False,
            "illegalOffline": False, "activeTaskId": None,
            "lastResult": {"status": "error", "terminalKey": "term1", "workerId": c["workerId"],
                "generation": c["generation"], "taskSeq": c["taskSeq"], "executionSeq": c["executionSeq"],
                "taskId": c["taskId"], "historyEpoch": "history1", "historyRevision": 7,
                "reportDiagnostic": {"runtimeIssue": copy.deepcopy(event["payload"])}}}


@pytest.fixture
def service():
    state = {"events": [], "details": {}, "workers": [
        {"sessionId": "s1", "workerId": "w1", "generation": 1, "status": "idle"},
        {"sessionId": "s2", "workerId": "w2", "generation": 2, "status": "running"},
        {"sessionId": "s3", "workerId": "w3", "generation": 1, "status": "running"}],
        "sessions": [{"id": "s1", "adapter": "codex"}, {"id": "s2", "adapter": "codex"},
                     {"id": "s3", "adapter": "cbc"}], "posts": [], "receipts": {},
        "auth": None, "auth_status": 401, "reject_posts": None, "revision": 0}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if not self.authorized():
                return
            if state["reject_posts"] is not None:
                self.send_error(state["reject_posts"])
                return
            parsed = urlsplit(self.path)
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
            state["posts"].append((parsed.path, body))
            if parsed.path == "/api/send":
                value = {"status": "queued", "queueItemId": "fixture-q"}
            elif parsed.path.endswith("/worker/delayed-restart"):
                assert parse_qs(parsed.query).get("existing_worker_only") == ["true"]
                sid = parsed.path.split("/")[3]
                worker = next(w for w in state["workers"] if w["sessionId"] == sid)
                state["revision"] += 1
                value = {"delayedRestart": {"sessionId": sid, "workerId": worker["workerId"],
                    "generation": worker["generation"], "action": "restart", "status": "pending",
                    "revision": state["revision"]}}
                state["receipts"][sid] = value["delayedRestart"]
            else:
                self.send_error(404)
                return
            self.reply(value)

        def authorized(self):
            if state["auth"] is not None and self.headers.get("Authorization") != "Bearer " + state["auth"]:
                self.send_error(state["auth_status"])
                return False
            return True

        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if not self.authorized():
                return
            parsed = urlsplit(self.path)
            if parsed.path == "/api/automation/events":
                after = int(parse_qs(parsed.query)["after"][0])
                rows = [row for row in state["events"] if row["seq"] > after][:100]
                value = {"events": rows, "nextAfter": rows[-1]["seq"] if rows else after}
            elif parsed.path == "/api/list":
                value = {"workers": state["workers"]}
            elif parsed.path == "/api/sessions":
                value = {"sessions": state["sessions"]}
            elif parsed.path.endswith("/worker/delayed-restart"):
                value = {"delayedRestart": state["receipts"].get(parsed.path.split("/")[3])}
            else:
                value = state["details"][parsed.path.rsplit("/", 1)[-1]]
            self.reply(value)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield rotate.Pan(f"http://127.0.0.1:{server.server_port}"), state
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def test_cursor_terminal_inventory_and_process_recovery(service, tmp_path):
    api, state = service
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    old = issue("old")
    state["events"].append({"seq": 1, "event": old})
    rotate.observe(api, ledger)
    assert ledger.data["cursor"] == 1 and not ledger.data["batches"]
    event = issue()
    state["events"].append({"seq": 2, "event": event})
    state["details"]["s1"] = detail(event)
    rotate.observe(api, ledger)
    batch, = ledger.data["batches"]
    assert set(batch["workers"]) == {"s1", "s2"}
    assert batch["workers"]["s2"]["status"] == "running"
    assert batch["targets"][0]["terminalKey"] == "term1"
    recovered = rotate.Ledger(tmp_path / "ledger.json", True)
    rotate.observe(api, recovered)
    assert len(recovered.data["batches"]) == 1
    assert not state["posts"]


def test_nonterminal_then_terminal_and_conflicts(service, tmp_path):
    api, state = service
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    rotate.observe(api, ledger)
    event = issue()
    state["events"].append({"seq": 1, "event": event})
    state["details"]["s1"] = {"id": "s1", "adapter": "codex", "workerStatus": "running",
                               "workerId": "w1", "lastResult": None}
    rotate.observe(api, ledger)
    assert "issue-1" in ledger.data["pending"]
    state["details"]["s1"] = detail(event)
    state["details"]["s1"]["lastResult"]["executionSeq"] = 99
    rotate.observe(api, ledger)
    assert ledger.data["seen"]["issue-1"]["outcome"] == "stale"
    assert not ledger.data["batches"]


def test_duplicate_terminal_is_checked_once(service, tmp_path):
    api, state = service
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    rotate.observe(api, ledger)
    event = issue()
    state["events"].append({"seq": 1, "event": event})
    state["details"]["s1"] = detail(event)
    rotate.observe(api, ledger)
    # A different issue ID may belong to the same persisted terminal run.
    second = issue("issue-2")
    state["events"].append({"seq": 2, "event": second})
    state["details"]["s1"] = detail(second)
    rotate.observe(api, ledger)
    assert len(ledger.data["batches"]) == 1
    assert len(ledger.data["batches"][0]["targets"]) == 1
    assert len(ledger.data["seen"]) == 2


def test_concurrent_limit_targets_remain_in_same_batch(service, tmp_path):
    api, state = service
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    rotate.observe(api, ledger)
    first = issue()
    second = issue("issue-2")
    second["payload"]["correlation"].update(sessionId="s2", workerId="w2", generation=2)
    second["system"].update(sessionId="s2", workerId="w2")
    second_detail = detail(second)
    second_detail.update(id="s2", workerId="w2")
    second_detail["lastResult"]["terminalKey"] = "term2"
    state["details"] = {"s1": detail(first), "s2": second_detail}
    state["events"] = [{"seq": 1, "event": first}, {"seq": 2, "event": second}]
    rotate.observe(api, ledger)
    batch, = ledger.data["batches"]
    assert {target["targetSessionId"] for target in batch["targets"]} == {"s1", "s2"}
    assert len(batch["workers"]) == 2
    bridge = RecoveryBridge()
    rotate.inspect_quota(ledger, bridge, now=lambda: bridge.at)
    run_reconcile(api, bridge, ledger)
    assert bridge.switches == [("a", "b")]
    assert [p for p, _ in state["posts"]] == ["/api/sessions/s1/worker/delayed-restart", "/api/sessions/s2/worker/delayed-restart"]
    run_reconcile(api, bridge, ledger)
    assert len(state["posts"]) == 2 and len(bridge.switches) == 1


def test_real_runtime_issue_mapping_can_be_correlated():
    from packages.core.runtime_issues import map_runtime_issue
    mapped = map_runtime_issue({"type": "error", "error": {"code": "usage_limit_reached"}},
        adapter="codex", metadata={"sessionId": "s1", "workerId": "w1", "runtimeEpoch": "e1",
                                    "generation": 1, "taskSeq": 2, "executionSeq": 3, "taskId": "t1"})
    event = mapped["event"]
    assert rotate.correlate(rotate.valid_issue(event), detail(event)) == "matched"


@pytest.mark.parametrize("changes", [
    {"adapter": "cbc"}, {"confidence": "adapter_text"},
    {"classification": "codex_capacity"}, {"classification": "provider_rate_limited"},
])
def test_only_structured_codex_quota(changes):
    assert rotate.valid_issue(issue(**changes)) is None


def test_terminal_diagnostic_and_system_identity_must_match():
    event = issue()
    candidate = rotate.valid_issue(event)
    good = detail(event)
    assert rotate.correlate(candidate, good) == "matched"
    good["lastResult"]["reportDiagnostic"]["runtimeIssue"]["issueId"] = "other"
    assert rotate.correlate(candidate, good) == "stale"
    event["system"]["workerId"] = "conflict"
    assert rotate.valid_issue(event) is None


def test_new_history_invalidates_late_failure():
    event = issue()
    value = detail(event)
    value["historyRevision"] += 1
    assert rotate.correlate(rotate.valid_issue(event), value) == "stale"


def row(pid, five, week, freset=1200, wreset=1400):
    return {"id": pid, "fiveHour": {"usedPercent": five, "resetsAt": freset},
            "week": {"usedPercent": week, "resetsAt": wreset}}


def test_quota_decisions_and_reset_grace():
    snap = {"status": "known", "observedAt": 1000, "currentAccountId": "a",
            "accounts": [row("a", 10, 30), row("b", 5, 1)]}
    assert rotate.choose(snap, 1000) == {"decision": "current", "provider": "a"}
    snap["accounts"][0]["fiveHour"]["usedPercent"] = 100
    assert rotate.choose(snap, 1000) == {"decision": "switch", "provider": "b", "expected": "a"}
    snap["accounts"][1]["fiveHour"]["usedPercent"] = 100
    assert rotate.choose(snap, 1000) == {"decision": "wait", "until": 1500}
    assert rotate.choose(snap, 1301) == {"decision": "unknown"}


def test_dry_run_does_not_create_ledger(service, tmp_path):
    api, state = service
    ledger = rotate.Ledger(tmp_path / "ledger.json", False)
    rotate.observe(api, ledger)
    assert not ledger.path.exists() and not state["posts"]


def test_fake_bridge_disabled_and_wait_then_resample(service, tmp_path):
    api, state = service
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    rotate.observe(api, ledger)
    event = issue()
    state["events"].append({"seq": 1, "event": event})
    state["details"]["s1"] = detail(event)
    rotate.observe(api, ledger)

    class Settings:
        def gates(self, app):
            assert app == "codex"
            return {"b": True}

    class Bridge:
        settings = Settings()
        calls = []

        def read_only(self, op, args, *, deadline):
            self.calls.append((op, dict(args)))
            if op == "list":
                return {"currentProviderId": "a", "providers": [
                    {"id": "a", "category": "official"}, {"id": "b", "category": "official"}]}
            assert args["id"] == "a"
            return {"id": "a", "app": "codex", "quota": {"status": "ok", "available": True,
                "queriedAt": 1000000, "tiers": [
                    {"name": "five_hour", "usedPercent": 100, "resetsAt": 1200},
                    {"name": "seven_day", "usedPercent": 20, "resetsAt": 1400}]}}

    bridge = Bridge()
    assert rotate.inspect_quota(ledger, bridge, now=lambda: 1000) == {"decision": "wait", "until": 1500}
    assert ledger.data["batches"][0]["status"] == "waiting_reset"
    count = len(bridge.calls)
    rotate.inspect_quota(ledger, bridge, now=lambda: 1200)
    assert len(bridge.calls) == count
    # At wake time the original observation is stale and cannot be reused.
    assert rotate.inspect_quota(ledger, bridge, now=lambda: 1500) == {"decision": "unknown"}
    assert not state["posts"]


def test_actual_delayed_restart_endpoint_only_exposes_latest_intent(monkeypatch):
    """Two same-generation intents: the first cannot be queried after replacement."""
    import asyncio
    from types import SimpleNamespace
    from packages.core import worker
    from packages.web import server

    async def run():
        w = SimpleNamespace(session_id="s", worker_id="w", generation=4, status="running", pending_restart=False)
        monkeypatch.setattr(worker, "workers", {"w": w})
        monkeypatch.setattr(worker, "_delayed_restarts", {})
        monkeypatch.setattr(worker, "_get_session_shallow", lambda sid: object())
        monkeypatch.setattr(worker, "find_alive_worker_by_session", lambda sid: w)
        monkeypatch.setattr(worker, "find_worker_by_session", lambda sid: w)
        monkeypatch.setattr(server, "_summary_session_get", lambda sid: object())
        monkeypatch.setattr(server.legal_offline, "is_illegal", lambda s: False)
        first = (await server.api_delayed_restart("s", existing_worker_only=True))["delayedRestart"]
        worker._set_restart_intent(worker._delayed_restarts["s"], "failed", "synthetic failure")
        second = (await server.api_delayed_restart("s", existing_worker_only=True))["delayedRestart"]
        readback = (await server.api_delayed_restart_state("s"))["delayedRestart"]
        assert first["workerId"] == second["workerId"] == "w"
        assert first["generation"] == second["generation"] == 4
        assert first["revision"] != second["revision"]
        assert readback == second
        assert "requestId" not in first and "requestId" not in readback
        await asyncio.sleep(0)

    asyncio.run(run())


class RecoveryBridge:
    def __init__(self, current_used=100, alternative_used=20):
        self.current = "a"
        self.usage = {"a": current_used, "b": alternative_used}
        self.switches = []
        self.settings = self
        self.at = 1000

    def gates(self, app):
        return {}

    def read_only(self, op, args, *, deadline=None):
        if op == "list":
            return {"currentProviderId": self.current, "providers": [
                {"id": "a", "category": "official"}, {"id": "b", "category": "official"}]}
        pid = args["id"]
        return {"id": pid, "app": "codex", "quota": {"status": "ok", "available": True,
            "queriedAt": self.at * 1000, "tiers": [
                {"name": "five_hour", "usedPercent": self.usage[pid], "resetsAt": self.at + 200},
                {"name": "seven_day", "usedPercent": 20, "resetsAt": self.at + 400}]}}

    def invoke(self, op, args):
        assert op == "auto_switch" and args["expectedCurrentId"] == self.current
        self.switches.append((self.current, args["id"]))
        self.current = args["id"]
        return {"currentProviderId": self.current}


def run_reconcile(api, bridge, ledger):
    rotate.reconcile(api, bridge, ledger, now=lambda: bridge.at)


def begin_recovery(api, state, path, bridge):
    ledger = rotate.Ledger(path, True)
    rotate.observe(api, ledger)
    event = issue()
    state["events"].append({"seq": 1, "event": event})
    state["details"]["s1"] = detail(event)
    rotate.observe(api, ledger)
    rotate.inspect_quota(ledger, bridge, now=lambda: 1000)
    run_reconcile(api, bridge, ledger)
    return ledger


def complete_restart(state, sid, status="idle"):
    receipt = state["receipts"][sid]
    state["revision"] += 1
    receipt.update(status="completed", revision=state["revision"],
                   replacementWorkerId="new-" + sid,
                   replacementGeneration=receipt["generation"] + 1)
    worker = next(w for w in state["workers"] if w["sessionId"] == sid)
    worker.update(workerId=receipt["replacementWorkerId"], generation=receipt["replacementGeneration"], status=status)
    if sid in state["details"]:
        state["details"][sid].update(workerId=worker["workerId"], workerStatus=status)


def mark_restarting(api, state, ledger, bridge, sid):
    state["revision"] += 1
    state["receipts"][sid].update(status="restarting", revision=state["revision"])
    run_reconcile(api, bridge, ledger)


def test_http_recovery_switch_then_restart_and_targeted_send(service, tmp_path):
    api, state = service
    secret = secrets.token_urlsafe(24)
    state["auth"] = secret
    api = rotate.Pan(api.base, secret)
    bridge = RecoveryBridge()
    path = tmp_path / "ledger.json"
    ledger = begin_recovery(api, state, path, bridge)
    assert bridge.switches == [("a", "b")]
    assert [p[0] for p in state["posts"]] == ["/api/sessions/s1/worker/delayed-restart", "/api/sessions/s2/worker/delayed-restart"]
    assert all(item["restart"]["status"] == "accepted" for item in ledger.data["batches"][0]["workers"].values())
    mark_restarting(api, state, ledger, bridge, "s1")
    mark_restarting(api, state, ledger, bridge, "s2")
    # Recreate the script process from the durable ledger.
    recovered = rotate.Ledger(path, True)
    complete_restart(state, "s1")
    run_reconcile(api, bridge, recovered)
    complete_restart(state, "s2")
    run_reconcile(api, bridge, recovered)
    sends = [body for path, body in state["posts"] if path == "/api/send"]
    assert len(sends) == 1 and sends[0]["sessionId"] == "s1" and sends[0]["force"] is False
    assert sends[0]["clientMessageId"].startswith("codex-limit:")
    assert recovered.data["batches"][0]["targets"][0]["continuation"]["status"] == "queued"
    assert secret not in path.read_text(encoding="utf-8")
    run_reconcile(api, bridge, rotate.Ledger(path, True))
    assert len(state["posts"]) == 3 and bridge.switches == [("a", "b")]


@pytest.mark.parametrize("change", ["running", "history", "queue"])
def test_continuation_skips_running_or_new_input(service, tmp_path, change):
    api, state = service
    bridge = RecoveryBridge(10, 10)
    ledger = begin_recovery(api, state, tmp_path / "ledger.json", bridge)
    assert not bridge.switches
    mark_restarting(api, state, ledger, bridge, "s1")
    mark_restarting(api, state, ledger, bridge, "s2")
    complete_restart(state, "s1", "running" if change == "running" else "idle")
    if change == "history":
        state["details"]["s1"]["historyRevision"] += 1
    if change == "queue":
        state["details"]["s1"]["queueRevision"] += 1
    run_reconcile(api, bridge, ledger)
    complete_restart(state, "s2")
    run_reconcile(api, bridge, ledger)
    assert not any(path == "/api/send" for path, _ in state["posts"])
    assert ledger.data["batches"][0]["targets"][0]["continuation"]["status"] == "skipped_changed_or_busy"


def test_overwritten_receipt_is_unknown_and_never_replayed(service, tmp_path):
    api, state = service
    bridge = RecoveryBridge(10, 10)
    path = tmp_path / "ledger.json"
    ledger = begin_recovery(api, state, path, bridge)
    # A second pending intent at a later revision is not the accepted receipt.
    state["revision"] += 1
    state["receipts"]["s1"]["revision"] = state["revision"]
    run_reconcile(api, bridge, rotate.Ledger(path, True))
    saved = rotate.Ledger(path, True)
    assert saved.data["batches"][0]["workers"]["s1"]["restart"]["status"] == "unknown"
    run_reconcile(api, bridge, saved)
    assert len(state["posts"]) == 2


def test_all_exhausted_waits_then_refreshes_before_restarts(service, tmp_path):
    api, state = service
    bridge = RecoveryBridge(100, 100)
    ledger = begin_recovery(api, state, tmp_path / "ledger.json", bridge)
    batch, = ledger.data["batches"]
    assert batch["status"] == "waiting_reset" and batch["quotaDecision"]["until"] == 1500
    assert not state["posts"] and not bridge.switches
    rotate.inspect_quota(ledger, bridge, now=lambda: 1499)
    run_reconcile(api, bridge, ledger)
    assert not state["posts"]
    bridge.at = 1500
    bridge.usage["a"] = 5
    rotate.inspect_quota(ledger, bridge, now=lambda: 1500)
    run_reconcile(api, bridge, ledger)
    assert len(state["posts"]) == 2 and not bridge.switches


def test_restart_response_loss_queries_receipt_without_replay(service, tmp_path):
    api, state = service
    bridge = RecoveryBridge(10, 10)

    class LoseRestart:
        def __getattr__(self, name):
            return getattr(api, name)

        def restart(self, sid):
            api.restart(sid)
            raise OSError("synthetic response loss")

    path = tmp_path / "ledger.json"
    ledger = begin_recovery(LoseRestart(), state, path, bridge)
    for worker in ledger.data["batches"][0]["workers"].values():
        assert worker["restart"]["status"] == "unknown"
        assert worker["restart"]["observedReceipt"]["status"] == "pending"
    run_reconcile(LoseRestart(), bridge, rotate.Ledger(path, True))
    assert len(state["posts"]) == 2


def test_send_response_loss_is_never_replayed(service, tmp_path):
    api, state = service
    bridge = RecoveryBridge(10, 10)
    path = tmp_path / "ledger.json"
    ledger = begin_recovery(api, state, path, bridge)
    mark_restarting(api, state, ledger, bridge, "s1")
    mark_restarting(api, state, ledger, bridge, "s2")
    complete_restart(state, "s1")

    class LoseSend:
        def __getattr__(self, name):
            return getattr(api, name)

        def send(self, sid, key):
            api.send(sid, key)
            raise OSError("synthetic response loss")

    run_reconcile(LoseSend(), bridge, ledger)
    assert ledger.data["batches"][0]["targets"][0]["continuation"]["status"] == "unknown"
    run_reconcile(api, bridge, rotate.Ledger(path, True))
    assert len([p for p, _ in state["posts"] if p == "/api/send"]) == 1


def test_worker_replaced_between_check_and_restart_is_unknown(service, tmp_path):
    api, state = service
    bridge = RecoveryBridge(10, 10)

    class RaceRestart:
        def __getattr__(self, name):
            return getattr(api, name)

        def restart(self, sid):
            if sid == "s1":
                state["workers"][0].update(workerId="unexpected", generation=2)
            return api.restart(sid)

    ledger = begin_recovery(RaceRestart(), state, tmp_path / "ledger.json", bridge)
    assert ledger.data["batches"][0]["workers"]["s1"]["restart"]["status"] == "unknown"
    assert not any(path == "/api/send" for path, _ in state["posts"])


def test_missing_restart_revision_is_unknown():
    worker = {"workerId": "w", "generation": 1}
    old = {"sessionId": "s", "workerId": "w", "generation": 1,
           "action": "restart", "status": "pending", "revision": 4}
    later = {**old, "status": "restarting", "revision": 7}
    # Missing revisions could include failure and a later intent for the same generation.
    assert not rotate._progress_receipt(old, later, "s", worker, {"5": ["other", "x", 1]})


def test_provider_changed_before_pending_restarts_stops_effects(service, tmp_path):
    api, state = service
    bridge = RecoveryBridge(10, 10)
    ledger = begin_recovery(api, state, tmp_path / "ledger.json", bridge)
    bridge.current = "b"
    run_reconcile(api, bridge, ledger)
    assert ledger.data["batches"][0]["status"] == "unknown"
    assert len(state["posts"]) == 2


def test_expired_quota_decision_does_not_dispatch(service, tmp_path):
    api, state = service
    bridge = RecoveryBridge()
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    rotate.observe(api, ledger)
    event = issue()
    state["events"].append({"seq": 1, "event": event})
    state["details"]["s1"] = detail(event)
    rotate.observe(api, ledger)
    rotate.inspect_quota(ledger, bridge, now=lambda: 1000)
    rotate.reconcile(api, bridge, ledger, now=lambda: 1301)
    assert ledger.data["batches"][0]["quotaDecision"]["decision"] == "unknown"
    assert not state["posts"] and not bridge.switches


@pytest.mark.parametrize("status", [401, 403])
def test_bearer_authorization_stops_on_denial(service, tmp_path, status):
    api, state = service
    secret = secrets.token_urlsafe(24)
    state["auth"] = secret
    state["auth_status"] = status
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    with pytest.raises(rotate.AuthDenied):
        rotate.observe(api, ledger)
    assert not ledger.path.exists() and not state["posts"]
    authenticated = rotate.Pan(api.base, secret)
    rotate.observe(authenticated, ledger)
    assert secret not in ledger.path.read_text(encoding="utf-8")


@pytest.mark.parametrize("status", [401, 403])
def test_bearer_denied_at_restart_stops_later_effects(service, tmp_path, status):
    api, state = service
    secret = secrets.token_urlsafe(24)
    state["auth"] = secret
    api = rotate.Pan(api.base, secret)
    bridge = RecoveryBridge(10, 10)
    ledger = rotate.Ledger(tmp_path / "ledger.json", True)
    rotate.observe(api, ledger)
    event = issue()
    state["events"].append({"seq": 1, "event": event})
    state["details"]["s1"] = detail(event)
    rotate.observe(api, ledger)
    assert rotate.inspect_quota(ledger, bridge, now=lambda: 1000) == {"decision": "current", "provider": "a"}
    state["reject_posts"] = status
    with pytest.raises(rotate.AuthDenied):
        run_reconcile(api, bridge, ledger)
    assert not state["posts"]
    workers = ledger.data["batches"][0]["workers"]
    assert workers["s1"]["restart"]["status"] == "unknown"
    assert "restart" not in workers["s2"]
    assert secret not in ledger.path.read_text(encoding="utf-8")
