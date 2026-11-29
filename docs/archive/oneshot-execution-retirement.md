# Oneshot 执行模式退役记录

- **日期**：2026-11-30
- **状态**：实现与入口已移除，一次性完成，不做数据迁移
- **范围**：Pan 自身的 worker 执行模式（`output_mode=oneshot`）

## 原因

Pan 的 Worker 曾有两种驱动方式：stream（每个 Session 一个长驻 CLI 进程，复用
stdin/stdout，可带 MCP）与 oneshot（每条任务 spawn 一个短进程，prompt 作末参）。
2026-10-20 起 oneshot 已经从所有入口下架（历史配置解析为 stream），但实现仍留在
`worker.py` 与 adapter 协议里，形成第二套并行的队列交接、进程跟踪、watchdog、
终态与用量处理路径：

- `Worker._mcp_proc`、`_OneShotSpawnFailed`、`_consumer_oneshot` 一起维护"没有常驻
  进程的 Worker"这一第二形态，watchdog、restart/respawn、kill 树、legal offline
  进程身份都需要分叉；
- 前端仍需维护 Output Mode 选择器与 `executionModes.length > 1` 的条件渲染；
- 已退役的取值在 API/UI 里仍作为"可选项"存在，容易让调用方以为还能选。

因此本次彻底移除该模式，只保留 stream 一条执行路径。

## 移除的实现

- `packages/core/worker.py`：`_consumer_oneshot`、`_OneShotSpawnFailed`、
  `_extract_cbc_error`、`Worker._mcp_proc`；`_consumer` / `_legacy_consumer_reference` /
  `_deliver_queue_unit` / `_legacy_consume_pending_reports` / `_create_worker` /
  `_watchdog` / `_kill_process_tree` / `_restart_worker_unlocked` /
  `_respawn_worker_unlocked` 中的 oneshot 分支；终态错误样例的 `worker.oneshot`
  origin。
- `packages/core/adapters/`：协议与 6 个 adapter 的 `oneshot_args`；cbc 的
  `base_args_stream`；claude 的 `extract_oneshot_error`；cbc/claude 的
  `execution_modes = ["stream", "oneshot"]` → `["stream"]`。
- `packages/core/adapters/resolution.py`：one-shot-only adapter 的 clamp 与
  "超长 system prompt 回落 stream" 分支；解析结果恒为 `stream`。
- `packages/web/server.py`：创建/PATCH/New-Session 默认值不再写入执行模式
  （`_apply_output_mode` 只做校验）；`output_mode` 变更触发的 restart 判定；
  `_apply_pending_native_configuration` 不再写 `output_mode`。
- React：New Session 与 Settings 弹窗的 Output Mode 选择器、快捷新建的模式校验、
  Steer 可用性里的 `outputMode !== 'oneshot'` 条件、`outputMode` 设置项与类型字段。

## 兼容边界（保留，且不做迁移）

1. **旧 Session / 模板的 `adapter_config.output_mode`**：任何遗留值（含 `"oneshot"`、
   非法值）继续可加载，由 `resolve_execution_mode` 一律解析为 `stream`；保存路径不
   重写该键，不做数据迁移。
2. **新配置不能选用退役模式**：显式写入 `outputMode="oneshot"` 会被拒绝
   （`validate_output_mode` / `_apply_output_mode` / 创建接口）。
3. **HTTP 字段仍被接受但只做校验**：`POST /api/sessions`、`PATCH /api/sessions/{id}`、
   `PUT /api/new-session-defaults` 继续接受 `outputMode`（`""`/`"auto"`/`"stream"`），
   以便既有客户端与 `config.json` 往返不被破坏，但它不再选择执行路径，也不再被持久化
   为新的会话设置。
4. **`config.json` 的 `new_session_defaults.outputMode`**：调用方省略该键时原值原样
   保留（不清理现场配置）；提供非法值时仍然拒绝。
5. **会话 API 的只读投影**：`outputMode` 对历史 `"oneshot"` 返回 `"stream"`（它实际
   运行的形态），`executionModes` 返回 adapter 当前可用模式（恒为 `["stream"]`）。
6. **不属于本次范围、语义独立而保留**：
   - wrapper 型 adapter（kimi / opencode / dsh / codex）内部对 CLI 的单次调用；
   - 通用 Jobs（`packages/jobs/`）的独立单次执行与 runner；
   - `reminders` 的单次绝对提醒、Scheduler 的单次触发、`launcher` 的 `psutil`
     `proc.oneshot()`；
   - Stream 的终态、队列交接（at-most-once）、报告、用量语义。

## 测试变化

- 删除（只覆盖退役路径）：`tests/test_worker_oneshot_usage.py`、
  `tests/test_cbc_oneshot_args.py`、`tests/test_worker_cli_session_binding.py`，以及
  各 suite 中标记为 `Oneshot mode retired by user; implementation retained` 的用例。
- 迁移保留的活契约断言：
  - `tests/test_worker_output_mode.py`：历史 `output_mode=oneshot` → stream（六个
    adapter 全参数化）、退役值不可选、`_apply_output_mode` 拒绝退役值且不再落盘；
  - `tests/test_claude_adapter.py` / `tests/test_cbc_native_bridge.py`：adapter 只声明
    `["stream"]`；
  - `tests/test_claude_stream_worker.py`：stream 路径不覆盖既有 `cli_session_id`
    绑定（原 oneshot 用例的活契约）；
  - `tests/test_task_id_inheritance.py`：继承 taskId 的报告配对改走 stream consumer；
  - `tests/test_addressing_compat.py`：无 provider 进程窗口内的投递语义；
  - `tests/test_illegal_queue_wake.py`：旧配置可解析 + 新选择被拒绝的组合回归；
  - 前端 `quickNewSession` / `NewSessionModal` / `InputRow` 测试：不再有 Output Mode
    控件，旧默认值被忽略且不上送。

## 历史文档

- 原设计：[adapter-p1-oneshot.md](adapter-p1-oneshot.md)（已归档，保留当时事实）
- 架构对照：`docs/design/adapter-architecture.md`
