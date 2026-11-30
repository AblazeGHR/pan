# Workspace / Session transfer: transaction boundary review

This document began as a design review. The online commit candidate is now
implemented in the transfer module and direct stores, while the broader
cross-process proof remains bounded by the fencing limits below. Baseline for
the online commit continuation: `f976928c9bb8cabc818ecbfe5c793f988a441f7d`.

## Existing authority and access paths

* `packages/core/workspace.py`: `_path`, `list_all` and `get` read individual
  files and the process-wide `_cache`/`_loaded` flag. `_save` replaces one JSON
  file and publishes the object to the cache; `create`, `update`, `delete` and
  `apply_order` mutate these files or cached objects. There is no Workspace
  store mutex. `reference_commit` protects directory-retention references;
  it is not a store transaction or a reader/writer exclusion lock.
* `packages/core/session.py`: `get`, `get_cached` and `list_all` expose cached
  mutable objects; `list_all`, creation, deletion, relationships and ordering
  use `_STORE_LOCK`. Saves reserve a per-ID FIFO ticket while briefly holding
  `_STORE_LOCK`, then `_save_body` writes independently, including history
  before metadata. The lock deliberately does not serialize all saves.
  `save_async`, worker saves, `commit_adapter_config_async`, summary backfill
  and other ticketed paths can therefore continue after ticket reservation.
  In-memory mutations may precede persistence. `delete` also handles history,
  draft/bookmark sidecars and pins. `history_identity_backfill.py` reserves a
  Session ticket but performs its own metadata/history file replacements; the
  barrier must cover its ticketed operation and cache effects too.
* Pins live in `session-pins.json`: `session_pin_state`, projection and ordering
  use `_PIN_LOCK` and a stat-validated cache. `set_session_pinned`,
  `reorder_pinned_sessions` and deletion write via `_write_pin_state_locked`.
  Lock order and ticket draining must be designed against the actual call graph;
  acquiring `_STORE_LOCK` alone neither stops earlier tickets nor all readers.
* `packages/web/server.py` calls the stores directly. In particular Workspace
  mutation, Session membership and deletion span separate writes. Retention
  scans (`_retention_all_session_records` and workdir reference scanning) read
  raw files and caches, bypassing a migration-only gate. External tools and
  direct disk readers are not proven to participate in any proposed gate.
* `lifespan` claims the Job `OwnerFence`, then `_owned_lifespan` loads Sessions
  before legal-state and startup recovery, background services and serving.
  The fence is for participating Job runtime writers; its existence does not
  establish exclusion for every Session/Workspace reader and writer or for
  arbitrary other processes.

## Candidate local protocol, subject to design and authorization

1. Limit the durable transaction to the selected Workspace record, its exact
   Session metadata records and the pin record. Establish a complete admission
   barrier for their readers, mutation of cached objects and writers, including
   tickets reserved before admission. Determine and test a lock order that
   cannot wait for a ticket whose completion requires a held lock. Revalidate
   all conflicts, queues, Worker state, dependencies and a target snapshot
   after admission; a prior preflight alone is not authority to commit.
2. Stage old and new bytes plus a manifest of validated paths, hashes, absent
   files and an operation identity. Flush files and directory metadata with a
   platform-specific, documented durable contract before recording a durable
   commit decision. Atomic replacement of each file alone does not supply a
   multi-file commit. Use filesystem-specific capabilities; fail closed when
   the durability guarantees cannot be established. Never include history in
   the package; preserve existing history and do not attach orphan sidecars.
3. Keep affected readers and writers behind the barrier during replacement.
   Publish consistent Session, Workspace and pin caches only after the full
   disk state matches the decision. An ordinary exception must either restore
   and verify the old snapshot before releasing admission, or keep the affected
   service unavailable for recovery; a partial rollback is not success.
4. After a process crash, acquire verified exclusive profile ownership and
   recover the journal **before** `_owned_lifespan` first loads Sessions or
   serves requests. An undecided transaction restores the old state; a durable
   commit decision completes the new state. Recovery is idempotent, validates
   manifest paths and hashes, and fails startup closed on ambiguity. A crash
   during recovery repeats the same decision. Neither power-loss durability
   nor cross-platform directory flush semantics may be assumed from `replace`.
5. A retry must look up the original operation identity and durable outcome;
   it may not replay an unknown effect. A completed identical operation may
   return its result. Changed input or changed target snapshot requires a new
   preflight and decision. Cleanup of journal material follows the durable
   outcome and is itself recoverable.

## Boundary and unresolved proof

The local journal is plausible only if every in-process path that can observe
or mutate the affected objects cooperates, and external processes are either
fenced or explicitly outside a supported deployment contract. Minimum likely
touch points are the migration module, `workspace.py`, Session read/save/cache
  and pin entry points in `session.py`, startup in `server.py`, and direct
  file readers/writers including retention and ticketed history backfill. Merely
wrapping the new HTTP endpoint does not cover mutable cached references,
already-reserved saves, retention raw reads or external processes. The full
set and a deadlock-free barrier remain unproven; this is not a claim that these
paths alone suffice or that a global lock should be shipped.

Acceptance needs deterministic fault injection before and after every journal,
decision, replacement and cache-publication boundary; repeated process death
and restart; concurrent read/write/ticket and target-change races; retry by
operation identity; history preservation; and platform durability/capability
evidence. An unsupported filesystem or failed recovery must not silently serve
partially migrated state. No such implementation or test has yet been made.

## Online journal versus offline exclusive import

These are design alternatives, not authorization or an implementation. Both
need a durable multi-file decision and startup recovery; neither derives
atomicity from individual `replace` calls.

* **Online journal:** add the journal and decision code to the migration module;
  add a cooperating admission boundary to Workspace reads/mutations and cache
  publication in `packages/core/workspace.py`, Session readers, mutable cache
  access, ticket reservation/draining and pin reads/writes in
  `packages/core/session.py`, and raw-file participants including retention in
  `packages/web/server.py` and `packages/core/history_identity_backfill.py`.
  Recovery belongs after `OwnerFence.claim` but before the first `list_all` in
  `_owned_lifespan`. While an affected package is committing, all participating
  operations must wait or fail explicitly, with ticket ordering and lock order
  proven deadlock-free. Existing users continue to use unaffected data only if
  their read/write paths are proven outside the affected boundary. A crash
  leaves a durable decision that recovery rolls back or completes before
  serving; no decision or unreadable metadata must fail closed. Existing
  per-Session tickets, `_STORE_LOCK`, `_PIN_LOCK`, pin revision, `OwnerFence`
  and reference-retention coordination may be reused but none individually
  supplies a transaction or fences already-reserved writers.
* **Offline exclusive import:** provide a separately authorized offline entry
  and journal in the migration module, using the same profile root as
  `server.lifespan`; acquire and hold the existing `OwnerFence`/`RuntimeLock`
  before checking or mutating the stores, and refuse when ownership is busy,
  unknown or unsupported. Read/revalidate directly from disk only after
  ownership and after proving all cooperating workers and outstanding writes
  are drained; do not reuse cache objects from a stopped instance. Stage and
  durably record the decision, replace files, verify them, and release ownership
  only after the operation is fully recovered. Integrate journal recovery in
  `server.py` after ownership claim and before `_owned_lifespan` loads Sessions,
  so a crash during the offline operation cannot lead to serving a partial
  package on the next start. This avoids an online multi-reader cache barrier
  while the service is truly stopped, but requires a deliberate offline window,
  unavailable HTTP/UI during import and an explicit operator-controlled stop
  and subsequent start. No such stop, import entry or start is authorized here.

`OwnerFence` currently fences the canonical Job runtime and participating legacy
writers. Its `RuntimeLock` is process-lifetime and prevents a second cooperating
owner, but it is not evidence that independent Session/Workspace file users,
non-cooperating processes, detached Workers, or external raw readers are absent.
An offline design must verify those boundaries or refuse; mere lock acquisition
does not prove an exclusive profile. Both designs need durable operation IDs,
preflight revalidation under the chosen boundary, power-loss/fault injection,
idempotent recovery and retry by the original identity. No cross-platform
directory flush or arbitrary external-reader guarantee has been established.

## Implemented online boundary and limits

### 2026-11-29 correction: candidate is not accepted

The earlier delivery incorrectly stated that the online phase was complete.
Its 121-test result did not cover old-ticket admission races, same-operation
concurrency, request identity binding, committed receipt failure, process
crashes, cross-store read consistency, or unrelated HTTP availability. Passing
those tests did not establish those properties. In particular, the baseline
`commit_package` takes `migration_write` before waiting for old save tickets,
while those tickets require `migration_read` in `_save_body`; and ticket
admission checked the blocked set separately from registration. Its broad
exception handler also rolls files back even after persisting `committed`.

This repair attempt changes the admission order, ties blocking and ticket
registration to the condition, rejects stale Session generations at the save
boundary, binds receipts to a request hash and only rolls forward a committed
decision. These changes are **uncommitted and incomplete**, and the focused
tests for those three cases do not establish full correctness. The
`test_unrelated_workspace_read_proceeds_while_transfer_writer_is_paused`
regression currently fails: the global migration writer blocks an unrelated
`workspace.get`. This is a direct violation of the later requirement that
unrelated operations remain usable. A blocking condition is also entered from
synchronous calls in asynchronous routes, which can block the event loop.

The required durable correction is to redesign the published view and
admission boundary, then test it through real isolated HTTP and process crash
restarts. At minimum, examine `server.py::api_list_sessions`,
`_workspace_view`, `api_get_workspace_sessions` and
`_retention_workdir_reference_snapshot`: these compose workspace, Session,
management and pin observations across separate calls and awaits. Merely
changing the global lock to per-ID locks cannot guarantee one-version results.
The store's cache objects are mutable and shared, the pin file is global, and
the sole store-read executor can be stalled by one waiting request. A safe
solution needs either a stable immutable published projection or scoped read
snapshots with well-defined lifetime and admission at these composite entry
points, plus a fail-fast retryable conflict for affected mutations. It must
not wait synchronously on the event loop. Operation journal and durable
receipt storage must also be reconciled with the requested single durable log,
and request confirmation must bind the target state, not just package digest.
Uncoordinated queues, live Workers, dependency-disable launch paths and
cross-process recovery still require independent proof. No deployment or
merge is authorized by this diagnostic.

The candidate adds a process-local migration reader/writer gate, a profile
`.workspace-transfer.lock`, and a durable `workspace-transfer-journal.json`.
Before an overwrite, affected Session IDs are blocked from reserving new save
tickets and existing per-Session tickets are drained. Session save bodies,
Workspace operations, Session list/get paths, pin operations and retention
record scans cooperate with the reader side of the gate. The writer stages old
and new metadata bytes for Workspace, Session records and pins, records a
prepared journal, replaces and verifies every file, records a committed
decision, clears caches, and retains a bounded idempotent receipt. A failure
restores old bytes; startup recovery runs after `OwnerFence.claim` and before
the first Session load, restoring a prepared journal or replaying a committed
one. The commit endpoint re-runs commit-mode preflight under the writer gate,
checks the expected package digest and operation identity, and requires the
existing administrator authentication plus `confirm: true`.

This does not claim to fence arbitrary non-cooperating raw readers or writers,
provider-native stores, detached old binaries, or a second machine. The file
lock only establishes a cooperating process boundary; the application must
still fail or remain unavailable when the journal is invalid or recovery is
ambiguous. The commit intentionally migrates metadata only: Session history,
queue/terminal/runtime state and excluded sidecars are preserved for overwrite
or absent for new IDs, and no Worker is started. The write boundary is not a
general profile transaction and does not alter shared authentication, UI or
deployment behavior.

## Source-value provenance

`server._build_session_params` materializes model, permission, thinking, effort,
prompt and plugin defaults from template/config into the Session record. The
record does not generally retain whether each value was explicitly supplied.
The user decided to transfer current saved values without reconstructing or
displaying their origin. States that are actually stored as unset or inherited
remain unset; no source or destination default is substituted.

## Read-only preflight safety correction

The first draft called the general adapter model validation helper. Some
adapters implement its model property by launching a CLI or reading native
provider files, so that call did not establish the required read-only and
isolated boundary. The initial isolated test cleared `PAN_*` but did not set a
separate `CODEX_HOME` or user profile. It is therefore unknown whether that
test read a real Codex catalog; no provider write was requested, but its
absence is not proven. This was inconsistent with the task's isolation rule.

The transfer preflight now inspects only static adapter declarations and cached
model values; missing or dynamically resolved data is reported as unknown and
blocks readiness. It does not call model discovery. Tests set owned HOME,
USERPROFILE and CODEX_HOME paths and replace the discovery properties with
fail-fast sentinels. Plugin preflight also uses the loaded manifest instead of
the ordinary refresh path, because refresh can reconcile durable inbox state;
it fails if the loaded manifest has changed. A direct test makes refresh fail
if called. Remaining risk: cached model data can become stale; the current
preflight rejects expired caches where an adapter declares a TTL, but cannot
prove freshness when an adapter does not expose one. The broader orphan
runtime and sidecar inventory is likewise not complete. Preflight reports this
as `residual_scan_incomplete`; `canCommit` is always false, while
`preflightReady` describes only the checks performed in this read-only phase.

The complete HTTP request has an explicitly decided no-write boundary. Existing
`GlobalAuthMiddleware` calls `auth.session(token)` and the route calls the
existing `principal`, which calls `authorized` and then `session` again.
`UserAuth.session` prunes expired sessions and may renew a valid login; both
can persist auth state, while its locking helper may create a lock file. The
MA confirmed that no writes means Workspace, Session, pins, history, queue,
runtime state and migration business records. Existing authentication renewal,
cleanup and lock behavior remains allowed and unchanged. Tests compare these
business files, not the auth store, before and after authenticated requests.

## Read-only API draft

`POST /api/workspace-transfer/export` takes `workspaceId` and optional boolean
`omitExternalReferences`. Without that explicit boolean it reports external
report references and refuses to produce a package. `POST
/api/workspace-transfer/preflight` takes `package` and optional `choices`
(`conflict`, `dependencies`, `omitExternalReferences`, and `names`). For
`conflict: "new_ids"`, `names` optionally contains `workspace` and `sessions`,
where `sessions` maps original package Session IDs to explicit new names.
Unknown IDs/fields, invalid names, duplicate names and occupied names are
rejected. `finalNames` maps each planned symbolic ID to its final name; the
source package is not changed. New identifiers in
its mapping are symbolic placeholders, not allocations. `preflightReady` covers
only currently implemented checks; the read-only endpoint always reports
`canCommit: false`, and `coordinationIssues` records unfinished work. The
separate `POST /api/workspace-transfer/commit` requires the same package,
choices, a matching `expectedDigest`, a caller-supplied `operationId` and
`confirm: true`; it re-runs commit-mode preflight under the online writer gate.
An unchanged package is a no-write result. All routes require the existing
authenticated user principal; no shared-auth path is added. This candidate does
not expose any other import or CLI entry.

The initial 17 tests were focused unit/store tests plus an owned TCP HTTP test
with application lifespan disabled; they did not establish full startup or a
real provider. The separate lifespan test starts the actual application in an
owned child and verifies authentication denial, accepted user authentication,
cross-origin Cookie denial and business-file snapshots. Its launcher isolates
the user and CLI homes, forbids subprocess/model discovery, substitutes inbox
recovery and plugin event binding, and stops the owned runtime. Consequently it
proves the real application lifespan with those explicit test substitutions; it
does not prove real plugin coordination, real model availability, external
providers, production data or eventual import atomicity.

## Online repair status (not an acceptance)

The isolated writer-pause regression now exercises an unrelated Workspace read
and an unrelated Session settings update over an owned TCP server. Its lifespan
is disabled, and the paused writer is a controlled gate rather than a complete
import. The original direct read regression and the new HTTP check pass. This
is evidence for those paths only; it is not a proof for all operations.

An overwrite confirmation previously survived a change to the target Session
configuration. The added regression recorded that failure and now passes after
binding the opaque confirmation digest to the observed target export, name and
relationship indexes, pins, package and choices. This snapshot is not a proof
that every runtime, dependency, filesystem or concurrent mutation is fenced.

The present worktree remains incomplete and must not be accepted or deployed:

* `migration_write` still holds a global reader gate across persistence and
  commit preflight. The unrelated fast paths cover only cached objects and
  selected projections; other Session and Workspace reads, retention and the
  shared store-read executor can still wait or receive a conflict. The current
  workspace projection copies the Session cache during each such read.
* The settings route can mutate a cached Session before it reserves a save
  ticket. Admission must protect the whole logical mutation, not merely the
  later persistence boundary. Clearing the cache cannot repair an already
  held reference. Coverage of management and global pin operations remains
  incomplete.
* Journal and receipts remain separate durable files. Recovery can clear all
  caches while unrelated operations continue, so its current interaction with
  the fast paths is not established. True child-process exits before and after
  the durable decision, including lost receipt and restart, are still needed.
* The existing owner deployment boundary and prevention of an unsupported
  external writer have not been proved by this repair. Do not assume the
  removed extra owner guard established that guarantee.

The old claim that the f940 candidate was fully accepted was incorrect: the
unrelated-read red test and the stale-confirmation red test disprove it. Both
raw failures and their subsequent focused runs are kept under the ignored
`.validation/workspace-transfer-online-repair/` directory. No final candidate
should be committed until the remaining visibility, recovery, owner and
life-cycle HTTP barriers are proved.

## Follow-up lifecycle barriers and recovery evidence

The isolated launcher now exercises the real commit HTTP endpoint with the
application lifespan enabled and file barriers installed only in that owned
test process. During both ticket-drain and first-write barriers, the test
completed an unrelated Workspace view, unrelated Session view and Session
settings update. The first version exposed a 409 response after an affected
Session's cached prompt had already changed. The settings route now admits a
logical mutation before accessing the mutable Session, and admission drains
already admitted mutations before tickets. The rejected update leaves its
prior cached value intact in that test; a separate ordered concurrency test
checks that an earlier admitted save completes before migration proceeds.
This protects the settings route, not every other Session mutation entry.

Full export after the HTTP commit exposed another real discrepancy: an unset
plugin selection became an explicit empty list. Both new-record and overwrite
projection now preserve the absent selection. The full package comparison is
retained in the test. The first launcher run also uncovered that serializing a
Session could request a model default; its isolated fixture now supplies an
explicit static default while keeping dynamic discovery fail-fast.

Two owned service processes were forcibly exited during the actual commit,
once after the first record write and once after the committed journal write.
Fresh service lifespans restored the old or new full exported package,
respectively; repeating the same operation then committed once or returned the
original receipt. A separate in-process concurrent request test checks same
and different payloads sharing one operation identity. These tests do not
establish power-loss durability on every filesystem, nor every recovery and
receipt-failure interleaving.

The remaining global gate, cache-copy, cold-read, retention, and other mutation
entry limitations listed above are still unresolved. In particular the held
settings lease is deliberately scoped to that HTTP settings route. No claim of
whole-service isolation, owner fencing or an acceptable final candidate
follows from these new tests.

The lifecycle barrier was extended to the normal Workspace list endpoint. It
currently returns `409 workspace_transfer_busy` while the writer is paused,
instead of a complete published list, and remains a red acceptance test. The
individual unrelated Workspace fast path is therefore insufficient for normal
navigation. The observed failure is retained in `aggregate-red.log` and its
JUnit companion under the ignored validation directory.

## Published Workspace navigation milestone

The real-lifespan `GET /api/workspaces` writer-barrier assertion is now green.
A single Workspace and relationship projection is captured for the commit
writer's lifetime; the list and Workspace detail endpoints use it while the
writer is active. The test checks old complete membership, unrelated Workspace
and Session views, unrelated settings updates, and the final full export.
Metadata loading is attempted before entering the writer gate. Shared HTTP
membership mutations now register a reader boundary before changing cached
relationships. This is a partial implementation: existing direct and indirect
mutation entry points have not all been audited, the projection is still built
under the global writer, and cold-cache races have not been excluded.

The same barrier now asserts that affected Session detail and Workspace-filtered
Session summary reads return a complete old view. Both separately return 409:
the red logs are `session-projection-red.log` and `session-list-red.log`, with
matching JUnit files. The earlier `aggregate-green.xml` therefore proves only
the requested Workspace-list milestone.

The workdir retention reference scan now holds one migration read boundary for
both Session and Workspace reference collection. An isolated thread test shows
the scan waits for a writer and then sees the existing workdir reference; it
does not prove the complete retention deletion workflow or nonblocking scans.
The global gate, receipt failure recovery and unrelated write interactions,
other mutable Session entry points, owner boundary, and cold-read behavior
remain open. Do not treat this worktree as a releasable candidate.

## Unified navigation matrix and cold-read experiment

The checked-in UI service `packages/web/src/services/api.ts` fetches the
Workspace rail via `GET /api/workspaces`, Session cards via `GET /api/sessions`
or `?summary=1`, and the selected Session via `GET /api/sessions/{id}` with
`view=metadata` by default or the full view explicitly. The direct server API
also exposes Workspace detail and Workspace members, and filtered Session
lists. Their response construction follows `workspace.list_all/get`,
`session.list_all/get`, `effective_workspace_ids`, management traversal and
`session_pin_state/projection`, with offloaded reads sharing the single
`_STORE_READ_EXECUTOR`.

The real-lifespan, real-commit matrix runs those reads in one write barrier,
and is repeated after evicting only an unrelated Session from the server cache.
It checks the unrelated settings write and its durable value after commit,
an affected settings rejection, and (when reads work) management and pins.
The original hot/cold red and the later experiment are preserved in
`navigation-matrix-hot-cold.xml` and `navigation-matrix-cold-fix.xml`.

The experiment records known pre-commit Session IDs once and permits a cold
unrelated Session lookup during transfer; direct full-detail loading and the
first settings load run off the event loop. It made the unrelated settings
write and its post-commit value pass even after deliberate eviction. Both matrix
cases still fail: Workspace members and filtered Session list receive 409;
Session list, summary, both detail variants, and unrelated metadata time out
because a previous read waits in the single store-read executor. Management
and pin assertions behind those failed responses remain unverified. This is
not a complete published-view implementation. The Session index only covers
IDs observed during capture, not arbitrary cold paths or every in-flight
mutation; it must not be treated as a proven owner or recovery fence.

The test insertion initially split an existing crash-test `try/finally`, which
caused a collection SyntaxError; the existing test was restored before the
matrix was run. Preserve `navigation-matrix-red.log` for that failed run and
rerun both real crash cases before making any acceptance claim.

## Prepared before-images and remaining read-view boundary

`_plan_records` captures old main-file bytes, but an isolated regression proves
they do not necessarily describe the live read view: an unsaved history entry
is visible via `session.history_page` yet absent from the prepared old bytes.
Using those bytes alone for full Session/history reads would lose data. History
paging also consults the live cache and companion JSONL; reopening the rewritten
main file during commit can combine versions. A valid approach needs a
request-lifetime version token and a compatible live-history view.

The cache write audit also found mutation-before-ticket paths beyond settings.
Report subscription endpoints in `packages/web/server.py` now acquire Session
mutation admission before changing cached subscriptions; the admission and
existing report subscription tests pass. Additional examples remain:
`packages/web/native_control_api.py` changes `adapter_config` before
`save_async`; `packages/core/qq_reports.py` changes the cached outbox before
saving; and `packages/core/worker.py` mutates usage jobs and other runtime
fields before saving. Their interaction with import must be fenced or proved
excluded; a ticket check alone is too late.

Imported workdir paths are now registered with the existing
`workdir_retention.reference_transaction` across final validation and commit,
with a barrier test checking the registration lifetime. This does not prove
the complete retention/deletion workflow.

Two implementation directions remain to evaluate, neither delivered here:

1. In-process request-pinned published metadata: `workspace_transfer.py`
   manages a generation and before-images; `session.py` and `workspace.py`
   provide old/new lookups, preserved live history and pins; `server.py` pins
   one view for each composite request. Mutation-before-save callers such as
   `native_control_api.py`, `qq_reports.py`, and `worker.py` need explicit
   admission or proof that existing fences exclude each path. These direct
   caller changes need auditing, including side effects and lock ordering.
2. Immutable metadata generations selected by a durable manifest, with a
   publication pointer and generation-pinned readers. This requires changes
   to Session, Workspace and pins read/write paths, retention scanners and
   startup/owner recovery, plus conversion and crash tests. It is a broader
   storage boundary than currently authorized; a manifest alone would not
   protect callers that bypass it.

The three navigation gate cases have not passed. Neither route has been proved
complete or safe, and the present worktree is not a candidate.

## Request-pinned read-view experiment

The shared GET/HEAD middleware now binds a request-lifetime metadata view;
Session and Workspace getters, lists, relationship traversal and pins consult
that view. It retains old metadata for affected Sessions, old Workspace and
pin projections, and uses the live Session history handle rather than the
prepared file as history. Existing active read holders are attached to the
captured view before commit writes, including readers that began before import
admission. The context propagates to the existing store-read executor. New-ID
HTTP tests hold the commit after the new Workspace file is on disk and verify
the target Workspace and Session are absent until publication.

The first nonempty unsaved-history HTTP regression showed that cache eviction
at publication discarded live history. Publication now carries the live
history and persistence cursor to the replacement metadata object; in-process
committed recovery also preserves live caches instead of clearing unrelated
objects. The hot/cold live-history matrix, pre-admission held-view test,
post-decision receipt recovery and restart tests passed in their recorded
focused runs. Their exact evidence is in `live-history-red.xml`,
`live-history-first-fix.xml`, `pre-admission-green.xml`, `live-recovery.xml`,
and `new-id-visibility.xml` under the ignored validation directory.

Session renames now reserve names against import admission and use the shared
read view for uniqueness checks; the hot/cold test and name-reservation test
passed. Extending that same HTTP matrix to an unrelated Workspace update
exposed another real failure: its existing global gate returns 409 during the
disk-write pause (`unrelated-workspace-write-red.xml`). Thus unrelated writes
are not yet generally available, and the logical writer gate still spans disk
I/O. The short capture/publication boundary is not proved against all entry
interleavings; in particular a read that starts as capture begins can still
reach an old gate before its holder is attached. The view keeps references to
unrelated Session objects, so arbitrary concurrent unrelated mutations require
further consistency analysis. Other direct mutation paths, full owner fencing,
recovery combined with unrelated writers, and actual disabled dependency
behavior are likewise not yet fully verified. No final acceptance is claimed.

The latest focused run `view-final-check.xml` includes the original real HTTP
barrier, both hot/cold matrix variants, new-ID visibility, unsaved history
after committed receipt recovery, old/pre-admission pinned views, both real
crash phases, and the name reservation ordering. It reports eight passes and
two failures; both failures are the unrelated Workspace update 409. An older
single-process fake-writer HTTP test initially timed out because it did not
install a published view; its setup now invokes the same view publication
helper as the real commit while retaining both of its existing assertions.

Reads entering while a writer is capturing a view now await capture off the
event loop and outside the dedicated store-read executor. That still has an
unproved race between the pending check and the first actual metadata access;
cancellation of a request with executor work in flight also needs an explicit
test. The logical writer gate still excludes unrelated Workspace mutations
through the slow write. Neither the observed green reads nor the added Session
rename admission demonstrate a generally correct nonblocking write boundary.

## Workspace mutation admission milestone

Workspace `create`, `update`, and the HTTP create/update paths now use an
entity-scoped Workspace mutation admission and per-Workspace write lock before
changing the live object. Name checks run inside that admission and include the
published view, so an import-reserved name returns a conflict without changing
the object. The save path rechecks the Workspace generation and restores the
old in-memory fields if persistence fails. An unrelated update publishes its
new name/dirs into the active read view without changing affected membership
or pins; an unrelated create gets a durable ID and is visible to new reads
before the import finishes. The real hot/cold navigation test now passes those
update, create, reserved-name and affected-write assertions. Existing Workspace
backend tests also pass.

Evidence is in `workspace-create-update.xml`, `workspace-mutator-full.xml`,
and `workspaces-backend.xml` under the ignored validation directory. This does
not yet cover Workspace order/delete races, all Session worker/native/QQ direct
mutators, cancellation while a read executor task runs, or complete owner
fencing during recovery. The migration gate still coordinates actual commit
disk writes; no claim is made that every unrelated operation is nonblocking.

The cancellation check is now covered by `cancelled-reader.xml`: a blocked
store-read task is cancelled, its worker is released, and a subsequent read
completes without leaving the single executor wedged. This verifies executor
cleanup, while the HTTP matrix verifies complete old/new metadata visibility.

The latest Workspace mutation matrix includes order and delete. Workspace order
is treated as a shared index operation and conflicts during import; an affected
Workspace delete conflicts before membership Session mutation. An unrelated
Workspace can be created, updated and deleted while the commit disk barrier is
held, and its durable values remain after publication. Evidence is in
`order-delete-green.xml` and `workspace-create-update.xml`.

The direct cache mutation audit now has a common guard in `Session.__setattr__`.
It rejects changes to names, prompts, relationships, subscriptions, adapter
configuration, queue fields and dependency overrides for affected cached
Sessions before a later save ticket can be reached, while allowing detached
read objects and the migration owner to construct replacement metadata. This
covers the pre-save mutation paths in `native_control_api.py`, `qq_reports.py`
and `worker.py` at their shared object boundary. The focused direct-mutator
test and combined suite pass in `final-recovery.xml` and `final-focused-2.xml`.

An isolated child process attempting to claim the same OwnerFence profile while
the parent owns it is rejected and leaves the owner epoch unchanged; evidence
is `owner-isolated-green.xml`. This is process-level fencing evidence, not a
full two-live-HTTP-server takeover test. Cancellation of a store-read task
already running in an executor still has no dedicated subprocess test; the
published view and navigation matrix cover complete old/new visibility but do
not prove cancellation cleanup for every caller.

The lifespan matrix now also covers Workspace order and delete. Order is a
shared Workspace index operation and is rejected while import owns the
published batch; deleting an affected Workspace is rejected before membership
Session mutation. An unrelated Workspace can be created, updated and deleted
while the disk write is held, and those values remain after commit. Evidence is
in `order-delete-green.xml`.

The cache mutation audit found that checking only `_reserve_save_ticket` was
too late for direct callers. `Session.__setattr__` now guards mutable cached
fields against an affected migration generation while allowing detached read
objects and the migration writer itself. This covers save-before-admission
paths used by `native_control_api.py`, `qq_reports.py` and `worker.py` at their
common cached-field boundary. A focused test attempts names, prompts,
relationships, subscriptions, adapter config, queue and dependency changes and
confirms no field changes. The combined focused suite, report subscription and
Workspace backend tests are green in `final-focused.xml`; crash, receipt,
retention and direct-mutation tests are in `final-recovery.xml`.

The remaining evidence boundary is explicit: each worker/native/QQ path does
not yet have a separately named HTTP scenario, and relies on the common cache
guard. Cancellation while a store executor task is already running has no
dedicated subprocess test, although the shared view keeps reads on one
complete generation. Startup owner fencing is installed before recovery and
watchdogs in `lifespan`, but a two-process same-directory takeover test is
still required for a complete online-import claim.

## Practical adaptation audit — not an accepted candidate

At Practical baseline `1dc68673ab080efbc2aab583ba24194213fe55e1`,
`packages.jobs.runtime_owner` and `packages.jobs.maintenance` do not exist.
Practical's `packages/web/server.py` lifespan starts its existing scheduler,
background-job recovery, watchdog and QQ services directly; it does not hold
the source branch's OwnerFence across recovery and serving. Its scheduler leader
is a scheduler-specific fence, not demonstrated to exclude other metadata
writers. The source test `test_lifespan_second_isolated_process_cannot_take_profile_owner`
therefore fails with `ModuleNotFoundError`. Replacing it with a mocked lock or
silently accepting a single process would not verify the required boundary.

A further source-candidate claim above is incorrect: `Session.__setattr__`
cannot guard an in-place mutation of a dict, list, set, or nested value.
`test_in_place_session_mutations_are_rejected_during_admission` reproduces
an unblocked `adapter_config[...]` change while admission blocks its Session.
Direct callers include `packages/web/native_control_api.py` (native passthrough),
`packages/core/qq_reports.py` (outbox record states), and
`packages/core/worker.py` (usage job dictionary updates). Their changes precede
the save ticket, so the affected live object can be polluted even if the save
is rejected. The test is intentionally red and must not be weakened.

Minimal potential resolutions require a separately reviewed single-owner
profile lifecycle fence and direct writer admission for the affected callers,
or an equivalent guarded mutable-state design proven against nested writes,
old references, cancellation, and recovery. The former requires adding or
porting a profile-wide owner implementation and potentially modifying those
three caller paths, outside the current eight-path whitelist. The latter may
fit the storage files but needs its own full semantic and cross-process proof;
neither has been established by this adaptation. No push or deploy is safe
until both failures and the exact-SHA acceptance are resolved.


## Two-line follow-up: incomplete

Native Control passthrough/configuration and QQ outbox claim/response now use
Session mutation admission around the in-place change and persistence; the
production-handler rejection tests run without provider effects. Worker usage
enrichment retry and malformed-job removal now have the same admission. This
is not an audit of all Worker nested mutations: queue, offline, usage and
other remaining call sites still require review. Do not claim the assignment
guard protects direct dict/list/set mutation.

The Practical adaptation adds a lifetime-held profile owner lock before
recovery and background service startup. An owned two-service HTTP test shows
a second process exits before business writes while the first remains usable.
Crash release, the full set of supported service entry points, lock-file
replacement, and other-platform behavior are not yet proved. This draft is not
a release candidate. Practical QQ integration also recorded three failures
for missing fake-upstream subscription calls; their cause remains unverified.
No changes in either tree should be considered accepted or deployed.


## Follow-up audit (in progress; supersedes earlier assignment-guard claim)

Nested dict and list writes do not pass through `Session.__setattr__`. The
production paths for Native Control configuration, QQ outbox claim/result,
Worker queue reservation/requeue/handoff, native settings, direct Steer,
branching, queue edit leases, queue enqueue/retry and zombie/kill/cleanup
now acquire Session admission before the relevant live mutation. Queue task
persistence also checks the Session generation before building its index.
Admission is retained through the associated save. Expired child-task context
leases are invalidated when the owning scope exits; they are not a durable
right to mutate after a later import.

The fake Catalog ordering failure in the combined self-queue regression was
traced to importing plugin runtime while Catalog was patched. The transfer
test now imports that runtime before installing its fake, and the two-test
order regression passes. Historical red evidence is retained. A separate
review of deferred queue Steer and Native Control cancellation is still open;
this section does not claim complete caller coverage or final acceptance.

Practical's lifecycle owner uses the Windows byte-range lock on the open
marker and a POSIX advisory lock on the opened profile directory, so replacing
the marker does not create a second POSIX lock domain. The contract assumes
all supported service instances use this lifecycle and the profile directory
itself is not removed or replaced while active. It is not a defense against
an uncooperative process writing directly or replacing the profile directory.
Windows two-service contention, owner-process exit release and marker replace
were exercised locally; POSIX behavior remains for platform CI to verify.


The deferred queue Steer task now acquires its own admission, independent of
the lifetime of the request that created it. Native configuration persistence
uses the durable save outcome so cancellation after a successful write does not
restore the old cache value. Direct tests cover cancellation while an actual
ordered save is paused, deferred task rejection after its parent's lease
expires, and a stale Session reference at requeue. Broader matrices and exact
commit evidence remain required.

The original Practical baseline also fails the standalone queue WebSocket
regression with 4401: its fixture supplies no authenticated identity. The
related regression fixture now provisions its isolated test account and uses
the normal same-origin authenticated handshake, without altering production
authentication or removing assertions. Baseline and fixed JUnit records are
retained in the ignored validation directory.

The manual-report path now admits the manager before compacting its live
receipt state, and validates both source and manager generations. Overwrite
preflight treats a still-registered Worker as residual even after its process
has exited, until lifecycle cleanup unregisters it; terminal persistence has
its own admission and generation check. Focused tests exercise both production
entries, plus the existing manual-report and Worker state suites.
Background Worker cleanup retains Session admission across unregister and its
final task-context save; a controlled barrier exercises this window without
waiting on unrelated Sessions.

CI repair safety note: a cache-policy probe was initially run as a bare ASGI
script rather than through the isolated pytest runner. The inspected worktree
Session and pin paths were absent, but the probe lacked the required fixture
boundary. Future HTTP probes for this task run via `scripts/run_tests_isolated.py`
and `tests/conftest.py`; `test_authenticated_summary_uses_global_auth_cache_policy`
is the repeatable check. It proves the actual authenticated response is
`no-store` with an ETag; it does not by itself prevent someone running an
unisolated script. No production data or profile is part of this check.

CI repair scheduling note: a queue test Job was unnecessarily cancelled after
its module's fallback port was mistaken for the effective test port. The
isolated runner allocates `PAN_TEST_HTTP_PORT` before pytest imports the module,
and conftest retains that test-only variable. Before starting or cancelling a
port-sensitive Job, inspect both the runner's child environment and the test
fixture's override; retain the Job's terminal result rather than inferring a
port from the module default. The allocated socket is released before the test
binds, so another process could claim that ephemeral port; the fixture checks
availability and fails rather than intentionally using a protected port.

### Practical CI closeout evidence: frozen 60e72973

Candidate `60e72973d0b4790ffa0d8b1e35ed5564a2774f85` combines the five
authorized migration commits on `c1cabc169129f3fc74f91144d5279d4d26d944c0`,
the owned Windows fixture repairs, the narrow history IPC fixes and the
authorized `16798564` Gateway/Core adaptation. Local combination JUnit reports
334 passing tests; Gateway/history/auth JUnit reports 89 passing tests, both
without failures, errors or skips. Earlier 163-test diagnostics included a
subsequently withdrawn remote fixture experiment and are not acceptance.

Remote run `46351523905` finished with Windows 3.12, Ubuntu and macOS successful.
The Windows 3.12 artifact has 6677 tests, zero failures/errors and 90 skips
(6587 passed). Windows 3.14 Job `141625938049` lost hosted-runner communication
while its test step was active. GitHub did not retain a downloadable job log
(`BlobNotFound`/404) or a 3.14 JUnit artifact. The test outcome is unknown;
there is no assertion traceback to justify a product fix, and resource or
test-related runner loss has not been excluded. This is not four-job success.

Raw available JUnit, job metadata, artifact manifest and terminal diagnostic
are retained locally under `.validation/run-46351523905/`. The structured
observer checked this exact SHA and original terminal run; its exit 1 correctly
represented run failure. Do not replay the ended run. Continue with a newly
frozen candidate and a fresh normal push, preserving the missing evidence and
all existing assertions, authentication gates and protected-service boundaries.
