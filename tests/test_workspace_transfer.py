import copy
import json
from types import SimpleNamespace

import pytest
from packages.core import session, workspace, workspace_transfer as transfer


def _authenticated_runtime(harness, root):
    """Adapt the Practical lifecycle fixture without changing shared tests."""
    class Runtime(harness._PanRuntime):
        def __init__(self, data_root):
            super().__init__(data_root)
            self.auth_headers = {}

        def start(self):
            super().start()
            from packages.automation.auth import UserAuth
            from tests.support.auth_credentials import provision
            import httpx
            password = provision(UserAuth(self.data_root / 'automation'))
            response = httpx.post(self.base_url + '/api/automation/login', json={'key': password},
                                  headers={'Origin': self.base_url}, timeout=10, trust_env=False)
            response.raise_for_status()
            self.auth_headers = {'Authorization': 'Bearer ' + response.json()['token']}
    return Runtime(root)


@pytest.fixture
def tree(tmp_path, monkeypatch):
    monkeypatch.setenv('CODEX_HOME', str(tmp_path / 'codex-home'))
    monkeypatch.setenv('USERPROFILE', str(tmp_path / 'user-profile'))
    monkeypatch.setenv('HOME', str(tmp_path / 'home'))
    from packages.core.adapters.codex.adapter import CodexAdapter
    import time
    monkeypatch.setattr(CodexAdapter, '_cached_models', ['owned-model'])
    monkeypatch.setattr(CodexAdapter, '_models_cached_at', time.monotonic())
    monkeypatch.setattr(workspace, 'WORKSPACE_DIR', tmp_path / 'workspaces')
    workspace.clear_cache()
    w = workspace.create('owned-workspace')
    workspace.update(w, dirs=[str(tmp_path)])
    a = session.create('root', adapter='codex', workdir=str(tmp_path), original_prompt='instructions')
    b = session.create('child', adapter='codex', workdir=str(tmp_path))
    c = session.create('grandchild', adapter='codex', workdir=str(tmp_path))
    a.workspace_ids = [w.id]
    a.managed = [b.id]; b.managed_by = a.id
    b.managed = [c.id]; c.managed_by = b.id
    a.report_subscriptions = set(); b.report_subscriptions = {c.id}
    for s in (a, b, c): session.save(s)
    session.set_session_pinned(c.id, True)
    yield w, a, b, c
    workspace.clear_cache()


def plugins(s):
    return None


def test_export_closed_tree_preserves_unsubscribed_and_never_exposes_runtime(tree):
    w, a, b, c = tree
    a.history.append({'role': 'user', 'content': 'SECRET_HISTORY_SENTINEL'})
    a.queue_pending.append({'message': 'SECRET_QUEUE_SENTINEL'})
    result = transfer.export_package(w.id, plugins)
    assert result['ok'], result.get('preflight', result)
    package = result['package']
    assert package['edges'] == [{'manager': a.id, 'child': b.id}, {'manager': b.id, 'child': c.id}]
    assert package['sessions'][0]['report_subscriptions'] == []
    assert package['sessions'][1]['report_subscriptions'] == [c.id]
    assert package['pinned'] == [c.id]
    assert 'SECRET_HISTORY_SENTINEL' not in json.dumps(package)
    assert 'SECRET_QUEUE_SENTINEL' not in json.dumps(package)
    assert transfer.validate_package(package)[1] == []


def test_prepared_disk_before_image_is_not_a_complete_live_history_view(tree):
    w, root, _, _ = tree
    root.history.append({'role': 'user', 'content': 'owned unsaved history'})
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'changed metadata'
    preview = _commit_preflight(package, {'conflict': 'overwrite'}, commit_mode=True)
    assert preview['preflightReady']
    records, _, _, _ = transfer._plan_records(package, preview['plan'], operation_id='wtx_' + 'a' * 16)
    old = next(before for path, before, _ in records if path == session._path(root.id))
    assert b'owned unsaved history' not in old
    assert session.history_page(root.id)['history'][-1]['content'] == 'owned unsaved history'


def test_schema_rejects_unknown_nested_fields_and_versions(tree):
    p = transfer.export_package(tree[0].id, plugins)['package']
    p['sessions'][0]['adapter_config']['native_token'] = 'secret'
    assert any(e['code'] == 'unknown_field' for e in transfer.validate_package(p)[1])
    p['schemaVersion'] = 0
    assert any(e['code'] == 'unsupported_version' for e in transfer.validate_package(p)[1])


def test_missing_dependencies_are_listed_and_no_disk_writes(tree, tmp_path):
    p = transfer.export_package(tree[0].id, plugins)['package']
    p['workspace']['dirs'] = [str(tmp_path / 'missing')]
    p['sessions'][0]['workdir'] = str(tmp_path / 'missing2')
    p['sessions'][0]['model'] = 'invalid-unknown-model'
    p['sessions'][0]['session_template'] = 'missing-template'
    p['sessions'][0]['plugin_bindings'] = [{'plugin_id': 'missing', 'mode': 'standalone', 'enabled': True}]
    before = {str(f): f.read_bytes() for f in tmp_path.rglob('*') if f.is_file()}
    def missing(_): raise ValueError('unavailable')
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=missing, template_check=missing)
    codes = {e['code'] for e in result['issues']}
    assert {'directory_unavailable', 'model_unavailable', 'template_unavailable', 'plugin_unavailable'} <= codes
    assert not result['preflightReady']
    assert before == {str(f): f.read_bytes() for f in tmp_path.rglob('*') if f.is_file()}


def test_external_subscription_requires_confirmation(tree):
    w, a, _, _ = tree
    external = session.create('external', adapter='codex', workdir=a.workdir)
    a.report_subscriptions.add(external.id)
    result = transfer.export_package(w.id, plugins)
    assert not result['ok'] and any(i['code'] == 'external_reference' for i in result['issues'])
    assert transfer.export_package(w.id, plugins, True)['ok']


def test_registered_converter_checks_old_before_conversion(tree, monkeypatch):
    p = transfer.export_package(tree[0].id, plugins)['package']
    old = copy.deepcopy(p); old['schemaVersion'] = 0
    called = []
    def check(value):
        return [transfer.issue('invalid_legacy', '$.sessions', 'invalid')] if value['sessions'][0]['name'] == 'bad' else []
    def convert(value):
        called.append(True); value['schemaVersion'] = 1; return value
    monkeypatch.setitem(transfer.CONVERTERS, 0, (check, convert))
    old['sessions'][0]['name'] = 'bad'
    assert transfer.validate_package(old)[1][0]['code'] == 'invalid_legacy'
    assert not called
    old['sessions'][0]['name'] = 'root'
    assert transfer.validate_package(old)[0] == p
    assert called


def test_new_ids_plan_rewrites_all_relationships(tree):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    result = transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None, choices={'conflict': 'new_ids'})
    # Identical packages are an explicit no-op, so make a real difference.
    package['sessions'][0]['original_prompt'] = 'changed'
    result = transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None, choices={'conflict': 'new_ids'})
    plan = result['plan']; mapping = plan['idMap']
    assert plan['edges'] == [{'manager': mapping[a.id], 'child': mapping[b.id]},
                             {'manager': mapping[b.id], 'child': mapping[c.id]}]
    assert plan['reportSubscriptions'][mapping[b.id]] == [mapping[c.id]]
    assert plan['pinned'] == [mapping[c.id]]
    assert result['canCommit'] is False


def test_graph_validation_rejects_orphan_cycles_and_duplicates(tree):
    p = transfer.export_package(tree[0].id, plugins)['package']
    p['edges'].append({'manager': p['sessions'][2]['id'], 'child': p['sessions'][0]['id']})
    p['edges'].append(p['edges'][0].copy())
    p['pinned'].append('ses_0000000000000000')
    codes = {x['code'] for x in transfer.validate_package(p)[1]}
    assert {'orphan', 'cycle', 'duplicate'} <= codes


def test_actual_http_user_auth_and_no_body_leaks(tree, tmp_path, monkeypatch):
    import socket
    import threading
    import time
    import httpx
    import uvicorn
    from packages.automation.auth import UserAuth
    from packages.web import server
    from tests.support.auth_credentials import provision

    auth = UserAuth(tmp_path / 'owned-auth')
    password = provision(auth)
    token = auth.login(password)
    monkeypatch.setattr(server.app.state, 'automation', SimpleNamespace(auth=auth), raising=False)
    sock = socket.socket()
    sock.bind(('127.0.0.1', 0))
    assert sock.getsockname()[1] not in (8767, 8768)
    sock.listen(128)
    app_server = uvicorn.Server(uvicorn.Config(server.app, host='127.0.0.1', lifespan='off', log_level='error'))
    thread = threading.Thread(target=app_server.run, kwargs={'sockets': [sock]}, daemon=True)
    thread.start()
    try:
        for _ in range(100):
            if app_server.started: break
            time.sleep(.05)
        assert app_server.started
        url = f'http://127.0.0.1:{sock.getsockname()[1]}'
        with httpx.Client(base_url=url, trust_env=False, timeout=10) as client:
            path = '/api/workspace-transfer/export'
            assert client.post(path, json={'workspaceId': tree[0].id}).status_code == 401
            response = client.post(path, json={'workspaceId': tree[0].id}, headers={'Authorization': 'Bearer ' + token})
            assert response.status_code == 200, response.text
            assert response.json()['ok'], response.text
            assert 'history' not in response.text and 'queue_pending' not in response.text
            p = response.json()['package']
            r = client.post('/api/workspace-transfer/preflight', json={'package': p}, headers={'Authorization': 'Bearer ' + token})
            assert r.status_code == 200 and r.json()['plan']['mode'] == 'unchanged', r.text
            assert client.post('/api/workspace-transfer/import', json={}, headers={'Authorization': 'Bearer ' + token}).status_code == 404
    finally:
        app_server.should_exit = True
        thread.join(timeout=10)
        sock.close()
        assert not thread.is_alive()


def test_external_reference_preflight_requires_explicit_omission(tree):
    package = transfer.export_package(tree[0].id, plugins)['package']
    package['sessions'][0]['report_subscriptions'] = ['ses_0000000000000000']
    p = lambda **kw: transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None, template_check=lambda _: None, **kw)
    result = p()
    assert any(x['code'] == 'external_reference' and not x['resolved'] for x in result['issues'])
    result = p(choices={'omitExternalReferences': True, 'conflict': 'overwrite'})
    assert any(x['code'] == 'external_reference' and x['resolved'] for x in result['issues'])
    assert result['plan']['reportSubscriptions'][tree[1].id] == []


def test_overwrite_rejects_pending_queue_and_cross_workspace_edges(tree):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'changed'
    outsider = session.create('outsider', adapter='codex', workdir=a.workdir)
    outsider.report_subscriptions.add(b.id)
    a.queue_pending.append({'message': 'private'})
    result = transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None, choices={'conflict': 'overwrite'})
    assert not result['preflightReady']
    assert {'queue_pending', 'external_reference'} <= {x['code'] for x in result['issues']}
    assert 'private' not in json.dumps(result)


def test_invalid_nested_choices_are_rejected_without_crashing(tree):
    p = transfer.export_package(tree[0].id, plugins)['package']
    p['sessions'][0]['model'] = 'bad-model'
    key = p['sessions'][0]['id'] + ':model'
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None,
                                choices={'dependencies': {key: []}})
    assert any(e['code'] == 'invalid_choice' for e in result['issues'])
    p['sessions'][0]['adapter_config']['unknown'] = {'nested': 'do not accept'}
    assert any(e['code'] == 'unknown_field' for e in transfer.validate_package(p)[1])


def test_preflight_never_discovers_model_or_reads_provider_config(tree, monkeypatch):
    from packages.core.adapters.codex.adapter import CodexAdapter
    def forbidden(_):
        raise AssertionError('model discovery is forbidden')
    monkeypatch.setattr(CodexAdapter, 'supported_models', property(forbidden))
    monkeypatch.setattr(CodexAdapter, 'model_efforts', property(forbidden))
    p = transfer.export_package(tree[0].id, plugins)['package']
    p['sessions'][0]['model'] = 'owned-model'
    p['sessions'][0]['adapter_config']['effort'] = 'high'
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None, template_check=lambda _: None)
    assert any(x['code'] == 'setting_unknown' for x in result['issues'])
    monkeypatch.setattr(CodexAdapter, '_cached_models', None)
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None, template_check=lambda _: None)
    assert any(x['code'] == 'model_unknown' for x in result['issues'])


def test_plugin_preflight_does_not_refresh_or_reconcile_manifest(tree, monkeypatch):
    from packages.web import server
    import packages.plugins.catalog as catalog_module
    # Load runtime before patching Catalog: its module-level import must retain
    # the real class for subsequent IPC tests in the same pytest process.
    import packages.plugins.runtime  # noqa: F401
    manifest = SimpleNamespace(mcp_servers=[SimpleNamespace(name='owned', command=None,
        url='https://example.invalid', cwd=None, transport='http', type=None)])
    manager = SimpleNamespace(_manifest_config=manifest, _manifest_state=lambda: (1, 1),
                              _manifest_mtime_snapshot=1, _manifest_file_count=1)
    plugin = SimpleNamespace(id='owned', supported_modes=('standalone',), source={'kind': 'mcp', 'server_ref': 'owned'})
    monkeypatch.setattr(server, '_character_manager', manager)
    monkeypatch.setattr(catalog_module, 'Catalog', lambda _: SimpleNamespace(get=lambda _: plugin))
    monkeypatch.setattr(server, '_ensure_manifest_fresh', lambda: pytest.fail('preflight must not refresh manifest'))
    server._transfer_plugin_check({'plugin_id': 'owned', 'enabled': True, 'mode': 'standalone'})


def test_partial_runtime_residual_scan_never_claims_write_ready(tree):
    w, a, _, _ = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'changed'
    result = transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None, choices={'conflict': 'overwrite'})
    assert result['preflightReady'] and result['canCommit'] is False
    assert any(e['code'] == 'residual_scan_incomplete' for e in result['coordinationIssues'])


def test_orphan_history_and_sidecars_rejected_without_reading_contents(tree, tmp_path):
    p = transfer.export_package(tree[0].id, plugins)['package']
    old = p['sessions'][0]['id']; orphan = 'ses_0123456789abcdef'
    p['sessions'][0]['id'] = orphan
    for edge in p['edges']:
        if edge['manager'] == old: edge['manager'] = orphan
        if edge['child'] == old: edge['child'] = orphan
    for row in p['sessions']:
        row['report_subscriptions'] = [orphan if v == old else v for v in row['report_subscriptions']]
    p['pinned'] = [orphan if v == old else v for v in p['pinned']]
    session._history_path(orphan).write_text('secret orphan history', encoding='utf-8')
    d = tmp_path / 'mcp-configs'; d.mkdir()
    (d / (orphan + '.mcp.json')).write_text('secret credentials', encoding='utf-8')
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None, template_check=lambda _: None)
    assert {'orphan_history', 'orphan_data'} <= {e['code'] for e in result['issues']}
    assert 'secret' not in json.dumps(result)


def test_stale_cached_models_are_unknown_not_automatically_accepted(tree, monkeypatch):
    from packages.core.adapters.codex.adapter import CodexAdapter
    p = transfer.export_package(tree[0].id, plugins)['package']
    p['sessions'][0]['model'] = 'owned-model'
    monkeypatch.setattr(CodexAdapter, '_models_cached_at', 0.0)
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None, template_check=lambda _: None)
    assert any(e['code'] == 'model_unknown' for e in result['issues'])


def test_legacy_thinking_alias_and_binding_are_not_silently_lost(tree):
    w, a, _, _ = tree
    a.adapter_config['thinking'] = True
    a.notification_settings = {'browser': True, 'system': False}
    package = transfer.export_package(w.id, plugins)['package']
    assert package['sessions'][0]['adapter_config']['always_thinking_enabled'] is True
    assert package['sessions'][0]['notification_settings']['browser'] is True
    a.adapter_config['always_thinking_enabled'] = False
    assert not transfer.export_package(w.id, plugins)['ok']
    a.adapter_config.pop('thinking')
    a.character_id = 'char_0123456789abcdef'
    package = transfer.export_package(w.id, plugins)['package']
    assert package['sessions'][0]['character_id'] == a.character_id
    preflight = transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None,
                                   template_check=lambda _: None, character_check=lambda _: False)
    assert any(e['code'] == 'character_unavailable' for e in preflight['issues'])


def test_owned_launcher_process_guard_preserves_windows_mcp_type_contract(tmp_path):
    import ast
    import subprocess
    from pathlib import Path
    from types import SimpleNamespace
    source = Path(__file__).parent / 'support/workspace_transfer_http_server.py'
    tree = ast.parse(source.read_text(encoding='utf8'))
    declarations = [node for node in tree.body
                    if isinstance(node, (ast.FunctionDef, ast.ClassDef))
                    and node.name in ('prohibited', 'ProhibitedPopen')]
    assert {node.name for node in declarations} == {'prohibited', 'ProhibitedPopen'}
    namespace = {'root': tmp_path, 'subprocess': SimpleNamespace(Popen=subprocess.Popen)}
    exec(compile(ast.Module(body=declarations, type_ignores=[]), str(source), 'exec'), namespace)
    guard = namespace['ProhibitedPopen']
    assert guard[bytes].__origin__ is guard
    with pytest.raises(AssertionError, match='provider discovery prohibited'):
        guard(['must-not-spawn'])
    assert (tmp_path / 'forbidden-discovery').read_text(encoding='utf8') == 'called'


def test_lifespan_http_auth_and_business_data_unchanged(tree, tmp_path, monkeypatch):
    import hashlib
    import httpx
    import socket
    from tests import test_real_queue_http_e2e as harness
    root = tmp_path
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    assert port not in (8767, 8768)
    monkeypatch.setattr(harness, 'PORT', port)
    monkeypatch.setattr(harness, 'SERVER_LAUNCHER', harness.ROOT / 'tests/support/workspace_transfer_http_server.py')
    runtime = _authenticated_runtime(harness, root)
    business = ('sessions', 'workspaces', 'session-drafts', 'session-bookmarks', 'rewind',
                'background_jobs', 'scheduler', 'mcp-configs', 'kimi-homes', 'workspace-transfer')
    def snapshot():
        files = [p for name in business for p in (root / name).rglob('*') if p.is_file()]
        pins = root / 'session-pins.json'
        if pins.exists(): files.append(pins)
        return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
    target_workspace = workspace._path(tree[0].id)
    old_workspace = target_workspace.read_bytes()
    transfer._atomic_json(transfer._journal_path(), transfer._journal_record(
        'wtx_' + '7' * 16, [(target_workspace, old_workspace,
                             old_workspace.replace(b'owned-workspace', b'crashed-workspace'))], 'prepared'))
    try:
        runtime.start()
        assert 'startup complete' in (root / 'startup-stacks.txt').read_text(encoding='utf-8')
        assert target_workspace.read_bytes() == old_workspace
        assert not transfer._journal_path().exists()
        url = runtime.base_url
        with httpx.Client(base_url=url, trust_env=False, timeout=15) as client:
            export = '/api/workspace-transfer/export'
            body = {'workspaceId': tree[0].id}
            assert client.post(export, json=body).status_code == 401
            assert client.post(export, json=body, headers={'Authorization': 'Bearer invalid'}).status_code == 401
            assert client.post(export, json=body, headers={'X-Pan-Queue-Caller': tree[1].id}).status_code == 401
            token = runtime.auth_headers['Authorization'].split(' ', 1)[1]
            client.cookies.set('pan_automation_session', token + '.0')
            assert client.post(export, json=body, headers={'Origin': 'http://attacker.invalid'}).status_code == 403
            client.cookies.clear()
            before = snapshot()
            result = client.post(export, json=body, headers=runtime.auth_headers)
            assert result.status_code == 200 and result.json()['ok'], result.text
            package = result.json()['package']
            renamed = {'workspace': 'http-new-workspace', 'sessions': {
                row['id']: f'http-new-{i}' for i, row in enumerate(package['sessions'])}}
            no_names = client.post('/api/workspace-transfer/preflight',
                                   json={'package': package, 'choices': {'conflict': 'new_ids'}},
                                   headers=runtime.auth_headers).json()
            assert len([e for e in no_names['issues'] if e['code'] == 'name_conflict']) == 4
            plan_response = client.post('/api/workspace-transfer/preflight',
                                        json={'package': package, 'choices': {'conflict': 'new_ids', 'names': renamed}},
                                        headers=runtime.auth_headers)
            assert plan_response.status_code == 200, plan_response.text
            planned = plan_response.json()
            assert planned['preflightReady'] and not planned['canCommit'], planned
            assert planned['plan']['finalNames'][planned['plan']['idMap'][tree[0].id]] == 'http-new-workspace'
            assert planned['plan']['reportSubscriptions'][planned['plan']['idMap'][tree[2].id]] == [planned['plan']['idMap'][tree[3].id]]
            assert planned['plan']['pinned'] == [planned['plan']['idMap'][tree[3].id]]
            assert snapshot() == before
            operation_id = 'wtx_' + '9' * 16
            committed = client.post('/api/workspace-transfer/commit', json={
                'package': package, 'choices': {'conflict': 'new_ids', 'names': renamed},
                'expectedDigest': planned['plan']['packageDigest'],
                'operationId': operation_id, 'confirm': True,
            }, headers=runtime.auth_headers)
            assert committed.status_code == 200 and committed.json()['ok'], committed.text
            committed_body = committed.json()
            retry = client.post('/api/workspace-transfer/commit', json={
                'package': package, 'choices': {'conflict': 'new_ids', 'names': renamed},
                'expectedDigest': planned['plan']['packageDigest'],
                'operationId': operation_id, 'confirm': True,
            }, headers=runtime.auth_headers)
            assert retry.status_code == 200 and retry.json().get('idempotent') is True
            roundtrip = client.post('/api/workspace-transfer/export', json={
                'workspaceId': committed_body['workspaceId']}, headers=runtime.auth_headers)
            assert roundtrip.status_code == 200 and roundtrip.json()['ok'], roundtrip.text
            assert roundtrip.json()['package']['workspace']['name'] == 'http-new-workspace'
            after_commit = snapshot()
            package['sessions'][0]['model'] = 'owned-unverified-model'
            package['sessions'][0]['plugin_bindings'] = [{'plugin_id': 'pan', 'mode': 'standalone', 'enabled': True}]
            preflight = client.post('/api/workspace-transfer/preflight', json={'package': package}, headers=runtime.auth_headers)
            assert preflight.status_code == 200, preflight.text
            payload = preflight.json()
            assert any(row['code'] == 'model_unknown' for row in payload['issues']), payload
            assert payload['canCommit'] is False
            assert client.post('/api/workspace-transfer/import', json={}, headers=runtime.auth_headers).status_code == 404
            assert snapshot() == after_commit
            assert not (root / 'forbidden-discovery').exists()
    finally:
        runtime.stop()


@pytest.mark.parametrize('stage', ['drain', 'write'])
def test_lifespan_real_commit_keeps_unrelated_http_available_and_target_consistent(tree, tmp_path, monkeypatch, stage):
    import concurrent.futures
    import httpx
    import socket
    import time
    from tests import test_real_queue_http_e2e as harness

    other = workspace.create('other-live-workspace')
    independent = session.create('other-live-session', adapter='codex', workdir=str(tmp_path))
    independent.workspace_ids = [other.id]
    session.save(independent)
    (tmp_path / 'enable-transfer-barriers').touch()
    (tmp_path / ('hold-transfer-' + stage)).touch()
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    assert port not in (8767, 8768)
    monkeypatch.setattr(harness, 'PORT', port)
    monkeypatch.setattr(harness, 'SERVER_LAUNCHER', harness.ROOT / 'tests/support/workspace_transfer_http_server.py')
    runtime = _authenticated_runtime(harness, tmp_path)
    release = tmp_path / ('transfer-' + stage + '-release')
    try:
        runtime.start()
        with httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=3, headers=runtime.auth_headers) as client:
            exported = client.post('/api/workspace-transfer/export', json={'workspaceId': tree[0].id}).json()
            assert exported['ok'], exported
            package = exported['package']
            package['sessions'][0]['original_prompt'] = 'imported prompt'
            choices = {'conflict': 'overwrite'}
            preview = client.post('/api/workspace-transfer/preflight', json={'package': package, 'choices': choices}).json()
            assert preview['preflightReady'], preview
            request = {'package': package, 'choices': choices, 'expectedDigest': preview['plan']['packageDigest'],
                       'operationId': 'wtx_' + ('1' if stage == 'drain' else '2') * 16, 'confirm': True}
            def commit():
                return httpx.post(runtime.base_url + '/api/workspace-transfer/commit', json=request,
                                  headers=runtime.auth_headers, timeout=15, trust_env=False)
            with concurrent.futures.ThreadPoolExecutor() as executor:
                future = executor.submit(commit)
                try:
                    deadline = time.monotonic() + 10
                    while not (tmp_path / ('transfer-' + stage + '-entered')).exists() and time.monotonic() < deadline:
                        time.sleep(.01)
                    assert (tmp_path / ('transfer-' + stage + '-entered')).exists()
                    unrelated = client.get('/api/workspaces/' + other.id)
                    assert unrelated.status_code == 200, unrelated.text
                    assert unrelated.json()['workspace']['sessionIds'] == [independent.id]
                    unrelated_session = client.get('/api/sessions/' + independent.id)
                    assert unrelated_session.status_code == 200 and unrelated_session.json()['workspaceIds'] == [other.id], unrelated_session.text
                    update = client.patch('/api/sessions/' + independent.id, json={'originalPrompt': 'independent change'})
                    assert update.status_code == 200 and update.json()['originalPrompt'] == 'independent change', update.text
                    affected = client.patch('/api/sessions/' + tree[1].id, json={'originalPrompt': 'must not leak'})
                    assert affected.status_code == 409, affected.text
                    if stage == 'drain':
                        visible = client.get('/api/sessions/' + tree[1].id)
                        assert visible.status_code == 200 and visible.json()['originalPrompt'] == 'instructions', visible.text
                    else:
                        affected_view = client.get('/api/workspaces/' + tree[0].id)
                        assert affected_view.status_code == 200, affected_view.text
                        assert set(affected_view.json()['workspace']['sessionIds']) == {tree[1].id, tree[2].id, tree[3].id}
                        workspace_list = client.get('/api/workspaces')
                        assert workspace_list.status_code == 200, workspace_list.text
                        by_id = {item['id']: item for item in workspace_list.json()['workspaces']}
                        assert set(by_id[tree[0].id]['sessionIds']) == {tree[1].id, tree[2].id, tree[3].id}
                        assert by_id[other.id]['sessionIds'] == [independent.id]
                        sessions_view = client.get('/api/sessions', params={'summary': 1, 'workspaceId': tree[0].id})
                        assert sessions_view.status_code == 200, sessions_view.text
                        assert {item['id'] for item in sessions_view.json()['sessions']} == {tree[1].id, tree[2].id, tree[3].id}
                        affected_detail = client.get('/api/sessions/' + tree[1].id)
                        assert affected_detail.status_code == 200, affected_detail.text
                        assert affected_detail.json()['originalPrompt'] == 'instructions'
                finally:
                    release.touch()
                response = future.result(timeout=15)
                assert response.status_code == 200 and response.json()['ok'], response.text
            roundtrip = client.post('/api/workspace-transfer/export', json={'workspaceId': tree[0].id}).json()
            assert roundtrip['ok']
            assert roundtrip['package'] == package, {
                row['id']: {key: (row[key], wanted[key]) for key in row if row[key] != wanted[key]}
                for row, wanted in zip(roundtrip['package']['sessions'], package['sessions']) if row != wanted}
            assert not (tmp_path / 'forbidden-discovery').exists()
    finally:
        release.touch()
        runtime.stop()


@pytest.mark.parametrize('phase', ['first-write', 'decision'])
def test_lifespan_real_commit_crash_recovers_and_reconciles_original_operation(tree, tmp_path, monkeypatch, phase):
    import httpx
    import socket
    from tests import test_real_queue_http_e2e as harness
    (tmp_path / 'enable-transfer-barriers').touch()
    crash = tmp_path / ('crash-after-' + phase)
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    assert port not in (8767, 8768)
    monkeypatch.setattr(harness, 'PORT', port)
    monkeypatch.setattr(harness, 'SERVER_LAUNCHER', harness.ROOT / 'tests/support/workspace_transfer_http_server.py')
    runtime = _authenticated_runtime(harness, tmp_path)
    try:
        runtime.start()
        with httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=10, headers=runtime.auth_headers) as client:
            original = client.post('/api/workspace-transfer/export', json={'workspaceId': tree[0].id}).json()['package']
            package = copy.deepcopy(original)
            package['sessions'][0]['original_prompt'] = 'survives decision'
            choices = {'conflict': 'overwrite'}
            preview = client.post('/api/workspace-transfer/preflight', json={'package': package, 'choices': choices}).json()
            assert preview['preflightReady'], preview
            request = {'package': package, 'choices': choices, 'expectedDigest': preview['plan']['packageDigest'],
                       'operationId': 'wtx_' + ('3' if phase == 'first-write' else '4') * 16, 'confirm': True}
            crash.touch()
            with pytest.raises(httpx.TransportError):
                client.post('/api/workspace-transfer/commit', json=request)
        assert runtime.process.wait(timeout=10) == (71 if phase == 'first-write' else 72)
        runtime.stop()
        crash.unlink()
        runtime = _authenticated_runtime(harness, tmp_path)
        runtime.start()
        with httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=10, headers=runtime.auth_headers) as client:
            recovered = client.post('/api/workspace-transfer/export', json={'workspaceId': tree[0].id}).json()
            assert recovered['ok']
            assert recovered['package'] == (original if phase == 'first-write' else package)
            receipt = client.post('/api/workspace-transfer/commit', json=request)
            assert receipt.status_code == 200 and receipt.json()['ok'], receipt.text
            assert bool(receipt.json().get('idempotent')) == (phase == 'decision')
            again = client.post('/api/workspace-transfer/commit', json=request)
            assert again.status_code == 200 and again.json().get('idempotent') is True, again.text
            final = client.post('/api/workspace-transfer/export', json={'workspaceId': tree[0].id}).json()
            assert final['ok'] and final['package'] == package
        assert not (tmp_path / 'forbidden-discovery').exists()
    finally:
        crash.unlink(missing_ok=True)
        runtime.stop()


@pytest.mark.parametrize('cold', [False, True])
def test_lifespan_navigation_matrix_during_actual_commit(tree, tmp_path, monkeypatch, cold):
    """Exercise the navigation reads as one published view, without short-circuiting."""
    import concurrent.futures
    import httpx
    import socket
    import time
    from tests import test_real_queue_http_e2e as harness
    w, root, child, leaf = tree
    independent_ws = workspace.create('navigation-other')
    independent = session.create('navigation-other-session', adapter='codex', workdir=str(tmp_path))
    independent.workspace_ids = [independent_ws.id]
    session.save(independent)
    if cold:
        (tmp_path / 'evict-unrelated-session').write_text(independent.id, encoding='ascii')
    (tmp_path / 'append-live-history').write_text(root.id, encoding='ascii')
    (tmp_path / 'enable-transfer-barriers').touch()
    (tmp_path / 'hold-transfer-write').touch()
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    assert port not in (8767, 8768)
    monkeypatch.setattr(harness, 'PORT', port)
    monkeypatch.setattr(harness, 'SERVER_LAUNCHER', harness.ROOT / 'tests/support/workspace_transfer_http_server.py')
    runtime = _authenticated_runtime(harness, tmp_path)
    release = tmp_path / 'transfer-write-release'
    try:
        runtime.start()
        with httpx.Client(base_url=runtime.base_url, headers=runtime.auth_headers, timeout=2, trust_env=False) as client:
            package = client.post('/api/workspace-transfer/export', json={'workspaceId': w.id}).json()['package']
            package['sessions'][0]['original_prompt'] = 'after-publication'
            choices = {'conflict': 'overwrite'}
            preview = client.post('/api/workspace-transfer/preflight', json={'package': package, 'choices': choices}).json()
            assert preview['preflightReady'], preview
            body = {'package': package, 'choices': choices, 'expectedDigest': preview['plan']['packageDigest'],
                    'operationId': 'wtx_' + '5' * 16, 'confirm': True}
            def commit():
                return httpx.post(runtime.base_url + '/api/workspace-transfer/commit', json=body,
                                  headers=runtime.auth_headers, timeout=20, trust_env=False)
            with concurrent.futures.ThreadPoolExecutor() as executor:
                future = executor.submit(commit)
                try:
                    deadline = time.monotonic() + 10
                    while not (tmp_path / 'transfer-write-entered').exists() and time.monotonic() < deadline:
                        time.sleep(.01)
                    if not (tmp_path / 'transfer-write-entered').exists():
                        stalled = future.result(timeout=15)
                        assert False, stalled.text
                    requests = {
                        'workspace-list': '/api/workspaces',
                        'workspace-detail': '/api/workspaces/' + w.id,
                        'workspace-members': '/api/workspaces/' + w.id + '/sessions?summary=1',
                        'session-list': '/api/sessions',
                        'session-summary': '/api/sessions?summary=1',
                        'session-filtered': '/api/sessions?summary=1&workspaceId=' + w.id,
                        'session-detail': '/api/sessions/' + root.id + '?view=metadata',
                        'session-full': '/api/sessions/' + root.id,
                        'session-history': '/api/sessions/' + root.id + '/history?limit=50',
                        'unrelated-workspace': '/api/workspaces/' + independent_ws.id,
                        'unrelated-session': '/api/sessions/' + independent.id + '?view=metadata',
                    }
                    responses, failures = {}, {}
                    for name, path in requests.items():
                        try:
                            response = client.get(path)
                            if response.status_code != 200:
                                failures[name] = f'{response.status_code}: {response.text}'
                            else:
                                responses[name] = response.json()
                        except httpx.HTTPError as exc:
                            failures[name] = type(exc).__name__
                    update = client.patch('/api/sessions/' + independent.id, json={'originalPrompt': 'unrelated survives'})
                    if update.status_code != 200 or update.json().get('originalPrompt') != 'unrelated survives':
                        failures['unrelated-write'] = update.text
                    rename = client.post('/api/sessions/' + independent.id + '/rename', json={'name': 'navigation-other-renamed'})
                    if rename.status_code != 200 or rename.json().get('status') != 'renamed':
                        failures['unrelated-rename'] = rename.text
                    workspace_update = client.patch('/api/workspaces/' + independent_ws.id,
                                                    json={'name': 'navigation-other-renamed-workspace'})
                    if workspace_update.status_code != 200 or not workspace_update.json().get('ok'):
                        failures['unrelated-workspace-update'] = workspace_update.text
                    new_workspace = client.post('/api/workspaces', json={'name': 'navigation-created-workspace'})
                    if new_workspace.status_code != 200 or not new_workspace.json().get('ok'):
                        failures['unrelated-workspace-create'] = new_workspace.text
                        created_id = None
                    else:
                        created_id = new_workspace.json()['workspace']['id']
                        fresh_list = client.get('/api/workspaces').json()['workspaces']
                        fresh_names = {row['id']: row['name'] for row in fresh_list}
                        if fresh_names.get(independent_ws.id) != 'navigation-other-renamed-workspace' or fresh_names.get(created_id) != 'navigation-created-workspace':
                            failures['unrelated-workspace-publication'] = repr(fresh_names)
                    reserved = client.post('/api/workspaces', json={'name': package['workspace']['name']})
                    if reserved.status_code != 409:
                        failures['reserved-workspace-name'] = reserved.text
                    affected_workspace = client.patch('/api/workspaces/' + w.id, json={'name': 'must-not-pollute'})
                    if affected_workspace.status_code != 409:
                        failures['affected-workspace-write'] = affected_workspace.text
                    target_delete = client.delete('/api/workspaces/' + w.id)
                    if target_delete.status_code != 409:
                        failures['affected-workspace-delete'] = target_delete.text
                    order_attempt = client.post('/api/workspaces/order', json={'workspaceIds': [w.id, independent_ws.id]})
                    if order_attempt.status_code != 409:
                        failures['shared-workspace-order'] = order_attempt.text
                    unrelated_delete = client.post('/api/workspaces', json={'name': 'delete-me-after-import'})
                    if unrelated_delete.status_code == 200 and unrelated_delete.json().get('ok'):
                        delete_id = unrelated_delete.json()['workspace']['id']
                        deleted = client.delete('/api/workspaces/' + delete_id)
                        if deleted.status_code != 200 or not deleted.json().get('ok'):
                            failures['unrelated-workspace-delete'] = deleted.text
                    affected_write = client.patch('/api/sessions/' + root.id, json={'originalPrompt': 'rejected value'})
                    if affected_write.status_code != 409:
                        failures['affected-write'] = affected_write.text
                    for key in ('session-summary', 'session-filtered'):
                        if key in responses:
                            rows = {row['id']: row for row in responses[key]['sessions']}
                            if not {root.id, child.id, leaf.id} <= rows.keys():
                                failures[key + '-membership'] = 'missing member'
                            elif rows[leaf.id].get('pinned') is not True or rows[child.id].get('managedBy') != root.id:
                                failures[key + '-relationships'] = 'incorrect pins or management'
                    if 'session-detail' in responses and responses['session-detail'].get('originalPrompt') != 'instructions':
                        failures['session-detail-version'] = 'unexpected prompt'
                    if 'session-full' in responses and not any(item.get('content') == 'isolated unsaved history' for item in responses['session-full'].get('history', [])):
                        failures['session-full-history'] = 'live history missing'
                    if 'session-history' in responses and not any(item.get('content') == 'isolated unsaved history' for item in responses['session-history'].get('history', [])):
                        failures['session-paged-history'] = 'live history missing'
                finally:
                    release.touch()
                committed = future.result(timeout=15)
                assert committed.status_code == 200 and committed.json()['ok'], committed.text
            if 'unrelated-write' not in failures:
                after = client.get('/api/sessions/' + independent.id + '?view=metadata')
                assert after.status_code == 200 and after.json()['originalPrompt'] == 'unrelated survives', after.text
            after_history = client.get('/api/sessions/' + root.id + '/history?limit=50')
            if after_history.status_code != 200 or not any(item.get('content') == 'isolated unsaved history' for item in after_history.json().get('history', [])):
                failures['post-commit-history'] = after_history.text
            after_workspaces = client.get('/api/workspaces').json()['workspaces']
            after_names = {row['id']: row['name'] for row in after_workspaces}
            if after_names.get(independent_ws.id) != 'navigation-other-renamed-workspace':
                failures['post-commit-workspace-update'] = repr(after_names)
            if created_id and after_names.get(created_id) != 'navigation-created-workspace':
                failures['post-commit-workspace-create'] = repr(after_names)
            if failures:
                pytest.fail(json.dumps(failures, ensure_ascii=False, indent=2))
    finally:
        release.touch()
        runtime.stop()


def test_lifespan_second_isolated_process_cannot_take_profile_owner(tree, tmp_path, monkeypatch):
    import socket
    import httpx
    from tests import test_real_queue_http_e2e as harness
    ports = []
    for _ in range(2):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            ports.append(probe.getsockname()[1])
    assert len(set(ports)) == 2 and not set(ports) & {8767, 8768}
    monkeypatch.setattr(harness, 'PORT', ports[0])
    monkeypatch.setattr(harness, 'SERVER_LAUNCHER', harness.ROOT / 'tests/support/workspace_transfer_http_server.py')
    first = _authenticated_runtime(harness, tmp_path)
    second = None
    try:
        first.start()
        existing = {str(p.relative_to(tmp_path)): p.read_bytes() for name in ('sessions', 'workspaces')
                    for p in (tmp_path / name).glob('*.json')}
        # Main's outer OwnerFence serves nonexecuting maintenance diagnostics on
        # collision. Keep that contract and prove transfer cannot bypass it.
        class MaintenanceRuntime(harness._PanRuntime):
            def _health_ok(self):
                try:
                    response = httpx.get(self.base_url + '/api/health',
                                         headers=first.auth_headers, timeout=.5, trust_env=False)
                    return (response.status_code == 503 and
                            response.json()['error']['code'] == 'runtime_ownership_unverified')
                except httpx.HTTPError:
                    return False

        monkeypatch.setattr(harness, 'PORT', ports[1])
        second = MaintenanceRuntime(tmp_path)
        second.start()
        for path, body in (('/api/workspace-transfer/export', {'workspaceId': tree[0].id}),
                           ('/api/workspace-transfer/commit', {})):
            response = httpx.post(second.base_url + path, json=body,
                                  headers=first.auth_headers, timeout=5, trust_env=False)
            assert response.status_code == 503
            assert response.json()['error']['code'] == 'runtime_ownership_unverified'
        second.stop()
        assert harness._port_is_free(ports[1])
        monkeypatch.setattr(harness, 'PORT', ports[0])
        after = {str(p.relative_to(tmp_path)): p.read_bytes() for name in ('sessions', 'workspaces')
                 for p in (tmp_path / name).glob('*.json')}
        assert after == existing
        response = httpx.post(first.base_url + '/api/workspace-transfer/export',
                              json={'workspaceId': tree[0].id}, headers=first.auth_headers,
                              timeout=5, trust_env=False)
        assert response.status_code == 200 and response.json()['ok']
    finally:
        try:
            if second is not None:
                monkeypatch.setattr(harness, 'PORT', ports[1])
                second.stop()
        finally:
            monkeypatch.setattr(harness, 'PORT', ports[0])
            first.stop()


def test_practical_profile_lock_released_when_owner_process_exits(tree, tmp_path):
    import os
    import subprocess
    import sys
    from pathlib import Path
    root = Path(__file__).resolve().parents[1]
    program = ('import os,sys; from pathlib import Path; '
               'from packages.core import session,workspace_transfer; '
               'session.SESSION_DIR=Path(sys.argv[1])/"sessions"; '
               'guard=workspace_transfer.practical_profile_owner(); guard.__enter__(); os._exit(73)')
    env = dict(os.environ)
    env['PYTHONPATH'] = str(root) + os.pathsep + env.get('PYTHONPATH', '')
    result = subprocess.run([sys.executable, '-c', program, str(tmp_path)], cwd=str(root),
                            env=env, capture_output=True, text=True, timeout=10)
    assert result.returncode == 73, result.stderr
    with transfer.practical_profile_owner():
        pass


def test_practical_owner_lock_file_cannot_be_replaced_while_held(tree, tmp_path):
    import os
    path = tmp_path / '.pan-profile-owner.lock'
    displaced = tmp_path / 'owned-displaced.lock'
    with transfer.practical_profile_owner():
        try:
            os.replace(path, displaced)
        except PermissionError:
            return
        with pytest.raises(RuntimeError, match='already owned'):
            with transfer.practical_profile_owner():
                pass


def test_new_ids_are_not_visible_before_publication_over_http(tree, tmp_path, monkeypatch):
    import concurrent.futures
    import httpx
    import socket
    import time
    from tests import test_real_queue_http_e2e as harness
    w, root, child, leaf = tree
    (tmp_path / 'enable-transfer-barriers').touch()
    (tmp_path / 'hold-new-session-write').touch()
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0)); port = probe.getsockname()[1]
    assert port not in (8767, 8768)
    monkeypatch.setattr(harness, 'PORT', port)
    monkeypatch.setattr(harness, 'SERVER_LAUNCHER', harness.ROOT / 'tests/support/workspace_transfer_http_server.py')
    runtime = _authenticated_runtime(harness, tmp_path)
    release = tmp_path / 'new-session-write-release'
    try:
        runtime.start()
        with httpx.Client(base_url=runtime.base_url, headers=runtime.auth_headers, timeout=3, trust_env=False) as client:
            package = client.post('/api/workspace-transfer/export', json={'workspaceId': w.id}).json()['package']
            choices = {'conflict': 'new_ids', 'names': {'workspace': 'new-hidden-workspace', 'sessions': {
                root.id: 'new-hidden-root', child.id: 'new-hidden-child', leaf.id: 'new-hidden-leaf'}}}
            preview = client.post('/api/workspace-transfer/preflight', json={'package': package, 'choices': choices}).json()
            assert preview['preflightReady'], preview
            body = {'package': package, 'choices': choices, 'expectedDigest': preview['plan']['packageDigest'],
                    'operationId': 'wtx_' + '2' * 16, 'confirm': True}
            def commit():
                return httpx.post(runtime.base_url + '/api/workspace-transfer/commit', json=body,
                                  headers=runtime.auth_headers, timeout=15, trust_env=False)
            with concurrent.futures.ThreadPoolExecutor() as executor:
                future = executor.submit(commit)
                try:
                    deadline = time.monotonic() + 10
                    while not (tmp_path / 'new-session-write-entered').exists() and time.monotonic() < deadline:
                        time.sleep(.01)
                    assert (tmp_path / 'new-session-write-entered').exists()
                    new_sid = (tmp_path / 'new-session-id').read_text(encoding='ascii')
                    created = [p.stem for p in (tmp_path / 'workspaces').glob('ws_*.json') if p.stem != w.id]
                    assert len(created) == 1
                    new_wid = created[0]
                    rows = client.get('/api/workspaces').json()['workspaces']
                    assert new_wid not in {row['id'] for row in rows}
                    assert client.get('/api/workspaces/' + new_wid).json()['ok'] is False
                    assert client.get('/api/sessions/' + new_sid + '?view=metadata').json().get('error')
                finally:
                    release.touch()
                response = future.result(timeout=15)
                assert response.status_code == 200 and response.json()['ok'], response.text
                assert response.json()['workspaceId'] == new_wid
                assert new_sid in response.json()['mapping'].values()
            assert client.get('/api/workspaces/' + new_wid).json()['ok'] is True
            assert client.get('/api/sessions/' + new_sid + '?view=metadata').json()['id'] == new_sid
    finally:
        release.touch()
        runtime.stop()


def test_unavailable_and_unverified_dependencies_are_distinct(tree):
    p = transfer.export_package(tree[0].id, plugins)['package']
    p['sessions'][0]['session_template'] = 'missing-template'
    p['sessions'][1]['session_template'] = 'not-checked'
    def check(name):
        if name == 'not-checked':
            raise transfer.DependencyUnknown('catalog is cold')
        raise ValueError('missing template')
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None, template_check=check)
    codes = {e['code'] for e in result['issues']}
    assert {'template_unknown', 'template_unavailable'} <= codes
    assert result['canCommit'] is False


def test_clean_preflight_is_useful_but_never_authorizes_commit(tree):
    p = transfer.export_package(tree[0].id, plugins)['package']
    w_id = 'ws_0123456789abcdef'
    mapping = {row['id']: f'ses_{i:016x}' for i, row in enumerate(p['sessions'], 1)}
    p['workspace']['id'] = w_id
    p['workspace']['name'] = 'new-owned-workspace'
    for i, row in enumerate(p['sessions']):
        row['id'] = mapping[row['id']]
        row['name'] = f'new-owned-{i}'
        row['report_subscriptions'] = [mapping[value] for value in row['report_subscriptions']]
    p['edges'] = [{'manager': mapping[e['manager']], 'child': mapping[e['child']]} for e in p['edges']]
    p['pinned'] = [mapping[v] for v in p['pinned']]
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None, template_check=lambda _: None)
    assert result['preflightReady'] is True
    assert result['canCommit'] is False
    assert result['plan']['idMap'][w_id] == w_id
    assert {'residual_scan_incomplete', 'atomic_commit_unavailable'} == {e['code'] for e in result['coordinationIssues']}


def test_same_instance_new_ids_explicit_names_preserve_package_and_relations(tree, tmp_path):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    original = copy.deepcopy(package)
    before = {str(f): f.read_bytes() for f in tmp_path.rglob('*') if f.is_file()}
    def check(choices):
        return transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None,
                                  template_check=lambda _: None, choices=choices)
    conflicts = check({'conflict': 'new_ids'})
    names = [e for e in conflicts['issues'] if e['code'] == 'name_conflict']
    assert len(names) == 4 and not conflicts['preflightReady']
    choices = {'conflict': 'new_ids', 'names': {'workspace': '  renamed workspace  ',
               'sessions': {a.id: 'new-root', b.id: 'new-child', c.id: 'new-grandchild'}}}
    result = check(choices)
    assert result['preflightReady'] and not result['canCommit'], result
    plan = result['plan']; ids = plan['idMap']
    assert plan['finalNames'] == {ids[w.id]: 'renamed workspace', ids[a.id]: 'new-root',
                                  ids[b.id]: 'new-child', ids[c.id]: 'new-grandchild'}
    assert plan['edges'] == [{'manager': ids[a.id], 'child': ids[b.id]}, {'manager': ids[b.id], 'child': ids[c.id]}]
    assert plan['reportSubscriptions'][ids[a.id]] == []
    assert plan['reportSubscriptions'][ids[b.id]] == [ids[c.id]]
    assert plan['pinned'] == [ids[c.id]]
    assert package == original
    assert before == {str(f): f.read_bytes() for f in tmp_path.rglob('*') if f.is_file()}


@pytest.mark.parametrize('names', [
    {'extra': 'x'}, {'workspace': ''}, {'workspace': 'x' * 129},
    {'sessions': {'ses_0000000000000000': 'unrelated'}}, {'sessions': []},
    {'sessions': {'ses_0000000000000000': {'unknown': 'field'}}},
])
def test_new_id_name_choices_reject_invalid_shape_and_unknown_ids(tree, names):
    p = transfer.export_package(tree[0].id, plugins)['package']
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None, choices={'conflict': 'new_ids', 'names': names})
    assert not result['preflightReady'] and not result['canCommit']
    assert any(e['code'] in {'invalid_choices', 'invalid_choice', 'invalid_name'} for e in result['issues'])


def test_new_id_names_reject_occupied_duplicate_and_invalid_names(tree):
    w, a, b, c = tree
    p = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {'workspace': w.name, 'sessions': {
        a.id: 'taken-name', b.id: 'taken-name', c.id: 'bad name'}}}
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None, choices=choices)
    assert not result['preflightReady']
    assert any(e['code'] == 'name_conflict' and e['path'] == '$.workspace.name' for e in result['issues'])
    assert any(e['code'] == 'name_conflict' and 'sessions' in e['path'] for e in result['issues'])
    assert any(e['code'] == 'invalid_name' and c.id in e['path'] for e in result['issues'])
    choices['names']['sessions'][a.id] = b.name
    occupied = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None,
                                  template_check=lambda _: None, choices=choices)
    assert any(e['code'] == 'name_conflict' and e.get('existingId') == b.id for e in occupied['issues'])
    choices['names']['sessions'][a.id] = {'name': 'unknown-structure'}
    malformed = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None,
                                   template_check=lambda _: None, choices=choices)
    assert any(e['code'] == 'invalid_name' and a.id in e['path'] for e in malformed['issues'])
    choices['conflict'] = 'overwrite'
    result = transfer.preflight(p, plugin_fields=plugins, plugin_check=lambda _: None,
                                template_check=lambda _: None, choices=choices)
    assert not result['preflightReady'] and result['issues'][0]['code'] == 'invalid_choices'


def _commit_preflight(package, choices, *, commit_mode=False):
    return transfer.preflight(package, plugin_fields=plugins, plugin_check=lambda _: None,
                              template_check=lambda _: None, choices=choices,
                              commit_mode=commit_mode)


def test_online_commit_new_ids_persists_full_graph_and_is_idempotent(tree, tmp_path):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {
        'workspace': 'committed-workspace',
        'sessions': {a.id: 'committed-root', b.id: 'committed-child', c.id: 'committed-grandchild'},
    }}
    preview = _commit_preflight(package, choices, commit_mode=True)
    assert preview['preflightReady'] and preview['canCommit']
    operation_id = 'wtx_' + '1' * 16
    result = transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id=operation_id,
        preflight_fn=lambda p, ch, commit_mode=False: _commit_preflight(p, ch, commit_mode=commit_mode),
    )
    assert result['ok'] and result['status'] == 'committed' and not result.get('idempotent')
    retry = transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id=operation_id,
        preflight_fn=lambda p, ch, commit_mode=False: _commit_preflight(p, ch, commit_mode=commit_mode),
    )
    assert retry['ok'] and retry['idempotent'] and retry['mapping'] == result['mapping']
    new_workspace_id = result['workspaceId']
    workspace.clear_cache(); session.clear_cache()
    exported = transfer.export_package(new_workspace_id, plugins)
    assert exported['ok'], exported
    committed = exported['package']
    assert committed['workspace']['name'] == 'committed-workspace'
    assert {row['name'] for row in committed['sessions']} == {'committed-root', 'committed-child', 'committed-grandchild'}
    assert {tuple(edge.values()) for edge in committed['edges']} == {
        (result['mapping'][a.id], result['mapping'][b.id]),
        (result['mapping'][b.id], result['mapping'][c.id]),
    }
    assert committed['pinned'] == [result['mapping'][c.id]]
    assert all(not (session._history_path(sid)).exists() for sid in result['mapping'].values() if sid.startswith('ses_'))
    assert not transfer._journal_path().exists()


def test_online_commit_overwrite_preserves_history_and_rejects_queue(tree):
    w, a, b, c = tree
    a.history[:] = [{'role': 'user', 'content': 'preserve-history'}]
    session.save_full(a)
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'updated-metadata'
    choices = {'conflict': 'overwrite'}
    preview = _commit_preflight(package, choices, commit_mode=True)
    assert preview['preflightReady']
    result = transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id='wtx_' + '2' * 16,
        preflight_fn=lambda p, ch, commit_mode=False: _commit_preflight(p, ch, commit_mode=commit_mode),
    )
    assert result['ok'], result
    session.clear_cache()
    loaded = session.get(a.id, load_history=True)
    assert loaded.history == [{'role': 'user', 'content': 'preserve-history'}]
    assert loaded.original_prompt == 'updated-metadata'
    # A pending queue is an explicit overwrite fence and must not be silently discarded.
    loaded.queue_pending.append({'message': 'blocked'})
    session.save(loaded)
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'blocked-update'
    preview = _commit_preflight(package, choices, commit_mode=True)
    assert not preview['preflightReady']
    assert any(item['code'] == 'queue_pending' for item in preview['issues'])


def test_journal_recovery_rolls_back_prepared_and_replays_committed(tree):
    w, a, b, c = tree
    target = workspace._path(w.id)
    old = target.read_bytes()
    new = old.replace(b'owned-workspace', b'journal-workspace')
    _write = transfer._write_bytes
    transfer._atomic_json(transfer._journal_path(), transfer._journal_record(
        'wtx_' + '3' * 16, [(target, old, new)], 'prepared'))
    recovered = transfer.recover_journal()
    assert recovered['state'] == 'prepared' and target.read_bytes() == old
    transfer._atomic_json(transfer._journal_path(), transfer._journal_record(
        'wtx_' + '4' * 16, [(target, old, new)], 'committed', {'status': 'committed'}))
    recovered = transfer.recover_journal()
    assert recovered['state'] == 'committed' and target.read_bytes() == new


def test_online_commit_failure_restores_all_files_and_clears_caches(tree, monkeypatch):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {'workspace': 'failed-workspace',
               'sessions': {a.id: 'failed-root', b.id: 'failed-child', c.id: 'failed-grandchild'}}}
    preview = _commit_preflight(package, choices, commit_mode=True)
    before = {str(path): path.read_bytes() for path in list(session.SESSION_DIR.glob('*.json')) + list(workspace.WORKSPACE_DIR.glob('*.json'))}
    real_write = transfer._write_bytes
    calls = {'count': 0}
    def fail_once(path, value):
        calls['count'] += 1
        if calls['count'] == 2:
            raise OSError('injected replacement failure')
        return real_write(path, value)
    monkeypatch.setattr(transfer, '_write_bytes', fail_once)
    with pytest.raises(OSError, match='injected replacement failure'):
        transfer.commit_package(
            package, choices=choices, expected_digest=preview['plan']['packageDigest'],
            operation_id='wtx_' + '5' * 16,
            preflight_fn=lambda p, ch, commit_mode=False: _commit_preflight(p, ch, commit_mode=commit_mode),
        )
    after = {str(path): path.read_bytes() for path in list(session.SESSION_DIR.glob('*.json')) + list(workspace.WORKSPACE_DIR.glob('*.json'))}
    assert after == before
    assert not transfer._journal_path().exists()


def test_commit_stale_digest_and_blocked_save_are_explicit_noops(tree):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {'workspace': 'stale-workspace',
               'sessions': {a.id: 'stale-root', b.id: 'stale-child', c.id: 'stale-grandchild'}}}
    preview = _commit_preflight(package, choices, commit_mode=True)
    with pytest.raises(transfer.MigrationConflict):
        transfer.block_sessions({a.id})
        try:
            session.save(a)
        finally:
            transfer.unblock_sessions({a.id})
    before = {str(path): path.read_bytes() for path in list(session.SESSION_DIR.glob('*.json')) + list(workspace.WORKSPACE_DIR.glob('*.json'))}
    result = transfer.commit_package(
        package, choices=choices, expected_digest='stale-digest', operation_id='wtx_' + '6' * 16,
        preflight_fn=lambda p, ch, commit_mode=False: _commit_preflight(p, ch, commit_mode=commit_mode),
    )
    assert not result['ok'] and result['error']['code'] == 'preflight_stale'
    assert {str(path): path.read_bytes() for path in list(session.SESSION_DIR.glob('*.json')) + list(workspace.WORKSPACE_DIR.glob('*.json'))} == before


def test_new_id_commit_rejects_changed_same_instance_source(tree):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {'workspace': 'source-change-workspace',
               'sessions': {a.id: 'source-change-root', b.id: 'source-change-child', c.id: 'source-change-grandchild'}}}
    preview = _commit_preflight(package, choices, commit_mode=True)
    assert preview['preflightReady']
    a.original_prompt = 'changed-before-commit'
    session.save(a)
    result = transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id='wtx_' + '8' * 16,
        preflight_fn=lambda p, ch, commit_mode=False: _commit_preflight(p, ch, commit_mode=commit_mode),
    )
    assert not result['ok'] and result['error']['code'] == 'preflight_failed'
    assert any(row['code'] == 'source_changed' for row in result['preflight']['issues'])


def test_dependency_choices_are_materialized_without_silent_replacement(tree):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['model'] = 'owned-model'
    package['sessions'][0]['session_template'] = 'stale-template'
    package['sessions'][0]['plugin_bindings'] = [{'plugin_id': 'pan', 'enabled': True, 'mode': 'standalone'}]
    choices = {'conflict': 'new_ids', 'dependencies': {
        a.id + ':model': 'disable', a.id + ':template': 'remove', a.id + ':plugin:pan': 'disable'},
        'names': {'workspace': 'dependency-workspace', 'sessions': {
            a.id: 'dependency-root', b.id: 'dependency-child', c.id: 'dependency-grandchild'}}}
    preview = _commit_preflight(package, choices, commit_mode=True)
    assert preview['preflightReady'], preview
    result = transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id='wtx_' + 'a' * 16,
        preflight_fn=lambda p, ch, commit_mode=False: _commit_preflight(p, ch, commit_mode=commit_mode),
    )
    assert result['ok'], result.get('preflight', result)
    loaded = session.get(result['mapping'][a.id], load_history=False)
    assert loaded.migration_overrides['disabled_model'] is True
    assert loaded.session_template is None
    assert loaded.migration_overrides['disabled_plugins'] == ['pan']
    assert loaded.adapter_config['plugin_bindings'][0]['enabled'] is False


def test_old_ticket_drains_before_commit_and_old_reference_is_rejected(tree):
    import threading
    import time
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'replacement'
    choices = {'conflict': 'overwrite'}
    preview = _commit_preflight(package, choices, commit_mode=True)
    state, ticket, queued = session._reserve_save_ticket(a.id)
    result = []
    t = threading.Thread(target=lambda: result.append(transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id='wtx_' + 'b' * 16, preflight_fn=_commit_preflight)))
    t.start()
    try:
        deadline = time.monotonic() + 3
        while a.id not in transfer._BLOCKED_SESSIONS and time.monotonic() < deadline:
            time.sleep(.005)
        assert a.id in transfer._BLOCKED_SESSIONS
        with pytest.raises(transfer.MigrationConflict): session._reserve_save_ticket(a.id)
        session._run_persistence_ticket(state, ticket, queued, lambda: session._save_body(a))
        t.join(5)
        assert not t.is_alive() and result[0]['ok'], result
        with pytest.raises(transfer.MigrationConflict): session.save(a)
        assert session.get(a.id, load_history=False).original_prompt == 'replacement'
    finally:
        if t.is_alive():
            state.cancel_before_begin(ticket)
            t.join(5)


def test_admitted_mutation_finishes_before_transfer_writer(tree):
    import threading
    import time
    w, a, _, _ = tree
    active, release, writer_entered = threading.Event(), threading.Event(), threading.Event()
    failures = []
    def mutation():
        try:
            with transfer.session_mutation(a.id):
                active.set()
                assert release.wait(3)
                a.original_prompt = 'earlier admitted edit'
                session.save(a)
        except BaseException as exc:
            failures.append(exc)
    def writer():
        try:
            with transfer.commit_admission({a.id}, w.id):
                writer_entered.set()
        except BaseException as exc:
            failures.append(exc)
    first = threading.Thread(target=mutation)
    second = threading.Thread(target=writer)
    first.start()
    try:
        assert active.wait(2)
        second.start()
        deadline = time.monotonic() + 2
        while a.id not in transfer._BLOCKED_SESSIONS and time.monotonic() < deadline:
            time.sleep(.005)
        assert a.id in transfer._BLOCKED_SESSIONS
        assert not writer_entered.is_set()
        with pytest.raises(transfer.MigrationConflict):
            with transfer.session_mutation(a.id):
                pass
        release.set()
        first.join(3); second.join(3)
        assert not first.is_alive() and not second.is_alive()
        assert not failures and writer_entered.is_set()
        assert session.get(a.id).original_prompt == 'earlier admitted edit'
    finally:
        release.set()
        first.join(3)
        if second.ident: second.join(3)


def test_report_mutations_are_rejected_before_cache_changes_during_admission(tree):
    import asyncio
    import threading
    from packages.web import server
    w, root, child, leaf = tree
    entered, release = threading.Event(), threading.Event()
    def writer():
        with transfer.commit_admission({root.id, child.id, leaf.id}, w.id):
            entered.set()
            assert release.wait(5)
    thread = threading.Thread(target=writer)
    thread.start()
    try:
        assert entered.wait(2)
        before = (set(root.report_subscriptions), set(child.report_subscriptions))
        calls = [
            server.api_report_unsubscribe({'managerId': child.id, 'sessionId': leaf.id}),
            server.api_report_subscribe({'managerId': root.id, 'sessionId': child.id}),
            server.api_set_reports_to_manager(leaf.id, {'managerId': child.id, 'enabled': False, 'expectedEnabled': True}),
        ]
        for call in calls:
            with pytest.raises(transfer.MigrationConflict):
                asyncio.run(call)
        assert (root.report_subscriptions, child.report_subscriptions) == before
    finally:
        release.set()
        thread.join(5)
        assert not thread.is_alive()


def test_direct_session_cache_mutators_are_rejected_before_assignment(tree):
    import pytest
    w, root, child, leaf = tree
    with transfer.commit_admission({root.id, child.id, leaf.id}, w.id):
        before = {
            'name': root.name,
            'original_prompt': root.original_prompt,
            'workspace_ids': list(root.workspace_ids),
            'managed': list(root.managed),
            'managed_by': root.managed_by,
            'report_subscriptions': set(root.report_subscriptions),
            'adapter_config': dict(root.adapter_config),
            'queue_pending': list(root.queue_pending),
            'migration_overrides': dict(root.migration_overrides),
        }
        for field, value in {
            'name': 'must-not-assign', 'original_prompt': 'must-not-assign',
            'workspace_ids': [], 'managed': [], 'managed_by': child.id,
            'report_subscriptions': {leaf.id}, 'adapter_config': {'x': 'y'},
            'queue_pending': [{'id': 'pollute'}],
            'migration_overrides': {'disabled_model': True},
        }.items():
            with pytest.raises(transfer.MigrationConflict):
                setattr(root, field, value)
        assert root.name == before['name']
        assert root.original_prompt == before['original_prompt']
        assert root.workspace_ids == before['workspace_ids']
        assert root.managed == before['managed']
        assert root.managed_by == before['managed_by']
        assert root.report_subscriptions == before['report_subscriptions']
        assert root.adapter_config == before['adapter_config']
        assert root.queue_pending == before['queue_pending']
        assert root.migration_overrides == before['migration_overrides']


def test_bare_dictionary_mutation_demonstrates_assignment_guard_limitation(tree):
    w, root, _, _ = tree
    before = copy.deepcopy(root.adapter_config)
    with transfer.commit_admission({root.id}, w.id):
        root.adapter_config['native_passthrough'] = True
        assert root.adapter_config != before


def test_native_passthrough_blocks_before_mutation_in_real_handler(tree, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from packages.web import native_control_api as native
    from packages.core import worker
    w, root, _, _ = tree
    before = copy.deepcopy(root.adapter_config)
    monkeypatch.setattr(native, '_target', lambda *args, **kwargs: (root, None))
    monkeypatch.setattr(native, 'read_json_object', AsyncMock(return_value={'enabled': True}))
    monkeypatch.setattr(worker, '_shutdown_started', False)
    monkeypatch.setattr(worker, 'find_alive_worker_by_session', lambda _: None)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await native.passthrough(None, root.id)
            assert root.adapter_config == before
    asyncio.run(execute())


def test_qq_outbox_production_drain_does_not_mutate_during_admission(tree, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from packages.core import qq_reports
    w, root, _, _ = tree
    root.qq_report_outbox = {'owned-report': {'state': 'pending', 'target': 'fixture-target', 'text': 'fixture'}}
    root.qq_report_targets = set()
    before = copy.deepcopy(root.qq_report_outbox)
    send = AsyncMock()
    monkeypatch.setattr(qq_reports, '_sender', send)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            await qq_reports._drain(root.id)
            assert root.qq_report_outbox == before
            send.assert_not_awaited()
    asyncio.run(execute())


def test_worker_native_state_real_handler_rejects_before_mutating(tree, monkeypatch):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    control = SimpleNamespace(session_id=root.id, native_passthrough_enabled=False)
    monkeypatch.setattr(worker, '_session', lambda _: root)
    before = copy.deepcopy(root.adapter_config)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker._record_native_settings_state(control, uncertain=True)
            assert root.adapter_config == before
    asyncio.run(execute())


def test_worker_direct_steer_blocks_before_ledger_mutation(tree, monkeypatch):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    root.adapter_config['_steer_requests'] = {'fixture': {'status': 'pending'}}
    before = copy.deepcopy(root.adapter_config)
    control = SimpleNamespace(session_id=root.id)
    monkeypatch.setattr(worker, '_session', lambda _: root)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker._record_direct_steer(control, 'fixture', None, ledger_id='fixture')
            assert root.adapter_config == before
    asyncio.run(execute())


def test_worker_requeue_actual_path_rejects_before_queue_mutation(tree):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    item = {'id': 'fixture', 'type': 'task', 'deliveryState': 'reserved'}
    root.queue_pending.append(item)
    before = copy.deepcopy(root.queue_pending)
    worker_value = SimpleNamespace(worker_id='fixture-worker', pending_restart=False)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker._requeue_queue_unit_locked(worker_value, root, [item], 'fixture')
            assert root.queue_pending == before
    asyncio.run(execute())


def test_worker_start_production_path_rejects_during_admission(tree, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from packages.core import worker
    w, root, _, _ = tree
    spawn = AsyncMock()
    monkeypatch.setattr(worker, '_spawn_process', spawn)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker._create_worker(root.id)
            spawn.assert_not_awaited()
    asyncio.run(execute())


def test_expired_mutation_context_cannot_bypass_later_import(tree):
    import asyncio
    w, root, _, _ = tree
    async def execute():
        release = asyncio.Event()
        async def inherited():
            await release.wait()
            transfer.assert_session_write_allowed(root.id)
        with transfer.session_mutation(root.id):
            task = asyncio.create_task(inherited())
        with transfer.commit_admission({root.id}, w.id):
            release.set()
            with pytest.raises(transfer.MigrationConflict):
                await task
    asyncio.run(execute())


def test_expired_workspace_context_cannot_bypass_later_import(tree):
    import asyncio
    w, root, _, _ = tree
    async def execute():
        release = asyncio.Event()
        async def inherited():
            await release.wait()
            with transfer.workspace_mutation(w.id):
                pass
        with transfer.workspace_mutation(w.id):
            task = asyncio.create_task(inherited())
        with transfer.commit_admission({root.id}, w.id):
            release.set()
            with pytest.raises(transfer.MigrationConflict):
                await task
    asyncio.run(execute())


def test_cancelled_published_read_does_not_leave_store_reader_stuck(tree):
    import asyncio
    import threading
    from packages.web import server
    entered, release = threading.Event(), threading.Event()
    def slow_read():
        entered.set()
        assert release.wait(5)
        return session.list_all(load_history=False)
    async def run():
        task = asyncio.create_task(server._store_read(slow_read))
        await asyncio.to_thread(entered.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        release.set()
        await asyncio.sleep(.05)
        rows = await asyncio.wait_for(server._store_read(session.list_all, load_history=False), 3)
        assert rows
    asyncio.run(run())


def test_import_name_reservation_drains_conflicting_rename(tree, tmp_path):
    import threading
    import time
    w, root, _, _ = tree
    other = session.create('other-reservation', adapter='codex', workdir=str(tmp_path))
    started, release, entered = threading.Event(), threading.Event(), threading.Event()
    def rename():
        with transfer.session_name_mutation(other.id, 'reserved-name'):
            started.set()
            assert release.wait(5)
    def importer():
        with transfer.commit_admission({root.id}, w.id, ['reserved-name']):
            entered.set()
            assert release.wait(5)
    first = threading.Thread(target=rename)
    second = threading.Thread(target=importer)
    first.start()
    try:
        assert started.wait(2)
        second.start()
        deadline = time.monotonic() + 2
        while not transfer._ADMIT_ACTIVE and time.monotonic() < deadline:
            time.sleep(.005)
        assert transfer._ADMIT_ACTIVE and not entered.is_set()
        with pytest.raises(transfer.MigrationConflict):
            with transfer.session_name_mutation(other.id, 'reserved-name'):
                pass
        with transfer.session_name_mutation(other.id, 'independent-name'):
            pass
        release.set()
        first.join(5); second.join(5)
        assert entered.is_set() and not first.is_alive() and not second.is_alive()
    finally:
        release.set()
        first.join(5)
        if second.ident: second.join(5)


def test_operation_id_reuse_changed_request_is_conflict(tree):
    w, a, b, c = tree
    p = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {'workspace': 'idem-ws', 'sessions': {
        a.id: 'idem-a', b.id: 'idem-b', c.id: 'idem-c'}}}
    plan = _commit_preflight(p, choices, commit_mode=True)
    kwargs = dict(choices=choices, expected_digest=plan['plan']['packageDigest'],
                  operation_id='wtx_'+'c'*16, preflight_fn=_commit_preflight)
    assert transfer.commit_package(p, **kwargs)['ok']
    assert transfer.commit_package(p, **kwargs)['idempotent']
    altered = copy.deepcopy(p); altered['sessions'][0]['original_prompt'] = 'different'
    response = transfer.commit_package(altered, **kwargs)
    assert not response['ok'] and response['error']['code'] == 'operation_conflict'


@pytest.mark.parametrize('changed', [False, True])
def test_concurrent_same_operation_identity(tree, monkeypatch, changed):
    import concurrent.futures
    import threading
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {'workspace': 'concurrent-ws', 'sessions': {
        a.id: 'concurrent-a', b.id: 'concurrent-b', c.id: 'concurrent-c'}}}
    preview = _commit_preflight(package, choices, commit_mode=True)
    kwargs = dict(choices=choices, expected_digest=preview['plan']['packageDigest'],
                  operation_id='wtx_' + 'f' * 16, preflight_fn=_commit_preflight)
    entered, release = threading.Event(), threading.Event()
    original_write = transfer._write_bytes
    def held_write(path, data):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
        return original_write(path, data)
    monkeypatch.setattr(transfer, '_write_bytes', held_write)
    other = copy.deepcopy(package)
    if changed:
        other['sessions'][0]['original_prompt'] = 'another request'
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
        first = executor.submit(transfer.commit_package, package, **kwargs)
        try:
            assert entered.wait(3)
            second = executor.submit(transfer.commit_package, other, **kwargs)
        finally:
            release.set()
        result = first.result(timeout=5)
        again = second.result(timeout=5)
    assert result['ok']
    if changed:
        assert not again['ok'] and again['error']['code'] == 'operation_conflict'
    else:
        assert again['ok'] and again['idempotent'] and again['mapping'] == result['mapping']


def test_overwrite_rejects_target_metadata_change_after_confirmation(tree):
    w, a, b, c = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'imported value'
    choices = {'conflict': 'overwrite'}
    preview = _commit_preflight(package, choices, commit_mode=True)
    assert preview['preflightReady']
    a.original_prompt = 'concurrent target change'
    session.save(a)
    result = transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id='wtx_' + 'e' * 16, preflight_fn=_commit_preflight)
    assert not result['ok'] and result['error']['code'] == 'preflight_stale'
    assert session.get(a.id, load_history=False).original_prompt == 'concurrent target change'


def test_receipt_failure_after_committed_rolls_forward(tree, monkeypatch):
    w, a, b, c = tree
    p = transfer.export_package(w.id, plugins)['package']
    choices = {'conflict': 'new_ids', 'names': {'workspace': 'receipt-ws', 'sessions': {
        a.id: 'receipt-a', b.id: 'receipt-b', c.id: 'receipt-c'}}}
    plan = _commit_preflight(p, choices, commit_mode=True)
    original = transfer._remember_receipt
    calls = []
    def fail_once(*args):
        calls.append(1)
        if len(calls) == 1: raise OSError('injected receipt failure')
        return original(*args)
    monkeypatch.setattr(transfer, '_remember_receipt', fail_once)
    kwargs = dict(choices=choices, expected_digest=plan['plan']['packageDigest'],
                  operation_id='wtx_'+'d'*16, preflight_fn=_commit_preflight)
    with pytest.raises(OSError, match='injected receipt failure'):
        transfer.commit_package(p, **kwargs)
    result = transfer.commit_package(p, **kwargs)
    assert result['idempotent'] and result['status'] == 'committed'
    assert workspace.get(result['workspaceId']).name == 'receipt-ws'


def test_committed_receipt_recovery_preserves_unsaved_live_history(tree, monkeypatch):
    w, root, _, _ = tree
    root.history.append({'role': 'user', 'content': 'unsaved during receipt recovery'})
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'committed metadata'
    choices = {'conflict': 'overwrite'}
    preview = _commit_preflight(package, choices, commit_mode=True)
    original = transfer._remember_receipt
    calls = []
    def fail_once(*args):
        calls.append(1)
        if len(calls) == 1:
            raise OSError('receipt write failed')
        return original(*args)
    monkeypatch.setattr(transfer, '_remember_receipt', fail_once)
    kwargs = dict(choices=choices, expected_digest=preview['plan']['packageDigest'],
                  operation_id='wtx_' + '8' * 16, preflight_fn=_commit_preflight)
    with pytest.raises(OSError, match='receipt write failed'):
        transfer.commit_package(package, **kwargs)
    restored = session.get(root.id)
    assert restored.original_prompt == 'committed metadata'
    assert restored.history[-1]['content'] == 'unsaved during receipt recovery'
    assert transfer.commit_package(package, **kwargs)['idempotent']


def test_pinned_read_view_remains_old_after_commit_publishes(tree, monkeypatch):
    import threading
    w, root, child, leaf = tree
    root.history.append({'role': 'user', 'content': 'live before publication'})
    package = transfer.export_package(w.id, plugins)['package']
    package['workspace']['name'] = 'new published workspace'
    package['sessions'][0]['original_prompt'] = 'new published prompt'
    choices = {'conflict': 'overwrite'}
    preview = _commit_preflight(package, choices, commit_mode=True)
    entered, release = threading.Event(), threading.Event()
    original = transfer._write_bytes
    results = []
    def held_write(path, value):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
        return original(path, value)
    monkeypatch.setattr(transfer, '_write_bytes', held_write)
    writer = threading.Thread(target=lambda: results.append(transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id='wtx_' + '0' * 16, preflight_fn=_commit_preflight)))
    writer.start()
    try:
        assert entered.wait(3)
        with transfer.published_read_view():
            assert workspace.get(w.id).name == 'owned-workspace'
            release.set()
            writer.join(5)
            assert not writer.is_alive() and results[0]['ok']
            assert workspace.get(w.id).name == 'owned-workspace'
            assert session.get(root.id).original_prompt == 'instructions'
            assert session.effective_workspace_ids(session.get(leaf.id)) == [w.id]
            assert session.session_pin_state()['sessionIds'] == [leaf.id]
            assert session.history_page(root.id)['history'][-1]['content'] == 'live before publication'
        assert workspace.get(w.id).name == 'new published workspace'
        assert session.get(root.id).original_prompt == 'new published prompt'
        assert session.history_page(root.id)['history'][-1]['content'] == 'live before publication'
    finally:
        release.set()
        writer.join(5)


def test_read_started_before_admission_remains_on_original_metadata(tree):
    import threading
    w, root, _, _ = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['workspace']['name'] = 'replacement workspace'
    package['sessions'][0]['original_prompt'] = 'replacement prompt'
    choices = {'conflict': 'overwrite'}
    preview = _commit_preflight(package, choices, commit_mode=True)
    results = []
    with transfer.published_read_view():
        assert workspace.get(w.id).name == 'owned-workspace'
        writer = threading.Thread(target=lambda: results.append(transfer.commit_package(
            package, choices=choices, expected_digest=preview['plan']['packageDigest'],
            operation_id='wtx_' + '1' * 16, preflight_fn=_commit_preflight)))
        writer.start()
        writer.join(5)
        assert not writer.is_alive() and results[0]['ok']
        assert session.get(root.id).original_prompt == 'instructions'


def test_unrelated_workspace_read_proceeds_while_transfer_writer_is_paused(tree, tmp_path):
    import threading
    other = workspace.create('unrelated-workspace')
    writer_entered = threading.Event()
    release_writer = threading.Event()
    read_done = threading.Event()
    def writer():
        with transfer.migration_write():
            writer_entered.set()
            release_writer.wait(3)
    def reader():
        workspace.get(other.id)
        read_done.set()
    t = threading.Thread(target=writer)
    t.start()
    reader_thread = None
    try:
        assert writer_entered.wait(2)
        reader_thread = threading.Thread(target=reader)
        reader_thread.start()
        assert read_done.wait(.5), 'unrelated Workspace read is blocked by global migration gate'
    finally:
        release_writer.set()
        t.join(3)
        if reader_thread: reader_thread.join(3)


def test_retention_reference_scan_does_not_cross_transfer_writer(tree):
    import concurrent.futures
    import threading
    import time
    from pathlib import Path
    from packages.web import server
    entered, release = threading.Event(), threading.Event()
    def writer():
        with transfer.migration_write():
            entered.set()
            assert release.wait(5)
    thread = threading.Thread(target=writer)
    thread.start()
    try:
        assert entered.wait(2)
        with concurrent.futures.ThreadPoolExecutor() as executor:
            scan = executor.submit(server._retention_workdir_reference_snapshot, time.monotonic() + 10)
            try:
                assert not scan.done()
            finally:
                release.set()
            state = scan.result(timeout=5)
            assert callable(state)
            referenced, reason = state(Path(tree[1].workdir).resolve())
            assert referenced and reason in {'workdir_referenced_by_workspace', 'workdir_referenced_by_session'}
    finally:
        release.set()
        thread.join(5)
        assert not thread.is_alive()


def test_commit_registers_imported_workdir_references_until_write_completes(tree, monkeypatch):
    import threading
    from packages.core import workdir_retention
    w, _, _, _ = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'retention fence'
    choices = {'conflict': 'overwrite'}
    preview = _commit_preflight(package, choices, commit_mode=True)
    entered, release = threading.Event(), threading.Event()
    original = transfer._write_bytes
    result = []
    def held_write(path, value):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
        return original(path, value)
    monkeypatch.setattr(transfer, '_write_bytes', held_write)
    with workdir_retention.REFERENCE_LOCK:
        before = workdir_retention._writers
    thread = threading.Thread(target=lambda: result.append(transfer.commit_package(
        package, choices=choices, expected_digest=preview['plan']['packageDigest'],
        operation_id='wtx_' + '6' * 16, preflight_fn=_commit_preflight)))
    thread.start()
    try:
        assert entered.wait(3)
        with workdir_retention.REFERENCE_LOCK:
            assert workdir_retention._writers > before
    finally:
        release.set()
        thread.join(5)
    assert not thread.is_alive() and result[0]['ok']
    with workdir_retention.REFERENCE_LOCK:
        assert workdir_retention._writers == before


def test_unrelated_workspace_http_view_completes_during_transfer_write(tree, tmp_path, monkeypatch):
    import socket
    import threading
    import time
    import httpx
    import uvicorn
    from packages.automation.auth import UserAuth
    from packages.web import server
    from tests.support.auth_credentials import provision
    auth = UserAuth(tmp_path / 'http-view-auth')
    token = auth.login(provision(auth))
    monkeypatch.setattr(server.app.state, 'automation', SimpleNamespace(auth=auth), raising=False)
    other = workspace.create('independent-http-workspace')
    other_session = session.create('independent-http-session', adapter='codex', workdir=str(tmp_path))
    # Real commit preflight loads the Session index before entering its writer.
    session.list_all(load_history=False)
    sock = socket.socket(); sock.bind(('127.0.0.1', 0)); sock.listen(128)
    assert sock.getsockname()[1] not in (8767, 8768)
    host = uvicorn.Server(uvicorn.Config(server.app, lifespan='off', log_level='error'))
    server_thread = threading.Thread(target=host.run, kwargs={'sockets': [sock]}, daemon=True)
    entered, release = threading.Event(), threading.Event()
    def paused_writer():
        with transfer.commit_admission({tree[1].id, tree[2].id, tree[3].id}, tree[0].id):
            with transfer.migration_write():
                transfer.publish_transfer_read_view({tree[1].id, tree[2].id, tree[3].id})
                entered.set(); release.wait(5)
    writer = threading.Thread(target=paused_writer)
    server_thread.start()
    try:
        for _ in range(100):
            if host.started: break
            time.sleep(.02)
        assert host.started
        writer.start(); assert entered.wait(2)
        with httpx.Client(base_url=f'http://127.0.0.1:{sock.getsockname()[1]}', trust_env=False, timeout=.7) as client:
            response = client.get('/api/workspaces/' + other.id, headers={'Authorization': 'Bearer ' + token})
            assert response.status_code == 200 and response.json()['ok']
            changed = client.patch('/api/sessions/' + other_session.id,
                                   json={'originalPrompt': 'unrelated change'},
                                   headers={'Authorization': 'Bearer ' + token})
            assert changed.status_code == 200, changed.text
            assert changed.json()['originalPrompt'] == 'unrelated change'
    finally:
        release.set()
        if writer.ident: writer.join(5)
        host.should_exit = True; server_thread.join(10); sock.close()
        assert not server_thread.is_alive()


def test_zombie_cleanup_production_path_admits_before_mutation(tree, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from packages.core import worker
    w, root, _, _ = tree
    root.active_task_id = 'task-fixture'
    root.queue_pending = []
    control = SimpleNamespace(status='running', _zombie_reported=False,
                              _current_task_id='task-fixture', session_id=root.id,
                              worker_id='worker-fixture', _prompt_ref=None)
    monkeypatch.setattr(worker, '_enqueue_report', AsyncMock())
    monkeypatch.setattr(worker, '_error_report_diagnostic', lambda *args: {})
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            await worker._enqueue_zombie_report(control, 'fixture')
            assert root.active_task_id == 'task-fixture'
        control._zombie_reported = False
        await worker._enqueue_zombie_report(control, 'fixture')
        assert root.active_task_id is None
        assert session.get(root.id).active_task_id is None
    asyncio.run(execute())


def test_worker_branch_and_steer_entrypoints_reject_before_cache_changes(tree, monkeypatch):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    control = SimpleNamespace(session_id=root.id, worker_id='guarded-worker')
    monkeypatch.setitem(worker.workers, control.worker_id, control)
    root.adapter_config['_steer_requests'] = {'fixture': {'status': 'pending'}}
    row = {'id': 'item-fixture', 'queueSteerPending': True,
           'queueSteerRequestId': 'request-fixture', 'queueSteerWorkerId': control.worker_id,
           'queueSteerGeneration': 1}
    root.queue_pending.append(row)
    before_config = copy.deepcopy(root.adapter_config)
    before_queue = copy.deepcopy(root.queue_pending)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker.branch_worker(control.worker_id, root.id)
            with pytest.raises(transfer.MigrationConflict):
                await worker.steer_worker(control.worker_id, 'fixture', 'steer:fixture')
            with pytest.raises(transfer.MigrationConflict):
                await worker._settle_queue_steer(control, root, row, 'fixture', 'error',
                                                 'request-fixture', 1, disposition='rejected')
            assert root.adapter_config == before_config
            assert root.queue_pending == before_queue
    asyncio.run(execute())


def test_worker_queue_edit_lease_guard_preserves_read_and_blocks_writes(tree):
    from packages.core import worker
    w, root, _, _ = tree
    root.queue_edit_locks = {'expired': {'tokenHash': 'x' * 64, 'expiresAt': 1}}
    before = copy.deepcopy(root.queue_edit_locks)
    with transfer.commit_admission({root.id}, w.id):
        assert worker.queue_item_edit_locked(root, 'expired') is False
        with pytest.raises(transfer.MigrationConflict):
            worker.acquire_queue_edit_lock(root, 'new', 'token')
        with pytest.raises(transfer.MigrationConflict):
            worker.release_queue_edit_lock(root, 'expired', 'token')
        assert root.queue_edit_locks == before
    lease, conflict = worker.acquire_queue_edit_lock(root, 'new', 'token')
    assert lease and not conflict
    assert worker.release_queue_edit_lock(root, 'new', 'token')
    assert worker.queue_item_edit_locked(root, 'expired') is False
    assert 'expired' not in root.queue_edit_locks


def test_worker_queue_public_entrypoints_reject_without_in_place_changes(tree):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    root.queue_pending = [{'id': 'fixture', 'deliveryState': 'queued', 'nextAttemptAt': 10}]
    before = copy.deepcopy(root.queue_pending)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker.enqueue_user_message(root.id, 'fixture')
            with pytest.raises(transfer.MigrationConflict):
                await worker.retry_pending_item(root.id, 'fixture')
            with pytest.raises(transfer.MigrationConflict):
                await worker._auto_force_restart_item(root.id, 'fixture')
            assert root.queue_pending == before
    asyncio.run(execute())


def test_worker_shared_enqueue_rejects_before_idempotency_index_mutation(tree):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    before = copy.deepcopy(root.queue_pending)
    index_before = copy.deepcopy(root.queue_idempotency_index)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker._persist_task_item(root, 'fixture', 'user', None, None, 'fixture-id')
            assert root.queue_pending == before
            assert root.queue_idempotency_index == index_before
    asyncio.run(execute())


def test_worker_enqueue_cancellation_keeps_admission_until_real_save_retires(tree, monkeypatch):
    import asyncio
    import threading
    from packages.core import worker
    w, root, _, _ = tree
    entered, release = threading.Event(), threading.Event()
    original = session._save_body
    def held_save(value, *args, **kwargs):
        if value.id == root.id:
            entered.set()
            assert release.wait(5)
        return original(value, *args, **kwargs)
    monkeypatch.setattr(session, '_save_body', held_save)
    async def execute():
        task = asyncio.create_task(worker.enqueue_user_message(root.id, 'cancel-fixture',
                                                               client_message_id='cancel-fixture'))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            with transfer._GATE_CONDITION:
                assert transfer._ACTIVE_SESSION_MUTATIONS.get(root.id, 0) > 0
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert any(item.get('clientMessageId') == 'cancel-fixture' for item in root.queue_pending)
        with transfer._GATE_CONDITION:
            assert root.id not in transfer._ACTIVE_SESSION_MUTATIONS
    asyncio.run(execute())


def test_native_passthrough_cancellation_retains_successfully_saved_value(tree, monkeypatch):
    import asyncio
    import threading
    from unittest.mock import AsyncMock
    from packages.web import native_control_api as native
    from packages.core import worker
    _, root, _, _ = tree
    entered, release = threading.Event(), threading.Event()
    original = session._save_body
    def held_save(value, *args, **kwargs):
        if value.id == root.id:
            entered.set()
            assert release.wait(5)
        return original(value, *args, **kwargs)
    monkeypatch.setattr(session, '_save_body', held_save)
    monkeypatch.setattr(native, '_target', lambda *args, **kwargs: (root, None))
    monkeypatch.setattr(native, 'read_json_object', AsyncMock(return_value={'enabled': True}))
    monkeypatch.setattr(worker, '_shutdown_started', False)
    monkeypatch.setattr(worker, 'find_alive_worker_by_session', lambda _: None)
    async def execute():
        task = asyncio.create_task(native.passthrough(None, root.id))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert root.adapter_config['native_passthrough'] is True
        saved = json.loads(session._path(root.id).read_text(encoding='utf-8'))
        assert saved['adapter_config']['native_passthrough'] is True
    asyncio.run(execute())


def test_deferred_queue_steer_acquires_its_own_session_admission(tree):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    root.queue_pending = [{'id': 'fixture', 'deliveryState': 'queued'}]
    before = copy.deepcopy(root.queue_pending)
    async def execute():
        release = asyncio.Event()
        async def deferred():
            await release.wait()
            return await worker._steer_queue_item(root.id, 'fixture', 1)
        with transfer.session_mutation(root.id):
            task = asyncio.create_task(deferred())
        with transfer.commit_admission({root.id}, w.id):
            release.set()
            with pytest.raises(transfer.MigrationConflict):
                await task
            assert root.queue_pending == before
    asyncio.run(execute())


def test_worker_requeue_rejects_a_pre_import_session_reference(tree):
    import asyncio
    from packages.core import worker
    _, root, _, _ = tree
    item = {'id': 'fixture', 'type': 'task', 'deliveryState': 'reserved'}
    root.queue_pending.append(item)
    before = copy.deepcopy(root.queue_pending)
    control = SimpleNamespace(worker_id='fixture-worker', pending_restart=False)
    async def execute():
        transfer._advance_generations({root.id})
        try:
            with pytest.raises(transfer.MigrationConflict):
                await worker._requeue_queue_unit_locked(control, root, [item], 'fixture')
            assert root.queue_pending == before
        finally:
            transfer._SESSION_GENERATIONS.pop(root.id, None)
    asyncio.run(execute())


def test_manual_report_real_entry_rejects_before_manager_receipt_mutation(tree):
    import asyncio
    from packages.core import worker
    from tests.test_manual_task_report import _append_run
    w, manager, child, _ = tree
    terminal = _append_run(child, 'fixture-task', 1, ['fixture answer'])
    before_queue = copy.deepcopy(manager.queue_pending)
    before_ledger = copy.deepcopy(manager.queue_delivery_ledger)
    async def execute():
        with transfer.commit_admission({manager.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker.enqueue_manual_report(child.id, 'fixture-task', 1, terminal['tail_id'])
            assert manager.queue_pending == before_queue
            assert manager.queue_delivery_ledger == before_ledger
    asyncio.run(execute())


def test_registered_worker_residual_blocks_overwrite_and_terminal_mutation(tree, monkeypatch):
    import asyncio
    from packages.core import worker
    w, root, _, _ = tree
    package = transfer.export_package(w.id, plugins)['package']
    package['sessions'][0]['original_prompt'] = 'changed'
    control = SimpleNamespace(worker_id='residual-worker', session_id=root.id)
    monkeypatch.setitem(worker.workers, control.worker_id, control)
    monkeypatch.setitem(worker._workers_by_session, root.id, control)
    result = _commit_preflight(package, {'conflict': 'overwrite'}, commit_mode=True)
    assert any(issue['code'] == 'worker_active' for issue in result['issues'])
    before = copy.deepcopy(root.last_result)
    async def execute():
        with transfer.commit_admission({root.id}, w.id):
            with pytest.raises(transfer.MigrationConflict):
                await worker._persist_terminal_state(control, root, 'done', 'fixture')
            assert root.last_result == before
    asyncio.run(execute())


def test_worker_cleanup_holds_admission_after_unregister_until_final_save(tree, monkeypatch):
    import asyncio
    import threading
    from unittest.mock import AsyncMock
    from packages.core import worker
    w, root, _, _ = tree
    control = worker.Worker(worker_id='cleanup-fixture', session_id=root.id, adapter=None)
    monkeypatch.setitem(worker.workers, control.worker_id, control)
    monkeypatch.setitem(worker._workers_by_session, root.id, control)
    monkeypatch.setattr(worker, '_stop_worker_tasks', AsyncMock())
    monkeypatch.setattr(worker, '_kill_process_tree', AsyncMock())
    monkeypatch.setattr(worker, '_kill_takeover_terminal', AsyncMock())
    monkeypatch.setattr(worker, '_bcast', AsyncMock())
    reached, release, admitted = threading.Event(), threading.Event(), threading.Event()
    async def held_clear(value):
        assert value is root
        reached.set()
        assert await asyncio.to_thread(release.wait, 5)
    monkeypatch.setattr(worker, '_persist_clear_active_task_if_not_pending', held_clear)
    def commit_gate():
        with transfer.commit_admission({root.id}, w.id):
            admitted.set()
    async def execute():
        task = asyncio.create_task(worker.cleanup_worker_background(control.worker_id, root.id))
        thread = threading.Thread(target=commit_gate)
        try:
            assert await asyncio.to_thread(reached.wait, 3)
            assert control.worker_id not in worker.workers
            thread.start()
            def blocked():
                with transfer._GATE_CONDITION:
                    return transfer._GATE_CONDITION.wait_for(lambda: transfer._ADMIT_ACTIVE, timeout=3)
            assert await asyncio.to_thread(blocked)
            assert not admitted.is_set()
        finally:
            release.set()
            await task
            if thread.ident:
                await asyncio.to_thread(thread.join, 5)
        assert admitted.is_set() and not thread.is_alive()
    asyncio.run(execute())
