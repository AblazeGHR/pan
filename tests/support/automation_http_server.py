"""Automation's owned HTTP fixture, reusing the queue test launcher."""
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
data = Path(os.environ['PAN_E2E_DATA_ROOT']).resolve()
for key in tuple(os.environ):
    if key.upper().startswith('PAN_') and not key.upper().startswith(('PAN_E2E_', 'PAN_TEST_')):
        os.environ.pop(key)
os.environ['PAN_BACKGROUND_JOBS_DIR'] = str(data / 'background_jobs')
os.environ['PAN_TERMINALS_DIR'] = str(data / 'terminals')
os.environ['PAN_SCHEDULER_DIR'] = str(data / 'scheduler')
if os.environ.get('PAN_E2E_ROTATION_CODEX') == '1':
    os.environ['PAN_CODEX_NODE'] = sys.executable
    os.environ['PAN_CODEX_PATH'] = str(ROOT / 'tests/support/rotation_fake_codex_rpc.py')
    os.environ['CODEX_HOME'] = str(data / 'synthetic-codex-home')
elif os.environ.get('PAN_E2E_SYNTH_CODEX') == '1':
    os.environ['PAN_CODEX_NODE'] = sys.executable
    os.environ['PAN_CODEX_PATH'] = str(ROOT / 'tests/support/fake_acp_codex_rpc.py')
    os.environ['CODEX_HOME'] = str(data / 'synthetic-codex-home')
from packages.core import config, workspace, session
config.CONFIG_FILE = data / 'config.json'
session.SESSION_DIR = data / 'sessions'
workspace.WORKSPACE_DIR = data / 'workspaces'
workspace._cache.clear()
workspace._loaded = False
from packages.core.adapters.cbc.adapter import CbcAdapter
CbcAdapter.supported_models = property(lambda self: ['deepseek-v4-flash'])
if os.environ.get('PAN_TEST_REMOTE_JWKS_URL'):
    # Test-only key distribution; production Core keeps the issuer's HTTPS JWKS.
    import jwt
    from urllib.parse import urlsplit
    jwks_url = os.environ['PAN_TEST_REMOTE_JWKS_URL']
    parsed = urlsplit(jwks_url)
    assert parsed.scheme == 'http' and parsed.hostname == '127.0.0.1'
    assert parsed.port not in {8767, 8768, 9742}
    key_client = jwt.PyJWKClient
    jwt.PyJWKClient = lambda *args, **kwargs: key_client(jwks_url, timeout=5)
if os.environ.get('PAN_TEST_AUTH_CHANNEL_FIXTURE') == '1':
    import json
    from packages.web.channel_auth import child_environment
    data.mkdir(parents=True, exist_ok=True)
    (data / 'owned-channel-credentials.json').write_text(json.dumps({
        name: child_environment(name)['PAN_CHANNEL_CREDENTIAL'] for name in ('qq', 'wechat')
    }), encoding='utf-8')
if os.environ.get('PAN_E2E_POLICY_FAULT'):
    from tests.support.policy_stop_faults import install
    install(data)
if os.environ.get('PAN_E2E_SCRIPT_EVENT_SEED') == '1':
    # Test-only seeding runs on the owned host. The external fixture must not
    # acquire a second writer against the canonical profile owner.
    from packages.web.server import app
    from fastapi import Request, HTTPException
    from packages.automation.authorization import principal
    from packages.plugins.lifecycle import io
    @app.post('/api/test-fixtures/script-events')
    async def script_events(body: dict, request: Request):
        if await principal(request) != 'user':
            raise HTTPException(403, 'User required')
        events = body.get('events')
        if set(body) != {'events'} or not isinstance(events, list) or len(events) > 201:
            raise HTTPException(400, 'Invalid owned fixture batch')
        def seed():
            for event in events:
                app.state.automation.events.append(event, [])
            return {'count': len(events)}
        return await io(seed)
if os.environ.get('PAN_E2E_WATCHER_HOLD') == '1':
    # Hold the real watcher's first IPC read at a synthetic transport boundary.
    # Its production script, old POST and independent Runner stay unchanged.
    import asyncio
    from packages.web import script_auth
    original_bind = script_auth.bind
    def bind_held_script(runtime, root):
        original_bind(runtime, root)
        original_call = runtime.script_http
        async def held_call(name, credential, method, path, body):
            if method == 'GET' and path.startswith('/api/automation/events') and (data / 'hold-watcher').is_file():
                (data / 'watcher-entered').write_text('entered', encoding='utf-8')
                for _ in range(1200):
                    if not (data / 'hold-watcher').is_file():
                        break
                    await asyncio.sleep(.05)
                else:
                    raise TimeoutError('Owned watcher hold was not released')
            return await original_call(name, credential, method, path, body)
        runtime.script_http = held_call
    script_auth.bind = bind_held_script
from tests.support.isolated_http_server import main
main()
