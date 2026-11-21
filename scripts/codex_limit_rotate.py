#!/usr/bin/env python3
"""Observe structured Codex quota failures with a durable cursor.

This partial candidate observes only. Supply explicit ``--api``, ``--ledger``
and ``--bridge-data``. ``--execute`` persists observations; it does not enable
provider switching or Worker effects. Run periodically with the same ledger.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen


PAGE = 100
MAX_PAGES = 1000
MAX_PENDING = 4096
MAX_AGE = 300


class Uncertain(RuntimeError):
    """The available facts do not justify an automatic action."""


def _object(value, label):
    if not isinstance(value, dict):
        raise Uncertain(f"{label}: expected object")
    return value


class Pan:
    def __init__(self, base):
        parsed = urlsplit(base)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("--api must be an HTTP URL")
        self.base = base.rstrip("/")

    def get(self, path):
        request = Request(self.base + path, headers={"Accept": "application/json"})
        with urlopen(request, timeout=10) as response:
            return _object(json.load(response), path)

    def events(self, cursor):
        return self.get(f"/api/automation/events?after={cursor}&limit={PAGE}")

    def session(self, sid):
        # Bounded history still includes the persisted lastResult identity.
        return self.get(f"/api/sessions/{quote(sid, safe='')}?historyLimit=1")

    def inventory(self):
        workers = self.get("/api/list").get("workers")
        sessions = self.get("/api/sessions?summary=1").get("sessions")
        if not isinstance(workers, list) or not isinstance(sessions, list):
            raise Uncertain("invalid inventory")
        summaries = {s.get("id"): s for s in sessions if isinstance(s, dict)}
        result = {}
        for worker in workers:
            if not isinstance(worker, dict):
                raise Uncertain("invalid worker")
            sid = worker.get("sessionId")
            s = summaries.get(sid)
            if (isinstance(sid, str) and isinstance(s, dict) and s.get("adapter") == "codex"
                    and worker.get("status") in {"idle", "running"}):
                if sid in result or not isinstance(worker.get("workerId"), str) or type(worker.get("generation")) is not int:
                    raise Uncertain("ambiguous worker inventory")
                result[sid] = {"workerId": worker["workerId"], "generation": worker["generation"],
                               "status": worker["status"]}
        return result


def valid_issue(event):
    if not isinstance(event, dict) or event.get("type") != "runtime.issue.v1":
        return None
    p = event.get("payload")
    if not isinstance(p, dict) or (p.get("adapter"), p.get("classification"), p.get("confidence")) != (
            "codex", "codex_quota_exhausted", "structured"):
        return None
    c = p.get("correlation")
    if not isinstance(c, dict) or not isinstance(p.get("issueId"), str) or event.get("id") != p["issueId"]:
        return None
    if any(not isinstance(c.get(k), str) or not c[k] for k in ("sessionId", "workerId", "runtimeEpoch")):
        return None
    if any(type(c.get(k)) is not int or c[k] < 1 for k in ("generation", "taskSeq", "executionSeq")):
        return None
    system = event.get("system", {})
    if not isinstance(system, dict) or any(k in system and system[k] != c.get(k) for k in ("sessionId", "workerId", "taskId")):
        return None
    return {"issueId": p["issueId"], "correlation": c}


def correlate(issue, detail):
    """Return matched, pending, or stale; no prose or generic 429 inference."""
    c = issue["correlation"]
    if detail.get("id") != c["sessionId"] or detail.get("adapter") != "codex":
        return "stale"
    last = detail.get("lastResult")
    if not isinstance(last, dict):
        return "pending"
    keys = ("workerId", "generation", "taskSeq", "executionSeq")
    if any(last.get(k) != c[k] for k in keys) or (c.get("taskId") is not None and last.get("taskId") != c["taskId"]):
        # The worker may still be finishing and lastResult can be the previous run.
        if detail.get("workerId") == c["workerId"] and detail.get("workerStatus") == "running":
            return "pending"
        return "stale"
    if last.get("status") != "error" or not isinstance(last.get("terminalKey"), str) or not last["terminalKey"]:
        return "stale"
    diagnostic = last.get("reportDiagnostic")
    terminal_issue = diagnostic.get("runtimeIssue") if isinstance(diagnostic, dict) else None
    if not isinstance(terminal_issue, dict) or terminal_issue.get("issueId") != issue["issueId"]:
        return "stale"
    if terminal_issue.get("correlation") != c:
        return "stale"
    if (not isinstance(last.get("historyEpoch"), str) or not last["historyEpoch"]
            or type(last.get("historyRevision")) is not int
            or detail.get("historyEpoch") != last["historyEpoch"]
            or detail.get("historyRevision") != last["historyRevision"]):
        return "stale"
    return "matched"


def choose(snapshot, now):
    """Return current/alternative/wait/unknown using fresh, complete windows."""
    if not isinstance(snapshot, dict) or snapshot.get("status") != "known":
        return {"decision": "unknown"}
    at = snapshot.get("observedAt")
    if type(at) not in (int, float) or not math.isfinite(at) or not 0 <= now - at <= MAX_AGE:
        return {"decision": "unknown"}
    rows = snapshot.get("accounts")
    if not isinstance(rows, list) or not rows:
        return {"decision": "unknown"}
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"] or row["id"] in seen:
            return {"decision": "unknown"}
        seen.add(row["id"])
        for key in ("fiveHour", "week"):
            w = row.get(key)
            if not isinstance(w, dict):
                return {"decision": "unknown"}
            used, reset = w.get("usedPercent"), w.get("resetsAt")
            if (type(used) not in (int, float) or not math.isfinite(used) or not 0 <= used <= 100
                    or type(reset) not in (int, float) or not math.isfinite(reset) or reset <= now):
                return {"decision": "unknown"}
    current = snapshot.get("currentAccountId")
    if current not in seen:
        return {"decision": "unknown"}
    usable = [r for r in rows if all(r[k]["usedPercent"] < 100 for k in ("fiveHour", "week"))]
    if any(r["id"] == current for r in usable):
        return {"decision": "current", "provider": current}
    if usable:
        usable.sort(key=lambda r: (r["week"]["resetsAt"], r["week"]["usedPercent"], r["fiveHour"]["usedPercent"], r["id"]))
        return {"decision": "switch", "provider": usable[0]["id"], "expected": current}
    # An account is usable only after every exhausted window has reset.
    wake = min(max(r[k]["resetsAt"] for k in ("fiveHour", "week") if r[k]["usedPercent"] >= 100) for r in rows)
    return {"decision": "wait", "until": wake + 300}


class Ledger:
    def __init__(self, path, execute):
        self.path = Path(path)
        self.execute = execute
        if self.path.exists():
            self.data = _object(json.loads(self.path.read_text(encoding="utf-8")), "ledger")
            if self.data.get("version") != 1:
                raise Uncertain("unsupported ledger version")
        else:
            self.data = {"version": 1, "cursor": None, "pending": {}, "seen": {}, "batches": []}

    def save(self):
        if not self.execute:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(prefix=self.path.name + ".", suffix=".tmp", dir=self.path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(self.data, stream, ensure_ascii=False, sort_keys=True)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.path)
        finally:
            if os.path.exists(name):
                os.unlink(name)


@contextmanager
def ledger_lock(path, execute):
    """Serialize all readers/writers sharing an active ledger across processes."""
    if not execute:
        yield
        return
    path = Path(str(path) + ".lock")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as stream:
        stream.seek(0, os.SEEK_END)
        if stream.tell() == 0:
            stream.write(b"0")
            stream.flush()
        stream.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            stream.seek(0)
            if os.name == "nt":
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def page(api, cursor):
    response = api.events(cursor)
    rows, next_cursor = response.get("events"), response.get("nextAfter")
    if not isinstance(rows, list) or len(rows) > PAGE or type(next_cursor) is not int:
        raise Uncertain("invalid event page")
    previous = cursor
    for row in rows:
        if not isinstance(row, dict) or type(row.get("seq")) is not int or row["seq"] <= previous:
            raise Uncertain("invalid event sequence")
        previous = row["seq"]
    if next_cursor != previous:
        raise Uncertain("invalid next cursor")
    return rows, next_cursor


def observe(api, ledger):
    state = ledger.data
    if state["cursor"] is None:
        # Start at the current tip. Never treat retained historical events as new.
        cursor = 0
        for _ in range(MAX_PAGES):
            rows, cursor = page(api, cursor)
            if len(rows) < PAGE:
                state["cursor"] = cursor
                ledger.save()
                return
        raise Uncertain("event tip exceeds bounded scan")
    cursor = state["cursor"]
    for _ in range(MAX_PAGES):
        rows, next_cursor = page(api, cursor)
        for row in rows:
            issue = valid_issue(row.get("event"))
            if issue and issue["issueId"] not in state["seen"]:
                state["pending"].setdefault(issue["issueId"], issue)
                if len(state["pending"]) > MAX_PENDING:
                    raise Uncertain("pending issue capacity reached")
        state["cursor"] = cursor = next_cursor
        ledger.save()
        if len(rows) < PAGE:
            break
    else:
        raise Uncertain("event backlog exceeds bounded scan")
    for iid, issue in list(state["pending"].items()):
        detail = api.session(issue["correlation"]["sessionId"])
        outcome = correlate(issue, detail)
        if outcome == "pending":
            continue
        if outcome == "matched":
            last = detail["lastResult"]
            terminal_key = last["terminalKey"]
            # Several issue samples belonging to the same terminal count once.
            if not any(v.get("terminalKey") == terminal_key and v.get("sessionId") == detail["id"]
                       for v in state["seen"].values()):
                inventory = api.inventory()
                c = issue["correlation"]
                target = inventory.get(c["sessionId"])
                if not target or target["workerId"] != c["workerId"] or target["generation"] != c["generation"]:
                    outcome = "stale"
                else:
                    candidate = {"trigger": issue, "terminalKey": terminal_key,
                        "targetSessionId": detail["id"], "historyEpoch": last.get("historyEpoch"),
                        "historyRevision": last.get("historyRevision")}
                    active = next((b for b in reversed(state["batches"])
                                   if b["status"] in {"observed_only", "waiting_reset"}), None)
                    if active is None:
                        state["batches"].append({"targets": [candidate], "workers": inventory,
                                                 "status": "observed_only"})
                    else:
                        for sid, worker in inventory.items():
                            previous = active["workers"].get(sid)
                            if previous and (previous["workerId"], previous["generation"]) != (worker["workerId"], worker["generation"]):
                                active["status"] = "identity_conflict"
                            else:
                                active["workers"].setdefault(sid, worker)
                        active["targets"].append(candidate)
        state["seen"][iid] = {"outcome": outcome, "sessionId": detail.get("id"),
                              "terminalKey": (detail.get("lastResult") or {}).get("terminalKey")}
        if len(state["seen"]) > MAX_PENDING:
            raise Uncertain("terminal identity capacity reached")
        del state["pending"][iid]
        ledger.save()


def inspect_quota(ledger, bridge, now=time.time):
    """Sample through the existing read-only bridge; never issue a switch."""
    from packages.automation.quota_provider import sample

    waiting = [b for b in ledger.data["batches"] if b["status"] == "waiting_reset"]
    if waiting and all(now() < b["quotaDecision"]["until"] for b in waiting):
        return {"decision": "wait", "until": min(b["quotaDecision"]["until"] for b in waiting)}
    gates = bridge.settings.gates("codex")
    disabled = {pid for pid, value in gates.items() if value}
    _, snapshot = sample(bridge, disabled, now, time.monotonic() + 30)
    decision = choose(snapshot, now())
    for batch in ledger.data["batches"]:
        if batch["status"] in {"observed_only", "waiting_reset"}:
            if batch["status"] == "waiting_reset" and now() < batch["quotaDecision"]["until"]:
                continue
            batch["quotaDecision"] = decision
            batch["status"] = "waiting_reset" if decision["decision"] == "wait" else "observed_only"
    ledger.save()
    return decision


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api", required=True, help="explicit Pan base URL")
    parser.add_argument("--ledger", required=True, type=Path, help="dedicated durable ledger")
    parser.add_argument("--bridge-data", required=True, type=Path, help="cc-switch bridge data directory")
    parser.add_argument("--execute", action="store_true", help="enable durable ledger writes")
    args = parser.parse_args(argv)
    try:
        with ledger_lock(args.ledger, args.execute):
            ledger = Ledger(args.ledger, args.execute)
            observe(Pan(args.api), ledger)
            if ledger.data["batches"]:
                sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
                from packages.cc_switch_bridge.provider import Bridge
                inspect_quota(ledger, Bridge(str(args.bridge_data)))
            print(json.dumps(ledger.data, ensure_ascii=False, sort_keys=True))
    except (OSError, ValueError, Uncertain) as exc:
        print(f"observation stopped: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
