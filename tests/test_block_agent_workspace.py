"""Indirect workspace writes must admit the whole affected set before effects."""
import asyncio
import copy

import pytest

from packages.core import session, workspace
from packages.core.agent_control import actor
from packages.web import server


@pytest.fixture(autouse=True)
def owned_workspaces(tmp_path, monkeypatch):
    monkeypatch.setattr(workspace, 'WORKSPACE_DIR', tmp_path / 'workspaces')
    workspace.clear_cache()


def setup_tree():
    workspace.clear_cache()
    w = workspace.create('owned-workspace')
    other = workspace.create('owned-other')
    a = session.Session(id='ses_a', name='first', workspace_ids=[w.id])
    root = session.Session(id='ses_root', name='root', workspace_ids=[w.id], managed=['ses_child'])
    child = session.Session(id='ses_child', name='protected', managed_by=root.id, readonly_session=True)
    session._cache.update({s.id: s for s in [a, root, child]})
    for s in [a, root, child]:
        session.save(s)
    return w, other, a, root, child


def snapshot(w):
    return (workspace._path(w.id).read_bytes(),
            {s.id: (copy.deepcopy(s.workspace_ids), session._path(s.id).read_bytes(),
                    session.effective_workspace_ids(s)) for s in session.list_all(load_history=False)})


@pytest.mark.parametrize('operation', ['delete', 'replace-members', 'move-root'])
def test_agent_indirect_workspace_write_is_all_or_nothing(operation):
    w, other, a, root, child = setup_tree()
    before = snapshot(w)
    async def run():
        with actor('agent'):
            if operation == 'delete':
                return await server.api_delete_workspace(w.id)
            if operation == 'replace-members':
                return await server.api_set_workspace_sessions(w.id, {'sessionIds': []})
            return await server.api_set_session_workspaces(root.id, {'workspaceIds': [other.id]})
    result = asyncio.run(run())
    assert result.get('error', {}).get('code') == 'readonly_session', result
    assert snapshot(w) == before


@pytest.mark.parametrize('who,protected', [('user', True), ('agent', False)])
@pytest.mark.parametrize('operation', ['delete', 'replace-members', 'move-root'])
def test_workspace_user_and_unprotected_agent_controls(who, protected, operation):
    w, other, a, root, child = setup_tree()
    child.readonly_session = protected
    async def run():
        with actor(who):
            if operation == 'delete':
                return await server.api_delete_workspace(w.id)
            if operation == 'replace-members':
                return await server.api_set_workspace_sessions(w.id, {'sessionIds': []})
            return await server.api_set_session_workspaces(root.id, {'workspaceIds': [other.id]})
    assert asyncio.run(run())['ok']
    if operation == 'move-root':
        assert session.effective_workspace_ids(child) == [other.id]
        assert a.workspace_ids == [w.id]
    else:
        assert all(not session.effective_workspace_ids(s) for s in session.list_all(load_history=False))
        assert (workspace.get(w.id) is None) == (operation == 'delete')


def test_protection_switch_commits_before_waiting_batch_preflight(monkeypatch):
    w, _, _, root, child = setup_tree()
    child.readonly_session = False
    entered, release = None, None
    real_save = session.save_async
    async def run():
        nonlocal entered, release
        entered, release = asyncio.Event(), asyncio.Event()
        async def held_save(s):
            if s is child:
                entered.set()
                await release.wait()
            await real_save(s)
        monkeypatch.setattr(session, 'save_async', held_save)
        with actor('user'):
            switch = asyncio.create_task(server.api_readonly({'managerId': root.id,
                'sessionId': child.id, 'readonlySession': True}))
        await entered.wait()
        with actor('agent'):
            deletion = asyncio.create_task(server.api_delete_workspace(w.id))
        await asyncio.sleep(0)
        assert not deletion.done()
        before = snapshot(w)
        release.set()
        assert (await switch)['ok']
        assert (await deletion)['error']['code'] == 'readonly_session'
        # The user flag save is expected; all membership values remain intact.
        assert workspace.get(w.id) is not None
        assert all(before[1][sid][0] == s.workspace_ids for sid, s in session._cache.items())
    asyncio.run(run())


def test_user_switch_waits_for_admitted_unprotected_batch(monkeypatch):
    w, _, a, root, child = setup_tree()
    child.readonly_session = False
    real_save = session.save_async
    async def run():
        entered, release = asyncio.Event(), asyncio.Event()
        async def held_save(s):
            if s is a:
                entered.set()
                await release.wait()
            await real_save(s)
        monkeypatch.setattr(session, 'save_async', held_save)
        with actor('agent'):
            deletion = asyncio.create_task(server.api_delete_workspace(w.id))
        await entered.wait()
        with actor('user'):
            switch = asyncio.create_task(server.api_readonly({'managerId': root.id,
                'sessionId': child.id, 'readonlySession': True}))
        await asyncio.sleep(0)
        assert not switch.done() and child.readonly_session is False
        release.set()
        assert (await deletion)['ok']
        assert (await switch)['ok']
        assert workspace.get(w.id) is None and child.readonly_session is True
    asyncio.run(run())


def test_cascade_delete_checks_expanded_set_before_first_delete():
    w, _, a, root, child = setup_tree()
    before = snapshot(w)
    async def run():
        with actor('agent'):
            return await server.api_batch_delete_sessions({'sessionIds': [a.id, root.id],
                'cascadeSessionIds': [root.id]})
    assert asyncio.run(run())['error']['code'] == 'readonly_session'
    assert snapshot(w) == before


@pytest.mark.parametrize('operation', ['claim', 'unclaim', 'subscribe', 'delete-root', 'handoff'])
def test_management_paths_cannot_change_protected_descendant_membership(operation):
    w, _, a, root, child = setup_tree()
    before = snapshot(w)
    async def run():
        with actor('agent'):
            if operation == 'claim':
                return await server.api_claim({'managerId': a.id, 'sessionId': root.id})
            if operation == 'unclaim':
                return await server.api_unclaim({'managerId': root.id, 'sessionId': child.id})
            if operation == 'subscribe':
                return await server.api_report_subscribe({'managerId': a.id, 'sessionId': root.id})
            if operation == 'delete-root':
                return await server.api_delete_session(root.id)
            return await server.api_session_handoff(root.id, {'targetSessionId': a.id, 'handoffPrompt': 'brief'})
    result = asyncio.run(run())
    if operation == 'handoff':
        # Revision 2 exempts handoff relationship migration, not direct writes.
        assert not result.get('error'), result
        assert child.managed_by == a.id and child.readonly_session is True
        assert session.effective_workspace_ids(child) == [w.id]
        with actor('agent'):
            assert server._source_access_error(child, None)['error']['code'] == 'readonly_session'
        return
    assert result.get('error', {}).get('code') == 'readonly_session'
    assert snapshot(w) == before
