"""Require executed native CP-X5 cases, not a successful all-skipped suite."""
import json
from pathlib import Path
import subprocess
import sys
import xml.etree.ElementTree as ET

from packages.core import platform


def main():
    junit = Path(sys.argv[1])
    cases = list(ET.parse(junit).getroot().iter("testcase"))
    required = {
        "test_real_tty_utf8_resize_interrupt_and_raw_tui",
        "test_same_pty_interface_echo_resize_and_close_on_native_backend",
        "test_unknown_identity_refuses_runtime_close_and_can_retry",
        "test_leader_exit_live_member_is_unknown_no_stale_group_signal",
        "test_original_service_registry_leases_disconnect_and_tail",
        "test_lost_host_reconcile_unknown_duplicate_no_spawn",
        "test_actual_host_process_loss_cannot_recover_or_replay",
        "test_original_headless_emulator_native_applied_cursor_and_cleanup",
        "test_cross_session_control_token_cannot_write_other_terminal",
        "test_competing_original_registry_create_never_spawns_replacement",
        "test_product_authenticated_http_ws_and_browser",
    }
    for name in sorted(required):
        matches = [case for case in cases if case.get("name") == name]
        if len(matches) != 1 or any(
            matches[0].find(tag) is not None for tag in ("skipped", "failure", "error")
        ):
            raise RuntimeError(f"Required native evidence missing, skipped or failed: {name}")
    if not platform.supports("terminal.local") or platform.supports("terminal.native"):
        raise RuntimeError("Expected POSIX ordinary admission and denied Session TUI")
    report = {
        "sha": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
        "platform": sys.platform,
        "terminalLocal": platform.supports("terminal.local"),
        "terminalNative": platform.supports("terminal.native"),
        "requiredPassed": sorted(required),
        "tests": len(cases),
        "skipped": sum(case.find("skipped") is not None for case in cases),
    }
    junit.with_name("executed-evidence.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
