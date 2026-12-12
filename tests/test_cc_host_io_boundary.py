"""Host lease admission/release must settle off-loop, including cancellation."""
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
                    executed.append('body')
        else:
            policy = SimpleNamespace(root=tmp_path / 'background_jobs', ensure_job=lambda: None,
                                     cancel_obsolete_jobs=lambda: None)
            async def tick():
                assert cc_legacy.scoped_registry()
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
            count = db.execute('SELECT COUNT(*) FROM legacy_leases').fetchone()[0]
            if count:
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
        with actual() as db:
            assert db.execute('SELECT COUNT(*) FROM legacy_leases').fetchone()[0] == 0
    finally:
        owner.release()
