# CC Switch shared host bindings

Source: `practical@0679b44652152a0be47b014250e2c423866e69ad`.
The PRACTICAL-TO-MAIN-20261211 revision 3 decisions select
`practical_shared`, `practical_monitor`, and `practical_watcher_launch`.

## Quota monitor

`packages/automation/quota_policy.py` and `quota_host.py` use the frozen
practical implementation. The four quota write handlers in `api.py` use its
original arguments and cancellation behavior. The host calls `production`,
sets the adapter runtime, recovers the original policy, and drives its original
`tick` at the one-second host cadence. The profile root comes from the current
Automation ledger; it identifies the same directory as the source Worker's
Session directory parent. No generic legacy scheduler or Action host starts.

The main-only `NativeQuota` composition, system quota Action registration,
quota admission port, and typed executor quota provider are removed. Existing
canonical Run records and receipts remain in their original stores. Other
canonical Action/Group/Job execution and lifecycle paths retain their owners,
Attempts, receipt admission, recovery and retention behavior.

`packages/jobs/cc_legacy.py` binds only `ensure_job`, `tick_jobs`, and
`cancel_obsolete_jobs` to the existing canonical profile owner. Reservations
use its durable lease table without holding a database transaction across
provider waits or registry locks. The final JSON commit checks the same active
owner epoch. The scope permits only the original `quota_query` scheduled
records and their original query run rows; it cannot launch processes, retarget
Jobs, write another profile, or enable a retired generic producer.

For these scoped calls, `_create` and `_update` in `background_jobs.py` use the
original practical lock/read/atomic-write blocks. Calls outside this scope
continue through the current `JsonRegistryStore` and legacy owner fence.

Validation includes the source quota suites, owner-bound monitor creation,
uncertain-result recovery without wake replay, cancellation, a real loopback
HTTP monitor, and process/cross-profile/closed-owner refusal controls. Stage
results and remaining watcher work are recorded in the task evidence directory;
this document alone does not assert final integration acceptance.
