# 延后义务（deferred obligations）

面向 agentflow 控制面的通用「本轮登记、下一轮提醒」账本。解决的是同一类问题：MA 在本轮发现一个必须由用户、外部系统或后续检查来处理的事项，但本轮不能因为它阻塞收尾，而下一轮又不能忘。

本机制不实现任何具体 Locker 功能，也不绑定交互卡、CI 或部署系统。它只记录**义务、回合归属、投递意图与结果、解决事实**，由调用方声明通过哪些渠道送达。是否发送、发给谁、要不要建卡片，都是调用方的业务授权，不在账本里。

## 1. 不变的边界

- **不伪装成任务阻塞**：obligation 不写入 `task.state`，不参与 `blockers()`，不进入 `next` 的 `blocked` 桶。
- **不在登记时触发**：登记只证明「已持久化」，不证明用户已看到、已答或已批准。
- **不自动投递、不自动重投**：模块没有发送端；投递结果 unknown 时只允许按原身份对账。
- **不加 Locker 专用类型**：`kind` 是调用方给的通用标记，`channels` 是调用方声明的渠道名，模块不解释它们的业务含义。
- **`next` 只读**：列清单、不注册回合、不改任何表，无外部副作用。

## 2. 回合身份（为什么必须由调用方显式给）

「本轮登记、下一轮触发」需要一个**可持久的回合边界**。以下来源都不可用，也不能替代：

| 候选 | 为什么不行 |
|------|-----------|
| Pan Session ID | 一个 Session 跨多个用户回合；同一 Session 反复对话会被判成同一回合 |
| 时间戳 / 墙钟 | 时钟漂移、同一秒多次调用、重放都会伪造或吞掉回合 |
| PID / 进程 | 同一回合可被多个进程执行；进程重启不代表新回合 |
| 事件条数 / 检查次数 | **这正是被修掉的缺陷**：同一轮连续两次 `handoff-check` 会被当成「下一轮」，把本轮刚登记的义务提前判为 due |
| Pan `turnId` | adapter-native，只到达 event/trigger/job/gui；CLI Agent 读不到，也不是所有 adapter 都上报 |

因此控制面要求调用方显式提供 `--turn <token>`，并维护自己的回合登记表：

- `turn` 必须是稳定 token（字母/数字 + `. _ : - /`，≤200 字符）。
- 同一个 token **永远**映射到同一个序号：同一轮里调用多少次、由几个进程调用，结果都一样。
- 只有**没见过的** token 才会拿到下一个严格递增的序号（`turns.ordinal`）。
- 序号与 token 都写在 SQLite，重启、换进程、换调用者都不丢。

### 调用方如何复用同一身份

1. 回合开始时，为自己选定一个 token 并记住它；本回合所有 `obligation-arm`、`handoff-check` 都用这一个 token。
2. token 建议从可信来源派生：本轮正在回答的那条用户消息/队列项的身份，或自己按 `turn-<task>-<序号>` 自增并落盘。不要每调用一次就换新 token——那等于手动伪造回合。
3. 下一个回合开始时换新 token；控制面据此分配更大的序号，上一轮未解决的 `armed` 才会转 `due`。
4. 缺少来源的调用（旧脚本、没有 token 的 `handoff-check`）**不会**推进边界：报告 `promotion: requires_turn`，不触发任何义务。

## 3. 数据

同一 `state.sqlite3`，additive 表（schema v2）：

`turns`

| 列 | 说明 |
|----|------|
| `turn_key` | 调用方给的回合 token，主键 |
| `ordinal` | 严格递增、唯一；回合先后只按它比较 |
| `created_at` / `source` | 首次登记时间与登记来源（`handoff-check` / `obligation-arm`） |

`obligations`

| 列 | 说明 |
|----|------|
| `id` | `obl_<12hex>`，由 `requestKey` 派生，跨进程稳定 |
| `request_key` | 幂等主身份，唯一 |
| `dedupe_key` | 可选第二身份（`dedupe`），非空时唯一 |
| `task_id` | 可选；给出时必须已存在于任务账本 |
| `kind` | 通用小写标记，如 `user_question`、`ci_result`、`deploy_notice` |
| `status` | `armed` / `due` / `delivered` / `delivery_pending` / `delivery_unknown` / `failed` / `resolved` |
| `trigger` | 登记原因（JSON 对象，非空） |
| `channels` | 调用方声明的渠道名列表（去重、≤16） |
| `payload` | 义务内容（JSON 对象） |
| `turn_key` / `turn_ordinal` | 登记时所属回合；`NULL` 表示早于回合登记的旧数据（按 0 处理） |
| `created_event` | 登记时事件序号（仅审计/追溯，不再参与判定） |
| `eligible_after_event` | 登记时最近一次检查的事件序号（仅审计/追溯，不再参与判定） |
| `delivery_receipt` | 每渠道最近一次投递状态与回执摘要 |
| `resolved_event` | 解决事件的持久序号 |
| `resolution` | 解决方式（`via` / `text` / `ref` / `evidence`） |

`obligation_deliveries`：`(obligation, channel, attempt_key)` 唯一，记录 `state`、`receipt`、`note`、`at`。

`obligation_events`：单条义务的审计流水（`obligation_arm`、`obligation_arm_replay`、`obligation_due`、`obligation_delivery`、`obligation_delivery_reconcile`、`obligation_resolve`）。同一事件也镜像进共享 `events` 表，`task` 列为 NULL——义务绝不能改变某个任务的路由摘要或看起来像任务进展。

## 4. 生命周期与触发

```
arm（回合 T） ──> armed ──(T 之后的回合)──> due ──> delivered ──> resolved
                   │                          │
                   └── delivery_pending / delivery_unknown / failed ──> resolved
```

- `arm` 记录所属回合序号 N，**不阻止本轮结束**。
- 任一 `handoff-check --turn T`：把 `turn_ordinal` 非空且 `< T.ordinal` 的 `armed` 转 `due`。
- 同一 token 反复检查：序号不变，**永远不转**。这是本轮修复的阻断点。
- `due` 之后再检查不会重复记录 `obligation_due`，但仍作为 issue 出现，直到解决。
- 与任务/Job 写入无关：其他 task 的 `record`/`state`、Job 通知、报告都不会改变回合序号。

| 时刻 | 调用 | 结果 |
|------|------|------|
| 回合 1 | `arm --turn m-1` | `armed`，`turn.ordinal = 1` |
| 回合 1 | `handoff-check --turn m-1` ×N | 只确认持久化，仍 `armed` |
| 回合 2 | `handoff-check --turn m-2` | `m-2` 序号 2 > 1 → `due`，可见 issue |
| 回合 2 | `handoff-check --turn m-2` 再来 | 已 due，不重复转 |
| 任意 | `handoff-check`（无 `--turn`） | `promotion: requires_turn`，不转 |

## 5. 投递语义

- `state=pending` 只记录投递意图；`delivered` 必须带非空 `receipt` 作为证据；`unknown`、`failed` 如实记录失败面。
- 每条投递按 `(channel, attemptKey)` 记账，重复记录同结果幂等，不产生第二条记录。
- 一个渠道出现 `unknown` 后，**新的 `attemptKey` 一律拒绝**（`no automatic redelivery`）。只允许用**原 `attemptKey`** 把结果对账成 `delivered` / `failed`。
- 义务状态按渠道汇总：`unknown` > `failed` > 全部 `delivered` → `delivered` > 否则 `delivery_pending`。
- `delivery_unknown` 与 `failed` 在 `handoff-check` 中是可见 issue，在 `next` 中进入 `attention`。

## 6. 解决

`obligation-resolve <id> <file.json>`，字段 `via`（来源，如 `user_reply`、`external_result`、`ci`）、`text`（实际答复或处理结论）、可选 `ref`、可选 `evidence`（必须存在的本地文件）。

- 保留 `requestKey`、原记录与所属回合，只追加解决事实与 `resolved_event`。
- 不要求也不创建交互卡；用户直接在对话里回答，同样按 `via=user_reply` 记录。
- `resolved` 是终态：后续投递或再次解决（不同内容）都会被拒绝，重复的同一解决幂等返回。

## 7. CLI（`flow.py`）

```bash
# 登记：本轮不阻塞（同一回合都用同一个 --turn）
python -B agentflow/flow.py obligation-arm obligation.json --turn user-msg-42
# 查看
python -B agentflow/flow.py obligation-list --status armed --task TASK-ID
python -B agentflow/flow.py obligation-show obl_540c42430394
python -B agentflow/flow.py obligation-turns            # 已登记的回合与序号
# 投递意图与结果对账
python -B agentflow/flow.py obligation-delivery obl_540c42430394 delivery.json
# 解决
python -B agentflow/flow.py obligation-resolve obl_540c42430394 resolution.json
# 收尾检查：同一个 --turn 重复跑也不会提前触发
python -B agentflow/flow.py handoff-check --reason "本轮收尾" --turn user-msg-42
python -B agentflow/flow.py next
# 账本维护（临时库/候选环境用）
python -B agentflow/flow.py obligation-migrate
python -B agentflow/flow.py obligation-downgrade [--force]
```

`obligation.json`：

```json
{
  "requestKey": "user-question-credential-20261130",
  "kind": "user_question",
  "taskId": "AGENTFLOW-DEFERRED-OBLIGATIONS-20261130",
  "trigger": {"reason": "answer decides the next step"},
  "channels": ["locker", "chat"],
  "payload": {"question": "which credential should be used?"},
  "dedupeKey": "credential-question"
}
```

`delivery.json`：`{"channel": "locker", "state": "unknown", "attemptKey": "att-1"}`；`resolution.json`：`{"via": "user_reply", "text": "use the rot-2 key", "ref": "msg-77"}`。

严格校验：未知字段直接拒绝（不静默忽略），`arm` 只接受 `requestKey/kind/taskId/trigger/channels/payload/dedupeKey`，投递只接受 `channel/state/attemptKey/receipt/note`，解决只接受 `via/text/ref/evidence`。`channels` 必须非空且不重复，投递渠道必须已声明，`--turn` 必须是合法 token。

## 8. 检查与看板输出

`handoff-check` 增加 `obligations` 摘要：

```json
{"turn": {"key": "user-msg-43", "ordinal": 3}, "promotion": "applied",
 "boundary": 12, "promoted": ["obl_..."],
 "counts": {"armed": 0, "due": 1, "delivered": 0, "delivery_pending": 0, "delivery_unknown": 0, "failed": 0},
 "resolvedCount": 0,
 "open": [{"id": "obl_...", "kind": "user_question", "status": "due", "taskId": "...", "taskState": "done",
           "channels": ["locker", "chat"], "turn": {"key": "user-msg-42", "ordinal": 2}}]}
```

`promotion` 为 `requires_turn` 时表示本次检查没有回合身份、未推进任何边界。

`due` / `delivery_unknown` / `failed` 追加为 `issues`（`obligation_due`、`obligation_delivery_unknown`、`obligation_delivery_failed`），检查因此 `ok=false`、退出码 2。

`next` 增加 `obligations` 桶（只读）：

```json
{"turn": {"key": "user-msg-42", "ordinal": 2},
 "due": [...],
 "awaiting_next_check": [{"...": "...", "turn": {"key": "user-msg-42", "ordinal": 2}, "promotable": true}],
 "delivery_pending": [...], "attention": [...], "blocking": false}
```

`armed` 一律列出、不丢弃，但**不进入 `blocked`**：本轮新登记的义务不是本轮阻塞。

## 9. 渠道示例

`channels` 只是调用方声明的名字，当前只记录意图与结果，由调用方真正送达：

| 渠道名 | 用途 |
|--------|------|
| `locker` | 用户未回答的问题保留到 User Locker 卡片 |
| `chat` | 下一轮直接在对话里再问一次 |
| `ci` | 等待流水线/远端检查结果后再决定 |
| `deploy-notice` | 部署或重启通知的送达与确认 |
| `external` | 外部系统或第三方回执 |

新增渠道不需要改代码：声明名字、按 `attemptKey` 记录结果即可。

## 10. 迁移与回滚

- schema v2 对 v1 是**纯加法**：`obligations` 增加 `turn_key` / `turn_ordinal`（可空），新增 `turns` 与 `obligation_meta`。旧行保留，回合列保持 `NULL`，按「早于回合登记」（序号 0）处理。
- `flow.py` 连接时自动调用 `migrate`（幂等）。`obligation-migrate` 报告 `from_version` / `version` / `changes`。
- `obligation-downgrade` 回到 v1 形状（删回两列、删 `turns`）。存在带回合来源的义务时会拒绝，需显式 `--force`——回滚代码不应静默抹掉「这条义务属于哪个回合」。
- 旧工具（本变更前的 `flow.py`/`handoff.py`）可以继续读写升级后的库：新增列可空，旧写入落到 `NULL` 回合；旧 `handoff-check` 仍按其历史语义判定。回滚后旧工具照常运行。

## 11. 已知限制

- 模块不发送、不证明送达、不校验渠道真实存在；`delivered` 只代表调用方给出的回执。
- 回合身份的可信度取决于调用方：控制面只能保证「同 token = 同回合、新 token = 更晚回合」，无法验证 token 是否真的来自用户名下的一条消息。每调用一次换新 token 会人为伪造回合。
- 义务与任务终态解耦：任务 `done` 后义务仍然可见、可解决；是否在验收时一并处理由 MA 判断，不由本机制自动清理。
- 不做自动清理、超时升级或跨义务去重（除 `requestKey` / `dedupeKey` 身份外）。
- 旧数据（`turn_ordinal` 为 `NULL`）会在第一次带回合的检查中转为 `due`：它们没有回合来源，不能等待一个不存在的「上一轮」。
