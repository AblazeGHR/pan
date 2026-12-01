"""BAC v1 blocks direct Session control, not user-granted generic commands."""
import asyncio
import sys

from packages.core import session
from packages.core.agent_control import actor
from packages.jobs.api import _source_target_access_error
from packages.web.machine_ipc import control_blocked


def pair():
    manager = session.Session(id='owner', name='owner')
    target = session.Session(id='target', name='target', readonly_session=True)
    session._cache.update({s.id: s for s in [manager, target]})
    return manager, target


def test_transport_boundary_preserves_generic_job_and_scheduler_contract():
    _, target = pair()
    for path, body in [('/api/background-jobs', {'targetSessionId': target.id, 'argv': ['owned']}),
                       ('/api/background-jobs/job_owned/cancel', {}),
                       ('/api/scheduler/tasks', {'sessionId': target.id, 'action': {'api': 'run_command'}}),
                       ('/api/scheduler/tasks/owned/run-now', {})]:
        assert not control_blocked('POST', path, body, session.get), path
    for source in ['user', 'automation', 'agent']:
        assert control_blocked('POST', '/api/send', {'sessionId': target.id, 'source': source}, session.get)
    with actor('user'):
        assert _source_target_access_error(None, target.id, session_message=True) is None
    with actor('agent'):
        assert _source_target_access_error(None, target.id, session_message=True)
        # Generic scheduled commands keep the original source/owner contract;
        # BAC actor provenance is deliberately not added to it.
        assert _source_target_access_error(None, target.id) is None


def test_user_authorized_generic_action_command_executes_with_protected_session(tmp_path):
    from packages.actions.provider import execute
    _, target = pair()
    marker = tmp_path / 'owned-generic-command.txt'
    action = {'id': 'owned_command', 'name': 'Owned command', 'description': 'Owned isolated command',
        'enabled': True, 'effect': 'write_local', 'idempotent': False, 'monitoring': False,
        'input_schema': {'type': 'object', 'properties': {}, 'additionalProperties': False},
        'output_format': 'text', 'execution': {'kind': 'command', 'executable': sys.executable,
            'args': ['-c', "from pathlib import Path; Path(" + repr(str(marker)) + ").write_text('owned'); print('owned')"],
            'cwd': str(tmp_path), 'timeout_sec': 10}}
    with actor('agent'):
        result = asyncio.run(execute(action, {}))
    assert marker.read_text() == 'owned'
    assert target.readonly_session is True
