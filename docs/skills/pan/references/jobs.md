# Job 与通知

## 运行外部命令

MA 和 TA 在选择执行工具前先估算命令耗时。**预计超过三分钟的非交互式命令，必须使用 `agent_background_start`。** 确实需要交互或实时观察时，使用合适的前台工具。短命令可直接执行。

工具不可用或审批被拒时，说明具体阻塞，继续其他独立工作。不要改用普通 Shell 绕过要求。保留审批、环境与数据边界。

- 为 Job 提供有意义的 name（去掉首尾空白后 1–200 字符）、argv、明确的绝对 cwd 和通知目标。保存 Job ID、通知目标和日志路径。创建成功仅代表受理。
- 做完其他独立工作后结束回合，等待原始终态通知。禁止为等结果反复轮询、休眠（sleep）或另起观察脚本。用户询问进度、需要核实回执或通知链有明确异常时，可以定向查询。不要重复启动在途任务。
- 收到通知后核对 Job 身份、退出码、进程树及所需的日志和产物。可按需用 `agent_background_get` 核查。取消、重试需确认对象、权限及是否可能重复产生副作用。报告运行结果与验证边界。
- `agent_notify` 投递调用方提供的消息，不能替代真实 Job 终态。TA 对 MA 的工作交付见 [TA 规则](ta.md)。

## 运行边界

后台 Job 进入终态后，Pan 通过稳定事件键 `<jobId>:terminal` 将一次终态通知投影到持久化 target Session 的 `queue_pending`。通知 queue item 的 envelope 结构化携带 `noticeKind=background_job_terminal`、`jobId`、`status`、`targetSessionId`/`targetSessionIds` 和可选 `creatorSessionId`；格式化后使用固定 `////by pan system` 前缀，不再从缺失来源推导 `@@@@by agent : unknown | unknown`。creator 只用于来源、所有权、审计和权限，不会被自动当作通知目标。Pan 重启会 reconcile 未完成 Job，并重试尚未投递的终态通知；只有投递成功后才标记 `notificationState=delivered`。Job 的 Registry 事实独立于目标 Session，目标被删除或暂时不存在时不会被静默删除。Windows 取消要求 PID 创建时间匹配并杀完整子进程树；跨进程 Registry 更新使用 Job 锁和原子替换。Session-message/broadcast Job 复用普通 send，不自动复制终态通知回 creator。

当前产品边界：argv 不经过 shell，`cwd` 可为任意已存在目录（相对路径按服务进程工作目录解析，Agent 应传绝对路径）；尚未提供命令白名单、结果文件契约或 Remote/Tunnel 认证。不要把后台 Job 当成绕过权限、审批、managed 隔离或远程安全边界的通道。

Windows 窗口边界：旧 Job 缺 `hideWindow` 仍默认隐藏，显式 `hide_window=False`
保留可见控制台。公共 helper 仅约束我们拥有的单次后台创建；Pan 的后台 Python
bridge、管道 CLI 与辅助启动逐调用点设置策略，不保证任意第三方后代隐藏。
`DETACHED_PROCESS` 混入 `CREATE_NO_WINDOW` 会使 Windows 忽略后者；独立 Runner、
ConPTY 和 takeover/用户交互窗口保持专用启动与生命周期语义。真实窗口验收须看
自有进程的 Windows API 证据，不能仅由 flags、配置或截图反推来源。

`agent_notify` 与后台 Job 终态通知必须按来源区分：`agent_notify` 仍保留
调用方的 `sourceSessionId` 和现有 `@@@@by agent` 渲染；只有 Scheduler/Runner
使用显式 `noticeKind=background_job_terminal` 时才渲染 `////by pan system`。
Agent 创建的定时 Session-message Job 继续走普通 `agent_send`，保留
`////by agent : <creatorSessionId> | <title>` 前缀和 `sourceSessionId`，不会被
误分类为系统通知。旧 Job JSON 缺失 `creatorSessionId` 时按无创建者兼容读取。


## 定时与批量消息

Scheduler 在指定时间派发任务。Session 消息 Job 负责定时、批量或重复发送。Reminder 负责提醒，Notification 只传递消息。具体工具见 [目录](tools.md)。这些操作与执行命令的后台 Job 分开核验。
