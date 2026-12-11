"""Original practical quota registry under current owned HTTP/auth boundaries.

Revision3 retires NativeQuota composition, not auth/CAS/no-replay coverage.
"""
import json
import os
from pathlib import Path
import socket
import time

import httpx

from packages.automation.api import install
from packages.automation.quota_policy import Store
from packages.automation.quota_host import production
from tests.test_automation_canonical import canonical
from types import SimpleNamespace


def test_quota_policy_owned_http_default_unavailable_is_unknown(canonical):
    h = canonical
    from packages.core import background_jobs as jobs
    from tests.support.quota_unavailable_source import source
    policy = h.automation.quota_policy
    # The small route fixture does not run the full host lifecycle. Bind the
    # exact production read-only adapter as Service.start does; the real process
    # case below exercises that actual startup binding and cold reopen.
    policy.adapter = production(policy.store, h.automation.worker, h.service.owner.root)
    policy.adapter.runtime = policy
    policy.adapter.source = source(h.root / 'empty-quota')
    install(SimpleNamespace(app=h.app))
    url = '/api/automation/quota-policy'
    state = h.client.get(url).json()
    assert state['mode'] == 'manual' and state['adapter'] == 'unavailable'
    assert state['disabledAccountIds'] == []
    disabled = {'disabledAccountIds': ['owned-disabled'], 'expectedRevision': state['revision']}
    assert h.client.put(url + '/disabled-accounts', json=disabled,
        headers={'Authorization': 'Bearer invalid'}).status_code == 401
    assert h.client.put(url + '/disabled-accounts', json={**disabled,
        'disabledAccountIds': ['duplicate', 'duplicate']}).status_code == 400
    assert h.client.put(url + '/disabled-accounts', json=disabled).status_code == 200
    assert h.client.put(url + '/disabled-accounts', json=disabled).status_code == 409
    state = h.client.get(url).json()
    response = h.client.put(url, json={'mode': 'automatic', 'maSessionId': 'owned-ma',
        'expectedRevision': state['revision']})
    assert response.status_code == 200, response.text
    state = h.client.get(url).json()
    request = {'kind': 'once', 'expectedRevision': state['revision']}
    response = h.client.post(url + '/query-jobs', json=request)
    assert response.status_code == 200, response.text
    job = response.json()['job']
    assert job['kind'] == 'scheduled-task' and job['action'] == {'api': 'quota_query'}
    assert job['quotaPolicy']['purpose'] == 'once'
    assert job['quotaPolicy']['expectedAccountId'] is None
    # Practical's policy revision is authoritative, not NativeQuota's extra
    # immutable admission receipt: a stale request409, a fresh request relinks.
    assert h.client.post(url + '/query-jobs', json=request).status_code == 409
    state = h.client.get(url).json()
    duplicate = h.client.post(url + '/query-jobs', json={'kind': 'once', 'expectedRevision': state['revision']})
    assert duplicate.status_code == 200 and duplicate.json()['job'] == {**job, 'operation': 'run'}
    assert jobs.get(job['jobId'], policy.root)['quotaPolicy'] == job['quotaPolicy']
    assert h.client.get('/api/jobs').json()['items'] == []
    assert h.service.creators.list() == []
    assert not policy.store.read()['commands']
    assert policy.adapter.__class__.__name__ == 'HostAdapter' and policy.adapter.ports == {}
    restored = Store(h.automation.ledger.path.parent).read()
    assert restored['disabledAccountIds'] == ['owned-disabled'] and restored['mode'] == 'automatic'
    assert not h.provider.calls


def test_quota_policy_owned_http_default_unavailable_is_unknown_real_http(tmp_path, monkeypatch):
    """Two actual owned server generations, original JSON result and no replay."""
    from tests import test_real_queue_http_e2e as h
    from tests.test_quota_native_admission import probe_owned_rebind
    import psutil
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0)); port = reservation.getsockname()[1]
    assert port not in (8767, 8768)
    monkeypatch.setattr(h, 'PORT', port)
    monkeypatch.setattr(h, 'SERVER_LAUNCHER', Path('evidence/quota-native/production_http_server.py').resolve())
    root = tmp_path / 'owned-source-quota'
    root.mkdir()
    (root / 'config.json').write_text(json.dumps({'qq': {'enabled': False}, 'wechat': {'enabled': False},
        'remote': {'enabled': False}, 'tailscale': {'startupEnabled': False}, 'lan': {'startupEnabled': False}}))
    runtime = h._PanRuntime(root, authenticated=True)
    url = '/api/automation/quota-policy'
    evidence = {'generations': [], 'realAccountOperations': 0, 'source': '0679b44652152a0be47b014250e2c423866e69ad'}
    def calls():
        path = root / 'quota-default-calls.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    def identity():
        assert runtime.process is not None and runtime.process.poll() is None
        pid = runtime.process.pid
        process = psutil.Process(pid)
        assert str(h.SERVER_LAUNCHER) in ' '.join(process.cmdline())
        return {'pid': pid, 'birth': process.create_time()}
    client = httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=15)
    try:
        runtime.start(); evidence['generations'].append(identity())
        headers = dict(runtime.auth_headers)
        invalid = {'Authorization': 'Bearer invalid'}
        state = client.get(url, headers=headers).json()
        assert state['mode'] == 'manual' and state['adapter'] == 'unavailable'
        assert client.put(url + '/disabled-accounts', json={}, headers=invalid).status_code == 401
        disabled = {'disabledAccountIds': ['owned-disabled-account'], 'expectedRevision': state['revision']}
        assert client.put(url + '/disabled-accounts', json={**disabled, 'expectedRevision': True}, headers=headers).status_code == 400
        assert client.put(url + '/disabled-accounts', json=disabled, headers=headers).status_code == 200
        assert client.put(url + '/disabled-accounts', json=disabled, headers=headers).status_code == 409
        state = client.get(url, headers=headers).json()
        config = {'mode': 'automatic', 'maSessionId': 'owned-ma', 'expectedRevision': state['revision']}
        assert client.put(url, json=config, headers=invalid).status_code == 401
        assert client.put(url, json=config, headers=headers).status_code == 200
        assert client.put(url, json=config, headers=headers).status_code == 409
        state = client.get(url, headers=headers).json()
        rejected = client.post(url + '/query-jobs', json={'kind': 'monitor95', 'expectedRevision': state['revision']}, headers=headers)
        assert rejected.status_code == 409 and 'account unknown' in rejected.text
        state = client.get(url, headers=headers).json()
        request = {'kind': 'once', 'expectedRevision': state['revision']}
        assert client.post(url + '/query-jobs', json=request, headers=invalid).status_code == 401
        admitted = client.post(url + '/query-jobs', json=request, headers=headers)
        assert admitted.status_code == 200, admitted.text
        jid = admitted.json()['job']['jobId']
        def query_finished():
            job = client.get('/api/background-jobs/' + jid, headers=headers).json()
            return job if job.get('status') == 'completed' else None
        original = h._wait_for(query_finished, timeout=15, label='original readonly once query')
        # _wait_for is a wait-only helper; read the actual durable result again.
        original = query_finished()
        assert original['quotaResult'] == {'status': 'unknown', 'thresholdReached': False}
        assert client.get('/api/jobs', headers=headers).json()['items'] == []
        assert not client.get(url, headers=headers).json()['commands']
        before_calls = calls()
        assert [call['method'] for call in before_calls] == ['query', 'query']
        for call in before_calls:assert psutil.Process(call['pid']).is_running()
        assert client.post(url + '/query-jobs', json=request, headers=headers).status_code == 409
        policy = Store(root / 'automation').read()
        runtime.stop(); assert h._port_is_free(port)
        probe_owned_rebind(port)
        runtime.start(); evidence['generations'].append(identity())
        assert evidence['generations'][0]['pid'] != evidence['generations'][1]['pid']
        # The original hashed login session remains valid across the real reopen.
        restored = client.get(url, headers=headers).json()
        assert restored['mode'] == 'automatic' and restored['adapter'] == 'unavailable'
        assert restored['disabledAccountIds'] == ['owned-disabled-account']
        assert restored['accountConfigRevision'] == 1 and not restored['commands']
        assert Store(root / 'automation').read() == policy
        assert client.get('/api/background-jobs/' + jid, headers=headers).json() == original
        fresh = client.post(url + '/query-jobs', json={'kind': 'once', 'expectedRevision': restored['revision']}, headers=headers)
        assert fresh.status_code == 200 and fresh.json()['job']['jobId'] == jid
        assert calls() == before_calls
        assert client.get('/api/jobs', headers=headers).json()['items'] == []
        for method, path, payload in [
            ('PATCH', '/api/legacy/jobs/' + jid, {'enabled': True}),
            ('POST', '/api/legacy/jobs/' + jid + '/run-now', {}),
            ('DELETE', '/api/legacy/jobs/' + jid, None),
        ]:
            assert client.request(method, path, json=payload, headers=invalid).status_code == 401
            refused = client.request(method, path, json=payload, headers=headers)
            assert refused.status_code == 410 and refused.json()['detail']['code'] == 'retired'
        for method, path, refusal in [('POST', '/api/session-message-jobs', 401), ('POST', '/api/background-jobs', 410)]:
            assert client.request(method, path, json={}, headers=invalid).status_code == 401
            # The message producer requires private MCP provenance even with
            # UserAuth. The known-watcher root authenticates UserAuth then410
            # refuses every non-target command. Neither restores generic writes.
            assert client.request(method, path, json={}, headers=headers).status_code == refusal
        state = client.get(url, headers=headers).json()
        manual = {'mode': 'manual', 'maSessionId': 'owned-ma', 'expectedRevision': state['revision']}
        assert client.put(url, json=manual, headers=invalid).status_code == 401
        assert client.put(url, json=manual, headers=headers).status_code == 200
        assert client.put(url, json=manual, headers=headers).status_code == 409
        state = client.get(url, headers=headers).json()
        blocked = client.post(url + '/query-jobs', json={'kind': 'once', 'expectedRevision': state['revision']}, headers=headers)
        assert blocked.status_code == 409 and 'Automatic policy required' in blocked.text
        assert client.get('/api/background-jobs/' + jid, headers=headers).json()['quotaResult'] == original['quotaResult']
        assert calls() == before_calls and not Store(root / 'automation').read()['commands']
        assert not runtime.fake_records()
        assert client.post('/api/automation/logout', headers=headers).json() == {'ok': True}
        assert client.put(url + '/disabled-accounts', json=disabled, headers=headers).status_code == 401
        evidence.update(originalUnknownResult=original['quotaResult'], calls=len(before_calls), noReplayAfterCold=True,
                        settingsPersisted=True, nonCcCanonicalJobs=[], authAndRetiredNegatives=True)
    finally:
        client.close(); runtime.stop()
    assert h._port_is_free(port)
    for owned in evidence['generations']:
        try:process = psutil.Process(owned['pid'])
        except psutil.NoSuchProcess:continue
        assert abs(process.create_time() - owned['birth']) > .01 or not process.is_running()
    target = Path(os.environ.get('SOURCE_QUOTA_HTTP_EVIDENCE', str(tmp_path / 'source-quota-http.json')))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(evidence, indent=2), encoding='utf8')
