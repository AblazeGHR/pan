"""Owned service, real Worker, restricted IPC and independent synthetic watcher."""
import json
import os
import secrets
import socket
import subprocess
import sys

import httpx
import pytest

from packages.automation.auth import UserAuth
from packages.jobs.window import command_window_options
from packages.web import script_auth
from packages.cc_switch_bridge.rotation import PanScriptIPC
from tests import test_real_queue_http_e2e as h


@pytest.mark.skipif(os.name != "nt", reason="restricted owner-only script IPC is Windows-only")
@pytest.mark.parametrize("fault", [None, "save-cancel", "publish", "report", "ordinary", "ordinary-offline", "wait-offline", "always-offline", "unknown-response"])
def test_quota_illegal_to_same_incident_wake_consumed_once(tmp_path, monkeypatch, fault):
    ordinary = fault in {'ordinary', 'ordinary-offline', 'wait-offline', 'always-offline', 'unknown-response'}
    offline = fault in {'ordinary-offline', 'wait-offline', 'always-offline'}
    waiting = fault in {'wait-offline', 'always-offline'}
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port not in {8767, 8768}
    monkeypatch.setattr(h, "PORT", port)
    monkeypatch.setattr(h, "SERVER_LAUNCHER", h.ROOT / "tests/support/automation_http_server.py")
    monkeypatch.setenv("PAN_E2E_ROTATION_CODEX", "1")
    if fault and not ordinary:
        monkeypatch.setenv("PAN_E2E_POLICY_FAULT", fault)
    root = tmp_path / "owned-service"; root.mkdir()
    wake_text = "Resume configured quota incident"
    (root / "config.json").write_text(json.dumps({"qq": {"enabled": False}, "wechat": {"enabled": False},
        "remote": {"enabled": False}, "tailscale": {"startupEnabled": False}, "lan": {"startupEnabled": False},
        "codex": {"models": ["synthetic-model"], "model": "synthetic-model"},
        "ui": {"behavior": {"autoLockIllegalQueue": False}, "terminalBehavior": {
            "illegalByErrorType": (["codex_error_payload/usageLimitExceeded"] if not ordinary else [])}},
        "session_lifecycle": {"wakeMessage": wake_text}}), encoding="utf-8")
    rules = [{"method": m, "path": p} for m, p in sorted(script_auth.RULES)]
    script_auth.initialize(root, "watcher", {"enabled": True, "targetMode": "codex", "sessions": [], "rules": rules})
    password = "Aa1!" + secrets.token_urlsafe(24)
    UserAuth(root / "automation").initialize(password)
    runtime = h._PanRuntime(root)
    client = httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=10)
    try:
        runtime.start()
        login = client.post("/api/automation/login", json={"key": password}, headers={"Origin": runtime.base_url})
        assert login.status_code == 200
        auth = {"Authorization": "Bearer " + login.json()["token"]}
        def request(method, path, body=None):
            response = client.request(method, path, json=body, headers=auth)
            assert response.status_code == 200, response.text
            return response.json()
        created = request("POST", "/api/sessions", {"name": "quota-policy-ta", "adapter": "codex",
            "model": "synthetic-model", "permissionMode": "read-only", "mcpServers": []})
        sid = created["id"]
        api = PanScriptIPC(root, "watcher")
        watcher = [sys.executable, str(h.ROOT / "tests/support/rotation_watcher_fixture.py"),
            "--script-profile", "watcher", "--script-data-dir", str(root), "--ledger", str(root / "ledger.json"),
            "--bridge-data", str(root / "synthetic-provider"), "--execute"]
        def scan():
            proc = subprocess.run(watcher, cwd=h.ROOT, capture_output=True, text=True, timeout=45,
                                  **command_window_options())
            assert proc.returncode == 0, proc.stdout + proc.stderr
            return json.loads((root / "ledger.json").read_text(encoding="utf-8"))
        assert not scan()["batches"]  # Start at tip, never replay retained history.
        # Legacy ledgers remain readable; unknown effects from another Session
        # must not suppress this Session's newly matched incident.
        ledger_path = root / "ledger.json"
        retained = json.loads(ledger_path.read_text(encoding="utf-8"))
        retained["batches"].append({"status": "settled", "workers": {"other-synthetic-session": {
            "workerId": "worker-1", "generation": 0, "restart": {"status": "unknown_duplicate"}}},
            "targets": [{"targetSessionId": "other-synthetic-session", "terminalKey": "older-terminal",
                         "continuation": {"status": "unknown", "clientMessageId": "original-unknown"}}]})
        ledger_path.write_text(json.dumps(retained), encoding="utf-8")
        request("PATCH", f"/api/sessions/{sid}/queue/paused", {"paused": True})
        inputs = (("first", "Synthetic quota trigger"),) if ordinary else (("first", "Synthetic quota trigger"), ("old", "Old backlog"))
        for key, text in inputs:
            assert request("POST", f"/api/sessions/{sid}/queue", {"text": text, "clientMessageId": key})["ok"]
        request("POST", "/api/spawn", {"sessionId": sid})
        request("PATCH", f"/api/sessions/{sid}/queue/paused", {"paused": False})
        if ordinary:
            h._wait_for(lambda: (api.session(sid).get("lastResult") or {}).get("status") == "error", timeout=30, label="ordinary quota terminal")
            live = next(w for w in request("GET", "/api/list")["workers"] if w["sessionId"] == sid)
            persisted_terminal = api.session(sid)["lastResult"]
            request("POST", f"/api/sessions/{sid}/worker/delayed-restart?existing_worker_only=true", {})
            previous_worker = (live["workerId"], live["generation"])
            def replacement():
                rows = request("GET", "/api/list")["workers"]
                return next((w for w in rows if w["sessionId"] == sid and (w["workerId"], w["generation"]) != previous_worker and w["status"] == "idle"), None)
            live = h._wait_for(replacement, timeout=20, label="current Session Worker replaced before watcher intake")
            assert api.session(sid)["lastResult"] == persisted_terminal
            retained["batches"][0]["workers"]["other-synthetic-session"].update(workerId=live["workerId"], generation=live["generation"])
            ledger_path.write_text(json.dumps(retained), encoding="utf-8")
        else:
            state = h._wait_for(lambda: (d if (d := api.session(sid)).get("currentIncident") else None), timeout=30,
                                label="quota terminal and Illegal committed")
            assert state["illegalOffline"] and state["lastResult"]["status"] == "error"
            if fault and not ordinary:
                h._wait_for(lambda: (root / "policy-faults.jsonl").exists() and 'stop-enter' in (root / "policy-faults.jsonl").read_text(),
                            timeout=15, label="durable decision schedules stop despite terminal fault")
            else:
                h._wait_for(lambda: not any(w["sessionId"] == sid for w in request("GET", "/api/list")["workers"]),
                            timeout=15, label="original Worker safely offline")
            request("POST", f"/api/sessions/{sid}/queue", {"text": "Later command", "clientMessageId": "later"})
            metadata = json.loads((root / "sessions" / (sid + ".json")).read_text(encoding="utf-8"))
            assert [row["text"] for row in metadata["queue_pending"]] == ["Old backlog", "Later command"]
            assert all(row.get("queueLockSource") == "illegal" for row in metadata["queue_pending"])
        control = root / 'synthetic-provider' / 'control.json'
        if fault == 'unknown-response':
            control.write_text(json.dumps({'loseWakeResponse':True}))
            request('PATCH', f'/api/sessions/{sid}/queue/paused', {'paused':True})
        if waiting:
            control.write_text(json.dumps({'now':1000, 'used':{'synthetic-a':100, 'synthetic-b':100}}))
        def take_offline():
            request('PATCH', f'/api/sessions/{sid}/queue/paused', {'paused':True})
            before = api.session(sid)['lastResult']
            request('POST', f'/api/sessions/{sid}/worker/kill', {})
            assert api.session(sid)['lastResult'] == before
            assert not any(w['sessionId']==sid for w in request('GET','/api/list')['workers'])
        if offline and fault != 'wait-offline':
            take_offline()
        if waiting:
            first_wait = scan()
            assert first_wait['batches'][-1]['status']=='waiting_reset'
            assert first_wait['batches'][-1]['quotaDecision']['until']==1500
            if fault == 'wait-offline': take_offline()
            control.write_text(json.dumps({'now':1499, 'used':{'synthetic-a':100, 'synthetic-b':20}}))
            assert scan()['batches'][-1]['status']=='waiting_reset'
            control.write_text(json.dumps({'now':1500, 'used':{'synthetic-a':100, 'synthetic-b':20}}))
        state = scan()
        if fault == 'unknown-response':
            original_unknown = state['batches'][-1]['targets'][0]['continuation']
            assert original_unknown['status']=='unknown' and state['batches'][-1]['status']!='settled'
            queue=request('GET', f'/api/sessions/{sid}/queue')
            assert queue['queuePaused'] and len(queue['items'])==1
            assert queue['items'][0]['text']==wake_text
            original_queue_id=queue['items'][0]['id']  # Test-only API observation, not a script receipt query.
            again_unknown=scan()
            assert again_unknown['batches'][-1]['targets'][0]['continuation']==original_unknown
            assert again_unknown['batches'][-1]['status']!='settled'
            assert len((root/'synthetic-provider/wake-requests.jsonl').read_text().splitlines())==1
            request('PATCH', f'/api/sessions/{sid}/queue/paused', {'paused':False})
        if offline:
            pending = request('GET', f'/api/sessions/{sid}/queue')
            target_row = state['batches'][-1]['targets'][0]['continuation']
            assert pending['queuePaused'] and any(row['id']==target_row['queueItemId'] for row in pending['items'])
            request('PATCH', f'/api/sessions/{sid}/queue/paused', {'paused':False})
        if fault and not ordinary:
            (root / "release-policy-stop").touch()
        assert state["batches"][0] == retained["batches"][0]
        batch = state["batches"][-1]; target, = batch["targets"]
        if not ordinary:
            assert not batch["workers"]  # The incident path does not restart unrelated Sessions.
        assert target["continuation"]["status"] == ('unknown' if fault == 'unknown-response' else 'queued')
        queue_item_id = original_queue_id if fault == 'unknown-response' else target['continuation']['queueItemId']
        native_log = root / "workdirs" / "quota-policy-ta" / "rotation-native-rpc.jsonl"
        def native():
            return [json.loads(line) for line in native_log.read_text(encoding="utf-8").splitlines()]
        expected_texts = ["Synthetic quota trigger", wake_text] if ordinary else ["Synthetic quota trigger", wake_text, "Old backlog", "Later command"]
        received = h._wait_for(lambda: (rows if len(rows := native()) >= len(expected_texts) else None), timeout=30,
                               label="Wake and queued commands consumed by successor")
        assert [row["text"] for row in received] == expected_texts
        assert received[0]["pid"] != received[1]["pid"]
        assert received[0]['syntheticAccount']=='synthetic-a' and received[1]['syntheticAccount']=='synthetic-b'

        h._wait_for(lambda: not api.session(sid)["illegalOffline"], label="successor ready clears Illegal")
        again = scan()
        assert again["batches"][-1]["targets"][0]["continuation"] == target["continuation"]
        assert native() == received
        if fault and not ordinary:
            stages = [json.loads(line)["stage"] for line in (root / "policy-faults.jsonl").read_text().splitlines()]
            assert stages.count("stop-enter") == stages.count("stop-return") == 1
            assert {"save-cancel": "committed-save-cancel", "publish": "publish-failure", "report": "report-failure"}[fault] in stages
        assert len((root / "synthetic-provider" / "switches.jsonl").read_text().splitlines()) == 1
        history = [json.loads(line) for line in (root / "sessions" / (sid + ".history.jsonl")).read_text(encoding="utf-8").splitlines()]
        delivered = [row for row in history if queue_item_id in row.get("queueItemIds", [])]
        assert len(delivered) == 1 and delivered[0]["clientMessageId"] == target["continuation"]["clientMessageId"]
        if fault == 'unknown-response':
            assert again['batches'][-1]['targets'][0]['resolution']=='superseded'
            assert len((root/'synthetic-provider/wake-requests.jsonl').read_text().splitlines())==1
        (tmp_path / "consumption-proof.json").write_text(json.dumps({"queueItemId": queue_item_id, "continuation": target["continuation"],
            "native": received, "switchCount": 1, "historyMessageId": delivered[0]["messageId"]}, indent=2), encoding="utf-8")
    finally:
        client.close()
        runtime.stop()
