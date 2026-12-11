# External rotation script retirement

The external `codex_auto_rotate.py` orchestrator and `codex_limit_rotate.py`
wrapper are retired and removed from Git. Use the CC Switch Bridge panel for
account query, ordering, cached display, automatic rotation and recovery.
The plugin calls `packages/cc_switch_bridge/rotation.py` directly; its business
implementation is preserved.

Do not use old script launch recipes. Historical design/report examples are
provenance only. The PowerShell watch launcher was exclusive to the retired
entry and is removed. Tests that used the wrapper now import the plugin module
and preserve event matching, quota decisions, IPC authorization, recovery,
unknown-result and duplicate-effect checks. The old auto-rotate Orchestrator's
exclusive tests retire with that implementation by the explicit user decision;
the current plugin's tests cover its selected behavior, not the old algorithm.

Old running external owners can still be recognized and can prevent a second
rotation owner. Historical records and original lock identities remain readable.
No cleanup, deletion or modification of real account/profile/ledger/process
state is performed by this source change. An already-owned task may finish and
its original safe cancellation/notification path remains; no new script grant,
startup or automatic retry is admitted.

For main, old background-command HTTP/MCP writes and independent-service old
`POST /jobs` retain retirement responses. New work continues through canonical
Job/Run/Attempt and `POST /executions`, with existing permissions, cancellation,
receipts and notifications. The withdrawn general old-write compatibility work
is absent. Practical's general Job architecture is unchanged; only the two
retired script names are refused at new background admission.

Host quota monitoring, main cleanup policy and unproved historical quota
records' Retired presentation keep their existing contracts.
