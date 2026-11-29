# CP-X5 current-main checkpoint

## Decision and provenance

The ordinary-terminal source port is small and clean. Rev2 opens `terminal.local` on
Linux and macOS behind a dedicated, branch/path-limited CI workflow; the final support
claim remains conditional on that workflow's exact-SHA green runs. This is a reviewable
source checkpoint until both native runners produce the required evidence.

- Worktree: `D:/project/pan-worktrees/cp-x5-main-checkpoint`.
- Branch: `feat/cp-x5-main-checkpoint`.
- Main baseline: `d9fcc2f87d716453d70c41a93b11d6a9fbb90a8d`.
- Common ancestor: `c9dc621a01ccb568878c8a37297c034cbaec18de`; baseline has 251 later commits.
- No terminal-core changes between the common ancestor and this main baseline.
- File source: `91c13c29f2fb0a0c12099de46a817a4c5000bedb`, not a branch merge.
  Reused terminal contracts/service/emulator, POSIX PTY/bootstrap/local host,
  POSIX emulator ProcessOwner adapter, and two direct PTY/host test files.
  The only ProcessOwner change is optional `pass_fds` for the gated PTY bootstrap.
- `07970dc4` and historical CI `41684546135` are provenance only. No historical
  CI count is current candidate evidence. No service lifecycle, old CI workflow,
  execution host or Job implementation was imported.
- Old dirty bridge worktree was inspected read-only and preserved. Its uncommitted
  CBC/Kimi experiments were not copied. The reviewed older host/PTY prerequisites
  (`f60903af`/`c4e21864`) are represented by the known final host source above.

## Product support matrix for this checkpoint

| Platform | Ordinary TerminalService | CBC Session TUI | Kimi Session TUI | Codex Session TUI | Durable detach |
| --- | --- | --- | --- | --- | --- |
| Windows | Existing ConPTY path, `terminal.local=true` | Existing implementation retained | Existing implementation retained | Existing implementation retained | Existing capability retained |
| Linux | POSIX PTY + local host, `terminal.local=true` after dedicated CI | Explicitly unsupported | Explicitly unsupported | Explicitly unsupported | Unsupported |
| macOS | POSIX PTY + local host, `terminal.local=true` after dedicated CI | Explicitly unsupported | Explicitly unsupported | Explicitly unsupported | Unsupported |
| Other | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported |

Windows adapter behavior is retained, not re-certified against real providers.
`terminal.native` remains the Windows-only aggregate. No adapter bridge is changed.
`terminal.local` separately gates ordinary REST/WS runtime and navigation/deep links.
Unknown ordinary capability denies entry before API polling; legacy capability
fallback behavior is otherwise preserved. Platform rejection precedes native
Session lookup and worker spawn. REST reports `501 unsupported_platform`; WS uses
the same ready gate. Session creation still rejects Native Control on POSIX.

## Ownership and user behavior

POSIX host uses the existing registry, attachments, control leases, PtyRuntime,
OutputLog, RunnerEmulatorBridge and original Node emulator. Snapshot cursors are
sidecar applied cursors, not producer offsets. PTY resize and emulator confirmation
remain separate. No new parser, ledger, secret store or persistent transport exists.

POSIX terminals are service-owned and non-durable. Browser disconnect releases
attachments; it does not transfer process ownership. Service exit/restart cannot
restore an old terminal. Missing runtime/owner stays cleanup-failed/unknown, keeps
its identity, and cannot respawn the same registry ID. Unknown cleanup retains the
original resource; stale PID/PGID never grants signal authority. Detach is refused.
An explicit POSIX UI note describes this boundary if admission is later enabled.

## Current validation

All Python commands use `D:/project/Pan/.venv/Scripts/python.exe` and
`scripts/run_tests_isolated.py`; only disposable data and non8767/8768 ports are used.

- Frontend dependency install: `pnpm install --frozen-lockfile`, exit 0.
- Emulator dependency install: `npm ci --ignore-scripts`, exit 0, existing exact lock.
- Frontend focused tests: `pnpm test:unit src/views/TerminalPanel.test.tsx
  src/components/layout/viewEntries.capability.test.ts src/stores/platformStore.test.ts`,
  exit 0, 27 passed. These are component contracts, not browser evidence.
- `pnpm build`: exit 0, 98 precompressed assets verified; normal bundle warnings.
- Initial Windows core selection: 71 passed / 28 skipped / 3 failed. The three
  failures were capability key expectations while tests were still being updated.
  They remain documented, not reclassified as passing.
- `tests/test_x5_checkpoint.py`: exit 0, 8 passed. Includes the actual product server
  lifespan, issued temporary auth, public HTTP and WebSocket denial, Origin denial,
  real ConPTY shell input over authenticated WS, built React route in isolated
  Chromium, control acquisition, snapshot request, desktop and narrow viewport.
  No API routing mocks or real provider were used. The owned server was stopped.
- Updated capability + product entrance selection: exit 0, 36 passed in 21.95s;
  JUnit `.pytest_cache/cp-x5-admission.xml`.
- Final expanded Windows regression: Pan Job `job_0ffccd7dcb3d908507f8e62a`,
  target/creator `ses_910b5729d802bc2a`, completed with exit code 0 and process-tree
  cleanup confirmed. Result: **386 passed, 27 skipped, 1 warning** in 199.34s.
  JUnit target `.pytest_cache/cp-x5-windows-regression.xml`; the warning is the
  existing `record_property`/xunit2 compatibility warning.
- Rev2 adds `.github/workflows/cp-x5-posix.yml`, restricted to pushes of this
  candidate branch and terminal/platform/web/test paths. It builds React, installs the
  sidecar and Chromium, then runs the real POSIX PTY/owner, authenticated HTTP/WS and
  production Chromium test set on `ubuntu-latest` and `macos-latest`. Existing
  `platform-fast` and other core workflows remain unchanged.
- Rev2 target evidence is pending the authorized candidate push and exact-SHA CI run.

Setup corrections: the sidecar ships an npm lock, so frozen pnpm correctly refused
to install without its own lock; corrected to `npm ci`, without changing lockfiles.
A new test's heterogeneous capability cases initially failed TypeScript checking;
the cases now have the explicit `CapabilityMap | null` type and the build passes.
The permanent checks are lockfile-specific install commands and the normal build.
Two read/append commands also used repository-relative paths from the frontend
working directory and failed before changing files. Subsequent document edits use
absolute paths through apply_patch; repository inspections run from the explicit
root. This prevents a frontend cwd from silently selecting a different file. These
setup failures did not alter protected worktrees, product state or existing data.

## Remaining work and acceptance boundary

1. Complete the dedicated Linux/macOS exact-SHA workflow and inspect JUnit/artifacts.
   A green workflow is required before treating either POSIX platform as supported.
2. Freeze candidate SHA, run three-platform imports/collection/contract subset and
   Windows ownership/emulator/TerminalService regression. Only MA decides acceptance
   and integration. No changes to main/practical refs, push, merge or deployment.

Engineering estimate (not measured acceptance): the dedicated workflow should provide
the first low-cost Linux/macOS evidence; CI availability and unexpected PTY cleanup
differences can still extend the work. The remaining blocker is exact-SHA evidence,
not 251-commit textual rebase conflicts.

CBC/Kimi migration is deliberately not selected: direct ConPTY construction,
Windows guard cleanup and command quoting need adapter-specific adaptation; the
old synthetic resident CLI trials had unresolved EOF/event/result failures. Reusing
that dirty factory would import unproven behavior. Allow roughly one to three
additional days for synthetic bridge diagnosis and target contracts, with no
real-provider claim. Lifecycle/Job/auth semantic changes are not required for this
ordinary-terminal checkpoint; if they become necessary, stop and report a blocker.
