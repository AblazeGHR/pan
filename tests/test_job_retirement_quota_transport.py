"""Real TCP source quota host; generic legacy writers stay fenced."""
from contextlib import contextmanager
import copy
import socket
import threading
import time
from types import SimpleNamespace

import httpx
import uvicorn
import pytest

from packages.actions.typed_executor import TypedExecutor
from packages.automation.api import install
from packages.automation.quota_policy import Store
from tests.job_retirement_native_fixture import h  # noqa: F401


@contextmanager
def owned_tcp(app):
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    port = listener.getsockname()[1]
    assert port not in (8767, 8768)
    listener.listen(64)
    server = uvicorn.Server(uvicorn.Config(app, log_level='error', lifespan='off'))
    thread = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 10
        while not server.started and thread.is_alive() and time.monotonic() < deadline:
            time.sleep(.01)
        assert server.started and thread.is_alive()
        yield f'http://127.0.0.1:{port}'
    finally:
        server.should_exit = True
        thread.join(10)
        listener.close()
        assert not thread.is_alive()
        with socket.socket() as probe:
            assert probe.connect_ex(('127.0.0.1', port)) != 0


def test_quota_real_tcp_cas_reopen_and_legacy_writer_fence(h):
    from tests.support.quota_unavailable_source import source
    h.automation.quota_policy.adapter.source = source(h.root / "empty-quota")
    h.service.executor = TypedExecutor()
    install(SimpleNamespace(app=h.app))
    h.service.owner.claim(0)
    h.service.owner.set_state('active')
    headers = {'Authorization': 'Bearer ' + h.token}
    path = '/api/automation/quota-policy'
    with owned_tcp(h.app) as url, httpx.Client(base_url=url, timeout=5, trust_env=False) as client:
        state = client.get(path).json()
        assert state['mode'] == 'manual' and state['adapter'] == 'unavailable'
        disabled = {'disabledAccountIds': ['owned-disabled'], 'expectedRevision': state['revision']}
        assert client.put(path + '/disabled-accounts', json=disabled).status_code == 401
        assert client.put(path + '/disabled-accounts', json=disabled, headers=headers).status_code == 200
        assert client.put(path + '/disabled-accounts', json=disabled, headers=headers).status_code == 409
        state = client.get(path).json()
        update = {'mode': 'automatic', 'maSessionId': 'owned-ma', 'expectedRevision': state['revision']}
        assert client.put(path, json={**update, 'script': 'unsafe'}, headers=headers).status_code == 400
        assert client.put(path, json=update, headers=headers).status_code == 200
        state = client.get(path).json()
        before = copy.deepcopy(h.automation.quota_policy.store.read())
        result = client.post(path + '/query-jobs', json={
            'kind': 'monitor95', 'expectedRevision': state['revision']}, headers=headers)
        assert result.status_code == 409 and 'quota/current account unknown' in result.text
        after_monitor = h.automation.quota_policy.store.read()
        assert after_monitor['commands'] == {} and after_monitor['jobs'] == before['jobs']
        state = client.get(path).json()
        accepted = client.post(path + '/query-jobs', json={
            'kind': 'once', 'expectedRevision': state['revision']}, headers=headers)
        assert accepted.status_code == 200, accepted.text
        original = accepted.json()['job']
        jid = original['jobId']
        # The user-approved Practical monitor is a protected source registry
        # record. It must not silently create a second canonical execution.
        from packages.core import background_jobs
        from packages.jobs.final_contracts import ContractError
        registry_root = h.automation.quota_policy.root
        retained = background_jobs.get(jid, registry_root)
        assert retained['action'] == {'api': 'quota_query'}
        assert retained['quotaPolicy']['purpose'] == 'once'
        assert retained['status'] == 'scheduled' and retained['enabled'] is True
        with pytest.raises(KeyError):
            h.service.final.get(jid)
        assert client.get('/api/jobs', headers=headers).json()['items'] == []
        with pytest.raises(ContractError, match='fence'):
            background_jobs._update(jid, {'enabled': False}, registry_root=registry_root)
        assert background_jobs.get(jid, registry_root) == retained
        before = h.automation.quota_policy.store.read()
        assert before['commands'] == {}
        assert Store(h.automation.ledger.path.parent).read() == before
    # A second actual listener uses the same durable state/auth; this is only
    # listener reopening, never described as a full process/lifespan restart.
    with owned_tcp(h.app) as url, httpx.Client(base_url=url, timeout=5, trust_env=False) as client:
        reopened = client.get(path).json()
        assert reopened['mode'] == 'automatic'
        assert reopened['disabledAccountIds'] == ['owned-disabled']
        duplicate = client.post(path + '/query-jobs', headers=headers, json={
            'kind': 'once', 'expectedRevision': reopened['revision']})
        assert duplicate.status_code == 200
        # Frozen source loads add the standard operation field to the retained
        # view; every other field and the original identity must be identical.
        expected_view = background_jobs.job_public_view(retained)
        assert expected_view == {**original, 'operation': 'run'}
        assert duplicate.json()['job'] == expected_view
        with pytest.raises(KeyError):
            h.service.final.get(jid)
        assert client.get('/api/jobs', headers=headers).json()['items'] == []
        assert background_jobs.get(jid, registry_root) == retained
        assert h.automation.quota_policy.store.read() == before
