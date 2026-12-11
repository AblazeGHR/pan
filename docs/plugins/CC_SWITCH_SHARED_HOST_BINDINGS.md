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

## Retired external rotation entries (Revision5)

The user retired and deleted both external rotation scripts. Production account
rotation belongs to CC Switch Bridge. New external-script admission and the
main-only watcher start exception are removed. Revision6 withdraws the generic
old background-command compatibility proposal too. Old HTTP/MCP writes and the
independent service's old POST /jobs remain retired; canonical Jobs and
POST /executions keep their existing execution and permission contracts.
No old Runner producer is restored.

Already-owned external history can still be recognized, inspected and safely
cancelled with its original immutable grant, profile owner and process birth
identity. Its original pending terminal notification may finish once. None of
these paths creates a new watcher grant, retries a retired script or reconstructs
its startup command. Historical external-owner mutual exclusion remains intact.

Current main automatic cleanup is retained. Unproved historical quota records
keep Retired presentation. Host quota monitoring remains independent of this
retirement. Session-message/broadcast/scheduler old writers remain retired.

## Read-only quota monitor presentation

Unified Jobs shows the original quota record's status and enabled bit only
after checking the local active owner, quota policy profile/root, durable
purpose-to-Job mapping, source contract/epoch, exact protected query type and
source deterministic record identity. Once queries can be completed with an
unknown result; a monitor95 remains scheduled until the source scheduler's
conditions finish it. These records keep compatibility restrictions and expose
no cancel, edit, retry or delete control. Quota configuration/epoch changes
still cancel obsolete monitors through the original policy implementation.
Reads neither acquire a writer scope nor create a grant, Job or wake command.

Mapped obsolete records can show their original cancelled/disabled state.
After a purpose mapping is replaced, an exact completed source reset/monitor
command can still prove its old Job identity: command key, epoch, operation,
arguments, returned Job ID and full quota policy must match. Older records
without that original admission proof retain Retired presentation. In
particular, direct once/monitor API admissions do not create a completed
policy command receipt. A protected query name, raw client marker or matching
hashed filename alone cannot prove ownership of such historical records.
This residual difference from Practical's unrestricted raw-record list is
recorded separately for MA; it is not a claim of overall zero difference.

The old NativeQuota test names remain as declaration provenance. Their CC
assertions now exercise the frozen source JSON scheduler, source CAS/relink
rules, original unknown polling and no duplicate business effect across cold
reopen. Independent canonical grants, retired generic writes and owned process
cleanup remain tested. There is no NativeQuota composition or alternative CC
execution chain in production.
