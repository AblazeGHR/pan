# 交互卡与提醒卡

## 用户创建的提问卡 / 任务卡

SendQueuePanel 展开后的动作行提供 `create reminding card`；移动端入口位于展开的“队列操作”网格。
点击后收起队列面板并进入卡片态，选择 Question / Task，使用当前输入区的正文和附件；发送行按钮为 `create`，旁边有 `cancel`。
Esc / 再点入口退出并保留草稿；切换 Session 清空卡片态草稿。卡片归创建时的 Session。

Agent 仅使用一个本地可信 stdio 工具 `reminding_card`：
`reminding_card(operation="list_pending")` 返回自己 Session 的所有未答卡（id、kind、body、
attachments、createdAt、revision）；`reminding_card(operation="answer", card_id=..., body=...,
expected_revision=...)` 首答即终态。question 要求非空白答案，task 允许空串；重复回答或
revision 竞争返回冲突，不覆盖答案。MA / managed 关系不能跨 Session 代答。不提供 reject。

有未答卡时默认每 10 分钟向 owner 队列投递 Notification；Behavior 中可改为 1–1440 分钟。
创建时立即提示并附正文/card id，此后只发固定提示；最后一张回答/删除后停止定时提醒。
提醒入队不解除 Illegal，不绕过 Pause、锁或 lease；后续积压 wake / Worker 恢复沿用正常队列机制。
提醒不是用户答复或授权。重启按持久化的提醒时间恢复，错过的周期合并为一条。

Locker 与现有卡片同列表，用 Reminding · Question / Reminding · Task 标方向。未答只展示创建位置且无
已读状态；已答只读，首次标未读，用户可切换。底层始终一张卡，返回不变的 `createdAt`
和首次设置的 `answeredAt`；已答卡在创建时间和回答时间各投影一行，两行内容与状态相同，
操作共用 card id，任一行已读/删除同步作用两行。计数按卡片去重；每个位置按自己的时间排序，
同时间原位置先于投影，React key 区分位置。产品层称为 reminding card；HTTP/MCP 对外使用
reminding-cards/reminding_card，代码模块、表和内部字段仍保留 user_cards/user_card_*，不迁移数据。
此流程独立存储，不进入 interaction_card 的
open/responded、回应/拒绝通知或 Trigger 路径，原 agent→user 契约保持不变。

## 未获回答的用户问题：使用交互卡保留待办

Agent 向用户提出需要回答的问题后，先在对话中正常提问，不必首次就建卡。若用户下一条消息转向其它内容、或任务被其它事件打断后重新进入时仍未回答该问题，视为用户错过，此时应自动使用 `interaction_card(operation="create", ...)` 将问题保留到 User Locker，不再在对话里重复追问。尤其适用于设计取舍、API 接入信息、Token 配置、许可，以及阻塞任务推进的决定。只有问题明确阻塞且不会再有机会等到下一轮时，才在首次提问时建卡；无需为了等下一轮而主动轮询。

- 按可信来源判断答复，不以 provider 的 `role=user` 或下一轮有输入为依据。Notification、Report、MA/其他 Agent 消息不是用户答复；除非用户明确授予其代答权限，不能替用户选择、授权或补齐凭据。用户回答了别的问题时，原问题仍未解决。
- 卡片写清所需信息、为什么需要、影响哪一步、可选项及推荐项；收拢相关问题，让用户能够直接作答，不必翻找旧聊天。API/Token 等敏感信息优先请求用户在指定配置入口填写，卡片只收集非敏感说明或“已配置”确认；避免把秘密复制进卡片正文、摘要、通知或报告。
- 同一待决事项复用原卡片身份，保存 `cardId`/`requestKey`；创建结果 unknown 时先按原身份查询，不重复投递。后续通知、报告或继续工作不应反复新建同一问题的卡片。
- 创建成功只证明问题已持久接纳，不等于用户已看见、回答或批准。按原卡片查询回应并核对回答的范围；超时、拒收、无关消息或普通“继续”不补齐缺失答案或许可。用户已在聊天中明确回答时直接采用，不强迫其再答卡片。
- 用户已在聊天中明确回答，或原问题已不再需要时，使用 `interaction_card(operation="list_pending", limit=100, after=...)` 查看自己可信 stdio 身份创建的待答卡片，按返回的 `id`/`revision` 调用 `interaction_card(operation="no_answer_needed", card_id=..., expected_revision=...)` 关闭原卡片，避免长期留待答。同一标记重复调用幂等；unknown 先查询原卡片，不重复创建或伪造终态。旧数据不能证明创建者时不会列入，也不能借 owner/managed 权限关闭。
- “无需回答”是持久终态，不等于用户同意或拒绝，不提供任何缺失的授权；不执行 choice、不制造用户答复或来源通知。Locker 明显显示“无需回答”并保留只读原卡片；用户只能删除，不能再提交、拒绝、编辑、切换已读或恢复。
- 卡片等待期间继续推进不依赖该答复的工作；依赖项保持待答并保留恢复条件。交互卡工具不可用时，明确保留待答问题及下一步，通过现有对话询问，不伪造用户回应。

可信本地 MCP `interaction_card(create)` 与 `locker_message(create)` 会在新条目上保存只读 `relatedMessageId`：取 **owner Session** 创建时的上一条导航 user 消息（MA 代建取被创建者历史）。无可靠目标、旧数据与非 agent producer 为 null；重试返回原值，不补绑、不参与签名。Locker 的“跳转到相关上下文”复用聊天导航分页/滚动高亮；列表渲染不解析导航；点击时才解析，Session 已知不可用或目标已知被显示设置隐藏时禁用，其他不可达情况留在 Locker 显示原因并允许再次点击重试。Agent 无需也不能自报此字段。

MA 与 TA 均适用；TA 对需由 MA 决策的问题仍先遵守任务汇报关系，不能把 MA 的实现意见等同用户授权。工具参数见 `interaction_card` 当前 schema；卡片回应不是 Trigger/Job 执行成功的证明。
