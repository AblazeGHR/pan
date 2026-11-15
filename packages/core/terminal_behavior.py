"""Persisted terminal Behavior policy and fail-closed Session recovery gates."""
from __future__ import annotations

import copy
import hashlib
import json

DEFAULT = {"autoReportByErrorType": {}}


def normalize(value, *, strict=False):
    if not isinstance(value, dict):
        if strict:
            raise ValueError("terminalBehavior must be an object")
        return copy.deepcopy(DEFAULT)
    if set(value) - set(DEFAULT):
        if strict:
            raise ValueError("Unknown terminalBehavior field")
        return copy.deepcopy(DEFAULT)
    raw = value.get("autoReportByErrorType", {})
    if not isinstance(raw, dict):
        if strict:
            raise ValueError("autoReportByErrorType must be an object")
        return copy.deepcopy(DEFAULT)
    result = {}
    for key, enabled in raw.items():
        if not isinstance(key, str) or not key.strip() or len(key) > 128 or type(enabled) is not bool:
            if strict:
                raise ValueError("autoReportByErrorType entries must be boolean")
            continue
        result[key] = enabled
    return {"autoReportByErrorType": dict(sorted(result.items()))}


def auto_report_enabled(classification, policy, default=True):
    """Return the explicit error-type decision, preserving legacy by default."""
    if not isinstance(classification, str):
        return default
    return normalize(policy).get("autoReportByErrorType", {}).get(classification, default)


def recovery_admission(*, session_id, task_id, run_id, state, paused=False,
                       locked=False, permission_ok=False, seen_keys=()):
    """One-shot Session continuation admission; no stop/restart side effect.

    Only an explicitly idle Session with all safety gates satisfied is admitted.
    The returned key is stable and callers must persist/claim it atomically;
    an already-seen key is rejected to prevent duplicate continuation.
    """
    if not all(isinstance(v, str) and v for v in (session_id, task_id, run_id)):
        return {"admitted": False, "reason": "identity_unknown"}
    if state != "idle":
        return {"admitted": False, "reason": "session_not_idle"}
    if paused or locked or permission_ok is not True:
        return {"admitted": False, "reason": "gate_blocked"}
    key = "session-recovery:" + hashlib.sha256(
        json.dumps([session_id, task_id, run_id], separators=(",", ":")).encode()
    ).hexdigest()
    if key in set(seen_keys):
        return {"admitted": False, "reason": "duplicate", "idempotencyKey": key}
    return {"admitted": True, "idempotencyKey": key,
            "sessionId": session_id, "taskId": task_id, "runId": run_id}
