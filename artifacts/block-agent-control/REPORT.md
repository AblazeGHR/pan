# Block agent control candidate

Worktree: `D:/project/pan-worktrees/practical-block-agent-control-20261201`
Branch: `fix/practical-block-agent-control`
Baseline: `5245e62c1f381a331014132a86e463159e9fcfb4`

## Contract and implementation

The UI calls the setting **Block agent control** (禁止 Agent 操作). The persisted
`readonly_session` and API `readonlySession` keys remain unchanged. The existing
managed-relationship requirement and compare-and-set protection remain intact.

Core IPC and validated remote MCP bind an Agent actor. Authenticated HTTP/WS
bind the existing user actor. Message `source`, `sourceSessionId`, names and
request headers do not establish user authority. The existing transport
allowlists and managed-access checks are retained; the added target fence only
rejects mutations of protected targets. It covers explicit Session IDs, Worker
addressing, existing handoff destinations, native reimport matches, and existing
scheduled/background records. Direct readonly checks use the same actor at
queue editing, Steer, MsgBridge, reimport, native control and Job admission.
Terminal tools resolve the Session associated with the actual terminal before
input/close/detach; reads remain possible.

Worker stdout/watchdog/consumer loops explicitly clear the spawning tool actor.
The flag therefore does not turn normal Worker consumption, user-enabled
notifications, or authorized user queue/configuration operations into Agent
tool calls. Pause, Illegal, native ownership, unknown receipts, in-flight
states, edit leases, existing management and login requirements remain separate.

## Red evidence

Baseline production build: Job `job_0f119cf4ddd260b229881cb8`, exit 0.
Real baseline reproduction: Job `job_1c2e01e7c2df8553414ddf24`, exit 1.

`red/browser.json`, `red/manage.png` and `red/queue-preview.png` show that the
online toggle itself worked, while queue preview hid the Edit action.
`red/live.json` records the actual user queue-edit `readonly_session` rejection,
Agent sends admitted with spoofed sources, and the manager Agent successfully
clearing the flag. The owned server port was released. This reproduces the
actual restriction location rather than attributing it to POST /api/readonly.

Early fixture failures (invalid Session names and assuming /api/send returned
queueItemId) did not reach the defect. The fixture now uses valid names and
reads original IDs from the canonical queue projection.

## Green evidence and reproducibility

`green/live.json` and `green/browser.json` record real isolated HTTP, local IPC,
production Chromium, bound stdio MCP, user queue editing, report configuration
changes and restoration, 12 Agent source-spoof negative controls (manager,
unrestricted other Agent and self), Agent PATCH/flag-clear rejection, online
idle/running switches and actual fakeCLI consumption of user messages while
protected. Real remote MCP uses its synthetic Access JWT/JWKS fixture and
verifies protected writes fail, reads work, and the user switch restores writes.
No real model, account or channel is used.

Primary tests: `tests/test_block_agent_control_http.py`, the new remote test in
`tests/test_mcp_remote_parity.py`, and `tests/test_readonly_session.py`.
Run Python checks through `scripts/run_tests_isolated.py` with the absolute
project interpreter. Use `--basetemp` under this artifact directory, never real
data/profile or 8767/8768. Build `packages/web` first. Terminal real ConPTY tests
also need `npm ci` in `packages/core/terminal/emulator_sidecar` (package-lock).
The temporary profiles and raw runtime secrets are excluded by `.gitignore`.

Job logs are retained locally in this folder and at
`D:/project/Pan/data/background_jobs/logs/<jobId>.log`. All listed terminal
notifications were addressed to this TA `ses_c4580ff8fda552bb`.

Verified runs:

| Layer | Job | Result |
| --- | --- | --- |
| HTTP/IPC/Chromium/stdio + remote MCP | `job_cbc905bece80855f37ea45a2` | 2 passed, exit 0 |
| Focused UI | `job_3a5e326607b67cda1ebe162e` | 105 passed, exit 0 |
| Final build + queue/composer UI | `job_0614d1dce68dc6eedc8327e4` | build 94 compressed assets; 94 passed, 1 existing skip; exit 0 |
| Final combined backend + HTTP/IPC/Chromium/stdio/remote MCP/real ConPTY | `job_d68cb2812a8be9a58415a522` | 333 passed, 6 warnings, no skips/failures; exit 0 |

Final backend result: `acceptance.xml` (JUnit). The 6 warnings are existing
Pydantic/Starlette/MCP deprecations; no assertion was reduced to suppress them.
The frontend skip is the existing CBC direct-Steer/native-TUI test at
`packages/web/src/components/chat/InputRow.test.tsx:280`. No skip was added.

Earlier extended backend run `job_bb9409a9560670ae82ce3054` recorded 320
passes and 10 failures. Nine terminal validation-order failures were corrected
without weakening invalid-input gates. The remaining real ConPTY creation
failure was diagnosed as missing sidecar dependencies, not bypassed or skipped.
`job_b271bed3ae3d5fd9db257be1` retains its `sidecar-dependency-missing` traceback.
`job_1ae630e22cb212ff5af56dce` installed the package-lock dependencies with npm ci,
exit 0. `job_ff6711ff9cdf71c802f20643` was an unsuccessful pnpm frozen-lock attempt
in this npm-locked directory; no lockfile was changed.

## Corrections made during implementation

An overbroad textual replacement briefly changed compatibility projections and
an assignment. It was caught before commit, restored, and prevented by actor-
independent storage/API projection assertions and Python compile checks.
The browser fixture initially left an edit lease in flight by closing before
the release response. It now explicitly cancels and requires the original
release HTTP response to be 200 before shutdown; provider consumption is checked
from actual received records, not an idle status alone.
The terminal fence initially queried the service before invalid-input checks.
It now runs after validation and before effects; zero-service-call assertions
for invalid control/base64 remain, and protected terminal input has its own test.

## Boundaries for MA

Candidate source/test/build evidence does not constitute independent MA or
human acceptance. No main/practical refs, real service, user data/profile,
8767/8768, rotation implementation or rotation regression was changed. No
history rewrite, deployment, real migration or provider acceptance is claimed.
External skill copies were not synchronized. The same-user local IPC boundary
is retained; this feature is not an OS sandbox against arbitrary filesystem
access or possession of a real user credential.
