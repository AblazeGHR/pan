"""No new script launch; shared plugin recovery and old-owner recognition stay."""
from pathlib import Path
import sys

import pytest

from packages.jobs.retired_rotation import reject

ROOT = Path(__file__).resolve().parents[1]


def test_retired_repository_scripts_and_exclusive_launcher_are_absent():
    for path in ('scripts/codex_auto_rotate.py', 'scripts/codex_limit_rotate.py',
                 'tests/support/codex_limit_watch.ps1'):
        assert not (ROOT / path).exists()
    from packages.cc_switch_bridge import rotation
    assert callable(rotation.observe) and callable(rotation.reconcile)


@pytest.mark.parametrize('path', ['scripts/codex_auto_rotate.py', 'scripts/codex_limit_rotate.py',
    'D:\\external\\CODEX_AUTO_ROTATE.PY', '/owned/path/codex_limit_rotate.py'])
def test_new_background_admission_refuses_retired_script_entrypoints(tmp_path, path):
    from packages.core.background_jobs import _validate_command
    with pytest.raises(ValueError, match='retired'):
        reject([sys.executable, path])
    with pytest.raises(ValueError, match='retired'):
        _validate_command([sys.executable, path], str(tmp_path))
    assert list(tmp_path.iterdir()) == []


def test_plugin_keeps_external_owner_history_and_mutual_exclusion():
    from packages.cc_switch_bridge.runtime import external_owners
    jobs = [{'jobId': 'active', 'status': 'running', 'argv': ['python', 'scripts/codex_limit_rotate.py']},
            {'jobId': 'done', 'status': 'completed', 'argv': ['python', 'scripts/codex_auto_rotate.py']}]
    assert external_owners(jobs) == ['active']
    assert jobs[0]['status'] == 'running' and jobs[1]['status'] == 'completed'


@pytest.mark.parametrize('name', ['codex_auto_rotate.py', 'codex_limit_rotate.py'])
def test_independent_old_create_cannot_relaunch_retired_script(tmp_path, name):
    from packages.jobs.independent_service import JobStore, ServiceError
    store = JobStore(str(tmp_path / 'owned-service'))
    with pytest.raises(ServiceError) as failure:
        store.create({'argv': [sys.executable, str(ROOT / 'scripts' / name)],
            'cwd': str(tmp_path), 'targetSessionId': 'synthetic', 'name': 'must refuse'})
    assert failure.value.status == 410
    assert not (tmp_path / 'owned-service' / 'executions.sqlite3').exists()
