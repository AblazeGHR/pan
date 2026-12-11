"""Revision6: configured independent mode cannot revive old command ingress."""
from pathlib import Path
import sys

import pytest
from fastapi.testclient import TestClient


@pytest.mark.parametrize('independent', [False, True])
def test_old_create_remains_authenticated410_for_all_commands_and_modes(tmp_path, monkeypatch, independent):
    from packages.web import server
    from packages.core import background_jobs, config
    from packages.jobs.independent_service import JobStore
    from tests.support.owned_http_auth import owned_bearer
    headers = owned_bearer(server.app, tmp_path, monkeypatch)
    monkeypatch.setattr(config, 'load_config', lambda: {
        'independent_jobs': {'enabled': independent, 'endpoint': 'http://127.0.0.1:1'}})
    def forbidden(*args, **kwargs):
        pytest.fail('Retired write entered a process or independent legacy store')
    monkeypatch.setattr(background_jobs, '_spawn_background_runner', forbidden)
    monkeypatch.setattr(JobStore, 'create', forbidden)
    root = Path(__file__).resolve().parents[1]
    client = TestClient(server.app, raise_server_exceptions=False)
    try:
        for argv in ([sys.executable, '-c', 'pass'],
                     [sys.executable, str(root/'scripts/codex_auto_rotate.py')],
                     [sys.executable, str(root/'scripts/codex_limit_rotate.py')]):
            payload = {'argv': argv, 'cwd': str(tmp_path), 'name': 'must refuse',
                       'targetSessionId': 'synthetic'}
            denied = client.post('/api/background-jobs', json=payload,
                                 headers={'Authorization': 'Bearer invalid'})
            assert denied.status_code == 401
            rejected = client.post('/api/background-jobs', json=payload, headers=headers)
            assert rejected.status_code == 410 and rejected.json()['detail']['code'] == 'retired'
    finally:
        client.close()
