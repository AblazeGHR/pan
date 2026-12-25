# Pan 跨平台支持规划（macOS / Linux）

## 2026-11-22 生命周期监听身份修复

`service.lifecycle` 能力声明保持不变，不将 POSIX 退出/重启标记为已支持。
`packages/core/platform/listeners.py` 使用 psutil 的平台实现枚举 TCP 监听，
按绑定地址和端口选择 PID；同端口其他地址不会被当成本实例。通配 IPv6
无法证明 IPV6_V6ONLY 时保守视为潜在冲突；多 PID、PID 缺失和枚举失败均明确
返回错误，不等同于无监听。共享代码不引入 Windows-only 顶层依赖。

| 范围 | Windows | Linux / macOS |
|---|---|---|
| 地址匹配、重复 PID 去重、歧义与权限失败契约 | 本地单测/真实临时 socket 验证 | 同一套可移植契约；目标平台运行待 CI |
| HTTP 鉴权拒绝 + 本地 IPC + durable Exit | 本地真实隔离进程验证 | 沿用现有 service.lifecycle unsupported；集成测试显式 skip |

本地 Windows 验证不代表三平台 CI 已通过；本次不 push 或触发远端 CI。

- 日期：2026-10-25
- 基线：`58c0739a`（跨平台审计基线 `3bf174b1`，结论见
  `docs/audit/CROSS_PLATFORM_GAPS_20261025.md`，审计工作树 `cross-platform-audit-20261025`）
- 状态：规划 + Phase A/B/C 正在并行实施；main 仍以 Windows 为已验收平台。

## 结论与目标

当前基线在 macOS / Linux **启动即失败**（P0：`guard.py` 顶层 `from ctypes import wintypes`），
不是功能降级。目标不是“一次性移植”，而是建立**平台缝**，让功能开发与跨平台工作并行且互不阻塞：

1. 三平台都能启动、跑 Session/Worker/大部分 API；
2. 平台相关功能有显式 capability，不支持的平台干净禁用；
3. CI 从第一天起三平台常绿（快层）；
4. 现有 Windows 体验与发布节奏不变。

## 原则

- 单一 main；不做长期平台分支。
- 平台差异只进平台层；共享代码零平台硬编码（见根 `AGENTS.md`）。
- 先“包一层”再“换实现”：Windows 现有实现先适配接口，POSIX 实现后替换，不改业务语义。
- 能力探测而不是 `sys.platform` 散布；不支持要显式，不静默。
- 小步合并：每个 PR 都必须保持 Windows 绿、三平台 import 绿。

## 阶段与出口条件

### Phase A — 解锁启动与门禁（进行中）

范围：
- 平台层骨架与 capability registry；
- `terminal/guard.py`、`server.py` 等导入链改为懒加载/条件导入；
- 后端路径策略（分隔符、临时目录、可执行位）；前端目录选择器按平台拼接；
- 非 Windows 的 Terminal/Rewind/生命周期 API 返回 unsupported；
- CI 增加 ubuntu/macos 的 import + 收集 + 单元子集。

出口：
- 三平台 `import packages.web.server` 成功；
- ubuntu/macos 能跑单元子集；Windows 全量不退化；
- 能力矩阵初版；无新增平台硬编码。

### Phase B — 进程所有权（进行中）

范围：`ProcessOwner` 契约（spawn、信号、等待、进程树终止、持久身份、崩溃后回收）；
POSIX 实现（`setsid`/进程组、SIGTERM→SIGKILL、`ps`/`libproc` 身份）；Windows 实现包装现有 Job Object。
集成到 Worker / Background runner；Ctrl+C 不再直打所有 CLI。

出口：契约测试双实现通过；POSIX 下前台中断只影响目标进程；硬崩溃后可按持久身份回收/拒绝重投。

### Phase C — 前端与能力 UX（进行中）

范围：目录分隔符、路径展示、Terminal/Rewind 入口按 capability 隐藏/禁用、平台提示文案、窄屏布局。

出口：POSIX 上不再出现“点了才报错”的入口；1440/390/320 无溢出；Windows 视觉不变。

### Phase D — 功能对齐（待 Phase A/B 完成）

范围：POSIX PTY Terminal backend、detach/reattach、Rewind、launchd/systemd、SecretStore、打包与升级；
不能对齐的能力明确标注“仅 Windows”，并在文档与 UI 一致。

出口：能力矩阵中每项都有“可用/受限/仅 Windows”的明确状态与证据。

## 并行工作流与路径所有权

| 流 | 范围 | 主要路径 | 依赖 |
|---|---|---|---|
| A 基础 | 平台层、导入链、CI、路径策略（后端） | `packages/core/platform/`、`packages/core/terminal/guard.py`、`packages/web/server.py`（仅导入段）、`.github/workflows/` | 无 |
| B 前端 | 目录选择、能力 UX、文案 | `packages/web/src/` | 与 A 的 capability 名称约定 |
| C 进程 | POSIX ProcessOwner、信号/身份 | `packages/core/platform/process_posix.py`、`packages/jobs/`、`packages/core/worker.py`（spawn/kill 段） | A 的平台层骨架 |
| D 终端 | POSIX PTY backend、detach | `packages/core/terminal/posix_backend.py`、`terminal_api.py` | A、C |

规则：同一文件同一时间只允许一个流修改；跨流改动由 MA 在整合树合并并跑组合回归。
并行分支不直接推进 main；MA 组合验证后再推进。

## 验收与证据

- 每流：单元/契约测试 + 目标平台证据（至少 ubuntu CI；macOS 由 CI 或实机）；
- 组合：三平台 import、ubuntu 真实服务 + 浏览器、Windows 回归；
- 明确区分“静态可判定”“CI 证明”“实机证明”“部署验证”。
- 真实数据迁移、服务重启、远端 CI、发布不在本规划默认授权内，需单独命令。

## 非目标

- 不做长期平台分支；不为跨平台重写业务核心；
- 不在本阶段承诺 macOS 全部终端/回滚能力；
- 不以“能 import”冒充“功能可用”。

## 能力矩阵（Phase A 初版，2026-10-25）

唯一事实来源是 `packages/core/platform/__init__.py` 的 `CAPABILITIES`；本表是它的
可读投影。`GET /api/platform` 返回同样的键与布尔值（只含平台名与能力，不含路径/账号）。

| 能力 | Windows | macOS | Linux | 说明 |
|---|---|---|---|---|
| `terminal.native` | 可用 | 不可用 | 不可用 | Windows ConPTY + Job Object；POSIX PTY 属 Phase D |
| `terminal.detach` | 可用 | 不可用 | 不可用 | durable detach 依赖 Job Object 与命名管道所有权 |
| `rewind` | 可用 | 不可用 | 不可用 | 复用 ConPTY 交互式菜单自动化（仅 cbc） |
| `service.lifecycle` | 可用 | 不可用 | 不可用 | UI Exit/Restart 依赖 main_lifecycle supervisor |
| `processOwner` | 可用 | 不可用 | 不可用 | POSIX `ProcessOwner` 由 Phase B/C 实现后改表 |
| `secretStore` | 可用 | 不可用 | 不可用 | 终端秘密存储使用 DPAPI |
| `script.localIpc` | 可用 | 不可用 | 不可用 | 独立 owner-only 管道，创建时拒绝远程客户端；凭据使用用户域 DPAPI |
| `fileManager.reveal` | 运行时探测 | 运行时探测 | 运行时探测 | 需要 Explorer / `open` / xdg-open 与桌面会话；探针为 false 时 API `501`、按钮禁用 |
| `fileDialog.native` | 可用 | 不可用 | 不可用 | 原生文件/目录选择框依赖固定 PowerShell + WinForms(STA) helper 与交互式桌面；不支持时 UI 禁用新按钮，API 返回 `status: unavailable` |

Windows 后台 Job 的隐藏窗口策略属于命令启动行为，具体失败和可见回退边界见
`docs/design/JOB_WINDOW_POLICY_20261010.md`；POSIX 窗口行为不变。回退不声明隐藏能力成功。

不支持平台的 API 契约（稳定、可判定，不 500、不半启动）：

- 能力查询：`GET /api/platform` → `{"platform": "...", "capabilities": {...}}`；
- Terminal REST/WS：`501` + `{"ok": false, "error": {"code": "unsupported_platform"}}`
  （绑定形态/配置禁用仍是 `503 terminal-disabled`）；
- Rewind：`POST /api/sessions/{id}/history/{message_id}/rewind` → `501 unsupported_platform`；
- main lifecycle：`POST /api/main/exit`、`POST /api/main/restart` → `501 unsupported_platform`；
  `GET .../status` 保持 `200` 但 `available=false` 且带 `code: unsupported_platform`。

“可用”只表示**已声明**且 Windows 有实现；macOS/Linux 的**运行**证据来自
`posix-fast` CI（import + collect + 平台单元子集），在 CI 实际跑绿前不得当作已验证。

CLI adapter 可用性由 `GET /api/cli/status` 独立探测。AGY 使用平台进程所有权层和
官方 ACP v1 标准输入输出协议。

| Adapter | Windows | macOS | Linux |
|---|---|---|---|
| [AGY](../design/agy-adapter.md) | 运行时探测，Windows Job Object 回收 | 运行时探测，POSIX 进程组回收 | 运行时探测，POSIX 进程组回收 |
| AGY 独立官方终端 | AGY 1.6+，使用 Pan `terminal.native` | 随 `terminal.native` 平台门禁 | 随 `terminal.native` 平台门禁 |
| AGY 会话配置 | 官方 ACP 会话提供 Model、Effort、Mode，预览需要协商 `sessionCapabilities.options` | 同一 ACP 契约 | 同一 ACP 契约 |

### Editor 的 OS 打开 / 定位

Editor 顶栏的“用系统默认方式打开”（`POST /api/editor/open-external`）保留原行为，
不新增能力门；新增的“在系统资源管理器中定位”（`POST /api/editor/reveal-external`）
登记 `fileManager.reveal`。两者共用同一套 Session workdir / effective Workspace
containment 与 `..`、符号链接解析，请求只携带路径、不携带命令。

`fileManager.reveal` 与静态 Phase A 能力不同：除声明 `supported_on` 外，每次
`GET /api/platform` 都由平台层探针计算可用性——Windows 需要 Explorer 路径，
macOS 需要 `open`，Linux 需要 `xdg-open` 且存在 `DISPLAY`/`WAYLAND_DISPLAY`；
未知平台直接 false。探针为 false 时请求返回 `501`，前端 `platformStore` 读取
同一布尔值并禁用按钮、在 title 显示明确原因；探针失败（旧服务/网络错误）仍按
后端 501 显示 toast，不静默隐藏。启动或退出失败返回 `500`。

- Windows：默认打开走 `os.startfile`；定位走 Explorer 固定 argv
  `explorer.exe /select, <file>`（Explorer 成功时也可能返回非零，按已交付处理）。
- macOS：默认打开 `open <file>`；定位 `open -R <file>`。
- Linux：默认打开 `xdg-open <file>`；定位打开父目录（`xdg-open <dir>`），没有
  可移植的“选中该文件”原语。无桌面会话或 opener 按不支持处理。

平台差异与命令构造集中在 `packages/core/platform/file_manager.py`，`server.py`
只负责解析路径、映射状态码并调用。本机 Windows 候选证据见
`evidence/editor-system-open/`；macOS/Linux 仅有 argv 构建与探针单元测试，尚无
目标平台运行证据，不得当成已验收。

### 原生文件/目录选择（`fileDialog.native`）

附件选择与 New Session 共用**同一个** picker：`packages/web/native_file_picker.py`
的单例、同一把 gate、同一个固定 helper `native_file_dialog.ps1`，只用 `mode` 区分
实例（`files` 多选文件 / `directories` 选单个目录）。

- `files`（默认）：`POST /api/sessions/{id}/attachments/native-picker`，返回路径后
  仍走原有“确认 → `from-server-file` 注册”，附件原能力不变；
- `directories`：`POST /api/native-picker`，供尚未创建 Session 的 New Session 回填
  workdir。该入口**只接受目录模式**（省略 `mode` 即为 `directories`）；`files` 或
  未知值在调用 picker/helper 之前返回 `400`，避免绕过附件路由的 `sess.get` 授权。

两种模式的并发 `status: busy`、90 秒超时、HTTP 取消与 helper 清理、`close()` 所有权
完全一致；目录模式只多一条“恰好一个绝对路径”的契约校验。

未创建 Session 时没有 Session id 可授权，`POST /api/native-picker` 因此复用该对话框
本来就在用的只读浏览入口（`GET /api/directories`）同级的本机 API 边界：不新增鉴权、
不临时创建 Session、不注册或复制任何路径，选出的 workdir 继续走原有 New Session 校验
（存在性检查 + 缺失目录确认）。

不支持平台的契约沿用既有 picker 状态而不是新增 `501`：非 Windows 或
`interactive_desktop()` 为假时返回 `status: unavailable`，前端读取
`fileDialog.native` 能力禁用新按钮并显示可见说明，手工目录浏览保持可用。
