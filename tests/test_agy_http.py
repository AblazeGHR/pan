from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time

import httpx
import psutil
import pytest
from websockets.sync.client import connect

from packages.jobs.window import command_window_options
from tests.support.authorization import authenticate_user_requests


ROOT = Path(__file__).resolve().parents[1]
USE_PLAYWRIGHT_CHROMIUM = os.environ.get("AGY_E2E_PLAYWRIGHT") == "1"


def wait_for(check, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := check():
            return result
        time.sleep(0.03)
    pytest.fail("isolated AGY condition did not become true")


class Runtime:
    def __init__(self, root, port):
        self.data_root = root
        self.base_url = f"http://127.0.0.1:{port}"
        self.ws_url = f"ws://127.0.0.1:{port}/ws"
        self.process = None
        self.port = port
        authenticate_user_requests(self)

    def request(self, method, path, **kwargs):
        response = httpx.request(method, self.base_url + path, timeout=10, trust_env=False, **kwargs)
        response.raise_for_status()
        return response.json()

    def calls(self):
        log = self.data_root / "wire.jsonl"
        return [json.loads(line) for line in log.read_text(encoding="utf8").splitlines()] if log.exists() else []

    def isolated_environment(self):
        # Copy only OS/Python prerequisites and point all user data at the fixture.
        allowed = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "LANG"}
        env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
        home = self.data_root / "home"
        home.mkdir(exist_ok=True)
        env.update(dict.fromkeys(("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
                                  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
                                  "TEMP", "TMP", "TMPDIR"), str(home)))
        return env

    def start(self):
        env = self.isolated_environment()
        env.update(AGY_FIXTURE_ROOT=str(self.data_root), PYTHONPATH=str(ROOT),
                   PAN_PYTHON=sys.executable, PAN_API_URL=self.base_url, PAN_PORT=str(self.port),
                   PYTHONNOUSERSITE="1")
        with (self.data_root / "pan.log").open("wb") as log:
            self.process = subprocess.Popen(
                [sys.executable, "-m", "tests.support.agy_http_server", "--port", str(self.port),
                 "--data-root", str(self.data_root)],
                cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT, **command_window_options(),
            )


@pytest.fixture
def runtime(tmp_path):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    assert port not in (8767, 8768)
    runtime = Runtime(tmp_path, port)
    runtime.start()

    def ready():
        assert runtime.process.poll() is None, (tmp_path / "pan.log").read_text(errors="replace")
        try:
            return runtime.request("GET", "/api/health")
        except httpx.HTTPError:
            return None

    try:
        wait_for(ready)
        yield runtime
    finally:
        owned = psutil.Process(runtime.process.pid).children(recursive=True) if runtime.process.poll() is None else []
        try:
            if runtime.process.poll() is None:
                assert runtime.request("POST", "/__test/stop-owned-runtime") == {"ok": True}
            assert runtime.process.wait(timeout=15) == 0
            _, alive = psutil.wait_procs(owned, timeout=3)
            assert not alive, f"unreaped fixture processes: {[proc.pid for proc in alive]}"
            with socket.socket() as probe:
                assert probe.connect_ex(("127.0.0.1", port)) != 0
            print(f"AGY isolated HTTP port={port} exit=0 owned descendants released")
        finally:
            for proc in reversed(owned):
                if proc.is_running():
                    proc.kill()
            if runtime.process.poll() is None:
                runtime.process.kill()
                runtime.process.wait(timeout=5)


def recv(ws, condition, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        event = json.loads(ws.recv(timeout=max(0.01, deadline - time.monotonic())))
        if condition(event):
            return event
    pytest.fail("expected dashboard stream event was not received")


def ws_connect(runtime):
    return connect(runtime.ws_url, additional_headers=runtime.user_headers(), open_timeout=5, proxy=None)


def start(runtime, session_id):
    result = runtime.request("POST", "/api/spawn", json={"sessionId": session_id})
    assert "error" not in result, result
    return result


def enqueue(runtime, session_id, text):
    ack = runtime.request("POST", "/api/send", json={"sessionId": session_id, "text": text, "source": "user"})
    assert "error" not in ack, ack
    return ack


def result(ws, session_id):
    return recv(ws, lambda e: e.get("type") == "worker.result" and e.get("sessionId") == session_id)


def interaction(ws, session_id, event_type):
    return recv(ws, lambda e: e.get("sessionId") == session_id and e.get("event", {}).get("type") == event_type)


def test_agy_normal_http_approval_cancel_reconnect(runtime):
    get = lambda path: runtime.request("GET", path)
    post = lambda path, payload: runtime.request("POST", path, json=payload)
    diagnostics = get("/api/cli/status")
    assert "agy" in diagnostics["available"]
    assert get("/api/adapter/config?adapter=agy")["supportedSettings"] == []
    workdir = runtime.data_root / "project"
    workdir.mkdir()
    created = post("/api/sessions", {"adapter": "agy", "name": "agy-ordinary", "workdir": str(workdir)})
    assert created.get("adapter") == "agy", created
    sid = created["id"]
    start(runtime, sid)
    with ws_connect(runtime) as ws:
        enqueue(runtime, sid, "approve")
        delta = recv(ws, lambda e: e.get("sessionId") == sid and e.get("event", {}).get("delta"))
        assert delta["event"]["content"] == "live "
        approval = interaction(ws, sid, "approval.request")["event"]
        assert approval["params"]["availableDecisions"] == ["accept", "decline"]
        assert "synthetic" in approval["params"]["reason"]
    control = f"/api/sessions/{sid}/worker/control"
    with ws_connect(runtime) as ws:
        # Dashboard reconnect replays just the live approval card.
        ws.send(json.dumps({"type": "sync_interactive", "sessionIds": [sid]}))
        replay = interaction(ws, sid, "approval.request")
        assert replay["event"]["request_id"] == approval["request_id"]
        payload = {"type": "permission_response", "request_id": approval["request_id"]}
        assert "error" in post(control, {**payload, "decision": "acceptForSession"})
        assert post(control, {**payload, "decision": "accept"})["status"] == "control sent"
        interaction(ws, sid, "approval.resolved")
        assert result(ws, sid)["result"] == "live once"
        assert "error" in post(control, {**payload, "decision": "accept"})

        enqueue(runtime, sid, "deny")
        deny = interaction(ws, sid, "approval.request")["event"]
        assert post(control, {**payload, "request_id": deny["request_id"],
                              "decision": "decline"})["status"] == "control sent"
        assert result(ws, sid)["result"] == "live deny"
        enqueue(runtime, sid, "cancel")
        interaction(ws, sid, "approval.request")
        assert post(f"/api/sessions/{sid}/worker/interrupt", {})["status"] == "interrupted"
        assert result(ws, sid)["status"] == "cancelled"

        enqueue(runtime, sid, "quota")
        quota = result(ws, sid)
        assert quota["status"] == "error" and "quota" in quota["result"]
        enqueue(runtime, sid, "disconnect")
        lost = result(ws, sid)
        assert lost["status"] == "error" and "connection closed" in lost["result"]
        before = runtime.calls()
        start(runtime, sid)
        enqueue(runtime, sid, "继续")
        assert result(ws, sid)["result"] == "hello 继续"
        assert "error" not in post(f"/api/sessions/{sid}/worker/restart", {})
        enqueue(runtime, sid, "next")
        assert result(ws, sid)["result"] == "hello next"
    calls = runtime.calls()
    assert [c["method"] for c in calls if c.get("method")] == [
        "initialize", "session/new", "session/prompt", "session/prompt", "session/prompt",
        "session/cancel", "session/prompt", "session/prompt", "initialize", "session/load",
        "session/prompt", "initialize", "session/load", "session/prompt",
    ]
    assert [c["id"] for c in before if c.get("method") == "session/prompt"] == [3, 4, 5, 6, 7]
    assert [c["result"]["outcome"].get("optionId") for c in calls if c.get("id") == "permission"] == [
        "once", "deny", None,
    ]
    assert all(c["error"]["code"] == -32601 for c in calls if c.get("id") == "file")
    session_new = next(c for c in calls if c.get("method") == "session/new")
    assert any(mcp["name"] == "pan" for mcp in session_new["params"]["mcpServers"])
    history = get(f"/api/sessions/{sid}/history")
    assert "historical replay" not in json.dumps(history)
    assert "partial" in json.dumps(history)
    assert sum(e.get("content") == "hello next" for e in history["history"]) == 1
    assert get(f"/api/sessions/{sid}")["cliSessionId"] == "synthetic-provider-session"
    for pid in {c["pid"] for c in calls if c.get("event") == "started"} - {calls[-1]["pid"]}:
        wait_for(lambda: not psutil.pid_exists(pid))


def test_agy_missing_old_and_login(runtime):
    for marker, text in (("missing", "not found"), ("old", "does not expose")):
        flag = runtime.data_root / marker
        flag.write_text("print('Usage: agy [flags]')", encoding="utf8")
        status = runtime.request("GET", "/api/cli/status")
        assert "agy" not in status["available"]
        agy = next(entry for entry in status["adapters"] if entry["name"] == "agy")
        assert not agy["available"]
        if marker == "missing":
            assert agy["missing"] == [str(runtime.data_root / "missing-agy")]
        else:
            assert text in agy["error"]
        flag.unlink()
    (runtime.data_root / "needs-login").touch()
    created = runtime.request("POST", "/api/sessions", json={"adapter": "agy", "name": "agy-auth", "mcpServers": []})
    assert "error" not in created, created
    sid = created["id"]
    start(runtime, sid)
    with ws_connect(runtime) as ws:
        enqueue(runtime, sid, "authentication")
        failure = result(ws, sid)
        assert failure["status"] == "error"
        assert "agy login" in failure["result"]
        assert "must-stay-in-runtime" not in json.dumps(failure)
    assert [c["method"] for c in runtime.calls() if c.get("method")] == ["initialize", "session/new"]


def test_agy_mcp_session_create_uses_registered_adapter(runtime, monkeypatch):
    from packages.mcp import server

    monkeypatch.setattr(server, "_api", lambda method, path, body: runtime.request(method, path, json=body))
    created = server.session_create("agy-mcp-entry", adapter="agy", plugin_bindings=[])
    assert created.get("adapter") == "agy", created
    sid = created["id"]
    with ws_connect(runtime) as ws:
        enqueue(runtime, sid, "from MCP")
        assert result(ws, sid)["result"] == "hello from MCP"
    assert [c["method"] for c in runtime.calls() if c.get("method")] == [
        "initialize", "session/new", "session/prompt",
    ]


@pytest.mark.skipif(
    not USE_PLAYWRIGHT_CHROMIUM and not os.environ.get("AGY_E2E_CHROME"),
    reason="requires AGY_E2E_PLAYWRIGHT=1 or a local AGY_E2E_CHROME executable",
)
def test_agy_real_browser(runtime):
    from packages.automation.auth import UserAuth
    from tests.support.auth_credentials import provision

    assert (ROOT / "packages" / "web" / "dist" / "index.html").is_file(), "build packages/web before running AGY Chromium"
    env = runtime.isolated_environment()
    # Branded Chrome must resolve Windows' default data location before it
    # will allow DevTools against Playwright's separate temporary profile.
    app_data = Path(env["USERPROFILE"]) / "AppData"
    browser_paths = {"APPDATA": app_data / "Roaming", "LOCALAPPDATA": app_data / "Local",
                     "TEMP": app_data / "Local" / "Temp", "TMP": app_data / "Local" / "Temp"}
    for key, path in browser_paths.items():
        path.mkdir(parents=True, exist_ok=True)
        env[key] = str(path)
    command = ["node", str(ROOT / "tests" / "support" / "agy_browser.mjs"), runtime.base_url]
    if USE_PLAYWRIGHT_CHROMIUM:
        assert os.environ.get("PLAYWRIGHT_BROWSERS_PATH"), "set PLAYWRIGHT_BROWSERS_PATH to the installed Playwright browsers"
        env["PLAYWRIGHT_BROWSERS_PATH"] = os.environ["PLAYWRIGHT_BROWSERS_PATH"]
    else:
        command.append(os.environ["AGY_E2E_CHROME"])

    password = provision(UserAuth(runtime.data_root / "automation"))
    result = subprocess.run(
        command, env=env, input=password, text=True, capture_output=True, check=False, timeout=45,
        cwd=ROOT, **command_window_options(),
    )
    assert result.returncode == 0, result.stderr
    print(result.stdout.strip())
    wire = runtime.calls()
    assert any(call.get("method") == "session/prompt" for call in wire)
    assert any(call.get("result") == {"outcome": {"outcome": "selected", "optionId": "once"}} for call in wire)
