"""Narrow legacy watcher admission; arbitrary old producers remain retired."""
import copy
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from packages.core import background_jobs as jobs
from packages.jobs import cc_legacy
from packages.jobs.final_contracts import ContractError
from packages.jobs.runtime_owner import OwnerFence, OwnershipConflict
from tests.test_automation_core import async_test

ROOT = Path(__file__).resolve().parents[1]


def argv(root):
    return [sys.executable, str(ROOT / 'scripts/codex_limit_rotate.py'),
        '--script-profile', 'watcher', '--script-data-dir', str(root),
        '--ledger', str(root / 'ledger.json'), '--bridge-data', str(root / 'bridge')]


@pytest.mark.parametrize('change', ['interpreter', 'script', 'python-code', 'other-root',
                                   'missing-target', 'fixed-target', 'codex-target', 'disabled'])
def test_watcher_target_and_script_scope_refuses_non_target_inputs(tmp_path, monkeypatch, change):
    from packages.web import script_auth
    command = argv(tmp_path)
    profile = {'enabled': True, 'sessions': ['allowed'], 'rules': []}
    target = 'allowed'
    get = lambda sid: SimpleNamespace(id=sid, adapter='codex') if sid != 'absent' else None
    if change == 'interpreter':command[0] = 'other-python'
    if change == 'script':command[1] = str(ROOT / 'main.py')
    if change == 'python-code':command[1] = '-c'
    if change == 'other-root':command[5] = str(tmp_path / 'another-instance')
    if change == 'missing-target':target = 'absent'
    if change == 'fixed-target':target = 'outside'
    if change == 'codex-target':
        profile.update(targetMode='codex', sessions=[])
        get = lambda sid: SimpleNamespace(id=sid, adapter='cbc')
    if change == 'disabled':profile['enabled'] = False
    # Only the private file/ACL access is injected; the real profile validator,
    # command interpreter, script and target checks execute unchanged.
    monkeypatch.setattr(script_auth, '_private', lambda path: None)
    monkeypatch.setattr(script_auth, '_read_json', lambda path: {'policy': profile})
    with pytest.raises(ValueError):
        cc_legacy.validate_watcher_request(tmp_path, command, str(ROOT), target, get, api_origin='http://127.0.0.1:12345')
    assert not (tmp_path / 'background_jobs').exists()


def test_generic_start_stays_retired_before_any_profile_io(tmp_path):
    from packages.jobs.retired import RetiredEntryPoint
    with pytest.raises(RetiredEntryPoint, match='retired'):
        jobs.start('absent', ['arbitrary-command'], str(tmp_path), name='must refuse', registry_root=tmp_path / 'jobs')
    assert list(tmp_path.iterdir()) == []


def test_grant_pins_definition_owner_and_original_runner_without_replay(tmp_path):
    root = tmp_path / 'background_jobs'
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    job = {'jobId': 'job_watcher_owned', 'kind': 'background-process', 'operation': 'run',
        'argv': argv(tmp_path), 'cwd': str(ROOT), 'targetSessionId': 'allowed',
        'creatorSessionId': None, 'hideWindow': True, 'sourceStruct': {'type': 'agent'},
        'targetStruct': {'sessionId': 'allowed'}, 'logPath': str(root / 'logs' / 'watcher.log'),
        'name': 'owned watcher', 'status': 'starting'}
    try:
        with cc_legacy.watcher_pass(owner, root):
            jobs._create(job, root)
            with pytest.raises(ContractError):
                jobs._update(job['jobId'], {'argv': ['arbitrary-command']}, registry_root=root)
            with pytest.raises(ContractError):
                jobs._create({**job, 'jobId': 'job_other', 'kind': 'session-message'}, root)
        before = jobs.get(job['jobId'], root)
        assert before['argv'] == argv(tmp_path)
        owner.release()


        replacement = OwnerFence(tmp_path)
        with pytest.raises(OwnershipConflict, match='Legacy pass'):
            replacement.claim(1)
        # A server closing does not invalidate the exact independent Runner's
        # final receipt. Its durable reservation prevents another owner epoch.
        with cc_legacy.watcher_runner(job['jobId'], root):
            jobs._update(job['jobId'], {'status': 'completed', 'exitCode': 0}, registry_root=root)
        replacement.claim(1)
        replacement.set_state('active')
        try:
            with pytest.raises(ContractError):
                with cc_legacy.watcher_runner(job['jobId'], root):
                    pytest.fail('Old Runner was replayed under a new owner')
            assert jobs.get(job['jobId'], root)['status'] == 'completed'
        finally:
            replacement.release()
    finally:
        owner.release()


@pytest.mark.parametrize('command', [['arbitrary-command'], [sys.executable, '-c', 'raise SystemExit(0)'],
    [sys.executable, str(ROOT / 'main.py')]])
def test_user_http_arbitrary_argv_is_still_retired_without_any_effect(tmp_path, monkeypatch, command):
    from packages.web import server
    from tests.support.owned_http_auth import owned_bearer
    from fastapi.testclient import TestClient
    headers = owned_bearer(server.app, tmp_path, monkeypatch)
    monkeypatch.setattr(server, 'DATA_DIR', tmp_path)
    monkeypatch.setattr(jobs, '_start_watcher', lambda *a, **kw: pytest.fail('Generic command reached the Runner'))
    before = jobs.list_jobs()
    client = TestClient(server.app, raise_server_exceptions=False)
    try:
        result = client.post('/api/background-jobs', headers=headers, json={
            'targetSessionId': 'absent', 'name': 'must refuse', 'argv': command, 'cwd': str(ROOT)})
        assert result.status_code == 410 and result.json()['detail']['code'] == 'retired'
        assert jobs.list_jobs() == before
    finally:
        client.close()


@async_test
async def test_original_terminal_notice_retries_once_and_never_touches_non_cc_history(tmp_path, monkeypatch):
    root = tmp_path / 'background_jobs'
    monkeypatch.setenv('PAN_BACKGROUND_JOBS_DIR', str(root))
    unrelated = {'jobId': 'job_unrelated', 'kind': 'background-process', 'status': 'completed',
        'argv': ['never-execute'], 'cwd': str(tmp_path), 'notificationState': 'pending',
        'targetSessionId': 'other'}
    jobs._create(unrelated, root)
    untouched = jobs._job_path(unrelated['jobId'], root).read_bytes()
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    job = {'jobId': 'job_notice_watcher', 'kind': 'background-process', 'operation': 'run',
        'argv': argv(tmp_path), 'cwd': str(ROOT), 'targetSessionId': 'allowed',
        'creatorSessionId': 'creator', 'hideWindow': True, 'sourceStruct': {'type': 'agent'},
        'targetStruct': {'sessionId': 'allowed'}, 'logPath': str(root / 'logs' / 'watcher.log'),
        'name': 'owned watcher', 'status': 'starting', 'notificationState': 'pending'}
    notices, broadcasts = [], []
    async def enqueue(target, text, **kwargs):
        notices.append((target, json.loads(text), kwargs))
        return {'ok': len(notices) > 1}
    async def emit(event):
        broadcasts.append(event)
        return len(broadcasts) > 1
    monkeypatch.setattr(jobs._worker, 'enqueue_notice', enqueue)
    monkeypatch.setattr(jobs, '_scheduled_task_emit_strict', emit)
    try:
        with cc_legacy.watcher_pass(owner, root):
            jobs._create(job, root)
        with cc_legacy.watcher_runner(job['jobId'], root):
            jobs._update(job['jobId'], {'status': 'completed', 'exitCode': 0}, registry_root=root)
        assert await jobs.recover_watcher_notifications(owner) == 0
        assert jobs.get(job['jobId'], root)['notificationState'] == 'pending'
        assert await jobs.recover_watcher_notifications(owner) == 1
        delivered = jobs.get(job['jobId'], root)
        assert delivered['notificationState'] == 'delivered'
        assert delivered['terminalEventEmittedFor'] == job['jobId'] + ':terminal'
        assert await jobs.recover_watcher_notifications(owner) == 0
        assert len(notices) == len(broadcasts) == 2
        assert all(n[0] == 'allowed' and n[2]['creator_session_id'] == 'creator'
                   and n[2]['event_id'] == job['jobId'] + ':terminal' for n in notices)
        assert jobs._job_path(unrelated['jobId'], root).read_bytes() == untouched
    finally:
        owner.release()


@async_test
async def test_original_ws_callbacks_are_bound_only_for_approved_registry_scope(tmp_path, monkeypatch):
    from packages.web import server
    seen = []
    def emit(event):
        seen.append(('normal', event['jobId']))
    async def strict(event):
        seen.append(('strict', event['jobId']))
        return True
    monkeypatch.setattr(server.scheduler_api, 'on_event', emit)
    monkeypatch.setattr(server.scheduler_api, 'emit_strict', strict)
    monkeypatch.setitem(jobs._scheduled_task_hooks, 'on_event', None)
    monkeypatch.setitem(jobs._scheduled_task_hooks, 'on_event_strict', None)
    restore = server._bind_cc_registry_notifications()
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    event = {'type': 'job.updated', 'jobId': 'job_watcher'}
    try:
        assert jobs._scheduled_task_hooks['on_event'](event) is False
        assert await jobs._scheduled_task_hooks['on_event_strict'](event) is False
        with cc_legacy.watcher_pass(owner, tmp_path / 'background_jobs'):
            jobs._scheduled_task_hooks['on_event'](event)
            assert await jobs._scheduled_task_hooks['on_event_strict'](event) is True
        assert seen == [('normal', 'job_watcher'), ('strict', 'job_watcher')]
    finally:
        restore()
        owner.release()
    assert jobs._scheduled_task_hooks['on_event'] is None
    assert jobs._scheduled_task_hooks['on_event_strict'] is None
