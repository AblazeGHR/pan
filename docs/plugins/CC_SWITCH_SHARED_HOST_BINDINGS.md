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

## External watcher

The approved exception is the original `POST /api/background-jobs` launch of
this installation's `scripts/codex_limit_rotate.py` with its Python interpreter.
The request must have real UserAuth. IPC mode checks the enabled local script
profile and its fixed Session set or Codex adapter scope; HTTP mode is limited
to the request's Pan API origin. The original script/rotation modules, argument
handling after admission, ledger, account effects and deduplication remain
unchanged. Script credentials are not copied into the Job or argv.

Only this host scope can resolve the old `background_jobs.start` symbol. Its
original creation body feeds the original independent background Runner.
The scoped grant binds the immutable command, target, log path and canonical
owner epoch. An admitted Runner retains that epoch's reservation until it
finishes; an ungranted or modified record cannot execute under the exception.
Other old producers, including general argv writes and retry endpoints,
retain their retirement responses. Non-CC canonical execution is unchanged.

The original terminal broadcast and Session notice blocks run only over
admitted watcher records. Failed delivery retains the original pending state
and stable terminal event key. A reopened host may finish an already terminal
record's original notice without admitting another execution. The monitor and
watcher maintenance tick is separate from canonical Event inbox dispatch.
Only approved registry contexts reach the original scheduler WS callbacks;
the old generic scheduler/Action loop remains retired.

The current stage leaves these dependencies open, with evidence sent to MA:

- `independent_jobs.enabled` forwarding: the separate service's legacy start
  transport is retired and does not have Pan Session/profile request identity.
  This mode retains the refusal; there is no local fallback.
- Old automatic retention: the shared daily marker and source deletion rules
  conflict with the current shared pin/Attempt protections. No generic old GC
  loop has been restored.

## Unified watcher lifecycle

The original task continuation explicitly authorizes accurate unified Jobs
visibility and original cancellation for verified local watchers. Read paths
verify the existing immutable grant and active profile owner without creating
or adopting a grant. Only those records receive `ccSwitchWatcher.cancel` in the
list/detail view. The original registry root is used even when scheduler history
has a separate root. The record keeps its compatibility editing restrictions;
the UI exposes cancellation only, using the original background cancel address.
Other legacy history retains its Retired/Invalid presentation and restrictions.

Cancellation requires UserAuth and repeats the server-side record/owner check;
a client marker cannot authorize it. The existing process birth checks and
original cancellation state/notice semantics remain authoritative. Duplicate
requests return the original terminal result. A killed Runner's durable slot
is released only after its recorded process identities are no longer active or
unknown. No retry, delete, arbitrary argv, external-service cancel or canonical
Run semantics are enabled by this exception. Original watcher history reads
use its actual registry records; they do not manufacture canonical Runs.

Shared code is platform neutral. Original script-profile credentials remain
Windows-only DPAPI/Named Pipe; POSIX HTTP mode is unchanged. Native Windows
HTTP/Chromium cancellation and the production build are validated separately
from portable ownership and UI tests. Three-platform integration CI remains
MA's acceptance step.

These limits prevent an overall CC zero-difference acceptance claim. The
dedicated production blobs and copied shared source blocks have their own
checks, separate from these reachable host dependencies.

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
