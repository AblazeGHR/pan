"""Persisted terminal Behavior policy for automatic manager reports."""
from __future__ import annotations

import copy

DEFAULT = {"autoReportByErrorType": {}, "illegalByErrorType": []}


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
    from .source_notifications import _ERROR_TYPE_IDS
    selected = value.get("illegalByErrorType", [])
    if not isinstance(selected, list) or any(not isinstance(key, str) or key not in _ERROR_TYPE_IDS for key in selected):
        if strict:
            raise ValueError("illegalByErrorType requires server-known error types")
        selected = []
    return {"autoReportByErrorType": dict(sorted(result.items())), "illegalByErrorType": sorted(set(selected))}


def auto_report_enabled(classification, policy, default=True):
    """Return the explicit error-type decision, preserving legacy by default."""
    if not isinstance(classification, str):
        return default
    return normalize(policy).get("autoReportByErrorType", {}).get(classification, default)


def matched_illegal_types(raw, policy):
    """Use the existing error catalog and producer facts, never prose matching."""
    from . import session_error_log as log
    from .source_notifications import error_types
    error, _, _ = log.cli_error_fields(raw, text_only=True)
    fields = log.terminal_report_fields(raw)
    record = {"kind": "terminal_error", "cli": {"error": error,
        "errorSource": fields["errorSource"], "errorCode": fields["errorCode"], "raw": raw}}
    return sorted(error_types(record) & set(normalize(policy)["illegalByErrorType"]))
