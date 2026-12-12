"""Host handle reservations settle off-loop; detached durable leases stay fenced."""
import asyncio
from contextlib import contextmanager
import threading

import pytest

from packages.jobs import cc_legacy
from packages.jobs.runtime_owner import OwnerFence
from packages.jobs.final_contracts import ContractError


@pytest.mark.parametrize('scope', ['watcher', 'quota'])
@pytest.mark.parametrize('cancel', [False, True])
def test_host_admission_is_off_loop_and_cancellation_retires_only_its_committed_lease(tmp_path, monkeypatch, scope, cancel):
    from types import SimpleNamespace
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    entered, resume = threading.Event(), threading.Event()
    actual = owner.transaction
    loop_thread = threading.get_ident()
    calls = []
    first = True
    @contextmanager
    def transaction():
        nonlocal first
        calls.append(threading.get_ident())
        if first:
            first = False
            entered.set()
            assert resume.wait(3), 'test-owned lease admission was not released'
        with actual() as db:
            yield db
    monkeypatch.setattr(owner, 'transaction', transaction)
    executed = []
    async def run():
        if scope == 'watcher':
            def boundary():
                return cc_legacy.async_watcher_pass(owner, tmp_path / 'background_jobs')
            async def operation():
                async with boundary():
                    assert cc_legacy.watcher_scope()
                    assert owner._host_scopes
                    executed.append('body')
        else:
            policy = SimpleNamespace(root=tmp_path / 'background_jobs', ensure_job=lambda: None,
                                     cancel_obsolete_jobs=lambda: None)
            async def tick():
                assert cc_legacy.scoped_registry()
                assert owner._host_scopes
                executed.append('body')
            policy.tick_jobs = tick
            cc_legacy.bind_quota(policy, owner)
            operation = policy.tick_jobs
        task = asyncio.create_task(operation())
        try:
            assert await asyncio.to_thread(entered.wait, 2)
            # A loop timer must progress while the actual admission thread is
            # blocked; a synchronous owner transaction would freeze this point.
            await asyncio.sleep(.01)
            assert not task.done()
            if cancel:
                task.cancel()
                await asyncio.sleep(.01)
                assert not task.done(), 'cancellation released an unfinished admission writer'
            resume.set()
            if cancel:
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert executed == []
            else:
                await task
                assert executed == ['body']
            assert not cc_legacy.scoped_registry()
        finally:
            resume.set()
            if not task.done():
                await asyncio.gather(task, return_exceptions=True)
    try:
        asyncio.run(run())
        assert calls and all(thread != loop_thread for thread in calls)
        assert owner._host_scopes == {}
        with actual() as db:
            assert db.execute('SELECT COUNT(*) FROM legacy_leases').fetchone()[0] == 0
        assert owner.status()['state'] == 'active'
    finally:
        owner.release()


def test_async_watcher_boundary_keeps_profile_and_closed_owner_refusal(tmp_path):
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    async def run():
        with pytest.raises(ContractError):
            async with cc_legacy.async_watcher_pass(owner, tmp_path / 'other' / 'background_jobs'):
                pytest.fail('cross-profile admitted')
        owner.release()
        with pytest.raises(ContractError):
            async with cc_legacy.async_watcher_pass(owner, tmp_path / 'background_jobs'):
                pytest.fail('closed owner admitted')
        assert not cc_legacy.scoped_registry()
    asyncio.run(run())


def test_repeated_cancellation_waits_for_release_commit_and_restores_task_scope(tmp_path, monkeypatch):
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    actual = owner.transaction
    release_entered, release_resume = threading.Event(), threading.Event()
    held_once, release_waited = False, False
    @contextmanager
    def transaction():
        nonlocal held_once, release_waited
        with actual() as db:
            yield db
            assert db.execute('SELECT COUNT(*) FROM legacy_leases').fetchone()[0] == 0
            if owner._host_scopes:
                held_once = True
            elif held_once and not release_waited:
                release_waited = True
                release_entered.set()
                assert release_resume.wait(3), 'test-owned release was not resumed'
    monkeypatch.setattr(owner, 'transaction', transaction)
    restored = []
    async def run():
        body = asyncio.Event()
        async def operation():
            try:
                async with cc_legacy.async_watcher_pass(owner, tmp_path / 'background_jobs'):
                    assert cc_legacy.watcher_scope()
                    body.set()
                    await asyncio.Event().wait()
            finally:
                restored.append(not cc_legacy.scoped_registry())
        task = asyncio.create_task(operation())
        try:
            await asyncio.wait_for(body.wait(), 2)
            task.cancel()
            assert await asyncio.to_thread(release_entered.wait, 2)
            task.cancel()
            await asyncio.sleep(.01)
            assert not task.done(), 'second cancellation escaped before the release writer retired'
            release_resume.set()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            release_resume.set()
            if not task.done():
                await asyncio.gather(task, return_exceptions=True)
    try:
        asyncio.run(run())
        assert restored == [True]
        assert owner._host_scopes == {}
        with actual() as db:
            assert db.execute('SELECT COUNT(*) FROM legacy_leases').fetchone()[0] == 0
    finally:
        owner.release()


@pytest.mark.parametrize('scope', ['watcher', 'quota'])
def test_host_scope_keeps_live_owner_and_unknown_durable_lease_protection(tmp_path, scope):
    from types import SimpleNamespace
    owner = OwnerFence(tmp_path)
    owner.claim(0)
    owner.set_state('active')
    with owner.transaction() as db:
        db.execute('INSERT INTO legacy_leases VALUES(?)', ('cc-watcher:owned-detached',))
    try:
        boundary = (cc_legacy.watcher_pass(owner, tmp_path / 'background_jobs') if scope == 'watcher'
                    else cc_legacy._quota_pass(SimpleNamespace(root=tmp_path / 'background_jobs'), owner))
        with boundary:
            assert owner._host_scopes
            with pytest.raises(ContractError, match='Another canonical'):
                OwnerFence(tmp_path).claim(1)
            with pytest.raises(ContractError, match='Host scope'):
                owner.release()
            with pytest.raises(ContractError, match='Host scope'):
                owner.set_state('closed')
            assert owner.lock.file is not None and owner.status()['state'] == 'active'
        assert owner._host_scopes == {}
        with owner.transaction() as db:
            assert db.execute('SELECT id FROM legacy_leases').fetchall() == [('cc-watcher:owned-detached',)]
    finally:
        owner.release()
    with pytest.raises(ContractError, match='Legacy pass'):
        OwnerFence(tmp_path).claim(1)


@pytest.mark.parametrize('scope', ['watcher', 'quota'])
@pytest.mark.parametrize('asynchronous', [False, True])
def test_hard_exit_inside_admitted_host_scope_has_no_abandoned_legacy_lease(tmp_path, scope, asynchronous):
    import json
    import subprocess
    import sys
    code = '''import asyncio,json,os,sqlite3,sys
from pathlib import Path
from types import SimpleNamespace
from packages.jobs.runtime_owner import OwnerFence
from packages.jobs import cc_legacy
root=Path(sys.argv[1]); owner=OwnerFence(root); owner.claim(0); owner.set_state('active')
policy=SimpleNamespace(root=root/'background_jobs',ensure_job=lambda:None,cancel_obsolete_jobs=lambda:None)
def crash():
 assert len(owner._host_scopes)==1
 with sqlite3.connect((root/'job-runtime-owner.sqlite3').as_uri()+'?mode=ro',uri=True) as db:
  assert db.execute('SELECT epoch,state FROM owner').fetchone()==(1,'active')
  assert db.execute('SELECT COUNT(*) FROM legacy_leases').fetchone()[0]==0
 (root/'admitted.json').write_text(json.dumps({'hostScopes':1,'epoch':1,'legacyLeases':0}))
 os._exit(77)
async def run():
 if sys.argv[2]=='watcher':
  async with cc_legacy.async_watcher_pass(owner,policy.root):crash()
 else:
  async def tick():crash()
  policy.tick_jobs=tick;cc_legacy.bind_quota(policy,owner);await policy.tick_jobs()
if sys.argv[3]=='True':asyncio.run(run())
else:
 with cc_legacy.watcher_pass(owner,policy.root) if sys.argv[2]=='watcher' else cc_legacy._quota_pass(policy,owner):crash()
'''
    child = subprocess.run([sys.executable, '-c', code, str(tmp_path), scope, str(asynchronous)],
                           capture_output=True, text=True, timeout=20)
    assert child.returncode == 77, child.stderr
    assert json.loads((tmp_path / 'admitted.json').read_text()) == {'hostScopes': 1, 'epoch': 1, 'legacyLeases': 0}
    replacement = OwnerFence(tmp_path)
    assert replacement.status()['state'] == 'active'
    replacement.claim(1)
    try:
        assert replacement.token[0] == 2
        assert replacement._host_scopes == {}
    finally:
        replacement.release()
