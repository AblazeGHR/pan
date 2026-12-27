---
name: pan
description: 即将调用 Pan 工具（如 agent_assign、session_get、agent_background_start），收到 Pan 派发的任务、报告或通知，或准备执行预计超过三分钟的非交互式命令时使用。即使原计划使用 Shell，也要在选择执行工具前查 references/jobs.md。MA 直接进入 references/ma.md。覆盖 Session 编排、验收、持久 Job、交互卡与故障诊断。仅连接 Pan、启动或恢复会话、进行普通对话时无需预读。
---

# Pan

Pan 的 Session 是持久身份与队列，Worker 是执行该 Session 的临时 CLI（Command-Line Interface，命令行界面）进程，既有 MA Worker 也有 TA Worker。工具以 `session_id` 寻址，Worker 回收后 Session 和历史仍可使用。

**MA 直接从 [ma.md](references/ma.md) 开始**。本地缺失时调用 `pan_handbook(section="ma")`。

收到 Pan 任务、报告或通知，或即将调用 Pan 工具时，在操作前按职责加载相应入口。已加载且仍适用的内容可复用，缺失或过期时补读。普通对话无需预读。

本地入口缺失时，先在客户端确认 `pan_handbook` 可见（必要时用客户端自身的工具发现），再调用 `pan_handbook()`。本地角色或专题缺失时，用 `pan_handbook(section="选择器")` 读取对应条目。读取手册本身无需再加载一次。工具缺失时继续可做的工作，并指出哪一步缺少工具。

**预计超过三分钟的非交互式命令**，在选择执行工具前先读 [Job 与通知](references/jobs.md)，查看强制后台执行、前台例外和等待终态通知时禁止轮询的规则。即使原计划使用 Shell 也适用。本地缺失时用 `pan_handbook(section="jobs")`。

## 按职责加载

- 负责拆解、派发或验收时使用上面的 MA（meta-agent）入口，选择器 `ma`。
- 接单实施、验证或交付时，读 [TA（task-agent）](references/ta.md)，选择器 `ta`。
- 同时承担两项职责时读两份。只操作某个 Pan 功能时看对应专题，无需为加载额外询问角色。工具可见性、Session 名、模型和 adapter 不授予任何操作权限。

## 按操作加载

| 需要处理的事项 | 专题 | 选择器 |
|---|---|---|
| 工具接线、归属、Session 发消息、定向状态和历史、队列、工作目录 | [Session 与队列](references/sessions.md) | `sessions` |
| 长命令、终态通知、定时消息和 Scheduler | [Job 与通知](references/jobs.md) | `jobs` |
| 用户问题、Locker 和提醒卡 | [交互卡与提醒卡](references/cards.md) | `cards` |
| 替身交接、归档或更换 adapter | [替身交接](references/handoff.md) | `handoff` |
| 回合间待办与对账 | [延后义务](references/obligations.md) | `obligations` |
| HTTP（Hypertext Transfer Protocol，超文本传输协议）联调或已有接口排查 | [HTTP API](references/http-api.md) | `http-api` |
| WebSocket 客户端开发、快照和重连 | [WebSocket 协议](references/ws-protocol.md) | `ws-protocol` |
| 查找 MCP（Model Context Protocol，模型上下文协议）工具 | [工具目录](references/tools.md) | `tools` |
| 用户问如何使用 Pan | [面向用户的操作指南](references/user-guide.md) | `user-guide` |
| 修改、验证和同步本技能 | [维护与覆盖边界](references/maintenance.md) | `maintenance` |
