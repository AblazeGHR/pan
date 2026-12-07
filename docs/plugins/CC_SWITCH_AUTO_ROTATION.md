# CC Switch Bridge diagnostics

Current candidate: quota diagnostics only. Rotation ownership, account UI and recovery reminder integration are separate in-progress source packages.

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
