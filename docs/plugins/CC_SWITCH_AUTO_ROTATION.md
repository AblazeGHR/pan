# CC Switch Bridge diagnostics

Current candidate: quota diagnostics only. Rotation ownership, account UI and recovery reminder integration are separate in-progress source packages.

## Quota failure and slow-query diagnostics

Bridge helpers use Pan's existing `logging_setup` logger and size/day rotation;
no separate raw CLI transcript is stored. Look in the configured Pan log
(default `data/logs/pan.log` and its rotations) for `cc_switch_diagnostic` or
`cc_switch_sample`. The helper also uses the existing console logging setting;
diagnostics never enter its JSON-RPC stdout.

`request` is a locally generated random diagnostic id, not an account id or an
upstream request id. It groups CLI version/command events in one Bridge request.
A sample summary has its own id; concurrent sample summaries cannot be joined
to CLI events by id. Use timestamps as supporting context only. Panel/provider
queue waiting before Bridge entry is not measured by these events.

Events include a fixed operation/phase, elapsed milliseconds, safe code and
CLI exit code when observed. Fast successful reads are silent; successful CLI
calls or samples taking at least two seconds produce a `slow` event. Failures
include bridge-lock admission, exhausted budget, CLI spawn/timeout/nonzero exit,
JSON parsing, unavailable quota, strict quota validation, normalization and cache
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
