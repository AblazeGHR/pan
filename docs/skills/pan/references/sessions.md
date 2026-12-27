# Session 与队列

## 创建与派发

先确认当前客户端暴露的工具及权限。用 session_id 标识 Session，worker_id 只标识临时进程。新 Session 可由 session_create 创建；创建和执行分开。创建者启用 autoClaimCreated 时，Pan 尝试自动建立管理关系，建立关系时同时配置默认报告路由。agent_assign 的访问检查依配置而定，不保证无条件接管。

| 需要 | 接口与回执 |
|---|---|
| 新任务 | `agent_assign(session_id, text, task_id)`。用稳定的 task_id 区分业务任务。queued 表示受理，pending 表示在途；已有结果可能直接返回。 |
| 补充当前任务、改变要求或纠错 | `agent_send_force`。保留同一发送事务的 client_message_id。 |
| 明确留待当前任务结束的独立后续 | `agent_send`。 |
| 具体归属或路由异常 | 根据现有回执和权限查看管理链、暂停与锁。需要改变归属时确认授权和目标。正常报告由 Pan 自动送达，无需手动接收。 |

任务书与报告处理见 [MA](ma.md)。明确未送达与结果未知要分开，未知时先用原身份对账，不盲目重发。

Illegal Session 的当前任务补充同样持久入队并锁定，Force 不等同于取消 Illegal。只有显式 Wake（原子发消息、解自己的 Illegal 锁、置队首）、手动解锁或 Start/Restart 才可按有效 ready 条件恢复；保留 owner/unknown、Pause、Manual、报告策略和 lease 的原作用范围。

发送来源由可信发送 Session 与 managedBy 祖先链分类：发往自己的 MA 或更高祖先标为 Report，其余保持 MA；不按正文前缀猜身份，不改变访问/claim/订阅。显式上行仍保留原 task 信封、附件和幂等/force 回执，并遵守 Stop reports。Behavior → Auto report 只控制回答的自动汇报：MA 默认开，System/真用户默认关；插件按注册声明默认（未声明 false），各插件独立覆盖。执行入场持久快照决定本轮行为；Report 输入回答不会再次自动汇报，避免回流循环。契约与恢复/混合批次规则见 source-aware-auto-report（仓库 source-aware-auto-report.md）。

force 返回 queued/accepted/rejected/unknown；accepted 仅为 CLI admission，
不是模型已消费。unknown 保留原事务，禁止自动重发或降级 restart；明确拒绝后
可显式重试原 item。delayed restart 优先，锁、Pause everything、Stop reports
自动锁与编辑租约仍有效。self_queue 以同一 adapter 能力选择 Steer/idle handoff/
无能力 fallback，未来 adapter 不需要专用分支。详见
[HTTP force/Steer 契约](http-api.md)。

T-040 任务关联规则（单 Session、单 Worker、FIFO）：`agent_assign(...,
task_id="T-001")` 入队时把 `T-001` 设为该 Session 的持久活动任务。随后
`agent_send`/`agent_send_force` 在入队时复制这个 taskId 到自己的 queue item，
所以连续普通消息可以共同回传 `T-001`，但每条消息仍是独立的 FIFO item，不会被
assign 幂等去重。新的 assign（如 `T-002`）入队后立即切换活动上下文，后续 send
继承 `T-002`。正式任务完成或终止后只清空仍等于该 taskId 的活动上下文；已入队的
普通消息保留自己入队时的快照，之后的新 send 得到 `null`。这只清理路由关联，不
清理 CLI/session history，因此不改变普通多轮会话的上下文行为。

活动上下文和 queue item 一起持久化。Worker 重启/恢复只恢复未完成的正式 queue
item；不会从 `lastResult`、history 或“最近任务”猜测已完成任务。单 Worker 的
FIFO 保证切换顺序：旧任务的已入队普通消息仍先处理，新的 assign 及其后续消息按
队列顺序处理。`queueItemId` 仍只是内部技术 ID，不是业务编号；本语义不引入
`sourceQueueItemId`、`deliveryUnitId` 或事件模型。

### 定向读取历史正文

推荐 `session_get(session_id, limit=50)`：默认 `roles=["user","assistant","tool"]`、`tool_output="command_only"`。`roles` 可任意组合 user、assistant、tool、thinking；空数组不返回正文。thinking 必须显式选择，工具存储输出必须指定 `tool_output="include_output"`。command_only 仅保留工具名及可确认的 command/cmd 字符串；未知/截断旧格式不猜测参数，其他参数、parts、rawContent、output 字段均不透传。include_output 只返回持久化 content，不能补出未保存的 provider 输出。

`limit` 在筛选后应用，正数最多 200；原 `limit=0`/省略参数保留全量所选历史兼容语义，结果大小不受限，大历史务必指定正数。冷 JSONL 正数分页扫描的内存为 O(limit + 单条记录)，不 hydrate 全历史；精确总数仍需扫描历史，旧内嵌 JSON 记录有单文件解析成本。`historyTotal` 是原始总数，`historyFilteredTotal` 是筛选后总数。按 `nextBefore`（原始历史排他位置）向前翻页，保持相同筛选，null 表示结束；不得拿 messageId 代替 before。并发追加不移动旧位置；发现 epoch/revision 改变时重新开始，以免历史替换导致位置失效；扫描期间变动返回 history_changed。

`session_message_get(session_id, message_id)` 使用同一投影。仅使用既有 `pan:...` 持久 ID；历史无规范 ID 的行返回 `identityKind=legacy_unaddressable` 且不伪造 messageId。旧 positional/native ID 返回 invalid_message_id；目标 Session 不存在返回 session_not_found；ID 不在目标 Session/重复歧义返回 message_not_found；被筛选隐藏的 thinking 返回 message_filtered，需显式 `roles=["thinking"]`。读取不回填 ID、不写历史。两项 MCP 读取均先执行 managed 权限检查，拒绝为 permission_denied；HTTP 为本机可信管理员接口，不能把它视作带 manager 认证的外部入口。

history 投影不带 summary 正文预览。lastResult 保留状态/终态身份和（选择 assistant 时的）最终 result 正文，剔除其他 provider 字段；history 筛选不将 lastResult 当历史行计数。底层 Dashboard 默认 full/history API 兼容路径保持原行为，不应当作安全筛选工具的替代。

### 目标 Session 历史搜索

推荐 `session_history_search(session_id, query="error", limit=50)`。复用已有 `/api/history/search` 的 FTS messages 模式，限定目标 Session，不提供全局搜索；先过既有 managed 权限检查，每页均重新检查。`roles` 默认 user/assistant/tool，`tool_output` 默认 command_only；thinking 必须显式选择，工具完整存储正文必须 `tool_output="include_output"`。command_only 在索引匹配、片段提取及分页之前应用与 session_get 相同的保守工具名/command/cmd 投影；输出专属文本不会命中或影响分页，其他工具参数不会被默认搜索。该模式不是匹配完整输出后再隐藏 snippet。

query 是去首尾空白后的大小写不敏感字面子串（非正则/FTS 查询语法），最长 512 字符。`limit` 默认 50，限制为 1..100；返回 hits 中的有界 snippet、role、持久 messageId、messageIndex 和历史版本，不返回完整正文或 parts。需要完整选中消息时用 `session_message_get` 并保持对应 roles/tool_output。旧无规范 Pan ID 的记录跳过，不回填、不伪造 ID。空 query/空 roles 返回空结果，目标不存在沿用 HTTP `error="Session not found"`；HTTP detail 错误原样透传。

沿 `nextCursor` 续读，保持 Session、query、limit、roles、tool_output 相同，null 代表结束；游标签名且 15 分钟有效。历史版本、索引重建或选项变化可能使其失效，`detail.code=history_search_cursor_expired` 时从无 cursor 重新搜索。搜索不新增轮询或后台索引；复用同一可丢弃 SQLite 文件及既有按需更新/可验证 append proof。工具 command 派生分区按需启用，与原始工具分区分别缓存且共存；索引 schema 升为 4，首次使用按既有机制重建可丢弃索引，不迁移规范历史。输出有界不等于冷索引建立内存/延迟有界；首次/变化后的索引建立沿用既有加载成本。

### 模型目录与声明能力

推荐 `model_catalog(adapter="codex")` 集中读取一个 adapter 的服务缓存模型及已声明能力；省略 adapter 返回已注册 adapter 的各自目录，不扫描或聚合账号。可传 session_id，省略时绑定 PAN_AGENT_SESSION_ID；在读取前使用既有 managed 权限检查。没有 Session 身份时沿用公共模型元数据工具的读取语义。HTTP 为可信本机管理员接口，不将 session_id 当 HTTP 身份认证。

该工具 **不触发发现或刷新**：只读现有 `_cached_models` 或字面 `supported_models` 声明。冷动态源返回 models=[]、modelList.status=unknown；这不表示没有模型。需要既有发现行为时仍使用 `model_list(adapter=...)`，其兼容契约未变；目录本身不会代调该工具。列出的 ID 仅代表缓存可选项，不保证当前账号授权、余额、provider 可达或付费模型实际可用。

`capabilities` 的 resume/fork/nativeSteer/nativeInterrupt/steerReceipt 仅投影 adapter 已声明布尔值，缺失为 value=null/status=unknown，false 保持 false。supportedSettings、executionModes 与 adapterEffortValues 均标明 adapter scope，不表示每个模型支持。动态默认值不读取时 defaultModel 为 unknown，不从列表第一项推断。逐模型 effort 仅取已有明确 model_efforts；Codex 复用现有 models_cache.json 解析器的逐模型声明，其他未声明项 unknown，不用通用 effort 补齐。旧停用的 oneshot 与现有服务配置一样不列为执行模式。

每个字段提供 source/status/scope。modelList.origin 以及源数据更新时间未记录时明确 unknown/null；freshness 的 fresh/stale/ageSeconds/ttlSeconds 只描述已有进程模型缓存 TTL，不代表上游数据新鲜度，缺少可靠时间则 unknown。倍率仅投影可直接读取的字面声明，缺失绝不填 x1；动态 getter 可能读取凭据，目录不调用。尤其 CBC 的倍率刷新依赖当前账号 JWT，目录也不使用缺乏当前账号绑定证明的暖倍率缓存，故该来源在目录中保持 unknown；原 API 的倍率功能不改。倍率 freshness 目前 unknown。目录不读凭据、不跨账号收集、不创建新缓存/轮询、不启动 CLI、不调用模型。安全元数据 hook 失败时不返回原异常内容，缺失字段降级 unknown。

## 自己的队列与显式操作

仅在确有提前处理消息的需求时使用。

- `self_queue_read()` 返回自己的可消费队列项。TA 报告只返回原 ID/type/source，不返回正文、result、snippet、parts、附件文本或任意 envelope；其他非 report 消息的既有正文/元数据读取不变。读取本身不消费。报告推荐先用 `report_consume()`，由真实 CLI 交接/history 表明正文进入 context 的时点。
- `self_queue_consume(item_id)` 按读取所得的原 ID 提前消费，可打断当前任务。接口不接受 Session 参数；身份来自 Pan 为本地 stdio MCP 注入的可信调用者上下文，远程无绑定身份的调用不可用。
- 带逐项锁、全体锁、Stop reports 实际自动锁、编辑租约，以及 Pause everything 阻止的项不可见、不可消费；不会返回隐藏项的正文、ID、数量、队列位置或整体 revision。Stop reports 只隐藏实际锁定的 Agent 报告，通道提醒和显式通知沿用原规则；UI 显式解锁后可恢复可见。消费会复检当前限制并遵守最终交接 gate。
- 只有 `ok=true, status=consumed` 证明原消息已实际交给 CLI；这不是任务完成报告。`pending`、`unconfirmed` 不表示成功。调用可能因为打断当前任务而失去响应；再次使用**同一原 ID**只查已有意图或持久回执，不重新发送正文或伪造新消息。不确定交接不会自动重投；待确认项继续受阻，需由用户调查处置。
- `status=rejected, retryable=true` 表示本次可证明未写入或被明确拒绝，保留原 item，允许显式按同一原 ID 重试；真正未知结果禁止自动重投。拒绝/未知由控制写入边界与结构化回执判断，不按错误文字猜测。空闲且具备原生消费能力的 Worker 复用正常队列交接，不额外重启。
- 此接口只读和消费自己的队列，不提供编辑、删除或别的 Session 队列控制。原 source/taskId/channel/envelope/parts/message 身份由原 item 与既有交接回执保留。

### Illegal 与显式唤醒（2026-10-20）

Illegal / 待恢复 Session 会自动 Illegal 锁定所有后续新入队消息，包括 agent、assign、插件、报告与 Job 通知。普通发送、群发及正文“继续”不自动恢复。手动解锁至少一条消息或手动 Start/Restart 才允许有效继任恢复；Manual、Pause、lease 与 native owner 等 gate 保持独立。

显式 Wake 使用 `POST /api/sessions/wake`，同次持久化“发送 Behavior 配置的消息、解除其 Illegal 锁、置于队首”，再调度。UI 多选 Wake、启动恢复、定时恢复统一此操作，不能用普通 send/broadcast 模拟。相同去重 ID 不重发、重排或重新解锁。Oneshot Worker 模式已停用入口，历史配置解析为 stream；实现保留，Job 的 one-shot 调度不受影响。

## 延迟重启

- Worker 的 **Delayed restart**（Settings 的 Worker 区及顶栏时钟按钮）会等待当前任务完整结束，再在有效 idle 边界优先于队列续派执行；与 settings 自动重启合并，重复点击幂等。无 Worker 时按 Restart 的 start 语义处理；pending/执行中/失败/取消状态可观察。它不抢占运行、终态保存/报告或立即 kill/restart/force，只在本次 Pan 服务进程内有效。HTTP 字段与状态见 http-api.md。
- Agent 独立入口：`agent_restart_delayed(session_id)` 请求现有活 Worker 在有效 idle 边界重启，`agent_restart_delayed_status(session_id)` 只读查证。running 等终态持久化、报告及队列清理完成，idle 立即调度；不是按秒定时。请求不改 model/settings，不 claim；self/managed 权限与既有 agent 工具一致。无活 Worker 或 Illegal 返回错误（已接受的 restart 正在退役旧进程时重复请求只读回原回执），不启动离线 Worker、不授权恢复；Pause/锁仍约束队列交接。回执 `ok` 只表示请求无错误，需查 `delayedRestart.status` 区分 pending/restarting/completed/failed/cancelled；响应不明先查状态，不盲重试。已 pending/restarting 重复请求合并，completed 后的新请求可再次重启。stdio 与 remote HTTP 共用 catalog/schema。

## 工作目录与保留

- 默认：`data/workdirs/<name>`（session 名 slug 化，非法字符替换为 `-`）。
- **相对基准 = 实际运行的那个 Pan 服务实例的数据根**，不是你的当前项目目录、也不是 mcp-config 的 `cwd`。历史示例中，8768 服务（cwd `D:\project\Pan`）→ 落 `D:\project\Pan\data\workdirs\<name>`；8767（pan-test）→ 落 `D:\project\pan-test\data\workdirs\<name>`。**以 `session_create` 返回的 `workdir` 字段为准**。
- 相对值一律按 slug 规则清理后放进 `data/workdirs/`。
- `session_delete` **不删 workdir 目录**（只 kill worker + 删 session 元数据），磁盘目录保留；默认 workdir 的孤立目录统一通过 Settings → Data 的独立 workdirs 清理机制处理（G11），Session 到期也不能旁路删除。
- **绝对路径可指定 Pan 外目录**（如 `D:/some/project`）——Worker 的 `cwd` 就是 workdir，cbc 把 workdir 当项目目录（JSONL + resume 都在这里）。
- 同名 session 名必须唯一；workdir 默认取 session 名。
- 文件系统 API（`/api/cbc/browse` 等）限在 workdir 内，`..` 逃逸会被拒绝。

### Independent orphan workdir retention

`data_retention.workdirs = {"enabled": false, "days": null}` is opt-in, with integer days 1–36500. Session deletion/expiry never deletes its workdir. Settings → Data previews and manually deletes only default `data/workdirs` direct plain directories, using the newest recursive mtime and protecting every Session/Workspace overlapping reference. Links/reparse points, uncertain records and scan limits fail closed. Preview is not deletion authority; deletion rechecks identity, age and references under a directory claim. The coordinator mutex covers only in-memory transaction/claim registration, never scanning, filesystem IO or a complete save. In-flight reference transactions or a changed reference generation prevent claim acquisition; once claimed, overlapping new references are rejected while unrelated saves proceed. Successful deletions enter a bounded 256-entry completion cache; failures release the claim without a completion record. Missing paths in a registered cleanup root remain rejected even after completion-cache eviction; root scopes are capped at 32 and excess scopes fail closed. Workspace dirs are exposed as copies, so in-place edits do not mutate stored references. Automatic cleanup reuses the existing retention scheduler. The N-day mtime heuristic can be inaccurate; prefer manual cleanup. See [HTTP API](http-api.md) for the preview/delete endpoints.
