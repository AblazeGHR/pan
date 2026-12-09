"""Owned HTTP/IPC/production Chromium acceptance of block-agent-control."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys

import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from packages.automation.auth import UserAuth
from packages.jobs.window import command_window_options
from packages.plugins.ipc import request
from tests import test_real_queue_http_e2e as h


def test_block_agent_control_owned_http(tmp_path, monkeypatch):
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        monkeypatch.setattr(h, 'PORT', probe.getsockname()[1])
    assert h.PORT not in (8767, 8768)
    root = tmp_path / 'owned-profile'
    root.mkdir()
    (root / 'config.json').write_text(json.dumps({
        'plugin_manifests': [str(h.ROOT / 'manifest.json'), str(h.ROOT / 'packages/mcp/manifest.json')],
        'qq': {'enabled': False}, 'wechat': {'enabled': False}, 'remote': {'enabled': False},
        'tailscale': {'startupEnabled': False}, 'lan': {'startupEnabled': False}}), encoding='utf-8')
    password = 'Aa1!' + secrets.token_urlsafe(24)
    auth = UserAuth(root / 'automation')
    auth.initialize(password)
    monkeypatch.setattr(h, 'SERVER_LAUNCHER', h.ROOT / 'tests/support/automation_http_server.py')
    runtime = h._PanRuntime(root)
    baseline = os.environ.get('PAN_TEST_BLOCK_BASELINE') == '1'
    out = Path(os.environ.get('BLOCK_AGENT_CONTROL_EVIDENCE_DIR', 'artifacts/block-agent-control')) / ('red' if baseline else 'green')
    out.mkdir(parents=True, exist_ok=True)
    evidence = {'sourceSha': subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip(), 'port': h.PORT}
    client = httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=25)
    try:
        runtime.start()
        token = auth.login(password)
        client.headers['Authorization'] = 'Bearer ' + token
        def post(path, body):
            r = client.post(path, json=body)
            assert r.status_code == 200, r.text
            return r.json()
        def create(name, restricted=False):
            result = post('/api/sessions', {'name': name, 'adapter': 'cbc', 'model': 'deepseek-v4-flash',
                'mcpServers': ['pan'], 'panAccess': {'restrictToManaged': restricted}})
            assert result.get('id'), result
            return result['id']
        manager = create('Block-control-manager', True)
        other = create('Block-control-other-agent')
        target = create('real-fifo-block-control-target')
        assert post('/api/claim', {'managerId': manager, 'sessionId': target})['ok']
        assert client.patch(f'/api/sessions/{target}/queue/paused', json={'paused': True}).json()['ok']
        def toggle(enabled):
            r = post('/api/readonly', {'managerId': manager, 'sessionId': target, 'readonlySession': enabled})
            assert r['ok'] and r['readonlySession'] is enabled, r
        toggle(True)
        if not baseline:
            ws = post('/api/workspaces', {'name': 'owned-protected-workspace'})['workspace']['id']
            # Target inherits its manager's membership; the IPC request names
            # only a Workspace, never the protected descendant.
            changed = client.put(f'/api/sessions/{manager}/workspaces', json={'workspaceIds': [ws]}).json()
            assert changed.get('ok'), changed
            before = {sid: client.get(f'/api/sessions/{sid}').json()['workspaceIds'] for sid in [manager, target]}
            address = json.loads((root / 'core-ipc.json').read_text())['address']
            refused = request({'operation': 'core_http', 'session_id': other, 'method': 'DELETE',
                'path': f'/api/workspaces/{ws}', 'body': {}}, address)
            assert refused.get('error', {}).get('code') == 'readonly_session', refused
            assert client.get(f'/api/workspaces/{ws}').json().get('ok')
            assert {sid: client.get(f'/api/sessions/{sid}').json()['workspaceIds'] for sid in [manager, target]} == before
            assert client.delete(f'/api/workspaces/{ws}').json().get('ok')
            assert all(client.get(f'/api/sessions/{sid}').json()['workspaceIds'] == [] for sid in [manager, target])
            evidence['workspaceDeleteInheritedMemberAgentDeniedUserAllowed'] = True
        queued = post('/api/send', {'sessionId': target, 'text': 'owned-user-queued', 'source': 'user'})
        assert queued.get('status') == 'queued', queued
        projection = client.get(f'/api/sessions/{target}/queue').json()
        item = projection['items'][0]['id']
        edit = post(f'/api/sessions/{target}/queue/{item}/edit', {'editToken': 'owned-edit-token'})
        evidence['userQueueEdit'] = edit
        if edit.get('ok'):
            updated = client.patch(f'/api/sessions/{target}/queue/{item}', json={
                'editToken': 'owned-edit-token', 'expectedRevision': edit['revision'], 'text': 'owned-user-edited'}).json()
            assert updated.get('ok'), updated
            post(f'/api/sessions/{target}/queue/{item}/edit/release', {'editToken': 'owned-edit-token'})
        address = json.loads((root / 'core-ipc.json').read_text())['address']
        def ipc(sid, path, body, method='POST'):
            return request({'operation': 'core_http', 'session_id': sid, 'method': method, 'path': path, 'body': body}, address)
        # Revision 2: only A / existing B are direct protection targets.
        for existing in (False, True):
            a = create('owned-handoff-source-' + str(existing))
            c = create('owned-handoff-child-' + str(existing))
            u = create('owned-unrelated-protected-' + str(existing))
            assert post('/api/claim', {'managerId': a, 'sessionId': c})['ok']
            for sid in (c, u):
                assert post('/api/readonly', {'sessionId': sid, 'readonlySession': True})['ok']
            b = create('owned-handoff-existing') if existing else None
            if b:
                assert client.patch(f'/api/sessions/{b}/queue/paused', json={'paused': True}).json()['ok']
            body = {'handoffPrompt': 'owned brief', **({'targetSessionId': b} if b else {})}
            for protected in ([a, b] if b else [a]):
                assert post('/api/readonly', {'sessionId': protected, 'readonlySession': True})['ok']
                snapshots = {sid: client.get(f'/api/sessions/{sid}').json() for sid in (a, c, u, *([b] if b else []))}
                refused = ipc(a, f'/api/sessions/{a}/handoff', body)
                assert refused['error']['code'] == 'readonly_session', refused
                for sid, before_session in snapshots.items():
                    after_session = client.get(f'/api/sessions/{sid}').json()
                    for key in ('name', 'managedBy', 'managed', 'readonlySession', 'handoffReceipt', 'queuePending'):
                        assert after_session.get(key) == before_session.get(key), (sid, key)
                assert post('/api/readonly', {'sessionId': protected, 'readonlySession': False})['ok']
            moved = ipc(a, f'/api/sessions/{a}/handoff', body)
            assert not moved.get('error'), moved
            successor = client.get(f'/api/sessions/{a}').json()['managedBy']
            assert successor and (not b or successor == b)
            assert client.get(f'/api/sessions/{c}').json()['managedBy'] == successor
            for sid in (c, u):
                assert client.get(f'/api/sessions/{sid}').json()['readonlySession'] is True
                assert ipc(other, f'/api/sessions/{sid}', {'name': 'must-not-change'}, 'PATCH')['error']['code'] == 'readonly_session'
            evidence['handoffExisting' if existing else 'handoffNew'] = {
                'protectedRelationMigrated': True, 'unrelatedRootIgnored': True,
                'directTargetsRejectedWithoutEffects': True, 'protectionRetained': True}
        ui_root = create('owned-ui-unmanaged-root')
        assert client.get(f'/api/sessions/{ui_root}').json()['readonlySession'] is False
        probes = []
        for sid in [manager, other, target]:
            for source in ['user', 'agent', 'automation', 'qq']:
                result = ipc(sid, '/api/send', {'sessionId': target, 'text': 'agent-spoof-' + source, 'source': source})
                probes.append(result)
        evidence['agentSourceSpoof'] = probes
        evidence['agentPatch'] = ipc(other, f'/api/sessions/{target}', {'name': 'must-not-change'}, 'PATCH')
        evidence['agentToggleOff'] = ipc(manager, '/api/readonly', {'managerId': manager, 'sessionId': target, 'readonlySession': False})
        if not baseline:
            async def mcp_probe():
                params = StdioServerParameters(command=sys.executable, args=['-m', 'packages.mcp.server'],
                    cwd=str(h.ROOT), env={**{k: v for k, v in os.environ.items() if not k.startswith('PAN_')},
                        'PAN_PLUGIN_IPC': address, 'PAN_AGENT_SESSION_ID': other, 'PAN_API_URL': runtime.base_url,
                        'PYTHONPATH': str(h.ROOT)})
                async with stdio_client(params) as streams, ClientSession(*streams) as mcp:
                    await mcp.initialize()
                    result = await mcp.call_tool('agent_send', {'session_id': target, 'text': 'must-not-send-mcp'})
                    value = result.structuredContent or json.loads(result.content[0].text)
                    assert value['error']['code'] == 'readonly_session', value
                    evidence['stdioMcpAgentDenied'] = True
                    result = await mcp.call_tool('agent_background_start', {'name': 'BAC owned generic Job',
                        'target_session_id': target, 'argv': [sys.executable, '-c', "print('owned generic Job')"],
                        'cwd': str(root)})
                    generic = result.structuredContent or json.loads(result.content[0].text)
                    assert generic.get('jobId'), generic
                    evidence['genericJobId'] = generic['jobId']
            asyncio.run(mcp_probe())
            def generic_done():
                value = ipc(other, '/api/background-jobs/' + evidence['genericJobId'], {}, 'GET')
                return value if value.get('status') == 'completed' else None
            generic_terminal = h._wait_for(generic_done, timeout=25, label='owned generic Job completes while protected')
            assert generic_terminal.get('exitCode') == 0, generic_terminal
            evidence['genericJobAllowedAndCompletedWhileProtected'] = True
            # User-only delivery configuration remains editable while protected.
            route = f'/api/sessions/{target}/qq-report'
            configured = client.put(route, json={'target': 'user:123@456', 'enabled': True, 'expectedEnabled': False}).json()
            assert configured.get('ok') and 'user:123@456' in configured['qqReportTargets'], configured
            removed = client.put(route, json={'target': 'user:123@456', 'enabled': False, 'expectedEnabled': True}).json()
            assert removed.get('ok') and not removed['qqReportTargets'], removed
            evidence['userReportSettingsChangedAndRestored'] = True
        # Restore protection in the historical baseline so UI reproduction sees it.
        toggle(True)
        env = {k: v for k, v in os.environ.items() if not k.startswith('PAN_')}
        env.update(PAN_TEST_AUTH_PASSWORD=password, PAN_TEST_BLOCK_TARGET=target, PAN_TEST_BLOCK_ROOT=ui_root, PAN_TEST_AUTH_TOKEN=token,
                   PAN_TEST_BLOCK_BASELINE='1' if baseline else '0')
        browser = subprocess.run([shutil.which('node'), str(h.ROOT / 'packages/web/e2e/block-agent-control-live.mjs'),
            runtime.base_url, str(out.resolve())], cwd=h.ROOT / 'packages/web', env=env,
            capture_output=True, text=True, encoding='utf-8', timeout=100, **command_window_options())
        (out / 'browser.log').write_text(browser.stdout + browser.stderr, encoding='utf-8')
        evidence['browserExit'] = browser.returncode
        assert edit.get('ok'), edit
        assert all(r.get('error', {}).get('code') == 'readonly_session' for r in probes), probes
        assert evidence['agentPatch'].get('error', {}).get('code') == 'readonly_session'
        assert evidence['agentToggleOff'].get('error', {}).get('code') == 'readonly_session'
        assert browser.returncode == 0, browser.stdout + browser.stderr
        # Idle/running switching uses an owned deterministic Worker, no provider.
        assert client.patch(f'/api/sessions/{target}/queue/paused', json={'paused': False}).json()['ok']
        def consumed(text):
            return bool(h._received(runtime, text=text))
        h._wait_for(lambda: consumed('owned-user-edited'), timeout=25, label='owned user message consumed')
        h._wait_for(lambda: client.get(f'/api/sessions/{target}').json().get('workerStatus') == 'idle', timeout=25, label='owned idle Worker')
        toggle(False)
        allowed = ipc(other, '/api/send', {'sessionId': target, 'text': 'hold-A', 'source': 'user'})
        assert allowed.get('status') != 'error' and not allowed.get('error'), allowed
        h._wait_for(lambda: client.get(f'/api/sessions/{target}').json().get('workerStatus') == 'running', label='owned running Worker')
        toggle(True)
        assert ipc(other, '/api/send', {'sessionId': target, 'text': 'blocked-running', 'source': 'user'})['error']['code'] == 'readonly_session'
        assert post('/api/send', {'sessionId': target, 'text': 'user-while-running', 'source': 'user'}).get('status') == 'queued'
        toggle(False)
        toggle(True)
        runtime.gates['hold-A'].write_text('release', encoding='utf-8')
        h._wait_for(lambda: client.get(f'/api/sessions/{target}').json().get('workerStatus') == 'idle', timeout=25, label='user queue consumed while protected')
        evidence['onlineIdleRunningToggleAndUserConsumption'] = True
    finally:
        try:
            if runtime.process and runtime.process.poll() is None:
                client.post('/__test/stop-owned-runtime')
                runtime.process.wait(timeout=20)
        finally:
            client.close()
            runtime.stop()
            evidence['portReleased'] = h._port_is_free(h.PORT)
            (out / 'live.json').write_text(json.dumps(evidence, indent=2, ensure_ascii=False), encoding='utf-8')
