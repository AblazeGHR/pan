"""Isolated HTTP and fake bridge checks; never contacts an installed provider."""
import copy
import json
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
                     {"id": "s3", "adapter": "cbc"}], "posts": []}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            state["posts"].append(self.path)
            self.send_error(405)

        def do_GET(self):
            parsed = urlsplit(self.path)
            if parsed.path == "/api/automation/events":
                after = int(parse_qs(parsed.query)["after"][0])
                rows = [row for row in state["events"] if row["seq"] > after][:100]
                value = {"events": rows, "nextAfter": rows[-1]["seq"] if rows else after}
            elif parsed.path == "/api/list":
                value = {"workers": state["workers"]}
            elif parsed.path == "/api/sessions":
                value = {"sessions": state["sessions"]}
            else:
                value = state["details"][parsed.path.rsplit("/", 1)[-1]]
            data = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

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
