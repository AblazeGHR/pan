"""Production bundle in an owned Chromium, authenticated isolated service."""
import json
import os
import secrets
import socket
import subprocess

from packages.automation.auth import UserAuth
from packages.jobs.window import command_window_options
from tests import test_real_queue_http_e2e as h


def test_behavior_policy_production_chromium(tmp_path, monkeypatch):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port not in {8767, 8768}
    monkeypatch.setattr(h, "PORT", port)
    monkeypatch.setattr(h, "SERVER_LAUNCHER", h.ROOT / "tests/support/automation_http_server.py")
    root = tmp_path / "browser-service"; root.mkdir()
    (root / "config.json").write_text(json.dumps({"qq": {"enabled": False}, "wechat": {"enabled": False},
        "remote": {"enabled": False}, "tailscale": {"startupEnabled": False}, "lan": {"startupEnabled": False}}))
    password = "Aa1!" + secrets.token_urlsafe(24)
    UserAuth(root / "automation").initialize(password)
    runtime = h._PanRuntime(root)
    try:
        runtime.start()
        env = dict(os.environ, PAN_TEST_POLICY_KEY=password)
        script = h.ROOT / "packages/web/e2e/error-policy-behavior.mjs"
        result = subprocess.run(["node", str(script), runtime.base_url, str(tmp_path)],
            cwd=h.ROOT / "packages/web", env=env, capture_output=True, text=True, timeout=90,
            **command_window_options())
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        runtime.stop()
