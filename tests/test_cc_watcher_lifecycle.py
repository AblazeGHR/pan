"""Verified local watcher visibility/cancel; no general legacy writer revival."""
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import time

import httpx
import pytest

from packages.core import background_jobs as jobs
from packages.jobs import cc_legacy
from packages.jobs.runtime_owner import OwnerFence
from tests.test_cc_practical_watcher_binding import argv
from tests.support.historical_watcher_record import seed
from tests.test_automation_canonical import canonical

ROOT = Path(__file__).resolve().parents[1]


def record(root, identity='job_lifecycle_watcher'):
    return {'jobId': identity, 'kind': 'background-process', 'operation': 'run',
        'argv': argv(root.parent), 'cwd': str(ROOT), 'targetSessionId': 'allowed',
        'creatorSessionId': None, 'hideWindow': True, 'sourceStruct': {'type': 'agent'},
        'targetStruct': {'sessionId': 'allowed'}, 'logPath': str(root / 'logs' / (identity + '.log')),
        'name': 'Known watcher', 'description': '', 'status': 'running', 'createdAt': 1,
        'updatedAt': 1, 'notificationState': 'pending'}


def test_unified_read_uses_actual_watcher_root_and_keeps_other_history_retired(canonical, monkeypatch):
    h = canonical
    root = h.service.owner.root / 'background_jobs'
    monkeypatch.setenv('PAN_BACKGROUND_JOBS_DIR', str(root))
    from packages.jobs import api as legacy_api
    scheduler = root.parent / 'scheduler'
    monkeypatch.setattr(legacy_api, '_job_root', lambda: scheduler)
    history = scheduler / 'jobs' / 'job_unrelated.json'
    history.parent.mkdir(parents=True)
    history.write_text(json.dumps({**record(scheduler, 'job_unrelated'), 'argv': ['unrelated-command']}))
    untouched = history.read_bytes()
    job = record(root)
    seed(h.service.owner, root, job)
    response = h.client.get('/api/jobs/legacy-list')
    assert response.status_code == 200, response.text
    rows = {r['jobId']: r for r in response.json()['jobs']}
    assert rows[job['jobId']]['status'] == 'running'
    assert rows[job['jobId']]['ccSwitchWatcher'] == {'cancel': True}
    assert 'retirementStatus' not in rows[job['jobId']]
    assert rows[job['jobId']]['unified']['compatibility']
    assert rows['job_unrelated']['retirementStatus'] == 'Retired'
    assert 'ccSwitchWatcher' not in rows['job_unrelated']
    detail = h.client.get('/api/jobs/legacy/' + job['jobId'])
    assert detail.status_code == 200 and detail.json()['job']['ccSwitchWatcher']['cancel']
    runs = h.client.get('/api/jobs/' + job['jobId'] + '/runs')
    assert runs.status_code == 200 and runs.json()['items'] == []
    assert history.read_bytes() == untouched


@pytest.mark.parametrize('tamper', ['command', 'target', 'ungranted', 'closed-owner', 'other-root', 'remote-owner', 'retry'])
def test_cancel_refuses_unverifiable_record_before_process_effect(tmp_path, monkeypatch, tamper):
    root = tmp_path / 'background_jobs'
    owner = OwnerFence(tmp_path)
    owner.claim(0); owner.set_state('active')
    job = record(root)
    try:
        seed(owner, root, job)
        path = root / 'jobs' / (job['jobId'] + '.json')
        if tamper in {'command', 'target', 'remote-owner', 'retry'}:
            changed = json.loads(path.read_text())
            field, value = {'command': ('argv', ['other-command']), 'target': ('targetSessionId', 'other-target'),
                            'remote-owner': ('executionOwner', 'independent-job-service'), 'retry': ('maxRetries', 1)}[tamper]
            changed[field] = value
            path.write_text(json.dumps(changed))
        if tamper == 'ungranted':
            job['jobId'] = 'job_ungranted'
            path = root / 'jobs' / 'job_ungranted.json'
            path.write_text(json.dumps(job))
        if tamper == 'closed-owner':owner.release()
        if tamper == 'other-root':root = tmp_path / 'foreign' / 'background_jobs'
        before = path.read_bytes()
        monkeypatch.setattr(jobs, 'cancel', lambda *a, **kw: pytest.fail('Unverified record reached cancellation'))
        with pytest.raises(PermissionError):cc_legacy.cancel_watcher(owner, root, job['jobId'])
        assert path.read_bytes() == before
    finally:owner.release()


def test_original_cancel_identity_failure_and_terminal_repeat(tmp_path, monkeypatch):
    root = tmp_path / 'background_jobs'
    owner = OwnerFence(tmp_path)
    owner.claim(0); owner.set_state('active')
    job = {**record(root), 'pid': 99999999, 'processCreatedAt': 1}
    try:
        seed(owner, root, job)
        monkeypatch.setattr(jobs, '_owns_process', lambda value: None)
        monkeypatch.setattr(jobs, '_kill_tree', lambda proc: pytest.fail('Unverified PID was killed'))
        with pytest.raises(ValueError, match='safely cancel'):
            cc_legacy.cancel_watcher(owner, root, job['jobId'])
        with cc_legacy.watcher_pass(owner, root):
            jobs._update(job['jobId'], {'status': 'completed', 'exitCode': 0}, registry_root=root)
        path = root / 'jobs' / (job['jobId'] + '.json')
        before = path.read_bytes()
        assert cc_legacy.cancel_watcher(owner, root, job['jobId'])['status'] == 'completed'
        assert cc_legacy.cancel_watcher(owner, root, job['jobId'])['status'] == 'completed'
        assert path.read_bytes() == before
    finally:owner.release()
