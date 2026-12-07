"""Non-manual gate: the only distinction is manual (Panel) vs non-manual.

No installed cc-switch command, real account or CLI database is used.
"""
import asyncio
import json
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from packages.cc_switch_bridge.provider import Bridge, BridgeError, ProviderSettings
from packages.core.manifest_loader import REPO_ROOT, load_manifests
from packages.plugins.panels import PanelHost
from packages.plugins.runtime import Runtime


class FakeCli:
    """Thread-safe in-memory stand-in for the compatible GUI-fork CLI."""

    def __init__(self, provider_ids=None):
        self.ids = provider_ids or ['p-a', 'p-b', 'p-c']
        self.current = self.ids[0]
        self.switches = 0
        self.queries = []
        self.lock = threading.Lock()

    def __call__(self, args, json_output=True):
        with self.lock:
            if args[:2] == ['auth', 'status']:
                return {'default_account_id': 'acc-a', 'accounts': [
                    {'id': 'acc-a', 'login': 'alice@example.test'},
                    {'id': 'acc-b', 'login': 'bob@example.test'}]}
            if args[:2] == ['auth', 'default']:
                return None
            if args[3] == 'list':
                details = {'p-a': ('Main Profile', 'primary note', 'official', 'https://api.example.test/v1'),
                           'p-b': ('Backup Profile', 'backup note', 'third-party', 'https://backup.example.test/v1'),
                           'p-c': ('Spare Profile', 'spare note', '', None)}
                providers = []
                for provider_id in self.ids:
                    name, notes, category, api_url = details.get(provider_id, (provider_id, '', '', None))
                    row = {'id': provider_id, 'name': name, 'notes': notes, 'category': category}
                    if api_url:
                        row['apiUrl'] = api_url
                    providers.append(row)
                return {'currentProviderId': self.current, 'providers': providers}
            if args[3] == 'switch':
                self.current = args[4]
                self.switches += 1
                return None
            if args[3] == 'quota':
                self.queries.append(args[4])
                return {'status': 'ok', 'available': True, 'queriedAt': 1792254007000,
                        'result': {'type': 'subscription', 'quota': {'tiers': [
                            {'name': '5 小时', 'utilization': 70, 'resetsAt': '2026-10-19T12:00:00Z'}]}}}
            raise AssertionError(f'Unexpected command: {args}')


def bridge_at(tmp_path, cli):
    bridge = Bridge(tmp_path, runner=cli)
    return bridge


def config(bridge, provider_id, disabled, revision, app='codex'):
    return bridge.invoke('panel_config', {'app': app, 'id': provider_id,
        'nonManualDisabled': disabled, 'expectedRevision': revision})


def test_single_gate_roundtrip_keeps_revision_and_other_profiles(tmp_path):
    cli = FakeCli()
    bridge = bridge_at(tmp_path, cli)
    first = config(bridge, 'p-b', True, 0)
    assert first['revision'] == 1 and first['updatedAt'] > 0
    assert {p['id']: p['nonManualDisabled'] for p in first['providers']} == {
        'p-a': False, 'p-b': True, 'p-c': False}
    stored = json.loads((tmp_path / 'provider-flags.json').read_text(encoding='utf-8'))
    assert stored['apps']['codex']['revision'] == 1
    assert stored['apps']['codex']['providers'] == {'p-b': {'nonManualDisabled': True}}

    # A second write touches only its own profile and advances the revision once.
    second = config(bridge, 'p-c', True, 1)
    assert second['revision'] == 2
    gates = {p['id']: p['nonManualDisabled'] for p in second['providers']}
    assert gates == {'p-a': False, 'p-b': True, 'p-c': True}
    # Re-enabling one profile does not disturb the other gate.
    third = config(bridge, 'p-b', False, 2)
    gates = {p['id']: p['nonManualDisabled'] for p in third['providers']}
    assert gates == {'p-a': False, 'p-b': False, 'p-c': True}
    assert ProviderSettings(tmp_path).gates('codex')['p-c'] is True


def test_stale_revision_is_rejected_and_file_is_unchanged(tmp_path):
    bridge = bridge_at(tmp_path, FakeCli())
    config(bridge, 'p-b', True, 0)
    before = (tmp_path / 'provider-flags.json').read_text(encoding='utf-8')
    with pytest.raises(BridgeError) as conflict:
        config(bridge, 'p-c', True, 0)
    assert conflict.value.code == 'settings_conflict'
    assert (tmp_path / 'provider-flags.json').read_text(encoding='utf-8') == before


def test_concurrent_writes_stay_atomic_and_lose_no_update(tmp_path):
    ids = [f'p-{index}' for index in range(8)]
    bridge = bridge_at(tmp_path, FakeCli(ids))
    errors = []

    def write(provider_id):
        for _ in range(40):
            revision = ProviderSettings(tmp_path).app('codex')['revision']
            try:
                config(bridge, provider_id, True, revision)
                return
            except BridgeError as exc:
                if exc.code != 'settings_conflict':
                    errors.append(exc)
                    return
        errors.append(AssertionError(f'{provider_id} never won its revision'))

    threads = [threading.Thread(target=write, args=(provider_id,)) for provider_id in ids]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    stored = json.loads((tmp_path / 'provider-flags.json').read_text(encoding='utf-8'))
    assert set(stored['apps']['codex']['providers']) == set(ids)
    assert stored['apps']['codex']['revision'] == len(ids)
    assert list(tmp_path.glob('provider-flags.*.tmp')) == []


def test_agent_views_hide_gated_profiles_completely(tmp_path):
    cli = FakeCli()
    bridge = bridge_at(tmp_path, cli)
    config(bridge, 'p-b', True, 0)

    agent_list = bridge.invoke('list', {'app': 'codex'})
    assert [p['id'] for p in agent_list['providers']] == ['p-a', 'p-c']
    dumped = json.dumps(agent_list, ensure_ascii=False)
    for leaked in ('p-b', 'Backup Profile', 'backup.example.test', 'backup note', 'third-party'):
        assert leaked not in dumped
    assert all('nonManualDisabled' not in p for p in agent_list['providers'])
    assert 'revision' not in agent_list

    # The id-only read is refused exactly like a missing profile.
    with pytest.raises(ValueError, match='配置已不存在') as refused:
        bridge.invoke('quota', {'app': 'codex', 'id': 'p-b'})
    assert 'Backup' not in str(refused.value)
    assert cli.queries == []

    panel = bridge.invoke('panel_list', {'app': 'codex'})
    assert [p['id'] for p in panel['providers']] == ['p-a', 'p-b', 'p-c']
    assert panel['providers'][1]['name'] == 'Backup Profile'
    assert panel['providers'][1]['nonManualDisabled'] is True
    assert panel['revision'] == 1
    # The Panel may still read the hidden profile's quota explicitly.
    assert bridge.invoke('panel_quota', {'app': 'codex', 'id': 'p-b'})['quota']['available'] is True


def test_non_manual_switch_refuses_gate_without_fallback_and_never_replays(tmp_path):
    cli = FakeCli()
    bridge = bridge_at(tmp_path, cli)
    config(bridge, 'p-b', True, 0)
    assert cli.current == 'p-a'

    for operation in ('switch', 'auto_switch'):
        with pytest.raises(BridgeError) as refused:
            bridge.invoke(operation, {'app': 'codex', 'id': 'p-b', 'expectedCurrentId': 'p-a'})
        assert refused.value.code == 'non_manual_disabled'
        # No fallback: neither the current profile nor any other one changed.
        assert cli.current == 'p-a' and cli.switches == 0

    # The ungated profile is admitted through both non-manual entry points.
    assert bridge.invoke('auto_switch', {'app': 'codex', 'id': 'p-c',
        'expectedCurrentId': 'p-a'})['currentProviderId'] == 'p-c'
    assert cli.switches == 1
    assert bridge.invoke('switch', {'app': 'codex', 'id': 'p-a',
        'expectedCurrentId': 'p-c'})['currentProviderId'] == 'p-a'


def test_gated_current_selection_is_not_disclosed_to_agents(tmp_path):
    cli = FakeCli()
    bridge = bridge_at(tmp_path, cli)
    config(bridge, 'p-a', True, 0)

    agent_list = bridge.invoke('list', {'app': 'codex'})
    assert agent_list['currentProviderId'] is None
    assert all(not provider['isCurrent'] for provider in agent_list['providers'])
    dumped = json.dumps(agent_list, ensure_ascii=False)
    for leaked in ('p-a', 'Main Profile', 'primary note', 'api.example.test'):
        assert leaked not in dumped
    # The id-less quota read is the same agent projection.
    assert bridge.invoke('quota', {'app': 'codex'})['currentProviderId'] is None

    panel = bridge.invoke('panel_list', {'app': 'codex'})
    assert panel['currentProviderId'] == 'p-a'
    current = next(provider for provider in panel['providers'] if provider['id'] == 'p-a')
    assert current['isCurrent'] is True and current['nonManualDisabled'] is True


def test_manual_panel_switch_may_target_a_gated_profile(tmp_path):
    cli = FakeCli()
    bridge = bridge_at(tmp_path, cli)
    config(bridge, 'p-b', True, 0)
    updated = bridge.invoke('panel_switch', {'app': 'codex', 'id': 'p-b', 'expectedCurrentId': 'p-a'})
    assert updated['currentProviderId'] == 'p-b'
    assert cli.current == 'p-b' and cli.switches == 1
    # The agent view hides the active gated row and does not confirm its id.
    agent = bridge.invoke('list', {'app': 'codex'})
    assert [p['id'] for p in agent['providers']] == ['p-a', 'p-c']
    assert agent['currentProviderId'] is None


def test_rotation_order_is_one_atomic_revision_and_survives_restart(tmp_path):
    bridge = bridge_at(tmp_path, FakeCli())
    config(bridge, 'p-b', True, 0)
    ordered = bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 1,
        'ids': ['p-c', 'p-a', 'p-b']})
    assert ordered['revision'] == 2
    assert [p['id'] for p in ordered['providers']] == ['p-c', 'p-a', 'p-b']
    # The gate survives the reorder, and the top row is the highest priority.
    assert {p['id']: p['nonManualDisabled'] for p in ordered['providers']} == {
        'p-a': False, 'p-b': True, 'p-c': False}
    stored = json.loads((tmp_path / 'provider-flags.json').read_text(encoding='utf-8'))
    assert stored['apps']['codex']['revision'] == 2
    assert stored['apps']['codex']['providers']['p-c']['priority'] > \
        stored['apps']['codex']['providers']['p-a']['priority'] > \
        stored['apps']['codex']['providers']['p-b']['priority']

    # A new process reads the same complete order back from disk.
    restarted = Bridge(tmp_path, FakeCli())
    panel = restarted.invoke('panel_list', {'app': 'codex'})
    assert [p['id'] for p in panel['providers']] == ['p-c', 'p-a', 'p-b']
    assert panel['revision'] == 2


def test_rotation_order_rejects_stale_revision_and_unknown_ids_without_writing(tmp_path):
    bridge = bridge_at(tmp_path, FakeCli())
    first = bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 0,
        'ids': ['p-b', 'p-a', 'p-c']})
    assert first['revision'] == 1
    before = (tmp_path / 'provider-flags.json').read_text(encoding='utf-8')

    with pytest.raises(BridgeError) as conflict:
        bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 0,
            'ids': ['p-a', 'p-b', 'p-c']})
    assert conflict.value.code == 'settings_conflict'
    with pytest.raises(ValueError, match='配置已变化'):
        bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 1,
            'ids': ['p-a', 'p-missing']})
    with pytest.raises(ValueError, match='无效的账号顺序'):
        bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 1,
            'ids': ['p-a', 'p-a']})
    assert (tmp_path / 'provider-flags.json').read_text(encoding='utf-8') == before


def test_rotation_order_appends_unseen_profiles_and_keeps_cli_tie_order(tmp_path):
    ids = ['p-a', 'p-b', 'p-c', 'p-d']
    bridge = bridge_at(tmp_path, FakeCli(ids))
    # A Panel that saw only three profiles sends their order; the fourth is
    # appended in the current order instead of being dropped from settings.
    ordered = bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 0,
        'ids': ['p-b', 'p-c', 'p-a']})
    assert [p['id'] for p in ordered['providers']] == ['p-b', 'p-c', 'p-a', 'p-d']
    assert ordered['providers'][-1]['priority'] < ordered['providers'][0]['priority']

    # Equal priorities keep the CLI order: no invented ranking before the user
    # explicitly reorders anything.
    plain = bridge_at(tmp_path / 'plain', FakeCli())
    assert [p['id'] for p in plain.invoke('panel_list', {'app': 'codex'})['providers']] == \
        ['p-a', 'p-b', 'p-c']


@pytest.fixture
def manifest():
    value = load_manifests(['manifest.json', 'packages/mcp/manifest.json'])
    helper = next(s for s in value.mcp_servers if s.name == 'cc-switch-bridge-helper')
    helper.command = sys.executable
    helper.args = [str(REPO_ROOT / 'tests/fixtures/cc_switch_bridge_provider.py')]
    helper.env = {'PYTHONPATH': str(REPO_ROOT)}
    helper.cwd = str(REPO_ROOT)
    return value


def test_panel_config_gates_the_agent_projection_end_to_end(manifest, tmp_path):
    async def run():
        host = PanelHost(lambda: manifest, tmp_path)
        try:
            listed = await host.invoke('cc-switch-bridge', 'accounts', 'list', {'app': 'codex'})
            revision = listed['structuredContent']['revision']
            saved = await host.invoke('cc-switch-bridge', 'accounts', 'config',
                {'app': 'codex', 'id': 'p-b', 'nonManualDisabled': True, 'expectedRevision': revision},
                'fixture-gate-request-0001')
            assert saved['structuredContent']['revision'] == revision + 1
            assert [p['id'] for p in saved['structuredContent']['providers']] == ['p-a', 'p-b']

            session = SimpleNamespace(id='ses_gate', name='fixture', adapter_config={'plugin_bindings': [
                {'plugin_id': 'cc-switch-bridge', 'enabled': True, 'mode': 'gateway'}]})
            runtime = Runtime(lambda: manifest, lambda _: session, data_root=tmp_path)
            try:
                directory = await runtime.directory(session.id, 'gateway')
                assert not any(d['name'].endswith(('.rotation_status', '.rotation_config', '.recovery_config', '.panel_config', '.panel_order')) for d in directory)
                for name in ('rotation_status', 'rotation_config', 'recovery_config', 'panel_config', 'panel_order'):
                    refused = await runtime.invoke(session.id, 'gateway', 'cc-switch-bridge.' + name,
                                                   {}, plugin_id='cc-switch-bridge')
                    assert refused['isError']
                visible = await runtime.invoke(session.id, 'gateway', 'cc-switch-bridge.list',
                                               {'app': 'codex'}, plugin_id='cc-switch-bridge')
                assert [p['id'] for p in visible['structuredContent']['providers']] == ['p-a']
                hidden_quota = await runtime.invoke(session.id, 'gateway', 'cc-switch-bridge.quota',
                                                    {'app': 'codex', 'id': 'p-b'}, plugin_id='cc-switch-bridge')
                assert hidden_quota['isError']
                assert 'OpenAI Secondary' not in json.dumps(hidden_quota)
                refused = await runtime.invoke(session.id, 'gateway', 'cc-switch-bridge.auto_switch',
                    {'app': 'codex', 'id': 'p-b', 'expectedCurrentId': 'p-a'}, plugin_id='cc-switch-bridge')
                assert refused['isError']
            finally:
                await runtime.close()

            conflict = await host.invoke('cc-switch-bridge', 'accounts', 'config',
                {'app': 'codex', 'id': 'p-a', 'nonManualDisabled': True, 'expectedRevision': revision},
                'fixture-gate-request-0002')
            assert conflict['isError']
            assert 'settings_conflict' in conflict['content'][0]['text']
        finally:
            await host.close()
    asyncio.run(run())


@pytest.mark.parametrize('kind,expected', [
    ('exit', 'cli_failed'), ('transport', 'cli_transport_unknown'),
    ('lock', 'cli_lock_timeout'), ('pipe', 'cli_pipe_unavailable'),
    ('timeout', 'cli_timeout'), ('spawn', 'cli_unavailable'),
    ('json', 'invalid_json'), ('unavailable', 'quota_unavailable'),
    ('budget', 'budget_exhausted'),
])
def test_cli_diagnostics_classify_without_payloads(tmp_path, monkeypatch, caplog, kind, expected):
    from packages.cc_switch_bridge import provider as module
    import subprocess
    import time
    secret = 'fixture-secret@example.test?token=secret-cookie'
    bridge = Bridge(tmp_path)
    stderr = secret
    if kind in {'transport', 'lock', 'pipe'}:
        stderr = json.dumps({'error': {
            'transport': 'GUI quota query transport failed',
            'lock': 'GUI/CLI lock timed out; command was not executed',
            'pipe': 'GUI pipe unavailable; no standalone fallback was attempted',
        }[kind]})
    def run(*args, **kwargs):
        assert kwargs['stdin'] == subprocess.DEVNULL
        if kind == 'timeout':raise subprocess.TimeoutExpired(secret, 1, output=secret, stderr=secret)
        if kind == 'spawn':raise OSError(secret)
        payload = {'status': 'query_failed', 'available': False, 'error': secret}
        return SimpleNamespace(returncode=1 if kind in {'exit','transport','lock','pipe'} else 0,
            stdout=secret if kind=='json' else json.dumps(payload), stderr=stderr)
    monkeypatch.setattr(module.subprocess, 'run', run)
    if kind == 'budget':bridge._deadline=time.monotonic()-1
    if kind == 'unavailable':
        assert bridge._call_cli(secret, ['--app','codex','provider','quota',secret,'--json'])['available'] is False
    else:
        with pytest.raises(ValueError):
            bridge._call_cli(secret, ['--app','codex','provider','quota',secret,'--json'])
    assert f'code={expected}' in caplog.text
    assert 'operation=quota' in caplog.text
    assert 'request=' in caplog.text and 'elapsed_ms=' in caplog.text
    assert secret not in caplog.text
    assert 'Traceback' not in caplog.text


def test_cli_diagnostics_fast_success_silent_slow_success_reported(tmp_path, monkeypatch, caplog):
    from packages.cc_switch_bridge import provider as module
    ticks=[100.0]
    monkeypatch.setattr(module.time, 'monotonic', lambda:ticks[0])
    delay=[0]
    def run(*args, **kwargs):
        ticks[0]+=delay[0]
        return SimpleNamespace(returncode=0, stdout='{"status":"ok","available":true}', stderr='cookie-secret')
    monkeypatch.setattr(module.subprocess,'run',run)
    bridge=Bridge(tmp_path)
    args=['--app','codex','provider','quota','account-secret','--json']
    assert bridge._call_cli('path-secret',args)['status']=='ok'
    assert not caplog.records
    delay[0]=2.1
    bridge._call_cli('path-secret',args)
    import re
    assert 'phase=cli_process' in caplog.text and 'code=slow' in caplog.text
    assert int(re.search(r'elapsed_ms=(\d+)',caplog.text)[1]) >= 2000
    assert 'secret' not in caplog.text


def test_cli_error_classifier_does_not_infer_http_from_sensitive_text():
    from packages.cc_switch_bridge.provider import cli_failure_code
    for raw in ('HTTP 429 token=secret', '{"error":"HTTP 401 https://secret/?token=429"}',
                '{"error":{"code":401}}', '[]', '{"error":"GUI quota query transport failed secret"}'):
        assert cli_failure_code(raw)=='cli_failed'


def test_sample_unknown_and_budget_skips_have_safe_diagnostics(tmp_path, caplog):
    import time
    from packages.automation.quota_provider import sample
    secret='fixture-private-account'
    class FakeBridge:
        def read_only(self, operation, arguments, **kwargs):
            if operation=='list':
                return {'currentProviderId':secret,'providers':[{'id':secret,'category':'official'}]}
            raise RuntimeError('token=fixture-secret')
    result,snapshot=sample(FakeBridge(),set(),time.time,time.monotonic()+5)
    assert result['status']=='unknown' and snapshot['status']=='unknown'
    assert 'failed=1 skipped=0' in caplog.text
    caplog.clear()
    sample(FakeBridge(),set(),time.time,time.monotonic()-1)
    assert 'failed=0 skipped=1' in caplog.text
    assert secret not in caplog.text and 'fixture-secret' not in caplog.text


def test_sample_fast_known_success_silent(tmp_path, caplog):
    from tests.test_quota_provider_source import injected
    from packages.automation.quota_provider import sample
    import time
    _,bridge,_,_,_,now=injected(tmp_path)
    result,snapshot=sample(bridge,set(),lambda:now,time.monotonic()+8)
    assert result['status']==snapshot['status']=='known'
    assert not caplog.records



def test_helper_subprocess_writes_rotated_log_without_rpc_pollution(tmp_path):
    import os
    import subprocess
    directory=tmp_path/'plugin';directory.mkdir()
    (directory/'settings.json').write_text(json.dumps({'executable':str(tmp_path/'private-missing-cli')}),encoding='utf-8')
    log_path=tmp_path/'diagnostics.log'
    cfg=tmp_path/'fixture-config.json'
    cfg.write_text(json.dumps({'logging':{'file':str(log_path),'console':True,'max_bytes':1024,'backup_count':2}}),encoding='utf-8')
    # Patch config path only in this owned child, before helper logging setup.
    script = "from pathlib import Path; from packages.core import config; config.CONFIG_FILE=Path(__import__('sys').argv[1]); from packages.cc_switch_bridge.provider import main; main()"
    env={k:v for k,v in os.environ.items() if not k.upper().startswith('PAN_')}
    env['PAN_PLUGIN_DATA_DIR']=str(directory)
    request={'jsonrpc':'2.0','id':1,'method':'capability.invoke','params':{'operation':'panel_list','arguments':{'app':'codex'}}}
    child=subprocess.run([sys.executable,'-c',script,str(cfg)],input=json.dumps(request)+'\n',
        text=True,encoding='utf-8',capture_output=True,env=env,cwd=REPO_ROOT,timeout=15)
    assert child.returncode==0
    reply=json.loads(child.stdout)
    assert reply['id']==1 and reply['result']['isError'] is True
    assert 'cc_switch_diagnostic' not in child.stdout
    saved=log_path.read_text('utf-8')
    assert 'phase=cli_spawn' in saved and 'code=cli_unavailable' in saved
    assert 'private-missing-cli' not in saved+child.stderr
    assert 'Traceback' not in saved+child.stderr


def test_bridge_lock_failure_diagnostic_does_not_log_exception(tmp_path, caplog):
    from contextlib import contextmanager
    bridge=Bridge(tmp_path,FakeCli())
    @contextmanager
    def failed():
        raise ValueError('fixture-secret-account')
        yield
    bridge._lock=failed
    with pytest.raises(ValueError):bridge.invoke('panel_list',{'app':'codex'})
    assert 'phase=bridge_lock' in caplog.text and 'code=lock_failed' in caplog.text
    assert 'fixture-secret' not in caplog.text



def test_quota_normalization_and_cache_failures_safe(tmp_path, monkeypatch, caplog):
    bridge=Bridge(tmp_path,FakeCli())
    (tmp_path/'quota-codex.json').write_text('fixture-secret-invalid-json',encoding='utf-8')
    assert bridge._quota('codex','p-a')['quota']['status']=='ok'
    assert 'code=cache_unreadable' in caplog.text
    caplog.clear()
    bridge.runner=lambda *args,**kwargs: ['fixture-secret-invalid-shape']
    with pytest.raises(AttributeError):bridge._quota('codex','p-a')
    assert 'code=invalid_quota_shape' in caplog.text
    caplog.clear()
    bridge.runner=FakeCli()
    def fail_write(*args,**kwargs):raise OSError('fixture-secret-write')
    monkeypatch.setattr(Path,'write_text',fail_write)
    with pytest.raises(OSError):bridge._quota('codex','p-a')
    assert 'code=cache_write_failed' in caplog.text
    assert 'fixture-secret' not in caplog.text
