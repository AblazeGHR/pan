# Bug record — selected Session transcript temporarily loses rows during summary refresh

日期：2026-09-22
范围：当前隔离 worktree 的前端 Session transcript/reconciliation 补修
分类：与 cold summary `historyTotal=0` / unknown card 回归分开；这是当前选中 Session 的历史窗口一致性缺陷。

## 现场记录

用户现场观察为：当前 Session 的大段既有历史暂时不可见，只剩连续 thinking 块和一条 assistant 文本；刚发出的 user 消息也可能消失；切换到其他 Session 再切回后消息恢复。证据截图路径已记录为：

`D:\project\Pan\data\attachments\ses_cf8fe1eaf6af6710-915f35db4241\upload_091098df072b4d839df71fde60b3a003.png`

本次审查没有打开、读取或修改该 practical attachment/data，也没有操作 8768、`Pan practical` 或 `Pan-main`。该现场缺陷不应归类为 Session 卡片的 cold summary 计数问题：卡片的 null/unknown 表示仍是另一条契约。

## 源码时序与根因

现场时序固定为：

1. 当前 Session 已有长的 `currentMessages`/loaded history。
2. 发送事务将 optimistic user 写入当前投影；随后 `worker.stream` 写入 thinking/assistant live rows，`worker.result` 对账 final，`worker.status` 收敛 idle。
3. 新增的 `session.summaryBackfillCompleted` handler 通过 300ms debounce 触发全局 `loadSessions()`；其它 session/result 事件也会共享这个 list refresh。
4. 修复前，`loadSessions()` 在 summary list response 返回后仍会把选中 Session 的 `history` 再喂给 `applyHistoryPageToState()`。兼容/陈旧 payload 只有尾部窗口时，它会把尾部当成 selected transcript 的权威页。
5. 另外，history window 的 epoch replacement 原先把“跨 epoch 且 revision 相等”视为足够新。延迟的旧 history page 因此可以替换整个 loaded window；`currentMessages` 随之只剩 thinking/final 尾部。切换 Session 会走 `selectSession()` 的 fresh history GET，所以看起来又恢复。

因此根因是“sidebar summary refresh 越权写 selected transcript”与“跨 epoch equal-revision stale page 未拒绝”的组合，不是 durable JSONL 消息内容被删除，也不是本次 cold summary count=0 修复本身。

## SESSION-HISTORY-DISAPPEAR-LIVE 追加线索：跨 Session history page 污染

主审补充的 practical 源码线索已纳入本调查。`applyHistoryPageToState(s, sessionId, page)` 在合并目标 Session 的 window 时，原先无条件从全局 `s.currentMessages` 推断 runtime rows；当当前选中的是 A、page 实际属于后台 B 时，就会把 A 的 optimistic/live rows 追加进 B 的 transcript。随后 A→B 切换会从已经污染的 B transcript 投影出错序、重复或表面缺行。

同一函数还无条件写入全局 `historyLoadEnd`、`hasMoreMessages`（以及 loading flags）。后台 B 的 page 因此可以覆盖当前 A 的分页游标；`summaryBackfillCompleted → loadSessions()` 虽然只触发 sidebar summary refresh，但它与后台 history page 并发时会扩大这个交错窗口。当前 `loadSessions()` 已不会直接重建 selected transcript，但 apply-history 入口仍必须独立保证 Session 隔离。

本次追加修复将 runtime adoption 限定为：目标 Session 已选中时才读取当前显示；目标在后台时只从该 Session 自己的 transcript/runtime 投影。`historyWindowStarts[sessionId]` 仍按目标 Session 更新，而 `historyLoadEnd`、`hasMoreMessages`、`historyLoading`、`initialLoading` 只在 `currentSessionId === sessionId` 时更新。

`recoverSessionHistory(sessionId)` 保持后台可达；它继续使用 per-Session `_historyRefreshSeq` 丢弃旧响应，并交给 epoch/revision merge gate 判断 page 是否权威，而不是通过禁止后台 recovery 来规避竞态。后端 `append_history()` 与 `replace_history()` 都递增持久化的 Session 级 `history_revision`；后者同时生成新 `history_epoch`。旧 JSON 缺失 revision 时从 0 开始，缺失 epoch 时使用稳定 `legacy:<session-id>`，正常 import/reimport 不会重置同一 Session 的 revision。因此跨 epoch 的严格 `incomingRevision > currentRevision` 有明确依据；相同 revision 只能按 ambiguous/stale 拒绝。

## 当前修复

- `loadSessions()` 现在把 `summary=1` 限定为 session/card metadata reconciliation；不会用 list response 重建 selected `currentMessages` 或 transcript。
- 选中 Session 的已有 history、`historyStart`、`historyEpoch`、`historyRevision` 从当前 projection/transcript 保留；兼容 payload 中的 partial history 不能覆盖它。
- 真正的 history 仍只通过 `selectSession()`、`refreshCurrentSessionHistory()`、`loadOlderMessages()` 的请求序列和 window merge 入口更新。
- 跨 epoch 的 history replacement 只有在 `incomingRevision > currentRevision` 时接受；equal-revision 跨 epoch 响应标记为 ambiguous/stale 并拒绝。
- `session.summaryBackfillCompleted` 仍保留为卡片 metadata refresh trigger，因此 backfill 后卡片可收敛，但不会触碰聊天窗口；selected Session 真正不存在时仍保留原有清空选择行为。

追加的确定性回归同时覆盖：A 选中时 B 的 background history page 与未完成的 `loadSessions()`/summary refresh 交错、A 的 optimistic/runtime rows 不得进入 B、A 的分页游标不得被 B 覆盖，以及随后 A→B 切换不能显示污染内容。

另外覆盖后台 terminal `worker.result → recoverSessionHistory(B)` 的延迟返回、后台 rejected page 不得清理 A 的 loading flags，以及 A/B role/content 相同但附加 identity 字段不同的 same-shaped page 不得把 A 对象写回 B。

## 回归测试

新增确定性 Vitest 覆盖：

- 长历史 + optimistic user + stream/result/status 与 `summaryBackfillCompleted`、session list refresh、history refresh、延迟旧 history response 交错；任何阶段不得丢既有行或新 user，A→B→A 后 `currentMessages` 的 role/content 序列一致。
- summary 兼容 payload 携带只有尾部两行的 history 时，不得替换 selected chat。
- 后台 terminal recovery、后台 rejected page 和 same-shaped background page 的跨 Session 隔离。

红测曾观察到 selected transcript 从 16 行缩为 `thinking + final` 两行，也观察到后台 B page 将 A 的分页游标改写为 B 的 start；修复后上述场景均通过。现有 history/window/epoch、终态对账和 virtualizer stable-key 测试也通过；本缺陷的修复不改变 `ChatMessages` 的虚拟列表数据源，只阻止错误的 store window replacement。
## 2026-12-15：PRACTICAL-TRANSCRIPT-REFRESH-20261215（候选调查，尚未由 MA 验收）

### 本轮边界与历史记录

冻结基线为 `577bc9bd3644960ec525f85cf44b53f53d5d667c`，工作树为
`D:/project/pan-worktrees/practical-transcript-refresh-20261215`，候选分支为
`fix/practical-transcript-refresh-20261215`。本节仅描述合成 CLI、真实隔离
FastAPI/Worker/WS/Chromium 的本轮结果；没有读取现场聊天、真实 profile、
provider 或 practical 的数据，没有操作 8767/8768、push、部署及实用服务。

上文 2026-09-22 的 summary-list 越权写 transcript、跨 Session adoption 和
跨 epoch equal-revision 缺陷是历史问题。`2205bcdd`、`4b291e04`、`68ef2fba`
和 `7b51db6d` 为调查线索，不是本轮修复的充分证据。尤其已有 Delta E2E
只在生成完成后 reload，不能证明生成过程中 reload 的一致性。
`audit/FIELD_TABLE.md` 是旧基线记录：当前 Codex adapter 的 text/thinking
已经保留 `nativeItemId`，不能继续按该旧文档的无身份描述推断本轮行为。

### 冻结基线的确定性证据

证据目录统一为 `D:/project/Pan/.workflow/practical-transcript-refresh-20261215`。
`baseline-race-unit.log` 记录新增的四项原版失败（其余 238 项通过）：首次
server epoch 迟到清除已见文本；不同 native identity 的同文 canonical/live
被误配；最后完成的 native item 不在列表尾部时 result 改写了其兄弟行；
空 Thinking 产生可展开的空 disclosure。没有削弱或删除原有断言。

最终基线浏览器证据为 `baseline-browser-final-natural/evidence.json` 和
`baseline-browser-final-race/evidence.json`，均使用首次构建的基线生产产物。
自然时序中 reload 后文本在 CLI 完成前恢复并增长，但空 Thinking 展示失败，
终态投影 21 行、持久对应行 5 行，手动刷新前未收敛。受控时序让真实首个
WS snapshot 等待 3 秒，正常累计 Delta 先到；快照到达后 store 丢失正文，
聊天 assistant 节点出现 15 个缺失采样，后续累计 Delta 到达才恢复。
`after-late-snapshot.png` 和 `empty-thinking.png` 保留对应状态。

CLI 逐阶段 gate 为 `refresh-{prefix,resumed,growth,empty,final}-{ready,release}`：
先发 prefix，整页 reload，累计正文恢复，保留一段不继续发 Delta 的窗口，
再连续增长；发 16 个独立空 thinking，再把 `empty:0` 更新为非空；发重复的
同一 native item 和另一真实身份的同文 item；最后让已在前面的 `refresh-body`
完成并发布 result/idle。每阶段读取实际 store 和 DOM，终态再对照真实 history。

首个未认证 E2E 因旧 harness 缺少登录返回 401，不属于产品红灯；失败证据
保留在 `baseline-browser`。测试服务器现在仅在本合成模式下初始化 runtime
内的测试 UserAuth，浏览器通过既有登录入口取得 Cookie。没有绕开生产认证。
第一次组合脚本因 PowerShell 将 Vitest stderr 当成异常而未跑到浏览器，原
日志保留；后续 Python runner 分别保存每阶段退出码，红测不再跳过浏览器。
早期 DOM 探针误把侧栏预览当作聊天文本，相关 `baseline-browser-*` 的旧
“无消失帧”结论无效；最终探针只读取 `.message-row-assistant .msg.assistant`，
同时独立记录 `storePrefix`，最终两份证据已使用此修正。

### 本轮根因与合并规则

1. `acceptServerEpoch()` 把初次得知 epoch 也视为进程替换，清空先到的 live
   buffer/runtime。只有原 epoch 为 null 且所有现有 buffer/terminal 均明确声明
   同一新 epoch 时保留它们；已知 epoch 变化、未知或冲突来源仍走原退休规则。
2. native item 以首次出现的位置预留显示槽位；完成事件可逆序到达。
   `reconcileWorkerResult()` 原来只改写列表最后的 assistant。候选在本任务
   buffer 记录最近完成 envelope 的显式 item 身份，优先选它；如果它后面还有
   未完成的 assistant，则保留旧的 task-local tail 对账。权威完成区间的 final
   证明也使用同一结果行。没有按正文猜测终态 item 或合并不同身份。
3. `runtimeRowCompatible()` 原先先接受同文，忽略两侧显式 native/block 身份
   冲突。候选先拒绝这些冲突，继续使用原有 task、generation、epoch、revision、
   coverage 与绝对 offset 门禁。
4. Codex adapter 的 `extract_assistant_blocks()` 不持久化空 thinking，而实时
   `worker.stream` 原样转发它，前端 converter 保留该身份并产生空行；渲染分组
   随后展示空 disclosure。候选只在 ChatMessages 的展示投影隐藏纯空 thinking，
   store/buffer 不丢占位身份；后续同一 item 非空会正常显示。非空正文、Thinking、
   tool 和具有非空结构 parts 的行仍保留。

### 已确认的后端边界和未确认的现场表现

同一 `same-a` completion 重发在实时 converter 中幂等，但当前 Worker
`packages/core/worker.py::_read_stdout` 的 assistant 分支每次调用
`adapter.extract_assistant_blocks()` 后 append；本合成输入因此在持久页得到两条
不同 Pan messageId、相同 nativeItemId 的同文行。另一 `same-b` 也必须保留。
本任务后端只读，候选不删除这些已持久化行，最终验收应比较持久行与实时投影，
不能为了少一条而按内容去重。这个入口及合成事件是交给 MA 的后端线索。

本轮复现了“终态多出实时残留行”，但没有证据把用户所说未知角色的 `msg`
精确映射为某个事件：MessageBubble 对未专门处理的 role 使用 assistant 展示，
而本轮额外行有明确 assistant/thinking 身份。现场是否另有 CLI/WS 未知 role
仍未确认；需要的最小脱敏信息是出问题任务的 adapter/版本、该行的 role、
kind、nativeItemId/blockId/messageId（可一致映射匿名值），以及相邻 result、
status、history 的 epoch/revision/绝对 offset 和事件先后；无需正文或真实 profile。
验收以三项可观察症状为准；现场原始 role 未识别不构成额外合并前置条件。
第 2 项必须补齐同一 run 完成后额外块与实际 page.reload 后消失的 DOM/store
对照，修后同输入须无需手动刷新收敛。候选与集成继续由 MA 独立验收。

### 验证入口和候选状态

在 `packages/web` 执行相关 Vitest：

```text
pnpm exec vitest run src/stores/sessionStore.terminalTransient.test.ts src/stores/sessionStore.consistency.test.ts src/stores/sessionStore.interleaving.test.ts src/stores/sessionStore.refresh.test.ts src/stores/sessionStore.live.test.ts src/hooks/useWebSocket.test.tsx src/components/chat/ChatMessages.test.tsx
pnpm build
```

真实隔离 Chromium 在仓库根执行：

```text
node packages/web/e2e/delta-block-regression.e2e.mjs --transcript-refresh
node packages/web/e2e/delta-block-regression.e2e.mjs --transcript-refresh --snapshot-race
```

设置 `PAN_REFRESH_EVIDENCE` 为独立的新目录；否则沿用脚本 test-results 路径。
固定隔离端口为 8765，脚本启动前检查可绑定、校验 server identity 的 checkout /
sessionDir / port，关闭自有浏览器与服务后再次检查端口可绑定。生产产物须先由
本候选构建；不得手改 dist。候选完整测试、构建和修后浏览器的结果待本轮 Job
终态核验后追加，当前不宣称全绿或 MA 验收通过。
### 2026-12-15 终态 anchor 补充（同轮修复迭代）

首次候选的 315 项 Vitest 与 build 通过，但真实自然时序仍有 21/5 的投影差异，
因此该候选不能交付。`candidate-diagnostic/evidence.json` 进一步记录了 buffer
的 `finalItemId=refresh-body`、`historyStartOffset=0` 和 completedRuns：最终 item
选择已经正确，残留由另一个独立条件导致。当前 Worker 会在正文后追加
`kind=terminal` 的持久行，coverage 的尾行因此不再是 assistant。冷启动的
`convergeCompletedRuns()` 仍要求尾行 assistant，导致整个 scope 一直待收敛。

`terminal-anchor-red.log` 新增真实 terminal 结构的红测：匹配的持久 terminal
未能收敛（1 failed / 37 passed），wrong-terminal、missing-anchor、stale 三个
拒绝路径保持通过。补修只接受 coverage 尾部与 result.historyTerminalId 相同
的 done terminal，并沿其 anchorMessageId 找到唯一已加载 assistant，再核对
final item 显式身份和完整 user 边界。匹配运行时身份的范围也限定为这一已证明
的任务区间，不把其它已加载任务的同 native ID 当证明。无 anchor、错 terminal、
旧 coverage 或未加载 user 边界继续保留 runtime，不把 uncertain 当成功。

最终基线晚到快照中的 15 个 DOM 缺失采样包括 **10 个 requestAnimationFrame
采样**，时间范围约 3410.1–3573.7 ms；store 有 19 个缺失采样。
浏览器回归另追加真实旧 history 响应跨 result/idle 迟到、权威终态 history 暂缓
交付的窗口，分别检查 terminal-before-history 截图、连续 DOM/store 轨迹及最终
持久行一致性。HTTP 响应只延迟交付，不改正文、身份、epoch、revision 或服务器
持久状态；route fulfilment 完成后才移除 handler。
### 2026-12-15 已核验的候选检查

持久 Job `job_c3efb1c40832c2fb8c34cbb2` 原终态 completed / exit 0；Registry
核验 `processTreeEnded=true`、`notificationState=delivered`。7 个相关 Vitest 文件
共 319 项通过，build exit 0，自然与晚到 snapshot 两条真实 Chromium 均通过。
`candidate-browser-{natural,race}-v2/evidence.json` 各自记录 5/5 持久投影一致、
空占位后续变非空、不同身份同文保留、已显示正文的 DOM/store 无消失采样。

Job `job_602b6c12b6c9f1fa3e341c38` 原终态 completed / exit 0，进程树结束、
通知已送达。`final-unit.log` 再核验 319 项通过，`final-build.log` 为最终生产
构建入口；`final-browser-natural/evidence.json` 与 `final-browser-race/evidence.json`
保持所有门禁通过。两者的真实旧 history 为 revision 1 / total 421，终态 history
为 revision 7 / total 427，分别延后交付并跨 Delta/result/idle 检查。额外的 427
行总数含既有 420 行、当前 user、5 个 provider 行及持久 terminal 行，不能拿
总行数 427 与 provider 子集 5 混作分母。

`final-original-delta/evidence.json` 还保留原有 TypeScript/diff 大代码块、Thinking
增量时阅读位置、窄屏及键盘滚动断言，4 个 stage 通过；两种代码各只挂载 21
行，clipboardMatchesCanonical=true、liveReadingPositionPreserved=true。
所有上述浏览器记录 `errors=[]`、`cleanup.portFree=true`，未使用真实 provider。

MA 补充验收后，第 2 项按完成后额外块及整页刷新消失的可观察行为核验；
未确认现场原始 role 只限制根因外推，不限制同症状的修复验收。新增同一 run
真正 `page.reload()` 前后的 DOM/store 和截图对照，结果另在本节末追加。

终态 reload 对照的首个重建 Job `job_3bc78851e8dcfa3ce65d0d24` 未进入浏览器：
恢复基线生产类型后，候选新增 terminal-anchor 测试仍引用新字段 finalItemId，
TypeScript exit 2。`source-restoration.json` 证明候选生产文件字节恢复，finally
中的候选 build exit 0。持久 runner 已将该测试文件纳入相同冻结/恢复清单，
不删除、改弱候选测试，也不把构建失败计作产品红灯；后续运行独立证据目录。

`job_9e95ce98e7e4b9b38d8b5987` 重建成功，三次未控制 summary 时序的基线运行均
没有复现终态残留（5/5）；不能用这些运行替代 21/5 红灯。runner 在达到三次
上限后停止，finally 恢复四份候选文件并成功重建。对比已保留的 21/5 轨迹，
前者 live buffer 的 historyStartOffset=421，后者 cold buffer 的起点为 0。

因此追加 `--cold-summary`：只延后 reload 后首个真实 summary HTTP 响应至真实
WS snapshot 处理后，再以原字节交付，固定“worker 的 task boundary 比 Session
summary 更早建立”的冷启动路径；不制造 WS 事件、不直接改 store。该路径与
`--snapshot-race` 分开运行，前者固定终态残留，后者固定首次 epoch 晚到清空。
同一 run 终态先记录投影与 DOM、截图，再真正 page.reload、读取 history 和
DOM、截图；已落盘的同 native ID / 不同 durable ID 行保留，不算刷新消失块。

`job_6786c7c1e127e63030f3ef47` 的新增 harness 首次 snapshot 回调误把已导入的
Promise 版 `setTimeout` 按 callback API 调用，Node 退出，未形成浏览器产品结论。
已改成 `setTimeout(100).then(...)`，避免与该文件既有 timers/promises 导入冲突；
`node --check` 通过，源码恢复哈希一致、候选 rebuild exit 0，Job 原终态的
processTreeEnded=true 且一次绑定检查确认 8765 已释放。失败日志继续保留。

### 2026-12-15 最终同一 run reload 红绿对照与交付门禁

`job_8757c60e6da85d8f8aa2b1ca` 原终态 completed / exit 0，已在通知后核验
processTreeEnded=true、notificationState=delivered。runner v4 在基线阶段预期
接纳红灯退出码，再明确要求同 run 存在刷新删除的额外行，最后候选必须全绿；
该 Job exit 0 不表示基线通过。

| 可观察症状 | 冻结基线 | 修复候选 |
|---|---|---|
| reload 后先见 Delta，晚到初次 snapshot 又清空正文 | `baseline-reload-proof-race-v4`：DOM 缺失 14 个采样，store 也丢失；后续 Delta 恢复 | `candidate-reload-proof-race-v4`：DOM/store 全程保留，继续增长 |
| 完成后额外块，手动整页刷新即消失 | `baseline-reload-proof-v4-1`：完成投影 21、持久 provider 行 5；同 run 真正 page.reload 后为 5，消失 16 行 | `candidate-reload-proof-v4`：未手动刷新已为 5/5，随后 reload 仍为 5/5 |
| 连续空 Thinking、刷新后消失 | 基线实时 16 个空占位，完成后残留 15，DOM 为 `15 thinking blocks`，reload 后空行 0 | 实时 store 保留 16 个占位身份但空 disclosure 为 0，empty:0 后续变非空正常显示；终态空行 0 |

每个 evidence.json 均有 `beforeTerminalReload` / `afterTerminalReload` 的 store
行和 DOM 文本，及 `completed-before-reload.png` / `completed-after-reload.png`。
基线同一 run 的 assistant 正文 DOM 在最终结果后额外显示一条
`legitimate identical reply`；reload 后这一额外块消失，合法持久三条同文行
仍在。store 精确差异为 15 个空 thinking 加 1 个多余 assistant，共 16 行。
候选无需刷新即没有这些 runtime 残留，也保留三条持久同文行以及非空 thinking。
不据这些合成事件反推用户现场原始 role。

基线与候选均记录 errors=[]、cleanup.portFree=true。基线与候选生产 build
分别为 `baseline-reload-proof-build-v4.log` / `candidate-reload-proof-build-v4.log`，
均 exit 0；`source-restoration.json` 记录四份临时回置文件的候选恢复哈希。
未改变生产源码之后，既有最终 319 项 Vitest、原始 Delta E2E 的通过证据仍适用。
累计 `git diff --check` 与提交路径白名单核对作为提交前最后检查。

重跑确定入口：先在 packages/web 执行 pnpm build，然后在仓库根执行
`node packages/web/e2e/delta-block-regression.e2e.mjs --transcript-refresh --cold-summary`
和 `node packages/web/e2e/delta-block-regression.e2e.mjs --transcript-refresh --snapshot-race`。
使用全新 PAN_REFRESH_EVIDENCE 目录；同样输入可在基线和候选比较。整个冻结／
恢复／对照脚本为 workflow 目录的 reload-proof-v4.py；临时回置文件在 finally
精确恢复后才构建候选，不切分支、不改 Git 历史、不动 practical/main。

三项可观察症状在合成隔离链路均有修前红、修后绿。尚未覆盖真实 provider、
真实用户现场数据、远端三平台 CI 或 MA 独立验收；这些不冒充本轮已通过。
后端同 nativeItemId 的重复完成事件落为不同 durable messageId 的问题仍只读
报告，未修改或掩盖。候选仅供 MA 独立验收，未合并、未 push、未部署。

## 2026-12-27：刷新时 CLI 暂停在增量之间

冻结 Practical `97323f73063da040621e2c76e11b84db70597c63` 已包含 `464c38cf`。
原用例在刷新后先释放 CLI，让它发出新的累计文本，再断言正文恢复。这个用例能验证
迟到快照与终态收敛，但没有要求浏览器在完全没有新 provider 事件时恢复输入前缀。
当正文仍处于未完成的增量、CLI 正在等工具时，历史页没有这一段，重连快照过去也没有。

新红测的同一个 Worker 先发部分正文并停在 `refresh-prefix-ready`。真实
`page.reload()` 后，等待登录态、Session 选择及新 WebSocket 快照；保持 provider
闸门关闭，要求聊天正文节点和 store 两者恢复。冻结版两者均未恢复。诊断日志与截图
入口为 `.workflow/practical-delta-recovery-latency-20261227/baseline-silent-owned/runtime`。
首版能恢复 store 和正文，随后冷历史载入时正文节点仍可能消失。附加几何探针显示，
丢失时浏览器已在底部，store 保有正文；尝试强制初始滚动依然未修复。实际是冷端没有
历史窗口时回退到 offset 0，迟到的持久页从较高 offset 开始，恢复行被排在已加载
历史之前。快照现在附带 Worker 已记录的本轮历史起点，只给本轮恢复行确定顺序。
同一冷启动时序中，旧页、工具输出与终态交错后正文缺失采样降到 0。原浏览器断言和
阅读定位保持原样。

恢复使用活跃 Worker 内存中的有界展示事件，绑定服务器 epoch、Worker 世代和执行
序号。客户端在快照边界一次重建，随后继续应用新事件；同连接收到更新的事件后不以
旧边界回滚。设置、工具命令、审批和队列不会通过此恢复路径重放。完成记录仍由持久
history/result 承担。超出单 Worker 或快照容量时不把截断的事件冒充完整恢复。
浏览器跨服务重启的未完成正文恢复不属于该进程内契约。

生产构建后运行既有 `packages/web/e2e/delta-block-regression.e2e.mjs`
的 `--transcript-refresh --cold-summary`（默认含静默窗口红绿检查）和
`--transcript-refresh --snapshot-race`（真实 Delta 先于快照）；另以 Vitest
覆盖 additive Delta 已先到、重复快照及世代不匹配。必须核对中间可见帧、store、
持久终态、测试进程及端口清理，不能只凭最终正文出现。

同轮性能调查发现 `broadcast` 在继续读取下一批 Worker 输出前，会等待
`link-projection` 两线程池，即使当前回复没有潜在行内链接。用占满的处理池
构造可重复的等待。纯文本现在跳过该池，可能含链接的事件保留原投影与文件权限路径。
真实环境是否还同时受历史读盘、落盘、WebSocket 发送队列或 Markdown 排版拖慢，
需要按阶段计时。此单项改动不证明所有现场卡顿均已消除。
