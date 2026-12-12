"""Profile-wide durable epoch CAS and legacy/canonical writer exclusion.

Participants validate or reserve through the same authority before store work.
Legacy passes reserve a durable slot instead of holding a DB lock across store
locks, HTTP or await. An abandoned slot blocks activation as unknown ownership.
"""
from contextlib import contextmanager
from functools import wraps
import inspect
from pathlib import Path
import sqlite3
import threading
import uuid
import weakref

from packages.core.platform.runtime_lock import RuntimeLock, RuntimeLockBusy
from packages.jobs.final_contracts import ContractError

_local = threading.local()
_transaction_locks_guard = threading.Lock()
_transaction_locks = weakref.WeakValueDictionary()
COOPERATIVE_PROFILE = 'cooperative-profile-v1'


def enroll_fresh_profile(root):
    """Bootstrap cooperating writers before ANY profile data exists.

    This is not an attestation API for an existing/unknown installation.
    All participating writers must already use this module's owner fence.
    """
    root = Path(root).resolve()
    root.mkdir(parents=True, exist_ok=False)
    owner = OwnerFence(root)
    owner.lock.acquire()
    try:
        with owner.transaction() as db:
            db.execute('INSERT INTO metadata VALUES(?,?)',
                       (COOPERATIVE_PROFILE, str(root)))
    finally:
        owner.lock.release()


def cooperative_profile(root):
    """Read eligibility without enrolling or creating an owner database."""
    root = Path(root).resolve()
    path = root / 'job-runtime-owner.sqlite3'
    if not path.is_file():
        return False
    with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as db:
        row = db.execute('SELECT value FROM metadata WHERE key=?', (COOPERATIVE_PROFILE,)).fetchone()
        return row is not None and row[0] == str(root)


class OwnershipConflict(ContractError):
    """A named ownership refusal; callers must never treat this as readiness."""
    def __init__(self, reason, message):
        super().__init__('revision_conflict', message)
        self.reason = reason


def refused(message):
    from packages.jobs.final_contracts import ContractError
    raise ContractError("revision_conflict", message)


class OwnerFence:
    def __init__(self, profile_root):
        self.root = Path(profile_root).resolve()
        self.path = self.root / "job-runtime-owner.sqlite3"
        self.lock = RuntimeLock(self.root / "job-runtime-owner.lock")
        self.token = None
        # Same-process host scopes cannot outlive this OS lock. They reserve
        # its release, not a durable legacy slot owned by another process.
        self._host_scopes = {}

    @contextmanager
    def transaction(self):
        joined = getattr(_local, "joined", {})
        key = str(self.path)
        if key in joined:
            yield joined[key]
            return
        # Queue same-process contenders before starting SQLite's busy timeout.
        # The database transaction remains the cross-process authority; this
        # mutex grants no owner token and never bypasses the epoch check.
        with _transaction_locks_guard:
            mutex = _transaction_locks.setdefault(key, threading.RLock())
        with mutex:
            with self._transaction(joined, key) as db:
                yield db

    @contextmanager
    def _transaction(self, joined, key):
        self.root.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=10)
        try:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE IF NOT EXISTS owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch INTEGER NOT NULL, nonce TEXT NOT NULL, state TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS legacy_leases(id TEXT PRIMARY KEY)")
            db.execute("CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            _local.joined = {**joined, key: db}
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            _local.joined = joined
            db.close()

    def status(self):
        with self.transaction() as db:
            row = db.execute("SELECT epoch,nonce,state FROM owner WHERE singleton=1").fetchone()
            return dict(zip(("epoch", "nonce", "state"), row)) if row else None

    def _check(self, db, token):
        row = db.execute("SELECT epoch,nonce,state FROM owner WHERE singleton=1").fetchone()
        if row is None and token is None:
            return  # Pre-cutover fixture/legacy operation.
        if row is None or token is None or tuple(row[:2]) != tuple(token) or row[2] not in {"activating", "active"}:
            refused("Job runtime owner epoch fence rejected writer")

    @contextmanager
    def writer(self, *, canonical=False):
        with self.transaction() as db:
            token = self.token if canonical and self.lock.file is not None else None
            self._check(db, token)
            yield

    def claim(self, expected_epoch):
        if self.token is not None:
            refused("Runtime already acquired an owner epoch")
        try:
            self.lock.acquire()
        except NotImplementedError as exc:
            from packages.jobs.final_contracts import ContractError
            raise ContractError("capability_unsupported", str(exc)) from exc
        except RuntimeLockBusy:
            raise OwnershipConflict('owner_busy', "Another canonical runtime owns this profile")
        try:
            with self.transaction() as db:
                row = db.execute("SELECT epoch FROM owner WHERE singleton=1").fetchone()
                current = row[0] if row else 0
                if type(expected_epoch) is not int or current != expected_epoch:
                    refused("Owner epoch CAS conflict")
                if db.execute("SELECT 1 FROM legacy_leases LIMIT 1").fetchone():
                    raise OwnershipConflict('legacy_leases_unverified', "Legacy pass still active or ownership unknown")
                token = (current + 1, uuid.uuid4().hex)
                db.execute("INSERT OR REPLACE INTO owner VALUES(1,?,?, 'activating')", token)
            self.token = token
            return token
        except BaseException:
            self.lock.release()
            raise

    def set_state(self, state):
        if state not in {"active", "failed", "closed"}:
            raise ValueError("Invalid owner state")
        with self.transaction() as db:
            if state != 'active' and self._host_scopes:
                refused('Host scope must settle before closing its owner')
            self._check(db, self.token)
            db.execute("UPDATE owner SET state=? WHERE singleton=1", (state,))

    def activation_intent(self, digest=None):
        with self.transaction() as db:
            row = db.execute("SELECT value FROM metadata WHERE key='activation'").fetchone()
            if digest is not None:
                self._check(db, self.token)
                if row is not None and row[0] != digest:
                    refused("Activation intent differs from the reviewed owner handoff")
                db.execute("INSERT OR REPLACE INTO metadata VALUES('activation',?)", (digest,))
            return row[0] if row else None

    def release(self, *, failed=False):
        # Do not drop the process lock while a host IO/task still uses it.
        # Transaction serialization is the same as admission; once closed,
        # any subsequent admission fails the ordinary epoch/state fence.
        if self.token is None or self.lock.file is None:
            self.lock.release()
            return
        with self.transaction():
            if self._host_scopes:
                refused('Host scope must settle before releasing its owner')
            try:
                current = self.status()
                if current and current["state"] in {"activating", "active"}:
                    self.set_state("failed" if failed else "closed")
            finally:
                self.lock.release()

    def reserve_host_scope(self):
        """Bind a short, non-detached host pass to the actual canonical handle.

        No durable legacy row is necessary: a paused/live process keeps its
        OS lock, and a dead process cannot keep executing this scope. Unknown
        or detached legacy leases retain their existing fail-closed rules.
        """
        reservation = object()
        try:
            with self.writer(canonical=True):
                if self.token is None or self.lock.file is None:
                    refused('Host scope requires a canonical owner handle')
                self._host_scopes[reservation] = (self.token, self.lock.file)
        except BaseException:
            self._host_scopes.pop(reservation, None)
            raise
        return reservation

    def settle_host_scope(self, reservation):
        with self.writer(canonical=True):
            proof = self._host_scopes.get(reservation)
            if proof is None or proof != (self.token, self.lock.file):
                refused('Host scope owner identity changed')
            del self._host_scopes[reservation]

    @contextmanager
    def host_scope(self):
        reservation = self.reserve_host_scope()
        try:
            yield
        finally:
            self.settle_host_scope(reservation)

    @contextmanager
    def legacy_pass(self):
        lease = uuid.uuid4().hex
        with self.transaction() as db:
            self._check(db, None)
            db.execute("INSERT INTO legacy_leases VALUES(?)", (lease,))
        try:
            yield
        finally:
            with self.transaction() as db:
                db.execute("DELETE FROM legacy_leases WHERE id=?", (lease,))


def legacy_writer(root, *, reservation=False):
    """Fence a complete legacy mutation or async pass, including its effects."""
    def decorate(fn):
        if inspect.iscoroutinefunction(fn):
            @wraps(fn)
            async def asynchronous(*args, **kwargs):
                with OwnerFence(root(*args, **kwargs)).legacy_pass():
                    return await fn(*args, **kwargs)
            return asynchronous
        @wraps(fn)
        def synchronous(*args, **kwargs):
            owner = OwnerFence(root(*args, **kwargs))
            with owner.legacy_pass() if reservation else owner.writer():
                return fn(*args, **kwargs)
        return synchronous
    return decorate
