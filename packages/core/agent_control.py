"""Block Agent control without making a Session immutable for its user/Worker.

Only trusted transports bind an actor. Source labels are message metadata, not
authority. None denotes an internal call; it never identifies a background
Worker as an Agent tool caller merely because it runs an Agent's Session.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import asyncio
from functools import wraps
from weakref import WeakKeyDictionary

_actor = ContextVar('pan_agent_control_actor', default=None)
_membership_locks = WeakKeyDictionary()
_membership_owner = ContextVar('pan_membership_control_owner', default=None)


def membership_change(fn):
    """Serialize workspace/management graph writes with the protection switch.

    Route-local admission, not a new store transaction. Reentry is restricted to
    the same task, so child tasks cannot inherit ownership. Other operations do
    not acquire this lock. Hold through saves: the whole affected-set preflight
    cannot be invalidated by a user flag switch while a save yields.
    """
    @wraps(fn)
    async def wrapped(*args, **kwargs):
        task = asyncio.current_task()
        if _membership_owner.get() is task:
            return await fn(*args, **kwargs)
        loop = asyncio.get_running_loop()
        lock = _membership_locks.setdefault(loop, asyncio.Lock())
        async with lock:
            token = _membership_owner.set(task)
            try:
                return await fn(*args, **kwargs)
            finally:
                _membership_owner.reset(token)
    return wrapped


@contextmanager
def actor(kind):
    token = _actor.set(kind)
    try:
        yield
    finally:
        _actor.reset(token)


def blocked(session, *, agent_origin=False):
    kind = _actor.get()
    return bool(session is not None and session.readonly_session
                and (kind == 'agent' or kind is None and agent_origin))


def is_agent():
    """Use transport-bound authority, never a caller-supplied manager ID."""
    return _actor.get() == 'agent'


def worker_task(coroutine):
    """A spawned Worker's own loops are not the spawning tool invocation."""
    with actor(None):
        return asyncio.create_task(coroutine)
