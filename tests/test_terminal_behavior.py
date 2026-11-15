from packages.core.terminal_behavior import auto_report_enabled, normalize, recovery_admission


def test_terminal_behavior_defaults_preserve_existing_reports():
    assert normalize(None) == {"autoReportByErrorType": {}}
    assert auto_report_enabled("provider_rate_limited", None) is True


def test_terminal_behavior_explicit_structured_type_can_disable_report():
    policy = {"autoReportByErrorType": {"provider_rate_limited": False}}
    assert auto_report_enabled("provider_rate_limited", policy) is False
    assert auto_report_enabled("unknown", policy) is True


def test_recovery_admission_is_idle_only_and_idempotent():
    args = dict(session_id="s", task_id="t", run_id="r", state="idle", permission_ok=True)
    admitted = recovery_admission(**args)
    assert admitted["admitted"] is True
    assert recovery_admission(**args, seen_keys=[admitted["idempotencyKey"]])["reason"] == "duplicate"
    assert recovery_admission(**{**args, "state": "running"})["reason"] == "session_not_idle"
    assert recovery_admission(**{**args, "paused": True})["reason"] == "gate_blocked"
