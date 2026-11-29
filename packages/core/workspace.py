"""Durable workspace metadata for grouping Sessions.

Workspaces are presentation-neutral named containers. Only a root Session
(one without ``managed_by``) persists zero or one ``workspace_ids`` value;
managed descendants inherit it through their manager chain. An empty root
membership represents an ungrouped management tree. Workspace metadata stays
separate from Session display order.
"""

from __future__ import annotations

from .workdir_retention import reference_commit, reference_transaction

import json
import secrets
import threading
from datetime import datetime
from pathlib import Path

WORKSPACE_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "workspaces"
_cache: dict[str, "Workspace"] = {}
_loaded = False
_write_locks: dict[str, threading.RLock] = {}


def _write_lock(workspace_id):
    from .workspace_transfer import _GATE_CONDITION
    with _GATE_CONDITION:
        return _write_locks.setdefault(workspace_id, threading.RLock())


def _migration_read(fn):
    """Cooperate with an online Workspace metadata commit."""
    def wrapped(*args, **kwargs):
        from .workspace_transfer import migration_read
        with migration_read():
            return fn(*args, **kwargs)
    wrapped.__name__ = getattr(fn, "__name__", "workspace_operation")
    wrapped.__doc__ = fn.__doc__
    return wrapped


def _path(workspace_id: str) -> Path:
    return WORKSPACE_DIR / f"{workspace_id}.json"


def _new_id() -> str:
    return "ws_" + secrets.token_hex(8)


def _clean_dirs(value) -> list[str]:
    """Normalize a stored directory list: strings only, de-duplicated, ordered.

    Legacy Workspace JSON has no ``dirs`` key at all, so a missing or malformed
    value degrades to an empty list instead of rejecting the whole Workspace.
    """
    if not isinstance(value, (list, tuple)):
        return []
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in value:
        if not isinstance(item, str):
            continue
        path = item.strip()
        if not path or path in seen:
            continue
        seen.add(path)
        cleaned.append(path)
    return cleaned


class Workspace:
    @property
    def dirs(self):
        # Preserve list-shaped API compatibility without exposing mutable state.
        return list(self._dirs)

    @dirs.setter
    def dirs(self, value):
        staged = tuple(value)
        with reference_transaction(staged):
            self._dirs = staged

    def __init__(self, id: str, name: str, order: int | None = None,
                 created_at: str = "", updated_at: str = "", dirs=None):
        self.id = id
        from .workspace_transfer import workspace_generation
        self._migration_generation = workspace_generation(id)
        self.name = name
        try:
            self.order = int(order) if order is not None else None
        except (TypeError, ValueError):
            self.order = None
        # Absolute server directories shared by every Session in this
        # Workspace. Metadata only: adding/removing never touches the disk.
        self.dirs = _clean_dirs(dirs)
        self.created_at = created_at or datetime.now().isoformat()
        self.updated_at = updated_at or self.created_at

    @classmethod
    def from_dict(cls, data: dict) -> "Workspace":
        return cls(id=str(data["id"]), name=str(data.get("name") or ""),
                   order=data.get("order"), created_at=data.get("created_at", ""),
                   updated_at=data.get("updated_at", ""), dirs=data.get("dirs"))

    def to_dict(self) -> dict:
        return {"id": self.id, "name": self.name, "order": self.order,
                "dirs": list(self.dirs),
                "created_at": self.created_at, "updated_at": self.updated_at}


@reference_commit
def _save(workspace: Workspace) -> None:
    from .workspace_transfer import workspace_mutation, assert_fresh_workspace, publish_unrelated_workspace
    with workspace_mutation(workspace.id), _write_lock(workspace.id):
        assert_fresh_workspace(workspace)
        WORKSPACE_DIR.mkdir(parents=True, exist_ok=True)
        workspace.updated_at = datetime.now().isoformat()
        path = _path(workspace.id)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(workspace.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
        publish_unrelated_workspace(workspace)


def list_all() -> list[Workspace]:
    from .workspace_transfer import current_read_view, migration_read
    view = current_read_view()
    if view is not None:
        return sorted(view['workspaces'].values(), key=lambda w: (
            w.order is None, w.order if w.order is not None else 0, w.created_at, w.id))
    with migration_read():
        return _list_all_impl()


def _list_all_impl() -> list[Workspace]:
    global _loaded
    if not _loaded:
        if WORKSPACE_DIR.exists():
            for path in sorted(WORKSPACE_DIR.glob("*.json")):
                try:
                    workspace = Workspace.from_dict(json.loads(path.read_text(encoding="utf-8")))
                    _cache[workspace.id] = workspace
                except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
                    continue
        _loaded = True
    return sorted(_cache.values(), key=lambda w: (
        w.order is None, w.order if w.order is not None else 0, w.created_at, w.id))


def get(workspace_id: str) -> Workspace | None:
    # During transfer I/O a previously loaded, unrelated Workspace is already
    # a published object. Do not force that lookup behind the writer. Unknown
    # and affected IDs still go through the normal boundary: they may refer to
    # a record whose publication is in progress.
    from . import workspace_transfer
    view = workspace_transfer.current_read_view()
    if view is not None:
        return view['workspaces'].get(workspace_id)
    with workspace_transfer._GATE_CONDITION:
        if (workspace_transfer._GATE_WRITER is not None
                and workspace_id not in workspace_transfer._BLOCKED_WORKSPACES
                and workspace_id in _cache and not workspace_transfer._GATE_FAILURE):
            return _cache[workspace_id]
    with workspace_transfer.migration_read():
        list_all()
        return _cache.get(workspace_id)


def create(name: str) -> Workspace:
    from .workspace_transfer import workspace_mutation, assert_workspace_name_available, _PUBLISHED_READ_VIEW
    if not _loaded and _PUBLISHED_READ_VIEW is None:
        list_all()
    workspace_id = _new_id()
    with workspace_mutation(workspace_id, name), _write_lock(workspace_id):
        if workspace_id in _cache or _path(workspace_id).exists():
            from .workspace_transfer import MigrationConflict
            raise MigrationConflict('Workspace identity is already in use; retry')
        assert_workspace_name_available(name, workspace_id)
        workspace = Workspace(workspace_id, name)
        _save(workspace)
        return workspace


def update(workspace: Workspace, *, name: str | None = None,
           dirs: list[str] | None = None) -> Workspace:
    from .workspace_transfer import workspace_mutation, assert_fresh_workspace, assert_workspace_name_available
    with workspace_mutation(workspace.id, name), _write_lock(workspace.id):
        assert_fresh_workspace(workspace)
        if name is not None:
            assert_workspace_name_available(name, workspace.id)
        before = workspace.name, workspace.dirs, workspace.updated_at
        try:
            if name is not None:
                workspace.name = name
            if dirs is not None:
                workspace.dirs = _clean_dirs(dirs)
            _save(workspace)
        except BaseException:
            workspace.name, workspace._dirs, workspace.updated_at = before[0], tuple(before[1]), before[2]
            raise
        return workspace


def delete(workspace_id: str) -> bool:
    from .workspace_transfer import workspace_mutation, assert_fresh_workspace
    with workspace_mutation(workspace_id), _write_lock(workspace_id):
        workspace = get(workspace_id)
        if workspace is None:
            return False
        assert_fresh_workspace(workspace)
        path = _path(workspace_id)
        if path.exists():
            path.unlink()
        _cache.pop(workspace_id, None)
        return True


def apply_order(ordered_ids: list[str]) -> str | None:
    if len(set(ordered_ids)) != len(ordered_ids):
        return "workspace ids contain duplicates"
    from .workspace_transfer import workspace_mutation
    current = list_all()
    by_id = {w.id: w for w in current}
    unknown = [wid for wid in ordered_ids if wid not in by_id]
    if unknown:
        return f"Unknown workspace id(s): {', '.join(unknown)}"
    listed = [by_id[wid] for wid in ordered_ids]
    rest = [w for w in current if w.id not in set(ordered_ids)]
    ids = [item.id for item in listed + rest]
    locks = [_write_lock(item) for item in ids]
    for lock in locks:
        lock.acquire()
    try:
        contexts = [workspace_mutation(item) for item in ids]
        for context in contexts:
            context.__enter__()
        try:
            for index, workspace in enumerate(listed + rest):
                if workspace.order != index:
                    workspace.order = index
                    _save(workspace)
        finally:
            for context in reversed(contexts):
                context.__exit__(None, None, None)
    finally:
        for lock in reversed(locks):
            lock.release()
    return None


def clear_cache() -> None:
    global _loaded
    _cache.clear()
    _loaded = False
