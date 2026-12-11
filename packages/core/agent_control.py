"""Block Agent control without making a Session immutable for its user/Worker.

Only trusted transports bind an actor. Source labels are message metadata, not
authority. None denotes an internal call; it never identifies a background
Worker as an Agent tool caller merely because it runs an Agent's Session.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import asyncio

_actor = ContextVar('pan_agent_control_actor', default=None)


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


def worker_task(coroutine):
    """A spawned Worker's own loops are not the spawning tool invocation."""
    with actor(None):
        return asyncio.create_task(coroutine)


def is_agent():
    """Use transport-bound authority, never a caller-supplied manager ID."""
    return _actor.get() == 'agent'
