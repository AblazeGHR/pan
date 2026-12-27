# Pan 核心工具目录

按用途定位工具。参数、可用性和实际返回值以当前连接为准。委派与验收见 [MA](ma.md)，队列与消息见 [Session](sessions.md)，命令和通知见 [Job](jobs.md)。下表包含兼容接口，列名不规定执行顺序。

| 用途 | 工具 |
|---|---|
| 自身队列 | `self_queue_consume`、`self_queue_read` |
| 服务与配置 | `action_drafts`、`authorization_objects`、`codex_quota`、`job_config_drafts`、`manager_chain`、`model_catalog`、`model_list`、`pan_handbook`、`permission_prompt`、`system_fields` |
| Session | `session_batch_delete`、`session_claim`、`session_claim_many`、`session_create`、`session_delete`、`session_get`、`session_history`、`session_history_search`、`session_import`、`session_list`、`session_managed`、`session_message_get`、`session_qq_subscribe`、`session_qq_unsubscribe`、`session_readonly`、`session_unclaim`、`session_unclaim_many`、`session_update`、`session_usage` |
| 交接 | `session_handoff` |
| 工作区 | `workspace_create`、`workspace_delete`、`workspace_list` |
| 报告路由与队列管理 | `report_consume`、`report_status`、`report_subscribe`、`report_unsubscribe` |
| 派发与消息 | `agent_assign`、`agent_inbox`、`agent_kill`、`agent_list`、`agent_notify`、`agent_restart_delayed`、`agent_restart_delayed_status`、`agent_send`、`agent_send_force`、`agent_send_many`、`agent_spawn`、`agent_task` |
| 交互与提醒 | `interaction_card`、`locker_message`、`notification_send`、`reminder_cancel`、`reminder_list`、`reminder_register`、`reminding_card` |
| 后台命令 | `agent_background_cancel`、`agent_background_get`、`agent_background_list`、`agent_background_retry`、`agent_background_start` |
| 消息 Job | `agent_message_job_cancel`、`agent_message_job_create`、`agent_message_job_get`、`agent_message_job_list`、`agent_message_job_update` |
| 定时任务 | `scheduler_create`、`scheduler_delete`、`scheduler_get`、`scheduler_list`、`scheduler_pause`、`scheduler_resume`、`scheduler_run_now`、`scheduler_runs`、`scheduler_update` |
| 兼容别名 | `worker_assign`、`worker_kill`、`worker_list`、`worker_send`、`worker_send_force`、`worker_spawn`、`worker_task` |
| 终端 | `terminal_close`、`terminal_create`、`terminal_detach`、`terminal_get`、`terminal_input`、`terminal_list`、`terminal_read`、`terminal_snapshot` |
