"""Owner-fenced access to practical's quota-monitor registry dependencies.

This is a host binding, never an API authority or a general legacy writer.
The quota implementation and its record/receipt semantics remain in the
frozen practical modules. All other legacy operations retain their fence.
"""
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
import inspect
from pathlib import Path
import uuid

from packages.jobs.runtime_owner import refused

_scope = ContextVar('cc_legacy_registry_scope', default=None)


def scoped_registry():
    return _scope.get() is not None


def _quota_record(job, *, fresh=False):
    policy = job.get('quotaPolicy') if isinstance(job, dict) else None
    return (isinstance(policy, dict) and job.get('kind') == 'scheduled-task'
            and job.get('action') == {'api': 'quota_query'}
            and not ({'argv', 'cwd', 'shellCommand'} & set(job))
            and set(policy) <= {'contractVersion', 'epoch', 'purpose', 'maSessionId',
                                'expectedAccountId', 'wakeTarget'}
            and (not fresh or set(policy) == {'contractVersion', 'epoch', 'purpose',
                'maSessionId', 'expectedAccountId', 'wakeTarget'})
            and type(policy['epoch']) is int
            and policy['purpose'] in {'monitor95', 'once', 'reset'})


@contextmanager
def _quota_pass(policy, owner):
    if Path(policy.root).resolve().parent != owner.root:
        refused('Quota registry belongs to another owner profile')
    lease = 'cc-quota:' + uuid.uuid4().hex
    with owner.writer(canonical=True), owner.transaction() as db:
        db.execute('INSERT INTO legacy_leases VALUES(?)', (lease,))
    token = _scope.set((policy, owner))
    try:
        yield
    finally:
        _scope.reset(token)
        with owner.transaction() as db:
            db.execute('DELETE FROM legacy_leases WHERE id=?', (lease,))


def bind_quota(policy, owner):
    """Bind only the original quota methods that write their own registry."""
    for name in ('ensure_job', 'cancel_obsolete_jobs', 'tick_jobs'):
        original = getattr(policy, name)
        if inspect.iscoroutinefunction(original):
            @wraps(original)
            async def asynchronous(*args, _original=original, **kwargs):
                with _quota_pass(policy, owner):
                    return await _original(*args, **kwargs)
            setattr(policy, name, asynchronous)
        else:
            @wraps(original)
            def synchronous(*args, _original=original, **kwargs):
                with _quota_pass(policy, owner):
                    return _original(*args, **kwargs)
            setattr(policy, name, synchronous)


def quota_writer(name, values, root):
    """Return an exact-record commit fence only inside the bound quota call."""
    scope = _scope.get()
    if scope is None:
        return None
    policy, owner = scope
    if Path(root).resolve() != Path(policy.root).resolve():
        refused('Quota writer attempted another registry')
    from packages.core import background_jobs as jobs
    if name in {'_create', '_write_job'}:
        job = values.get('job')
        permitted = _quota_record(job, fresh=name == '_create')
        prior = jobs.get(job.get('jobId'), root) if permitted else None
        if prior is not None:
            permitted = permitted and all(job.get(key) == prior.get(key) for key in
                ('jobId', 'taskId', 'kind', 'action', 'quotaPolicy'))
    elif name == '_update':
        job = jobs.get(values.get('job_id'), root)
        permitted = _quota_record(job) and set(values.get('changes', {})) <= {
            'enabled', 'status', 'quotaResult'}
        permitted = permitted and values.get('replace') is None
    elif name == 'append_run_record':
        record = values.get('record', {})
        permitted = (set(record) == {'run_id', 'task_id', 'dispatch_key', 'status', 'result'}
            and record.get('run_id') == record.get('dispatch_key')
            and record.get('status') == 'completed'
            and set(record.get('result', {})) == {'quotaStatus', 'thresholdReached'}
            and any(_quota_record(j) and j.get('taskId') == record.get('task_id')
                    for j in jobs.list_jobs(root)))
    else:
        permitted = False
    if not permitted:
        refused('Quota scope cannot write a non-monitor Job or execute a command')
    return owner.writer(canonical=True) if name == '_write_job' else _quota_pass(policy, owner)
