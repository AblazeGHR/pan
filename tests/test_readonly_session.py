"""Managed-session readonly invariants."""

import asyncio
import pytest

from packages.core import session as sess
from packages.core import worker
from packages.web import server
from packages.core.agent_control import actor, blocked, worker_task


def _pair():
    manager = sess.Session(id="manager", name="manager", managed=["child"])
    child = sess.Session(id="child", name="child", managed_by="manager")
    sess._cache.update({manager.id: manager, child.id: child})
    return manager, child


def test_readonly_defaults_and_legacy_data(monkeypatch, tmp_path):
    monkeypatch.setattr(sess, "SESSION_DIR", tmp_path / "sessions")
    sess._cache.clear()
    path = tmp_path / "sessions" / "legacy.json"
    path.parent.mkdir()
    path.write_text('{"id":"legacy","name":"legacy"}', encoding="utf-8")
    loaded = sess.get("legacy")
    assert loaded.readonly_session is False
    assert loaded.to_dict()["readonly_session"] is False


def test_readonly_api_requires_existing_managed_relationship():
    manager, child = _pair()
    result = asyncio.run(server.api_readonly({
        "managerId": manager.id, "sessionId": child.id, "readonlySession": True,
    }))
    assert result["ok"] is True and child.readonly_session is True
    assert sess.get(child.id).readonly_session is True
    result = asyncio.run(server.api_readonly({
        "managerId": manager.id, "sessionId": child.id, "readonlySession": False,
    }))
    assert result["readonlySession"] is False

    other = sess.Session(id="other", name="other")
    sess._cache[other.id] = other
    denied = asyncio.run(server.api_readonly({
        "managerId": manager.id, "sessionId": other.id, "readonlySession": True,
    }))
    assert denied["error"]["code"] == "permission_denied"
    assert other.readonly_session is False


def test_all_durable_delivery_paths_are_blocked_before_enqueue():
    manager, child = _pair()
    child.readonly_session = True
    before = list(child.queue_pending)
    message = worker.READONLY_SESSION_ERROR

    assert asyncio.run(worker.assign(
        child.id, "task", source="agent", source_session_id=manager.id))["result"] == message
    assert asyncio.run(worker.send_session(
        child.id, "message", source="agent", source_session_id=manager.id))["result"] == message
    notify = asyncio.run(worker.enqueue_notice(
        child.id, "notice", source="agent", source_session_id=manager.id))
    assert notify["error"]["message"] == message
    assert child.queue_pending == before


@pytest.mark.parametrize('source', ['user', 'agent', 'automation', 'meta-agent', 'report'])
@pytest.mark.parametrize('caller', ['manager', 'other', 'child', None])
def test_trusted_agent_cannot_spoof_message_source(source, caller):
    _, child = _pair()
    sess._cache['other'] = sess.Session(id='other', name='other')
    child.readonly_session = True
    with actor('agent'):
        assert worker._validate_source_metadata(child, source, caller)[2] == worker.READONLY_SESSION_ERROR
    with actor('user'):
        # A user may annotate a source without making it their authority.
        assert worker._validate_source_metadata(child, source, None)[2] is None


def test_storage_projection_is_actor_independent_and_toggle_is_user_operation():
    manager, child = _pair()
    child.readonly_session = True
    for who in ['user', 'agent', None]:
        with actor(who):
            assert child.to_dict()['readonly_session'] is True
            assert server._session_summary(child)['readonlySession'] is True
    with actor('agent'):
        result = asyncio.run(server.api_readonly({'managerId': manager.id, 'sessionId': child.id, 'readonlySession': False}))
        assert result['error']['code'] == 'readonly_session'
    assert child.readonly_session is True
    with actor('user'):
        result = asyncio.run(server.api_readonly({'managerId': manager.id, 'sessionId': child.id,
                            'readonlySession': False, 'expectedReadonlySession': True}))
        assert result['ok'] and not result['readonlySession']


def test_worker_activity_does_not_inherit_tool_identity():
    _, child = _pair()
    child.readonly_session = True
    async def run():
        async def probe():
            return blocked(child)
        with actor('agent'):
            assert blocked(child)
            task = worker_task(probe())
        assert await task is False
    asyncio.run(run())


@pytest.mark.parametrize('method,path,body', [
    ('POST', '/api/spawn', {'sessionId': 'child'}),
    ('PATCH', '/api/sessions/child', {'name': 'changed'}),
    ('DELETE', '/api/sessions/child', {}),
    ('POST', '/api/sessions/child/handoff', {}),
    ('POST', '/api/send', {'sessionId': 'child', 'source': 'user'}),
    ('POST', '/api/terminal-tools/create', {'session_id': 'child'}),
    ('POST', '/api/sessions/batch-delete', {'sessionIds': ['child']}),
    ('POST', '/api/adapters/codex/sessions/import', {'session_id': 'owned-thread'}),
])
def test_existing_transport_mutations_resolve_readonly_targets(method, path, body):
    from packages.web.machine_ipc import control_blocked
    child = _pair()[1]
    child.readonly_session = True
    child.adapter = 'codex'
    child.cli_session_id = 'owned-thread'
    assert control_blocked(method, path, body, sess.get)
    assert not control_blocked('GET', '/api/sessions/child', {}, sess.get)
