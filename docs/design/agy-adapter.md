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
- Mode 选择器在官方 ACP 公布可用 Mode 时额外提供 **`Bypass (--dangerously-skip-permissions)`**（`permissionMode="bypass"`）。
  该模式通过官方 CLI 启动参数 `agy acp --dangerously-skip-permissions` 启用；启动前会用隔离的
  `agy acp --help` 校验参数可用性，缺失时显式报错而不是静默降级。从/切换到 `bypass` 走普通
  `PATCH /api/sessions/{id}` 并触发 Worker 重启（运行中则登记 `delayedRestart`，回合结束后自动重启生效）。
  即使处于 `bypass` 模式，Pan 对官方仍发来的 `session/request_permission` 也不自动放行，以尊重 CLI
  的显式 `deny` 规则、受保护命令与企业策略。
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

**New with settings → Advanced**、聊天工具栏和 **Session settings** 使用 Pan 原有选择器。
新建时可以先选 Model、Effort（推理档位）和 Mode，再用普通 **Create**。切换 adapter 会保留
各自的设置草稿。名称、工作目录、启动词、模板和 MCP 等通用输入仍保留。模板沿用共同的
Model / Mode 字段，Effort 作为每个 Pan Session 的设置保存。目录确认使用提交时的选择。

### 可选目录与已生效值

- 普通 adapter/config 提供 AGY 的可选目录。Google 的 `agy models` 可列出 CLI 型号，
  但没有提供 Pan 能同时可靠依赖的 ACP 型号 ID、按模型划分的档位及可用 Mode 契约。
  Pan 用独立的官方 ACP 进程读取 `model`、`thought_level` 和 `mode`。对公告
  `session/options` 的运行时，先读取预览。当旧版本只在打开会话后发布选项，或需要核对
  其他模型的档位时，在 Pan 自有空临时目录建立一个可重开的目录会话。它没有 Pan Session、
  聊天 Worker、启动词、队列或客户端 MCP。每个模型的档位来自官方应用该型号的回执。
  官方 1.6.4 隔离握手未公告 `session/options`。官方历史说明 `agy --output-format json models`
  返回可用模型，较早官方仓库中的实测输出列出 CLI ID 和标签。它没有给出当前 ACP Mode，
  也没有证明 CLI 的档位化 ID 与 ACP 选择器的 `model` 和 `thought_level` 对应。
  [Google CLI 文档](https://antigravity.google/docs/cli/reference/) · [官方发布记录](https://github.com/google-antigravity/antigravity-cli/blob/d7c413c43d8e5c2f995c7e4181aa473fb46fc652/CHANGELOG.md) · [CLI 输出实测 #777](https://github.com/google-antigravity/antigravity-cli/issues/777)
- 目录值在服务内存缓存一分钟，作用域包含可执行文件和宿主配置目录。普通设置里的 **Refresh options**
  和配置重载可使其失效。Pan 数据目录持久记录探测工作目录、创建阶段和确认的官方 ID，
  进程正常退出后服务重启可复用同一 ID。创建回执丢失或进程回收无法证明时停止新的写入。
  官方 `session/close` 失败会报告错误。若自有进程树确认退出，下一次刷新仍只能复用已登记的 ID。
  探测期间没有 `session/prompt`，其工作目录不进入 Pan 原生会话导入。官方版本仍可能在 CLI
  留一条空记录。
- 宿主配置目录的变化会废弃旧目录。已有目录只代表刚才的发现。ACP 鉴权状态启用时可报告登录
  失效，但账号显示字段不能建立稳定身份，Pan 也不读取认证存储。外部同配置目录换号不可保证被
  即时识别。可从普通设置刷新，刷新失败会撤掉可选目录，发送仍以当前官方会话回执为准。
  [ACP 鉴权状态](https://agentclientprotocol.com/protocol/v1/authentication)
- 未开始执行时，普通 PATCH 保存所选配置。执行桥在首条消息和重新建立运行时前按型号、
  模式和该型号的档位顺序用官方回执核验。无效或未获确认的设置使本次执行报错，原输入
  留在 Pan 记录，官方没有收到该 prompt。已连接且空闲时，普通设置 PATCH 每次提交一个值及
  Worker、代际、ACP 连接和选项版本，通过 `session/set_config_option` 按回执整体更新选项。
  **运行中（`turnBusy`）或切换 `bypass` 模式时**，前端与后端复用与 Codex 一致的普通 `PATCH` 流程：
  先落盘保存并登记 `delayedRestart`，当前回合结束后自动重启 Worker 并应用新设置。
  工具栏与设置弹窗不再对 AGY 模式切换弹二次 `window.confirm`（选择即确认）。
  未选择 Mode 时使用官方公布的 `currentValue` 作为默认提示，查看控件不会写入该值。
  HTTP/WS 创建、导入和模板保存通过既有线程边界查目录，离线 PATCH 的校验只用本次取得的
  快照。目录刷新和会话保存分别保留自己的锁与所有权。
- Pan 自动化用 `session_get(view="metadata")` 读取配置和 `runtimeSettings`，
  `model_catalog` 投影已有目录快照，不启动 CLI。AGY 与 Codex 等其它 adapter 使用同一套
  Pan 调用方权限与设置机制，不再设置 AGY 专属的 `is_agent()` 或 `confirmMode` 限制
  （包括 `permissionMode` / `bypass` 创建与修改、分支、审批及 `agy-settings` 端点）。
  AGY 没有发布的档位不可选。

### 缺陷与防回归

此前将动态选项当作额外的 Connect 流程。验收从连接完成后开始，遗漏正常入口打开时
尚未启动的状态，并让带启动词或队列的会话只能先 Start。现在测试从普通 Advanced 和
聊天设置开始，检查保存请求、持久值、首个 ACP prompt 前的配置回执，以及目录探测过程
中的零 prompt。覆盖启动词、队列暂停、目录确认、桌面和窄屏。既有导入回放继续按
原官方 Session ID 进入普通执行流程。

[Google Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/#models-thinking-level-and-modes) ·
[官方 CLI 目录](https://antigravity.google/docs/cli/reference/#subcommands) ·
[ACP v1 会话设置](https://agentclientprotocol.com/protocol/v1/session-config-options)

## 终端和同会话控制

聊天中的 **Terminal TUI** 入口表示对当前会话切换控制方式。AGY 没有已验证的
同会话独占交接、互斥和回到 ACP 后历史更新的合同，因此桌面和窄屏都不显示相应
聊天按钮。此前放在同位置的独立启动按钮实际会新开官方对话，已移除。已有终端
仍可通过通用终端界面收尾。浏览器验收检查 AGY 两种屏宽都无启动请求，CBC
同会话入口仍存在。

[官方 CLI 参数](https://antigravity.google/docs/cli/reference/) ·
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

Google 文档记录了 `agy acp` 支持在回合运行期间再发送一条 `session/prompt` 来转向当前回合。
Pan 已开启 `supports_native_steer = True` 与 `supports_steer_receipt = True`，支持输入框 Steer 与队列项 Steer：
桥接在发起转向 prompt 前先 `seal()` 已有流式文本块，避免前后输出合并到同一条历史记录，
并将官方对该 prompt 的返回映射为 `pan.steer_receipt`。
由于 ACP v1 的 `session/prompt` 没有 `expectedTurnId` 参数，且官方会在等待权限审批或提问时拒绝并发 prompt，
桥接在发送前会拒绝空闲状态、取消中、已有待处理审批/提问以及已有在途 Steer 的请求；
连接异常断开或超时则上报 `outcome="unknown"`，不会自动重发。

### 与 Codex 等既有 adapter 无法 1:1 保持一致的能力与原因

- **Terminal TUI / 同会话接管（`takeover`）**：`agy` 没有已验证的同会话独占交接、互斥与回到 ACP 后历史同步契约；因此隐藏聊天 **Terminal TUI** 入口且 `takeover_command` 返回空。
- **原地 Reimport 覆盖**：AGY 对话历史只能通过 `session/load` 回放且无法提供稳定的双向原语/无损匹配快照，只支持一次性导入新 Session。
- **冷态离线 Branch（Fork）**：AGY 没有可供 Pan 直接复制的本地会话文件，必须在空闲且已公告 `fork`/`close` 的活连接上调用 `session/fork` → `session/close`。
- **精确回合绑定的 Steer（`expectedTurnId`）**：ACP v1 `session/prompt` 不含目标回合 ID，回合自然结束与 Steer 发送竞态时无法由协议层原子拒收；另外存在待处理审批/提问时必须先处理再 Steer。
- **System Prompt 注入（`systemPrompt.append`）**：`agy acp` 1.6.4 在 `_meta.antigravity.systemPrompt.append` 中公告了能力位，但公开文档未固化其请求字段 schema，目前仍按普通首条消息注入。
- **累计 Token / 账号配额账本**：`agy acp` 仅发送上下文窗口占用（`usage_update`），不暴露 Codex 的本地 rollout 增量账本或五小时/周/月配额接口；配额继续由官方 `agy usage` 提供。
- **原生标题回写（`write_custom_title`）**：ACP v1 未提供改标题接口，重命名仅更新 Pan 侧名称。
- **静态模型/档位目录与免登录探针**：官方未提供与 ACP `model`/`thought_level`/`mode` 一一对应的离线 JSON 清单，仍需受监督的 `agy acp` 目录发现进程。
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
