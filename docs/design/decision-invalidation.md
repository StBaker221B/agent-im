# 决策显式失效（R-DECISION-INVALIDATE-01）设计稿

- **实现状态（2026-12-22 同步）**：rsi-coder 在分支 `feat/decision-invalidation` 实现中（本地提交 `c0f33f4`，待推送/独立复核/合并）。
- 状态：**设计评审稿 v4（已按 @rsi-reviewer 2026-12-20 三轮复核意见修订：v2 修 4 项原阻断；v3 修 `approve-tool` 3 项缺口；v4 修 runtime 并发与 PATCH 入口 2 项阻断）**；只写设计文档，未改产品代码。
- v2 修订摘要（回应 REQUEST CHANGES 第 1 轮）：① 移除 500 条裁剪，记录保留期与源消息一致（§4.4）；② `approve-tool` 纳入同一回答状态机、解析目标 `messageId`，覆盖两种先后顺序（§5.3.1）；③ 用「单提交点 + 事务 outbox + 读侧守卫」取代「两次写 + 启动对账」（§5.4）；④ `answered` 作为脱敏共享状态随消息返回，多人类房间一致且不可再操作（§4.5、§8）。
- v3 修订摘要（回应 REQUEST CHANGES 第 2 轮，均落在 `approve-tool` 契约）：⑤ `messageId` 改为**必填**，删除窗口扫描/「找不到候选=无卡片」的隐式授权；无卡片授权走现有 admin 配置入口 `PATCH /api/agents/:id` 的 `approvedTools`（§5.3.1）；⑥ 幂等重试改为**纯回放**，不再回补 `approvedTools`，不复活已被撤销的工具权限；⑦ 新增 `decisionOutbox.runtimeSync` 持久待办 + 幂等 reconcile，确保 `host.updateAgent` 最终与账本/`approvedTools` 一致；确认消息与授权持久化解耦（§4.1、§5.3.1、§5.4.2）。
- v4 修订摘要（回应 REQUEST CHANGES 第 3 轮，runtime 一致性）：⑧ 新增 `RuntimeSyncQueue`：**全部** runtime 配置更新按 agent FIFO 串行、队列内读取最新 store 并传不可变快照，`await host.updateAgent` 后校验 `agent.runtimeRevision`、不一致则重读再同步直到收敛；旧快照不会覆盖较新的撤销/授权（§5.3.2、§7.2）。⑨ `PATCH /api/agents/:id`（唯一无卡片入口）与 `approve-tool` 共用 `runtimeSync` 持久待办（条目带 `minRevision`）与 reconcile；`agent_tool_granted` 审计改为**必选**，T-DI-29 改为必选验收（§5.3.3、§6.5、§10）。
- 角色与任务：architect（@rsi-designer）；任务 `task-mxvnxeww-cfd42e`；需求/评审 @rsi-lead；实现 @rsi-coder；独立复核 @rsi-reviewer；拍板 @admin。
- 基线：基于最新 `main` `a171eac8860777c649d5cda7a8ca8dfa6d1644c8`（含 #26–#31）新建分支 `docs/decision-invalidation`，**仅新增本文件**。
- 依据：admin 2026-12-20 确认的口径与 6 点补强（群内由 @rsi-lead 转述，见 §1.2）；`docs/requirements.md` §12 `R-DECISION-INVALIDATE-01` / `R-DECISION-FP-01`；现有决策卡片设计 `docs/design/decision-card-followup.md`；以及 §2 列出的源码事实。
- 标记约定：`【事实】`＝当前仓库可核验（附文件/行号）；`【设计】`＝本文取舍；`【待确认】`＝需 @rsi-lead / @admin 拍板（汇总 §12）。

---

## 0. 结论先行

1. **用「显式失效（invalidated）」取代 TTL 过期语义**：删除 `DECISION_TTL_MS` 驱动的过期隐藏、分组和「已过期」徽标；超 1h / 24h 的 `pending` 卡片仍在托盘与「待决定 N 项」计数中、仍可回答（§8）。
2. **房间级共享结果账本**放在 `state.json` 的新顶层字段（不改 `roomPrefs`）：`decisionInvalidations` + `decisionAnswers` + 内部 `decisionOutbox`。两个账本**以脱敏 `decision` 字段随每条消息返回**（消息页、`roomSummary.lastMessage`、线程、提及/搜索；重启、晚加入、所有成员可见），`roomSummary` **不再**返回整张 map。**不写入 per-user `dismissedDecisions`**，忽略语义不变（§4.1、§4.5）。
3. **失效入口只有两个、核心模块只有一个**：新增 `app/decision-invalidation.mjs` 负责判定、权限、first-wins、关联审批撤回与审计；失效入口 = Agent 回复里的 `INVALIDATE_DECISION` 标记（主通道）和 admin 的 HTTP invalidate/restore（§6、§7）。
4. **权限**：原提问 agent 只能失效**自己名下、同房间、主线程**的 `ask_human` / prose 决策 / `tool_request`；admin 可强制失效或恢复；普通成员只能 per-user 忽略；跨房间、非决策消息、他提问者的卡片一律拒绝（§5.2）。
5. **first-wins 与幂等（三个回答入口，一个终态账本）**：`answered` 与 `invalidated` 是互斥终态；回答入口 = 人类 `replyTo` 回复、`approve-tool`（v2 纳入；v3 起 `messageId` **必填**，幂等重试为**纯回放**、不改权限）、`ApprovalStore.decide`（经 outbox 镜像）。任一入口先同步落终态即赢：`answered` 后 invalidate 返回 409；`invalidated` 后 reply 只当普通消息、`approve-tool` 返回 409 且**不改 `approvedTools`**、`decide` 返回 409 且不投递 host；重复 invalidate / approve-tool 幂等返回原记录且不产生新的状态变更（§5.3、§5.3.1）。
6. **结构化卡片联动 `ApprovalStore`**：新增 `withdrawn` 终态与 `outbox`；失效把关联的 pending/paused 审批置 `withdrawn`、不再投递给 host；已批准/已拒绝的关联审批使失效返回 409。跨 `state.json` 与 `approvals.json` 采用**单提交点（`state.json` 一次原子写：记录 + `decisionOutbox`）+ 幂等 apply + 读侧守卫**；崩溃后启动重放 outbox，第二次写失败时审批仍不可被执行。`decisionOutbox.runtimeSync` 承载 runtime 收敛待办：**全部 runtime 配置更新按 agent FIFO 串行**（`RuntimeSyncQueue`），队列内读最新 store + 不可变快照，`await host.updateAgent` 后校验 `agent.runtimeRevision` 并循环收敛；`approve-tool` 与 `PATCH /api/agents/:id` 共用该机制（§5.3.2–5.3.3、§5.4）。确认消息是提交后的通知性副作用、失败只审计不重试。`PATCH` 改 `approvedTools` 的 `agent_tool_granted` 审计为必选（§6.5）。
7. **唤醒上下文触发自检，不引入后台轮询或自动 LLM 请求**：`agent-awareness` 新增可选的 `pendingDecisions` 区块，只列当前 agent 名下（`sender === self`）仍 pending 的卡片，最多 5 条、最久优先；数据取自当前回合已有的 thread 消息 + 房间终态账本（§9）。
8. **Agent 标记不产生噪音**：`INVALIDATE_DECISION: <messageId> basis=<...> reason=<一句>` 作为 side-effect marker 处理，既不发送房间消息、也不额外唤醒任何 agent；成功/拒绝只写共享记录与审计（§6.1–§6.2）。
9. **终态不可裁剪 + 共享 answered（v2）**：移除每房间 500 条裁剪；记录保留期 = 房间生命周期（与源消息一致，源消息仍可见时不得淘汰）。`answered`/`invalidated` 对所有成员显示为不可操作状态（`message.decision`），多人类房间不再出现「A 已回答、B 仍见卡片可点」（§4.4、§4.5）。

---

## 1. 目标、口径与非目标

### 1.1 目标

- 让「问题已解决 / 前提不成立 / 被新方案取代 / 关联请求已结束」的询问与决策**自动退出待决定托盘**，而不是靠超时假装消失。
- 失效是**业务状态**、房间级共享、可持久化、可解释（谁、何时、依据、原因）、可由 admin 恢复。
- 不破坏现有 `dismissedDecisions`（per-user 忽略）的语义与接口。

### 1.2 已确认口径 → 设计落点

| # | admin 确认口径（2026-12-20） | 设计落点 |
| --- | --- | --- |
| R1 | 房间级共享持久化 `by/reason/basis/at/messageId`；room summary 或接口返回；重启后与晚加入成员可见；不写 `dismissedDecisions` | 顶层 `state.decisionInvalidations[roomId][messageId]`；以脱敏 `decision` 字段随消息返回（§4.5），`roomSummary` 不返回整张 map；§4 |
| R2 | 提问 agent 只能失效自己同房间的 `ask_human`/决策/`tool_request`；admin 可强制失效/恢复；普通成员仅 per-user 忽略 | 目标消息 `sender === 调用 agent`、同房间、主线程、决策卡判定；HTTP 仅 admin；§5.2 |
| R3 | `answered` 与 `invalidated` 原子 first-wins；answered 后 invalidate 409；invalidated 后回答无副作用；重复 invalidate 幂等；结构化 `ask_human`/`tool` 失效同原子写将关联 pending approval 置 `withdrawn` | store 同步检查 + 单提交点（记录 + `decisionOutbox` 同一次写）；`ApprovalStore.withdrawn` + outbox apply + 读侧守卫；回答入口含 `approve-tool`；§5.3–§5.4 |
| R4 | `INVALIDATE_DECISION` 不产生房间消息、不额外唤醒；写共享记录+审计；唤醒上下文只列当前 agent 名下未决问题且有上限；不引入后台轮询或新的自动 LLM 请求 | side-effect marker 返回 `null`（无 outbound）；不再 `agentAct`/唤醒；`agent-awareness.pendingDecisions` 上限 5；outbox apply 复用启动/请求路径，不新增定时器；§6、§9、§5.4.2 |
| R5 | 移除 TTL 隐藏/分组/过期徽标（最多中性「已等待 N 小时」）；超 1h/24h 仍可回答 | `decisions.js` 删除 TTL/expired；`ChatView` 移除过期渲染；§8 |
| R6 | 不引入新的自动 LLM 请求；测试覆盖未授权/跨房间/非决策/重复/answered→409/失效后回答无动作/approval withdrawn/重启与旧房间兼容/并发 answer 与 invalidate | 无新调度/后台任务；验收矩阵 §10（v2 增加 T-DI-21..26；v3 增加 T-DI-27..29：重放不复活、runtimeSync 失败/崩溃/撤销跳过、无卡片走 PATCH；v4 增加 T-DI-30 与 PATCH/runtime 同步必选验收） |

### 1.3 非目标（本任务不做）

- **不改 prose 判定规则**（`R-DECISION-FP-01` 是独立任务）；本设计只把现有纯规则复用到服务端，FP-01 修复后两端自动一致（§7）。
- **不处理 `task.questions`**：任务问题与房间卡片目前没有 messageId 关联；失效不会自动 `resolveQuestion`，也不会改变任务 `awaiting` 状态（见 §12 Q1）。
- **不删消息、不撤回/编辑原消息**；不改变 Matrix 房间事件内容。
- **不做后台轮询、定时过期、自动 LLM 复核**；失效触发只能来自「原提问 agent 的正常回合自检」或「admin 显式动作」。
- **不改变 `dismissedDecisions` 的 per-user 语义和接口**；不把忽略升级为共享状态。
- **不撤销已批准的 `approvedTools`**，不撤销 `approved`/`denied` 的审批；admin restore 只恢复卡片显示，不复活已 `withdrawn` 的审批。
- **不改变 `approve-tool` 的调用方鉴权模型与 `ApprovalStore` 既有审批语义**：只新增目标解析（`messageId` 必填）、终态校验、`withdrawn`/outbox/守卫。`approve-tool` 不自动 `decide()` 关联审批（现有行为，§5.3.1）。
- **不新增无卡片授权入口**：管理员在设置里直接给 agent 开/撤工具，沿用现有 `PATCH /api/agents/:id` 的 `approvedTools` 字段（§2.4/§5.3.1、§5.3.3），不写决策账本。
- **不改变 agent 配置项语义与既有路由权限**：v4 只把 runtime 配置更新统一收口到 `RuntimeSyncQueue`（串行 + revision 收敛 + outbox 重试），不新增配置项、不改变各字段的校验与生效条件。
- **不覆盖 `room_request`**（现有 UI 也不把它放进决策托盘），不覆盖跨租户/跨房间。
- **不做外部 Matrix 客户端直发回答的强保证**：不经过 `/api/rooms/:id/messages` 的人类回复只能在当前可见消息窗口内作为兼容回退（§5.1、§4.5、§11）。

---

## 2. 现状与约束【事实】

### 2.1 决策卡片是前端派生的，没有服务端「决策」实体

- `web/src/components/ChatView.jsx:355-389` 的 `pendingDecisions` 每次从 `messages` 派生：跳过自己发的消息、`room.dismissedDecisions` 中的、以及已有当前人类回复（`sender === human.id && replyTo === message.id`）的卡片；再按 `intent` 分为 `ask_human` / `tool_request` / prose 三类（`room_request` 显式跳过；工具卡还要求 `toolsMode !== "full"` 且工具未被 `approvedTools` 包含）。
- `web/src/lib/decisions.js:186-226` 的 `proseDecisionVerdict` 决定 prose 消息是否出卡；`decisionChoices`（253-263）决定按钮。
- `web/src/lib/decisions.js:303-329` 的 `composeDecisionTray` 目前按 `DECISION_TTL_MS`（3-7）把卡片分为 `active` / `expired`，并计算 `expiredCount` / `hiddenTotal` / `dismissIds`。
- `web/src/components/ChatView.jsx:1041-1149` 渲染卡片（1070 行为「已过期」徽标）；1739-1819 渲染托盘（1779-1783 把 `expired` 也展开，1794-1795 显示「（含 N 项已过期）」）。
- 结论：失效必须是**新增的服务端房间级状态**，由 UI 在派生 pending 时叠加过滤；不可能只改前端。

### 2.2 现有忽略（per-user）接口与存储

- `app/server.mjs:2730` 的 `roomSummary` 每个 viewer 返回 `dismissedDecisions`（来自 `store.roomPref(viewerId, roomId)`）；`app/store.mjs:581-631` 的 `updateRoomPref` 维护 per-user 列表。
- 路由：单条 dismiss（`app/server.mjs:14287-14303`）、批量 dismiss/restore（14305-14354）；均写 `room_decision_dismissed` / `room_decision_restored` 审计。
- `web/src/App.jsx:1163-1228` 在 dismiss/restore 响应后把 `dismissedDecisions` 合并回对应 room；`web/src/api.js:315-329` 是对应 API 封装。
- 结论：**不复用也不改** `dismissedDecisions` 与这三个接口；新状态独立命名、独立路由，避免把共享失效误写成某人的忽略。

### 2.3 消息元数据与房间摘要

- Matrix 事件在 `engine/src/matrix-transport.mjs:520-548` 归一化，携带 `id/sender/senderKind/text/intent/tool/question/options/turnId/taskId/replyTo/threadId/createdAt/mentions`；`app/server.mjs:2635-2666` 的 `messageView` 暴露这些字段；`getEvent(roomId, eventId)`（`matrix-transport.mjs:268-276`）可按房间取单条事件。
- `app/server.mjs:2668-2754` 的 `roomSummary` 是房间列表/详情共用返回：`...room` + viewer 派生字段（`dismissedDecisions` 在 2730）。因此**不要把内部回答记账放进 room 对象**，否则会随 `...room` 外泄；房间级失效记录由 `roomSummary` 显式附加。
- `app/store.mjs:336-339` 的 `save()` 用 `writeFileAtomic` 原子写整个 `state.json`；`removeRoom`（646-654）会清理 `roomPrefs`，新顶层映射也要同步清理。
- `roomSummary` **不返回完整消息列表**，只有 `lastMessage: messageView(last)`（`app/server.mjs:2749`）；消息页由 `GET /api/rooms/:id/messages`（14217-14238）、线程（14208-14215）、提及（2756-2793）、搜索（14140-14177）分别返回；`messageView`（2635-2666）是多处共用映射，要在消息上附带房间级状态需按 `roomId` 注入（§4.5）。
- 本次检索 `app/` 与 `engine/src/` 未发现应用层消息保留/清理机制（关键词 retention/purge/prune/maxMessages 等）；消息事实源是 Matrix 房间历史。因此「记录保留期与源消息一致」= 跟随房间生命周期，不做计数裁剪（§4.4）。

### 2.4 两套「审批/等待」机制目前没有关联

- **消息级卡片**：`engine/src/gateway.mjs:4738-4760` 把 `ASK_HUMAN` / `REQUEST_TOOL` 标记变成 `ask_human` / `tool_request` 消息（带 `turnId`：gateway.mjs:5782-5796 发送时写 `turnId: turn?.id`）。`tool_request` 的「批准」走 `POST /api/agents/:id/approve-tool`（`app/server.mjs:3948-3969`、路由约 14965-14975），效果是把工具加入 `agent.approvedTools` 并回一条消息；「拒绝」只是发一条普通消息（`web/src/App.jsx:1277-1287`）。`ask_human` 的回答就是人类 `replyTo` 回复（ChatView `onSend(choice, message.id)`）。
- **执行前审批**：`app/approvals.mjs` 的 `ApprovalStore`（`approvals.json`，状态 `pending/approved/denied/paused/stale`，12 行）由 host turn / `decideToolGate` 创建（`app/server.mjs:1966-2026`、`app/tool-gate.mjs:80-288`），在 AlertsView「执行前审批」中决策（`web/src/components/AlertsView.jsx:340-470`）；决定后经 `deliverHostApproval`（`app/server.mjs:2032-2103`）投递 host，`HOST_APPROVAL_ACTIONS`（1674）只映射 approved/denied/paused。
- **缺口**：`ApprovalStore` 记录没有 messageId，消息级卡片也没有 approvalId；两头目前靠 `(agentId, roomId, tool, turnId)` 可以推断同一回合，但没有显式关联。§5.4 定义显式 + 隐式关联规则。
- **`approve-tool` 目前完全绕过终态判定**（`app/server.mjs:3948-3969`，路由 14972-14976）：只接收 `{roomId, tool}`，直接 `agent.approvedTools += tool` → `store.save()` → `host.updateAgent` → 发「已批准使用 …」；不解析目标 `tool_request` 消息的 `messageId`、不查失效/回答账本、不触碰 `ApprovalStore`。所以「先失效工具卡、再调 approve-tool」仍会授权工具（reviewer 复现成立），失效与批准并发也可能都成功；v2 在 §5.3.1 收敛。
- **所有 `approve-tool` 调用方都在卡片上下文中**（v3 核对）：`api.approveTool`（`web/src/api.js:397-399`）只被 `App.jsx:1230-1238` 包装；`onApproveTool` 只传给 `ChatView`（`App.jsx:2101`，卡片按钮 `ChatView.jsx:1082`）与 `InboxView`（`App.jsx:1988`，alerts 列表 `InboxView.jsx:302`）；`AlertsView.jsx:553` 同样来自消息项。`AgentSettings.jsx` 的 `approve-tool` 按钮样式不调用该 API。因此 `messageId` 可无条件必填，不存在需要「无卡片 approve-tool」的合法调用方。
- **无卡片授权/撤权已有独立入口**：`PATCH /api/agents/:id`（路由 14920 → `updateAgent` 3580；`body.approvedTools` 分支 3650-3655；`toolsChanged` 时重算 `extraArgs` 3661-3665、`store.save()` 3872、`await host.updateAgent(agent)` 3895-3906）。该路径是显式配置操作（管理权限沿用现有路由），不经过决策账本；当前**没有**成功/失败后的重试或 outbox（`store.save()` 后直接 `await host.updateAgent`，抛错向上冒泡），也**没有** `agent_tool_granted` 审计（只有 `agent_driver_changed` 等零星审计）。
- **`host.updateAgent` 是异步整量替换、无串行化**（`app/gateway-host.mjs:834-855`）：每次用传入的 `agent` 重建 runtime（`createRuntime`）并 `await gateway.replaceRuntime(id, runtime, old)`；`server.mjs` 有约 10 处调用（1420、2253、3906、4030、4038、4144、4942、4965、11883 等），各调用点各自 `await`，互相之间没有 per-agent 队列或版本检查——两个并发更新可能乱序完成，后完成的旧快照会覆盖新状态（reviewer 第 3 轮指出的失配）。v4 由 §5.3.2 的 `RuntimeSyncQueue` 统一收口。
- **`ApprovalStore` 写路径**：`decide()`（`app/approvals.mjs:107-138`）与 `tick()`（266-280）各自只在 `pending`/`paused` 上跃迁并一次 `#save()`（`writeFileAtomic`，33-35）；`deliverHostApproval`（`app/server.mjs:2032-2103`）仅映射 `HOST_APPROVAL_ACTIONS`（1674：approved/denied/paused）。构造时 `ApprovalStore` 会立刻 `tick()`（21），且 `list/get/statusCounts` 也惰性 `tick()`（42、52、283）——outbox 守卫必须覆盖这些入口（§5.4）。
- **任务问题**：`ASK_HUMAN` 带 `taskId` 时 gateway 调 `onTaskAwaiting`（`gateway.mjs:4738-4746`）→ `taskAwaitingByAgent`（`app/server.mjs:5528-5538`）→ `tasks.addQuestion`（`app/tasks.mjs:625-642`），问题条目没有 messageId，也不属于 `ApprovalStore`。

### 2.5 唤醒上下文（agent awareness）

- `engine/src/scheduler.mjs:1203-1254` 的 `#envelope` 用 `thread.messages` 过滤出 `visible`（1209-1214），再同步调用 `roomContextProvider`（1227-1236）；只传 `roomId/threadId/agentId/memberIds/membershipChanges`，**没传消息**。
- `app/gateway-host.mjs:136-145` 的 `resolveAwarenessProvider` 只接受同步函数；`buildRoomContext`（176-222）组装 `buildAgentAwareness`（`app/agent-awareness.mjs:247-317`）。现有 provider：`taskAwarenessFor` / `goalAwarenessFor`（`app/server.mjs:1796-1818`）。
- `app/agent-awareness.mjs:413-511` 的 `formatAgentAwareness` 渲染快照文本，末尾 `boundBlock` 限制 3000 字符（15-23、403-407）；`truncated` 中 `directory` 是条件字段（`...(directoryList ? {...} : {})`），已有测试对 `truncated` 做 `deepEqual`（`app/test/agent-awareness.test.mjs:213-219`），新增 key 必须保持条件化以免破坏旧断言。
- 结论：pending 清单必须**在现有回合内同步算出来**（不新增 I/O、不新增后台任务）；最小改动是 scheduler 把 `visible` 传给 provider，再由 server 侧 provider 用 store 账本过滤。

### 2.6 运行与鉴权约束

- 控制面单进程、store 同步内存操作 + `writeFileAtomic`；gateway 支持 in-process 与 child-process 两种模式，回调需经 `app/gateway-host.mjs` 透传、`app/gateway-process.mjs:181-190` 做 IPC 代理（参考 `onTaskDone` / `onArtifact` 的接法：`app/server.mjs:1862-1873`）。
- 管理员判定沿用 `requireAdminOrLocal`（`app/server.mjs:8813` 附近：`authEnabled` 关闭时本地即管理员；开启时 `authUser.role === "admin"`）；viewer id 参考 `decisionViewerId`（`app/server.mjs:8670` 附近：`authUser.matrixId ?? authUser.id ?? store.human.id`）。
- 人类发送消息入口是 `POST /api/rooms/:id/messages`（`app/server.mjs:14356-14435`）：先做 `awaiting` 任务恢复（14382-14394），再 `sender.client.send`（14397-14403）。这是当前唯一能在服务端同步观察「人类回答某人」的通道；外部 Matrix 客户端直发不经过它。
- 提示词由 `engine/src/reply.mjs:226-296` 的 `buildAgentPrompt` 统一生成；响应标记解析在 `parseMarkerLine`（303-379）与 `parseStructuredReply`（14-111）；gateway 的 side-effect 分类在 `gateway.mjs:4682`（`sideTypes`）与 `#applySideAction`（4652-4659）。

---

## 3. 方案对比【设计】

### 方案 A（推荐）：房间级结果账本 + 共享核心模块 + `ApprovalStore.withdrawn`

- 在 `state.json` 增加房间级 `decisionInvalidations`（公开）、`decisionAnswers`（脱敏后共享）与内部 `decisionOutbox`。
- 新增 `app/decision-invalidation.mjs`：`invalidateDecision` / `restoreDecisionInvalidation` / `applyDecisionEffects` / `decisionStateOf` / `resolveApproveToolTarget` / `approveToolDecision` / `decisionBlockedForApproval` / `recordDecisionAnswer` / `pendingDecisionsForAgent`；由 marker 回调、HTTP 路由与 `approve-tool` 共用。
- `ApprovalStore` 增加 `withdrawn` 状态、`withdraw`、`data.outbox` 与 `isBlocked` 守卫；失效时按 §5.4 的 outbox 协议撤回关联审批。
- 消息返回附带脱敏 `decision` 字段（§4.5）；UI 删除 TTL 过期逻辑、按 `message.decision` 过滤并展示徽标（失效 + 已回答）；唤醒上下文增加 pending 清单。

### 方案 B（不选）：只从消息历史派生，不加持久化状态

- 失效 = 前端/服务端扫描到某条系统标记？没有可承载共享失效的持久数据；必须新增消息或外部存储，违背「不产生房间消息」；`answered` 与 `invalidated` 无法原子 first-wins（历史扫描是异步且不完整）；无法可靠把关联审批置 `withdrawn`。**否决**。

### 方案 C（不选）：每个决策独立记录文件/独立服务

- 与现有单 `state.json` / `approvals.json` 结构割裂，引入多文件写入与一致性负担；对当前规模是过度设计。**否决**。

| 维度 | A（推荐） | B（仅历史派生） | C（独立存储/服务） |
| --- | --- | --- | --- |
| 房间级共享 + 重启/晚加入可见 | 是（同一 state 文件） | 否/需伪造消息 | 是 |
| first-wins 原子性 | 是（同步 + 单提交点 + 回答预留 + outbox 守卫） | 否 | 需跨库事务 |
| 关联审批 `withdrawn` | 是（outbox 可恢复提交 + 读侧守卫） | 不可靠 | 复杂 |
| 改动面 | 中（1 新模块 + 若干落点） | 大且脆弱 | 大 |
| 迁移/兼容 | 旧房间读取为空；不改 `dismissedDecisions` | 不可控 | 需迁移 |

**重估条件**：若单房间记录量或 `state.json` 体积超过 §4.4 阈值，把账本迁到独立 `decisions.json`（或 SQLite）；`decision` 字段与接口形态保持不变。记录不做计数裁剪（v2，§4.4）。
---

## 4. 数据模型与存储【设计】

### 4.1 `state.json` 新增顶层字段

```jsonc
{
  "decisionInvalidations": {
    "<roomId>": {
      "<messageId>": {
        "messageId": "$event-id",
        "kind": "ask_human",            // "ask_human" | "tool" | "prose"
        "basis": "resolved",            // "resolved" | "premise_invalid" | "superseded" | "request_gone"
        "reason": "问题已解决：PR 已合并", // 1..200 字符（trim 后）
        "by": "@rsi-lead:host",         // agent id / admin 用户 id / 本地 human id
        "byKind": "agent",              // "agent" | "admin" | "local"
        "at": 1797756000000,            // epoch ms
        "approvalIds": ["apr_..."]      // 被本次失效置 withdrawn 的审批 id（可空数组）
      }
    }
  },
  "decisionAnswers": {
    "<roomId>": {
      "<messageId>": {
        "by": "@admin:host",
        "byKind": "admin",
        "at": 1797756000000,
        "channel": "reply",             // "reply" | "approve_tool" | "approval_decide"
        "replyMessageId": "$reply-event-id" // 预留时为 null，发送成功/回填后写入
      }
    }
  },
  "decisionOutbox": {
    "approvalWithdraw": [               // 已提交、待应用到 approvals.json 的派生效果（§5.4.2）
      {
        "id": "out_...",                // 条目唯一 id；apply 只按 id 清理，避免并发 drain 误删新条目
        "approvalId": "apr_...",
        "roomId": "$room",
        "messageId": "$evt-1",
        "by": "@rsi-lead:host",
        "byKind": "agent",
        "at": 1797756000000,
        "reason": "问题已解决：PR 已合并"
      }
    ],
    "runtimeSync": [                    // 待收敛到运行中 host 的 runtime 待办（v4：按 agent 记录 minRevision；§5.3.2 / §5.4.2）
      {
        "id": "out_...",
        "agentId": "agent-id",
        "minRevision": 7,               // 提交时该 agent 的 runtimeRevision；host 收敛到 >= 此版本后可清理
        "reason": "approve_tool",       // "approve_tool" | "agent_patch" | "agent_config"
        "tool": "Bash",                 // 可选：approve_tool / PATCH 工具变更时记录，用于审计与 skipped 判定
        "roomId": "$room",              // 可选
        "messageId": "$evt-1",          // 可选
        "at": 1797756000000
      }
    ]
  }
}
```

字段约束：

- `agent.runtimeRevision`（v4，新增于 agent 实体）：非负整数，旧数据归一化为 `0`；任何会改变该 agent runtime 配置的 store 提交（`approvedTools`、`extraArgs`、模板/提示词/模型/驱动/host 等）在**同一次 `save()`** 里把它 `+1`。它是 runtime 收敛的单调版本号（§5.3.2）。
- `runtimeSync` 条目 `minRevision`：提交后的新 revision；`host` 一旦确认收敛到 `>= minRevision` 的版本，该条目即可清理；`tool` 仅用于审计与「已撤销」判定，不参与驱动同步（同步总是把 host 拉到**最新** store 状态）。
- `messageId`：1..200 字符（与 `parseDecisionMessageIds` 上限一致），不含空白。
- `basis`：四值枚举；UI 文案映射：`resolved→已解决`、`premise_invalid→前提不成立`、`superseded→被取代`、`request_gone→请求已结束`。
- `reason`：`trim` 后 1..200 字符；**必填**（保证「保留原因」可解释）。
- `by`：marker 通道 = gateway 识别的发送 agent id；HTTP 通道 = `decisionViewerId(authUser)`；`byKind`：marker=`agent`；HTTP 且 `authEnabled`=`admin`；HTTP 且未启用 auth=`local`。
- `at`：服务端时钟 `Date.now()`；测试可注入 `now`。
- `channel`：回答来源；同一 `messageId` 只有首条记录（first-wins）；`approve_tool` 与 `approvedTools`、`decisionOutbox.runtimeSync` 条目在同一次 `store.save()` 中提交（§5.3.1）。
- `decisionInvalidations` 与 `decisionAnswers` 都**不以整张 map 对外暴露**：通过 `decisionStateOf(store, roomId, messageId)` 脱水成 `decision` 字段随消息返回（§4.5），对所有 viewer 相同。
- `decisionOutbox` 是内部提交日志，不进入 `roomSummary`、消息视图或任何 HTTP 响应；仅 `applyDecisionEffects` 读取与清理（§5.4）。条目以 `id` 标识，清理只按 `id` 删除（重放/并发 drain 均幂等）。

### 4.2 兼容性与归一化

- 旧 `state.json` 没有这三个字段：`Store` 构造时归一化为 `decisionInvalidations: {}`、`decisionAnswers: {}`、`decisionOutbox: { approvalWithdraw: [], runtimeSync: [] }`（与 `roomPrefs` 同样处理，`app/store.mjs:281-282` 附近），`store.save()` 会在下一次写入时补上；**旧房间按空处理**，不需要迁移脚本；旧 state 的 `decisionOutbox` 只有 `approvalWithdraw` 时补 `runtimeSync: []`。
- `removeRoom`（`app/store.mjs:646-654`）同时删除三个结构中该 `roomId` 的条目（含 `decisionOutbox.approvalWithdraw` 与 `runtimeSync` 里 `roomId` 匹配的条目）。
- `approvals.json`：旧文件没有 `outbox` 字段时归一化为 `[]`（`#read`，`app/approvals.mjs:24-31`）；旧审批记录缺 `decisionMessageId` 视为 `null`。
- agent 实体旧数据没有 `runtimeRevision`：`Store` 归一化时补 `0`（`app/store.mjs:242` 附近的 agent 归一化处，与 `approvedTools` 同款：`if (!Number.isFinite(agent.runtimeRevision)) agent.runtimeRevision = 0`）；旧 state 的 `decisionOutbox.runtimeSync` 条目（若有）按 `minRevision: 0` 兼容。
- 备份/恢复/导出：两字段属于普通 `state.json`，随现有备份链路走；`stripSecrets` 不受影响（无凭据字段）。不改变现有导出契约。
- `...room` 不包含这两个字段（它们是顶层 map），避免房间列表/详情接口意外外泄内部记账。

### 4.3 store 方法契约（同步、各自一次 `save()`）

| 方法 | 语义 | 返回 |
| --- | --- | --- |
| `decisionStateOf(roomId, messageId)` | 纯读：失效记录优先返回 `invalidated`，否则回答记录返回 `answered`，否则 `null`（字段按 §4.5 脱敏） | `DecisionState \| null` |
| `invalidateDecision(roomId, messageId, record, { withdrawApprovalIds = [] })` | **同步**检查 `decisionAnswers[roomId][messageId]` 与已有 `decisionInvalidations`：answered → 不写；已有 → 不覆盖；否则写入失效记录 **并**向 `decisionOutbox.approvalWithdraw` 追加 `withdrawApprovalIds` 条目，**一次 `save()`**（唯一提交点） | `{ ok, existing?, answered? }` |
| `recordDecisionAnswer(roomId, messageId, record)` | **同步**检查失效记录：已失效 → 不写；已有回答 → 不覆盖；否则写入并 `save()` | `{ ok, existing?, invalidated? }` |
| `recordDecisionAnswerAndApproveTool(roomId, messageId, record, { agentId, tool, extraArgs, outboxId })` | **同步**做 first-wins 检查（已失效 → 不写；已有回答 → 不覆盖；否则写入），并在**同一次 `save()`** 内写 `decisionAnswers`、追加 `agent.approvedTools`、写 `agent.extraArgs`、`agent.runtimeRevision += 1`、`markRead`、向 `decisionOutbox.runtimeSync` 追加 `{ id: outboxId, agentId, minRevision: agent.runtimeRevision, reason: "approve_tool", tool, roomId, messageId, at }`；`extraArgs` 由调用方用 `toolArgsFor` 预计算传入 | `{ ok, existing?, invalidated?, added?, runtimeRevision? }` |
| `bumpAgentRuntime(agentId, { reason, tool?, roomId?, messageId?, outboxId? })` | 供 `PATCH /api/agents/:id` 等配置写路径调用：当 runtime 相关字段变化时在同一事务里 `agent.runtimeRevision += 1` 并追加 `runtimeSync` 条目（`minRevision`=新版本；已由调用方修改的字段随后由调用方 `save()`，或本方法负责 `save()` 一次） | `{ runtimeRevision, outboxId } \| null` |
| `runtimeSyncEntriesFor(agentId)` | 纯读：当前某 agent 的 `runtimeSync` 条目（按 `minRevision` 升序） | `Entry[]` |
| `finalizeDecisionAnswer(roomId, messageId, replyMessageId)` | 回填预留记录的 `replyMessageId` 并 `save()` | `{ ok }` |
| `clearDecisionAnswerReservation(roomId, messageId)` | 发送失败时撤销本次预留（仅当 `replyMessageId === null`） | `{ ok }` |
| `clearDecisionOutbox(ids)` | 按 `id` 移除已应用的 outbox 条目（`approvalWithdraw` 与 `runtimeSync` 通用）并 `save()`；不存在则 no-op（§5.4） | `boolean` |
| `restoreDecisionInvalidation(roomId, messageId)` | 删除失效记录并 `save()`（若存在） | `{ ok, removed: boolean }` |

> 所有判定与写入在同一个同步调用内完成，Node 单进程事件循环中不会被其它请求插入；这就是「原子 first-wins」的实现基础（§5.3）。**v2 不再有 `pruneDecisionInvalidation`**（§4.4）；跨文件副作用不假设两次写原子，而由 §5.4 的 outbox 协议保证可恢复与不可被执行。**v4**：runtime 相关提交必须同时推进 `agent.runtimeRevision` 并写 `runtimeSync` 条目（同一 `save()`），后续由 §5.3.2 的队列收敛。

### 4.4 容量与保留期（v2：取消裁剪，终态不可淘汰）

- **不设条数上限、不做计数淘汰**：`decisionInvalidations` 与 `decisionAnswers` 的保留期 = 房间生命周期（与源消息一致）。消息事实源是 Matrix 房间历史，本仓库没有应用层消息保留/清理（§2.3），所以「源消息仍可见 → 记录必须存在」。只有 `removeRoom` 或 admin `restore` 会删除记录；不存在「第 501 条失效挤掉第 1 条、旧卡重新出现在托盘」的路径。
- **为什么改（v1 缺陷）**：v1 的 500 条上限与「invalidated 是持久化终态、TTL 不再隐藏」的确认口径冲突；reviewer 的复现成立。
- **载荷有界**：不再在 `roomSummary` 返回整张 map（v1 最多 ~100KB）；`decision` 字段只挂在当前响应实际包含的消息上（`GET /messages` 每页 ≤ 200 条、每条附加 ~150B），载荷与页大小线性，与历史记录总量无关（§4.5）。
- **增长与观测**：每房间记录量 = 该房间历史决策数，单条约 250B；`state.json` 每次 save 全量重写的成本纳入观测。**重估条件**：单房间记录 > 5000 条或 `state.json` > 2MB 时，把两个账本迁到独立 `decisions.json`（或 SQLite）并按 id 查表；迁移前不改 `decision` 字段与接口形态。
- **迁移**：无上限迁移、无删除；旧 state 读取为空（§4.2）。

### 4.5 共享终态视图 `decision`（v2 新增，解决多人类与终态可见性）

每条返回给客户端的消息在命中账本时附带（`messageView` 或调用点注入）：

```jsonc
// invalidated（字段固定为：state, basis, reason, by, byKind, at）
"decision": {
  "state": "invalidated",
  "basis": "resolved",
  "reason": "问题已解决：PR 已合并",
  "by": "@admin:host",
  "byKind": "admin",
  "at": 1797756000000
}
// answered（字段固定为：state, channel, by, byKind, at）
"decision": { "state": "answered", "channel": "approve_tool", "by": "@admin:host", "byKind": "admin", "at": 1797756000000 }
```

- **推导**：`decisionStateOf(store, roomId, messageId)` —— `decisionInvalidations[roomId][id]` 存在 → `invalidated`；否则 `decisionAnswers[roomId][id]` 存在 → `answered`；否则不输出该字段。二者互斥由 first-wins 保证（§5.3）。
- **对所有 viewer 相同**：不再按当前 viewer 判断是否已回答。脱敏：只给 `state/basis/reason/by/byKind/at/channel`，不含回答正文、不含任何凭据或私有字段；`by` 用现有 id（前端 `memberById` 解析显示名，找不到就直接显示 id）。
- **注入点**：`messageView`（`app/server.mjs:2635-2666`）增加可选参数或包装 `withDecision(m, roomId)`；调用点：`GET /api/rooms/:id/messages`（14229）、`roomSummary.lastMessage`（2749）、线程根与消息（2628-2629）、`mentionsSummary`（2781）、`alertsSummary`（4313）、搜索（14158）、oversight 消息（12846）。`roomSummary` 其余字段不变，`dismissedDecisions` 原样保留。
- **响应**：`invalidate` / `restore` 返回受影响消息的 `decision`，前端就地合并到该消息，不再合并整张 map。
- **旧数据兼容**：本功能上线前已回答的旧卡片没有账本记录（`decision` 缺失），前端保留现有 `answerFor`（`replyTo` + 当前 viewer）作为回退；上线后的新回答一律先写账本再发消息（§5.3），不再依赖该回退。
- **语义**：`invalidated` → 不进托盘/计数、不可回答/不可批准；`answered` → 不进托盘/计数、卡片显示「已由 X 回答」且不再可操作；服务端各入口同样拒绝（§5.3）。

---

## 5. 状态机、权限与一致性

### 5.1 生命周期（按决策消息 id）

```text
                      ┌──────────── answered（终态；human 回答被记录）
                      │
pending（派生） ──────┼──────────── invalidated（终态；agent 自检 / admin 强制）
                      │                  │
                      │                  └── admin restore ──▶ pending（仅恢复显示；已 withdrawn 审批不复活）
                      │
                      └─（per-user ignored 是叠加层，不是决策终态；不在本账本中）
```

- `pending` 不落库：仍由消息 + 终态账本派生；UI 过滤见 §8。
- `answered` / `invalidated` 互斥；`decisionAnswers` 或 `decisionInvalidations` 任一存在即离开 `pending`，且对全房间成员一致（`message.decision`，§4.5）。
- 回答判定（`isAnswered`，服务端权威）：
  - 首选：`decisionAnswers[roomId][id]` 存在（三个回答入口都写它：reply / `approve-tool` / `approval_decide` 镜像，§5.3）。
  - 结构化 `tool`：`store.agent(target.sender).approvedTools` 已包含该 `tool`（含旧数据/无卡片场景）。
  - 关联审批：显式/隐式关联的 `ApprovalStore` 审批已是 `approved`/`denied`（镜像尚未 apply 时的读侧回退，§5.4）。
  - 旧数据兼容：当前可见消息里存在人类成员（`sender` 属于房间人类成员，或 `sender === store.human.id`）且 `replyTo === id` 的历史回复——仅作为上线前旧卡片/外部 Matrix 客户端的回退，新回答不再依赖它。
- 失效不影响 `dismissedDecisions`：某成员之前忽略过该卡片，失效后它的 dismissed id 仍保留，但「已忽略 N 项」计数过滤掉已失效消息（§8.2），不改存储。

### 5.2 权限矩阵

| 操作者 | 失效 | 恢复 | 忽略 |
| --- | --- | --- | --- |
| 原提问 agent（marker，身份 = Matrix 事件 sender，gateway 透传） | ✅ 仅自己 `sender === agentId`、同房间、主线程、决策卡 | ❌ | — |
| 其他 agent（marker） | ❌ 审计 `not_owner` | ❌ | — |
| admin（HTTP） | ✅ 任意可访问房间的决策卡（强制失效） | ✅ | ✅（per-user，原接口） |
| 普通人类成员 / 非 admin（HTTP） | ❌ 403 `admin_required` | ❌ 403 | ✅（per-user，原接口） |
| 非房间成员 / 跨房间 / 跨租户 | ❌ 404 或 403（沿用房间访问控制） | ❌ | ❌ |
| admin 在 marker 里（若误发） | 按普通 agent 处理：只能匹配 `sender === 该 agent`；不获得管理员特权 | ❌ | — |

**身份来源**：marker 不在文本里声明「我是谁」，而由 gateway 用当前回合的 `agentId` 传入；服务端还会核对目标事件 `sender === agentId`。HTTP 用 `authUser`（沿用 `requireAdminOrLocal`），不信任 body 中的 `by`。

**目标合法性**（服务端统一判定 `decisionKindOf(event, ctx)`）：

- 目标必须能在该 `roomId` 取到事件（`getEvent(roomId, messageId)`）；取不到 → 404/拒绝。
- 目标 `threadId === "main"`、`sender` 是 agent（`store.agent(sender)` 存在）；人类发的消息不算决策卡。
- `intent === "ask_human"` → `ask_human`；`intent === "tool_request"` → `tool`（`tool` 字段缺失时按 UI 同款从正文 `申请工具：X` 兜底解析）；其他结构化 intent（含 `room_request`、`task`、`done` 等）→ 非决策卡。
- 无结构化 intent 时按共享的 prose 规则：`classifyProseDecision(text).kind === "ask"` 且 `proseDecisionVerdict(...).show === true`（多人类房间按房间内人类成员集合放宽提及门禁，见 §7.1）→ `prose`。
- 非决策卡统一拒绝：HTTP 409 `not_a_decision_card`；marker 审计 `decision_invalidate_rejected reason=not_decision`。

**回答入口的授权边界**（v2）：`answer` 入口不走 agent marker——人类 `replyTo` 回复沿用 `/api/rooms/:id/messages` 的发送者与房间访问控制；`approve-tool` 沿用该路由现有鉴权模型（本稿不扩大也不收紧），新增的只是目标解析与终态校验；`/api/approvals/:id/decide` 沿用现有审批路由权限。回答入口只接受能被判定为决策卡的目标（§5.3.1）。

### 5.3 first-wins、幂等与并发

**三个回答入口，一个终态账本（v2）**：

- A. 人类回复：`POST /api/rooms/:id/messages` 带 `replyTo`。
- B. 工具批准：`POST /api/agents/:id/approve-tool`（§5.3.1）。
- C. 执行前审批：`POST /api/approvals/:id/decide` 的 allow/deny 及 timeout deny（经 approvals outbox 镜像，§5.4）。
- 失效入口仍是两个（`INVALIDATE_DECISION` marker、admin HTTP）。所有入口在同一个同步临界区内读写同一账本：**先落终态者赢**，其余返回冲突且不产生副作用。

**失效入口（marker / admin HTTP 共用的核心流程）**：

1. 校验输入（`messageId`、`basis`、`reason`）→ 失败 400 / marker 拒绝 `bad_marker`。
2. 取目标事件并判定 `kind`；权限校验（§5.2）。
3. 若已有 `decisionInvalidations[roomId][id]`：**幂等**——不覆盖原 `basis/reason/by/at`；重跑一次 outbox apply（自愈）；返回 200 + 原记录（`idempotent: true`）。
4. 若已有 `decisionAnswers[roomId][id]`，或目标满足回答判定（§5.1：历史人类回复 / 已批准工具 / 关联审批已决）：把缺的 answer 记录补齐 → 返回 **409 `decision_answered`**（显式关联审批已决时为 409 `approval_already_decided`，见 5）；不写失效、不改审批。
5. 计算关联审批（§5.4.3 `findLinkedApprovals`）；若存在**显式关联**且已 `approved`/`denied` 的审批 → 返回 **409 `approval_already_decided`**，不写任何状态。
6. **提交**（一次同步 `store.save()`）：`store.invalidateDecision(roomId, id, record, { withdrawApprovalIds })` 写入失效记录（`approvalIds` = 关联的 pending/paused 审批 id）+ 向 `decisionOutbox.approvalWithdraw` 追加同批条目。← **唯一提交点**
7. **应用**（同一同步回合、无 await）：`applyDecisionEffects()` 调 `approvals.withdraw(ids)`（一次 `approvals.json` 原子写）→ 成功则清 outbox 条目 → 写审计 → 返回 200。若第二次写失败：失效已成立，返回 200 + `approvalWithdrawPending: true`，outbox 保留（读侧守卫 + 重启重放兜底），审计 `decision_outbox_apply_failed`（§5.4.2）。
8. 失败/拒绝一律写审计（`decision_invalidate_rejected` / `decision_answer_rejected`），不产生房间消息。

**回答入口 A：人类回复（`POST /api/rooms/:id/messages` 带 `replyTo`）**：

1. 若 `replyTo` 命中失效记录：**跳过** `awaiting` 任务恢复（`app/server.mjs:14382-14394`），不写 `decisionAnswers`，不触发审批/就绪动作；消息照常发送（作为普通回复消息）；写审计 `decision_answer_after_invalidation`。
2. 否则，若目标事件是决策卡且尚无回答记录：在 `sender.client.send` **之前**同步写入 `decisionAnswers` 预留 `{ by, byKind, at, channel:"reply", replyMessageId: null }`（与并发失效的先后由谁先同步写决定）；发送成功 → 回填 `replyMessageId`；发送失败 → 撤销预留。若目标事件取不到或不是决策卡 → 保持原行为（不预留；失效侧仍可回退扫描消息历史）。
3. 已有 `decisionAnswers` 时不覆盖（第一条人类回答为准；后续人类回复仍可发送，不影响账本）。
4. 入口 B 见 §5.3.1；入口 C 的镜像见 §5.4。

**并发场景**：

| 场景 | 结果 |
| --- | --- |
| answer(reply) 与 invalidate 同时到达 | 同一同步临界区先写者赢：reply 先 → invalidate 409 `decision_answered`；invalidate 先 → reply 不记账、按普通消息发、跳过任务恢复 |
| `approve-tool` 与 invalidate 同时 | 先完成同步提交块者赢：approve-tool 先 → invalidate 409 `decision_answered`；invalidate 先 → approve-tool 409 `decision_invalidated`，不改 `approvedTools`、不更新 host、不发批准消息 |
| `approve-tool` 重复点击（同 `messageId`） | 首次写 `decisionAnswers{channel:"approve_tool"}` + `approvedTools` + `decisionOutbox.runtimeSync`；后续 200 `idempotent:true`，**纯回放**：不改 `approvedTools`、不调用 `host.updateAgent`、不重发消息（§5.3.1） |
| `approve-tool` 后管理员撤销工具，再重放旧批准请求（同 `messageId`） | 200 `idempotent:true` 纯回放；`approvedTools` 保持已撤销、不复活；需要重新授权时走新的显式操作（v3） |
| `approve-tool` 提交后 `host.updateAgent` 失败 / 进程崩溃 | `decisionOutbox.runtimeSync` 条目保留；drain / 重启重放时同步 host；若期间工具已被撤销则跳过并清条目（§5.3.1、§5.4.2） |
| 批准 T 的 host 更新在途时管理员 PATCH 撤销 T（或再授权 T2） | per-agent FIFO + `runtimeRevision` 收敛：在途旧快照完成后队列以最新状态再同步，host 最终为最新 `[]`（含 T2 场景为 `[T2]`），outbox 清空；旧快照不会最后覆盖（§5.3.2、T-DI-30） |
| `approve-tool` 与另一人类的拒绝回复并发 | 同一临界区先写者赢；后者得到 409 `decision_answered` 或按普通消息发送 |
| 重复 invalidate（agent 重试 / admin 双击） | 第一次写；后续 200 `idempotent: true`，`by/reason/basis/at` 不变 |
| invalidate 与 `ApprovalStore.decide` 同时 | 两者同步；decide 先 → 审批已决 → invalidate 409 `approval_already_decided`；invalidate 先 → 守卫（outbox 待撤回 ∨ 失效记录）使 decide 409 `approval_withdrawn`，不投递 host |
| 同一审批被 decide 两次 / timeout 与人工并发 | ApprovalStore 既有 `pending/paused` 判定不变；outbox 只记真实进入终态（approved/denied）的跃迁，镜像幂等 |
| invalidate 后人类回答 | 仅普通消息，无 `decisionAnswers`、无任务恢复/审批动作 |
| 失效期间回答后再 admin restore | restore 只删失效记录；失效期间的回复带 `replyTo`，前端兼容回退仍视其已回答（§4.5），卡片不会重新出现；要重新询问由提问 agent 重新发起（v1 的 Q2 歧义已决） |
| invalidate 提交后、apply 前进程崩溃 | 重启时先重放 outbox：审批在提供服务前已是 `withdrawn`（§5.4.2） |
| invalidate 提交后、apply 时第二次写失败 | 失效仍成立并返回 200 + `approvalWithdrawPending:true`；守卫拒绝 decide/投递；outbox 留待下次 drain/重启（§5.4.2） |

### 5.3.1 工具批准入口 `POST /api/agents/:id/approve-tool`（v3：必填 `messageId`、纯回放幂等、runtime 同步 outbox）

**现状问题**（【事实】`app/server.mjs:3948-3969`，路由 14972-14976）：入口只接收 `{roomId, tool}`，直接 `agent.approvedTools += tool` → `store.save()` → `host.updateAgent` → 发「已批准使用 …」；不解析目标 `tool_request` 的 `messageId`、不查失效/回答账本。v2 虽补了目标解析，但留下三处缺口（reviewer 第 2 轮）：省略 `messageId` 时窗口扫描找不到候选就走旧行为直接授权（会绕过滑出 500 条窗口的已失效卡）；幂等重试会回补已被撤销的工具；提交后的 `host.updateAgent` 失败没有恢复路径。

**新契约（v3 定稿）**：

- 请求：`{ roomId, tool, messageId }` —— **`messageId` 必填**（1..200、不含空白），且所有现有调用方都有卡片上下文（`web/src/api.js:397-399`、`App.jsx:1230-1238`、`ChatView.jsx:1082`、`AlertsView.jsx:553`、`InboxView.jsx:302`；`onApproveTool` 只传给 `ChatView`/`InboxView`，`AgentSettings` 不调用，§2.4 已核对）。缺失/为空 → **400 `message_id_required`**，不授权、不改任何状态。
- **目标解析 `resolveApproveToolTarget({ room, agentId, tool, messageId, target })`**（core 模块，纯逻辑）：
  - 调用方用 `getEvent(roomId, messageId)` 取 `target`（按 id 取房间历史中的任意事件，**不受消息页 500 条窗口限制**；取不到 → 404 `message_not_found`）；
  - 须 `intent === "tool_request"`、`sender === agentId`、`tool` 与 `target.tool ?? toolFromRequest(text)` 一致，否则 409 `not_a_decision_card` / `decision_target_mismatch`；
  - **删除**「未给 `messageId` 时扫描窗口解析」与「找不到候选按无卡片直接授权」两条路径：不存在「解析不到 = 从未有卡片」的隐式授权。
- **无卡片授权/撤权**：管理员在设置里直接给 agent 开/撤工具，走现有 `PATCH /api/agents/:id` 的 `approvedTools`（`app/server.mjs:3650-3665`、`store.save()` 3872、`host.updateAgent` 3895-3906；权限沿用现有路由）；不经过 `approve-tool`、不写决策账本、不产生 `decision`；v4 起该路径共用 `runtimeSync` 队列与持久待办（§5.3.3），并**必写** `agent_tool_granted{agentId, added, removed, by, source:"agent_patch"}`（§5.3.3、§6.5、T-DI-29）。
- **执行 `approveToolDecision({ store, approvals, room, agent, tool, target, by, byKind, now, extraArgs, outboxId })`**（core 模块，单个同步临界区 → 一次 `store.save()`）：
  1. 读 `decisionStateOf(room.id, target.id)`：
     - `invalidated` → **409 `decision_invalidated`**；不写 `approvedTools`、不 `host.updateAgent`、不发消息；审计 `decision_answer_rejected{ source:"approve_tool", code:"decision_invalidated" }`。
     - `answered`：`channel === "approve_tool"` → **200 幂等纯回放**：返回 `{ ok:true, idempotent:true, messageId, decision, approvedTools: 当前值, eventId: 首条 replyMessageId }`；**不修改任何状态**（不回补 `approvedTools`、不调用 `host.updateAgent`、不发消息）。若管理员之后撤销了该工具，重放保持撤销；需要重新授权时走 `PATCH /api/agents/:id` 或新的 `tool_request` 卡片。其他 channel（人类先回复拒绝/确认、或审批先决）→ 409 `decision_answered`。
  2. 否则在一次 `store.save()` 中调用 `store.recordDecisionAnswerAndApproveTool(...)`：写 `decisionAnswers[roomId][target.id] = { by, byKind, at, channel:"approve_tool", replyMessageId:null }`；追加 `agent.approvedTools`、写 `agent.extraArgs`（`toolArgsFor` 预计算）、`store.markRead`；并追加 `decisionOutbox.runtimeSync` 条目 `{ id: outboxId, agentId, tool, roomId, messageId: target.id, at }`。← **唯一提交点**
  3. **提交后副作用（三类，互不混淆）**：
     - **runtime 同步（可恢复，outbox 驱动，v4 经 `RuntimeSyncQueue`）**：同一回合调 `applyDecisionEffects()` → 对每个有待办的 agent 调 `runtimeSync.schedule(agentId)`（§5.3.2）：队列 job 始终把 host 拉到**最新** store 状态（`runtimeRevision` 收敛），不直接使用提交时的快照。收敛到版本 `R` 后按 `minRevision <= R` 清理条目；若 agent 不存在/已删除 → 清条目 + 审计 `decision_runtime_sync_skipped{reason:"agent_missing"}`；若收敛后的最新 `approvedTools` 已不含该 `tool`（期间被 PATCH 撤销）→ 清条目 + 审计 `decision_runtime_sync_skipped{reason:"tool_revoked"}`（host 得到的是最新 `[]`，不会装回）；`host.updateAgent` 抛错 → 保留条目 + 审计 `decision_outbox_apply_failed{ op:"runtime_sync" }`，由 §5.4.2 触发点重试。**不会出现「账本已授权但运行中 agent 未得到工具且无人重试」，也不会出现旧快照覆盖新撤销**。
     - **确认消息（通知性，尽力而为）**：runtime 同步之后 `sendAsRoom("已批准使用 …")`，成功回填 `replyMessageId`；失败只审计 `decision_answer_reply_failed`（不进入 outbox、不重试、重放请求也不重发）。授权是否持久化看账本/`approvedTools`，确认消息是否送达看审计与房间消息，二者解耦。
  4. 并发安全见 §5.3.2：`runtimeRevision` 在提交时已随 `store.save()` 单调推进；`host.updateAgent` 虽为 async，但同一 agent 的 runtime 更新由队列串行执行并在 `await` 后校验 revision，旧快照不可能最后覆盖新状态；`runtimeSync` 条目按 `id` 清理、重复 drain 幂等（工具只在提交时加一次）。
- **与 `ApprovalStore` 的关系**：`approve-tool` 不自动 `decide()` 关联审批（保持现有行为）；目标记为 `answered` 后任何 invalidate 都返回 409 `decision_answered`。关联审批之后被 `decide` 时，镜像发现 `decisionAnswers` 已存在 → 保留首条并审计 `decision_answer_exists`；审批先 `decide`（且被判为关联回答）时 `approve-tool` 返回 409 `decision_answered`。审批决定到 host 的投递沿用既有 `HostApprovalStore` 持久幂等与 sweep（`app/server.mjs:2028-2031` 注释），不在本设计改动。
- **覆盖（T-DI-21..29、T-DI-30）**：带 `messageId` 同意；invalidate→approve-tool（含窗口外已失效卡）；approve-tool→invalidate；并发；重复点击纯回放；省略 `messageId` 400；撤销后重放不复活；`runtimeSync` 失败/崩溃/撤销跳过/重放；无卡片走 PATCH；per-agent 串行与乱序收敛（§5.3.2）。

### 5.3.2 `RuntimeSyncQueue`：per-agent 串行 + revision 收敛（v4，解决异步整量覆盖）

**问题（reviewer 第 3 轮，可复现）**：`host.updateAgent` 是异步整量替换且没有串行化（§2.4）。现有 `runtimeSync` 直接 `await host.updateAgent(agent)` 的失配：

- 交错：approve-tool 批准 T（rev 1）→ drain 读到 `[T]` 并 await host；管理员随后 PATCH 撤销 T（rev 2，`[]`）且该次 host 更新完成；最早的 `[T]` 更新最后完成 → 运行中 agent 又拿到 T；此时 outbox 已清、store 仍是 `[]`，不会再纠正。
- 两个工具连续批准 T1、T2 也可能因两次 `updateAgent` 乱序完成而丢掉后一个。

**设计**：新增模块 **`app/runtime-sync.mjs`**（`RuntimeSyncQueue`），作为控制面**唯一**的 runtime 配置同步入口：

- **接口**：`schedule(agentId, { source }) → Promise<{ state: "converged"|"agent_missing"|"still_dirty"|"error", revision? }>`；测试可注入 fake `host` 与 `maxRounds`。调用方不再自己 `await host.updateAgent(agent)`。
- **per-agent FIFO 队列**：`Map<agentId, Promise chain>`；同一 agent 任意时刻**至多一个** `host.updateAgent` 在途，后来的 `schedule` 排在其后（可合并/链式，但不得并行）；不同 agent 互不阻塞。
- **job 内的收敛循环**（快照在队列内读取，不在调用方）：

  ```text
  async drainAgent(agentId):
    for round in 1..MAX_CONVERGE_ROUNDS (默认 8):
      agent = store.agent(agentId)
      if !agent or agent.status === "deleted": return { state: "agent_missing" }
      rev = agent.runtimeRevision
      snapshot = 深拷贝/不可变化的 host 视图（approvedTools、extraArgs、template、systemPrompt、model、runtime、hostId、driver…）
      await host.updateAgent(snapshot)          // 同一 agent 串行，无并发在途
      latest = store.agent(agentId)
      if !latest: return { state: "agent_missing" }
      if latest.runtimeRevision === rev: return { state: "converged", revision: rev }
      // await 期间 store 又变了（撤销 / 再授权 / 其它配置）→ 用最新状态再同步一轮
    return { state: "still_dirty" }             // 保留待办，下次触发再试
  ```

- **为什么同时要「串行」与「revision 校验」**：串行保证任意两次 host 更新不并发、不会乱序；`await` 之后校验 `runtimeRevision` 并在不一致时重读再同步，保证「已经发出但尚未完成的旧快照」不会成为最后一次生效的更新——循环结束时 host 一定等于最新已提交状态。`host.updateAgent` 抛错由 job 捕获并返回 `{state:"error"}`（不向请求抛错）。
- **快照不可变**：`host.updateAgent` 收到 job 开始时深拷贝的对象；之后 store 对 agent 的原地修改不会影响在途调用（取消直接传 live `agent` 对象）。
- **`runtimeRevision` 推进点**（必须与对应状态修改在**同一次 `store.save()`**）：`approve-tool` 提交（`recordDecisionAnswerAndApproveTool`）；`PATCH /api/agents/:id` 的 runtime 相关字段变化（`approvedTools`/`toolsMode`/`toolsEnabled`/`fullAccess`/`toolGate`/模板/`systemPrompt`/`model`/`runtime`/`hostId`/`driver` 等，在 `updateAgent` 的 `patch` 构造处统一 `bumpAgentRuntime`，§5.3.3）；其余 `server.mjs` 的 `host.updateAgent(` 调用点（1420、2253、4030、4038、4144、4942、4965、11883 等）凡改变 runtime 配置的，同样改为 `bumpAgentRuntime + save + runtimeSync.schedule(agentId)`，不再直接 `await host.updateAgent(agent)`。`gateway-host.updateAgent` 本身保持原语义（整量替换），变的只是控制面调用方式。
- **待办与清理**：每次 runtime 相关提交都在同一次 `save()` 追加 `decisionOutbox.runtimeSync` 条目（`minRevision`=新 revision）。job 返回 `{state:"converged", revision:R}` 后，重新读取 `runtimeSyncEntriesFor(agentId)`，清掉 `minRevision <= R` 的 id；返回 `agent_missing` 清掉该 agent 全部条目；`still_dirty`/`error` 则**不清**，保留条目等下一触发点。并发触发的多个 `schedule` 只有一个在途 job；job 完成后若期间又有新条目，本次提交里的 `schedule` 已把它排在下一个 job。
- **重试 / 崩溃**：条目持久化在 `state.json`；启动时 `applyDecisionEffects` 对所有 `runtimeSync` 条目的 agent 调 `schedule`；进程在 `host.updateAgent` 完成后、清条目前崩溃 → 重启再跑一遍相同收敛（幂等、结果一致）；`host.updateAgent` 抛错 → 条目保留、审计 `decision_outbox_apply_failed{op:"runtime_sync"}`；`MAX_CONVERGE_ROUNDS` 用尽 → 条目保留、审计 `decision_runtime_sync_still_dirty`，下一触发点继续。
- **验收（T-DI-30，fake host 延迟/乱序注入）**：① 撤销交错：job1 读 rev1 `[T]` 并挂起 → PATCH 撤销 rev2 `[]` → 释放 job1 → 队列以 rev2 快照完成，host 最终 `[]`、outbox 清空、host 不再含 T；② 连续授权 T1、T2：两次 commit 后释放 host，断言同一 agent 在途数 ≤ 1、最终 host 同时含 T1/T2、outbox 清空；③ `host.updateAgent` 抛错：条目保留，下一次 `schedule` 成功后清空；④ 多 agent 互不阻塞（A 挂起时 B 可完成）。

### 5.3.3 无卡片入口 `PATCH /api/agents/:id` 共用 `runtimeSync` 与必选审计（v4）

**问题（reviewer 第 3 轮）**：v3 把 `PATCH` 定为唯一无卡片授权/撤权入口，但该路径仍是 `store.save()` 后直接 `await host.updateAgent(agent)`（`app/server.mjs:3872-3906`），失败后没有 outbox/重试；撤权时持久状态已移除工具，运行中的 agent 可能继续持有权限；`agent_tool_granted` 审计只是「建议补」。

**设计**：

- **共用 `runtimeSync` 通道**：`updateAgent`（PATCH）当 runtime 相关字段变化（至少 `approvedTools` 增删）时：
  1. 在既有 `store.save()` 之前调 `store.bumpAgentRuntime(agent.id, { reason:"agent_patch", tool })`：同一事务里 `agent.runtimeRevision += 1` 并追加 `decisionOutbox.runtimeSync` 条目（`minRevision`=新版本、`reason:"agent_patch"`、`tool` 记首个变更工具名；完整变更集合以审计 `agent_tool_granted` 的 `added/removed` 为准）。
  2. `store.save()`（现有 3872）落盘（含 revision 与条目）。
  3. 不再直接 `await host.updateAgent(agent)`；改为 `await runtimeSync.schedule(agent.id, { source:"agent_patch" })`：经 §5.3.2 队列读最新 store、收敛、清条目。失败/崩溃 → 条目保留，启动或下一次触发点重试；**撤权最终一定到达 host**（即使首次 `updateAgent` 失败）。
  4. 其它 runtime 相关 PATCH 字段（模板/提示词/模型等）沿用同一机制（`reason:"agent_config"`）；与 `approve-tool`、其它调用点共用 per-agent 队列，因此「批准 ↔ 撤销」交错同样收敛到最新。
- **必选审计 `agent_tool_granted`**：当 `body.approvedTools` 与当前规范化结果不同（有新增或移除）时，**必须**写审计（不再是“建议补”）：

  ```jsonc
  { "kind": "agent_tool_granted", "agentId": "...", "added": ["Bash"], "removed": [], "by": "<actor.id | local>", "source": "agent_patch" }
  ```

  无变化的重复 PATCH 不写审计、不 bump revision。审计写失败不阻塞状态写入，但测试断言其必写。
- **验收（T-DI-29 改为必选）**：PATCH 增/删 `approvedTools` → 同一次 save 内 revision +1 且追加 `runtimeSync` 条目、写 `agent_tool_granted`（`added/removed/by/source`）；`runtimeSync.schedule` 被调用；fake host 首次抛错 → 条目保留 + 审计 `decision_outbox_apply_failed{op:"runtime_sync"}`，drain/重启后 host 更新为最新、条目清空；撤权不因 host 失败而残留权限。

### 5.4 关联 `ApprovalStore` 审批：`withdrawn`、outbox 提交协议与守卫（v2 重写；v3 增加 `runtimeSync`；v4 由 `RuntimeSyncQueue` 收敛）

#### 5.4.1 `app/approvals.mjs` 变更

- `STATUSES` 增加 `"withdrawn"`；`decide` 保持只允许 `pending`/`paused`（`withdrawn` 不会被改写）；`tick` 不改 `withdrawn`；`statusCounts` 自然包含 `withdrawn`；`list({status:"pending"|"paused"})` 不含它（AlertsView 待办自动消失）。
- `withdraw({ ids, by, reason, at? })`：把 `ids` 中处于 `pending`/`paused` 的记录改为 `withdrawn`（写 `decidedBy/decidedAt/reason`），一次 `#save()`；返回 `{ withdrawn, alreadyDecided }`（已 `approved`/`denied` 不改写，进 `alreadyDecided`；`withdrawn`/`stale` 视为已处理）。
- `linkDecisionMessage(approvalId, messageId)`：写 `decisionMessageId` 并 `#save()`（把隐式关联固化为显式，§5.4.3）。
- **`data.outbox`**（新顶层数组，旧文件归一化为 `[]`）：`decide()` 使审批**真实进入终态 `approved`/`denied`** 时、`tick()` 把超时 `deny` 置为 `denied` 时，在**同一次 `#save()`** 追加 `{ op:"decision_answer", approvalId, at, by, status }`；`pause`/paused 不追加（非终态），`withdrawn` 不追加（撤回来自失效方向）。
- 构造参数增加可选 `isBlocked(approval)`：`tick()`（含构造器里的首次 tick，`app/approvals.mjs:21`）遇到返回 true 的 pending 审批**跳过超时判定**，把它留给 outbox 撤回，避免「失效已提交、撤回未落盘」时被 timeout 抢先改成 denied/paused。`app/server.mjs` 构造 `ApprovalStore` 前先有 `store`，注入 `decisionBlockedForApproval(store, approvals, approval)`（纯读：审批已 `withdrawn` ∨ outbox 待撤回 ∨ 关联决策消息已失效）。
- `listForDecisionLink` 思路保留（只读，显式任意状态 + 隐式 pending/paused 候选），供 core 模块做 409 预检与待撤回 id 计算；`ApprovalStore` 不反向依赖 core 模块。
- `create()` 接受可选 `decisionMessageId`（默认 `null`）；旧记录缺省按 `null`。

**`app/server.mjs` / `app/tool-gate.mjs`**：

- `POST /api/approvals/:id/decide` 在调用 `decide()` **之前**过守卫 `decisionBlockedForApproval`：已 `withdrawn` 或 outbox 待撤回 → **409 `approval_withdrawn`**；关联决策消息已失效 → **409 `decision_invalidated`**；均不写 approve 审计、不 `deliverHostApproval`。`decide()` 返回后同一同步回合 drain `approvals.outbox`（§5.4.2）。
- `HOST_APPROVAL_ACTIONS` 不含 `withdrawn`（`deliverHostApproval` 直接返回 `null`，不投递 host）；`deliverHostApproval` 开头再过一次同一守卫（防绕过）。
- `app/tool-gate.mjs:211-233`：`pending` 分支不变；`labels` 增加 `withdrawn: "已撤回"`；`requestedApproval.status === "withdrawn"` 或守卫判定 blocked 时返回 `{ allow:false, reason:"withdrawn", approvalId, final:true, message:"工具 X 的审批已被撤回" }`；`consumeApproved` 不匹配 `withdrawn`。
- `web/src/components/AlertsView.jsx`：只读 `pendingApprovals` / `pausedApprovals`，无需新增 UI。

#### 5.4.2 跨文件提交协议：单提交点 + outbox + 守卫（取代 v1「两次写 + 启动对账」）

v1 明确 `state.json` 与 `approvals.json` 是两次原子写、只在启动时对账——reviewer 指出的崩溃窗口（失效已落盘、审批仍 pending 且可被 decide/投递）和「第二次写失败」窗口未闭合；「中间没有 await」只保证不被并发请求插入，不是跨文件原子性。v2 协议：

```text
失效方向（state.json → approvals.json）
  commit : store.save() 一次原子写 = 终态记录 + decisionOutbox.approvalWithdraw[]     ← 唯一提交点
  apply  : approvals.withdraw(ids)（一次原子写）→ store.clearDecisionOutbox(ids)
  守卫   : decide / deliverHostApproval / tool-gate / ApprovalStore.tick 随时查「失效记录 ∨ outbox 待撤回」→ 拒绝或跳过

审批决定方向（approvals.json → state.json 镜像）
  commit : approvals.#save() 一次原子写 = 审批新状态 + data.outbox 条目
  apply  : 解析关联决策消息 → store.recordDecisionAnswer(..., channel:"approval_decide") → 清 approvals.outbox 条目
  守卫   : 失效入口先查关联审批是否已 approved/denied → 409 `approval_already_decided`

runtime 配置 → 运行中 host 同步（state.json → host runtime；v4：approve_tool / agent_patch / agent_config）
  commit : 任何 runtime 相关 store 提交（同一 save）= 配置字段 + agent.runtimeRevision+1 + decisionOutbox.runtimeSync[{ minRevision, reason, ... }]
  apply  : runtimeSync.schedule(agentId) → per-agent FIFO job（§5.3.2）
             job 内：读最新 agent + revision → 深拷贝快照 → await host.updateAgent(snapshot)
                     → 重读 agent：revision 未变 → converged；变了 → 用最新快照再同步（最多 8 轮）
  clear  : converged R → 清该 agent 的 runtimeSync 中 minRevision <= R 的条目；agent_missing → 清该 agent 全部条目
  失败   : host 抛错 / still_dirty → 条目保留 + 审计；下一触发点（启动 / 操作 / 读路径 / 新提交）重试
  不变量 : 同一 agent 任一时刻至多 1 个 host.updateAgent 在途；循环结束时 host == 最新已提交状态
```

- **正常路径**：commit 与 apply 在同一个同步回合背靠背执行（无 await、无请求插入）——对外可观察的状态跳变是原子的；失效提交成功后关联审批立即为 `withdrawn`。
- **崩溃**：commit 前崩溃 = 什么都没发生（重试即可）；commit 后、apply 前崩溃 = 重启时 `applyDecisionEffects` 在 HTTP 监听前重放 outbox——失效对应的审批必为 `withdrawn`，审批决定的镜像必写入 `decisionAnswers`（若尚未存在）。
- **第二次写失败（运行时）**：提交已成立；outbox 条目保留；失效请求返回 200 + `approvalWithdrawPending: true`；审计 `decision_outbox_apply_failed`；读侧守卫保证该审批**仍不可被 decide / 投递 / tool-gate 放行**、也不会被 timeout 改写；outbox 在下一个触发点或重启时补写。失效记录含 `approvalWithdrawPending` 仅在响应中提示，不落库（由 outbox 派生）。
- **幂等**：`withdraw` 对已 `withdrawn`/`stale` 是 no-op；outbox 以「apply 后移除」清理，重放任意次结果一致；重放发现审批已 `approved`/`denied`（只可能来自非正常路径，如手工改文件）→ 保留已决结果、写审计 `decision_invalidation_reconcile_conflict`、移除条目、不回滚。
- **apply 触发点**（`applyDecisionEffects({ store, approvals, runtimeSync, writeAudit, now })`，core 模块；三个 outbox 均为空时 O(1) 返回）：① 启动（store、approvals、runtimeSync 构造完成后、HTTP 监听前）；② invalidate / approve-tool / `decide` / `PATCH /api/agents/:id` 提交之后；③ `roomSummary`、`GET /api/rooms/:id/messages`、`GET /api/approvals*` 处理器开头惰性 drain。drain 先做同步部分（`approvals.withdraw`、决定 outbox 镜像、清条目），再对 `runtimeSync` 中出现的 agentId 调 `runtimeSync.schedule(agentId)`（队列内串行 + 收敛，失败只 catch + 审计 + 保留条目，绝不向请求抛错）。**不新增定时器/后台任务**。
- **`runtimeSync` 的崩溃 / 撤销 / 乱序语义（v4）**：提交后、apply 前崩溃 → 重启 drain 调 `schedule`：队列按最新 store 收敛（撤销过则同步为最新 `[]`，不会装回）；`host.updateAgent` 抛错/超时 → 条目保留，下一次触发点重试，重复调用幂等；在途旧快照完成时若 revision 已变，队列以最新快照再同步（§5.3.2）；确认消息发送失败不进入 outbox、不重试（审计 `decision_answer_reply_failed`）。审批决定（`approval_decide` allow）到 host 的投递沿用现有 `HostApprovalStore` 持久幂等与 sweep，不重复造机制。
- **审批决定的镜像规则**：apply 时对每条 `decision_answer` 条目解析关联决策消息（§5.4.3 反向规则）；找不到（该审批不是从决策卡片发起）→ 直接清条目；找到且 `decisionAnswers` 不存在 → `store.recordDecisionAnswer(roomId, msgId, { by: approval.decidedBy ?? "timeout", byKind: "admin", at, channel: "approval_decide", replyMessageId: null })`；已有回答 → 若已有记录就是同一 `channel:"approval_decide"`（崩溃后重放）直接清条目；否则保留首条并审计 `decision_answer_exists`；目标已失效 → 保留失效、审计 `decision_invalidation_reconcile_conflict`。

#### 5.4.3 关联匹配规则（`app/decision-invalidation.mjs`）

**失效 → 审批 `findLinkedApprovals({ approvals, roomId, target, messageId })`**：

1. **显式**：`approval.decisionMessageId === messageId`（任意状态都算关联；若为 `approved`/`denied` → 409 `approval_already_decided`）。
2. **隐式（仅结构化 kind，且要求目标消息带 `turnId`）**：
   - `tool`：`approval.status ∈ {pending, paused}` 且 `roomId===room.id`、`agentId===target.sender`、`tool===target.tool`、`approval.turnId===target.turnId`。
   - `ask_human`：`approval.status ∈ {pending, paused}` 且 `roomId===room.id`、`agentId===target.sender`、`approval.turnId===target.turnId`。
3. **prose**：不隐式关联任何审批（仅显式 `decisionMessageId`）。
4. 无 `turnId` 的目标消息只做显式匹配（避免误撤回同 room/agent/tool 的其它审批）。
5. 失效提交成功后，对每个被隐式匹配的 pending/paused 审批调用 `approvals.linkDecisionMessage(approvalId, messageId)`（随 apply 一起；幂等）——之后它就是显式关联。

**审批 → 决策消息 `findDecisionMessageForApproval({ approvals, approval, roomId, messages })`**（镜像与守卫用）：① `approval.decisionMessageId`；② 否则在房间当前消息窗口内找 `sender === agentId`、`turnId === approval.turnId`、且（`tool_request` 且 tool 匹配，或 `ask_human`）的决策消息；多个候选取最新；找不到返回 `null`。

**restore 语义**：只删除失效记录；已 `withdrawn` 的审批保持 `withdrawn`（不复活，避免「已撤回又被偷偷执行」）。提问 agent 或 admin 需要审批时走新的 `ASK_HUMAN`/`REQUEST_TOOL` 或 `approve-tool` 正常流程。`removeRoom` 同步清理 `decisionOutbox` 中该房间条目。

---

## 6. 协议：Agent 标记与 HTTP API

### 6.1 `INVALIDATE_DECISION` 标记

**语法（单行、独立行）**：

```text
INVALIDATE_DECISION: <messageId> basis=<resolved|premise_invalid|superseded|request_gone> reason=<一句原因>
```

- 解析（`engine/src/reply.mjs:303-379` 的 `parseMarkerLine` 新增分支）：

  ```text
  ^INVALIDATE_DECISION\s*:\s*(\S+)\s+basis=(resolved|premise_invalid|superseded|request_gone)\s+reason=(.+)$
  ```

  `messageId` 去首尾空白并限 200 字符；`reason` `trim` 后限 200 字符；不满足的行仍识别为 `invalidate_decision` 动作但字段置空/非法，交给服务端拒绝并审计（**不会**落入 outbound 正文）。
- 结构化等价（与现有 `agentim/1` 块一致，同步支持）：`{"schema":"agentim/1","action":"invalidate_decision","messageId":"$...","basis":"resolved","reason":"..."}`；`parseStructuredReply` 增加 `case "invalidate_decision"`；`buildAgentPrompt` 的 `Supported actions:` 列表同步加入 `invalidate_decision`。
- **处理语义**：
  - 加入 `gateway.mjs:4682` 的 `sideTypes`；`#applySideAction`（4652-4659）新增 `invalidate_decision` → `#applyDecisionInvalidateAction`：调用 `this.onDecisionInvalidate?.({ agentId, roomId, messageId, basis, reason })`，**始终返回 `null`**。
  - 返回 `null` 后，若回复只有该标记，`combineActionOutbounds`（`gateway.mjs:159-168`）得到 `{type:"pass"}` → **不发送房间消息**；若同时有普通正文/其它标记，只发送原有正文，不额外显示回执。
  - 不调用 `engine.agentAct`、不写 `inbound`、不触发任何 wake/queue；服务端审计即结果（成功 `decision_invalidated`；拒绝 `decision_invalidate_rejected` + `reason`）。
  - 回调异常/不存在：gateway 写审计 `decision_invalidate_error`，不影响本次回复的正文；仍然不产生额外房间消息。
- **提示词**（`engine/src/reply.mjs:226-296` 的 `buildAgentPrompt`）：在标记说明段追加一行：

  ```text
  如果你名下的未决询问已经失效（问题已解决/前提不成立/被新方案取代/关联请求已结束），用独立一行 INVALIDATE_DECISION: <messageId> basis=<resolved|premise_invalid|superseded|request_gone> reason=<一句> 声明；该标记不产生房间消息。只对你本人提问、且仍列在房间快照「你名下的未决询问」或最近消息中的卡片使用。
  ```

### 6.2 唤醒上下文中的未决清单（详见 §9）

快照文本中新增（由 `formatAgentAwareness` 输出）：

```text
你名下的未决询问（2 条；请自检是否仍有效，失效声明方式见回复标记说明）：
- [ask_human] 3 小时前 [id $evt-1]：是否允许我重启服务？
- [prose] 1 小时前 [id $evt-2]：请确认范围是桌面端还是内容缩放
```

### 6.3 HTTP API（admin）

沿用 `parts = pathname.split("/").filter(Boolean)` 风格，放在现有 decision 路由附近（`app/server.mjs:14287-14354`）。所有响应 JSON。

**`POST /api/rooms/:roomId/decisions/:messageId/invalidate`**

- 权限：`requireAdminOrLocal(authUser)`（403 `admin_required`）；同时沿用房间访问控制。
- Body：`{ "basis": "resolved", "reason": "问题已解决：PR 已合并" }`；`basis` 枚举、`reason` 1..200、`messageId` 1..200。
- 成功（含幂等）：`200`

  ```json
  {
    "ok": true,
    "idempotent": false,
    "approvalWithdrawPending": false,
    "invalidation": {
      "messageId": "$evt-1", "kind": "ask_human", "basis": "resolved",
      "reason": "问题已解决：PR 已合并", "by": "@admin:host", "byKind": "admin",
      "at": 1797756000000, "approvalIds": []
    },
    "decision": { "state": "invalidated", "basis": "resolved", "reason": "问题已解决：PR 已合并", "by": "@admin:host", "byKind": "admin", "at": 1797756000000 }
  }
  ```

  幂等命中时 `idempotent: true`，`invalidation` 为原记录。**不再返回整张 `decisionInvalidations` map**；`decision` 是该消息的共享终态视图（§4.5），前端就地合并到该消息。`approvalWithdrawPending: true` 表示 outbox 尚待 apply（§5.4.2）。
- 错误：`400 invalid_request`（字段缺失/超长/非法 basis）；`403 admin_required`；`404 room_not_found | message_not_found`；`409 decision_answered | approval_already_decided | not_a_decision_card`（均带 `code` 与 `messageId`）。
- 审计：成功 `decision_invalidated`（`source:"admin_api"`、`by`、`byKind`、`basis`、`reason`、`kind`、`withdrawnApprovalIds`、`approvalWithdrawPending`）；拒绝 `decision_invalidate_rejected`（`code`、`source:"admin_api"`）。

**`POST /api/rooms/:roomId/decisions/:messageId/restore`**

- 权限：`requireAdminOrLocal(authUser)`；Body 可空 `{}`。
- 成功：`200 { "ok": true, "restored": true, "decision": { ... } | null }`；若本就没有失效记录：`200 { "ok": true, "restored": false, "decision": null }`（幂等，与现有 restore 路由风格一致）；`decision` 为恢复后的共享终态（若已有回答记录则为 `answered`，否则 `null`）。
- 错误：`403 admin_required`；`404 room_not_found`。
- 审计：`decision_invalidation_restored`（`messageId`、`by`、`previousBasis`、`previousBy`）。

**消息接口变更**（v2，替代 v1 的 `roomSummary.decisionInvalidations`）：`roomSummary` **不返回**整张 map；改为消息上附带脱敏 `decision`（§4.5）。落点：`messageView`（`app/server.mjs:2635-2666`）增加可选 `roomId`/`decision` 注入；`GET /api/rooms/:id/messages`（14229）、`roomSummary.lastMessage`（2749）、线程（2628-2629）、`mentionsSummary`（2781）、`alertsSummary`（4313）、搜索（14158）、oversight（12846）。`roomSummary` 其余字段与 `dismissedDecisions` 原样保留。

**`POST /api/agents/:id/approve-tool`**（v3，§5.3.1）：

- Body：`{ roomId, tool, messageId }`；**`messageId` 必填**（卡片事件 id）；缺省/空 → `400 { code:"message_id_required" }`，不授权。
- 成功：`200 { ok:true, eventId, toolsMode, approvedTools, messageId, decision:{state:"answered",channel:"approve_tool",...}, idempotent:false }`；幂等重试 `200 { ok:true, idempotent:true, messageId, decision, approvedTools:<当前值>, eventId:<首条 replyMessageId> }`，**纯回放**：不改 `approvedTools`、不调用 `host.updateAgent`、不重发消息（管理员撤销后重放不复活，§5.3.1）。
- 错误：保留 `404 agent not found | room not found`；`400 invalid_request`（缺 `tool`）| `message_id_required`；`404 message_not_found`（`getEvent` 取不到，按 id 查历史，不受消息窗口限制）；`409 { code: "decision_invalidated" | "decision_answered" | "not_a_decision_card" | "decision_target_mismatch", messageId }`。
- 拒绝审计：`decision_answer_rejected`（`source:"approve_tool", roomId, messageId, agentId, tool, code, by`）。
- 运行时同步（v4）：成功提交后由 `decisionOutbox.runtimeSync` 条目驱动 `runtimeSync.schedule(agentId)`（per-agent 串行 + revision 收敛，§5.3.2；失败保留条目、重试/重启重放 §5.4.2）；响应不等待重试结果，确认消息失败不影响 200。
- 无卡片场景：不使用该路由；改为 `PATCH /api/agents/:id` 的 `approvedTools`（§5.3.3：共用 `runtimeSync` 通道，必选审计 `agent_tool_granted{added, removed, by, source:"agent_patch"}`）。

**`POST /api/approvals/:id/decide`**（v2）：`decide()` 之前先过 `decisionBlockedForApproval` 守卫——审批已 `withdrawn` 或 outbox 待撤回 → `409 approval_withdrawn`；关联决策消息已失效 → `409 decision_invalidated`；均不写 approve 审计、不 `deliverHostApproval`。`decide()` 后同一同步回合 drain `approvals.outbox`（§5.4.2）；timeout deny 同样经 outbox 镜像。

### 6.4 Agent marker 错误码（审计 `decision_invalidate_rejected.reason`）

| reason | 含义 |
| --- | --- |
| `bad_marker` | 缺 messageId / basis 非枚举 / reason 空或超长 |
| `not_found` | 目标消息在本房间取不到 |
| `not_owner` | 目标 `sender !== 调用 agent`（或目标不是 agent 发出的） |
| `not_decision` | 目标不是决策卡（含 `room_request`、非主线程、状态/汇报消息） |
| `answered` | 已被回答（`decisionAnswers` 任一 channel / 历史回复 / tool 已批准 / 关联审批已决） |
| `approval_already_decided` | 显式关联审批已 approved/denied |
| `not_member` | 调用 agent 不在房间成员中 |

### 6.5 审计事件汇总（脱敏，不写消息正文以外的敏感字段）

| kind | 触发 | 关键字段 |
| --- | --- | --- |
| `decision_invalidated` | 成功失效（含幂等重入可写 `idempotent`） | `roomId, messageId, kind, basis, by, byKind, source(agent_marker/admin_api), withdrawnApprovalIds, approvalWithdrawPending, idempotent` |
| `decision_invalidate_rejected` | 失效拒绝 | `roomId, messageId?, by?, byKind?, source, reason/code, basis?` |
| `decision_answer_rejected` | 回答入口因输入/终态拒绝（approve-tool / decide） | `roomId, messageId?, approvalId?, source(approve_tool/approval_decide), code, by?, agentId?, tool?` |
| `decision_invalidation_restored` | admin 恢复 | `roomId, messageId, by, previousBasis, previousBy` |
| `decision_answer_recorded` | 回答被记账（三种 channel） | `roomId, messageId, by, channel, replyMessageId?` |
| `decision_answer_after_invalidation` | 失效后的回答按普通消息处理 | `roomId, messageId, by` |
| `decision_answer_exists` | 审批决定的镜像遇到已有回答（first-wins 保留首条） | `roomId, messageId, approvalId, by` |
| `decision_answer_reply_failed` | approve-tool 已提交、runtime 同步后，确认消息发送失败（不重试） | `roomId, messageId, agentId, tool, error` |
| `decision_runtime_sync_skipped` | `runtimeSync` 收敛后发现工具已不在 `approvedTools` / agent 不存在，跳过并清条目（v3/v4） | `agentId, tool, roomId?, messageId?, reason(agent_missing/tool_revoked)` |
| `decision_runtime_sync_still_dirty` | 收敛循环 `MAX_CONVERGE_ROUNDS` 用尽仍未稳定（条目保留，下一触发点重试） | `agentId, revision, rounds` |
| `agent_tool_granted`（**必选**，v4） | `PATCH /api/agents/:id` 实际增/删 `approvedTools` 时必写 | `agentId, added, removed, by, source:"agent_patch"` |
| `approval_withdrawn` | 关联审批置 withdrawn | `approvalId, messageId, roomId, agentId, tool, by, reason, source(outbox/apply)` |
| `decision_invalidation_reconcile_conflict` | 重放/对账发现关联审批已 approved/denied 或目标已失效 | `approvalId?, messageId?, status, source` |
| `decision_outbox_apply_failed` | 派生写失败（withdraw / 镜像 / runtime 同步），outbox 条目保留待重试 | `op(approval_withdraw/decision_answer/runtime_sync), approvalId?, agentId?, tool?, roomId, messageId?, error` |
| `decision_outbox_replayed` | 启动/惰性 drain 处理了 outbox 条目 | `count, conflicts, approvalWithdraw, decisionAnswer, runtimeSync` |
| `decision_invalidate_error`（gateway） | 回调失败 | `agentId, roomId, messageId, error` |

---

## 7. 代码落点与模块划分【设计】

### 7.1 共享 prose 规则（避免前后端漂移）

- 新建纯模块 **`app/decision-rules.mjs`**：从 `web/src/lib/decisions.js` 抽出无 UI 依赖的纯函数——`classifyProseDecision`、`proseDecisionVerdict`、`extractDecisionOptions`、`decisionChoices`（`decisionKindOf` 放在 §7.2 的核心模块，避免职责混淆）。
- `proseDecisionVerdict` 增加可选 `humanIds`（数组）；缺省保持 `humanId` 单值兼容（现有测试不变）。服务端用房间内全部人类成员 id 判断「首行提及是否只给 agent / 确实给人类」；UI 继续传当前 `human.id`。
- `web/src/lib/decisions.js` 改为从 `../../../app/decision-rules.mjs` 引入并 **re-export** 上述函数（现有 import 路径与 `app/test/decisions.test.mjs` 不变），自身保留 `TRAY_VISIBLE`、`chunkDecisionIds`、`dismissDecisionChunks`、`composeDecisionTray`（TTL 移除后）。Vite 构建需验证（`npm run build --prefix web`）。
- 这样 `R-DECISION-FP-01` 以后收紧规则时，UI 与服务端失效判定同步生效。

### 7.2 新增核心模块 `app/decision-invalidation.mjs`

职责（全部纯逻辑 + 注入依赖，便于单测）：

- `decisionKindOf(event, ctx)`：§5.2 的目标合法性判定。
- `decisionStateOf({ store, roomId, messageId })`：§4.5 脱敏共享终态视图（消息 `decision` 字段的唯一来源）。
- `findLinkedApprovals({ approvals, roomId, target, messageId })`：§5.4.3 失效 → 审批的匹配规则（显式 + 隐式）。
- `findDecisionMessageForApproval({ store, approvals, approval, messages })`：§5.4.3 反向解析（审批 → 决策消息），供镜像与守卫。
- `invalidateDecision({ store, approvals, roomId, messageId, target, actor, basis, reason, source, recentMessages, now })`：§5.3 失效流程（提交 + 同回合 apply）；返回 `{ ok, status, code?, invalidation?, decision?, idempotent?, withdrawnApprovalIds?, approvalWithdrawPending? }`。
- `applyDecisionEffects({ store, approvals, runtimeSync, writeAudit, now })`：drain 三个 outbox（`store.decisionOutbox.approvalWithdraw`、`store.decisionOutbox.runtimeSync`、`approvals.data.outbox`），幂等、按条目 `id` 清理；`runtimeSync` 交给 `runtimeSync.schedule(agentId)` 收敛（§5.3.2；失败 catch + 审计，不外抛）；返回 `{ approvalWithdraw, decisionAnswer, runtimeSync, conflicts }`（§5.4.2）。
- `decisionBlockedForApproval({ store, approvals, approval })`：守卫（已 withdrawn ∨ outbox 待撤回 ∨ 关联决策消息已失效）；供 `ApprovalStore.isBlocked`、decide 路由、`deliverHostApproval`、tool-gate 共用（§5.4）。
- `resolveApproveToolTarget({ room, agentId, tool, messageId, target })` / `approveToolDecision({ store, approvals, room, agent, tool, target, by, byKind, now, extraArgs, outboxId })`：§5.3.1 的 `approve-tool` 目标解析（`messageId` 必填、无回退）与 first-wins 编排（提交 `decisionAnswers` + `approvedTools` + `runtimeSync` 条目；幂等为纯回放）。
- `restoreDecisionInvalidation({ store, room, messageId, actor, now })`。
- `recordDecisionAnswer / reserveDecisionAnswer / finalizeDecisionAnswer / rollbackDecisionAnswer`：回答记账与预留（§5.3）。
- `pendingDecisionsForAgent({ room, agent, agentsById, messages, now, limit })`：§9 清单（纯函数过滤 + 排序；终态判定复用 `decisionStateOf` 与关联审批回退）。

**新增模块 `app/runtime-sync.mjs`**（§5.3.2，v4）：

- `createRuntimeSyncQueue({ store, host, writeAudit, maxRounds = 8 })` → `{ schedule(agentId, { source }), drainPending(), pending(agentId) }`。
- `schedule(agentId)`：加入 per-agent FIFO 链；job 内循环「读最新 agent + `runtimeRevision` → 深拷贝快照 → `await host.updateAgent(snapshot)` → 重读校验 revision」直到收敛、agent 消失或轮次用尽；返回 `{ state, revision? }`。
- `drainPending()`：读取 `store.decisionOutbox.runtimeSync` 的 agentId 集合并逐个 `await schedule`；`converged R` 后按 `minRevision <= R` 清条目，`agent_missing` 清该 agent 全部条目，失败/`still_dirty` 保留并审计。
- 所有 runtime 配置更新调用方（`approve-tool`、PATCH `updateAgent`、其它 `server.mjs` 配置更新点）只调 `schedule`，不再自己 `await host.updateAgent`；`gateway-host.updateAgent` 保持整量替换语义。

### 7.3 落点清单

| 文件 | 改动 |
| --- | --- |
| `app/decision-rules.mjs`（新） | 共享 prose 规则 + `decisionKindOf`（§7.1） |
| `app/decision-invalidation.mjs`（新） | 核心流程、共享 `decision` 视图、关联审批、outbox apply/守卫、approve-tool 编排、回答记账、pending 清单（§7.2） |
| `app/runtime-sync.mjs`（新，v4） | `RuntimeSyncQueue`：per-agent FIFO 串行、revision 收敛循环、不可变快照、`runtimeSync` 条目清理与审计（§5.3.2） |
| `app/store.mjs` | 顶层 `decisionInvalidations` / `decisionAnswers` / `decisionOutbox`（`approvalWithdraw` + `runtimeSync`）归一化与清理；agent `runtimeRevision` 归一化与 `bumpAgentRuntime`；§4.3 方法（含 `recordDecisionAnswerAndApproveTool` 同次写 revision + `runtimeSync` 条目、`clearDecisionOutbox(ids)`）；`removeRoom` 清理；**无裁剪**（§4.4） |
| `app/approvals.mjs` | `withdrawn` 状态、`withdraw`、`linkDecisionMessage`、`data.outbox`、`isBlocked` 守卫、`decide`/`tick` 终态跃迁追加 outbox、`statusCounts` 兼容（§5.4.1） |
| `app/tool-gate.mjs` | `withdrawn`/blocked 标签与 `final:true` 拒绝分支（§5.4） |
| `app/server.mjs` | 构造 `runtimeSync` 并在启动/提交后/读路径 drain（`applyDecisionEffects`）；`messageView`/消息接口附 `decision`（§4.5）；两条 admin 路由；**重写 `approveTool`（§5.3.1 v3：`messageId` 必填、无窗口扫描回退、纯回放幂等、`runtimeSync` 队列、确认消息失败不重试）**；`POST /messages` 回答记账/失效后跳过任务恢复；**`PATCH /api/agents/:id` 改走 `bumpAgentRuntime` + `runtimeSync.schedule`，并必写 `agent_tool_granted{added, removed, by, source}` 审计（§5.3.3）**；其余 `host.updateAgent(` 配置更新点改走队列（§5.3.2）；`hostHandlers.onDecisionInvalidate`；`hostHandlers.decisionProvider`；`/api/approvals/:id/decide` 守卫 + 409 + drain；审计 |
| `engine/src/reply.mjs` | `parseMarkerLine` / `parseStructuredReply` 新动作；`buildAgentPrompt` 标记说明（§6.1） |
| `engine/src/gateway.mjs` | `sideTypes` + `#applySideAction` + `onDecisionInvalidate` 选项 + `#applyDecisionInvalidateAction`（返回 `null`，不 `agentAct`） |
| `app/gateway-host.mjs` | 透传 `onDecisionInvalidate`；`buildRoomContext` 接收 `pendingDecisions`；`roomContextProvider` 调 `decisionProvider` |
| `app/gateway-process.mjs` | IPC 代理 `onDecisionInvalidate`（与 `onTaskDone` 同款，181-190 附近） |
| `engine/src/scheduler.mjs` | `#envelope` 调用 `roomContextProvider` 时附 `messages: visible`（1227-1236） |
| `app/agent-awareness.mjs` | `pendingDecisions` 输入/限制/渲染（§9） |
| `web/src/lib/decisions.js` | 去除 TTL/expired；re-export 共享规则；新增终态读取（`decision` 字段）/等待文案纯函数（§8.1） |
| `web/src/components/ChatView.jsx` | pending 按 `message.decision` 过滤（失效 + 已回答）、托盘去 expired、徽标（含已回答）、admin 恢复、已忽略计数过滤；`onApproveTool` 传 `message.id`（§8.2） |
| `web/src/App.jsx` / `web/src/api.js` / `web/src/styles.css` | admin invalidate/restore 封装与 `decision` 就地合并；`approveTool(agentId, tool, roomId, messageId)` **必传卡片 id**；移除 expired 样式；新增徽标样式（§8.2） |
| `web/src/components/AlertsView.jsx` / `InboxView.jsx` | `tool_request` 列表按 `message.decision` 过滤终态；`onApproveTool` 传 `message.id`（§8.2） |
| 测试 | 见 §10 验收矩阵 |

> 本任务只产出本设计稿，不包含上述实现改动；实现由 @rsi-coder 按评审通过后的切片执行。

---

## 8. UI 与 TTL 迁移

> 本稿的失效语义取代 `docs/design/decision-card-followup.md` F2 中的 TTL 过期部分；F2 的折叠/可见上限与 F3 批量忽略保留。

### 8.1 `web/src/lib/decisions.js`（纯函数）

- **删除**：`DECISION_TTL_MS`、`composeDecisionTray` 的 `ttl` 参数与 `expired` / `expiredCount` 返回值。
- **新的 tray 形态**：

  ```js
  composeDecisionTray(cards, { visible = TRAY_VISIBLE } = {})
  // → { active, visibleActive, hiddenActiveCount, hiddenTotal, dismissIds }
  // hiddenTotal === hiddenActiveCount；dismissIds 同 active 顺序（新→旧）
  ```

- 新增纯函数：
  - `decisionState(message)`：返回 `message?.decision ?? null`（`{state:"answered"|"invalidated",...}`，§4.5）；`isDecisionTerminal(message)` 即 `Boolean(decisionState(message))`。**不再**有 `isDecisionInvalidated(room, messageId)`（v1 从 room map 读，已取消）。
  - `filterPendingDecisions(messages, ...)`（可选抽取，便于测试）：在现有 `pendingDecisions` 规则上叠加「`message.decision` 存在即跳过」；`dismissedDecisions` 与旧数据 `answerFor` 回退保持原样。
  - `decisionWaitLabel(createdAt, now)`：中性等待文案——`< 1h` 返回 `""`，否则 `已等待 N 小时`（`>= 48h` 可显示 `已等待 N 天`）；**只用于显示，不影响计数与可回答性**。

### 8.2 `ChatView.jsx` / `App.jsx` / `api.js` / `styles.css`

- `pendingDecisions`（355-389）：**任何 `message.decision` 存在（`invalidated` 或 `answered`）即跳过**（对所有成员一致，解决多人类）；其余不变（dismiss、intent 分支、工具卡已批准/`toolsMode` 判断）。旧数据没有 `decision` 时保留现有 `answerFor`（`replyTo` + 当前 viewer）作为兼容回退。失效/回答是房间级终态，先于一切卡片类型判断。
- `decisionTray`（400-403）：调用新的 `composeDecisionTray(pendingDecisions)`；保留 `decisionNow` 计时器仅用于等待文案（或移除计时器、用静态 `Date.now()`；推荐保留 60s 刷新）。
- 托盘（1739-1819）：
  - 条件改为 `decisionTray.active.length > 0`；
  - `data-decision-expired` 删除；`data-decision-active` 保留；
  - 展开列表只渲染 `active`；折叠文案只显示 `还有 N 项`（无「含 M 项已过期」）；
  - 「全部忽略」使用 `dismissIds`（只含 active）。
- 卡片（1041-1149）：
  - 删除 `expired` 参数、`.decision-card.expired`、`.decision-badge-expired`（1070）及对应 CSS；
  - 卡片头可显示 `decisionWaitLabel(message.createdAt, decisionNow)`（中性小字）；不改变任何按钮/计数；
  - 不新增「失效」按钮（失效动作属于提问 agent 自检或 admin 强制；UI 普通用户只有忽略）。
- 历史消息徽标（**按 `message.decision`**，在消息气泡附近 `ChatView.jsx:1396` 一带）：
  - `invalidated`：所有成员看到 `已失效 · {basisLabel} · {reason}（{by 名称}）`；admin 额外有「恢复」按钮 → `api.restoreDecisionInvalidation(roomId, message.id)`；
  - `answered`：所有成员看到 `已由 {by 名称} 回答`（不再渲染回答按钮，卡片不可操作）——A 回答后 B 端立即一致；
  - `by` 名称解析：`memberById.get(by)?.displayName ?? by`。
  - admin 强制失效仍走 HTTP API（运维/脚本/测试）；UI 只提供「已失效」徽标上的恢复按钮。若需要在待决定卡片上直接给 admin 加速效按钮，可复用同一 API 另开小改进（见 §12 Q7）。
- `approve-tool` 调用链必传 `messageId`（v3）：`ChatView.jsx:1082` → `onApproveTool(message.sender, decision.tool, undefined, message.id)`；`AlertsView.jsx:553` → `onApproveTool(item.message.sender, item.message.tool ?? "工具", item.room.id, item.message.id)`；`InboxView.jsx:302` 同理传 `item.message.id`；`App.jsx:1230-1238` 的 `approveTool(agentId, tool, roomId, messageId)` 透传；`api.js:397-399` 把 `messageId` 放进 body。卡片无 `message.id` 时不发请求（不该出现）。`AgentSettings` 前端不动（不调用该 API；工具配置走现有 PATCH，由 §5.3.3 在服务端接入 `runtimeSync` 与必选审计）。
- `dismissedRelevant`（404-407）：过滤掉 `message.decision` 存在的 id，使「已忽略 N 项 · 恢复」不把终态卡片算进去；**不修改** `room.dismissedDecisions` 存储。恢复已忽略仍走原 `restoreDecisions`。
- 同源待办入口：`alertsSummary` 的 `requests`（`app/server.mjs:4297-4317`，近 24h `tool_request`/`room_request` 列表）过滤 `message.decision` 终态（失效/已回答），避免已失效或已回答的工具申请仍在 AlertsView 显示「批准/拒绝」；`mentionsSummary`（2756-2793）可保留历史提及，但终态 `ask_human` 不计入 `mentionUnread`。`InboxView`/`MentionsView` 若继续显示该消息，按历史消息处理（可加徽标，不提供决策按钮）。
- `App.jsx`：新增 `invalidateDecision(messageId, body)` / `restoreDecisionInvalidation(messageId)`，响应后用 `decision` 字段**就地合并到对应消息**（并同步该房间 messages 列表；参考 dismiss 合并 1163-1228）；`api.js` 加两个封装（参考 315-329）；`approveTool` 增加 `messageId` 参数。
- 样式：删除 `.decision-card.expired` / `.decision-badge-expired`；新增 `.decision-badge-invalidated` 与 `.decision-badge-answered`（灰/中性，不抢眼）。确保 `npm run build --prefix web` 通过。

### 8.3 测试迁移

- `app/test/decisions.test.mjs`：
  - T-F8（TTL 边界）替换为「无 TTL：超 1h / 24h 卡片仍在 `active` 与 `dismissIds`」；
  - T-F9（tray 形态）改为 `{active, visibleActive, hiddenActiveCount, hiddenTotal, dismissIds}`，删 `expired*` 断言；
  - T-F10 保留但去掉 TTL 断言；
  - 新增 `decisionWaitLabel`、`decisionState`/`isDecisionTerminal`、`filterPendingDecisions`（`invalidated` 与 `answered` 都跳过、无 `decision` 的旧数据走回退）用例。
- 现有 prose 规则用例（T-F1..T-F7）保持通过（共享模块 re-export）。

---

## 9. 唤醒上下文：你名下的未决询问

### 9.1 数据流

```text
scheduler.#envelope (visible = thread 消息)
  → roomContextProvider({ roomId, threadId, agentId, memberIds, membershipChanges, messages: visible })
  → gateway-host.buildRoomContext({ ..., pendingDecisions: decisionProvider({ roomId, agentId, messages }) })
  → buildAgentAwareness({ ..., pendingDecisions })
  → formatAgentAwareness() 在快照中输出「你名下的未决询问」区块
```

- `engine/src/scheduler.mjs:1227-1236`：给 `roomContextProvider` 增加 `messages: visible`（同一 `#envelope` 已算出的可见消息数组；不新增任何网络/磁盘 I/O）。
- `app/gateway-host.mjs`：新增可选 `decisionProvider`（工厂参数/`hostHandlers`），仍走 `resolveAwarenessProvider`（同步）；`buildRoomContext` 增加 `pendingDecisions` 入参透传给 `buildAgentAwareness`。
- `app/server.mjs`：`hostHandlers.decisionProvider` = `decisionAwarenessFor({ roomId, agentId, messages, threadId })`，内部调用 `pendingDecisionsForAgent`。

### 9.2 `pendingDecisionsForAgent` 规则（同步、纯过滤）

输入：`room`、`agent`、`messages`（当前回合 `visible` 列表）、`store`（读 `decisionInvalidations` / `decisionAnswers` / `approvedTools`）与 `approvals`（关联审批终态回退）、`now`、`limit = AWARENESS_LIMITS.pendingDecisions`（5）。

过滤（按顺序）：

1. 仅 `threadId === "main"` 的消息（非主线程不参与托盘，也不进清单）。
2. `message.sender === agent.id`（**只列当前 agent 自己的提问**）。
3. `decisionStateOf({ store, roomId, messageId })` 非空（失效或已回答）即跳过；并做 §5.1 的关联审批/已批准工具回退判定。
4. 当前 `messages` 中不存在人类回复 `replyTo === message.id`（旧数据回退）。
5. `decisionKindOf(message, ...)` 非空（与 §5.2 相同判定）。
6. 与 UI 的 pending 规则对齐：`kind === "tool"` 时跳过已批准工具 / `toolsMode === "full"`；`prose`/`ask_human` 保持 UI 规则。
7. 排序：**最久优先**（`createdAt` 升序；越旧越可能失效，避免被 limit 截掉）；同时间以 `id` 升序。
8. 取前 `limit` 条；`truncated = total > limit`；输出 `{ id, kind, summary, createdAt }`，`summary` 取 `question || text` 的 `cleanText(…, 120)`（沿用 `agent-awareness` 的脱敏/截断）。

### 9.3 `agent-awareness` 变更

- `AWARENESS_LIMITS` 增加 `pendingDecisions: 5`。
- `buildAgentAwareness` 接受可选 `pendingDecisions` 数组：仅当传入时写入 `pendingDecisions` 与 `truncated.pendingDecisions`（**条件字段**，与 `directory` 同款；不传时对象形态与现有测试完全一致）。新增 `contextVersion` 可保持或升到 4（若升，更新对应测试断言）。
- `formatAgentAwareness`（413-511）：
  - 新增 `pendingDecisions` 规范化与截断判定；`truncatedLabels` 加 `未决询问`；
  - 插入位置：在「最近成员变化」之后、「进行中的任务」之前（保证 `boundBlock` 的 3000 字符截断优先保留它；仍受总上限约束）；
  - 文案（示例）：

    ```text
    你名下的未决询问（2 条；请自检是否仍有效，失效声明方式见回复标记说明）：
    - [ask_human] 3 小时前 [id $evt-1]：是否允许我重启服务？
    - [prose] 1 小时前 [id $evt-2]：请确认范围是桌面端还是内容缩放
    ```

    条数含 `truncated` 时写「已截断」。
- 脱敏：沿用 `cleanText`（token/password/API key 替换为 `[redacted]`）；不放原文全文，只放 120 字摘要；不放未授权字段。
- **不引入**：不新增 `setInterval`/后台任务/额外 LLM 调用；清单只在每次正常回合构建快照时计算（`messages` 来自当前已 hydrate 的 thread 消息）。
- 覆盖范围说明：gateway 首次发现房间时 hydrate 最近 50 条历史（`gateway.mjs:2312-2349`），所以更早的未决卡片不会进入清单；这是既有窗口，风险见 §11。

---

## 10. 验收矩阵与测试计划

**实现完成后必跑**：`npm test`、`npm run check`、`node scripts/check-public-redaction.mjs --base origin/main`、`git diff --check origin/main...HEAD`、`npm run build --prefix web`、CI `verify`。

| ID | 验收点 | 建议测试 | 期望 |
| --- | --- | --- | --- |
| T-DI-01 | TTL 移除：超 1h/24h 的 pending 卡仍在托盘与计数、仍可回答 | `app/test/decisions.test.mjs`（替换 T-F8/T-F9/T-F10） | `composeDecisionTray` 无 `expired*`；老卡片在 `active`/`visibleActive`/`dismissIds`；无「已过期」文案纯函数输出 |
| T-DI-02 | 中性等待文案 | `app/test/decisions.test.mjs` | `<1h` 空；≥1h 输出已等待小时；不影响 tray 任何计数 |
| T-DI-03 | Marker 解析：4 个 basis 合法；缺 id/非法 basis/空 reason 拒绝且识别为动作不进正文 | `app/test/decision-invalidation.test.mjs`（解析器）+ `app/test/reply` 相关 | 合法动作字段完整；非法动作被服务端拒绝（审计 `bad_marker`）；正文不包含该标记行 |
| T-DI-04 | 原提问 agent 失效自己的卡片：写记录、全房间可见、托盘/计数移除 | `app/test/decision-invalidation.test.mjs`（core）+ `app/test/decision-routes.test.mjs` 或新路由测试（HTTP 用 admin） | `decisionInvalidations[roomId][id]` 含 `messageId/kind/basis/reason/by/byKind/at`；同一消息经消息接口/roomSummary.lastMessage 对所有 viewer 返回相同 `decision`（`invalidated`）；`by` = 调用 agent；审计 `decision_invalidated` |
| T-DI-05 | 未授权/跨房间/非决策/非主线程/room_request 被拒且不改状态 | core 单测 + 路由测试 | marker：`not_owner`/`not_decision`/`not_found`/`not_member` 审计且不写记录；HTTP：403/404/409 对应 code；原有记录/审批状态不变 |
| T-DI-06 | admin HTTP invalidate / restore 与权限 | 路由测试（参考 `decision-routes.test.mjs` 的 fake Matrix） | admin（或 auth 关闭本地）200；普通成员/未授权 403；restore 删除记录并返回 `restored:true` + `decision:null`（或 `answered`）；不存在时 `restored:false` 幂等；响应不含整张 map |
| T-DI-07 | 重复 invalidate 幂等 | core/路由 | 第二次 200 `idempotent:true`，原 `basis/reason/by/at` 不变；outbox 重放无副作用；不重复审计计数（可记 `idempotent`） |
| T-DI-08 | `answered → invalidate` 409 | core/路由 | 先记录回答（API reply / approve-tool / approval_decide 任一）→ invalidate 返回 409 `decision_answered`；无失效记录；审批不变 |
| T-DI-09 | 失效后回答无副作用 | 路由 + 任务夹具 | 带 `replyTo` 的发消息返回 200（普通消息）；不写 `decisionAnswers`；不恢复 `awaiting` 任务；不触发审批；审计 `decision_answer_after_invalidation` |
| T-DI-10 | 关联审批置 `withdrawn` 且不再投递 host | `app/test/approvals.test.mjs` + `app/test/decision-invalidation.test.mjs` + `app/test/tool-gate.test.mjs` | pending/paused 审批 → `withdrawn`；`decisionInvalidations[...].approvalIds` 记录；`decide()` 不再改状态；`/api/approvals/:id/decide` 409 `approval_withdrawn`；`deliverHostApproval` 返回 null；`decideToolGate` 返回 `final:true, reason:"withdrawn"`；`ApprovalStore.tick` 跳过 blocked 审批（不超时改写） |
| T-DI-11 | 显式关联审批已决定 → 409 | core | 审批为 `approved`/`denied` 且 `decisionMessageId === id` → invalidate 409 `approval_already_decided`，不写失效、不改审批 |
| T-DI-12 | outbox 崩溃注入与重放（v2） | `app/test/decision-invalidation.test.mjs`（直接构造两 store 文件 + 故障注入钩子） | (a) 失效提交后 `approvals.withdraw` 抛错：返回 200 + `approvalWithdrawPending:true`、outbox 保留、decide 守卫 409、`decisionBlockedForApproval` true；模拟重启（重新读两文件）→ `applyDecisionEffects` 置 `withdrawn`、清空 outbox、重放幂等；(b) `decide` 提交后镜像写 state 失败：outbox 保留；重启后 `decisionAnswers` 写入 `channel:"approval_decide"`；(c) 提交前 `store.save` 抛错：无任何变化，审批保持 pending 可正常 decide；(d) 重放遇已 decided 审批：保留已决结果、审计 `decision_invalidation_reconcile_conflict`、移除条目 |
| T-DI-13 | 重启、旧房间兼容与**无裁剪**（v2） | store/路由测试（重读 `state.json`；旧 state 无新字段） | 重启后记录与回答仍在；旧房间无记录时消息不带 `decision`、`dismissedDecisions` 语义/接口不变；`removeRoom` 清理三结构；**连续失效 501 条（第 1 条与第 501 条）后重启：两条记录都在、对应消息仍带 `decision:"invalidated"`、托盘不复活；无 `decision_invalidation_pruned` 审计** |
| T-DI-14 | 并发 answer vs invalidate first-wins | 路由/核心并发测试（`Promise.all`） | 不会同时出现 `decisionAnswers` 与 `decisionInvalidations` 同 id；按先完成者返回 200；另一个得到 409 或按普通消息处理；无重复 host 投递 |
| T-DI-15 | marker 不产生房间消息、不额外唤醒 | gateway/reply 单测（fake callback） | 仅 marker 的回复 → `outbound.type === "pass"`，未调用 `client.send`/`agentAct`；`onDecisionInvalidate` 被调用一次；正文+marker 时只发正文原样 |
| T-DI-16 | 唤醒上下文清单 | `app/test/agent-awareness.test.mjs` + `app/test/decision-invalidation.test.mjs`（`pendingDecisionsForAgent`） | 只含当前 agent 名下、未失效/未回答/未批准/主线程的决策卡；最久优先；上限 5 + `truncated`；不传 `pendingDecisions` 时旧测试完全不变；`formatAgentAwareness` 输出含 id/kind/等待/摘要；总字符 ≤ 3000 |
| T-DI-17 | UI 终态过滤、徽标与 admin 恢复 | `app/test/decisions.test.mjs`（纯函数）`+ npm run build --prefix web` + 现有浏览器冒烟（可选） | `invalidated` 与 `answered` 卡都不进托盘/计数/「全部忽略」；历史显示「已失效 · 原因（by）」或「已由 X 回答」且无操作按钮；admin 可见恢复按钮并调用新 API；已忽略计数不含终态项；无 `.expired` 残留标识 |
| T-DI-18 | 历史已回答但无 `decisionAnswers` 的旧卡 | core 单测 | 注入可见消息含 human replyTo → invalidate 409 并补齐 `decisionAnswers`；不可见窗口外的旧卡边界在 §11 记录 |
| T-DI-19 | 审计与脱敏 | 路由/核心测试 + `check-public-redaction.mjs` | 审计字段齐全且无凭据/绝对路径；`decision` 字段不含回答正文/凭据；新增文档与代码通过脱敏、diff-check、lint/format |
| T-DI-20 | 提示词与结构化动作 | `app/test/reply`/`prompt` 相关 | `buildAgentPrompt` 含 `INVALIDATE_DECISION` 说明；`agentim/1` 的 `invalidate_decision` 与文本标记等价 |
| T-DI-21 | `approve-tool` 带 `messageId` 同意：一次 save 同时写 `decisionAnswers{channel:"approve_tool"}`、`approvedTools` 与 `decisionOutbox.runtimeSync` 条目 | 路由/核心测试（fake Matrix） | 200；`agent.approvedTools` 含工具；`decision` 为 `answered`；`replyMessageId` 回填；只发 1 条「已批准使用」；runtimeSync 条目提交后成功清除；审计 `decision_answer_recorded` |
| T-DI-22 | invalidate → `approve-tool`（含**窗口外**已失效工具卡：`getEvent` 可取到但不在最近 500 条消息页内） | 路由/核心 | 409 `decision_invalidated`；`approvedTools` 不变；`host.updateAgent` 未调用；无批准消息；审计 `decision_answer_rejected`；审批保持 `withdrawn`；窗口外样本同样 409（不受页面窗口影响） |
| T-DI-23 | `approve-tool` → invalidate | 路由/核心 | invalidate 409 `decision_answered`；不写失效记录、不撤回审批（与 T-DI-08 对称） |
| T-DI-24 | `approve-tool` 与 invalidate 并发；重复点击 | 路由/核心（`Promise.all`） | 恰一个终态；不存在「失效 + 已授权」并存；重复 `approve-tool` 200 `idempotent:true`、不修改状态、不重复发消息/不重复 `host.updateAgent` |
| T-DI-25 | 省略 / 空 `messageId`（v3） | 路由/核心 | 400 `message_id_required`；不授权、不改任何状态、无消息、无 host 调用；审计 `decision_answer_rejected{code:"message_id_required"}` |
| T-DI-26 | 共享 `answered` 与多人类（v2） | 路由测试（多 viewer fake）+ `decision-invalidation.test.mjs` + 前端纯函数 | A 回答后 room/messages/线程接口对 B 返回 `decision.state==="answered"`；B 的 `replyTo` 回复按普通消息、不覆盖账本；B 的第二个回答入口（approve-tool / decide）返回 409；旧数据无 `decision` 时保留 per-viewer 回退 |
| T-DI-27 | 幂等重试不复活已撤销权限（v3） | 路由/核心 | approve-tool 成功后管理员经 `PATCH /api/agents/:id` 撤销该工具（或直接改 `approvedTools` 移除）→ 重放同一 approve-tool 请求 → 200 `idempotent:true`；`approvedTools` 仍不含该工具；`host.updateAgent` 未被调用；不重发消息 |
| T-DI-28 | `runtimeSync` 失败、崩溃、重放与撤销跳过（v3/v4） | 路由/核心（fake host，可注入 `updateAgent` 抛错）+ `RuntimeSyncQueue` | (a) 提交后 `host.updateAgent` 抛错：返回 200、`runtimeSync` 条目（含 `minRevision`）保留、审计 `decision_outbox_apply_failed{op:"runtime_sync"}`；下次 drain/模拟重启后 `schedule` 成功并清条目、host 收到含该工具的最新 agent；(b) 提交后、apply 前崩溃：重启 drain 收敛 host（工具仍在 `approvedTools`）；(c) 重启前管理员已撤销工具：收敛到最新 `[]` 后清条目、不装回、审计 `decision_runtime_sync_skipped{reason:"tool_revoked"}`；(d) 确认消息发送失败只审计 `decision_answer_reply_failed`、不进入 outbox、不重试、重放不重发 |
| T-DI-29 | 无卡片授权/撤权走 `PATCH /api/agents/:id`（v3；v4 改为**必选验收**） | 路由测试（fake host） | PATCH 增/删 `approvedTools`：`extraArgs` 重算；同一次 `store.save()` 内 `agent.runtimeRevision += 1` 且追加 `decisionOutbox.runtimeSync` 条目（`reason:"agent_patch"`、`minRevision`=新版本）；**必写** `agent_tool_granted{agentId, added, removed, by, source:"agent_patch"}`；改走 `runtimeSync.schedule`（不再直接 `await host.updateAgent(agent)`）；fake host 首次抛错 → 条目保留 + 审计 `decision_outbox_apply_failed{op:"runtime_sync"}`，drain/重启后 host 更新为最新、条目清空、撤权不残留；不写 `decisionAnswers`、不产生 `decision`；无变化的重复 PATCH 不 bump、不写审计 |
| T-DI-30 | runtime 并发：per-agent 串行与 revision 收敛（v4） | `app/test/runtime-sync.test.mjs`（fake host + deferred/延迟完成注入） | ① 撤销交错：批准 T（rev1，`[T]`）job 挂起 → PATCH 撤销（rev2，`[]`）→ 释放 job1 → 队列以 rev2 快照完成，host 最终 `[]`、不再含 T、outbox 清空；② 连续授权 T1、T2：两次提交后释放 host，断言同一 agent 在途 `host.updateAgent` 数 ≤ 1、host 最终含 T1+T2、outbox 清空；③ `host.updateAgent` 抛错 → 条目保留；下次 `schedule` 成功清空；④ 多 agent 互不阻塞；⑤ 深拷贝快照：await 期间对 store agent 的原地修改不影响在途快照 |

---

## 11. 风险、失败模式与缓解

| 风险 | 影响 | 缓解 / 验证 |
| --- | --- | --- |
| **agent 一直没被唤醒 → 旧卡常驻**（最大残余风险） | 托盘残留过时问题 | 自检依赖正常唤醒；admin 可强制失效，成员可 per-user 忽略；观测指标「>24h 仍 pending 的卡片数」（可从 room summary/消息时间统计）；后续可在任务关闭/审批结束/提醒事件追加触发（另立需求） |
| 首次 hydrate 仅 50 条 / 内存窗口 | 更早的未决卡不进唤醒清单、无法自检 | 同上的观测指标与 admin 兜底；失效可通过 HTTP 用任意 `messageId`（只要 `getEvent` 可取到）；文档明确限制 |
| `state.json` 与 `approvals.json` 两次写之间崩溃 / 第二次写失败（v2） | 失效已记、审批仍可被执行 | 单提交点 + `decisionOutbox` + 幂等 apply + 读侧守卫（`decide`/投递/`tool-gate`/`tick`）；启动重放；第二次写失败返回 200 + `approvalWithdrawPending:true`，守卫仍拦截；T-DI-12 |
| `approve-tool` 绕过终态 / 窗口外旧卡复活（v3 收口） | 失效工具卡仍被授权 | `messageId` 必填 + `getEvent` 按 id 取任意历史事件 + 删除「找不到候选」回退；T-DI-21/22/25 |
| 幂等重放复活已撤销权限（v3） | 管理员撤权被旧批准请求覆盖 | 幂等为纯回放：不写 `approvedTools`、不调 host、不发消息；重新授权走新的显式操作；T-DI-27 |
| 授权已提交但 runtime 未同步（v3/v4） | 账本/UI 已批准，运行中 agent 拿不到工具且无重试 | `decisionOutbox.runtimeSync`（`minRevision`）+ `RuntimeSyncQueue` 收敛 + 重启重放 + 撤销跳过；确认消息与授权持久化解耦；T-DI-28 |
| 异步 `host.updateAgent` 乱序 / 旧快照覆盖（v4） | 已撤销的工具被较晚完成的旧更新装回；或连续授权丢后一个 | per-agent FIFO 串行（同 agent 至多 1 个在途）+ `runtimeRevision` 校验循环 + 深拷贝快照；条目 `minRevision` 收敛后才清；T-DI-30 |
| `PATCH` 无卡片授权/撤权 host 更新失败（v4） | 持久状态已撤权，运行中 agent 仍持有工具；或失败无重试 | PATCH 共用 `bumpAgentRuntime + runtimeSync.schedule`，失败保留条目并由启动/drain 重试；`agent_tool_granted` 审计必选；T-DI-29 |
| 并发 reply / approve-tool / invalidate / approval decide | 双终态或重复投递 | 同一同步临界区 + `decisionAnswers` 预留 + `ApprovalStore.withdraw`/outbox + 守卫；T-DI-08/10/14/24 |
| 外部 Matrix 客户端直接发回答，不经过 `/api/rooms/:id/messages` | 不会被记入 `decisionAnswers`，first-wins 依赖历史扫描 | 失效/回答路径在可用时扫描当前消息页并补齐记录；纯外部回答属边界，仅作为旧数据回退（§5.1、§4.5）；v2 新回答不再依赖它 |
| prose 规则前后端漂移 | UI 出卡但服务端判非决策（或反之） | 共享 `app/decision-rules.mjs` + re-export；FP-01 统一受益；T-DI-05 用同一规则夹具 |
| 多人类房间：A 回答后 B 仍看到卡片（v2 已解） | 已消除：`answered` 是房间级共享状态 | 消息带 `decision{state:"answered",by}`；B 端不进托盘、卡片显示已回答；B 的其它回答入口 409；旧数据无 `decision` 时保留 per-viewer 回退；T-DI-26 |
| admin restore 后，失效期间的人类回复被 UI 视为已回答 | 恢复的卡片可能不出现 | 明确 restore 是误失效兜底；失效期间回复带 `replyTo`，前端回退视其已回答（§5.3）；要重新询问由提问 agent 重新发起 |
| 失效/回答记录不裁剪（v2） | 长时间运行后 `state.json` 变大、保存变慢 | 记录量 = 历史决策数（单条约 250B）；`decision` 按消息附加，响应载荷有界；重估条件：单房间 > 5000 条或 `state.json` > 2MB 时迁独立账本（§4.4） |
| outbox 长期残留（磁盘持续失败 / host 持续不可用） | 审批停在 pending 但被守卫拦截、AlertsView 显示待办；或 runtime 始终未同步 | 守卫保证不可执行；每次读取/操作/重启都会重试 drain；`runtimeSync` 条目同触发点重试 `schedule`；审计 `decision_outbox_apply_failed` 可观测；极端情况由 admin 处理 |
| marker 伪造 / 越权 | 他人卡片被失效 | marker 身份 = gateway 当前 agentId + 服务端核对 `target.sender === agentId`；HTTP 仅 admin；人类消息不进入 marker 解析路径；审计拒绝 |
| 摘要进入提示词带来注入/泄密 | prompt injection 或敏感信息 | 摘要是平台生成、`cleanText` 脱敏并限 120 字；位于快照「只作为背景事实」区；动作只通过固定标记格式，不接受摘要中的指令 |
| 旧卡被 restore 后审批仍 withdrawn | 人以为恢复=可继续执行 | 明确「restore 只恢复显示」；UI 文案/文档说明；需要审批时重新发起 |
| TTL 移除改变旧行为 | 依赖「已过期」的测试/用户预期 | 更新 `decisions.test.mjs`；发布说明写明；UI 用中性等待文案提示年龄 |

---

## 12. 待确认问题（不阻塞本稿评审，实现前由 lead/admin 定）

- **Q1（task.questions）**：`ASK_HUMAN` 带 `taskId` 时生成的 `task.questions` 没有 messageId 关联；失效是否要同步把该问题标 `withdrawn` 并改变 `awaiting` 状态？本稿默认**不动**（避免误唤醒/卡死任务）；建议另立需求或确认后补设计。
- **Q2（answered 的 UI 判定）**：**已决（v2）**——`answered` 作为脱敏共享 `decision` 随消息返回（§4.5）；`ChatView` 以 `message.decision` 为准，旧数据保留 `answerFor` per-viewer 回退；不再需要 room summary 暴露整张 `decisionAnswers`。
- **Q3（保留上限）**：**已决（v2）**——取消 500 条上限与裁剪；记录保留期与源消息/房间生命周期一致（§4.4）；增长以观测 + 重估条件管理。
- **Q4（多人类回答范围）**：**已决（v2）**——任一人类回答即房间级 `answered`，所有成员经 `message.decision` 看到「已由 X 回答」且卡片不可操作；后续回复只是普通消息（§4.5、§5.3）。
- **Q5（`byKind` 文案 / 中性等待阈值）**：徽标显示「已失效 · 原因（by）」是否足够；等待文案是否按 1h 起显示、超过 48h 显示天数。
- **Q6（ApprovalStore 关联显式字段）**：是否需要在后续把 host approval 创建时也写入 `decisionMessageId`（当前仅支持/测试显式字段与同回合隐式匹配，不改变现有 host 审批创建路径；失效时会把隐式匹配固化为显式 `decisionMessageId`，§5.4.3）。
- **Q7（admin UI 强制失效）**：v1/v2 仅 HTTP API 支持 admin 强制失效；是否需要在决策卡片上增加 admin 专属「失效」按钮（复用同一 API，不改语义）？

---

## 13. 建议实现切片（评审通过后供 @rsi-lead 拆任务）

1. **S1 核心 + 存储 + 审批 + outbox + runtime 队列**：`app/decision-rules.mjs`、`app/decision-invalidation.mjs`（含 `decisionStateOf`、`applyDecisionEffects`（三 outbox；`runtimeSync` 交 `runtimeSync.schedule`）、`decisionBlockedForApproval`、`resolveApproveToolTarget`、`approveToolDecision`）、**`app/runtime-sync.mjs`（`RuntimeSyncQueue`：per-agent FIFO + revision 收敛 + 深拷贝快照）**、`store` 三结构（两账本 + `decisionOutbox{approvalWithdraw, runtimeSync}`）与 §4.3 方法（含 `bumpAgentRuntime`、`agent.runtimeRevision`）、`approvals.mjs`（`withdrawn`/`withdraw`/`linkDecisionMessage`/`data.outbox`/`isBlocked`）、`tool-gate.mjs`；单测（T-DI-03..14、T-DI-21..25、T-DI-27/28/30 的 core/approval 部分，含崩溃注入、延迟/乱序 fake host）。
2. **S2 服务端入口**：`server.mjs` 两条 admin 路由、**重写 `approveTool` 与路由契约（§5.3.1 v3：`messageId` 必填/无回退/纯回放/`runtimeSync` 队列）**、消息接口附 `decision`（§4.5）、`POST /messages` 回答记账/跳过恢复、构造 `runtimeSync` 并在启动/提交后/读路径 drain、**`PATCH /api/agents/:id` 改走 `bumpAgentRuntime + runtimeSync.schedule` 且必写 `agent_tool_granted{added, removed, by, source}`（§5.3.3）**、其余 `host.updateAgent(` 配置更新点改走队列（§5.3.2）、审计、`/api/approvals/:id/decide` 守卫 + 409 + drain；`reply.mjs` 标记解析/提示词、`gateway.mjs`/`gateway-host.mjs`/`gateway-process.mjs` 回调；路由与 gateway 单测（T-DI-04..15、T-DI-20、T-DI-21..29 路由部分）。
3. **S3 UI/TTL**：`decisions.js` 去 TTL + 共享规则 re-export + `decisionState`、`ChatView.jsx`、`App.jsx`、`api.js`、`styles.css`、`AlertsView.jsx`/`InboxView.jsx`（`decision` 过滤 + `messageId` 传参）；`decisions.test.mjs` 更新与新增（T-DI-01/02/17、T-DI-26 前端部分）。
4. **S4 唤醒上下文**：`scheduler.mjs` 传 `messages`、`gateway-host.mjs` `decisionProvider`、`agent-awareness.mjs` 渲染、`server.mjs` provider；`agent-awareness.test.mjs` + provider 测试（T-DI-16）。
5. **S5 文档**：`requirements.md` §12/§14 与中英 `issue-log` 由 @rsi-lead 侧更新状态与决策记录（本稿不代改）；建议 lead 在 requirements 中把 R3 的「同原子写」落点指向 §5.4.2（单提交点 + outbox）、把 runtime 同步口径指向 §5.3.2–5.3.3，并记录 reviewer 各轮 findings 已闭环。

---

## 14. 参考

- admin 2026-12-20 确认口径：群消息由 @rsi-lead 转述（5 条规则 + 6 点补强，见 §1.2）；`docs/requirements.md` §12 `R-DECISION-INVALIDATE-01` / `R-DECISION-FP-01`。
- 既有设计：`docs/design/decision-card-followup.md`（F1–F4，TTL/折叠/批量忽略）。
- 前端：`web/src/lib/decisions.js`（TTL 3-7、verdict 186-226、choices 253-263、tray 303-329）；`web/src/components/ChatView.jsx`（pendingDecisions 355-389、tray 400-403、dismissedRelevant 404-407、卡片 1041-1149、approve-tool 1081-1087、托盘 1739-1819、消息渲染 1396 附近）；`web/src/App.jsx`（1163-1228、approveTool 1230-1238、1277-1287）；`web/src/api.js`（315-329、approveTool 397-399）；`web/src/components/AlertsView.jsx`（548-553）；`web/src/components/InboxView.jsx`（296-302）。
- v2 评审依据：@rsi-reviewer 2026-12-20 对固定提交 `95cfce0` 的 REQUEST CHANGES 4 项（终态被裁剪、`approve-tool` 绕过 first-wins、两次写无跨文件原子性、多人类 `answered` 不可见），逐项落点见 §4.4、§5.3.1、§5.4.2、§4.5。
- v3 评审依据：@rsi-reviewer 2026-12-20 对固定提交 `b248cee` 的第 2 轮 REQUEST CHANGES 3 项（省略 `messageId` 可绕过窗口外旧失效卡、幂等重试复活已撤销工具、提交后 `host.updateAgent` 失败无恢复路径），逐项落点见 §5.3.1、§5.4.2、§4.1（`runtimeSync`）与 T-DI-25/27/28。
- v4 评审依据：@rsi-reviewer 2026-12-20 对固定提交 `dda949c8` 的第 3 轮 REQUEST CHANGES 2 项（异步 `host.updateAgent` 无 per-agent 串行/版本保护，旧快照可覆盖新撤销或丢连续授权；`PATCH /api/agents/:id` 直接 `await host.updateAgent` 无 outbox/重试，`agent_tool_granted` 仍为可选），逐项落点见 §5.3.2（`RuntimeSyncQueue`）、§5.3.3（PATCH 共用 + 必选审计）、§4.1（`runtimeRevision`/`minRevision`）、T-DI-29（必选）/T-DI-30。
- v4 复核补正：@rsi-reviewer 对固定提交 `1190355c` 复查仅发现 §5.3.1 残留 v3 的「建议补审计」措辞，与 §5.3.3 必选审计及 T-DI-29 冲突；已统一为必写 `agent_tool_granted{agentId, added, removed, by, source:"agent_patch"}` 并引用 §5.3.3 / §6.5 / T-DI-29。
- 无卡片授权事实：`PATCH /api/agents/:id` 路由 14920 → `updateAgent` 3580；`body.approvedTools` 3650-3655；`extraArgs` 重算 3661-3665；`store.save()` 3872；`host.updateAgent` 3895-3906（无 outbox/重试）；`gateway-host.mjs:834-855` 的 `updateAgent` 异步整量替换 runtime（`createRuntime` + `await gateway.replaceRuntime`）；`server.mjs` 的 `host.updateAgent(` 调用点：1420、2253、3906、4030、4038、4144、4942、4965、11883 等。前端 `onApproveTool` 接线：`App.jsx:1988`（InboxView）、`App.jsx:2101`（ChatView）。
- 后端：`app/server.mjs`（roomSummary 2668-2754、`lastMessage` 2749、`messageView` 2635-2666、dismiss 路由 14287-14354、发消息 14356-14435、GET messages 14217-14238、approveTool 3948-3969 与路由 14972-14976、recordHostApproval 1969-2026、deliverHostApproval 2032-2103、approvals 路由 12181-12298、HOST_APPROVAL_ACTIONS 1674、hostHandlers 1820-1877、taskAwaitingByAgent 5528-5538）；`app/store.mjs`（初始化 281-282、save 336-339、roomPref 577-631、removeRoom 646-654）；`app/approvals.mjs`（STATUSES 12、构造 16-22、`#read` 24-31、`#save` 33-35、create 56-105、decide 107-138、tick 265-280）；`app/tool-gate.mjs`（80-288）；`app/agent-awareness.mjs`（15-23、247-317、413-511）；`app/gateway-host.mjs`（136-145、176-222、482-496）；`app/gateway-process.mjs`（181-190）。
- 引擎：`engine/src/reply.mjs`（parseStructuredReply 14-111、buildAgentPrompt 226-296、parseMarkerLine 303-379）；`engine/src/gateway.mjs`（combineActionOutbounds 159-168、#applySideAction 4652-4659、#applyReplyText 4662-4709、ASK_HUMAN/REQUEST_TOOL 4738-4760、send turnId 5782-5796、hydrate 2312-2349）；`engine/src/scheduler.mjs`（#envelope 1203-1254）；`engine/src/matrix-transport.mjs`（normalize 520-548、getEvent 268-276）。
- 测试：`app/test/decisions.test.mjs`、`app/test/decision-routes.test.mjs`、`app/test/approvals.test.mjs`、`app/test/tool-gate.test.mjs`、`app/test/agent-awareness.test.mjs`；v4 新增 `app/test/runtime-sync.test.mjs`（`RuntimeSyncQueue` 的延迟/乱序/错误/多 agent 测试，T-DI-30）。
