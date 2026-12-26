from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from uuid import uuid4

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
        self.profile_name = "home"
        authenticate_user_requests(self)

    def request(self, method, path, *, timeout=10, **kwargs):
        response = httpx.request(method, self.base_url + path, timeout=timeout, trust_env=False, **kwargs)
        response.raise_for_status()
        return response.json()

    def calls(self, *, include_catalog=False):
        log = self.data_root / "wire.jsonl"
        rows = [json.loads(line) for line in log.read_text(encoding="utf8").splitlines()] if log.exists() else []
        return [row for row in rows if include_catalog or not row.get("catalog")]

    def isolated_environment(self):
        # Copy only OS/Python prerequisites and point all user data at the fixture.
        allowed = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "LANG"}
        env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
        home = self.data_root / self.profile_name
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

    def restart_owned_server(self):
        children = psutil.Process(self.process.pid).children(recursive=True)
        assert self.request("POST", "/__test/stop-owned-runtime") == {"ok": True}
        assert self.process.wait(timeout=15) == 0
        _, alive = psutil.wait_procs(children, timeout=3)
        assert not alive
        self.start()
        wait_for(lambda: self.health_if_ready())

    def health_if_ready(self):
        try:
            return self.request("GET", "/api/health")
        except httpx.HTTPError:
            assert self.process.poll() is None
            return None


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


def config_path(runtime, name):
    created = runtime.request("POST", "/api/sessions", json={"adapter": "agy", "name": name, "mcpServers": []})
    return created["id"], f"/api/sessions/{created['id']}/agy-settings"


def config_command(runtime, path, action, **params):
    return runtime.request("POST", path, json={"action": action, "requestId": uuid4().hex, **params})


def config_set(snapshot, config_id, value):
    return {**{key: snapshot[key] for key in ("workerId", "generation", "connectionId", "revision")},
            "configId": config_id, "value": value}


def option_snapshot(runtime, path):
    return {item["id"]: (item["currentValue"], [choice["value"] for choice in item["options"]])
            for item in runtime.request("GET", path)["options"]}


def methods(runtime):
    return [call["method"] for call in runtime.calls() if call.get("method")]


NATIVE_LIST = "/api/adapters/agy/sessions"
NATIVE_IMPORT = NATIVE_LIST + "/import"


def native_fixture(runtime):
    directory = runtime.data_root / "native-cwd"
    directory.mkdir()
    (runtime.data_root / "native-import").touch()
    return {"session_id": "native-selected", "cwd": str(directory)}


def native_owned_processes_retired(runtime):
    for pid in {call["pid"] for call in runtime.calls()}:
        assert not psutil.pid_exists(pid), f"Temporary AGY ACP process {pid} was not retired"


def test_agy_native_import_replays_and_reopens_same_official_id(runtime):
    selection = native_fixture(runtime)
    (runtime.data_root / "native-request-permissions").touch()
    (runtime.data_root / "resume").touch()
    listed = runtime.request("GET", NATIVE_LIST)
    assert listed["loadSupported"] is True and listed["total"] == 3
    assert listed["sessions"][0]["session_id"] == selection["session_id"]
    assert listed["sessions"][0]["workDir"] == selection["cwd"]
    assert listed["sessions"][-1]["importBlockedReason"]
    assert methods(runtime) == ["initialize", "session/list", "session/list"]
    list_calls = [call for call in runtime.calls() if call.get("method") == "session/list"]
    assert [call["params"] for call in list_calls] == [{}, {"cursor": "page : α"}]
    assert list_calls[0]["pid"] == list_calls[1]["pid"]
    native_owned_processes_retired(runtime)

    imported = runtime.request("POST", NATIVE_IMPORT, json=selection)
    assert imported["adapter"] == "agy" and imported["cliSessionId"] == selection["session_id"]
    assert imported["workdir"] == selection["cwd"] and imported["omittedHistoryBlocks"] == 1
    sid = imported["id"]
    path = f"/api/sessions/{sid}"
    prior = runtime.request("GET", path)["history"]
    assert [(row["role"], row["content"]) for row in prior] == [
        ("user", "Original CLI question"), ("thinking", "Original CLI thought"),
        ("tool", "Historical tool title"), ("assistant", "Historic CLI answer"),
    ]
    assert prior[-1]["nativeItemId"] == "external-answer"
    assert len({row["messageId"] for row in prior}) == 4
    assert methods(runtime) == ["initialize", "session/list", "session/list",
                                "initialize", "session/list", "session/list", "session/load", "session/close"]
    wire = runtime.calls()
    assert next(call for call in wire if call.get("id") == "history-permission")["result"] == {"outcome": {"outcome": "cancelled"}}
    assert next(call for call in wire if call.get("id") == "history-file")["error"]["code"] == -32601
    import_pid = next(call["pid"] for call in wire if call.get("method") == "session/load")
    native_owned_processes_retired(runtime)

    with ws_connect(runtime) as ws:
        start(runtime, sid)
        enqueue(runtime, sid, "first after import")
        assert result(ws, sid)["result"] == "hello first after import"
    wire = runtime.calls()
    assert methods(runtime)[-3:] == ["initialize", "session/resume", "session/prompt"]
    resumed, sent = [call for call in wire if call.get("method") in {"session/resume", "session/prompt"}]
    assert resumed["pid"] == sent["pid"] != import_pid
    assert resumed["params"] == {"sessionId": selection["session_id"], "cwd": selection["cwd"], "mcpServers": []}
    assert sent["params"]["sessionId"] == selection["session_id"]
    assert sent["params"]["prompt"] == [{"type": "text", "text": "first after import"}]

    runtime.request("PATCH", path + "/queue/paused", json={"paused": True})
    assert runtime.request("POST", path + "/queue", json={"text": "keep the queued draft"})["ok"]
    before_history = runtime.request("GET", path)["history"]
    before_queue = runtime.request("GET", path + "/queue")
    seen = methods(runtime)
    assert runtime.request("POST", NATIVE_IMPORT, json=selection)["errorCode"] == "already_imported"
    assert runtime.request("POST", NATIVE_IMPORT, json={**selection, "force": True})["errorCode"] == "agy_reimport_unsupported"
    assert methods(runtime) == seen
    assert runtime.request("GET", path)["history"] == before_history
    assert runtime.request("GET", path + "/queue")["items"] == before_queue["items"]


def test_agy_native_import_rechecks_source_and_cleans_up_on_failure(runtime):
    selection = native_fixture(runtime)
    root = runtime.data_root
    elsewhere = root / "elsewhere"
    elsewhere.mkdir()
    for cwd in ("native-cwd", str(root.parent)):
        assert runtime.request("POST", NATIVE_IMPORT, json={**selection, "cwd": cwd})["errorCode"] == "agy_invalid_workdir"
    assert methods(runtime) == []
    assert runtime.request("POST", NATIVE_IMPORT, json={**selection, "cwd": str(elsewhere)})["errorCode"] == "agy_source_unavailable"
    assert runtime.request("POST", NATIVE_IMPORT, json={**selection, "session_id": "native-extra"})["errorCode"] == "agy_additional_directories"
    assert "session/load" not in methods(runtime)

    assert runtime.request("GET", NATIVE_LIST)["total"] == 3
    for marker, expected in (
        ("native-disappeared", "agy_source_unavailable"), ("native-moved", "agy_source_changed"),
        ("no-load", "agy_load_unsupported"), ("load-fails", "agy_source_unavailable"),
        ("native-empty-history", "agy_empty_history"), ("native-other-id", "agy_transport_failed"),
        ("native-close-fails", "agy_request_failed"), ("native-fail-save", "agy_store_failed"),
    ):
        flag = root / marker
        flag.touch()
        offset = len(methods(runtime))
        reply = runtime.request("POST", NATIVE_IMPORT, json=selection)
        assert reply.get("errorCode") == expected, (marker, reply)
        if marker in {"native-disappeared", "native-moved", "no-load"}:
            assert "session/load" not in methods(runtime)[offset:]
        assert runtime.request("GET", "/api/sessions?summary=1")["sessions"] == []
        assert list((root / "sessions").glob("ses_*")) == []
        native_owned_processes_retired(runtime)
        flag.unlink()
    assert not {"session/prompt", "session/new", "session/resume"} & set(methods(runtime))


def test_agy_native_list_capability_errors_and_empty_result(runtime):
    native_fixture(runtime)
    unsigned = httpx.get(runtime.base_url + NATIVE_LIST, timeout=5, trust_env=False)
    assert unsigned.status_code == 401 and methods(runtime) == []
    for marker, expected in (("missing", "agy_cli_missing"), ("needs-login", "agy_login_required"),
                             ("no-native-list", "agy_list_unsupported"), ("native-loop", "agy_transport_failed")):
        flag = runtime.data_root / marker
        flag.touch()
        failure = runtime.request("GET", NATIVE_LIST)
        assert failure["errorCode"] == expected
        assert "must-stay-in-runtime" not in json.dumps(failure)
        flag.unlink()
        native_owned_processes_retired(runtime)
    (runtime.data_root / "empty-native-list").touch()
    assert runtime.request("GET", NATIVE_LIST) == {"sessions": [], "total": 0, "loadSupported": True}
    (runtime.data_root / "no-load").touch()
    assert runtime.request("GET", NATIVE_LIST)["loadSupported"] is False
    assert set(methods(runtime)) == {"initialize", "session/list"}


def test_agy_native_concurrent_import_commits_once(runtime):
    selection = native_fixture(runtime)
    root = runtime.data_root
    (root / "native-hold-load").touch()
    with ThreadPoolExecutor(2) as executor:
        first = executor.submit(runtime.request, "POST", NATIVE_IMPORT, json=selection)
        try:
            wait_for((root / "native-load-entered").exists)
            second = executor.submit(runtime.request, "POST", NATIVE_IMPORT, json=selection)
            assert runtime.request("GET", "/api/sessions?summary=1")["sessions"] == []
        finally:
            (root / "native-release-load").touch()
        assert first.result()["cliSessionId"] == selection["session_id"]
        assert second.result()["errorCode"] == "already_imported"
    assert methods(runtime).count("session/load") == 1
    assert len(runtime.request("GET", "/api/sessions?summary=1")["sessions"]) == 1
    native_owned_processes_retired(runtime)


def test_agy_native_import_refuses_directory_replaced_during_replay(runtime):
    selection = native_fixture(runtime)
    root = runtime.data_root
    original = Path(selection["cwd"])
    (root / "native-hold-load").touch()
    with ThreadPoolExecutor(1) as executor:
        pending = executor.submit(runtime.request, "POST", NATIVE_IMPORT, json=selection)
        try:
            wait_for((root / "native-load-entered").exists)
            original.rename(root / "previous-directory")
            original.mkdir()
        finally:
            (root / "native-release-load").touch()
        assert pending.result()["errorCode"] == "agy_source_changed"
    assert methods(runtime)[-2:] == ["session/load", "session/close"]
    assert runtime.request("GET", "/api/sessions?summary=1")["sessions"] == []
    native_owned_processes_retired(runtime)


def test_agy_native_import_mcp_uses_local_caller_scope(runtime):
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    from packages.web.machine_ipc import remote_permit

    selection = native_fixture(runtime)
    caller = runtime.request("POST", "/api/sessions", json={"name": "mcp-import-caller", "mcpServers": ["pan"]})
    restricted = runtime.request("POST", "/api/sessions", json={
        "name": "mcp-restricted-caller", "mcpServers": ["pan"], "panAccess": {"restrictToManaged": True},
    })
    address = json.loads((runtime.data_root / "core-ipc.json").read_text())["address"]
    assert not remote_permit("GET", NATIVE_LIST, {}, lambda _: None)
    assert not remote_permit("POST", NATIVE_IMPORT, selection, lambda _: None)

    async def call_as(principal, authorized):
        env = runtime.isolated_environment()
        env.update(PAN_PLUGIN_IPC=address, PAN_AGENT_SESSION_ID=principal["id"],
                   PAN_API_URL=runtime.base_url, PYTHONPATH=str(ROOT), PYTHONNOUSERSITE="1")
        params = StdioServerParameters(command=sys.executable, args=["-m", "packages.mcp.server"], cwd=str(ROOT), env=env)
        async with stdio_client(params) as streams, ClientSession(*streams) as mcp:
            await mcp.initialize()

            async def invoke(action, **kwargs):
                reply = await mcp.call_tool("session_import", {"adapter": "agy", "action": action, **kwargs})
                assert not reply.isError, reply
                return reply.structuredContent or json.loads(reply.content[0].text)

            listed = await invoke("list_sessions")
            if not authorized:
                assert listed["error"]["code"] == "permission_denied"
                assert (await invoke("import", **selection))["error"]["code"] == "permission_denied"
                return
            assert listed["sessions"][0]["session_id"] == selection["session_id"]
            imported = await invoke("import", **selection)
            assert imported["cliSessionId"] == selection["session_id"]
            assert (await invoke("import", **selection))["errorCode"] == "already_imported"
            await asyncio.to_thread(runtime.request, "POST", "/api/readonly", json={
                "sessionId": imported["id"], "readonlySession": True,
            })
            assert (await invoke("import", **selection))["error"]["code"] == "readonly_session"

    asyncio.run(call_as(restricted, False))
    assert methods(runtime) == []
    asyncio.run(call_as(caller, True))
    assert methods(runtime).count("session/load") == 1
    native_owned_processes_retired(runtime)


def test_agy_create_to_configure_checks_effective_startup_prompt(runtime):
    body = {"adapter": "agy", "name": "startup-settings", "mcpServers": []}
    sessions = "/api/sessions"
    ordinary = runtime.request("POST", sessions, json={
        **body, "prepareAgySettings": True, "systemPrompt": "synthetic startup rules",
    })
    assert ordinary["systemPrompt"] == "synthetic startup rules"
    path = f"/api/sessions/{ordinary['id']}/agy-settings"
    snapshot = runtime.request("GET", path)
    assert snapshot["status"] == "unopened" and "startup prompt" in snapshot["openBlockedReason"]
    assert config_command(runtime, path, "open")["outcome"] == "rejected"
    assert methods(runtime) == []

    configurable = runtime.request("POST", sessions, json={
        **body, "name": "empty-startup-settings", "prepareAgySettings": True, "systemPrompt": "",
    })
    assert configurable["adapter"] == "agy" and not configurable.get("systemPrompt")
    path = f"/api/sessions/{configurable['id']}/agy-settings"
    assert "openBlockedReason" not in runtime.request("GET", path)
    assert methods(runtime) == []
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    assert methods(runtime) == ["initialize", "session/new"]


def test_agy_cold_settings_prepares_startup_without_sending_it(runtime):
    created = runtime.request("POST", "/api/sessions", json={
        "adapter": "agy", "name": "agy-cold-startup", "systemPrompt": "isolated startup prompt",
    })
    path = f"/api/sessions/{created['id']}"
    catalog = runtime.request("GET", "/api/adapter/config?adapter=agy")
    assert catalog["modelEfforts"] == {
        "fixture-small": ["quick", "balanced"], "fixture-large": ["deep", "max"], "fixture-fixed": [],
    }
    assert runtime.request("GET", path + "/agy-settings")["status"] == "unopened"
    denied = runtime.request("PATCH", path, json={"model": "fixture-fixed", "effort": "balanced"})
    assert "error" in denied
    saved = runtime.request("PATCH", path, json={"model": "fixture-small", "effort": "balanced", "permissionMode": "plan"})
    assert saved["effort"] == "balanced" and saved["permissionMode"] == "plan"
    assert not methods(runtime)
    assert all(call.get("method") != "session/prompt" for call in runtime.calls(include_catalog=True))
    with ws_connect(runtime) as ws:
        start(runtime, created["id"])
        result(ws, created["id"])
    assert methods(runtime).count("session/prompt") == 1
    wire = [call for call in runtime.calls() if call.get("method") in ("session/set_config_option", "session/prompt")]
    assert [(call["params"]["configId"], call["params"]["value"]) for call in wire[:-1]] == [
        ("mode", "plan"), ("thought_level", "balanced"),
    ]
    assert wire[-1]["params"]["prompt"] == [{"type": "text", "text": "isolated startup prompt"}]


def test_agy_catalog_projects_the_official_mode_default(runtime):
    (runtime.data_root / "default-plan").touch()
    directory = runtime.request("GET", "/api/adapter/config?adapter=agy")
    assert directory["permissionModes"][0]["value"] != "plan"
    assert directory["defaultPermissionMode"] == "plan"
    created = runtime.request("POST", "/api/sessions", json={
        "adapter": "agy", "name": "agy-mode-default", "model": "fixture-large",
    })
    assert not created["permissionMode"]
    assert not methods(runtime)
    with ws_connect(runtime) as ws:
        start(runtime, created["id"])
        enqueue(runtime, created["id"], "respect official default")
        assert result(ws, created["id"])["status"] == "done"
    selection = runtime.request("GET", f"/api/sessions/{created['id']}/agy-settings")
    assert next(item["currentValue"] for item in selection["options"] if item["id"] == "mode") == "plan"
    assert all(call["params"].get("configId") != "mode" for call in runtime.calls()
               if call.get("method") == "session/set_config_option")


def test_agy_cold_websocket_spawn_leaves_other_requests_responsive(runtime):
    (runtime.data_root / "hold-catalog").touch()
    # The release is produced only after the competing HTTP call succeeds.
    with connect(runtime.ws_url + "/agent", additional_headers=runtime.user_headers(),
                 open_timeout=5, proxy=None) as ws:
        ws.send(json.dumps({"type": "spawn", "name": "agy-ws-cold", "adapter": "agy",
                            "model": "fixture-large"}))
        wait_for(lambda: (runtime.data_root / "catalog-entered").exists())
        try:
            assert runtime.request("GET", "/api/health", timeout=2)
        finally:
            (runtime.data_root / "catalog-release").touch()
        spawned = recv(ws, lambda e: e.get("type") in ("worker.spawned", "error"))
        assert spawned["type"] == "worker.spawned", spawned
    assert "session/prompt" not in methods(runtime)


def test_agy_offline_patch_uses_one_snapshot_even_after_catalog_invalidation(runtime):
    sid, _ = config_path(runtime, "snapshot-before-expiry")
    (runtime.data_root / "catalog-single-read").touch()
    path = f"/api/sessions/{sid}"
    saved = runtime.request("PATCH", path, json={"model": "fixture-large", "effort": "max"})
    assert (saved["model"], saved["effort"]) == ("fixture-large", "max")
    assert (runtime.data_root / "catalog-single-read-used").exists()
    observed = runtime.request("GET", path + "?view=metadata")
    assert observed["runtimeSettings"]["status"] == "unopened"
    assert not methods(runtime)


def test_agy_catalog_refresh_keeps_paused_work_and_retires_the_probe(runtime):
    created = runtime.request("POST", "/api/sessions", json={
        "adapter": "agy", "name": "agy-cold-paused", "systemPrompt": "retain startup rules",
    })
    path = f"/api/sessions/{created['id']}"
    assert "error" not in runtime.request("PATCH", path + "/queue/paused", json={"paused": True})
    queued = runtime.request("POST", path + "/queue", json={"text": "wait in queue"})
    assert queued["ok"] is True
    url = "/api/adapter/config?adapter=agy"
    login = runtime.data_root / "needs-login"
    login.touch()
    failure = runtime.request("GET", url)
    assert "agy login" in failure["catalogError"]
    assert failure["models"] == []
    login.unlink()
    found = runtime.request("GET", url + "&refresh=true")
    assert found["models"] and "catalogError" not in found
    probes = runtime.calls(include_catalog=True)
    assert runtime.request("GET", url) == found
    assert runtime.calls(include_catalog=True) == probes
    assert runtime.request("GET", path + "/agy-settings")["status"] == "unopened"
    assert runtime.request("GET", path + "/queue")["items"][0]["text"] == "wait in queue"
    assert not methods(runtime)
    (runtime.data_root / "no-options").touch()
    empty = runtime.request("GET", url + "&refresh=true")
    assert empty["models"] == [] and empty["supportedSettings"] == []
    refreshed = [item for item in runtime.calls(include_catalog=True) if item.get("method")]
    loads = [row for row in refreshed if row["method"] == "session/load"]
    assert [row["params"]["sessionId"] for row in loads] == ["synthetic-settings-catalog"]
    assert all(row["method"] != "session/prompt" for row in refreshed)
    assert all(not psutil.pid_exists(row["pid"]) for row in refreshed)


def test_agy_catalog_recovers_its_known_id_after_server_restart_and_close_failure(runtime):
    url = "/api/adapter/config?adapter=agy"
    (runtime.data_root / "catalog-close-fails").touch()
    assert "session/close" in runtime.request("GET", url)["catalogError"]
    original = [call for call in runtime.calls(include_catalog=True) if call.get("method") == "session/new"]
    assert len(original) == 1 and not psutil.pid_exists(original[0]["pid"])
    (runtime.data_root / "catalog-close-fails").unlink()
    runtime.restart_owned_server()
    assert runtime.request("GET", url)["models"]
    wire = runtime.calls(include_catalog=True)
    assert sum(call.get("method") == "session/new" for call in wire) == 1
    reopened = next(call for call in wire if call.get("method") == "session/load")
    assert reopened["params"] == {
        "sessionId": "synthetic-settings-catalog", "cwd": original[0]["params"]["cwd"], "mcpServers": [],
    }
    assert reopened["pid"] != original[0]["pid"]
    assert not methods(runtime)


def test_agy_catalog_does_not_reuse_a_conversation_in_another_host_profile(runtime):
    url = "/api/adapter/config?adapter=agy"
    first = runtime.request("GET", url)
    assert "fixture-large" in first["models"]
    runtime.profile_name = "alternate-home"
    (runtime.data_root / "no-options").touch()
    runtime.restart_owned_server()
    assert runtime.request("GET", url)["models"] == []
    calls = runtime.calls(include_catalog=True)
    created = [call for call in calls if call.get("method") == "session/new"]
    assert len(created) == 2
    assert created[0]["params"]["cwd"] != created[1]["params"]["cwd"]
    assert all(call.get("method") != "session/load" for call in calls)


def test_agy_catalog_does_not_reissue_unknown_create_after_restart(runtime):
    url = "/api/adapter/config?adapter=agy"
    (runtime.data_root / "lose-catalog-new").touch()
    assert "catalogError" in runtime.request("GET", url)
    calls = runtime.calls(include_catalog=True)
    assert sum(call.get("method") == "session/new" for call in calls) == 1
    (runtime.data_root / "lose-catalog-new").unlink()
    runtime.restart_owned_server()
    rejected = runtime.request("GET", url + "&refresh=true")
    assert "unconfirmed" in rejected["catalogError"]
    assert not rejected["models"]
    assert runtime.calls(include_catalog=True) == calls


def test_agy_catalog_choice_rejected_at_first_execution_never_sends_prompt(runtime):
    created = runtime.request("POST", "/api/sessions", json={
        "adapter": "agy", "name": "reject-saved-mode", "model": "fixture-small",
        "effort": "balanced", "permissionMode": "accept-edits",
    })
    assert created["permissionMode"] == "accept-edits"
    assert not methods(runtime)
    with ws_connect(runtime) as ws:
        start(runtime, created["id"])
        enqueue(runtime, created["id"], "blocked prompt")
        outcome = result(ws, created["id"])
    assert "denied access" in json.dumps(outcome)
    assert "session/prompt" not in methods(runtime)
    snapshot = runtime.request("GET", f"/api/sessions/{created['id']}?view=metadata")
    assert snapshot["runtimeSettings"]["status"] == "error"
    assert snapshot["permissionMode"] == "accept-edits"


def test_standard_session_settings_use_live_ownership_and_provider_receipts(runtime):
    sid, private_path = config_path(runtime, "standard-settings")
    other, _ = config_path(runtime, "different-settings")
    path = f"/api/sessions/{sid}"
    assert runtime.request("GET", path + "?view=metadata")["runtimeSettings"]["status"] == "unopened"
    assert runtime.request("PATCH", path, json={"model": "unknown-model"})["error"]
    assert methods(runtime) == []
    assert config_command(runtime, private_path, "open")["outcome"] == "confirmed"

    def selection(snapshot, **values):
        identity = {key: snapshot[key] for key in ("workerId", "generation", "connectionId", "revision")}
        return {"runtimeSettings": {**identity, "requestId": uuid4().hex}, **values}

    first = runtime.request("GET", path + "?view=metadata")["runtimeSettings"]
    assert runtime.request("PATCH", f"/api/sessions/{other}", json=selection(first, model="fixture-large"))["error"]
    assert runtime.request("PATCH", path, json=selection(first, model="fixture-large", effort="max"))["error"]
    assert methods(runtime) == ["initialize", "session/new"]
    selected = runtime.request("PATCH", path, json=selection(first, model="fixture-large"))
    assert (selected["outcome"], selected["model"], selected["effort"]) == ("confirmed", "fixture-large", "deep")

    # The old Effort was available when the user opened the picker. Model changes
    # can remove it before the user's next click.
    assert runtime.request("PATCH", path, json=selection(first, effort="balanced"))["outcome"] == "rejected"
    current = selected["runtimeSettings"]
    assert runtime.request("PATCH", path, json=selection(current, effort="balanced"))["outcome"] == "rejected"
    assert runtime.request("PATCH", path, json=selection(current, permissionMode="plan"))["error"]
    assert methods(runtime) == ["initialize", "session/new", "session/set_config_option"]
    changed = runtime.request("PATCH", path, json=selection(current, effort="max"))
    assert changed["effort"] == "max"
    latest = runtime.request("GET", path + "?view=metadata")
    assert latest["model"] == "fixture-large"
    assert latest["effort"] == "max"
    assert latest["permissionMode"] == "default"
    assert [e["params"]["value"] for e in runtime.calls() if e.get("method") == "session/set_config_option"] == [
        "fixture-large", "max",
    ]


def test_agy_standard_mcp_settings_read_apply_and_approval_boundary(runtime):
    import asyncio
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    sid = runtime.request("POST", "/api/sessions", json={
        "adapter": "agy", "name": "mcp-settings", "mcpServers": ["pan"],
    })["id"]
    private_path = f"/api/sessions/{sid}/agy-settings"

    async def exercise():
        address = json.loads((runtime.data_root / "core-ipc.json").read_text(encoding="utf-8"))["address"]
        env = {**runtime.isolated_environment(), "PAN_PLUGIN_IPC": address, "PAN_AGENT_SESSION_ID": sid,
               "PAN_API_URL": runtime.base_url, "PYTHONPATH": str(ROOT), "PYTHONNOUSERSITE": "1"}
        params = StdioServerParameters(command=sys.executable, args=["-m", "packages.mcp.server"],
                                      cwd=str(ROOT), env=env)
        async with stdio_client(params) as streams, ClientSession(*streams) as mcp:
            async def call(name, args):
                result = await mcp.call_tool(name, args)
                assert not result.isError, name
                return result.structuredContent if result.structuredContent is not None else json.loads(result.content[0].text)

            await mcp.initialize()
            metadata = {"session_id": sid, "view": "metadata"}
            initial = await call("session_get", metadata)
            error = initial.get("error")
            assert "runtimeSettings" in initial, {
                "fields": sorted(initial), "code": error.get("code") if isinstance(error, dict) else None,
            }
            assert initial["runtimeSettings"]["status"] == "unopened"
            saved = await call("session_update", {"session_id": sid, "model": "fixture-small", "effort": "balanced"})
            assert saved["model"] == "fixture-small" and saved["effort"] == "balanced"
            denied = await call("session_update", {"session_id": sid, "permission_mode": "plan"})
            assert "confirmation" in denied["error"]
            assert methods(runtime) == []
            assert (await asyncio.to_thread(config_command, runtime, private_path, "open"))["outcome"] == "confirmed"
            snapshot = (await call("session_get", metadata))["runtimeSettings"]
            catalog = await call("model_catalog", {"adapter": "agy", "session_id": sid})
            assert catalog["runtimeSettings"] == snapshot
            version = {key: snapshot[key] for key in ("workerId", "generation", "connectionId", "revision")}
            change = {"session_id": sid, "runtime_settings": {**version, "requestId": uuid4().hex}}
            denied = await call("session_update", {**change, "permission_mode": "plan"})
            assert "confirmation" in denied["error"]
            changed = await call("session_update", {**change, "model": "fixture-large"})
            assert changed["outcome"] == "confirmed" and changed["effort"] == "deep"
            assert (await call("session_get", metadata))["model"] == "fixture-large"
            assert (await call("session_update", {**change, "effort": "balanced"}))["outcome"] == "rejected"

    asyncio.run(exercise())
    assert methods(runtime) == ["initialize", "session/new", "session/set_config_option", "session/set_config_option"]


def test_agy_live_config_auth_new_load_and_stale_selection(runtime):
    sid, path = config_path(runtime, "agy-settings")
    assert runtime.request("GET", path)["status"] == "unopened"
    projection = runtime.request("GET", "/api/model-catalog?adapter=agy")["adapters"][0]
    assert projection["sessionSettings"]["status"] == "runtime_values"
    assert methods(runtime) == []

    needs_login = runtime.data_root / "needs-login"
    needs_login.touch()
    auth = config_command(runtime, path, "open")
    assert auth["outcome"] == "rejected" and "agy login" in auth["error"]
    assert "must-stay-in-runtime" not in json.dumps(auth)
    needs_login.unlink()
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    assert methods(runtime) == ["initialize", "session/new", "initialize", "session/new"]
    before = runtime.request("GET", path)
    assert before["status"] == "ready"
    assert option_snapshot(runtime, path)["thought_level"] == ("quick", ["quick", "balanced"])

    assert config_command(runtime, path, "set", **config_set(before, "model", "fixture-large"))["outcome"] == "confirmed"
    assert option_snapshot(runtime, path)["thought_level"] == ("deep", ["deep", "max"])
    assert config_command(runtime, path, "set", **config_set(before, "thought_level", "balanced"))["outcome"] == "rejected"
    current = runtime.request("GET", path)
    assert config_command(runtime, path, "set", **config_set(current, "thought_level", "balanced"))["outcome"] == "rejected"
    denied = config_command(runtime, path, "set", **config_set(current, "mode", "accept-edits"))
    assert denied["outcome"] == "rejected" and "denied access" in denied["error"]
    assert "must-stay-in-runtime" not in json.dumps(denied)
    assert option_snapshot(runtime, path)["mode"][0] == "default"

    # Neither an archived snapshot nor a different Pan Session can authorize a set.
    other_id, other = config_path(runtime, "agy-settings-other")
    start(runtime, other_id)
    assert config_command(runtime, other, "set", **config_set(current, "mode", "plan"))["outcome"] == "rejected"
    assert "error" not in runtime.request("POST", f"/api/sessions/{sid}/worker/restart", json={})
    assert config_command(runtime, path, "set", **config_set(current, "mode", "plan"))["outcome"] == "rejected"
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    assert methods(runtime)[-2:] == ["initialize", "session/load"]
    assert option_snapshot(runtime, path)["model"][0] == "fixture-large"
    assert "session/prompt" not in methods(runtime)
    assert methods(runtime).count("session/set_config_option") == 2

    with ws_connect(runtime) as ws:
        enqueue(runtime, sid, "settings-event")
        assert result(ws, sid)["result"] == "pushed settings"
    assert option_snapshot(runtime, path)["mode"][0] == "plan"


def test_agy_settings_preview_and_initial_resume(runtime):
    (runtime.data_root / "preview-options").touch()
    (runtime.data_root / "resume").touch()
    sid, path = config_path(runtime, "agy-preview")
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    preview = runtime.request("GET", path)
    assert preview["status"] == "preview"
    assert methods(runtime) == ["initialize", "session/options"]

    assert config_command(runtime, path, "set", **config_set(preview, "model", "fixture-large"))["outcome"] == "confirmed"
    assert methods(runtime)[-1] == "session/new"
    assert runtime.calls()[-1]["params"]["configOptions"] == [{"configId": "model", "value": "fixture-large"}]
    assert option_snapshot(runtime, path)["thought_level"] == ("deep", ["deep", "max"])
    assert "error" not in runtime.request("POST", f"/api/sessions/{sid}/worker/restart", json={})

    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    assert runtime.calls()[-1]["params"]["sessionId"] == "synthetic-provider-session"
    assert methods(runtime)[-1] == "session/options"
    preview = runtime.request("GET", path)
    assert config_command(runtime, path, "set", **config_set(preview, "thought_level", "max"))["outcome"] == "confirmed"
    assert methods(runtime)[-1] == "session/resume"
    assert runtime.calls()[-1]["params"]["configOptions"] == [{"configId": "thought_level", "value": "max"}]
    assert option_snapshot(runtime, path)["thought_level"][0] == "max"
    assert "session/prompt" not in methods(runtime)


@pytest.mark.parametrize(("setup", "field", "config_id", "value", "effective", "stored", "restored"), [
    ("new", "permissionMode", "mode", "default",
     ("fixture-small", "default", "balanced"), ("fixture-small", "default", "balanced"),
     [("thought_level", "balanced")]),
    ("resume", "model", "model", "fixture-large",
     ("fixture-large", "plan", "deep"), ("fixture-large", "plan", ""), []),
    ("load", "effort", "thought_level", "quick",
     ("fixture-small", "plan", "quick"), ("fixture-small", "plan", "quick"), []),
])
def test_agy_preview_selection_takes_precedence_over_saved_value(
    runtime, setup, field, config_id, value, effective, stored, restored,
):
    sid, path = config_path(runtime, f"agy-preview-{setup}")
    session = f"/api/sessions/{sid}"
    initial = {"model": "fixture-small", "permissionMode": "plan", "effort": "balanced"}
    saved = runtime.request("PATCH", session, json=initial)
    assert {key: saved[key] for key in initial} == initial
    original_id = None
    if setup != "new":
        assert config_command(runtime, path, "open")["outcome"] == "confirmed"
        original_id = runtime.request("GET", session + "?view=metadata")["cliSessionId"]
        assert original_id == "synthetic-provider-session"
        assert "error" not in runtime.request("POST", session + "/worker/restart", json={})
    if setup == "resume":
        (runtime.data_root / "resume").touch()
    (runtime.data_root / "preview-options").touch()
    assert "error" not in runtime.request("PATCH", session + "/queue/paused", json={"paused": True})
    cursor = len(runtime.calls())
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    preview = runtime.request("GET", path)
    assert preview["status"] == "preview"
    assert methods(runtime)[-1] == "session/options"
    # A cold settings-only Worker cannot start with queued work. Add the item
    # after the preview exists, then ensure applying the choice leaves it alone.
    assert runtime.request("POST", session + "/queue", json={"text": "leave this queued"})["ok"]
    queued = runtime.request("GET", session + "/queue")["items"]
    identity = {key: preview[key] for key in ("workerId", "generation", "connectionId", "revision")}
    selection = {field: value, "runtimeSettings": {**identity, "requestId": uuid4().hex, "confirmMode": True}}
    receipt = runtime.request("PATCH", session, json=selection)
    wire = [call for call in runtime.calls()[cursor:] if call.get("method")]
    assert receipt.get("outcome") == "confirmed", (
        receipt.get("error"),
        [(call["method"], call["params"].get("configOptions") or call["params"].get("value")) for call in wire],
    )
    assert [call["method"] for call in wire[-(2 + len(restored)):]] == [
        "session/options", "session/" + setup, *["session/set_config_option"] * len(restored),
    ]
    opening = next(call for call in wire if call["method"] == "session/" + setup)
    assert opening["params"].get("sessionId") == original_id
    assert opening["params"]["configOptions"] == [{"configId": config_id, "value": value}]
    assert [(call["params"]["configId"], call["params"]["value"]) for call in wire
            if call["method"] == "session/set_config_option"] == restored
    observed = option_snapshot(runtime, path)
    assert tuple(observed[key][0] for key in ("model", "mode", "thought_level")) == effective
    reread = runtime.request("GET", session + "?view=metadata")
    # The detail response can substitute a global default for an empty effort.
    # The list summary exposes the saved fields without applying defaults.
    summary = next(row for row in runtime.request("GET", "/api/sessions")["sessions"] if row["id"] == sid)
    assert tuple(summary[key] or "" for key in initial) == stored
    assert reread["cliSessionId"] == "synthetic-provider-session"
    assert runtime.request("PATCH", session, json=selection)["outcome"] == "rejected"
    assert not any(call["method"] == "session/prompt" for call in wire)
    assert "session/prompt" not in methods(runtime)
    assert methods(runtime).count("session/new") == 1
    assert runtime.request("GET", session + "/queue")["items"] == queued


@pytest.mark.parametrize("field", ["model", "effort"])
def test_agy_preview_preserves_compatible_model_and_effort(runtime, field):
    (runtime.data_root / "shared-effort").touch()
    (runtime.data_root / "preview-options").touch()
    sid, path = config_path(runtime, f"agy-preview-compatible-{field}")
    session = f"/api/sessions/{sid}"
    if field == "model":
        initial = {"model": "fixture-small", "permissionMode": "plan", "effort": "balanced"}
        choice = "fixture-large"
        setup_options = [{"configId": "model", "value": choice}]
        restored = [("mode", "plan"), ("thought_level", "balanced")]
    else:
        initial = {"model": "fixture-large", "permissionMode": "plan", "effort": "deep"}
        choice = "balanced"
        setup_options = [{"configId": "model", "value": "fixture-large"},
                         {"configId": "thought_level", "value": choice}]
        restored = [("mode", "plan")]
    saved = runtime.request("PATCH", session, json=initial)
    assert {key: saved[key] for key in initial} == initial
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    preview = runtime.request("GET", path)
    assert preview["status"] == "preview"
    assert option_snapshot(runtime, path)["model"][0] == "fixture-small"
    identity = {key: preview[key] for key in ("workerId", "generation", "connectionId", "revision")}
    receipt = runtime.request("PATCH", session, json={
        field: choice, "runtimeSettings": {**identity, "requestId": uuid4().hex},
    })
    assert receipt["outcome"] == "confirmed"
    wire = runtime.calls()
    opening = next(call for call in wire if call.get("method") == "session/new")
    assert opening["params"]["configOptions"] == setup_options
    assert [(call["params"]["configId"], call["params"]["value"]) for call in wire
            if call.get("method") == "session/set_config_option"] == restored
    reread = runtime.request("GET", session + "?view=metadata")
    assert (reread["model"], reread["permissionMode"], reread["effort"]) == ("fixture-large", "plan", "balanced")
    assert "session/prompt" not in methods(runtime)


@pytest.mark.parametrize(("fixture", "outcome", "error"), [
    ("deny-preview-choice", "rejected", "denied access"),
    ("ignore-preview-choice", "rejected", "did not apply"),
    ("lose-preview-receipt", "unknown", "not confirmed"),
])
def test_agy_preview_failure_keeps_saved_values_and_official_id(runtime, fixture, outcome, error):
    sid, path = config_path(runtime, "agy-preview-failure")
    session = f"/api/sessions/{sid}"
    assert runtime.request("PATCH", session, json={"permissionMode": "plan"})["permissionMode"] == "plan"
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    official_id = runtime.request("GET", session + "?view=metadata")["cliSessionId"]
    assert official_id
    assert "error" not in runtime.request("POST", session + "/worker/restart", json={})
    (runtime.data_root / "preview-options").touch()
    trigger = runtime.data_root / fixture
    trigger.touch()
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    preview = runtime.request("GET", path)
    assert preview["status"] == "preview"
    identity = {key: preview[key] for key in ("workerId", "generation", "connectionId", "revision")}
    receipt = runtime.request("PATCH", session, json={
        "permissionMode": "default",
        "runtimeSettings": {**identity, "requestId": uuid4().hex, "confirmMode": True},
    })
    assert receipt["outcome"] == outcome and error in receipt["error"]
    reread = runtime.request("GET", session + "?view=metadata")
    assert (reread["permissionMode"], reread["cliSessionId"]) == ("plan", official_id)
    assert "session/prompt" not in methods(runtime)
    assert methods(runtime).count("session/new") == methods(runtime).count("session/load") == 1
    assert methods(runtime).count("session/set_config_option") == 1  # Only the original Plan setup.
    trigger.unlink()
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    reopened = runtime.request("GET", path)
    assert reopened["status"] == "preview"
    assert runtime.calls()[-1]["params"]["sessionId"] == official_id
    assert methods(runtime).count("session/load") == 1


def test_agy_preview_cancellation_during_setup_keeps_confirmed_id(runtime):
    sid, path = config_path(runtime, "agy-cancel-preview")
    session = f"/api/sessions/{sid}"
    saved = runtime.request("PATCH", session, json={"model": "fixture-small", "permissionMode": "plan"})
    assert (saved["model"], saved["permissionMode"]) == ("fixture-small", "plan")
    (runtime.data_root / "preview-options").touch()
    (runtime.data_root / "hold-config").touch()
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    preview = runtime.request("GET", path)
    request_id = uuid4().hex
    choice = {"action": "set", "requestId": request_id, **config_set(preview, "model", "fixture-large")}
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(runtime.request, "POST", path, json=choice, timeout=httpx.Timeout(10, read=45))
        wait_for(lambda: "session/set_config_option" in methods(runtime))
        cancelled = runtime.request("POST", path, json={"action": "cancel", "requestId": request_id})
        assert cancelled["outcome"] == "cancelling"
        assert pending.result(timeout=10)["outcome"] == "cancelled"
    reread = runtime.request("GET", session + "?view=metadata")
    assert (reread["model"], reread["permissionMode"]) == ("fixture-small", "plan")
    assert reread["cliSessionId"] == "synthetic-provider-session"
    assert methods(runtime) == [
        "initialize", "session/options", "session/new", "session/set_config_option", "$/cancel_request",
    ]
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    assert runtime.calls()[-1]["params"]["sessionId"] == reread["cliSessionId"]
    assert methods(runtime).count("session/new") == 1


def test_agy_settings_delayed_cancel_queue_and_invalid_receipts(runtime):
    sid, path = config_path(runtime, "agy-config-cancel")
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    old = runtime.request("GET", path)
    held = runtime.data_root / "hold-config"
    held.touch()
    request_id = uuid4().hex
    body = {"action": "set", "requestId": request_id, **config_set(old, "model", "fixture-large")}
    with ThreadPoolExecutor(max_workers=1) as pool, ws_connect(runtime) as ws:
        # The fake deliberately holds this request while the test makes other
        # HTTP calls. Leave room for Core's 40 s receipt deadline, then measure
        # the required 10 s cancellation response from the explicit cancel.
        pending = pool.submit(runtime.request, "POST", path, json=body, timeout=httpx.Timeout(10, read=45))
        wait_for(lambda: "session/set_config_option" in methods(runtime))
        assert runtime.request("GET", path)["pending"]
        assert option_snapshot(runtime, path)["model"][0] == "fixture-small"
        assert config_command(runtime, path, "cancel")["outcome"] == "rejected"
        assert config_command(runtime, path, "set", **config_set(old, "mode", "plan"))["outcome"] == "rejected"
        enqueue(runtime, sid, "queued while configuring")
        assert "session/prompt" not in methods(runtime)
        cancelled = runtime.request("POST", path, json={"action": "cancel", "requestId": request_id})
        assert cancelled["outcome"] == "cancelling"
        assert pending.result(timeout=10)["outcome"] == "cancelled"
        assert result(ws, sid)["result"] == "hello queued while configuring"
    assert methods(runtime)[-3:] == ["session/set_config_option", "$/cancel_request", "session/prompt"]
    assert option_snapshot(runtime, path)["model"][0] == "fixture-small"

    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(config_command, runtime, path, "set",
                              **config_set(runtime.request("GET", path), "model", "fixture-large"))
        wait_for(lambda: methods(runtime).count("session/set_config_option") == 2)
        assert runtime.request("GET", path)["pending"]
        assert option_snapshot(runtime, path)["model"][0] == "fixture-small"
        (runtime.data_root / "release-config").touch()
        assert pending.result(timeout=10)["outcome"] == "confirmed"
    assert option_snapshot(runtime, path)["thought_level"] == ("deep", ["deep", "max"])
    held.unlink()

    (runtime.data_root / "invalid-config-reply").touch()
    reply = config_command(runtime, path, "set", **config_set(runtime.request("GET", path), "model", "fixture-small"))
    assert reply["outcome"] == "unknown" and "not confirmed" in reply["error"]
    assert runtime.request("GET", path)["status"] == "error"
    assert option_snapshot(runtime, path) == {}


def test_agy_session_can_report_empty_config(runtime):
    (runtime.data_root / "no-options").touch()
    _, path = config_path(runtime, "agy-empty-config")
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    snapshot = runtime.request("GET", path)
    assert snapshot["status"] == "ready" and snapshot["options"] == []
    assert methods(runtime) == ["initialize", "session/new"]


def test_agy_attachment_authorization_and_text_fallback(runtime):
    (runtime.data_root / "no-media").touch()
    sid, path = config_path(runtime, "agy-attachment")
    other, _ = config_path(runtime, "agy-other-attachment")

    def upload(name, mime, body):
        return runtime.request("POST", f"/api/sessions/{sid}/attachments?filename={name}", content=body,
                               headers={**runtime.user_headers(), "Content-Type": mime})["attachmentId"]

    def queue(target, attachment):
        return runtime.request("POST", f"/api/sessions/{target}/queue", json={"parts": [
            {"type": "text", "text": "review this"},
            {"type": "attachment", "attachmentId": attachment, "__serverPath": "ignored-client-path"},
        ]})

    text_attachment = upload("owned.txt", "text/plain", b"fixture file only")
    assert queue(other, text_attachment)["ok"] is False
    unsupported = upload("unsupported.svg", "image/svg+xml", b"<svg/>")
    assert queue(sid, unsupported)["error"]["code"] == "agy_attachment_unavailable"
    assert config_command(runtime, path, "open")["outcome"] == "confirmed"
    with ws_connect(runtime) as ws:
        assert queue(sid, text_attachment)["ok"] is True
        failed = result(ws, sid)
        assert "The prompt was not sent" in failed["result"]
        assert methods(runtime) == ["initialize", "session/new"]
        enqueue(runtime, sid, "text fallback")
        assert result(ws, sid)["result"] == "hello text fallback"


def test_agy_elicitation_accept_decline_cancel_and_undeclared_modes(runtime):
    sid, _ = config_path(runtime, "agy-choices")
    start(runtime, sid)
    path = f"/api/sessions/{sid}/worker/control"
    with ws_connect(runtime) as ws:
        enqueue(runtime, sid, "ask-choice")
        question = interaction(ws, sid, "agy.elicitation")["event"]
        assert question["params"]["message"] == "Choose a synthetic review method"
        assert question["params"]["requestedSchema"]["properties"]["strategy"]["enum"] == ["fast", "careful"]
        request = {"type": "elicitation_response", "request_id": question["request_id"], "action": "accept"}
        assert runtime.request("POST", path, json={**request, "content": {"strategy": "invalid"}})["error"]
        assert runtime.request("POST", path, json={**request, "content": {"strategy": "careful"}})["status"] == "control sent"
        assert result(ws, sid)["result"] == "Fixture choice: accept"
        assert runtime.request("POST", path, json={**request, "content": {"strategy": "careful"}})["error"]

        enqueue(runtime, sid, "ask-decline")
        question = interaction(ws, sid, "agy.elicitation")["event"]
        declined = runtime.request("POST", path, json={
            "type": "elicitation_response", "request_id": question["request_id"], "action": "decline",
        })
        assert declined["status"] == "control sent"
        assert result(ws, sid)["result"] == "Fixture choice: decline"

        enqueue(runtime, sid, "ask-cancel")
        interaction(ws, sid, "agy.elicitation")
        assert runtime.request("POST", f"/api/sessions/{sid}/worker/interrupt", json={})["status"] == "interrupted"
        assert result(ws, sid)["status"] == "cancelled"

    calls = runtime.calls()
    assert [row["result"] for row in calls if row.get("id") == "choice"] == [
        {"action": "accept", "content": {"strategy": "careful"}}, {"action": "decline"}, {"action": "cancel"},
    ]
    assert [row["error"]["code"] for row in calls if row.get("id") == "url-form"] == [-32602] * 3
    assert [row["result"] for row in calls if row.get("id") == "free-form"] == [{"action": "cancel"}] * 3


def test_agy_fork_releases_distinct_child_before_continuing(runtime):
    sid, path = config_path(runtime, "agy-source")
    start(runtime, sid)
    with ws_connect(runtime) as ws:
        enqueue(runtime, sid, "before branch")
        assert result(ws, sid)["result"] == "hello before branch"

    branch_path = f"/api/sessions/{sid}/branch"
    wait_for(lambda: not runtime.request("GET", path)["turnBusy"])
    snapshot = runtime.request("GET", path)
    assert snapshot["canFork"] is True
    branched = runtime.request("POST", branch_path, json={"name": "agy-forked", "agyRuntime": snapshot})
    assert branched["cliSessionId"] == "synthetic-fork-1"
    assert branched["id"] != sid
    assert methods(runtime)[-2:] == ["session/fork", "session/close"]
    assert runtime.calls()[-1]["params"] == {"sessionId": branched["cliSessionId"]}
    assert runtime.request("POST", branch_path, json={"name": "stale", "agyRuntime": snapshot})["error"]
    assert methods(runtime).count("session/fork") == 1
    with ws_connect(runtime) as ws:
        start(runtime, branched["id"])
        enqueue(runtime, branched["id"], "after branch")
        assert result(ws, branched["id"])["result"] == "hello after branch"
    assert methods(runtime)[-3:] == ["initialize", "session/load", "session/prompt"]
    assert runtime.calls()[-1]["params"]["sessionId"] == branched["cliSessionId"]

    (runtime.data_root / "fail-fork-close").touch()
    failed = runtime.request("POST", branch_path, json={
        "name": "unconfirmed-fork", "agyRuntime": runtime.request("GET", path),
    })
    assert "releasing the forked Session" in failed["error"]
    assert not any(item["name"] == "unconfirmed-fork" for item in runtime.request("GET", "/api/sessions")["sessions"])
    assert runtime.request("GET", path)["status"] == "error"


def test_agy_normal_http_approval_cancel_reconnect(runtime):
    get = lambda path: runtime.request("GET", path)
    post = lambda path, payload: runtime.request("POST", path, json=payload)
    diagnostics = get("/api/cli/status")
    assert "agy" in diagnostics["available"]
    assert get("/api/adapter/config?adapter=agy")["supportedSettings"] == ["model", "effort", "permissionMode"]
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


requires_agy_chromium = pytest.mark.skipif(
    not USE_PLAYWRIGHT_CHROMIUM and not os.environ.get("AGY_E2E_CHROME"),
    reason="requires AGY_E2E_PLAYWRIGHT=1 or a local AGY_E2E_CHROME executable",
)


def run_agy_browser(runtime, script):
    from packages.automation.auth import UserAuth
    from tests.support.auth_credentials import provision

    assert (ROOT / "packages" / "web" / "dist" / "index.html").is_file(), "build packages/web before running AGY Chromium"
    env = runtime.isolated_environment()
    env["AGY_BROWSER_FIXTURE_ROOT"] = str(runtime.data_root)
    # Branded Chrome must resolve Windows' default data location before it
    # will allow DevTools against Playwright's separate temporary profile.
    app_data = Path(env["USERPROFILE"]) / "AppData"
    browser_paths = {"APPDATA": app_data / "Roaming", "LOCALAPPDATA": app_data / "Local",
                     "TEMP": app_data / "Local" / "Temp", "TMP": app_data / "Local" / "Temp"}
    for key, path in browser_paths.items():
        path.mkdir(parents=True, exist_ok=True)
        env[key] = str(path)
    command = ["node", str(ROOT / "tests" / "support" / script), runtime.base_url]
    if USE_PLAYWRIGHT_CHROMIUM:
        assert os.environ.get("PLAYWRIGHT_BROWSERS_PATH"), "set PLAYWRIGHT_BROWSERS_PATH to the installed Playwright browsers"
        env["PLAYWRIGHT_BROWSERS_PATH"] = os.environ["PLAYWRIGHT_BROWSERS_PATH"]
    else:
        command.append(os.environ["AGY_E2E_CHROME"])

    password = provision(UserAuth(runtime.data_root / "automation"))
    result = subprocess.run(
        command, env=env, input=password, text=True, encoding="utf-8", errors="replace",
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False, timeout=75,
        cwd=ROOT, **command_window_options(),
    )
    assert result.returncode == 0, result.stdout
    print(result.stdout.strip())


@requires_agy_chromium
def test_agy_native_import_real_browser(runtime):
    selection = native_fixture(runtime)
    run_agy_browser(runtime, "agy_import_browser.mjs")
    wire = runtime.calls()
    replay = [call for call in wire if call.get("method") == "session/load"]
    assert len(replay) == 2  # Import replay, then the fresh Worker opens the same history-capable ID.
    assert [call["params"]["sessionId"] for call in replay] == [selection["session_id"]] * 2
    assert replay[0]["pid"] != replay[1]["pid"]
    assert not psutil.pid_exists(replay[0]["pid"])
    prompt = next(call for call in wire if call.get("method") == "session/prompt")
    assert prompt["pid"] == replay[1]["pid"] and prompt["params"]["sessionId"] == selection["session_id"]
    assert prompt["params"]["prompt"] == [{"type": "text", "text": "browser continues original ID"}]
    assert "session/new" not in methods(runtime)


@requires_agy_chromium
def test_agy_real_browser(runtime):
    (runtime.data_root / "default-plan").touch()
    run_agy_browser(runtime, "agy_browser.mjs")
    wire = runtime.calls()
    assert [c["method"] for c in wire if c.get("method")] == [
        "initialize", "session/new", *["session/set_config_option"] * 3, "session/prompt",
        *["session/set_config_option"] * 2, "session/prompt",
        "initialize", "session/load", "session/prompt", "session/prompt", "session/prompt",
        "session/fork", "session/close", "initialize", "session/load", "session/prompt",
        "initialize", "session/options", "session/new", "session/set_config_option",
    ]
    assert [(c["params"]["configId"], c["params"]["value"])
            for c in wire if c.get("method") == "session/set_config_option"] == [
        ("model", "fixture-large"), ("mode", "default"), ("thought_level", "max"),
        ("mode", "accept-edits"), ("mode", "plan"), ("thought_level", "deep"),
    ]
    prompts = [c["params"]["prompt"] for c in wire if c.get("method") == "session/prompt"]
    assert [p[0]["text"] for p in prompts[:2]] == ["approve", "disconnect"]
    assert prompts[2][0]["text"].startswith("with image")
    assert prompts[2][-1]["type"] == "image" and prompts[2][-1]["mimeType"] == "image/png"
    assert [p[0]["text"] for p in prompts[3:]] == ["deny", "ask-choice", "after browser branch"]
    assert [call["params"]["sessionId"] for call in wire if call.get("method") == "session/prompt"][-1] == "synthetic-fork-1"
    assert any(call.get("result") == {"action": "accept", "content": {"strategy": "careful"}} for call in wire)
    assert not any(c.get("event") == "standalone-started" for c in wire)
    assert any(call.get("result") == {"outcome": {"outcome": "selected", "optionId": "once"}} for call in wire)
    assert any(call.get("result") == {"outcome": {"outcome": "selected", "optionId": "deny"}} for call in wire)
    preview_open = [c for c in wire if c.get("method")][-2]
    assert preview_open["params"]["configOptions"] == [{"configId": "mode", "value": "default"}]
