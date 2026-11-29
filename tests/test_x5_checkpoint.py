"""Current product admission and owned authenticated HTTP/WS; no provider."""
import json
import os
from pathlib import Path
import subprocess

import httpx
import pytest

from packages.core import platform
from packages.web import terminal_api


@pytest.mark.parametrize("target", ["win32", "linux", "darwin", "freebsd"])
def test_ordinary_terminal_runtime_obeys_own_capability(target):
    runtime = terminal_api.build_runtime(env={}, platform=target, host="127.0.0.1")
    supported = platform.supports("terminal.local", target)
    assert runtime.enabled is supported
    if not supported:
        with pytest.raises(terminal_api.GateRejected) as error:
            runtime.check_ready()
        assert (error.value.status_code, error.value.code) == (501, "unsupported_platform")
    if target in {"linux", "darwin"}:
        assert platform.supports("terminal.native", target) is False
        assert platform.supports("terminal.detach", target) is False


@pytest.mark.parametrize("adapter", ["cbc", "kimi", "codex"])
def test_local_admission_does_not_admit_session_tui(monkeypatch, adapter):
    from packages.web import server, native_control_api
    from packages.core import session, worker
    monkeypatch.setattr(platform, "supports", lambda name, *args: name == "terminal.local")
    monkeypatch.setattr(server, "_ensure_manifest_fresh", lambda: None)
    with pytest.raises(ValueError, match="unsupported_platform"):
        server._build_session_params(
            {"name": "rejected", "adapter": adapter, "nativeControl": True},
            resolve_workdir=False,
        )
    monkeypatch.setattr(native_control_api, "_enter", lambda request: (object(), None))
    monkeypatch.setattr(session, "get", lambda *args, **kwargs: pytest.fail("Session lookup before platform denial"))
    target, response = native_control_api._target(object(), "unused")
    assert target is None and response.status_code == 501
    assert json.loads(response.body)["error"]["code"] == "unsupported_platform"
    from types import SimpleNamespace
    assert worker._native_platform_error(SimpleNamespace(adapter_config={"native_control": True}))


@pytest.mark.skipif(
    os.name == "nt" or not platform.supports("terminal.local"),
    reason="Dedicated authenticated POSIX acceptance runs on Linux/macOS; Windows has the owned regression",
)
def test_product_authenticated_http_ws_and_browser(tmp_path):
    from tests.test_terminal_pan_lifecycle_ma import Pan
    from websockets.sync.client import connect
    from websockets.exceptions import InvalidStatus

    (tmp_path / "config.json").write_text(json.dumps({"plugin_manifests": [], "qq": {}}), encoding="utf-8")
    pan = Pan(tmp_path)
    tid = None
    try:
        pan.start()
        assert pan.client.get("/api/platform").json()["capabilities"]["terminal.local"] is True
        with httpx.Client(base_url=pan.base, trust_env=False) as public:
            assert public.get("/api/terminals").status_code == 401
            assert public.post("/api/terminals", json={}).status_code == 401
        assert pan.client.post("/api/terminals", json={}, headers={"Origin": "http://invalid.example"}).status_code == 403
        response = pan.client.post("/api/terminals", json={"cwd": str(tmp_path)})
        assert response.status_code == 200, response.text
        tid = response.json()["result"]["terminal_id"]
        with pytest.raises(InvalidStatus):
            with connect(f"ws://127.0.0.1:{pan.port}/ws/terminal/{tid}", origin=pan.base):
                pytest.fail("Unauthenticated WebSocket accepted")
        pan.command(tid, "echo CP_X5_AUTHENTICATED\r" if os.name == "nt" else "echo CP_X5_AUTHENTICATED\n")
        repo = Path(__file__).resolve().parents[1]
        env = dict(os.environ, PAN_TEST_TERMINAL_AUTH=pan.auth_headers["Authorization"])
        result = subprocess.run(
            ["node", str(repo / "packages/web/e2e/cp-x5-terminal.mjs"), pan.base],
            cwd=repo, env=env, capture_output=True, text=True, encoding="utf-8", timeout=90,
        )
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        if pan.process is not None and pan.process.poll() is None:
            try:
                if tid is not None:
                    response = pan.client.post(f"/api/terminals/{tid}/close", json={})
                    assert response.status_code == 200, response.text
            finally:
                pan.stop()
        pan.client.close()
