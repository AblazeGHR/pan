# Workspace metadata transfer UI — TA candidate evidence

Base: `82c437ad8918abb1a5c4c1b7de6664c73425b464`.
Branch: `feat/workspace-transfer-ui-20261202`.
Checkout: `D:/project/pan-worktrees/workspace-transfer-ui-20261202`.

This is a TA candidate. MA integration, exact-SHA remote CI, deployment, real-data migration and human acceptance remain separate.

## Behavior and scope

- Every persisted Workspace row menu has an ordinary “导入 / 导出” action. Export downloads that selected Workspace's JSON package.
- Import reads the chosen file and sends the unmodified package with initially empty choices to the real administrator preflight endpoint. The menu anchor is not an import destination.
- Server issues and the complete server plan are visible. Conflict modes use the backend's preserve/overwrite/new_ids/cancel vocabulary. Name choices are exposed for new_ids; dependency disable/remove controls are tied only to the backend's supported unavailable-model/template/plugin issue paths. External subscription omission requires an explicit checkbox.
- Editing choices invalidates confirmation. Confirmation uses `preflightReady`, independent of read-only `canCommit=false`, and sends the exact package, choices and server digest.
- Commit captures one operationId and request body. Concurrent submit is ignored. An unconfirmed response retains that original request for explicit retry; it never silently generates another operation. An explicit server rejection requires a new preflight.
- A page-owned local UI host and store survive rail/drawer unmounts and responsive replacement. The dialog can close while committing; the page status button reopens progress or the confirmed receipt. This retention is for the current loaded page, not browser reload recovery.
- The three narrow API wrappers use the existing request background flag, avoiding the foreground scheduling gate. Ordinary credentials and administrator enforcement are preserved.
- Confirmed imports refresh Workspace and Session lists. Refresh failure preserves the successful receipt and is reported separately.
- Production changes are limited to WorkspaceRail, two local transfer implementation files and additive types/wrappers beside Workspace APIs in services/api.ts. Common fetch behavior, BAC paths, production backend and shared authentication are unchanged.

## Initial candidate validation (2ebe6d3c)

Run from the checkout with the existing Pan Python environment:

```powershell
& D:/project/Pan/.venv/Scripts/python.exe packages/web/e2e/run-workspace-transfer.py
```

The runner checks its Node executable and pnpm CLI before running commands; on this workstation pnpm's CLI is at `D:/node_npm/node_global/node_modules/pnpm/bin/pnpm.cjs`.

Pan Job: `job_fd7d26cce28541bf6f081d22`.
Notification target: `ses_98fc36cc9c43eb43`.
Original terminal event: `job_fd7d26cce28541bf6f081d22:terminal`.
Registry and original notification both report completed, exit 0; notification delivered and process tree ended.
Log: `D:/project/Pan/data/background_jobs/logs/job_fd7d26cce28541bf6f081d22.log`.

| Layer | Evidence |
| --- | --- |
| Production build | `pnpm build`: TypeScript, Vite and compressed-asset verification passed |
| Direct units and rail regression | 6 files, 53 tests passed; original retry identity, duplicate prevention, changed choices, cancelled plan recovery, rejected preflight/commit, refresh failure, authorization and foreground scheduling covered |
| Real HTTP / Chromium | 5 scenario groups passed, no page errors, 3 explicit real commit requests |
| Desktop | 1440 × 900: JSON download; malformed JSON; real blocked preflight; explicit new-ID/name selection; commit; Workspace/Session refresh |
| Slow commit | Real server handler held at an owned test barrier; dialog dismissed, workspace navigation continued, unrelated Read all POST returned 200 before release; final receipt remained accessible |
| Narrow viewport | 390 × 844: responsive receipt survived rail replacement; Workspace menu, preflight, explicit import and success verified; screenshots inspected |
| Isolation / cleanup | Dynamic port 63652; independent data, homes and browser context; identity checked against exact checkout/runtime; final cleanup reports no remaining listener |

Final browser runtime: `packages/web/test-results/workspace-transfer-1796143332357872400/`.
Entry points: `artifacts/results.json`, `cleanup.json`, `artifacts/blocked-preflight.png`, `artifacts/committed-and-refreshed.png`, `artifacts/slow-commit-unrelated-read-all.png`, `artifacts/mobile-ready.png`, `artifacts/mobile-committed.png`.
Runtime outputs remain ignored and local. The committed evidence contains only synthetic-fixture descriptions, counts, commands and identities; no real user data or credentials.

## Preserved validation corrections

- Job `job_994bf3f54e1ecf3219a9e685` could not spawn: the initial PowerShell executable path was assumed instead of checked (`WinError 2`). No build/test ran in that attempt. The durable runner uses the verified Python entry point and checks its command dependencies before executing them; the final run demonstrates this path. A future missing dependency raises before server startup.
- Job `job_b5b01942fdc31a44e3616118` correctly stopped at TypeScript checks for possibly absent indexed elements. Explicit element guards and optional call indexing fixed those source/test errors; the final production build and normal commit hook verify them.
- Job `job_a70dbfa7a05075efe9ebf97a` stopped before browser work because the fixture identity probe lacked authentication. The fixture runner now performs a real administrator login, attaches its token to that read-only probe, and checks HTTP status before reading identity. Production auth was not changed. Final real HTTP/Chromium validation passed through this exact path.
- Failure logs and per-run directories were retained; no assertions were weakened. Executable locations and installed tools remain workstation prerequisites; checks stop on drift. The candidate does not establish remote CI or production acceptance.

## MA review correction: operation identity on ordinary HTTP

The initial candidate used `crypto.randomUUID()` before its request error handler. Chromium's loopback origin provided a secure context, so that validation missed ordinary HTTP/Tailscale API availability. Without randomUUID the confirmation promise rejected before sending the request, leaving no visible result. This violated the requirement for usable confirmation and explicit failure feedback.

The durable correction is local to `workspaceTransferState.ts`: prepare the request inside a guarded block, generate 16 random bytes with `crypto.getRandomValues`, and encode them as 32 lowercase hex digits after `wtx_`. There is no insecure randomness fallback. Preparation failure reports a visible error and sends no request; the reviewed plan remains available. Unknown-outcome retry continues to use the originally captured complete request and operation identity.

Regression protection:

- `WorkspaceTransfer.test.tsx` removes randomUUID, checks exact 16-byte hex encoding and confirms that original retry uses the same body while calling the random source only once.
- A failing random source must produce the dialog's visible error, with no API submission or loss of the reviewed plan.
- Red Job `job_e15ab60da6d5598bcdd455b7` reproduced both failures against the previous implementation: 2 failed, 9 passed, exit 1. Its original terminal notice and Registry were checked. Log: `D:/project/Pan/data/background_jobs/logs/job_e15ab60da6d5598bcdd455b7.log`.
- The original real-Chromium suite now removes randomUUID with an init script and asserts getRandomValues remains available before all export/preflight/commit scenarios. This simulates the relevant API availability while retaining the real isolated backend; it does not claim a live Tailscale test.

Fix commit: `982017ab81152d1b6adbe4b3aa05942ababfde4e` (normal TypeScript commit hook passed).
Practical combination source: exact `18aed45ff38d90c0a79ee18d65db03a37ba082e9`.
Combination commit: `e5a8a3826a08488354a6fcbfacb63f8f251b76f0`, created only on this TA branch, preserving both parents and BAC. Relative to Practical, production API changes remain only the 58-line additive Workspace transfer block; no production backend or common fetch changes were added by this task.

Combination validation Jobs target `ses_98fc36cc9c43eb43`:

- `job_b58f2d0099574e3ba83f9595`: production build, direct/rail units and original isolated Chromium suite with randomUUID unavailable.
- `job_420a09ace2c20f9a0daa08c2`: isolated `tests/test_workspace_transfer.py`, `tests/test_bac_job_boundary.py`, `tests/test_block_agent_workspace.py`, `tests/test_block_agent_control_http.py`; JUnit at `packages/web/test-results/workspace-transfer-bac-combination.xml`.

UI combination Job `job_b58f2d0099574e3ba83f9595` completed with exit 0. Its original terminal notice and Registry agree; notification delivered and process tree ended. Production build passed; 6 test files / 55 tests passed, including both formerly red regressions. All 5 original Chromium scenario groups passed with randomUUID explicitly unavailable, with no page errors. Browser runtime: `packages/web/test-results/workspace-transfer-1796143582417137600/`; entry points are `artifacts/results.json`, screenshots and `cleanup.json`. The mobile committed screenshot was inspected. UI Job log: `D:/project/Pan/data/background_jobs/logs/job_b58f2d0099574e3ba83f9595.log`.

UI runtime cleanup confirmed port `52477` has no remaining listener.

BAC/transfer contract Job `job_420a09ace2c20f9a0daa08c2` failed with exit 1: 105 tests, 103 passed, 2 failed, 0 errors, 0 skips. Original terminal notice and Registry agree; notification delivered and process tree ended. Both failures are `tests/test_workspace_transfer.py::test_lifespan_navigation_matrix_during_actual_commit[False/True]`, at line 706. In each case the only recorded failure is `unrelated-workspace-delete`: deleting a newly created unrelated workspace during the actual held commit returns `workspace_transfer_busy` / “Metadata is being published; retry the request”, where the test requires successful deletion. All selected BAC tests passed. Raw log: `D:/project/Pan/data/background_jobs/logs/job_420a09ace2c20f9a0daa08c2.log`; JUnit: `packages/web/test-results/workspace-transfer-bac-combination.xml`.

Scope classification: the backend packages and affected tests have no diff between the specified Practical commit and this candidate. Static inspection points to the workspace deletion/membership checks and migration read gate; this is a backend concurrency behavior, separate from operation identity generation. An independent Practical-only baseline execution has not been performed, so this evidence does not claim that the failure was reproduced on that baseline. No backend fix, assertion change, skip or retry-until-green was introduced. The candidate's combined backend validation is explicitly red and requires MA disposition under the requested “do not change backend” boundary.

Availability or failure of the browser's random source remains explicit; there is no submission when identity preparation fails. Page reload recovery, live Tailscale, remote CI, deployment and real-data migration remain outside the verified boundary.
