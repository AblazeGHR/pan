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
    with cc_legacy.watcher_pass(h.service.owner, root):
        jobs._create(job, root)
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
        with cc_legacy.watcher_pass(owner, root):
            jobs._create(job, root)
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
        with cc_legacy.watcher_pass(owner, root):jobs._create(job, root)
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


@pytest.mark.skipif(os.name != 'nt', reason='Original script profile uses Windows owner-only DPAPI/IPC')
def test_real_watcher_unified_chromium_cancel_and_original_notice(tmp_path, monkeypatch):
    from packages.automation.auth import UserAuth
    from packages.web import script_auth
    from tests import test_real_queue_http_e2e as h
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
    assert port not in (8767, 8768)
    monkeypatch.setattr(h, 'PORT', port)
    monkeypatch.setattr(h, 'SERVER_LAUNCHER', ROOT / 'tests/support/automation_http_server.py')
    monkeypatch.setenv('PAN_E2E_WATCHER_HOLD', '1')
    root = tmp_path / 'owned-pan'
    root.mkdir()
    (root / 'config.json').write_text(json.dumps({'qq': {'enabled': False}, 'wechat': {'enabled': False},
        'remote': {'enabled': False}, 'tailscale': {'startupEnabled': False}, 'lan': {'startupEnabled': False}}))
    password = 'Owned-Watcher-Cancel-1!'
    UserAuth(root / 'automation').initialize(password)
    history = {**record(root / 'background_jobs', 'job_unrelated_history'), 'status': 'completed', 'argv': ['unrelated-command']}
    jobs._create(history, root / 'background_jobs')
    history_path = root / 'background_jobs/jobs/job_unrelated_history.json'
    history_bytes = history_path.read_bytes()
    hold = root / 'hold-watcher'
    hold.write_text('hold', encoding='utf8')
    runtime = h._PanRuntime(root)
    client = httpx.Client(base_url=runtime.base_url, trust_env=False, timeout=15)
    evidence = Path(os.environ.get('CC_WATCHER_LIFECYCLE_EVIDENCE', str(tmp_path / 'evidence')))
    evidence.mkdir(parents=True, exist_ok=True)
    job = None
    try:
        runtime.start()
        login = client.post('/api/automation/login', headers={'Origin': runtime.base_url}, json={'key': password})
        assert login.status_code == 200
        client.headers['Authorization'] = 'Bearer ' + login.json()['token']
        created = client.post('/api/sessions', json={'name': 'Watcher-Notice-Target', 'adapter': 'codex', 'mcpServers': []})
        assert created.status_code == 200 and isinstance(created.json().get('id'), str), {
            'status': created.status_code, 'response': created.json()}
        sid = created.json()['id']
        assert client.patch('/api/sessions/' + sid + '/queue/paused', json={'paused': True}).status_code == 200
        script_auth.initialize(root, 'watcher', {'enabled': True, 'sessions': [sid],
            'rules': [{'method': method, 'path': path} for method, path in sorted(script_auth.RULES)]})
        command = argv(root) + ['--execute']
        job = client.post('/api/background-jobs', json={'targetSessionId': sid, 'name': 'Owned CC watcher cancellation',
            'argv': command, 'cwd': str(ROOT)}).json()
        assert job.get('jobId'), job
        h._wait_for(lambda: (root / 'watcher-entered').exists(), timeout=15, label='real watcher original IPC read')
        env = {**os.environ, 'PAN_TEST_BASE': runtime.base_url, 'PAN_TEST_PASSWORD': password,
            'PAN_TEST_JOB_ID': job['jobId'], 'PAN_TEST_EVIDENCE': str(evidence)}
        result = subprocess.run(['D:/software/nodeJs/node.exe', str(ROOT / 'packages/web/e2e/cc-watcher-cancel.e2e.mjs')],
            cwd=ROOT / 'packages/web', env=env, capture_output=True, text=True, encoding='utf8', timeout=60)
        (evidence / 'chromium.log').write_text(result.stdout + result.stderr, encoding='utf8')
        assert result.returncode == 0, result.stdout + result.stderr
        hold.unlink(missing_ok=True)
        def ended():
            nonlocal job
            job = client.get('/api/background-jobs/' + job['jobId']).json()
            return job.get('status') == 'cancelled' and job.get('notificationState') == 'delivered'
        h._wait_for(ended, timeout=15, label='original cancelled watcher notice')
        event = job['terminalEventId']
        for _ in range(2):
            repeat = client.post('/api/background-jobs/' + job['jobId'] + '/cancel')
            assert repeat.status_code == 200 and repeat.json()['status'] == 'cancelled'
            assert repeat.json()['terminalEventId'] == event
        queue = client.get('/api/sessions/' + sid + '/queue').json()
        notices = [item for item in queue['items'] if item.get('meta', {}).get('jobId') == job['jobId']]
        assert len(notices) == 1 and notices[0]['meta']['noticeKind'] == 'background_job_terminal'
        assert notices[0]['meta']['eventId'] == event
        assert notices[0]['meta']['targetSessionId'] == sid
        assert queue['queuePaused'] is True
        assert client.post('/api/background-jobs/job_unrelated_history/cancel').status_code == 410
        assert client.patch('/api/background-jobs/' + job['jobId'], json={'argv': ['other-command']}).status_code in (401, 410)
        assert client.post('/api/background-jobs/' + job['jobId'] + '/retry', json={}).status_code in (401, 410)
        assert history_path.read_bytes() == history_bytes
        for key, birth in (('pid', 'processCreatedAt'), ('runnerPid', 'runnerProcessCreatedAt')):
            assert jobs._owns_process({'pid': job.get(key), 'processCreatedAt': job.get(birth)}) is None
        assert client.get('/api/jobs').status_code == 200
        with sqlite3.connect(root / 'job-runtime-owner.sqlite3') as db:
            assert not db.execute('SELECT 1 FROM legacy_leases WHERE id=?', ('cc-watcher:' + job['jobId'],)).fetchone()
        (evidence / 'lifecycle.json').write_text(json.dumps({'actualPost': True, 'actualIndependentRunner': True,
            'actualChromiumCancel': True, 'status': job['status'], 'notificationState': job['notificationState'],
            'noticeCount': len(notices), 'duplicateCancelSameEvent': True, 'unrelatedHistoryUnchanged': True,
            'ownedPidsEnded': True, 'realAccountOperations': 0}, indent=2), encoding='utf8')
    finally:
        hold.unlink(missing_ok=True)
        if job is not None and job.get('jobId'):
            client.post('/api/background-jobs/' + job['jobId'] + '/cancel')
        client.close()
        runtime.stop()
    assert h._port_is_free(port)
