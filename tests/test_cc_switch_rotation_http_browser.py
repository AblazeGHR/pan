"""Owned real Pan HTTP/Chromium, production auth/routes/panel/plugin lifecycle.

Only the selected production lifespans run: automation, Panel, CC plugin and
source outbox. No real CLI, provider Worker, QQ service or OS popup is started.
"""
import asyncio
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import socket
from types import SimpleNamespace

import httpx
import pytest


def test_owned_http_and_production_chromium(tmp_path, monkeypatch):
    from packages.web import server
    from packages.core import config, source_notifications as notifications
    from packages.core.manifest_loader import load_manifests, REPO_ROOT
    from packages.plugins.panels import panel_lifespan
    from packages.automation.service import Service
    from packages.cc_switch_bridge import auto_rotation, runtime
    from packages.cc_switch_bridge.provider import Bridge
    from packages.core import notifications as desktop
    import uvicorn
    from packages.jobs.window import command_window_options

    evidence = REPO_ROOT / 'evidence/cc-switch-auto-rotation-20261203'
    evidence.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(server, 'DATA_DIR', tmp_path / 'data')
    monkeypatch.setattr(server, 'WORKDIRS_DIR', tmp_path / 'workdirs')
    monkeypatch.setattr(server, 'ATTACHMENTS_DIR', tmp_path / 'attachments')
    config.CONFIG_FILE.write_text(json.dumps({'plugin_manifests': ['packages/mcp/manifest.json']}), encoding='utf-8')
    manifest = load_manifests([str(REPO_ROOT / 'packages/mcp/manifest.json')])
    monkeypatch.setattr(server, '_plugin_manifest', lambda: manifest)
    quotas = {'a': [100, 100], 'b': [20, 20]}
    current = ['a']
    def cli(args, json_output=True):
        if args[:2] == ['auth', 'status']:
            return {'accounts': [], 'default_account_id': None}
        if args[3] == 'list':
            names = {'a': 'Synthetic A · 超长账号名称用于窄屏换行与标题可读性验证', 'b': 'Synthetic B'}
            return {'currentProviderId': current[0], 'providers': [
                {'id': pid, 'name': names.get(pid, 'Synthetic ' + pid.upper()), 'category': 'official'}
                for pid in quotas]}
        if args[3] == 'quota':
            import datetime
            import time
            now = time.time()
            return {'app': 'codex', 'providerId': args[4], 'status': 'ok', 'available': True,
                    'queriedAt': int(now * 1000), 'result': {'type': 'subscription', 'quota': {'success': True,
                    'tiers': [{'name': name, 'utilization': used, 'resetsAt': datetime.datetime.fromtimestamp(
                        now + seconds, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')}
                              for name, used, seconds in zip(['five_hour', 'seven_day'], quotas[args[4]], [3600, 7200])]}}}
        if args[3] == 'switch':
            current[0] = args[4]
            return None
        raise AssertionError(args)
    monkeypatch.setattr(auto_rotation, 'Bridge', lambda directory: Bridge(directory, cli))
    # Panel helper subprocesses have their own memory, so route existing bridge
    # operations through the exact provider implementation with this owned CLI.
    calls = []
    monkeypatch.setattr(desktop, 'dispatch_reminder', lambda title, body: calls.append(('system', title)) or {'system': {'ok': True}})
    async def qq(**args):
        calls.append(('qq', args))
        return {'ok': False, 'delivery': 'unknown'}
    async def browser(event):
        calls.append(('browser', event))
    # Contacts are simulated at the transport boundary used by production routes.
    async def qq_get(path, params=None):
        if path.endswith('/channels'):
            return {'channels': [{'name': 'fake', 'bot_uin': '456', 'connected': True}]}
        return {'contacts': [{'peerUin': '123', 'peerName': 'Synthetic contact', 'chatType': 1}]}
    monkeypatch.setattr(server, '_qq_plugin_get', qq_get)

    async def run():
        runtime_box = []
        @asynccontextmanager
        async def owned(app):
            svc = Service(tmp_path / 'automation', server.worker, server.api_session_queue_paused)
            app.state.automation = svc
            password = 'owned-test-password-cc-rotation'
            svc.auth.path.parent.mkdir(parents=True, exist_ok=True)
            svc.auth.path.write_text(password, encoding='ascii')
            await svc.start()
            async with panel_lifespan(app, lambda: manifest, tmp_path / 'data') as host:
                async with runtime.lifespan(server) as plugin:
                    runtime_box.append(plugin)
                    bridge = plugin.controller.bridge
                    for action, operation in [('list', 'panel_list'), ('quota', 'panel_quota'),
                                              ('config', 'panel_config'), ('order', 'panel_order')]:
                        async def execute(arguments, operation=operation):
                            return await asyncio.to_thread(bridge.invoke, operation, arguments)
                        host.local_executors[('cc-switch-bridge', 'accounts', 'cc-switch-bridge.' + operation)] = execute
                    yield
            await svc.close()
            app.state.automation = None
        monkeypatch.setattr(server.app.router, 'lifespan_context', owned)
        sock = socket.socket()
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
        assert port not in (8767, 8768)
        http = uvicorn.Server(uvicorn.Config(server.app, log_level='warning', access_log=False))
        serving = asyncio.create_task(http.serve(sockets=[sock]))
        try:
            for _ in range(500):
                if http.started: break
                if serving.done(): await serving
                await asyncio.sleep(.01)
            assert http.started
            base = f'http://127.0.0.1:{port}'
            async with httpx.AsyncClient(base_url=base) as client:
                action = '/api/plugins/cc-switch-bridge/panels/accounts/actions/rotation_config'
                assert (await client.post(action, json={'arguments': {}})).status_code == 401
                login = await client.post('/api/automation/login', headers={'Origin': base}, json={'key': 'owned-test-password-cc-rotation'})
                assert login.status_code == 200
                client.headers['Origin'] = base
                payload = {'arguments': {'enabled': True, 'mode': 'new', 'expectedRevision': 0}, 'requestId': 'rotation-http-000001'}
                one, duplicate = await asyncio.gather(client.post(action, json=payload), client.post(action, json=payload))
                assert one.json() == duplicate.json()
                first = one.json()['structuredContent']
                assert first['revision'] == 1
                stopped = await client.post(action, json={'arguments': {'enabled': False, 'expectedRevision': 1}, 'requestId': 'rotation-http-000002'})
                assert stopped.json()['structuredContent']['enabled'] is False
                # Browser fixture starts from a separate first-use plugin ledger.
                plugin = runtime_box[0]
                plugin.controller.path.unlink()
                env = {**os.environ, 'PAN_TEST_BASE': base, 'PAN_TEST_EVIDENCE': str(evidence),
                       'PAN_TEST_PASSWORD': 'owned-test-password-cc-rotation'}
                process = await asyncio.create_subprocess_exec('D:/software/nodeJs/node.exe',
                    str(REPO_ROOT / 'packages/web/e2e/cc-switch-auto-rotation.e2e.mjs'), env=env,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, **command_window_options())
                output, _ = await asyncio.wait_for(process.communicate(), 90)
                (evidence / 'http-browser.log').write_bytes(output)
                assert process.returncode == 0, output.decode('utf-8', errors='replace')[-4000:]
                # The browser enabled explicit plugin recovery grants. Establish
                # a blocked cycle and recover one window, then both, through the
                # real quota sampler and production source outbox entry point.
                await asyncio.to_thread(plugin.recovery_scan)
                quotas['a'] = [20, 100]
                await asyncio.to_thread(plugin.recovery_scan)
                quotas['a'] = [20, 20]
                await asyncio.to_thread(plugin.recovery_scan)
                from packages.interactions.api import get_store
                store = get_store()
                while await notifications.drain_once(qq, store, browser_sender=browser): pass
                while await notifications.drain_once(qq, store, browser_sender=browser): pass
                assert [c[0] for c in calls].count('system') == 1
                assert [c[0] for c in calls].count('browser') == 1
                assert [c[0] for c in calls].count('qq') == 1
                # Stop/start the real plugin lifecycle over the same durable
                # files, without a mounted browser. No recovered cycle replays.
                state = plugin.controller.read()
                await asyncio.to_thread(plugin.controller.configure, {
                    'enabled': True, 'mode': 'resume', 'expectedRevision': state['revision']})
                generation = plugin.controller.read()['generation']
                await plugin.close()
                restarted = runtime.PluginRuntime(server, server.app.state.plugin_panels, plugin.directory)
                await restarted.start()
                try:
                    await asyncio.to_thread(restarted.controller.scan)
                    assert restarted.controller.read()['enabled']
                    assert restarted.controller.read()['generation'] == generation
                    await asyncio.to_thread(restarted.recovery_scan)
                    while await notifications.drain_once(qq, store, browser_sender=browser): pass
                    assert [c[0] for c in calls].count('qq') == 1
                    # A saved routing revision revokes an older pending grant.
                    with store.db() as db:
                        assert notifications.stage(db, runtime.SOURCE, 'revoked-cycle', '', 'synthetic')
                    routes = restarted.routes()
                    await asyncio.to_thread(restarted.save_routes, {
                        'expectedRevision': routes['revision'], 'settings': {
                            **{k: routes[k] for k in ('enabled', 'system', 'browser', 'qqReport', 'qqTargets')},
                            'enabled': False}})
                    while await notifications.drain_once(qq, store, browser_sender=browser): pass
                    assert [c[0] for c in calls].count('qq') == 1
                finally:
                    await restarted.close()
        finally:
            http.should_exit = True
            await asyncio.wait_for(serving, 15)
    asyncio.run(run())
