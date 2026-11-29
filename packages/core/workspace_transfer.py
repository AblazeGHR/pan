"""Versioned Workspace metadata transfer with journal recovery and published reads.

Export/preflight are read-only; explicit confirmed commit writes metadata only.
It never starts a Worker or transfers native history.
"""
from __future__ import annotations

import copy
import asyncio
import contextvars
import base64
import hashlib
import inspect
import json
import os
import re
import secrets
import stat
import sys
import tempfile
import threading
import time
from contextlib import contextmanager, nullcontext
from datetime import datetime
from pathlib import Path

from . import session, workspace, worker
from .adapters.validation import resolve_adapter
from .workdir_retention import reference_transaction

VERSION = 1
_GATE_CONDITION = threading.Condition(threading.RLock())
_GATE_READERS = 0
_GATE_WRITER: int | None = None
_GATE_WRITER_DEPTH = 0
_BLOCKED_SESSIONS: set[str] = set()
_BLOCKED_WORKSPACES: set[str] = set()
_IMPORT_WORKSPACE_IDS: set[str] = set()
_ACTIVE_SESSION_MUTATIONS: dict[str, int] = {}
_ACTIVE_SESSION_NAMES: set[str] = set()
_RESERVED_SESSION_NAMES: set[str] = set()
_ACTIVE_WORKSPACE_MUTATIONS: dict[str, int] = {}
_ACTIVE_WORKSPACE_NAMES: set[str] = set()
_RESERVED_WORKSPACE_NAMES: set[str] = set()
_WORKSPACE_GENERATIONS: dict[str, int] = {}
_WORKSPACE_MUTATION_IDS = contextvars.ContextVar('workspace_transfer_workspace_mutations', default=())
_MUTATION_IDS = contextvars.ContextVar('workspace_transfer_mutation_ids', default=())
_SESSION_GENERATIONS: dict[str, int] = {}
_GATE_FAILURE: str | None = None
_ADMIT_ACTIVE = False
_FROZEN_PINS = None
_PUBLISHED_WORKSPACE_VIEWS = None
_PUBLISHED_SESSION_IDS = frozenset()
_PUBLISHED_READ_VIEW = None
_READ_VIEW = contextvars.ContextVar('workspace_transfer_read_view', default=None)
_ACTIVE_READ_VIEWS = {}
_JOURNAL_NAME = "workspace-transfer-journal.json"
_RECEIPTS_NAME = "workspace-transfer-receipts.json"
# No historical versioned package has been published. Add only documented,
# independently validated historical schemas and explicit conversion functions.
CONVERTERS = {}  # version -> (strict_validator, converter)
SESSION_ID = re.compile(r"ses_[0-9a-f]{16}\Z")
WORKSPACE_ID = re.compile(r"ws_[0-9a-f]{16}\Z")
CONFIG_KEYS = {"always_thinking_enabled", "effort", "max_thinking_tokens", "output_mode",
               "model_context_window", "model_auto_compact_token_limit", "native_control", "native_passthrough", "permission_prompt_tool"}
ACCESS_KEYS = {"restrict_to_managed", "can_claim_unmanaged", "auto_claim_created"}
SESSION_KEYS = {"id", "name", "adapter", "model", "permission_mode", "workdir", "session_template", "character_id",
                "original_prompt", "handoff_prompt", "frozen_system_prompt", "pan_access", "adapter_config", "plugin_bindings", "readonly_session",
                "behavior_override", "notification_settings", "unread_recording_override", "report_subscriptions",
                "dependency_overrides"}


class DependencyUnknown(ValueError):
    """The target cannot be checked without discovery or a current catalog."""


class MigrationConflict(RuntimeError):
    """A live migration owns the affected metadata boundary."""


@contextmanager
def practical_profile_owner():
    """Hold the Practical profile exclusively before recovery and serving."""
    root = _profile_root()
    root.mkdir(parents=True, exist_ok=True)
    path = root / '.pan-profile-owner.lock'
    if path.is_symlink():
        raise RuntimeError('profile owner lock must not be a symlink')
    with path.open('a+b') as handle:
        if handle.seek(0, os.SEEK_END) == 0:
            handle.write(b'\0')
            handle.flush()
        handle.seek(0)
        if os.name == 'nt':
            import msvcrt
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise RuntimeError('profile already owned') from exc
            try:
                yield
            finally:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            # A lock on the marker file can be bypassed by unlink/replace on
            # POSIX. Lock the profile directory inode instead; supported Pan
            # instances all open the same directory before recovery.
            directory_fd = os.open(root, os.O_RDONLY)
            try:
                try:
                    fcntl.flock(directory_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as exc:
                    raise RuntimeError('profile already owned') from exc
                try:
                    yield
                finally:
                    fcntl.flock(directory_fd, fcntl.LOCK_UN)
            finally:
                os.close(directory_fd)


def _profile_root() -> Path:
    return Path(session.SESSION_DIR).parent


def _journal_path() -> Path:
    return _profile_root() / _JOURNAL_NAME


def _receipts_path() -> Path:
    return _profile_root() / _RECEIPTS_NAME


@contextmanager
def _profile_owner_guard():
    """Hold the existing cooperative owner transaction when one exists."""
    owner_db = _profile_root() / "job-runtime-owner.sqlite3"
    if not owner_db.exists():
        yield
        return
    from packages.jobs.runtime_owner import OwnerFence
    owner = OwnerFence(_profile_root())
    with owner.transaction() as db:
        row = db.execute("SELECT state FROM owner WHERE singleton=1").fetchone()
        if row and row[0] not in {"activating", "active"}:
            raise MigrationConflict("profile owner is not active")
        if db.execute("SELECT 1 FROM legacy_leases LIMIT 1").fetchone():
            raise MigrationConflict("cooperating legacy writer is active")
        yield


@contextmanager
def migration_read():
    """Cooperating in-process readers cannot cross an online commit boundary."""
    global _GATE_READERS
    owner = threading.get_ident()
    with _GATE_CONDITION:
        while _GATE_WRITER is not None and _GATE_WRITER != owner:
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                pass
            else:
                raise MigrationConflict("Metadata is being published; retry the request")
            _GATE_CONDITION.wait()
        if _GATE_FAILURE and _GATE_WRITER != owner:
            raise MigrationConflict("Transfer recovery is required before serving metadata")
        _GATE_READERS += 1
    try:
        yield
    finally:
        with _GATE_CONDITION:
            _GATE_READERS -= 1
            _GATE_CONDITION.notify_all()


@contextmanager
def migration_write():
    """Single online writer; reentrant for commit helpers on its owner thread."""
    global _GATE_WRITER, _GATE_WRITER_DEPTH, _PUBLISHED_WORKSPACE_VIEWS, _PUBLISHED_SESSION_IDS, _PUBLISHED_READ_VIEW
    owner = threading.get_ident()
    with _GATE_CONDITION:
        if _GATE_WRITER == owner:
            _GATE_WRITER_DEPTH += 1
        else:
            while _GATE_WRITER is not None or _GATE_READERS:
                _GATE_CONDITION.wait()
            _GATE_WRITER = owner
            _GATE_WRITER_DEPTH = 1
    try:
        yield
    finally:
        with _GATE_CONDITION:
            if _GATE_WRITER == owner:
                _GATE_WRITER_DEPTH -= 1
                if _GATE_WRITER_DEPTH == 0:
                    _PUBLISHED_WORKSPACE_VIEWS = None
                    _PUBLISHED_SESSION_IDS = frozenset()
                    _PUBLISHED_READ_VIEW = None
                    _GATE_WRITER = None
                    _GATE_CONDITION.notify_all()


def block_sessions(session_ids: set[str], workspace_id: str | None = None) -> None:
    with _GATE_CONDITION:
        _BLOCKED_SESSIONS.update(session_ids)
        if workspace_id:
            _BLOCKED_WORKSPACES.add(workspace_id)


def unblock_sessions(session_ids: set[str], workspace_id: str | None = None) -> None:
    with _GATE_CONDITION:
        _BLOCKED_SESSIONS.difference_update(session_ids)
        if workspace_id:
            _BLOCKED_WORKSPACES.discard(workspace_id)
            _BLOCKED_WORKSPACES.difference_update(_IMPORT_WORKSPACE_IDS)
            _IMPORT_WORKSPACE_IDS.clear()
        _GATE_CONDITION.notify_all()


def assert_session_write_allowed(session_id: str) -> None:
    with _GATE_CONDITION:
        if (session_id in _BLOCKED_SESSIONS
                and not any(lease['active'] and lease['id'] == session_id for lease in _MUTATION_IDS.get())
                and _GATE_WRITER != threading.get_ident()):
            raise MigrationConflict(f"Session {session_id} is inside an online migration")


@contextmanager
def session_mutation(session_id: str):
    """Admit a logical mutation before it can change a cached object."""
    with _GATE_CONDITION:
        assert_session_write_allowed(session_id)
        _ACTIVE_SESSION_MUTATIONS[session_id] = _ACTIVE_SESSION_MUTATIONS.get(session_id, 0) + 1
        lease = {'id': session_id, 'active': True}
        token = _MUTATION_IDS.set(_MUTATION_IDS.get() + (lease,))
    try:
        yield
    finally:
        lease['active'] = False
        _MUTATION_IDS.reset(token)
        with _GATE_CONDITION:
            remaining = _ACTIVE_SESSION_MUTATIONS[session_id] - 1
            if remaining:
                _ACTIVE_SESSION_MUTATIONS[session_id] = remaining
            else:
                del _ACTIVE_SESSION_MUTATIONS[session_id]
            _GATE_CONDITION.notify_all()


@contextmanager
def session_name_mutation(session_id: str, name: str):
    """Reserve a name against concurrent import and other renames."""
    with _GATE_CONDITION:
        if name in _ACTIVE_SESSION_NAMES or (_ADMIT_ACTIVE and name in _RESERVED_SESSION_NAMES):
            raise MigrationConflict('Session name is being changed; retry')
        _ACTIVE_SESSION_NAMES.add(name)
    try:
        with session_mutation(session_id):
            yield
    finally:
        with _GATE_CONDITION:
            _ACTIVE_SESSION_NAMES.discard(name)
            _GATE_CONDITION.notify_all()


@contextmanager
def workspace_mutation(workspace_id: str, name: str | None = None):
    """Admit a Workspace write before any live object is changed."""
    with _GATE_CONDITION:
        nested = any(lease['active'] and lease['id'] == workspace_id for lease in _WORKSPACE_MUTATION_IDS.get())
        if _GATE_FAILURE:
            raise MigrationConflict('Transfer recovery is required')
        if workspace_id in _BLOCKED_WORKSPACES and not nested:
            raise MigrationConflict(f'Workspace {workspace_id} is inside an online migration')
        if name and not nested:
            if name in _ACTIVE_WORKSPACE_NAMES or (_ADMIT_ACTIVE and name in _RESERVED_WORKSPACE_NAMES):
                raise MigrationConflict('Workspace name is being changed; retry')
            _ACTIVE_WORKSPACE_NAMES.add(name)
        _ACTIVE_WORKSPACE_MUTATIONS[workspace_id] = _ACTIVE_WORKSPACE_MUTATIONS.get(workspace_id, 0) + 1
        lease = {'id': workspace_id, 'active': True}
        token = _WORKSPACE_MUTATION_IDS.set(_WORKSPACE_MUTATION_IDS.get() + (lease,))
    try:
        yield
    finally:
        lease['active'] = False
        _WORKSPACE_MUTATION_IDS.reset(token)
        with _GATE_CONDITION:
            remaining = _ACTIVE_WORKSPACE_MUTATIONS[workspace_id] - 1
            if remaining:
                _ACTIVE_WORKSPACE_MUTATIONS[workspace_id] = remaining
            else:
                del _ACTIVE_WORKSPACE_MUTATIONS[workspace_id]
            if name and not nested:
                _ACTIVE_WORKSPACE_NAMES.discard(name)
            _GATE_CONDITION.notify_all()


def workspace_generation(workspace_id):
    with _GATE_CONDITION:
        return _WORKSPACE_GENERATIONS.get(workspace_id, 0)


def assert_fresh_workspace(value):
    with _GATE_CONDITION:
        if getattr(value, '_migration_generation', 0) != _WORKSPACE_GENERATIONS.get(value.id, 0):
            raise MigrationConflict(f'Workspace {value.id} was replaced by an online migration; reload')


def assert_workspace_name_available(name, workspace_id):
    with _GATE_CONDITION:
        candidates = list(workspace._cache.values())
        if _PUBLISHED_READ_VIEW is not None:
            candidates.extend(_PUBLISHED_READ_VIEW['workspaces'].values())
        if any(item.id != workspace_id and item.name == name for item in candidates):
            raise ValueError('Workspace name already exists')


def publish_unrelated_workspace(value):
    """Publish an independent Workspace change without changing pinned views."""
    global _PUBLISHED_READ_VIEW, _PUBLISHED_WORKSPACE_VIEWS
    with _GATE_CONDITION:
        workspace._cache[value.id] = value
        if _GATE_WRITER is None or _PUBLISHED_READ_VIEW is None:
            return
        previous = _PUBLISHED_READ_VIEW
        views = dict(previous['workspace_views'])
        entry = copy.deepcopy(views.get(value.id, {'sessionIds': [], 'sessionCount': 0}))
        entry.update({'id': value.id, 'name': value.name, 'order': value.order,
                      'dirs': list(value.dirs), 'createdAt': value.created_at, 'updatedAt': value.updated_at})
        views[value.id] = entry
        workspaces = dict(previous['workspaces'])
        workspaces[value.id] = copy.copy(value)
        _PUBLISHED_READ_VIEW = {**previous, 'workspace_views': views, 'workspaces': workspaces}
        _PUBLISHED_WORKSPACE_VIEWS = views


def assert_pins_write_allowed():
    with _GATE_CONDITION:
        if _ADMIT_ACTIVE and _GATE_WRITER != threading.get_ident():
            raise MigrationConflict("Pinned Session order is being transferred; retry")


@contextmanager
def session_access(session_id):
    """Allow a cached unrelated Session through while transfer I/O runs."""
    with _GATE_CONDITION:
        unrelated = (_GATE_WRITER is not None and session_id not in _BLOCKED_SESSIONS
                     and not _GATE_FAILURE and
                     (session_id in session._cache or session_id in _PUBLISHED_SESSION_IDS))
    if unrelated:
        yield
    else:
        with migration_read():
            yield


def published_workspace_members(workspace_id):
    """Read a loaded unrelated Workspace from the published cache during I/O.

    Return None if this narrow fast path is unavailable. No filesystem access
    or waiting occurs while holding the coordination condition.
    """
    view = current_read_view()
    if view is not None:
        item = view['workspace_views'].get(workspace_id)
        return list(item['sessionIds']) if item is not None else None
    with _GATE_CONDITION:
        if _GATE_WRITER is not None and not _GATE_FAILURE and _PUBLISHED_WORKSPACE_VIEWS is not None:
            view = _PUBLISHED_WORKSPACE_VIEWS.get(workspace_id)
            return list(view['sessionIds']) if view is not None else None
        if (_GATE_WRITER is None or _GATE_FAILURE or not session._all_loaded
                or workspace_id in _BLOCKED_WORKSPACES):
            return None
        by_id = dict(session._cache)
        members = []
        for row in by_id.values():
            current, seen = row, set()
            while current.managed_by and current.id not in seen:
                seen.add(current.id)
                current = by_id.get(current.managed_by)
                if current is None:
                    break
            if current is not None and workspace_id in current.workspace_ids:
                members.append(row.id)
        return members


def published_workspace_view(workspace_id=None):
    """Return a transfer-scoped published projection, if one is active."""
    pinned = current_read_view()
    if pinned is not None:
        views = pinned['workspace_views']
        return copy.deepcopy(list(views.values()) if workspace_id is None else views.get(workspace_id))
    with _GATE_CONDITION:
        if _GATE_WRITER is None or _GATE_FAILURE or _PUBLISHED_WORKSPACE_VIEWS is None:
            return None
        if workspace_id is None:
            return [copy.deepcopy(view) for view in _PUBLISHED_WORKSPACE_VIEWS.values()]
        view = _PUBLISHED_WORKSPACE_VIEWS.get(workspace_id)
        return copy.deepcopy(view) if view is not None else None


def _capture_workspace_views():
    """Capture one published relationship projection before any transfer writes."""
    members = {}
    for item in session.list_all(load_history=False):
        for wid in session.effective_workspace_ids(item):
            members.setdefault(wid, []).append(item.id)
    return {w.id: {'id': w.id, 'name': w.name, 'order': w.order,
                   'dirs': list(w.dirs), 'createdAt': w.created_at,
                   'updatedAt': w.updated_at, 'sessionCount': len(members.get(w.id, [])),
                   'sessionIds': members.get(w.id, [])}
            for w in workspace.list_all()}


@contextmanager
def published_read_view():
    """Pin the published metadata generation for one read-only request."""
    with _GATE_CONDITION:
        holder = {'view': None if _GATE_FAILURE else _PUBLISHED_READ_VIEW}
        _ACTIVE_READ_VIEWS[id(holder)] = holder
    token = _READ_VIEW.set(holder)
    try:
        yield
    finally:
        _READ_VIEW.reset(token)
        with _GATE_CONDITION:
            _ACTIVE_READ_VIEWS.pop(id(holder), None)


def current_read_view():
    holder = _READ_VIEW.get()
    return holder['view'] if holder is not None else None


def wait_for_published_read_view():
    """Wait for the short capture boundary, never for transfer disk writes."""
    with _GATE_CONDITION:
        while _GATE_WRITER is not None and _PUBLISHED_READ_VIEW is None and not _GATE_FAILURE:
            _GATE_CONDITION.wait()


def published_read_view_pending():
    with _GATE_CONDITION:
        return _GATE_WRITER is not None and _PUBLISHED_READ_VIEW is None and not _GATE_FAILURE


def _capture_read_view(workspace_views, affected):
    # Capture only affected Session metadata; unrelated objects retain their
    # ordinary live identity. History stays attached to the original object.
    fields = ('name', 'adapter', 'model', 'permission_mode', 'pan_access',
              'adapter_config', 'character_id', 'session_template', 'migration_overrides',
              'original_prompt', 'handoff_prompt', 'frozen_system_prompt', 'workdir',
              'workspace_ids', 'managed', 'managed_by', 'readonly_session',
              'behavior_override', 'notification_settings', 'unread_recording_override',
              'report_subscriptions', 'order', 'summary_projection')
    rows = {}
    for sid, live in session._cache.items():
        if sid not in affected:
            rows[sid] = live
            continue
        clone = copy.copy(live)
        for key in fields:
            if hasattr(live, key):
                object.__setattr__(clone, key, copy.deepcopy(getattr(live, key)))
        clone._transfer_history_source = live
        rows[sid] = clone
    return {'sessions': rows, 'workspace_views': workspace_views,
            'workspaces': {wid: copy.copy(obj) for wid, obj in workspace._cache.items()},
            'pins': copy.deepcopy(_FROZEN_PINS)}


def publish_transfer_read_view(affected):
    global _PUBLISHED_WORKSPACE_VIEWS, _PUBLISHED_SESSION_IDS, _PUBLISHED_READ_VIEW
    views = _capture_workspace_views()
    read_view = _capture_read_view(views, affected)
    with _GATE_CONDITION:
        _PUBLISHED_WORKSPACE_VIEWS = views
        _PUBLISHED_SESSION_IDS = frozenset(session._cache)
        _PUBLISHED_READ_VIEW = read_view
        for holder in _ACTIVE_READ_VIEWS.values():
            if holder['view'] is None:
                holder['view'] = read_view
        _GATE_CONDITION.notify_all()


def published_pins():
    view = current_read_view()
    if view is not None:
        return copy.deepcopy(view['pins'])
    with _GATE_CONDITION:
        if _GATE_WRITER is not None and _GATE_WRITER != threading.get_ident() and _FROZEN_PINS is not None:
            return copy.deepcopy(_FROZEN_PINS)
        return None


def session_generation(session_id: str) -> int:
    with _GATE_CONDITION:
        return _SESSION_GENERATIONS.get(session_id, 0)


def assert_fresh_session(value) -> None:
    with _GATE_CONDITION:
        if getattr(value, '_migration_generation', 0) != _SESSION_GENERATIONS.get(value.id, 0):
            raise MigrationConflict(f"Session {value.id} was replaced by an online migration; reload")


def _advance_generations(ids):
    with _GATE_CONDITION:
        for sid in ids:
            _SESSION_GENERATIONS[sid] = _SESSION_GENERATIONS.get(sid, 0) + 1


def _publish_cache_invalidation(ids, workspace_ids, replacements=None):
    # Do not discard unrelated live objects while their normal saves continue.
    with _GATE_CONDITION:
        for sid in ids:
            live = session._cache.get(sid)
            replacement = (replacements or {}).get(sid)
            if replacement is None:
                session._cache.pop(sid, None)
                continue
            if live is not None:
                # History is outside the migration package. Retain the live
                # history handle and its write cursor, including unsaved rows.
                for field in ('history', '_history_loaded', '_hist_persisted',
                              '_history_tail', 'history_epoch', 'history_revision',
                              'summary_projection', '_summary_projection_complete',
                              '_summary_history_index', '_summary_meta_sig'):
                    if hasattr(live, field):
                        setattr(replacement, field, getattr(live, field))
            replacement._migration_generation = _SESSION_GENERATIONS.get(sid, 0)
            session._cache[sid] = replacement
        for wid in workspace_ids:
            _WORKSPACE_GENERATIONS[wid] = _WORKSPACE_GENERATIONS.get(wid, 0) + 1
            workspace._cache.pop(wid, None)
        session._all_loaded = False
        workspace._loaded = False
        session._PIN_STATE_CACHE = None
        session._PIN_STATE_CACHE_STAMP = None


def _session_replacements(records):
    replacements = {}
    for path, _old, new in records:
        if path.parent == session.SESSION_DIR and SESSION_ID.fullmatch(path.stem) and new is not None:
            replacements[path.stem] = session._from_data_without_history(path.stem, json.loads(new))
    return replacements


@contextmanager
def commit_admission(ids, workspace_id, reserved_names=(), workspace_name=None):
    global _ADMIT_ACTIVE, _FROZEN_PINS
    with _GATE_CONDITION:
        while _ADMIT_ACTIVE:
            _GATE_CONDITION.wait()
        if _GATE_FAILURE:
            raise MigrationConflict("Transfer recovery is required")
        _ADMIT_ACTIVE = True
        _BLOCKED_SESSIONS.update(ids)
        _BLOCKED_WORKSPACES.add(workspace_id)
        _RESERVED_SESSION_NAMES.update(reserved_names)
        if workspace_name:
            _RESERVED_WORKSPACE_NAMES.add(workspace_name)
    try:
        with _GATE_CONDITION:
            while (any(_ACTIVE_SESSION_MUTATIONS.get(sid, 0) for sid in ids)
                   or _ACTIVE_SESSION_NAMES.intersection(_RESERVED_SESSION_NAMES)
                   or _ACTIVE_WORKSPACE_MUTATIONS.get(workspace_id, 0)
                   or _ACTIVE_WORKSPACE_NAMES.intersection(_RESERVED_WORKSPACE_NAMES)):
                _GATE_CONDITION.wait()
        wait_session_saves(ids)
        # Pin writes are already blocked by admission. Snapshot once before
        # the writer section so unrelated responses can keep the published view.
        _FROZEN_PINS = session.session_pin_state()
        yield
    finally:
        with _GATE_CONDITION:
            _BLOCKED_SESSIONS.difference_update(ids)
            _BLOCKED_WORKSPACES.discard(workspace_id)
            _RESERVED_SESSION_NAMES.clear()
            _RESERVED_WORKSPACE_NAMES.clear()
            _ADMIT_ACTIVE = False
            _FROZEN_PINS = None
            _GATE_CONDITION.notify_all()


def wait_session_saves(session_ids: set[str], timeout: float = 10.0) -> None:
    """Drain existing per-Session tickets before taking the writer gate."""
    deadline = time.monotonic() + timeout
    states = getattr(session, "_SAVE_STATES", {})
    for sid in session_ids:
        state = states.get(sid)
        if state is None:
            continue
        with state.condition:
            while state.pending or state.active or state.async_jobs:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise MigrationConflict(f"Session {sid} persistence did not drain")
                state.condition.wait(remaining)


def _atomic_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + f".{secrets.token_hex(6)}.tmp")
    try:
        with temporary.open("w", encoding="utf-8") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return copy.deepcopy(default)


def _encode_bytes(value: bytes | None) -> str | None:
    return None if value is None else base64.b64encode(value).decode("ascii")


def _decode_bytes(value: str | None) -> bytes | None:
    return None if value is None else base64.b64decode(value.encode("ascii"), validate=True)


def _file_bytes(path: Path) -> bytes | None:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def _write_bytes(path: Path, value: bytes | None) -> None:
    if value is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + f".{secrets.token_hex(6)}.tmp")
    try:
        with temporary.open("wb") as handle:
            handle.write(value)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def issue(code, path, message, **extra):
    return {"code": code, "path": path, "message": message, **extra}


def _declared(adapter, name):
    value = inspect.getattr_static(adapter, name, None)
    return None if isinstance(value, property) or callable(value) else value


def _cached_model_values(adapter):
    values = _declared(adapter, "_cached_models")
    if values is None:
        return _declared(adapter, "supported_models")
    stamp = _declared(adapter, "_models_cached_at")
    if stamp is None:
        stamp = _declared(adapter, "_cached_models_ts")
    ttl = _declared(adapter, "_MODELS_TTL_SEC")
    if ttl is None:
        module = sys.modules.get(type(adapter).__module__)
        ttl = vars(module).get("_MODEL_CACHE_TTL") if module else None
    if type(ttl) not in (int, float) or ttl <= 0:
        return None
    if type(ttl) in (int, float) and ttl > 0:
        if type(stamp) not in (int, float) or stamp <= 0 or not 0 <= time.monotonic() - stamp < ttl:
            return None
    return values


def _directory_issue(value, path):
    candidate = Path(value)
    if not candidate.is_absolute():
        return issue("directory_unavailable", path, "Original directory is not absolute")
    try:
        info = candidate.stat()
    except FileNotFoundError:
        return issue("directory_unavailable", path, "Original directory does not exist")
    except ValueError:
        return issue("directory_unavailable", path, "Original directory path is invalid")
    except OSError:
        return issue("directory_unknown", path, "Original directory cannot be inspected")
    if not stat.S_ISDIR(info.st_mode):
        return issue("directory_unavailable", path, "Original path is not a directory")
    return None


def _object(value, allowed, required, path, errors):
    if not isinstance(value, dict):
        errors.append(issue("type", path, "Expected object")); return False
    for key in sorted(set(value) - allowed):
        errors.append(issue("unknown_field", f"{path}.{key}", "Unknown field"))
    for key in sorted(required - set(value)):
        errors.append(issue("missing_field", f"{path}.{key}", "Required field"))
    return True


def _string(value, path, errors, nullable=False, nonempty=False):
    if value is None and nullable:
        return
    if not isinstance(value, str) or (nonempty and not value.strip()):
        errors.append(issue("type", path, "Expected " + ("nonempty " if nonempty else "") + "string"))


def _id(value, pattern, path, errors):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        errors.append(issue("invalid_id", path, "Invalid identifier"))


def _ids(value, path, errors):
    if not isinstance(value, list):
        errors.append(issue("type", path, "Expected array")); return
    for i, item in enumerate(value): _id(item, SESSION_ID, f"{path}[{i}]", errors)
    if all(isinstance(x, str) for x in value) and len(value) != len(set(value)):
        errors.append(issue("duplicate", path, "Duplicate identifiers"))


def validate_package(raw, *, allow_external=False):
    errors = []
    if not isinstance(raw, dict):
        return None, [issue("type", "$", "Expected object")]
    version = raw.get("schemaVersion")
    if type(version) is not int:
        return None, errors + [issue("unsupported_version", "$.schemaVersion", "Invalid package version")]
    if version != VERSION:
        entry = CONVERTERS.get(version)
        if entry is None:
            return None, errors + [issue("unsupported_version", "$.schemaVersion", "No registered package schema for this version")]
        validate_old, convert = entry
        old_errors = validate_old(raw)
        if old_errors:
            return None, errors + old_errors
        return validate_package(convert(copy.deepcopy(raw)), allow_external=allow_external)
    _object(raw, {"schemaVersion", "workspace", "sessions", "edges", "pinned"},
            {"schemaVersion", "workspace", "sessions", "edges", "pinned"}, "$", errors)
    w = raw.get("workspace")
    if _object(w, {"id", "name", "dirs", "order"}, {"id", "name", "dirs", "order"}, "$.workspace", errors):
        _id(w.get("id"), WORKSPACE_ID, "$.workspace.id", errors)
        _string(w.get("name"), "$.workspace.name", errors, nonempty=True)
        if isinstance(w.get("name"), str) and len(w["name"].strip()) > 128: errors.append(issue("invalid_name", "$.workspace.name", "Name too long"))
        dirs = w.get("dirs")
        if not isinstance(dirs, list): errors.append(issue("type", "$.workspace.dirs", "Expected array"))
        else:
            for i, d in enumerate(dirs): _string(d, f"$.workspace.dirs[{i}]", errors, nonempty=True)
            if all(isinstance(d, str) for d in dirs) and len(set(dirs)) != len(dirs): errors.append(issue("duplicate", "$.workspace.dirs", "Duplicate directories"))
        if w.get("order") is not None and type(w.get("order")) is not int: errors.append(issue("type", "$.workspace.order", "Expected integer or null"))
    rows = raw.get("sessions")
    if not isinstance(rows, list): errors.append(issue("type", "$.sessions", "Expected array")); rows = []
    identifiers = []
    for i, row in enumerate(rows):
        p = f"$.sessions[{i}]"
        if not _object(row, SESSION_KEYS, SESSION_KEYS, p, errors): continue
        _id(row.get("id"), SESSION_ID, p + ".id", errors)
        if isinstance(row.get("id"), str): identifiers.append(row["id"])
        for key in ("name", "adapter", "workdir"): _string(row.get(key), p + "." + key, errors, nonempty=True)
        if isinstance(row.get("name"), str) and (len(row["name"]) > 64 or not re.fullmatch(r"\S+", row["name"])): errors.append(issue("invalid_name", p + ".name", "Invalid Session name"))
        for key in ("model", "permission_mode", "session_template", "original_prompt", "handoff_prompt"): _string(row.get(key), p + "." + key, errors, nullable=True)
        character = row.get("character_id")
        if character is not None and (not isinstance(character, str) or not re.fullmatch(r"char_[0-9a-f]{16}|default", character)):
            errors.append(issue("invalid_id", p + ".character_id", "Invalid character ID"))
        frozen = row.get("frozen_system_prompt")
        if frozen is not None and _object(frozen, {"value"}, {"value"}, p + ".frozen_system_prompt", errors):
            _string(frozen.get("value"), p + ".frozen_system_prompt.value", errors, nullable=True)
        if type(row.get("readonly_session")) is not bool: errors.append(issue("type", p + ".readonly_session", "Expected boolean"))
        pa = row.get("pan_access")
        if _object(pa, ACCESS_KEYS, set(), p + ".pan_access", errors):
            for k, v in pa.items():
                if type(v) is not bool: errors.append(issue("type", p + ".pan_access." + k, "Expected boolean"))
        ac = row.get("adapter_config")
        if _object(ac, CONFIG_KEYS, set(), p + ".adapter_config", errors):
            for k, v in ac.items():
                if k not in CONFIG_KEYS:
                    continue
                valid = (type(v) is bool if k in {"always_thinking_enabled", "native_control", "native_passthrough"} else
                         (v is None or type(v) is int and v > 0) if k in {"max_thinking_tokens", "model_context_window", "model_auto_compact_token_limit"} else isinstance(v, str))
                if not valid: errors.append(issue("type", p + ".adapter_config." + k, "Invalid setting type"))
        b = row.get("behavior_override")
        if b is not None and _object(b, {"auto_lock_illegal_queue"}, set(), p + ".behavior_override", errors):
            for k, v in b.items():
                if type(v) is not bool: errors.append(issue("type", p + ".behavior_override." + k, "Expected boolean"))
        notifications = row.get("notification_settings")
        if _object(notifications, {"browser", "system"}, {"browser", "system"}, p + ".notification_settings", errors):
            for k, v in notifications.items():
                if type(v) is not bool: errors.append(issue("type", p + ".notification_settings." + k, "Expected boolean"))
        if row.get("unread_recording_override") not in (None, "record"):
            errors.append(issue("type", p + ".unread_recording_override", "Invalid unread recording override"))
        overrides = row.get("dependency_overrides")
        if _object(overrides, {"disabled_model", "disabled_template", "disabled_plugins"}, set(), p + ".dependency_overrides", errors):
            for key in ("disabled_model", "disabled_template"):
                if key in overrides and type(overrides[key]) is not bool:
                    errors.append(issue("type", p + ".dependency_overrides." + key, "Expected boolean"))
            if "disabled_plugins" in overrides:
                plugins = overrides["disabled_plugins"]
                if (not isinstance(plugins, list)
                        or any(not isinstance(item, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", item) for item in plugins)
                        or len(plugins) != len(set(plugins))):
                    errors.append(issue("type", p + ".dependency_overrides.disabled_plugins", "Expected unique plugin identifiers"))
        bindings = row.get("plugin_bindings")
        if bindings is not None:
            if not isinstance(bindings, list): errors.append(issue("type", p + ".plugin_bindings", "Expected array or null"))
            else:
                seen = set()
                for j, binding in enumerate(bindings):
                    bp = f"{p}.plugin_bindings[{j}]"
                    if not _object(binding, {"plugin_id", "enabled", "mode"}, {"plugin_id", "enabled", "mode"}, bp, errors): continue
                    _string(binding.get("plugin_id"), bp + ".plugin_id", errors, nonempty=True)
                    if isinstance(binding.get("plugin_id"), str) and not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", binding["plugin_id"]): errors.append(issue("invalid_id", bp + ".plugin_id", "Invalid plugin identifier"))
                    if type(binding.get("enabled")) is not bool: errors.append(issue("type", bp + ".enabled", "Expected boolean"))
                    if binding.get("mode") not in ("standalone", "pan_native", "gateway"): errors.append(issue("type", bp + ".mode", "Invalid plugin mode"))
                    pid = binding.get("plugin_id")
                    if isinstance(pid, str):
                        if pid in seen: errors.append(issue("duplicate", bp + ".plugin_id", "Duplicate plugin"))
                        seen.add(pid)
        _ids(row.get("report_subscriptions"), p + ".report_subscriptions", errors)
    if len(set(identifiers)) != len(identifiers): errors.append(issue("duplicate", "$.sessions", "Duplicate Session IDs"))
    ids = set(identifiers)
    edges = raw.get("edges")
    parents = {}
    if not isinstance(edges, list): errors.append(issue("type", "$.edges", "Expected array")); edges = []
    for i, edge in enumerate(edges):
        p = f"$.edges[{i}]"
        if not _object(edge, {"manager", "child"}, {"manager", "child"}, p, errors): continue
        for k in ("manager", "child"): _id(edge.get(k), SESSION_ID, p + "." + k, errors)
        parent, child = edge.get("manager"), edge.get("child")
        if not isinstance(parent, str) or not isinstance(child, str): continue
        if parent not in ids or child not in ids: errors.append(issue("orphan", p, "Edge references missing Session"))
        if child in parents: errors.append(issue("duplicate", p, "Session has multiple or duplicate managers"))
        parents[child] = parent
    for sid in ids:
        visited = set(); cur = sid
        while cur in parents:
            if cur in visited:
                errors.append(issue("cycle", "$.edges", f"Cycle involving {sid}")); break
            visited.add(cur); cur = parents[cur]
    for i, row in enumerate(rows):
        if isinstance(row, dict) and isinstance(row.get("report_subscriptions"), list):
            for j, ref in enumerate(row["report_subscriptions"]):
                if isinstance(ref, str) and ref not in ids and not allow_external: errors.append(issue("external_reference", f"$.sessions[{i}].report_subscriptions[{j}]", "Reference outside package"))
    _ids(raw.get("pinned"), "$.pinned", errors)
    if isinstance(raw.get("pinned"), list):
        for i, sid in enumerate(raw["pinned"]):
            if isinstance(sid, str) and sid not in ids: errors.append(issue("orphan", f"$.pinned[{i}]", "Pinned Session outside package"))
    return (copy.deepcopy(raw) if not errors else None), errors


def _config(s, plugin_fields):
    ac = s.adapter_config
    if "thinking" in ac and "always_thinking_enabled" in ac and ac["thinking"] != ac["always_thinking_enabled"]:
        raise ValueError("Conflicting thinking setting aliases")
    settings = {k: copy.deepcopy(ac[k]) for k in CONFIG_KEYS if k in ac}
    if "thinking" in ac and "always_thinking_enabled" not in settings:
        settings["always_thinking_enabled"] = ac["thinking"]
    return {"id": s.id, "name": s.name, "adapter": s.adapter, "model": s.model,
            "permission_mode": s.permission_mode, "workdir": s.workdir,
            "session_template": s.session_template, "character_id": s.character_id, "original_prompt": s.original_prompt,
            "handoff_prompt": s.handoff_prompt, "frozen_system_prompt": copy.deepcopy(s.frozen_system_prompt),
            "pan_access": copy.deepcopy(s.pan_access),
            "adapter_config": settings,
            "plugin_bindings": copy.deepcopy(plugin_fields(s)), "readonly_session": s.readonly_session,
            "behavior_override": copy.deepcopy(s.behavior_override),
            "notification_settings": copy.deepcopy(s.notification_settings),
            "unread_recording_override": s.unread_recording_override,
            "dependency_overrides": copy.deepcopy(getattr(s, "migration_overrides", {}) or {}),
            "report_subscriptions": sorted(s.report_subscriptions)}


def export_package(workspace_id, plugin_fields, omit_external=False):
    w = workspace.get(workspace_id)
    if w is None: return {"ok": False, "issues": [issue("not_found", "workspace", "Workspace not found")]}
    all_rows = session.list_all(load_history=False); by_id = {s.id: s for s in all_rows}
    roots = [s for s in all_rows if not s.managed_by and workspace_id in s.workspace_ids]
    selected = {}; errors = []; edges = []
    def visit(s, active):
        if s.id in active or s.id in selected:
            errors.append(issue("invalid_graph", f"sessions.{s.id}", "Cycle or duplicate management")); return
        selected[s.id] = s; active = active | {s.id}
        for child_id in s.managed:
            child = by_id.get(child_id)
            if child is None or child.managed_by != s.id:
                errors.append(issue("invalid_graph", f"sessions.{s.id}.managed", f"Invalid child {child_id}")); continue
            edges.append({"manager": s.id, "child": child_id}); visit(child, active)
    for root in roots: visit(root, set())
    for s in all_rows:
        if s.managed_by in selected and (s.id not in selected or s.id not in selected[s.managed_by].managed):
            errors.append(issue("invalid_graph", f"sessions.{s.id}.managed_by", "Inconsistent backlink"))
        if s.id not in selected and any(child in selected for child in s.managed):
            errors.append(issue("invalid_graph", f"sessions.{s.id}.managed", "External manager references selected Session"))
        if s.id not in selected:
            for target in s.report_subscriptions & selected.keys(): errors.append(issue("external_reference", f"sessions.{s.id}.report_subscriptions", f"External subscriber refers to {target}"))
    rows = []
    for s in all_rows:
        if s.id not in selected: continue
        try: row = _config(s, plugin_fields)
        except (ValueError, KeyError, TypeError) as exc:
            errors.append(issue("unrepresentable_config", f"sessions.{s.id}", str(exc))); continue
        outside = sorted(set(row["report_subscriptions"]) - selected.keys())
        for ref in outside: errors.append(issue("external_reference", f"sessions.{s.id}.report_subscriptions", f"External reference {ref}"))
        if omit_external: row["report_subscriptions"] = [x for x in row["report_subscriptions"] if x in selected]
        rows.append(row)
    if errors and (not omit_external or any(e["code"] != "external_reference" for e in errors)):
        return {"ok": False, "issues": errors}
    package = {"schemaVersion": VERSION, "workspace": {"id": w.id, "name": w.name, "dirs": list(w.dirs), "order": w.order},
               "sessions": rows, "edges": edges,
               "pinned": [sid for sid in session.session_pin_state()["sessionIds"] if sid in selected]}
    _, invalid = validate_package(package)
    return {"ok": not invalid, "package": package if not invalid else None, "issues": errors + invalid}


def preflight(raw, *, plugin_fields, plugin_check, template_check, choices=None, residual_check=None, character_check=None,
              workspace_name_check=None, session_name_check=None, commit_mode=False):
    """Return a non-authoritative plan and every discoverable problem, without writes."""
    package, errors = validate_package(raw, allow_external=True)
    if package is None: return {"ok": False, "preflightReady": False, "canCommit": False, "issues": errors, "plan": None}
    choices = {} if choices is None else choices
    if not isinstance(choices, dict) or set(choices) - {"conflict", "dependencies", "omitExternalReferences", "names"}:
        return {"ok": False, "preflightReady": False, "canCommit": False, "issues": [issue("invalid_choices", "$.choices", "Unknown choices")], "plan": None}
    conflict = choices.get("conflict", "preserve")
    dependencies = choices.get("dependencies", {})
    omit_external = choices.get("omitExternalReferences", False)
    if conflict not in ("preserve", "overwrite", "new_ids", "cancel") or not isinstance(dependencies, dict) or type(omit_external) is not bool:
        return {"ok": False, "preflightReady": False, "canCommit": False, "issues": [issue("invalid_choices", "$.choices", "Invalid choices")], "plan": None}
    if conflict == "cancel": return {"ok": False, "preflightReady": False, "canCommit": False, "issues": [issue("cancelled", "$.choices.conflict", "Cancelled")], "plan": None}
    w = package["workspace"]; rows = package["sessions"]
    ids = {r["id"] for r in rows}; all_sessions = session.list_all(load_history=False)
    names = choices.get("names", {})
    if not isinstance(names, dict) or set(names) - {"workspace", "sessions"} or ("names" in choices and conflict != "new_ids"):
        return {"ok": False, "preflightReady": False, "canCommit": False, "issues": [issue("invalid_choices", "$.choices.names", "Names are only supported for new_ids; unknown fields are not allowed")], "plan": None}
    chosen_sessions = names.get("sessions", {})
    if not isinstance(chosen_sessions, dict):
        return {"ok": False, "preflightReady": False, "canCommit": False, "issues": [issue("invalid_choices", "$.choices.names.sessions", "Expected object keyed by package Session ID")], "plan": None}
    for sid in chosen_sessions:
        if sid not in ids:
            errors.append(issue("invalid_choice", f"$.choices.names.sessions.{sid}", "Session ID is not in this package"))
    if "workspace" in names:
        value = names["workspace"]
        invalid = workspace_name_check(value) if workspace_name_check else (
            "Invalid workspace name" if not isinstance(value, str) or not value.strip() or len(value.strip()) > 128 else None)
        if invalid:
            errors.append(issue("invalid_name", "$.choices.names.workspace", invalid))
        else:
            w["name"] = value.strip()
    for row in rows:
        sid = row["id"]
        if sid not in chosen_sessions:
            continue
        value = chosen_sessions[sid]
        if not isinstance(value, str) or not value or len(value) > 64 or not re.fullmatch(r"\S+", value):
            errors.append(issue("invalid_name", f"$.choices.names.sessions.{sid}", "Invalid Session name"))
            continue
        # The HTTP path reuses the existing domain check, including its
        # unique-name rule. Occupancy is reported below with the object ID.
        if session_name_check:
            invalid = session_name_check(value)
            if invalid and not any(existing.name == value for existing in all_sessions):
                errors.append(issue("invalid_name", f"$.choices.names.sessions.{sid}", invalid))
                continue
        row["name"] = value
    for i, row in enumerate(rows):
        for j, ref in enumerate(row["report_subscriptions"]):
            if ref not in ids:
                errors.append(issue("external_reference", f"$.sessions[{i}].report_subscriptions[{j}]", "Reference outside package", reference=ref, resolved=omit_external))
        if omit_external:
            row["report_subscriptions"] = [ref for ref in row["report_subscriptions"] if ref in ids]
    by_id = {s.id: s for s in all_sessions}; existing = workspace.get(w["id"])
    if conflict == "new_ids" and existing and not dependencies:
        current_source = export_package(w["id"], plugin_fields)
        if not current_source.get("ok"):
            errors.append(issue("source_state_unknown", "$.workspace.id", "Current source workspace cannot be revalidated"))
        else:
            current_named, _ = _apply_name_choices(current_source["package"], choices)
            if current_named != package:
                errors.append(issue("source_changed", "$.workspace.id", "Source workspace changed after package capture"))
    allowed_actions = {"disable", "remove"}
    valid_choice_keys = set()
    for i, d in enumerate(w["dirs"]):
        failure = _directory_issue(d, f"$.workspace.dirs[{i}]")
        if failure: errors.append(failure)
    for i, row in enumerate(rows):
        p = f"$.sessions[{i}]"; sid = row["id"]
        failure = _directory_issue(row["workdir"], p + ".workdir")
        if failure: errors.append(failure)
        try: adapter = resolve_adapter(row["adapter"])
        except (ValueError, KeyError) as exc:
            adapter = None; errors.append(issue("adapter_unavailable", p + ".adapter", str(exc)))
        if adapter:
            if row["permission_mode"]:
                modes = _declared(adapter, "permission_modes")
                if not isinstance(modes, (list, tuple)):
                    errors.append(issue("permission_unknown", p + ".permission_mode", "Permission modes cannot be verified without discovery"))
                elif modes and row["permission_mode"] not in [m.get("value") for m in modes if isinstance(m, dict)]:
                    errors.append(issue("permission_unavailable", p + ".permission_mode", "Permission mode is not declared"))
            if row["model"]:
                key = sid + ":model"; valid_choice_keys.add(key)
                models = _cached_model_values(adapter)
                if not isinstance(models, (list, tuple)) or not models:
                    errors.append(issue("model_unknown", p + ".model", "Model catalog is unavailable without discovery"))
                elif row["model"] not in models:
                    action = dependencies.get(key)
                    errors.append(issue("model_unavailable", p + ".model", "Model is absent from cached catalog", choice=action, resolved=isinstance(action, str) and action in allowed_actions))
            settings = {"always_thinking_enabled": "alwaysThinkingEnabled", "effort": "effort",
                        "max_thinking_tokens": "maxThinkingTokens", "output_mode": "outputMode",
                        "model_context_window": "modelContextWindow", "model_auto_compact_token_limit": "modelAutoCompactTokenLimit"}
            for native_key, api_key in settings.items():
                if native_key not in row["adapter_config"]:
                    continue
                value = row["adapter_config"][native_key]
                if value in (None, "", False):
                    continue
                declared = _declared(adapter, "supported_settings")
                capability = "thinking" if native_key == "always_thinking_enabled" else api_key
                if isinstance(declared, (list, tuple, set)) and capability not in declared:
                    errors.append(issue("setting_unavailable", p + ".adapter_config." + native_key, "Setting not supported"))
                if native_key == "effort":
                    per_model = _declared(adapter, "model_efforts")
                    if per_model is None and isinstance(inspect.getattr_static(adapter, "model_efforts", None), property):
                        errors.append(issue("setting_unknown", p + ".adapter_config.effort", "Model effort cannot be verified without discovery"))
                    else:
                        levels = per_model.get(row["model"]) if isinstance(per_model, dict) else None
                        levels = levels or _declared(adapter, "effort_values")
                        if isinstance(levels, (list, tuple)) and value not in levels:
                            errors.append(issue("setting_unavailable", p + ".adapter_config.effort", "Effort not supported"))
                if native_key == "output_mode":
                    modes = _declared(adapter, "execution_modes")
                    if not isinstance(modes, (list, tuple)):
                        errors.append(issue("setting_unknown", p + ".adapter_config.output_mode", "Execution modes unavailable"))
                    elif value not in modes:
                        errors.append(issue("setting_unavailable", p + ".adapter_config.output_mode", "Execution mode not supported"))
        if row["session_template"]:
            key = sid + ":template"; valid_choice_keys.add(key)
            try: template_check(row["session_template"])
            except DependencyUnknown as exc:
                errors.append(issue("template_unknown", p + ".session_template", str(exc)))
            except (ValueError, OSError) as exc:
                action = dependencies.get(key)
                errors.append(issue("template_unavailable", p + ".session_template", str(exc), choice=action, resolved=isinstance(action, str) and action in allowed_actions))
        if row["character_id"]:
            try:
                if character_check is None or not character_check(row["character_id"]):
                    raise ValueError("Character binding cannot be resolved on target")
            except DependencyUnknown:
                errors.append(issue("character_unknown", p + ".character_id", "Character catalog cannot be verified"))
            except (ValueError, OSError):
                errors.append(issue("character_unavailable", p + ".character_id", "Character binding cannot be resolved on target"))
        for j, binding in enumerate(row["plugin_bindings"] or []):
            key = sid + ":plugin:" + binding["plugin_id"]; valid_choice_keys.add(key)
            try: plugin_check(binding)
            except DependencyUnknown as exc:
                errors.append(issue("plugin_unknown", f"{p}.plugin_bindings[{j}]", str(exc)))
            except (ValueError, KeyError, OSError) as exc:
                action = dependencies.get(key)
                errors.append(issue("plugin_unavailable", f"{p}.plugin_bindings[{j}]", str(exc), choice=action, resolved=isinstance(action, str) and action in allowed_actions))
        for other in all_sessions:
            if (other.id != sid or conflict == "new_ids") and other.name == row["name"]:
                errors.append(issue("name_conflict", p + ".name", "Session name is already used", existingId=other.id))
        if sid not in by_id and conflict != "new_ids":
            hist = session._history_path(sid)
            if hist.exists(): errors.append(issue("orphan_history", p + ".id", "History exists without Session"))
            if worker.find_worker_by_session(sid): errors.append(issue("orphan_worker", p + ".id", "Worker exists without Session"))
            # Runtime sidecars are deliberately not assumed safe to attach.
            root = session.SESSION_DIR.parent
            for sidecar in (root / "session-drafts" / (sid + ".json"), root / "session-bookmarks" / (sid + ".json"),
                            root / "mcp-configs" / (sid + ".mcp.json"), root / "kimi-homes" / sid,
                            root / "rewind" / sid, root / "attachments" / sid):
                if sidecar.exists() or sidecar.is_symlink(): errors.append(issue("orphan_data", p + ".id", "Session sidecar exists without Session", location=sidecar.parent.name))
            if sid in session.session_pin_state()["sessionIds"]:
                errors.append(issue("orphan_data", p + ".id", "Pin exists without Session", location="pins"))
            for other in all_sessions:
                refs = set(other.managed) | set(other.report_subscriptions) | ({other.managed_by} if other.managed_by else set())
                if sid in refs:
                    errors.append(issue("orphan_reference", p + ".id", "Existing Session references missing ID", existingId=other.id))
            if residual_check is not None:
                try:
                    reason = residual_check(sid)
                except (OSError, ValueError, TypeError):
                    reason = "residual_state_unknown"
                if reason:
                    errors.append(issue("runtime_residue", p + ".id", "Existing runtime references or unknown state", reason=reason))
    for key, value in dependencies.items():
        if key not in valid_choice_keys or not isinstance(value, str) or value not in allowed_actions: errors.append(issue("invalid_choice", "$.choices.dependencies", f"Invalid dependency choice {key!r}"))
    _apply_dependency_choices(package, choices)
    for other in workspace.list_all():
        if (other.id != w["id"] or conflict == "new_ids") and other.name == w["name"]: errors.append(issue("name_conflict", "$.workspace.name", "Workspace name is already used", existingId=other.id))
    seen_names = set()
    for i, row in enumerate(rows):
        if row["name"] in seen_names:
            errors.append(issue("name_conflict", f"$.sessions[{i}].name", "Duplicate Session name in package"))
        seen_names.add(row["name"])
    target_ids = {s.id for s in all_sessions if w["id"] in session.effective_workspace_ids(s)} if existing else set()
    # Bind confirmation to the target's observed metadata as well as the
    # requested package and choices. The hash is opaque and is not a copy of
    # the target's prompts or other saved configuration in the response.
    current = export_package(w["id"], plugin_fields) if existing else None
    target_snapshot = {
        "workspace": current,
        "workspaceNames": sorted((item.id, item.name) for item in workspace.list_all()),
        "sessionIndex": sorted((item.id, item.name, item.managed_by,
                                sorted(item.managed), sorted(item.report_subscriptions))
                               for item in all_sessions),
        "pins": session.session_pin_state(),
    }
    fingerprint = hashlib.sha256(json.dumps(
        {"package": package, "choices": choices, "target": target_snapshot},
        sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ).encode()).hexdigest()
    if existing:
        if conflict == "preserve" and current.get("ok") and current["package"] == package:
            ready = not any(not x.get("resolved", False) for x in errors)
            return {"ok": True, "issues": errors, "plan": {"mode": "unchanged", "writes": False, "packageDigest": fingerprint},
                    "preflightReady": ready, "canCommit": bool(commit_mode and ready),
                    "coordinationIssues": []}
        differences = []
        for k in ("name", "dirs", "order"):
            if getattr(existing, k) != w[k]: differences.append(k)
        if current.get("ok"):
            for k in ("edges", "pinned", "sessions"):
                if current["package"][k] != package[k]: differences.append(k)
        else:
            errors.append(issue("target_graph_unavailable", "$.workspace.id", "Cannot validate existing workspace graph"))
        errors.append(issue("id_conflict", "$.workspace.id", "Workspace ID already exists", differences=differences, resolved=conflict in {"overwrite", "new_ids"}))
    for i, row in enumerate(rows):
        other = by_id.get(row["id"])
        if other:
            try:
                old = _config(other, plugin_fields)
                differences = sorted(k for k in SESSION_KEYS if old.get(k) != row.get(k))
            except (ValueError, KeyError, TypeError): differences = ["plugin_bindings"]
            if differences: errors.append(issue("id_conflict", f"$.sessions[{i}].id", "Session ID already exists", differences=differences, resolved=conflict in {"overwrite", "new_ids"}))
    if conflict == "overwrite":
        if not existing or target_ids != ids:
            errors.append(issue("overwrite_membership", "$.workspace.id", "Overwrite requires exactly the same workspace and Session set", missing=sorted(ids-target_ids), extra=sorted(target_ids-ids)))
        for sid in ids & by_id.keys():
            s = by_id[sid]
            if worker.find_worker_by_session(sid) or worker._native_handoff_blocked(s): errors.append(issue("worker_active", f"sessions.{sid}", "Worker remains registered or handoff is blocked"))
            if s.queue_pending: errors.append(issue("queue_pending", f"sessions.{sid}", "Session has pending queue"))
            if s.queue_edit_locks or s.usage_enrichment_pending or any(
                not isinstance(item, dict) or item.get("deliveryState") not in {"sent_to_cli", "deleted"}
                for item in s.queue_delivery_ledger.values()
            ):
                errors.append(issue("runtime_residue", f"sessions.{sid}", "Unresolved delivery or background state"))
            refs = set(s.managed) | set(s.report_subscriptions) | ({s.managed_by} if s.managed_by else set())
            if refs - ids: errors.append(issue("external_reference", f"sessions.{sid}", "Existing relationships leave workspace", references=sorted(refs-ids)))
        for s in all_sessions:
            if s.id not in ids and (set(s.managed) | set(s.report_subscriptions) | ({s.managed_by} if s.managed_by else set())) & ids:
                errors.append(issue("external_reference", f"sessions.{s.id}", "External Session references target batch"))
    elif conflict == "preserve" and (existing or ids & by_id.keys()):
        errors.append(issue("conflict_decision_required", "$.choices.conflict", "Choose whole-workspace overwrite, new IDs, or cancel"))
    coordination = [] if commit_mode else [
        issue("residual_scan_incomplete", "$.sessions", "Runtime and sidecar residuals are not fully verified"),
        issue("atomic_commit_unavailable", "$.workspace", "Atomic import and concurrency coordination are not implemented")]
    # New IDs are symbolic: preflight must not allocate or write persistent state.
    mapping = {sid: f"<new:{n}>" for n, sid in enumerate(sorted(ids))} if conflict == "new_ids" else {sid: sid for sid in sorted(ids)}
    mapping[w["id"]] = "<new:workspace>" if conflict == "new_ids" else w["id"]
    blocking = [e for e in errors if not e.get("resolved", False)]
    mapped_edges = [{"manager": mapping[e["manager"]], "child": mapping[e["child"]]} for e in package["edges"]]
    mapped_subscriptions = {mapping[row["id"]]: [mapping.get(ref, ref) for ref in row["report_subscriptions"]] for row in rows}
    inherited = [{"session": mapping[row["id"]], "field": key, "targetResolution": "unverified"}
                 for row in rows for key in ("model", "permission_mode", "session_template", "plugin_bindings")
                 if row[key] is None]
    effects = []
    for key, action in dependencies.items():
        if key not in valid_choice_keys or not isinstance(action, str) or action not in allowed_actions:
            continue
        sid, kind, *plugin = key.split(":")
        effect = {"session": mapping[sid], "dependency": kind, "action": action}
        if plugin: effect["pluginId"] = plugin[0]
        if action == "remove" and kind in {"model", "template"}:
            effect["inheritedTargetDefault"] = "unknown; resolve against target before import"
        effects.append(effect)
    ready = not blocking
    return {"ok": True, "preflightReady": ready, "canCommit": bool(commit_mode and ready),
            "issues": errors, "coordinationIssues": coordination,
            "plan": {"mode": conflict, "idMap": mapping, "packageDigest": fingerprint, "writes": False,
                     "finalNames": {mapping[w["id"]]: w["name"], **{mapping[row["id"]]: row["name"] for row in rows}},
                     "edges": mapped_edges, "reportSubscriptions": mapped_subscriptions,
                     "pinned": [mapping[sid] for sid in package["pinned"]],
                     "inheritedValues": inherited,
                     "requiresFreshPreflight": True, "dependencyChoices": copy.deepcopy(dependencies),
                     "dependencyEffects": effects}}


def _apply_name_choices(raw, choices):
    package, errors = validate_package(raw, allow_external=True)
    if package is None or not isinstance(choices, dict):
        return package, errors
    names = choices.get("names") or {}
    if isinstance(names, dict):
        if isinstance(names.get("workspace"), str):
            package["workspace"]["name"] = names["workspace"].strip()
        selected = names.get("sessions") or {}
        if isinstance(selected, dict):
            for row in package["sessions"]:
                if row["id"] in selected and isinstance(selected[row["id"]], str):
                    row["name"] = selected[row["id"]]
    return package, errors


def _apply_dependency_choices(package, choices):
    dependencies = choices.get("dependencies", {}) if isinstance(choices, dict) else {}
    rows = {row["id"]: row for row in package.get("sessions", [])}
    if not isinstance(dependencies, dict):
        return package
    for key, action in dependencies.items():
        parts = key.split(":", 2)
        if (len(parts) < 2 or parts[0] not in rows
                or not isinstance(action, str) or action not in {"disable", "remove"}):
            continue
        row = rows[parts[0]]
        overrides = row.setdefault("dependency_overrides", {})
        kind = parts[1]
        if kind == "model":
            if action == "disable":
                overrides["disabled_model"] = True
            else:
                row["model"] = None
                overrides["disabled_model"] = False
        elif kind == "template":
            if action == "disable":
                overrides["disabled_template"] = True
            else:
                row["session_template"] = None
                overrides["disabled_template"] = False
        elif kind == "plugin" and len(parts) == 3:
            plugin_id = parts[2]
            bindings = row.get("plugin_bindings") or []
            if action == "remove":
                row["plugin_bindings"] = [b for b in bindings if b.get("plugin_id") != plugin_id]
            else:
                for binding in bindings:
                    if binding.get("plugin_id") == plugin_id:
                        binding["enabled"] = False
                disabled = set(overrides.get("disabled_plugins") or [])
                disabled.add(plugin_id)
                overrides["disabled_plugins"] = sorted(disabled)
    return package


def _new_session_id(existing: set[str]) -> str:
    while True:
        value = "ses_" + secrets.token_hex(8)
        if value not in existing:
            existing.add(value)
            return value


def _new_workspace_id(existing: set[str]) -> str:
    while True:
        value = "ws_" + secrets.token_hex(8)
        if value not in existing:
            existing.add(value)
            return value


def _parent_map(package):
    return {edge["child"]: edge["manager"] for edge in package["edges"]}


def _children_map(package):
    result = {row["id"]: [] for row in package["sessions"]}
    for edge in package["edges"]:
        result[edge["manager"]].append(edge["child"])
    return result


def _apply_plugin_selection(config, selection):
    if selection is None:
        for key in ('plugin_bindings', 'plugin_config_version', 'mcp_servers'):
            config.pop(key, None)
    else:
        config['plugin_config_version'] = 2
        config['plugin_bindings'] = copy.deepcopy(selection)
        config['mcp_servers'] = []


def _session_metadata(row, mapping, package, *, existing=None, workspace_id=None):
    """Project only the package's metadata fields; history/runtime stay local."""
    parent = _parent_map(package).get(row["id"])
    children = _children_map(package).get(row["id"], [])
    if existing is None:
        value = session.Session(
            id=mapping[row["id"]], name=row["name"], adapter=row["adapter"],
            model=row["model"], permission_mode=row["permission_mode"],
            pan_access=copy.deepcopy(row["pan_access"]),
            adapter_config={}, character_id=row.get("character_id"),
            session_template=row["session_template"],
            migration_overrides=copy.deepcopy(row.get("dependency_overrides") or {}),
            original_prompt=row["original_prompt"],
            handoff_prompt=row.get("handoff_prompt"),
            frozen_system_prompt=copy.deepcopy(row.get("frozen_system_prompt")),
            workdir=row["workdir"], readonly_session=row["readonly_session"],
            behavior_override=copy.deepcopy(row["behavior_override"]),
            report_subscriptions=set(),
            notification_settings=copy.deepcopy(row["notification_settings"]),
            unread_recording_override=row["unread_recording_override"],
            history=[], workspace_ids=[workspace_id] if parent is None else [],
            managed=[mapping[x] for x in children],
            managed_by=mapping[parent] if parent else None,
        )
        value.adapter_config.update(copy.deepcopy(row["adapter_config"]))
        _apply_plugin_selection(value.adapter_config, row['plugin_bindings'])
        value.report_subscriptions = {mapping[x] for x in row["report_subscriptions"] if x in mapping}
        data = value.to_dict()
        data.pop("system_prompt", None)
        return data
    data = copy.deepcopy(existing)
    data.update({
        "name": row["name"], "adapter": row["adapter"], "model": row["model"],
        "permission_mode": row["permission_mode"], "workdir": row["workdir"],
        "session_template": row["session_template"], "character_id": row.get("character_id"),
        "migration_overrides": copy.deepcopy(row.get("dependency_overrides") or {}),
        "original_prompt": row["original_prompt"], "handoff_prompt": row.get("handoff_prompt"),
        "frozen_system_prompt": copy.deepcopy(row.get("frozen_system_prompt")),
        "pan_access": copy.deepcopy(row["pan_access"]), "readonly_session": row["readonly_session"],
        "behavior_override": copy.deepcopy(row["behavior_override"]),
        "notification_settings": copy.deepcopy(row["notification_settings"]),
        "unread_recording_override": row["unread_recording_override"],
        "managed": [mapping[x] for x in children],
        "managed_by": mapping[parent] if parent else None,
        "workspace_ids": [workspace_id] if parent is None else [],
        "report_subscriptions": [mapping[x] for x in row["report_subscriptions"] if x in mapping],
    })
    ac = dict(data.get("adapter_config") or {})
    for key in CONFIG_KEYS:
        ac.pop(key, None)
    ac.update(copy.deepcopy(row["adapter_config"]))
    _apply_plugin_selection(ac, row['plugin_bindings'])
    data["adapter_config"] = ac
    data.pop("system_prompt", None)
    return data


def _plan_records(package, plan, *, operation_id):
    mode = plan["mode"]
    existing_sessions = {s.id: s for s in session.list_all(load_history=False)}
    existing_workspaces = {w.id: w for w in workspace.list_all()}
    all_session_ids = set(existing_sessions)
    all_workspace_ids = set(existing_workspaces)
    mapping = dict(plan["idMap"])
    if mode == "new_ids":
        while True:
            new_workspace = _new_workspace_id(all_workspace_ids)
            if workspace._path(new_workspace).exists():
                continue
            with _GATE_CONDITION:
                if (new_workspace not in _BLOCKED_WORKSPACES and
                        new_workspace not in _ACTIVE_WORKSPACE_MUTATIONS and
                        new_workspace not in workspace._cache):
                    _BLOCKED_WORKSPACES.add(new_workspace)
                    _IMPORT_WORKSPACE_IDS.add(new_workspace)
                    break
            all_workspace_ids.add(new_workspace)
        mapping[package["workspace"]["id"]] = new_workspace
        for sid in list(mapping):
            if sid == package["workspace"]["id"]:
                continue
            mapping[sid] = _new_session_id(all_session_ids)
    workspace_id = mapping[package["workspace"]["id"]]
    rows_by_id = {row["id"]: row for row in package["sessions"]}
    records = []
    old_workspace = workspace._path(package["workspace"]["id"]) if mode == "overwrite" else workspace._path(workspace_id)
    if mode == "overwrite":
        old_workspace_data = _read_json(old_workspace, {})
        new_workspace_data = dict(old_workspace_data)
    else:
        new_workspace_data = {
            "id": workspace_id, "created_at": datetime.now().isoformat(),
            "updated_at": datetime.now().isoformat(), "order": package["workspace"]["order"],
        }
    new_workspace_data.update({"id": workspace_id, "name": package["workspace"]["name"],
                               "dirs": list(package["workspace"]["dirs"]),
                               "order": package["workspace"]["order"],
                               "updated_at": datetime.now().isoformat()})
    records.append((old_workspace, _file_bytes(old_workspace),
                    (json.dumps(new_workspace_data, ensure_ascii=False, indent=2) + "\n").encode()))
    for row in package["sessions"]:
        sid = row["id"]
        target_id = mapping[sid]
        target_path = session._path(target_id)
        old = _file_bytes(target_path)
        existing = None
        if mode == "overwrite":
            try:
                existing = json.loads(target_path.read_text(encoding="utf-8"))
            except (OSError, ValueError, TypeError):
                existing = None
        data = _session_metadata(row, mapping, package, existing=existing, workspace_id=workspace_id)
        records.append((target_path, old, (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()))
    pin_path = session._pin_state_path()
    pin_raw = _read_json(pin_path, {"version": 1, "revision": 0, "sessionIds": []})
    current_pins = list(pin_raw.get("sessionIds") or []) if isinstance(pin_raw, dict) else []
    selected_ids = set(mapping.values())
    if mode == "overwrite":
        current_pins = [sid for sid in current_pins if sid not in selected_ids]
    current_pins.extend(mapping[sid] for sid in package["pinned"] if mapping[sid] not in current_pins)
    pin_value = {"version": 1, "revision": int(pin_raw.get("revision") or 0) + 1,
                 "sessionIds": current_pins}
    records.append((pin_path, _file_bytes(pin_path),
                    (json.dumps(pin_value, ensure_ascii=False, indent=2) + "\n").encode()))
    return records, mapping, {mapping[row["id"]]: row["name"] for row in package["sessions"]}, workspace_id


def _journal_record(operation_id, records, state="prepared", result=None, request_hash=None):
    return {"version": 1, "operationId": operation_id, "state": state,
            "records": [{"path": str(path), "old": _encode_bytes(old), "new": _encode_bytes(new)}
                        for path, old, new in records], "result": result, "requestHash": request_hash}


def _receipt_lookup(operation_id):
    rows = _read_json(_receipts_path(), [])
    if not isinstance(rows, list):
        return None
    return next((row for row in rows if isinstance(row, dict) and row.get("operationId") == operation_id), None)


def _remember_receipt(operation_id, result, request_hash=None):
    rows = _read_json(_receipts_path(), [])
    if not isinstance(rows, list):
        rows = []
    rows = [row for row in rows if isinstance(row, dict) and row.get("operationId") != operation_id]
    rows.append({"operationId": operation_id, "result": result, "requestHash": request_hash})
    _atomic_json(_receipts_path(), rows)


def recover_journal(*, preserve_live=False) -> dict:
    """Recover a prepared/committed journal before Session loading."""
    path = _journal_path()
    if not path.exists():
        return {"status": "none"}
    record = _read_json(path, None)
    if not isinstance(record, dict) or record.get("version") != 1:
        raise RuntimeError("workspace_transfer_journal_invalid")
    state = record.get("state")
    if state not in {"prepared", "committed"}:
        raise RuntimeError("workspace_transfer_journal_state_invalid")
    for item in record.get("records", []):
        target = Path(item["path"])
        value = _decode_bytes(item["new"] if state == "committed" else item["old"])
        _write_bytes(target, value)
    if state == "committed" and record.get("result"):
        _remember_receipt(record.get("operationId"), record["result"], record.get("requestHash"))
    path.unlink(missing_ok=True)
    ids = {Path(item['path']).stem for item in record.get('records', [])
           if Path(item['path']).parent == session.SESSION_DIR and SESSION_ID.fullmatch(Path(item['path']).stem)}
    if preserve_live:
        if state == 'committed':
            decoded = [(Path(item['path']), _decode_bytes(item['old']), _decode_bytes(item['new']))
                       for item in record.get('records', [])]
            workspaces = {p.stem for p, _, _ in decoded if p.parent == workspace.WORKSPACE_DIR and WORKSPACE_ID.fullmatch(p.stem)}
            replacements = _session_replacements(decoded)
            _advance_generations(ids)
            _publish_cache_invalidation(ids, workspaces, replacements)
    else:
        session.clear_cache()
        workspace.clear_cache()
        _advance_generations(ids)
    return {"status": "recovered", "state": state, "operationId": record.get("operationId")}


def commit_package(raw, *, choices, expected_digest, operation_id, preflight_fn, principal="user"):
    """Commit one request; the durable decision is never rolled back."""
    global _GATE_FAILURE, _PUBLISHED_WORKSPACE_VIEWS, _PUBLISHED_SESSION_IDS, _PUBLISHED_READ_VIEW
    if not isinstance(operation_id, str) or not re.fullmatch(r"wtx_[0-9a-f]{16,64}", operation_id):
        return {"ok": False, "error": issue("invalid_operation_id", "operationId", "Invalid operation identity")}
    package, package_errors = _apply_name_choices(raw, choices)
    if package is None or package_errors:
        return {"ok": False, "error": issue("invalid_package", "$", "Package failed validation"), "issues": package_errors}
    request_hash = hashlib.sha256(json.dumps({"package": raw, "choices": choices,
        "expectedDigest": expected_digest, "principal": principal}, sort_keys=True,
        ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    source_ids = {row["id"] for row in package["sessions"]}
    block_ids = source_ids if (choices or {}).get("conflict") == "overwrite" else set()
    requested_paths = list(package['workspace']['dirs']) + [row['workdir'] for row in package['sessions']]
    # Register the references before final validation and keep them registered
    # until the commit/recovery boundary retires. The retention coordinator's
    # mutex is not held through this body.
    with reference_transaction(requested_paths), commit_admission(
            block_ids, package["workspace"]["id"], (row['name'] for row in package['sessions']),
            package['workspace']['name']):
        # Warm the projection before taking the writer gate; cold filesystem
        # reads should not make unrelated requests wait behind that gate.
        session.list_all(load_history=False)
        workspace.list_all()
        with migration_write():
            publish_transfer_read_view(block_ids)
            current = _read_json(_journal_path(), None)
            if current:
                try:
                    recover_journal(preserve_live=True)
                except BaseException:
                    _GATE_FAILURE = "journal recovery failed"
                    raise
            receipt = _receipt_lookup(operation_id)
            if receipt is not None:
                if not receipt.get("requestHash") or receipt["requestHash"] != request_hash:
                    return {"ok": False, "error": issue("operation_conflict", "operationId", "Operation identity is bound to another or unknown request")}
                return {"ok": True, "idempotent": True, **receipt["result"]}
            plan_result = preflight_fn(raw, choices, commit_mode=True)
            if not plan_result.get("ok") or not plan_result.get("preflightReady"):
                return {"ok": False, "error": issue("preflight_failed", "$", "Commit preflight failed"), "preflight": plan_result}
            if plan_result["plan"].get("packageDigest") != expected_digest:
                return {"ok": False, "error": issue("preflight_stale", "expectedDigest", "Preflight digest does not match confirmation"), "preflight": plan_result}
            mode = plan_result["plan"]["mode"]
            _apply_dependency_choices(package, choices)
            if mode == "unchanged":
                result = {"status": "unchanged", "operationId": operation_id, "mapping": plan_result["plan"].get("idMap", {})}
                _remember_receipt(operation_id, result, request_hash)
                return {"ok": True, **result}
            records, mapping, names, workspace_id = _plan_records(package, plan_result["plan"], operation_id=operation_id)
            replacements = _session_replacements(records)
            result = {"status": "committed", "operationId": operation_id,
                      "mapping": mapping, "finalNames": names, "workspaceId": workspace_id}
            _atomic_json(_journal_path(), _journal_record(operation_id, records, "prepared", request_hash=request_hash))
            try:
                for path, _old, new in records:
                    _write_bytes(path, new)
                for path, _old, new in records:
                    if _file_bytes(path) != new:
                        raise OSError("workspace_transfer_verify_failed")
                _atomic_json(_journal_path(), _journal_record(operation_id, records, "committed", result, request_hash))
                affected_ids = {mapping[row['id']] for row in package['sessions']}
                _advance_generations(block_ids)
                _publish_cache_invalidation(affected_ids, {workspace_id}, replacements)
                _remember_receipt(operation_id, result, request_hash)
                _journal_path().unlink(missing_ok=True)
                return {"ok": True, **result}
            except BaseException:
                try:
                    # Read the durable decision: a committed operation is only
                    # rolled forward, including when receipt publication failed.
                    recover_journal(preserve_live=True)
                except BaseException:
                    _GATE_FAILURE = "journal recovery failed"
                raise
