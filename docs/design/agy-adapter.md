# Google Antigravity CLI adapter

在 Pan 的 **New with settings** 选择 **AGY (Google Antigravity CLI)**，设置工作目录，
然后按普通 Session 的方式发送。Pan 主机须安装官方 `agy`，并在启动 Pan 的 PATH 中可见。
可用性检查只运行 `agy acp --help`，使用临时工作目录和环境。登录由用户在同一主机
自行运行 `agy login`。登录成功后重启该 Session，再根据上一轮结果决定是否重新发送。
如果 AGY 缺失或版本过旧，新建弹窗会在 adapter 下拉框旁显示 `AGY unavailable` 和
安装提示或具体原因。诊断来源是 `GET /api/cli/status`。

Google 允许第三方界面使用受支持的接口运行原版 CLI。此接入面向单个本地用户，
会话请求进入官方 CLI，认证、权益、模型默认值及配额由 CLI 管理。Pan 不读取官方私有会话、
凭据文件或浏览器数据，不发送 ACP 登录请求，也不改动服务端点、账号或权限旗标。
[Google Antigravity 条款](https://antigravity.google/terms/) · [官方 FAQ](https://antigravity.google/docs/faq/)

## 进程和会话

| 方案 | 与 Pan 的衔接 |
|---|---|
| 逐条执行的 adapter | 每条消息还要恢复会话，容易丢失 ACP 的实时审批、取消和同一连接上的状态 |
| 每个 Pan Worker 持有一份薄 ACP 客户端 | 保留正常队列、历史和审批入口，始终连接一份官方 ACP 进程 |
| 全局共享 ACP 守护进程 | 需要额外的多路分发、所有权和恢复机制 |

采用每个 Worker 一份独立的桥接进程和一份 `agy acp`。Google 为本地自定义客户端记录了
默认单进程模式。Pan 已按 Session 隔离进程，所以不传 `--process-per-session`。
Windows 使用 Job Object，POSIX 使用独立进程组。探测、位置解析和进程清理沿用 Pan 的平台层；
标准错误输出留在 CLI 内部，桥接只向 Worker 发送经过映射的 ACP 内容和错误。
[Google ACP 客户端配置](https://antigravity.google/docs/ide/extensions/acp/) ·
[Google CLI 命令参考](https://antigravity.google/docs/cli/reference/)

用户打开 AGY 设置或第一次发送时协商 ACP v1，再按 Session 工作目录准备会话。Pan 只绑定官方返回的
`sessionId`。同一 Worker 后续发送复用该 ID。Worker 重开时，优先使用握手公告的
`session/resume`，否则在公告支持时使用 `session/load`。加载期间同步回来的原始历史
不会重复追加到 Pan 历史。恢复被拒绝时保留原 ID，并显示错误。

每个 prompt 有一个独立的 JSON-RPC（JSON Remote Procedure Call）请求。Pan 流式呈现
文本、思考和工具状态，同一内容块在终态前合并落盘。ACP 的 `end_turn` 映射为成功，
`cancelled` 映射为取消，拒绝、限额、超时及断连均进入可见的错误终态。部分输出仍可查看。
如果连接断开或 prompt 结局未确认，当前桥接停止向旧连接投递。用户可以在设置中重新连接
或重启 Session，从同一个官方 ID 继续。已交接的 prompt 不会自动重发。Pan 按正式取消接口发
`session/cancel`，以 prompt 的正式返回确认取消。
[ACP v1 规范](https://agentclientprotocol.com/protocol/v1/overview) ·
[会话建立与恢复](https://agentclientprotocol.com/protocol/v1/session-setup)

## 从 Antigravity 导入对话

从侧栏的 **Import Session → agy** 打开列表。Pan 从官方 CLI 读取可访问的 CLI 对话和旧 ACP
对话，按需要处理分页。可以按原工作目录筛选。选择一条对话，再点击 **Import selected conversation**。
列表请求只执行 ACP `initialize` 和 `session/list`。Antigravity App 和 IDE 创建的对话不在此列表内。
如果 CLI 要求登录，在 Pan 主机运行官方 `agy login`，然后重新加载列表。

确认导入后，Pan 在同一个临时 ACP 连接中重新查询所选 ID 及其原工作目录。目录须存在并符合 Pan 的
工作目录限制。来源变动、目录被替换、带额外工作目录、无 `loadSession` 能力或官方拒绝访问时，导入停止。
Google 文档说明，首次对旧 ACP 对话调用 `session/load` 可能触发官方迁移。Pan 只在确认导入之后调用
`session/load`，不发送 prompt，不添加 MCP 工具，也不会批准导入期间的客户端权限请求。

Pan 保存官方 `session/load` 回放的用户和助手文本、思考文本及工具标题。原始图片、音频、资源、工具参数和工具输出留在 Antigravity。
双方没有可导入的对话文本时会显示错误。临时进程退出且回放通过检查后，Pan 才写入并打开新 Session。
首次发送由普通 Worker 启动新连接，使用所选原 ID 执行官方恢复并提交新消息。Pan 已保存的历史不会被恢复回放重复追加。
同一官方对话只导入一次。如果已经导入，请回到已有 Pan Session，现有历史和排队消息继续保留。

通用 API 使用 `GET /api/adapters/agy/sessions` 和 `POST /api/adapters/agy/sessions/import`。导入请求使用列表
返回的 `session_id` 和 `workDir`，提交字段为 `session_id` 和 `cwd`。本机未限制为仅管理指定 Session 的 MCP 调用者
可用 `session_import` 先 `list_sessions` 再 `import`。原生目录不纳入远程 MCP、受限调用者或脚本授权。
`-32002` 表示官方 CLI 无法访问来源，例如列表后移除或源对话不在该 CLI 的访问范围内。刷新后重新选择，Pan 保留已经导入的会话。

[Google ACP 会话范围与迁移](https://antigravity.google/docs/ide/extensions/acp/#sessions) ·
[ACP v1 会话列表与分页](https://agentclientprotocol.com/protocol/v1/session-list) ·
[ACP v1 加载与历史回放](https://agentclientprotocol.com/protocol/v1/session-setup)

## 权限和能力

- ACP 工具权限使用 Pan 现有的审批卡和 Session 控制入口。审批只在当前运行的回合有效，
  浏览器断连后可同步仍待处理的卡片。批准只选择官方 `allow_once`。拒绝选择
  `reject_once`，缺少该选项时回复 `cancelled`。取消回合、审批到期或请求无法明确呈现时取消权限请求。
- CLI 可以根据自身已有规则直接允许或拒绝操作。Pan 不声明 ACP 文件系统或终端能力，
  也不会代为读写文件或执行命令。对其它客户端请求返回协议的 method not found。
- 普通消息、结构化附件、有限选项的 AGY 提问和官方发布的上下文占用可用。
- 已配置的 Pan MCP（Model Context Protocol，模型上下文协议）描述符可随建立或恢复发送。
  标准输入输出 MCP 使用 ACP 基础类型，Streamable HTTP 需要握手公告。每个外部
  MCP 自定义工作目录只有与 Session 目录一致时可用。Pan 自带 MCP 使用共享模块入口及
  导入路径，并保留原有 Session 身份和访问控制。运行时配置在桥接内存中传递。

协议字段对照 [agent-client-protocol schema/v1](https://github.com/agentclientprotocol/agent-client-protocol/tree/4d2733921c2959dc5d22c777af67ee37f394c706/schema/v1)
的 `4d2733921c2959dc5d22c777af67ee37f394c706`，未引入协议库。
Windows 的 AGY 1.6.4 可用性验证限于 CLI 版本、帮助和 MA 的无凭据 ACP 初始化。
Pan 端到端验证使用合成 ACP 子进程和临时数据目录。

## 会话设置

在 **New with settings → Advanced** 可以看到 Model、Effort 和 Mode。选 **Create** 使用
官方默认值，或者选 **Create to configure**，以当前名称、工作目录、模板及 MCP 设置创建
Pan 会话并留在新建页。点击 **Connect to AGY** 后才启动官方连接。这一步不发送推理消息。
普通会话的输入工具栏及 **Session settings** 使用相同的选项和保存路径。
新建时切换 adapter 会使用该 adapter 自己的模型、档位、权限、Thinking 和输出模式草稿。
会话名称、工作目录、启动词及 MCP 等通用输入仍保留。保存为模板时，复制到另一 adapter
的模板使用新选中的模型和权限，或由新 adapter 选择默认值。

选项来自当前官方会话发布的 `model`、`thought_level`（Effort，推理档位）和 `mode`。
AGY 1.6.4 的隔离无凭据握手未公告 `sessionCapabilities.options`，因此显式连接后创建或恢复
官方会话并读取选项。公告该能力的版本可先预览，确认应用首个选项时打开官方会话。
已连接时，模型与档位的更改在官方回执后显示。切换模式还需确认。后续工具审批仍由 ACP 权限卡处理。

普通设置 PATCH 每次提交一个值及 Worker、代际、ACP 连接和选项版本。模型切换后，回执或
`config_option_update` 整体替换选项，可能修改或移除 Effort。打开旧会话会读取当前运行时状态，
无法确认的更改可重连查询，旧值和未知请求均不会自动重投。Pending 设置与聊天队列保留原顺序，
显式取消使用 ACP 取消通知。对带启动词或积压任务的全新离线会话，界面提示先从普通启动入口处理
这些任务。新建时可显式清空继承的启动词，先完成配置。服务器以实际生效的模板再次检查。
登录由用户在 Pan 主机通过官方 `agy login` 完成。

Pan 自动化走 `session_get(view="metadata")` 和 `session_update`。已连接会话的元数据包含
`runtimeSettings`，`model_catalog(adapter="agy", session_id=…)` 也返回该运行时快照。目录自身
不会启动 CLI。受现有管理授权约束的调用方可在已连接会话中带版本更新一个 Model 或 Effort。
模式仍由 Pan 用户确认。没有连接、版本已过时或该模型未提供某个 Effort 时会明确拒绝。

[Google Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/) ·
[ACP v1 会话设置](https://agentclientprotocol.com/protocol/v1/session-config-options) ·
[ACP v1 请求取消](https://agentclientprotocol.com/protocol/v1/cancellation)

## 独立的官方终端

在支持 Pan 原生终端的主机，从桌面聊天顶部的 **Separate AGY Terminal** 或窄屏
**Session settings → More** 启动官方终端界面。它以当前工作目录新开独立对话。该入口要求官方 AGY 1.6 或更新版本，
用 `--no-server` 保留终端进程所有权，避免用户的共享服务设置使工作留在托管进程之外。
本次启动使用临时 `agentViewOnStart=false`，直接进入单对话界面。
可以用 Pan 终端的输入控制和关闭操作管理该进程，随后点击 **Back to Chat** 回到原会话。

官方记录了 `agy --conversation <id>`、ACP `session/close` 以及本机共享服务行为。
DPAPI 或 Job Object 所证明的是 Pan 所拥有的终端进程；同一 ACP ID 能否在互动端接受写入、
是否与 ACP 互斥，以及退出后再加载能否取回最新历史，仍须有官方交接合同或真实认证下的隔离证据。
单个无凭据握手只证明方法公告。独立入口启动时只使用工作目录，Pan 会话 ID 不传给终端，
没有接管动作。把现有 Pan 对话留在聊天中，终端用于独立的新对话。
[官方 CLI 参数](https://antigravity.google/docs/cli/reference/) ·
[官方会话管理](https://antigravity.google/docs/cli/conversations/) ·
[共享 CLI 服务器](https://antigravity.google/docs/cli/agent-view/#shared-local-cli-server)

## 提问与上下文占用

AGY 能用 `elicitation/create` 请求回合内的结构化选择。Pan 在聊天中展示来自 AGY 的
问题、预定义选项和布尔字段，支持提交、拒绝和取消。响应须匹配当前 Worker 的待处理请求，
并由原 ACP 连接返回。自由填写、凭据字段和 URL 跳转均没有入口。

如果官方运行时发来 `usage_update`，Session 设置显示它发布的上下文 token 已用值和
窗口大小。切换模型或重连后等待下一份有效报告。账号配额、计费用量和价格继续由官方 CLI
的 `/usage` 或独立命令 `agy usage --json` 显示。
[ACP v1 表单](https://agentclientprotocol.com/protocol/v1/elicitation) ·
[ACP v1 用量通知](https://agentclientprotocol.com/protocol/v1/schema#usageupdate) ·
[官方 CLI 用量命令](https://antigravity.google/docs/cli/reference/)

## 分叉、历史与转向

当当前连接公告 `fork` 和 `close` 且源会话空闲时，**Session actions → Branch**
会通过官方 `session/fork` 创建独立会话。Pan 等待官方返回不同的 Session ID，再通过
`session/close` 通知旧 ACP 进程释放新分支，确认后才把新会话交给普通 Pan Worker。
聊天显示分叉时 Pan 已保存的历史，新分支续聊重新绑定官方 ID 和自身的 MCP 身份。
会话回执无法确认时保留错误，交由用户核对；Pan 不自动分叉第二次。

Google 记录了 AGY 客户端的回合内转向。ACP v1 的 `session/prompt` 未提供绑定既有回合的
目标参数或转向回执。回合终止与发送相撞时，Pan 无法证明输入仍交给用户选中的回合，
因此本接入的追加消息沿用普通队列。已绑定的历史随 Pan 会话保留，可访问的 CLI 和旧 ACP 对话可用 **Import Session** 导入。
[官方 AGY ACP](https://antigravity.google/docs/ide/extensions/acp/) ·
[ACP v1 分叉草案](https://github.com/agentclientprotocol/agent-client-protocol/blob/4d2733921c2959dc5d22c777af67ee37f394c706/docs/protocol/v1/draft/session-fork.mdx) ·
[ACP v1 回合](https://agentclientprotocol.com/protocol/v1/prompt-turn)

## 附件

使用聊天输入区现有的客户端上传或服务端选取入口。Pan 在正常队列准入中验证附件引用；
交付时只读取已登记的本地文件，按官方 ACP 的 `image`、`audio` 或 `embeddedContext`
能力构造内联内容。当前支持 PNG、JPEG、WebP、WAV、MP3、Ogg、PDF，以及 UTF-8 的纯文本、
Markdown、CSV 和 JSON。UTF-8 文件可按已选取的行范围发送。每个附件最多 20 MiB，
每条消息的附件合计最多 30 MiB。

未允许的跨 Session 上传引用、未支持的类型和已知超限在接受队列前拒绝，保留草稿。
文件后来失效，或连接没有公告所需能力时，会话显示附件失败并且不发送该 prompt。
用户可以移除附件或粘贴文本后再提交。Pan 不会自动发送删过附件的替代消息。
[官方 AGY ACP 附件](https://antigravity.google/docs/ide/extensions/acp/) ·
[ACP v1 内容块](https://agentclientprotocol.com/protocol/v1/content)

## 自动化验证

Linux 和 macOS 的 `posix-fast` 收集并运行 `tests/test_agy_protocol.py` 和
`tests/test_agy_http.py`。协议及 HTTP 场景只使用合成进程。Windows 完整测试使用
`AGY_E2E_PLAYWRIGHT=1` 运行真实浏览器场景。它加载已构建的 Web 产物，并通过
`PLAYWRIGHT_BROWSERS_PATH` 使用 CI 安装的 Playwright Chromium headless shell。
本地复验也可直接用 `AGY_E2E_CHROME` 指定 Chrome 可执行文件。
导入测试覆盖真实 HTTP、ACP 分页及回放、浏览器选择、MCP stdio 授权、首条消息的原 ID、并发重复、来源失效和本地保存失败。
[Playwright 浏览器管理](https://playwright.dev/docs/browsers#managing-browser-binaries)
