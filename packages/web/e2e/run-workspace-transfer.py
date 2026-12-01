"""Owned build/unit/Chromium validation. No practical service or data access."""
import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[3]
WEB = ROOT / 'packages/web'
sys.path.insert(0, str(ROOT))


def executable(path):
    resolved = shutil.which(str(path))
    if not resolved or not Path(resolved).is_file():
        raise RuntimeError(f'Executable is missing: {path}')
    return resolved


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--checks-only', action='store_true')
    parser.add_argument('--browser-only', action='store_true')
    args = parser.parse_args()
    node = executable('node')
    pnpm = Path('D:/node_npm/node_global/node_modules/pnpm/bin/pnpm.cjs')
    if not pnpm.is_file():
        raise RuntimeError('pnpm CLI is missing')
    if not args.browser_only:
        subprocess.run([node, str(pnpm), 'build'], cwd=WEB, check=True)
        subprocess.run([node, str(pnpm), 'test:unit', 'src/components/layout/WorkspaceTransfer',
                        'src/components/layout/WorkspaceRail', '--reporter=verbose'], cwd=WEB, check=True)
    if args.checks_only:
        return
    import httpx
    from tests import test_real_queue_http_e2e as harness
    from packages.automation.auth import UserAuth
    from tests.support.auth_credentials import provision
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    assert port not in (8767, 8768)
    # A new runtime per invocation preserves failure evidence and avoids deleting
    # any previous run. The inherited runtime verifies PID/create-time ownership.
    runtime = WEB / 'test-results' / f'workspace-transfer-{time.time_ns()}'
    runtime.mkdir(parents=True)
    (runtime / 'config.json').write_text(json.dumps({'plugin_manifests': [], 'scheduler': {'enabled': False}}), encoding='utf-8')
    password = provision(UserAuth(runtime / 'automation'))
    harness.PORT = port
    harness.SERVER_LAUNCHER = WEB / 'e2e/workspace-transfer-server.py'
    server = harness._PanRuntime(runtime)
    base = f'http://127.0.0.1:{port}'
    try:
        server.start()
        login = httpx.post(base + '/api/automation/login', json={'key': password}, headers={'Origin': base}, trust_env=False)
        login.raise_for_status()
        identity_response = httpx.get(base + '/__test/transfer-identity', headers={'Authorization': 'Bearer ' + login.json()['token']}, trust_env=False)
        identity_response.raise_for_status()
        identity = identity_response.json()
        assert Path(identity['checkout']).resolve() == ROOT and Path(identity['runtime']).resolve() == runtime
        assert identity['port'] == port
        # Real password login, cookie session and authorization; no product auth
        # replacement. Password lives only in process environment, never evidence.
        env = dict(os.environ, PAN_E2E_BASE_URL=base, PAN_E2E_RUNTIME=str(runtime), PAN_E2E_PASSWORD=password)
        subprocess.run([node, str(WEB / 'e2e/workspace-transfer.e2e.mjs')], cwd=WEB, env=env, check=True)
    finally:
        server.stop()
        with socket.socket() as probe:
            remaining = probe.connect_ex(('127.0.0.1', port)) == 0
        (runtime / 'cleanup.json').write_text(json.dumps({'port': port, 'remainingListener': remaining}), encoding='utf-8')
        print(f'Browser evidence: {runtime}', flush=True)
        assert not remaining, 'Owned server listener remained after cleanup'


if __name__ == '__main__':
    main()
