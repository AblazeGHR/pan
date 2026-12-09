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


def test_user_can_toggle_unmanaged_root_and_preserves_compare_and_set():
    root = sess.create('unmanaged-root')
    assert root.readonly_session is False and root.managed_by is None
    with actor('user'):
        for enabled in (True, False):
            result = asyncio.run(server.api_readonly({'sessionId': root.id,
                'readonlySession': enabled, 'expectedReadonlySession': not enabled}))
            assert result['ok'] and root.readonly_session is enabled
        stale = asyncio.run(server.api_readonly({'sessionId': root.id,
            'readonlySession': True, 'expectedReadonlySession': True}))
        assert stale['error']['code'] == 'state_changed'
        assert root.readonly_session is False and root.managed_by is None


@pytest.mark.parametrize('existing,protected_slot', [(existing, slot) for existing in (False, True)
    for slot in ('child', 'grandchild', 'parent', 'subscriber', 'unrelated-root', 'unrelated-child')] + [(True, 'B-child')])
def test_handoff_relation_migration_preserves_protection(existing, protected_slot):
    a = sess.create('source')
    b = sess.create('destination') if existing else None
    child = sess.create('child')
    assert sess.claim(a.id, child.id) is None
    grandchild = sess.create('grandchild')
    assert sess.claim(child.id, grandchild.id) is None
    unrelated = sess.create('unrelated')
    unrelated_child = sess.create('unrelated-child')
    assert sess.claim(unrelated.id, unrelated_child.id) is None
    parent = sess.create('parent')
    if protected_slot == 'parent':
        assert sess.claim(parent.id, a.id) is None
        if b:
            assert sess.claim(parent.id, b.id) is None
    subscriber = sess.create('subscriber')
    subscriber.report_subscriptions.add(a.id)
    b_child = sess.create('B-child')
    if b:
        assert sess.claim(b.id, b_child.id) is None
    protected = {'B-child': b_child, 'child': child, 'grandchild': grandchild, 'parent': parent,
        'subscriber': subscriber, 'unrelated-root': unrelated,
        'unrelated-child': unrelated_child}[protected_slot]
    protected.readonly_session = True
    for item in (subscriber, protected):
        sess.save(item)
    unrelated_before = {item.id: item.to_dict() for item in (unrelated, unrelated_child)}
    body = {'handoffPrompt': 'brief', **({'targetSessionId': b.id} if b else {})}
    with actor('agent'):
        result = asyncio.run(server.api_session_handoff(a.id, body))
    assert not result.get('error'), result
    assert a.name.startswith('(archive) ') and a.managed_by
    assert child.managed_by == a.managed_by and grandchild.managed_by == child.id
    assert protected.readonly_session is True
    if protected_slot == 'B-child':
        assert b_child.managed_by == b.id and b_child.id in b.managed
    assert sess.get(protected.id).to_dict()['readonly_session'] is True
    assert {item.id: item.to_dict() for item in (unrelated, unrelated_child)} == unrelated_before
    with actor('agent'):
        denied = asyncio.run(server.api_readonly({'managerId': protected.managed_by,
            'sessionId': protected.id, 'readonlySession': False}))
        assert not denied.get('ok') and protected.readonly_session is True
        direct = server._source_access_error(protected, None)
        assert direct['error']['code'] == 'readonly_session'
        assert direct['error']['sessionId'] == protected.id


@pytest.mark.parametrize('existing,protected_slot', [(False, 'A'), (True, 'A'), (True, 'B')])
@pytest.mark.parametrize('entry', ['http-handler', 'core'])
def test_handoff_direct_protection_rejects_without_effects(existing, protected_slot, entry):
    a = sess.create('source')
    b = sess.create('destination') if existing else None
    protected = a if protected_slot == 'A' else b
    protected.readonly_session = True
    sess.save(protected)
    before = {item.id: item.to_dict() for item in sess.list_all()}
    with actor('agent'):
        if entry == 'core':
            result = sess.handoff_session(a.id, 'brief', target_session_id=b.id if b else None)
            assert isinstance(result, str) and 'Block agent control' in result
        else:
            result = asyncio.run(server.api_session_handoff(a.id, {'handoffPrompt': 'brief',
                **({'targetSessionId': b.id} if b else {})}))
            assert result['error']['code'] == 'readonly_session'
            assert result['error']['sessionId'] == protected.id
    assert {item.id: item.to_dict() for item in sess.list_all()} == before


def test_agent_readonly_api_requires_existing_managed_relationship():
    with actor("agent"):
        _assert_agent_readonly_relationship()


def _assert_agent_readonly_relationship():
    manager, child = _pair()
    result = asyncio.run(server.api_readonly({
        "managerId": manager.id, "sessionId": child.id, "readonlySession": True,
    }))
    assert result["ok"] is True and child.readonly_session is True
    assert sess.get(child.id).readonly_session is True
    result = asyncio.run(server.api_readonly({
        "managerId": manager.id, "sessionId": child.id, "readonlySession": False,
    }))
    assert result["error"]["code"] == "readonly_session"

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
