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

## Final validation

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
