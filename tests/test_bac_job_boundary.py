"""Practical BAC direct control, adapted to canonical main's retirement contract.

Source: 00b8a5b92c4e310c8859691701479d98a2892c7a / 18aed45f.
Generic command acceptance remains covered by canonical executor/Job suites.
"""
import asyncio

import pytest

from packages.core import session
from packages.core.agent_control import actor
from packages.web.machine_ipc import control_blocked


def test_transport_does_not_treat_generic_routing_as_direct_session_control():
    target = session.Session(id='target', name='target', readonly_session=True)
    session._cache[target.id] = target
    for route, body in [('/api/background-jobs', {'targetSessionId': target.id, 'argv': ['owned']}),
                        ('/api/background-jobs/job_owned/cancel', {}),
                        ('/api/scheduler/tasks', {'sessionId': target.id, 'action': {'api': 'run_command'}}),
                        ('/api/scheduler/tasks/owned/run-now', {})]:
        assert not control_blocked('POST', route, body, session.get), route
    for source in ('user', 'automation', 'agent'):
        assert control_blocked('POST', '/api/send',
                               {'sessionId': target.id, 'source': source}, session.get)


def test_actor_does_not_readmit_retired_system_jobs_or_legacy_actions(tmp_path):
    from packages.jobs.system_actions import recovery_ready
    from packages.actions.provider import execute
    marker = tmp_path / 'must-not-exist'
    for kind in ('agent', 'user', None):
        with actor(kind):
            assert not recovery_ready({'execution': {'kind': 'system_job', 'operation': 'background-process'}},
                                      {'sessionId': 'target'})
            with pytest.raises(PermissionError, match='Legacy Action execution retired'):
                asyncio.run(execute({'execution': {'kind': 'command', 'args': [str(marker)]}}, {}))
    assert not marker.exists()
