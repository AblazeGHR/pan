"""Deterministic owned-service policy terminal fault boundaries, tests only."""
import asyncio
import json


def install(root):
    import os
    from packages.core import worker
    mode = os.environ.get("PAN_E2E_POLICY_FAULT")
    fired = set()
    def record(stage):
        with (root / "policy-faults.jsonl").open("a", encoding="utf-8") as out:
            out.write(json.dumps({"stage": stage}) + "\n")
    flush = worker._flush_history_now
    async def save(*args, **kwargs):
        await flush(*args, **kwargs)
        if mode == "save-cancel" and kwargs.get("policy_terminal") and "save" not in fired:
            fired.add("save"); record("committed-save-cancel")
            raise asyncio.CancelledError()
    worker._flush_history_now = save
    publish = worker._publish_terminal_events
    async def broadcast(w, terminal, s):
        if mode == "publish" and w._policy_stop_pending and "publish" not in fired:
            fired.add("publish"); record("publish-failure")
            raise RuntimeError("synthetic policy publish failure")
        return await publish(w, terminal, s)
    worker._publish_terminal_events = broadcast
    report = worker._enqueue_report
    async def delivery(*args, **kwargs):
        diagnostic = kwargs.get("diagnostic") or {}
        if mode == "report" and diagnostic.get("runtimeIssue") and "report" not in fired:
            fired.add("report"); record("report-failure")
            raise RuntimeError("synthetic policy report failure")
        return await report(*args, **kwargs)
    worker._enqueue_report = delivery
    stop = worker._stop_policy_worker
    async def stopping(w):
        record("stop-enter")
        # Keep the real stop boundary open while the external watcher admits Wake.
        while not (root / "release-policy-stop").exists():
            await asyncio.sleep(.01)
        await stop(w)
        record("stop-return")
    worker._stop_policy_worker = stopping
