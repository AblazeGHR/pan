"""Practical monitor semantics under the retained canonical profile owner."""
import asyncio
import copy

import pytest

from packages.core import background_jobs as jobs
from packages.jobs.cc_legacy import bind_quota, _quota_pass
from packages.jobs.final_contracts import ContractError
from packages.jobs.runtime_owner import OwnerFence
from tests.test_quota_policy import setup
from tests.test_automation_core import async_test


@async_test
async def test_monitor_original_record_tick_cancel_and_unknown_no_replay(tmp_path):
    policy, adapter = await setup(tmp_path)
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    bind_quota(policy, owner)
    try:
        monitor = await policy.create_monitor('monitor95')
        record = jobs.get(monitor['jobId'], policy.root)
        assert record['kind'] == 'scheduled-task'
        assert record['action'] == {'api': 'quota_query'}
        assert set(record['quotaPolicy']) == {'contractVersion', 'epoch', 'purpose',
            'maSessionId', 'expectedAccountId', 'wakeTarget'}
        assert record['schedule'][0]['intervalSec'] == 60
        with _quota_pass(policy, owner):
            with pytest.raises(ContractError):
                jobs._update(record['jobId'], {'targetSessionId': 'forged'}, registry_root=policy.root)
        # The original JSON reservation has an ambiguous result after restart;
        # practical marks it uncertain and never replays a possible wake.
        with _quota_pass(policy, owner):
            jobs._update(record['jobId'], {'status': 'running'}, registry_root=policy.root)
        await policy.tick_jobs()
        assert jobs.get(record['jobId'], policy.root)['status'] == 'uncertain'
        assert adapter.effects == []
        before = copy.deepcopy(policy.store.read()['commands'])
        await policy.tick_jobs()
        assert policy.store.read()['commands'] == before
        state = policy.store.read()
        policy.store.configure('manual', 'ma', state['revision'])
        await policy.cancel_obsolete_jobs()
        assert jobs.get(record['jobId'], policy.root)['status'] == 'cancelled'
        assert owner.status()['state'] == 'active'
        assert jobs.list_run_records(registry_root=policy.root) == []
    finally:
        await policy.close()
        owner.release()


@async_test
async def test_quota_scope_never_admits_process_or_cross_profile_or_closed_owner(tmp_path):
    policy, _ = await setup(tmp_path)
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    bind_quota(policy, owner)
    try:
        process = {'jobId': 'job_forbidden', 'kind': 'background-process',
                   'argv': ['arbitrary-command'], 'cwd': str(tmp_path)}
        with pytest.raises(ContractError):
            jobs._create(process, policy.root)
        with _quota_pass(policy, owner):
            with pytest.raises(ContractError):
                jobs._create(process, policy.root)
            with pytest.raises(ContractError):
                jobs.append_run_record({'status': 'completed'}, registry_root=policy.root)
            with pytest.raises(ContractError):
                jobs._create(process, tmp_path / 'other-profile' / 'background_jobs')
        assert not jobs.list_jobs(policy.root)
        owner.release()
        with pytest.raises(ContractError):
            await policy.create_monitor('once')
        assert not jobs.list_jobs(policy.root)
    finally:
        await policy.close()
        owner.release()


def test_real_http_monitor_keeps_original_json_and_canonical_owner(tmp_path):
    from tests.test_quota_native_admission import owned_tcp
    from tests.test_quota_policy import Fake
    import time
    adapter = Fake(time.time())
    with owned_tcp(tmp_path, adapter=adapter, dispatch=False) as h:
        configured = h.client.put('/api/automation/quota-policy', json={
            'mode': 'automatic', 'maSessionId': 'ma', 'expectedRevision': 0})
        assert configured.status_code == 200
        state = h.client.get('/api/automation/quota-policy').json()
        created = h.client.post('/api/automation/quota-policy/query-jobs', json={
            'kind': 'monitor95', 'expectedRevision': state['revision']})
        assert created.status_code == 200, created.text
        job = jobs.get(created.json()['job']['jobId'], h.policy.root)
        assert job['kind'] == 'scheduled-task' and job['action'] == {'api': 'quota_query'}
        assert not hasattr(h.service, 'quota_native')
        # Original canonical object entrypoints remain present and authorized.
        assert h.client.get('/api/jobs').status_code == 200
        assert h.client.get('/api/jobs/actions').status_code == 200
        assert h.service.owner.status()['state'] == 'active'
        state = h.policy.store.read()
        changed = h.client.put('/api/automation/quota-policy', json={
            'mode': 'manual', 'maSessionId': 'ma', 'expectedRevision': state['revision']})
        assert changed.status_code == 200
        assert jobs.get(job['jobId'], h.policy.root)['status'] == 'cancelled'
