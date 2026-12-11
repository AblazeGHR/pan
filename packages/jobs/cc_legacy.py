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
import argparse
import hashlib
import json
import sys
import uuid

from packages.jobs.runtime_owner import refused

_scope = ContextVar('cc_legacy_registry_scope', default=None)
_watcher_scope = ContextVar('cc_practical_watcher_scope', default=None)


def scoped_registry():
    return _scope.get() is not None or _watcher_scope.get() is not None


def watcher_scope():
    return _watcher_scope.get() is not None


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError('Outside the known watcher command scope')


def watcher_arguments(argv, cwd):
    """Recognize the frozen script, interpreter and its original CLI grammar."""
    project = Path(__file__).resolve().parents[2]
    if (not isinstance(argv, list) or len(argv) < 2
            or not all(isinstance(v, str) for v in argv)
            or not isinstance(cwd, str) or not Path(cwd).is_dir()):
        raise ValueError('Outside the known watcher command scope')
    def path(value):
        value = Path(value)
        return (value if value.is_absolute() else Path(cwd) / value).resolve()
    if (path(argv[0]) != Path(sys.executable).resolve()
            or path(argv[1]) != project / 'scripts' / 'codex_limit_rotate.py'):
        raise ValueError('Outside the known watcher command scope')
    parser = _Parser(add_help=False, exit_on_error=False)
    for flag in ('--api', '--bridge-data', '--script-profile', '--script-data-dir'):
        parser.add_argument(flag)
    parser.add_argument('--ledger', required=True)
    parser.add_argument('--start-after', type=int)
    parser.add_argument('--preflight-ledger', action='store_true')
    parser.add_argument('--execute', action='store_true')
    try:
        args = parser.parse_args(argv[2:])
    except argparse.ArgumentError as exc:
        raise ValueError('Outside the known watcher command scope') from exc
    return args, path


def validate_watcher_request(root, argv, cwd, target, get_session, *, api_origin):
    """An authenticated user may launch only this profile's known watcher."""
    args, path = watcher_arguments(argv, cwd)
    session = get_session(target)
    if session is None:
        raise ValueError('Watcher target Session does not exist')
    if args.script_profile:
        if not args.script_data_dir or path(args.script_data_dir) != Path(root).resolve() or args.api:
            raise ValueError('Watcher IPC profile belongs to another Pan instance')
        from packages.web import script_auth
        directory, config, _ = script_auth._paths(root, args.script_profile)
        for item in (directory.parent, directory, config):
            script_auth._private(item)
        profile = script_auth.validate_profile(script_auth._read_json(config)['policy'])
        if (not profile['enabled'] or (profile['targetMode'] == 'fixed' and target not in profile['sessions'])
                or (profile['targetMode'] == 'codex' and session.adapter != 'codex')):
            raise ValueError('Watcher target is outside its configured IPC profile')
    elif not args.preflight_ledger:
        from urllib.parse import urlsplit
        if not args.api or urlsplit(args.api)._replace(path='', query='', fragment='') != urlsplit(api_origin)._replace(path='', query='', fragment=''):
            raise ValueError('Watcher HTTP API belongs to another Pan instance')
    return args


@contextmanager
def watcher_pass(owner, root):
    root = Path(root).resolve()
    if root.parent != owner.root:
        refused('Watcher registry belongs to another owner profile')
    lease = 'cc-watcher-host:' + uuid.uuid4().hex
    with owner.writer(canonical=True), owner.transaction() as db:
        db.execute('INSERT INTO legacy_leases VALUES(?)', (lease,))
    token = _watcher_scope.set({'owner': owner, 'root': root, 'runner': False})
    try:
        yield
    finally:
        _watcher_scope.reset(token)
        with owner.transaction() as db:
            db.execute('DELETE FROM legacy_leases WHERE id=?', (lease,))


def require_watcher_start(target, argv, cwd, registry_root):
    scope = _watcher_scope.get()
    if scope is None or scope['runner']:
        raise PermissionError('Generic legacy Job start is retired')
    from packages.core import background_jobs as jobs
    if jobs._root(registry_root).resolve() != scope['root']:
        refused('Watcher start attempted another registry')
    watcher_arguments(argv, cwd)


def _watcher_digest(job):
    watcher_arguments(job.get('argv'), job.get('cwd'))
    if (job.get('kind') != 'background-process' or job.get('shellCommand') is not None
            or job.get('executionOwner') is not None or job.get('scheduledParentJobId') is not None
            or job.get('action') is not None or job.get('retryIf') or job.get('maxRetries', 0) != 0
            or job.get('nextRetryAt') is not None or job.get('attempt', 1) != 1):
        refused('Watcher grant cannot execute another Job kind')
    fields = ('jobId', 'kind', 'argv', 'cwd', 'hideWindow', 'targetSessionId',
              'creatorSessionId', 'sourceStruct', 'targetStruct', 'logPath')
    return hashlib.sha256(json.dumps({key: job.get(key) for key in fields},
        sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def _grants(db):
    db.execute('CREATE TABLE IF NOT EXISTS cc_watcher_grants('
               'job_id TEXT PRIMARY KEY, digest TEXT NOT NULL, epoch INTEGER NOT NULL, nonce TEXT NOT NULL)')


def _check_watcher(scope, db, job, *, create=False):
    owner = scope['owner']
    _grants(db)
    digest = _watcher_digest(job)
    if create:
        if scope['runner']:
            refused('Watcher Runner cannot create Jobs')
        owner._check(db, owner.token if owner.lock.file is not None else None)
        db.execute('INSERT INTO cc_watcher_grants VALUES(?,?,?,?)', (job['jobId'], digest, *owner.token))
        db.execute('INSERT INTO legacy_leases VALUES(?)', ('cc-watcher:' + job['jobId'],))
    grant = db.execute('SELECT digest,epoch,nonce FROM cc_watcher_grants WHERE job_id=?', (job['jobId'],)).fetchone()
    row = db.execute('SELECT epoch,nonce,state FROM owner WHERE singleton=1').fetchone()
    if (not scope['runner'] and grant is not None and row is not None and grant[0] == digest
            and tuple(grant[1:]) != tuple(row[:2]) and row[2] == 'active'
            and job.get('status') in {'completed', 'failed', 'cancelled'}
            and not db.execute('SELECT 1 FROM legacy_leases WHERE id=?', ('cc-watcher:' + job['jobId'],)).fetchone()):
        # A confirmed terminal snapshot may finish its original idempotent
        # notification after a host reopen. This never admits another execution.
        owner._check(db, owner.token if owner.lock.file is not None else None)
        db.execute('UPDATE cc_watcher_grants SET epoch=?,nonce=? WHERE job_id=?', (*owner.token, job['jobId']))
        grant = (digest, *owner.token)
    if (grant is None or row is None or grant[0] != digest or tuple(grant[1:]) != tuple(row[:2])
            or row[2] not in ({'active', 'closed'} if scope['runner'] else {'active'})
            or (scope['runner'] and scope.get('jobId') != job['jobId'])):
        refused('Watcher Job definition or owner epoch changed')
    if not scope['runner']:
        owner._check(db, owner.token if owner.lock.file is not None else None)


@contextmanager
def _watcher_write(scope, job, *, create=False, commit=False):
    owner = scope['owner']
    if commit:
        with owner.transaction() as db:
            _check_watcher(scope, db, job, create=create)
            yield
    else:
        with owner.transaction() as db:
            # Creation reserves the grant at the final atomic file commit.
            if create:
                owner._check(db, owner.token if owner.lock.file is not None else None)
            else:
                _check_watcher(scope, db, job)
        yield


def watcher_writer(name, values, root):
    scope = _watcher_scope.get()
    if scope is None:
        return None
    if Path(root).resolve() != scope['root']:
        refused('Watcher writer attempted another registry')
    if name in {'reconcile_running', 'retry_due'} and not scope['runner']:
        return watcher_pass(scope['owner'], root)
    from packages.core import background_jobs as jobs
    job = values.get('job') or jobs.get(values.get('job_id'), root)
    if name == 'cancel' and scope['runner']:
        refused('Watcher Runner cannot cancel other Jobs')
    if name not in {'_create', '_update', '_write_job', '_spawn_background_runner', 'cancel',
                    'claim_hidden_runner', 'runner_spawn', 'runner_update'} or not isinstance(job, dict):
        refused('Watcher scope cannot use a generic legacy operation')
    if name == '_update' and (values.get('replace') is not None or set(values.get('changes', {})) & {
            'argv', 'cwd', 'hideWindow', 'kind', 'jobId', 'targetSessionId', 'creatorSessionId',
            'sourceStruct', 'targetStruct', 'logPath', 'shellCommand'}):
        refused('Watcher Job definition is immutable')
    _watcher_digest(job)
    return _watcher_write(scope, job, create=name == '_create' or values.get('created', False), commit=name == '_write_job')


def watcher_records(records, root):
    """A recovery pass cannot enumerate or mutate unrelated legacy records."""
    scope = _watcher_scope.get()
    if scope is None:
        return records
    if Path(root).resolve() != scope['root']:
        refused('Watcher recovery attempted another registry')
    result = []
    with scope['owner'].transaction() as db:
        _grants(db)
        for job in records:
            if db.execute('SELECT 1 FROM cc_watcher_grants WHERE job_id=?', (job['jobId'],)).fetchone():
                _check_watcher(scope, db, job)
                result.append(job)
    return result


@contextmanager
def watcher_runner(job_id, root):
    """Reattach only the original admitted Runner; no alternate command entry."""
    from packages.jobs.runtime_owner import OwnerFence
    from packages.core import background_jobs as jobs
    root = Path(root).resolve()
    owner = OwnerFence(root.parent)
    scope = {'owner': owner, 'root': root, 'runner': True, 'jobId': job_id}
    job = jobs.get(job_id, root)
    with owner.transaction() as db:
        _check_watcher(scope, db, job)
        if not db.execute('SELECT 1 FROM legacy_leases WHERE id=?', ('cc-watcher:' + job_id,)).fetchone():
            refused('Watcher Runner reservation is absent')
    token = _watcher_scope.set(scope)
    try:
        yield
    finally:
        _watcher_scope.reset(token)
        with owner.transaction() as db:
            db.execute('DELETE FROM legacy_leases WHERE id=?', ('cc-watcher:' + job_id,))


def admitted_watcher(job_id, root):
    """Read-only discriminator; ungranted historical Jobs stay retired."""
    import sqlite3
    path = Path(root).resolve().parent / 'job-runtime-owner.sqlite3'
    if not path.is_file():
        return False
    with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cc_watcher_grants'").fetchone():
            return False
        return db.execute('SELECT 1 FROM cc_watcher_grants WHERE job_id=?', (job_id,)).fetchone() is not None


def verified_watchers(owner, root, job_id=None):
    """Read only grants belonging to this active host, then verify raw records.

    A frontend flag or a matching filename never grants cancellation. Terminal
    history may outlive its original epoch; it cannot admit another execution.
    """
    import sqlite3
    root = Path(root).resolve()
    if owner is None or getattr(owner, 'token', None) is None or getattr(getattr(owner, 'lock', None), 'file', None) is None:
        return []
    if root.parent != owner.root:
        return []
    path = owner.path
    if not path.is_file():
        return []
    from packages.core import background_jobs as jobs
    try:
        with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cc_watcher_grants'").fetchone():
                return []
            current = db.execute('SELECT epoch,nonce,state FROM owner WHERE singleton=1').fetchone()
            if current is None or tuple(current[:2]) != tuple(owner.token) or current[2] != 'active':
                return []
            rows = db.execute('SELECT job_id,digest,epoch,nonce FROM cc_watcher_grants' +
                (' WHERE job_id=?' if job_id is not None else ''),
                (job_id,) if job_id is not None else ()).fetchall()
            result = []
            for identity, digest, epoch, nonce in rows:
                if not identity.startswith('job_') or Path(identity).name != identity:
                    continue
                job = jobs._load_path(root / 'jobs' / (identity + '.json'))
                try:
                    if not isinstance(job, dict) or job.get('jobId') != identity or _watcher_digest(job) != digest:
                        continue
                except (OSError, ValueError, TypeError):
                    continue
                if (epoch, nonce) != tuple(owner.token):
                    if job.get('status') not in {'completed', 'failed', 'cancelled'}:
                        continue
                    if db.execute('SELECT 1 FROM legacy_leases WHERE id=?', ('cc-watcher:' + identity,)).fetchone():
                        continue
                result.append(job)
            return result
    except (OSError, sqlite3.Error):
        return []  # Unverifiable ownership retains the ordinary retirement.


def _quota_command_policy(key, command):
    """Recover only identity actually retained by a completed source command."""
    from packages.automation.quota_policy import fingerprint
    if (not isinstance(command, dict) or command.get('contractVersion') != 2
            or command.get('status') != 'completed' or command.get('id') != key
            or type(command.get('epoch')) is not int or not isinstance(command.get('arguments'), dict)
            or key != fingerprint([2, command['epoch'], command.get('caseId'),
                                   command.get('operation'), command['arguments']])):
        return None
    args = command['arguments']
    if command.get('operation') == 'monitor95_job':
        target = args.get('wakeTarget')
        purpose, account = 'monitor95', args.get('expectedAccountId')
    elif command.get('operation') == 'reset_wake_job':
        workers = args.get('blockedWorkers')
        if not isinstance(workers, list):
            return None
        target = next((w for w in workers if isinstance(w, dict)
            and w.get('sessionId') == args.get('sessionId') and w.get('role') == 'ma'), None)
        purpose, account = 'reset', None
    else:
        return None
    if not isinstance(target, dict) or not isinstance(target.get('sessionId'), str) or not target['sessionId']:
        return None
    return {'contractVersion': 2, 'epoch': command['epoch'], 'purpose': purpose,
            'maSessionId': target['sessionId'], 'expectedAccountId': account, 'wakeTarget': target}


def verified_quota_monitors(policy, owner, root, job_id=None):
    """Project mapped source records without admitting any legacy operation.

    The policy's durable purpose mapping and source ID formula bind each row
    to this profile/epoch. An API name or a client-supplied marker is insufficient.
    Old mapped rows remain inspectable after the source has cancelled them.
    Unmapped rows require an exact completed source command's retained identity;
    direct API history without that proof stays retired.
    """
    import sqlite3
    from packages.automation.quota_policy import fingerprint
    from packages.core import background_jobs as jobs
    root = Path(root).resolve()
    if (policy is None or owner is None or getattr(owner, 'token', None) is None
            or getattr(getattr(owner, 'lock', None), 'file', None) is None
            or root.parent != owner.root or Path(policy.root).resolve() != root
            or policy.store.path.resolve().parent.parent != owner.root):
        return []
    try:
        with sqlite3.connect(owner.path.as_uri() + '?mode=ro', uri=True) as db:
            current = db.execute('SELECT epoch,nonce,state FROM owner WHERE singleton=1').fetchone()
            if current is None or tuple(current[:2]) != tuple(owner.token) or current[2] != 'active':
                return []
            state = policy.store.read()
            candidates = [(purpose, identity, None) for purpose, identity in state['jobs'].items()]
            for key, command in state['commands'].items():
                proof = _quota_command_policy(key, command)
                if proof is not None:
                    candidates.append((proof['purpose'], command.get('jobId'), proof))
            result = []
            seen = set()
            for purpose, identity, proof in candidates:
                if (purpose not in {'once', 'monitor95', 'reset'} or not isinstance(identity, str)
                        or not identity.startswith('job_') or Path(identity).name != identity
                        or identity in seen or job_id is not None and identity != job_id):
                    continue
                job = jobs._load_path(root / 'jobs' / (identity + '.json'))
                if not isinstance(job, dict) or not _quota_record(job, fresh=True):
                    continue
                p = job['quotaPolicy']
                if proof is not None and p != proof:
                    continue
                if (p['contractVersion'] != 2 or p['purpose'] != purpose or job.get('jobId') != identity
                        or job.get('executionOwner') is not None or job.get('scheduledParentJobId') is not None
                        or p['epoch'] < 0 or p['epoch'] > state['epoch']
                        or identity != 'job_' + fingerprint([str(policy.root), p['epoch'], purpose,
                                                           p['expectedAccountId']])[:24]):
                    continue
                if p['epoch'] == state['epoch']:
                    if p['maSessionId'] != state['maSessionId']:
                        continue
                elif job.get('status') != 'cancelled' or job.get('enabled') is not False:
                    continue
                if purpose == 'once' and (p['expectedAccountId'] is not None or p['wakeTarget'] is not None):
                    continue
                if purpose == 'reset' and p['expectedAccountId'] is not None:
                    continue
                if purpose == 'monitor95' and (not isinstance(p['expectedAccountId'], str)
                        or not p['expectedAccountId']):
                    continue
                if p['wakeTarget'] is not None and (not isinstance(p['wakeTarget'], dict)
                        or p['wakeTarget'].get('sessionId') != p['maSessionId']):
                    continue
                result.append(job)
                seen.add(identity)
            return result
    except (OSError, sqlite3.Error, KeyError, ValueError, TypeError):
        return []


def release_cancelled_watcher(owner, root, job):
    """Retire a killed Runner's reservation only after its identities are gone."""
    from packages.core import background_jobs as jobs
    if job.get('status') != 'cancelled' or jobs._runner_active_or_unknown(job):
        return
    scope = _watcher_scope.get()
    if scope is None or scope['runner'] or scope['owner'] is not owner or Path(root).resolve() != scope['root']:
        refused('Watcher cancellation has no owning host scope')
    with owner.writer(canonical=True), owner.transaction() as db:
        _check_watcher(scope, db, job)
        db.execute('DELETE FROM legacy_leases WHERE id=?', ('cc-watcher:' + job['jobId'],))


def cancel_watcher(owner, root, job_id):
    from packages.core import background_jobs as jobs
    if not verified_watchers(owner, root, job_id):
        raise PermissionError('Job is not a verified local watcher')
    with watcher_pass(owner, root):
        result = jobs.cancel(job_id, registry_root=root)
        release_cancelled_watcher(owner, root, result)
        return result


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
