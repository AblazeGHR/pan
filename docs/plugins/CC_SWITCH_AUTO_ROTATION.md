# CC Switch Bridge Auto Rotation

Auto Rotation is an administrator subpage of CC Switch. It is disabled by
default. Its runner belongs to the plugin's server lifespan and does not depend
on a browser tab. Account rules, ledgers, priorities and recovery observation
live in `packages/cc_switch_bridge`; Pan Core only supplies generic notification
source registration and its existing delivery outbox.

## Starting and stopping

Every off-to-on transition requires an explicit choice:

- **Resume** retains the last generation's cursor, pending, seen, unresolved
  effects and waiting batches. It consumes durable events retained while off.
- **New events** reads the authoritative EventStore sequence at enable time and
  creates a new generation. Historical events and batches do not enter it. Old
  generation files remain available for audit.

First use has no resumable ledger and states that explicitly. A settings revision
rejects stale writes. Panel request IDs retain their original response; an
unconfirmed write must be reconciled by reading state before another submission.
Stop serializes behind any admitted scan, commits disabled, then releases owner.
Shutdown drains scan IO before releasing the owner. Restart resumes the enabled
generation automatically; it does not reinterpret its original start mode.

The `.rotation-owner.lock` fence covers the plugin and the compatibility CLI,
independently of their ledger filenames. The CLI also refuses while plugin
configuration is enabled, including between service lifetimes. The old script
is a thin entry into the same plugin module; its import alias preserves existing
Python integrations. There is no second copy of the rotation algorithm.

An active legacy external rotation Job detected in the Job registry blocks
enable and every scan. The plugin queries identity only: it does not cancel,
restart or alter that Job or its ledger. Historical launchers or pinned script
copies that predate this owner fence cannot be retroactively locked by new code;
an administrator must retire them before enabling the plugin. Arbitrary external
processes not represented by the Job registry are outside that detection boundary.
There is no automatic takeover of a production watcher, script profile or ledger.

## Account selection and permissions

Codex official provider profiles use the existing complete, fresh five-hour and
weekly quota sampler. Current usable selection stays selected. If a change is
needed, eligible accounts retain the existing ordering, then a stable descending
priority sort is applied. Unset priority is zero; equal priority preserves the
existing order. Higher numbers mean higher preference (0–10000).

When all accounts are exhausted, the wait time remains each account's latest
blocking-window reset, followed by the earliest such account time plus 300s.
Unknown quota is not availability. Existing error-event admission, terminal
identity, delayed restart, offline/Illegal Wake and uncertain-effect identity
remain the shared rotation implementation's responsibility.

`nonManualDisabled` remains independent of priority. Selection omits disabled
profiles; an actual non-manual switch rechecks its gate immediately before the
CLI command, and continuation rechecks a selected profile's gate. Manual Panel
switching remains available. Priority and rotation/recovery configuration are
Panel-only capabilities, absent from Agent directories. Script/Agent transport
cannot register a host executor or notification source.

## Recovery reminders

The plugin stores notification authorization in `recovery-routes.json`, including
a stable grant epoch and revision. Configuration changes replace the epoch;
old pending attempts cannot acquire a new route. Each authorization epoch starts
a fresh observation baseline; initial availability is silent.

A fresh known sample must first show an exhausted window. Only a later fresh
sample proving **both** windows available creates a recovery identity, derived
from account and observed blocked-window reset cycle. Partial recovery, elapsed
time, unknown/stale data, repeated samples, and unstable account catalogs do not
create recovery. Account/cycle identities and admission states survive restart.

The reusable channel editor is the existing MsgBridge System/Browser/QQ contact
UI. The plugin registers a host-trusted, no-Session source with
`source_notifications`. It uses that module's existing admission transaction,
durable per-target claim, system sender, opaque browser handle, QQ sender and
receipt interpretation. No synthetic Session or QQ-specific sending bypass is
created. Unregistered sources cannot admit events; already pending plugin
attempts are parked until re-registration after startup. Authorization is checked
again before claim and browser content fetch. Unknown/attempted external effects
are never automatically retried. This is durable deduplication, **not** a claim
of transport exactly-once delivery.

## Validation and evidence

Run direct tests via `scripts/run_tests_isolated.py` with an explicit interpreter.
Relevant suites are `test_cc_switch_auto_rotation.py`,
`test_cc_switch_notification_routes.py`, `test_cc_switch_rotation_http_browser.py`,
the original `test_codex_limit_rotate_script.py`, `test_cc_switch_bridge_gates.py`,
`test_source_notifications.py`, and `test_plugin_platform.py`.

The HTTP/browser test starts the production Pan ASGI app with owned automation,
Panel, plugin and outbox lifespans on an ephemeral port, and real isolated
Chromium against production assets. It simulates the compatible CLI, quota, QQ
transport and OS transport. It does not start provider Workers, contact a real
account/contact, or run unrelated service lifecycles. Evidence is ignored under
`evidence/cc-switch-auto-rotation-20261203/`; screenshots/logs/JUnit are not source
artifacts. Full production-service startup, real provider/OS delivery, remote
three-platform CI, deployment and MA acceptance remain separate claims.

Observed implementation regressions were corrected before candidate delivery:
the shared editor wrapper now normalizes optional stored settings before passing
controlled props (TypeScript build gate); the plugin editor no longer remounts on
each saved revision (real browser verifies save feedback); all control mutations
acquire the same owner fence (replica-disable regression). Original failing Job
logs and JUnit remain in ignored evidence. These fixes are enforced by typecheck,
the browser scenario and direct concurrency contracts rather than a manual rule.
