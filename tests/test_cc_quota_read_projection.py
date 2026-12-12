"""Approved source quota records retain real state, without a write authority."""
import copy
import json
import time

import pytest

from packages.core import background_jobs as jobs
from packages.jobs import cc_legacy
from tests.test_quota_native_admission import owned_tcp, pump
from tests.test_quota_policy import Fake


def test_real_http_source_once_unknown_and_monitor_scheduled_are_readonly(tmp_path, monkeypatch):
    root = tmp_path / 'owned'
    adapter = Fake(time.time())
    from packages.jobs import api as legacy_api
    monkeypatch.setenv('PAN_BACKGROUND_JOBS_DIR', str(root / 'background_jobs'))
    monkeypatch.setattr(legacy_api, '_job_root', lambda: root / 'background_jobs')
    with owned_tcp(root, adapter=adapter) as h:
        url = '/api/automation/quota-policy'
        assert h.client.put(url, json={'mode': 'automatic', 'maSessionId': 'ma',
                                      'expectedRevision': 0}).status_code == 200
        identities = []
        for kind in ('once', 'monitor95'):
            created = h.client.post(url + '/query-jobs', json={'kind': kind,
                'expectedRevision': h.policy.store.read()['revision']})
            assert created.status_code == 200, created.text
            identities.append(created.json()['job']['jobId'])
        adapter.fail = True
        pump(h)
        once, monitor = [jobs.get(identity, h.policy.root) for identity in identities]
        assert once['status'] == 'completed' and once['enabled'] is False
        assert monitor['status'] == 'scheduled' and monitor['enabled'] is True
        assert once['quotaResult'] == monitor['quotaResult'] == {'status': 'unknown', 'thresholdReached': False}
        forged = {**copy.deepcopy(monitor), 'jobId': 'job_forged_quota', 'ccQuotaMonitor': {'readOnly': True}}
        path = h.policy.root / 'jobs' / (forged['jobId'] + '.json')
        path.write_text(json.dumps(forged), encoding='utf8')
        before = {p: p.read_bytes() for p in h.policy.root.rglob('*.json')}
        policy_bytes = h.policy.store.path.read_bytes()
        for _ in range(2):
            response = h.client.get('/api/jobs/legacy-list')
            assert response.status_code == 200, response.text
            rows = {r['jobId']: r for r in response.json()['jobs']}
            for original in (once, monitor):
                row = rows[original['jobId']]
                source_view = legacy_api._view(original, registry_root=h.policy.root)
                for key in ('status', 'enabled', 'quotaResult', 'quotaPolicy', 'schedule'):
                    assert row[key] == source_view[key]
                assert row['ccQuotaMonitor'] == {'readOnly': True}
                assert 'retirementStatus' not in row and row['unified']['compatibility'] is True
                detail = h.client.get('/api/jobs/legacy/' + original['jobId'])
                assert detail.status_code == 200 and detail.json()['job'] == row
                runs = h.client.get('/api/jobs/' + original['jobId'] + '/runs')
                assert runs.status_code == 200 and len(runs.json()['items']) == 1
            assert rows[forged['jobId']]['retirementStatus'] == 'Retired'
            assert rows[forged['jobId']]['enabled'] is False
            assert 'ccQuotaMonitor' not in rows[forged['jobId']]
        assert before == {p: p.read_bytes() for p in h.policy.root.rglob('*.json')}
        assert h.policy.store.path.read_bytes() == policy_bytes
        assert not h.policy.store.read()['commands'] and not adapter.effects
        assert h.client.get('/api/jobs').json()['items'] == []
        assert h.client.get('/api/jobs/actions').status_code == 200
        for identity in identities:
            # The source policy owns cancellation, not this unified read projection.
            for method, suffix, body in [('PATCH', '', {'enabled': False}),
                ('POST', '/run-now', {}), ('DELETE', '', None)]:
                refusal = h.client.request(method, '/api/legacy/jobs/' + identity + suffix, json=body)
                assert refusal.status_code == 410, refusal.text
            assert h.client.post('/api/background-jobs/' + identity + '/cancel').status_code in (404, 405)
        # Source epoch cancellation remains independent of the read-only view.
        state = h.policy.store.read()
        assert h.client.put(url, json={'mode': 'manual', 'maSessionId': 'ma',
                                      'expectedRevision': state['revision']}).status_code == 200
        rows = {r['jobId']: r for r in h.client.get('/api/jobs/legacy-list').json()['jobs']}
        assert all(rows[identity]['status'] == 'cancelled' and rows[identity]['enabled'] is False
                   and rows[identity]['ccQuotaMonitor'] == {'readOnly': True} for identity in identities)
        # Original direct API admissions have no command receipt. Once its
        # purpose mapping is replaced, old history is not an ownership grant.
        state = h.policy.store.read()
        assert h.client.put(url, json={'mode': 'automatic', 'maSessionId': 'ma',
                                      'expectedRevision': state['revision']}).status_code == 200
        state = h.policy.store.read()
        replacement = h.client.post(url + '/query-jobs', json={'kind': 'once',
            'expectedRevision': state['revision']})
        assert replacement.status_code == 200 and replacement.json()['job']['jobId'] != identities[0]
        rows = {r['jobId']: r for r in h.client.get('/api/jobs/legacy-list').json()['jobs']}
        assert rows[identities[0]]['retirementStatus'] == 'Retired'
        assert 'ccQuotaMonitor' not in rows[identities[0]]


@pytest.mark.parametrize('tamper', ['unmapped', 'epoch', 'identity', 'action', 'foreign', 'closed', 'ma', 'extra-command'])
def test_projection_requires_policy_owner_and_exact_record_identity(tmp_path, tamper):
    with owned_tcp(tmp_path / 'owned', adapter=Fake(time.time())) as h:
        assert h.client.put('/api/automation/quota-policy', json={'mode': 'automatic',
            'maSessionId': 'ma', 'expectedRevision': 0}).status_code == 200
        created = h.client.post('/api/automation/quota-policy/query-jobs', json={
            'kind': 'once', 'expectedRevision': h.policy.store.read()['revision']})
        assert created.status_code == 200
        identity = created.json()['job']['jobId']
        root = h.policy.root
        assert len(cc_legacy.verified_quota_monitors(h.policy, h.service.owner, root)) == 1
        job = jobs.get(identity, root)
        if tamper == 'unmapped':h.policy.store.change(lambda s: s['jobs'].clear())
        elif tamper == 'epoch':job['quotaPolicy']['epoch'] += 1
        elif tamper == 'identity':job['jobId'] = 'job_other'
        elif tamper == 'action':job['action']['api'] = 'arbitrary'
        elif tamper == 'foreign':root = tmp_path / 'foreign' / 'background_jobs'
        elif tamper == 'closed':h.service.owner.set_state('closed')
        elif tamper == 'ma':job['quotaPolicy']['maSessionId'] = 'forged'
        elif tamper == 'extra-command':job['argv'] = ['unrelated-command']
        (h.policy.root / 'jobs' / (identity + '.json')).write_text(json.dumps(job), encoding='utf8')
        before = h.policy.store.path.read_bytes()
        assert cc_legacy.verified_quota_monitors(h.policy, h.service.owner, root) == []
        assert h.policy.store.path.read_bytes() == before


@pytest.mark.parametrize('operation', ['monitor95_job', 'reset_wake_job'])
def test_unmapped_history_needs_exact_original_completed_command(tmp_path, operation):
    import asyncio
    from packages.automation.quota_identity import worker
    adapter = Fake(time.time())
    with owned_tcp(tmp_path / 'owned', adapter=adapter) as h:
        assert h.client.put('/api/automation/quota-policy', json={'mode': 'automatic',
            'maSessionId': 'ma', 'expectedRevision': 0}).status_code == 200
        target = worker(next(w for w in adapter.workers if w['role'] == 'ma'), adapter.runtimeEpoch)
        arguments = ({'wakeTarget': target, 'expectedAccountId': 'a', 'runtimeEpoch': adapter.runtimeEpoch}
            if operation == 'monitor95_job' else {'sessionId': 'ma', 'at': time.time() + 600,
                'blockedWorkers': [target], 'expectedAccountId': 'a', 'runtimeEpoch': adapter.runtimeEpoch})
        key = h.policy.store.change(lambda s: h.policy.command(s, 'owned-case', operation, **arguments))
        asyncio.run_coroutine_threadsafe(h.policy.dispatch(), h.loop).result(timeout=10)
        command = h.policy.store.read()['commands'][key]
        assert command['status'] == 'completed' and command.get('jobId')
        identity = command['jobId']
        original = jobs.get(identity, h.policy.root)
        # Exercise source epoch cancellation, then emulate loss/replacement of
        # just the purpose index. The completed receipt retains its exact proof.
        state = h.policy.store.read()
        assert h.client.put('/api/automation/quota-policy', json={'mode': 'manual',
            'maSessionId': 'ma', 'expectedRevision': state['revision']}).status_code == 200
        h.policy.store.change(lambda s: s['jobs'].clear())
        current = cc_legacy.verified_quota_monitors(h.policy, h.service.owner, h.policy.root)
        assert len(current) == 1 and current[0]['jobId'] == identity
        assert current[0]['status'] == 'cancelled' and current[0]['quotaPolicy'] == original['quotaPolicy']
        for patch in ({'status': 'uncertain'}, {'jobId': 'job_forged'},
                      {'arguments': {**arguments, 'expectedAccountId': 'other'}}):
            h.policy.store.change(lambda s: s['commands'][key].update(patch))
            assert cc_legacy.verified_quota_monitors(h.policy, h.service.owner, h.policy.root) == []
            h.policy.store.change(lambda s: s['commands'].update({key: copy.deepcopy(command)}))
        assert not adapter.effects


def test_owned_full_http_chromium_quota_projection(tmp_path, monkeypatch):
    import os
    import shutil
    from pathlib import Path
    import socket
    import subprocess
    import httpx
    from tests import test_real_queue_http_e2e as fixture
    from tests.support.auth_credentials import provision
    from packages.jobs.final_api import CanonicalUserAuth
    root = tmp_path / 'owned-quota-projection'
    root.mkdir()
    (root / 'config.json').write_text(json.dumps({'qq': {'enabled': False}, 'wechat': {'enabled': False},
        'remote': {'enabled': False}, 'tailscale': {'startupEnabled': False}, 'lan': {'startupEnabled': False}}), encoding='utf8')
    password = provision(CanonicalUserAuth(root / 'automation'))
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0)); port = reservation.getsockname()[1]
    assert port not in (8767, 8768)
    project = Path(__file__).resolve().parents[1]
    node = shutil.which('node')
    assert node is not None, 'Node is required for the real quota Chromium fixture'
    monkeypatch.setattr(fixture, 'PORT', port)
    monkeypatch.setattr(fixture, 'SERVER_LAUNCHER', project / 'tests/support/quota_projection_http_server.py')
    runtime = fixture._PanRuntime(root)
    evidence = Path(os.environ.get('CC_QUOTA_PROJECTION_EVIDENCE', str(tmp_path / 'browser')))
    evidence.mkdir(parents=True, exist_ok=True)
    try:
        runtime.start()
        with httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=15) as client:
            login = client.post('/api/automation/login', headers={'Origin': runtime.base_url}, json={'key': password})
            assert login.status_code == 200
            client.headers['Authorization'] = 'Bearer ' + login.json()['token']
            url = '/api/automation/quota-policy'
            assert client.put(url, json={'mode': 'automatic', 'maSessionId': 'ma',
                                        'expectedRevision': 0}).status_code == 200
            admitted = {}
            # Bind monitor first, so the synthetic provider is unavailable
            # before the once occurrence can race the live scheduler tick.
            for kind in ('monitor95', 'once'):
                created = client.post(url + '/query-jobs', json={'kind': kind,
                    'expectedRevision': client.get(url).json()['revision']})
                assert created.status_code == 200, created.text
                admitted[kind] = created.json()['job']['jobId']
            identities = [admitted['once'], admitted['monitor95']]
            last_observation = {}
            def ready():
                response = client.get('/api/jobs/legacy-list')
                last_observation['httpStatus'] = response.status_code
                response.raise_for_status()
                rows = {r['jobId']: r for r in response.json()['jobs']}
                last_observation['jobs'] = [{
                    'purpose': purpose, 'present': identity in rows,
                    **{key: rows.get(identity, {}).get(key) for key in
                       ('status', 'enabled', 'quotaResult', 'retirementStatus')}}
                    for purpose, identity in admitted.items()]
                return (all(identity in rows for identity in identities)
                    and rows[identities[0]].get('quotaResult') == {'status': 'unknown', 'thresholdReached': False}
                    and rows[identities[0]]['status'] == 'completed'
                    and rows[identities[1]]['status'] == 'scheduled')
            try:
                fixture._wait_for(ready, timeout=20, label='source once unknown and scheduled monitor')
            except AssertionError:
                checkpoint = root / 'quota-fixture-diagnostic.json'
                last_observation['fixture'] = json.loads(checkpoint.read_text(encoding='utf8')) if checkpoint.exists() else 'missing'
                (evidence / 'readiness-failure.json').write_text(json.dumps(last_observation, indent=2), encoding='utf8')
                raise AssertionError('Quota projection readiness failed: ' + json.dumps(last_observation))
            assert ready()
            rows = {r['jobId']: r for r in client.get('/api/jobs/legacy-list').json()['jobs']}
            for identity in identities:
                original = client.get('/api/background-jobs/' + identity).json()
                for key in ('status', 'enabled', 'quotaResult', 'quotaPolicy'):
                    assert rows[identity].get(key) == original.get(key)
                assert rows[identity]['ccQuotaMonitor'] == {'readOnly': True}
                assert client.post('/api/background-jobs/' + identity + '/cancel').status_code == 410
            env = {**os.environ, 'PAN_TEST_BASE': runtime.base_url, 'PAN_TEST_PASSWORD': password,
                   'PAN_TEST_EVIDENCE': str(evidence)}
            result = subprocess.run([node, str(project / 'packages/web/e2e/cc-quota-readonly.e2e.mjs')],
                cwd=project / 'packages/web', env=env, capture_output=True, text=True, encoding='utf8', timeout=60)
            (evidence / 'chromium.log').write_text(result.stdout + result.stderr, encoding='utf8')
            assert result.returncode == 0, result.stdout + result.stderr
            assert client.get('/api/jobs').json()['items'] == []
            assert client.get(url).json()['commands'] == {}
            (evidence / 'same-input.json').write_text(json.dumps({'source': '0679b44652152a0be47b014250e2c423866e69ad',
                'rawStateEqualsProjection': True, 'once': {'status': 'completed', 'enabled': False, 'result': 'unknown'},
                'monitor95': {'status': 'scheduled', 'enabled': True},
                'canonicalJobs': 0, 'businessEffects': 0}, indent=2), encoding='utf8')
    finally:
        runtime.stop()
    assert fixture._port_is_free(port)
