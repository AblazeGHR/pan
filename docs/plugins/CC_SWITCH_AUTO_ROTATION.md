# CC Switch Bridge Auto Rotation

Auto Rotation is an administrator subpage of CC Switch. It is disabled by
default. Its runner belongs to the plugin's server lifespan and does not depend
on a browser tab. Account rules, ledgers, priorities and recovery observation
live in `packages/cc_switch_bridge`; Pan Core only supplies generic notification
source registration and its existing delivery outbox.

## Starting and stopping

Accounts and Auto Rotation retain a minimal display snapshot in the same
browser tab's session storage. Re-entering, reloading, or refreshing shows the
last successful display while a normal read runs in the background. A failed
read keeps that display with an explicit stale/error notice. All account and
settings writes stay disabled until the current view's live read succeeds;
cached revisions are never used to authorize changes.

The display partition comes from a verified login/session response, remains
stable during renewal, and changes on a new login. Logout, 401 and a changed
login reject the old cache and late responses. No credentials, full unresolved
batches, diagnostic state or notification contact targets enter this cache.

The built-in panel also offers three independent fallback-account filters. New
and older configurations default to all three off. Enabled rules combine with
AND: remaining weekly percent (`100 - usedPercent`) must meet its minimum;
actual time until weekly reset must be at most D days and H hours (24 hours per
day, without rounding); remaining weekly percent must be at least N times
`floor(seconds until weekly reset / 86400)`. Less than one day counts as zero.
Percent thresholds accept 0–100; days and hours are nonnegative integers, with
hours 0–23. Disabled thresholds do not affect eligibility.

Filters apply only to already usable alternatives, before the existing ordering.
A usable current account stays selected. Disabled accounts and incomplete or
stale quota samples retain their existing safeguards. Saving uses the panel's
normal revision-protected action and persists without enabling rotation,
switching accounts, or replacing the generation. If usable alternatives are all
filtered out, pending stays retained, distinguished from quota exhaustion, and
is re-evaluated after five minutes. Changed filters allow re-evaluation on the
next normal scan. Unknown in-flight switches are never duplicated.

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

The `.rotation-owner.lock` fence remains shared with already-held external
owners, independently of ledger filenames. New account rotation is owned by the
plugin. The repository's two old external script entries and their dedicated
watch launcher are retired and deleted; there is no supported external launch
command or import alias. The shared plugin rotation implementation is preserved,
including historical ownership detection and mutual exclusion.

An active legacy external rotation Job detected in the Job registry blocks
enable and every scan. The published launcher family is recognized by its argv:
`.workflow/practical-rotation-event-continuation-YYYYMMDD/run-codex-watcher-{clean,restart}-*.ps1`.
Its display name and cwd are not ownership proof. Another profile's active
launcher is also refused because it may target the same installed account domain.
Known direct rotation scripts remain conflicts. Unrelated scripts are negative
controls, and terminal registry records do not block enable.

The plugin additionally holds the published legacy launcher's exact fence,
`<Pan profile root>/.workflow/practical-script-api-20261123/codex-watcher.lock`.
The host derives this root from its owned `DATA_DIR.parent`; it never follows a
Job argv to open another profile's files. Lock order is legacy fence, plugin
owner, then generation ledger, with reverse release. Both owner handles remain
held between scans and through scan drain; disable commits before release.
The old Windows launcher's `FileShare.None` handle blocks the plugin, and the
plugin's open handle blocks that launcher's later exclusive open. Existing fence
contents are not written, truncated, unlinked or replaced. A script-version/hash
check causing an old launcher to exit is not part of the exclusion proof.

The plugin does not cancel/restart a Job or alter a ledger. Another profile's
legacy fence is not opened. Arbitrary unregistered processes using a different
fence remain outside this compatibility boundary. There is no automatic takeover
of a production watcher, script profile or ledger.

| Compatibility boundary | Windows | POSIX |
| --- | --- | --- |
| Plugin/compatibility CLI owner | Existing nonblocking byte lock | Existing nonblocking flock |
| Exact legacy fence | Retained handle interoperates with published .NET FileShare.None | Nonblocking flock; Windows launcher is not a POSIX entry point |
| Legacy registry admission | Same argv family and terminal-state rules | Same argv family and terminal-state rules |
| Lock conflict | Explicit rotation_owner_busy; no scan or effects | Explicit rotation_owner_busy; no scan or effects |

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

MA then found a missed legacy owner: the original name heuristic did not match
`Codex 换号 watcher · 续跑` or the published PowerShell argv. Synthetic exact
clean/restart records reproduced two failures before repair. The durable repair
adds argv-family admission and the exact legacy fence held across scans, with
real OS exclusion tests, cross-profile boundaries and non-watcher negatives.
`legacy-owner-red.xml` and `legacy-owner-green.xml` retain the red/green evidence.
This corrects the original task's requirement to reject/cooperate with the active
external watcher; no live watcher was inspected or stopped during verification.


## Quota failure and slow-query diagnostics

Host-side Bridge calls and `cc_switch_sample` use the existing host logger
(default `data/logs/pan.log` and its rotations). Stdio helpers write
`cc_switch_diagnostic` only to `<PAN_PLUGIN_DATA_DIR>/helper-diagnostics.log`
and `.1` through `.3`; for the default plugin directory this is
`data/plugins/cc-switch-bridge/helper-diagnostics.log`. Helpers never configure,
open or rotate the host Pan log and never emit diagnostics to RPC stdout/stderr.
No raw CLI transcript is stored.

The helper sink reuses the existing session-error cross-process lock and
`logging_setup.rotate_whole_file` primitive, holding the lock across size check,
rotation and append. Each append closes its active descriptor before releasing
the lock. The active file is limited to 256 KiB and three backups; oversized
records are dropped, and a failed rotation drops the new record rather than
appending past the size limit. Lock/write/format failures are best effort and
never replace query results. Lock acquisition can add the existing bounded wait
(up to one second for Windows mutex contention; POSIX lock open/acquisition
have their existing bounds). Failed writes or external filesystem edits may
lose a diagnostic; this sink does not guarantee lossless delivery. It uses no
long-lived descriptor shared with another process.

`request` is a locally generated random diagnostic id, not an account id or an
upstream request id. It groups CLI version/command events in one Bridge request.
A sample summary has its own id; concurrent sample summaries cannot be joined
to CLI events by id. Use timestamps as supporting context only. Panel/provider
queue waiting before Bridge entry is not measured by these events.

Events include a fixed operation/phase, elapsed milliseconds, safe code and
CLI exit code when observed. Fast successful reads are silent; successful CLI
calls or samples taking at least two seconds produce a `slow` event. Failures
include bridge-lock admission, exhausted budget, CLI spawn/timeout/nonzero exit,
JSON parsing, incompatible version contracts, malformed read-only catalog/managed
metadata, quota identity mismatch, unavailable quota, strict quota validation, normalization and cache
read/write errors. Samples report failed/skipped query counts without provider
ids. Existing silent cache recovery and unknown sample results are unchanged.

`cli_process` measures subprocess startup plus execution/wait together. It cannot
separate CLI internal admission/locks, GUI IPC, credential refresh, HTTP, parsing
or cache time. `cli_timeout` therefore does not establish an upstream timeout.
Only exact known fixed CLI JSON error envelopes classify CLI lock/pipe failures
or `cli_transport_unknown`; other nonzero exits remain `cli_failed`. Arbitrary
HTTP numbers or words in stdout/stderr are never used to infer authentication,
rate limiting or network failure. Those upstream stages remain unknown unless
the external CLI supplies a safe structured diagnostic contract.

No argv, paths, account/provider ids, payloads, exception text, URLs, credentials,
Cookie headers or raw stdin/stdout/stderr are logged by these diagnostic events.
No budgets, concurrency, retries, cache policy or provider/UI results change.
Current budgets remain: Bridge invoke 24 seconds including up to five seconds
for its lock; each CLI call at most ten seconds; each read-only Bridge request
at most eight seconds; policy sampling shares eight seconds, rotation/recovery
sampling shares thirty seconds and queries official providers sequentially.
Version verification consumes the same request budget. Pan's outer provider RPC
has a thirty-second response budget; queue waits outside Bridge are additional.

To investigate a failure, preserve the matching diagnostic events and installed
binary version/hash, then compare phase/code/exit and sample failed/skipped counts.
Do not replay a quota query or switch to obtain logs without separate authorization:
managed OAuth quota queries can refresh and persist credentials inside the CLI.
Detailed CLI timing would require an external change: fixed stage/status codes
and durations for admission, IPC, token refresh and HTTP, with no payloads or
account ids. Such an external change is outside this Bridge diagnostics patch.


The malformed/identity diagnostics describe existing validation paths only:
`catalog_validation/invalid_catalog_shape`,
`managed_validation/invalid_managed_shape`,
`quota_validation/quota_identity_mismatch`,
`quota_normalize/invalid_quota_shape`, and
`version_validation/cli_incompatible`. They add no new input rejection or result
validation. Nested Panel auth/list shapes, settings parsing and individual
`window_sample` validation exceptions do not all have dedicated codes; sample
summaries retain the existing unknown result and failed/skipped counts. A
malformed RPC envelope outside the helper request handler is also outside this
quota diagnostics change. Those limits must not be interpreted as full failure
coverage.

The regression gate includes simultaneous real isolated helper processes, a
host log descriptor held open throughout helper writes, small-threshold rotation,
closed active-file handles, and log format/lock/rotation/write failures. Single
helper stdout validation alone is insufficient to validate a shared log sink.
