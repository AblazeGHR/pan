# 历史资料 · 旧版协作方式，已失效

以下为重构前的原始摘录，仅供追溯。不得作为执行、排障或回退依据。现行规则见 [Pan 入口](../SKILL.md)。

## 3. 完成通知：report_subscribe → queue_pending（MA 内部订阅，唯一编排路径）

完成报告的内部订阅机制是：MCP `report_subscribe` 把目标 session 的完成报告（done/error）推送到你的**落盘队列** `queue_pending`，由 consumer 批量拼成一条消息唤醒你。MA 的使用流程与等待边界见 [MA 行为准则](references/ma.md#派发与事件驱动等待)。

> **为什么是唯一路径**：异步、落盘可恢复（跨服务重启不丢）、跨协调者、不依赖外部会话/WS。外部 WS 盯梢（`/ws/agent` / `monitor_workers.py`）不再作为编排路径——只供测试 / 排障 / 外部协调者使用（§4 → `references/ws-protocol.md`）。

**前置条件（G5 实测 2026-08-17，不满足则本路径失效，退回 references/http-api.md 的轮询兜底）**：

| 前置 | 说明 | 不满足时的现象 |
|------|------|---------------|
| `PAN_AGENT_SESSION_ID` 存在 | **由 Pan adapter 注入 MCP server 进程环境**（写在 `data/mcp-configs/<session_id>.mcp.json` 的 `env` 段，随 stdio 启动带入）。**不在你的 shell `env` 里**——用 `env \| grep` 查不到属正常，别据此判断缺失；可从 `CODEBUDDY_MCP_CONFIG` 文件名/内容确认自己的 session id | 工具报缺少 manager id |
| **同实例**：manager session 与被管 session 在**同一个 Pan 服务**（同端口） | MCP server 默认连 `PAN_API_URL`（默认 **8768**），而 `PAN_AGENT_SESSION_ID` 可能属于**另一个**服务（如 8767 pan-test）。三者（mcp-config `cwd`/`PAN_API_URL`/manager session 所在服务）必须一致 | manager session 在目标服务上"不存在"，订阅无效（§10.2 G9） |
| 服务端含 `report-subscribe` 路由 | 该端点较新；**运行中的服务可能落后于 MCP 工具版本** | `report_subscribe` 返回 `{"detail":"Not Found"}`（404，实测于 8768/main；本分支 `server.py` 已含）（§10.2 G10） |

```
1. agent_assign 前先订阅（前置见上表）：
   report_subscribe(session_id="ses_managed...")
   → {"subscribed": true, "reportSubscriptions": [...]}

2. worker 完成（done/error）→ 报告 append 到你的落盘队列 queue_pending：
   {"status","result","sessionId","taskId","workerId"}

3. 你的 consumer 被报告信号唤醒，积压报告批量拼接为一条消息：
   ───── 子任务报告（来源 sessionId=ses_...）─────
   {"status": "done", ...}
```

`queue_pending` 是**落盘真源**，`pending_signal` 只是唤醒信号（§7.6）。报告可跨进程重启恢复。

> **订阅即接管**：`report_subscribe` 同时把目标 session 归为调用方（MA）管理（自动 claim，见 `packages/mcp/server.py`）；`report_unsubscribe` 仅能退订**自己管理**的 session。
>
> **订阅 vs 管理（务必分清）**：`report_unsubscribe` **只退完成报告推送、保留 managed 关系**（session 仍归你管理）；`session_unclaim` 是**解除整个管理关系**（自动连带退订，session 变无主）。想「保留管理、只是不要完成报告推送」→ 用 `report_unsubscribe`（**不是** `session_unclaim`）。四操作对比见 §5。


## 轮询兜底策略（report_subscribe 不可用时的 fallback）

> **编排首选是内部订阅（`report_subscribe` → `queue_pending`，见 SKILL.md §3）**。仅当该路径不可用时（如 SKILL.md §10.2 G9 跨端口 / G10 版本落后）才用 `session_get` 轮询兜底。

`GET /api/sessions/{id}` 看 `lastResult.status`（或 `session_list` 扫描全部 session，对 `done` 的读结果）。轮询粒度建议 ≥5s。

**放弃/超时策略**：
- **结束条件**：`lastResult.status` 变为 `done`（读 `result`）或 `error`（读 `result` 排查）→ 停止轮询。
- **放弃条件一（worker 已死）**：轮询中发现 `workerStatus` 变 `null` 且 `lastResult.status` 仍是 `queued`/`running` → watchdog 已回收或进程已死，任务不会继续 → 停止本轮，`agent_spawn` 后重新 assign。
- **放弃条件二（超时预算）**：为每轮任务设总预算。stream running 卡死判定基于**任务运行时长**（`worker.task_timeout_sec` 默认 1800s，见 SKILL.md §7.3），queued 静默超时 300s（`config.example.json`）、运行环境 config.json 实测 1200s——**轮询超过任务时长上限没有意义**：worker 要么已产出结果，要么已被 watchdog 判定卡死 kill。简单任务预算 60–120s；复杂任务预算取 `worker.task_timeout_sec` + 余量。到点仍无结果且 worker 存活 → 停止盲目轮询，先查卡死原因再决定重发。


## monitor_workers.py 旧监控示例

**监督脚本**（随项目维护，`packages/mcp/monitor_workers.py`）——**双通道**：

1. **WS 事件**（实时）：订阅 `worker.result`（正常完成）**和** `worker.zombie`（意外死亡 / watchdog 回收 / 进程退出）——worker 意外丢失对协调者可见。
2. **健康检查**（防「假 running」，每 30s 一次）：轮询 HTTP `GET /api/sessions/{id}` + 检查 transcript 文件 mtime（`~/.codebuddy/projects/<d-project-<workdir>/*.jsonl`，即 workdir 绝对路径 slug 化后的项目目录）。Pan 报 `running` 但 session `updatedAt` 与 transcript **均**超过 3 分钟无更新 → 输出一行 `STALE`（假 running / 卡死）。**去重冷却**：STALE 只在进入卡死时输出一次；恢复活跃后输出 `RECOVERED`，若再次卡死会再次 STALE。

```bash
# 用 Pan 服务 .venv 的 python 运行（已含 websockets）
python packages/mcp/monitor_workers.py
# 通过 PAN_WS_URL 环境变量指定端口（默认 ws://127.0.0.1:8768/ws/agent；HTTP 基址自动由它推导）
PAN_WS_URL=ws://127.0.0.1:8767/ws/agent python packages/mcp/monitor_workers.py
# 按 sessionId 过滤订阅与健康检查（只盯自己派发的 session，避免其他 session 的事件打扰）
PAN_SESSION_IDS=ses_a,ses_b python packages/mcp/monitor_workers.py
```

- **`PAN_SESSION_IDS` 按 session 过滤**（逗号分隔）；省略 = 订阅/检查所有。**实践：派发 worker 后用 `PAN_SESSION_IDS` 只订阅自己派发的 session**——否则同一服务上其他协调者/测试 session 的事件会频繁唤醒你（噪音）。
- 健康检查可选环境变量：`PAN_API_URL`（HTTP 基址，默认由 `PAN_WS_URL` 推导）、`PAN_HEALTH_INTERVAL`（检查间隔，默认 30s）、`PAN_STALE_AFTER`（静默阈值，默认 180s）。
- 每事件输出一行（flush），一行一事件，兼容 Monitor 增量输出协议：

```
MONITOR_CONNECTED
MONITOR_SUBSCRIBED
DONE session=ses_... status=done worker=worker-1
DIE  session=ses_... worker=worker-2 returncode=1
STALE session=ses_... worker=worker-3 status=running stale_for=220s   # 假 running：3 分钟无任何活动
RECOVERED session=ses_... worker=worker-3 status=running              # 恢复活跃
MONITOR_DISCONNECTED: ...   # 断线自动 5s 后重连
```

**Monitor 启动**（CodeBuddy Monitor 工具，command 模式）：

```
Monitor(command="python packages/mcp/monitor_workers.py", persistent=true)
```

每次脚本输出一行 → Monitor 唤醒协调者（秒级感知，替代长轮询）。

**为什么脚本中转，不直接用 Monitor 的 `ws` 模式**：Monitor 的 `ws` 模式**拒绝连接私有/内部地址**（`127.0.0.1`/`localhost` 都被拒）——CodeBuddy 的 WebSocket 安全限制。所以用 `command` 模式跑 python 脚本，由脚本连本机 WS（无此限制），再经 stdout 中转给 Monitor。

依赖：`websockets` 库（Pan 服务 `.venv` 已含，如 `D:/project/Pan/.venv`；缺失时先 `pip install websockets`）。
