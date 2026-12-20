# 决策显式失效（R-DECISION-INVALIDATE-01）设计稿

- 状态：**设计评审稿 v1（待 @rsi-lead / @rsi-reviewer 评审）**；只写设计文档，未改产品代码。
- 角色与任务：architect（@rsi-designer）；任务 `task-mxvnxeww-cfd42e`；需求/评审 @rsi-lead；实现 @rsi-coder；独立复核 @rsi-reviewer；拍板 @admin。
- 基线：基于最新 `main` `a171eac8860777c649d5cda7a8ca8dfa6d1644c8`（含 #26–#31）新建分支 `docs/decision-invalidation`，**仅新增本文件**。
- 依据：admin 2026-12-20 确认的口径与 6 点补强（群内由 @rsi-lead 转述，见 §1.2）；`docs/requirements.md` §12 `R-DECISION-INVALIDATE-01` / `R-DECISION-FP-01`；现有决策卡片设计 `docs/design/decision-card-followup.md`；以及 §2 列出的源码事实。
- 标记约定：`【事实】`＝当前仓库可核验（附文件/行号）；`【设计】`＝本文取舍；`【待确认】`＝需 @rsi-lead / @admin 拍板（汇总 §12）。

---

## 0. 结论先行

1. **用「显式失效（invalidated）」取代 TTL 过期语义**：删除 `DECISION_TTL_MS` 驱动的过期隐藏、分组和「已过期」徽标；超 1h / 24h 的 `pending` 卡片仍在托盘与「待决定 N 项」计数中、仍可回答（§8）。
2. **房间级共享结果账本**放在 `state.json` 的新顶层字段（不改 `roomPrefs`）：`decisionInvalidations`（公开，room summary 返回，重启/晚加入/所有成员可见）+ `decisionAnswers`（内部，first-wins 记账）。**不写入 per-user `dismissedDecisions`**，忽略语义不变（§4）。
3. **一个核心模块、两个入口**：新增 `app/decision-invalidation.mjs` 负责判定、权限、first-wins、关联审批撤回与审计；入口只有两个——Agent 回复里的 `INVALIDATE_DECISION` 标记（主通道）和 admin 的 HTTP invalidate/restore（§6、§7）。
4. **权限**：原提问 agent 只能失效**自己名下、同房间、主线程**的 `ask_human` / prose 决策 / `tool_request`；admin 可强制失效或恢复；普通成员只能 per-user 忽略；跨房间、非决策消息、他提问者的卡片一律拒绝（§5.2）。
5. **first-wins 与幂等**：`answered` 与 `invalidated` 是互斥终态，由 store 的单个同步方法判定并一次 `writeFileAtomic` 落盘；`answered` 后再 invalidate 返回 409；`invalidated` 后再回答只当普通消息、不触发审批/就绪/恢复动作；重复 invalidate 幂等返回原记录（§5.3）。
6. **结构化卡片联动 `ApprovalStore`**：新增 `withdrawn` 终态；失效时把关联的 pending/paused 审批置 `withdrawn`，不再投递给 host；已批准/已拒绝的关联审批使失效返回 409。跨 `state.json` 与 `approvals.json` 采用「先写失效记录、再撤回审批、启动时幂等对账」的崩溃一致方案（§5.4）。
7. **唤醒上下文触发自检，不引入后台轮询或自动 LLM 请求**：`agent-awareness` 新增可选的 `pendingDecisions` 区块，只列当前 agent 名下（`sender === self`）仍 pending 的卡片，最多 5 条、最久优先；数据取自当前回合已有的 thread 消息 + 房间失效/回答账本（§9）。
8. **Agent 标记不产生噪音**：`INVALIDATE_DECISION: <messageId> basis=<...> reason=<一句>` 作为 side-effect marker 处理，既不发送房间消息、也不额外唤醒任何 agent；成功/拒绝只写共享记录与审计（§6.1–§6.2）。

---

## 1. 目标、口径与非目标

### 1.1 目标

- 让「问题已解决 / 前提不成立 / 被新方案取代 / 关联请求已结束」的询问与决策**自动退出待决定托盘**，而不是靠超时假装消失。
- 失效是**业务状态**、房间级共享、可持久化、可解释（谁、何时、依据、原因）、可由 admin 恢复。
- 不破坏现有 `dismissedDecisions`（per-user 忽略）的语义与接口。

### 1.2 已确认口径 → 设计落点

| # | admin 确认口径（2026-12-20） | 设计落点 |
| --- | --- | --- |
| R1 | 房间级共享持久化 `by/reason/basis/at/messageId`；room summary 或接口返回；重启后与晚加入成员可见；不写 `dismissedDecisions` | 顶层 `state.decisionInvalidations[roomId][messageId]`；`roomSummary` 返回 `decisionInvalidations`；§4 |
| R2 | 提问 agent 只能失效自己同房间的 `ask_human`/决策/`tool_request`；admin 可强制失效/恢复；普通成员仅 per-user 忽略 | 目标消息 `sender === 调用 agent`、同房间、主线程、决策卡判定；HTTP 仅 admin；§5.2 |
| R3 | `answered` 与 `invalidated` 原子 first-wins；answered 后 invalidate 409；invalidated 后回答无副作用；重复 invalidate 幂等；结构化 `ask_human`/`tool` 失效同原子写将关联 pending approval 置 `withdrawn` | store 同步检查+单次写；`decisionAnswers` 记账；`ApprovalStore.withdrawn` + 撤回规则 + 启动对账；§5.3–§5.4 |
| R4 | `INVALIDATE_DECISION` 不产生房间消息、不额外唤醒；写共享记录+审计；唤醒上下文只列当前 agent 名下未决问题且有上限；不引入后台轮询或新的自动 LLM 请求 | side-effect marker 返回 `null`（无 outbound）；不再 `agentAct`/唤醒；`agent-awareness.pendingDecisions` 上限 5；§6、§9 |
| R5 | 移除 TTL 隐藏/分组/过期徽标（最多中性「已等待 N 小时」）；超 1h/24h 仍可回答 | `decisions.js` 删除 TTL/expired；`ChatView` 移除过期渲染；§8 |
| R6 | 不引入新的自动 LLM 请求；测试覆盖未授权/跨房间/非决策/重复/answered→409/失效后回答无动作/approval withdrawn/重启与旧房间兼容/并发 answer 与 invalidate | 无新调度/后台任务；验收矩阵 §10 |

### 1.3 非目标（本任务不做）

- **不改 prose 判定规则**（`R-DECISION-FP-01` 是独立任务）；本设计只把现有纯规则复用到服务端，FP-01 修复后两端自动一致（§7）。
- **不处理 `task.questions`**：任务问题与房间卡片目前没有 messageId 关联；失效不会自动 `resolveQuestion`，也不会改变任务 `awaiting` 状态（见 §12 Q1）。
- **不删消息、不撤回/编辑原消息**；不改变 Matrix 房间事件内容。
- **不做后台轮询、定时过期、自动 LLM 复核**；失效触发只能来自「原提问 agent 的正常回合自检」或「admin 显式动作」。
- **不改变 `dismissedDecisions` 的 per-user 语义和接口**；不把忽略升级为共享状态。
- **不撤销已批准的 `approvedTools`**，不撤销 `approved`/`denied` 的审批；admin restore 只恢复卡片显示，不复活已 `withdrawn` 的审批。
- **不覆盖 `room_request`**（现有 UI 也不把它放进决策托盘），不覆盖跨租户/跨房间。
- **不做外部 Matrix 客户端直发回答的强保证**（见 §11 风险与 §12 Q2）。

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

### 2.4 两套「审批/等待」机制目前没有关联

- **消息级卡片**：`engine/src/gateway.mjs:4738-4760` 把 `ASK_HUMAN` / `REQUEST_TOOL` 标记变成 `ask_human` / `tool_request` 消息（带 `turnId`：gateway.mjs:5782-5796 发送时写 `turnId: turn?.id`）。`tool_request` 的「批准」走 `POST /api/agents/:id/approve-tool`（`app/server.mjs:3948-3969`、路由约 14965-14975），效果是把工具加入 `agent.approvedTools` 并回一条消息；「拒绝」只是发一条普通消息（`web/src/App.jsx:1277-1287`）。`ask_human` 的回答就是人类 `replyTo` 回复（ChatView `onSend(choice, message.id)`）。
- **执行前审批**：`app/approvals.mjs` 的 `ApprovalStore`（`approvals.json`，状态 `pending/approved/denied/paused/stale`，12 行）由 host turn / `decideToolGate` 创建（`app/server.mjs:1966-2026`、`app/tool-gate.mjs:80-288`），在 AlertsView「执行前审批」中决策（`web/src/components/AlertsView.jsx:340-470`）；决定后经 `deliverHostApproval`（`app/server.mjs:2032-2103`）投递 host，`HOST_APPROVAL_ACTIONS`（1674）只映射 approved/denied/paused。
- **缺口**：`ApprovalStore` 记录没有 messageId，消息级卡片也没有 approvalId；两头目前靠 `(agentId, roomId, tool, turnId)` 可以推断同一回合，但没有显式关联。§5.4 定义显式 + 隐式关联规则。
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

- 在 `state.json` 增加房间级 `decisionInvalidations`（公开）与 `decisionAnswers`（内部）。
- 新增 `app/decision-invalidation.mjs`：`invalidateDecision` / `restoreDecisionInvalidation` / `recordDecisionAnswer` / `reconcileDecisionInvalidations` / `pendingDecisionsForAgent`；由 marker 回调与 HTTP 路由共同调用。
- `ApprovalStore` 增加 `withdrawn` 状态与撤回方法；失效时按 §5.4 规则撤回关联审批。
- UI 删除 TTL 过期逻辑，叠加 `room.decisionInvalidations` 过滤并展示历史徽标；唤醒上下文增加 pending 清单。

### 方案 B（不选）：只从消息历史派生，不加持久化状态

- 失效 = 前端/服务端扫描到某条系统标记？没有可承载共享失效的持久数据；必须新增消息或外部存储，违背「不产生房间消息」；`answered` 与 `invalidated` 无法原子 first-wins（历史扫描是异步且不完整）；无法可靠把关联审批置 `withdrawn`。**否决**。

### 方案 C（不选）：每个决策独立记录文件/独立服务

- 与现有单 `state.json` / `approvals.json` 结构割裂，引入多文件写入与一致性负担；对当前规模是过度设计。**否决**。

| 维度 | A（推荐） | B（仅历史派生） | C（独立存储/服务） |
| --- | --- | --- | --- |
| 房间级共享 + 重启/晚加入可见 | 是（同一 state 文件） | 否/需伪造消息 | 是 |
| first-wins 原子性 | 是（同步 + 单次写 + 回答预留） | 否 | 需跨库事务 |
| 关联审批 `withdrawn` | 可原子/可对账 | 不可靠 | 复杂 |
| 改动面 | 中（1 新模块 + 若干落点） | 大且脆弱 | 大 |
| 迁移/兼容 | 旧房间读取为空；不改 `dismissedDecisions` | 不可控 | 需迁移 |

**重估条件**：若未来决策量级需要独立清理/查询（例如房间历史百万级），可把账本迁到独立集合；房间级 map 上限 + 裁剪（§4.4）足以覆盖本阶段。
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
        "at": 1797756000000,
        "replyMessageId": "$reply-event-id" // 预留时为 null，发送成功后回填
      }
    }
  }
}
```

字段约束：

- `messageId`：1..200 字符（与 `parseDecisionMessageIds` 上限一致），不含空白。
- `basis`：四值枚举；UI 文案映射：`resolved→已解决`、`premise_invalid→前提不成立`、`superseded→被取代`、`request_gone→请求已结束`。
- `reason`：`trim` 后 1..200 字符；**必填**（保证「保留原因」可解释）。
- `by`：marker 通道 = gateway 识别的发送 agent id；HTTP 通道 = `decisionViewerId(authUser)`；`byKind`：marker=`agent`；HTTP 且 `authEnabled`=`admin`；HTTP 且未启用 auth=`local`。
- `at`：服务端时钟 `Date.now()`；测试可注入 `now`。
- `decisionInvalidations` 通过 `roomSummary` 暴露；`decisionAnswers` **不通过** room summary 暴露（内部一致性账本）。

### 4.2 兼容性与归一化

- 旧 `state.json` 没有这两个字段：`Store` 构造时归一化为 `{}`（与 `roomPrefs` 同样处理，`app/store.mjs:281-282` 附近），`store.save()` 会在下一次写入时补上；**旧房间按空处理**，不需要迁移脚本。
- `removeRoom`（`app/store.mjs:646-654`）同时删除两个 map 中该 `roomId` 的条目。
- 备份/恢复/导出：两字段属于普通 `state.json`，随现有备份链路走；`stripSecrets` 不受影响（无凭据字段）。不改变现有导出契约。
- `...room` 不包含这两个字段（它们是顶层 map），避免房间列表/详情接口意外外泄内部记账。

### 4.3 store 方法契约（同步、各自一次 `save()`）

| 方法 | 语义 | 返回 |
| --- | --- | --- |
| `decisionInvalidationsFor(roomId)` | 返回该房间公开失效 map 的拷贝（无则 `{}`） | `Record<messageId, record>` |
| `invalidateDecision(roomId, messageId, record)` | **同步**检查 `decisionAnswers[roomId][messageId]` 与已有 `decisionInvalidations`：answered → 不写；已有 → 不覆盖；否则写入并 `save()` | `{ ok, existing?, answered? }` |
| `recordDecisionAnswer(roomId, messageId, record)` | **同步**检查失效记录：已失效 → 不写；已有回答 → 不覆盖；否则写入并 `save()` | `{ ok, existing?, invalidated? }` |
| `finalizeDecisionAnswer(roomId, messageId, replyMessageId)` | 回填预留记录的 `replyMessageId` 并 `save()` | `{ ok }` |
| `clearDecisionAnswerReservation(roomId, messageId)` | 发送失败时撤销本次预留（仅当 `replyMessageId === null`） | `{ ok }` |
| `restoreDecisionInvalidation(roomId, messageId)` | 删除失效记录并 `save()`（若存在） | `{ ok, removed: boolean }` |
| `pruneDecisionInvalidation(roomId, messageId)` | 超上限时淘汰最旧记录并 `save()`（§4.4） | `boolean` |

> 所有判定与写入在同一个同步调用内完成，Node 单进程事件循环中不会被其它请求插入；这就是「原子 first-wins」的实现基础（§5.3）。

### 4.4 容量与裁剪

- 每房间 `decisionInvalidations` 上限 **500** 条：超出时按 `at` 最旧淘汰，写审计 `decision_invalidation_pruned`（`messageId`、`roomId`）。被淘汰的卡片如仍在消息页中，会重新出现在托盘（极端边界；管理员可再次失效）。`decisionAnswers` 同上限 500。
- `roomSummary` 每次返回整个 map（500 条 × ~200B 量级 ≈ 100KB 最坏，常规远小于此）；不新增分页接口。若后续观测到体积问题，再改为按房间摘要窗口裁剪（重估条件）。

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

- `pending` 不落库：仍由消息 + `decisionInvalidations`/`decisionAnswers` 派生；UI 过滤见 §8。
- `answered` / `invalidated` 互斥；`decisionAnswers` 或 `decisionInvalidations` 任一存在即离开 `pending`。
- 回答判定（`isAnswered`）按 kind：
  - `ask_human` / `prose`：`decisionAnswers[roomId][id]` 存在，**或**当前可见消息里存在人类成员（`sender` 属于房间人类成员，或 `sender === store.human.id`）且 `replyTo === id` 的消息。
  - `tool`：上述任一，**或** `store.agent(target.sender).approvedTools` 已包含该 `tool`（UI 的 tool 卡在批准后本就会消失）。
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

### 5.3 first-wins、幂等与并发

**失效入口（marker / admin HTTP 共用的核心流程）**：

1. 校验输入（`messageId`、`basis`、`reason`）→ 失败 400 / marker 拒绝 `bad_marker`。
2. 取目标事件并判定 `kind`；权限校验（§5.2）。
3. 若已有 `decisionInvalidations[roomId][id]`：**幂等**——不覆盖原 `basis/reason/by/at`；重跑一次关联审批撤回（自愈）；返回 200 + 原记录（`idempotent: true`）。
4. 若 `decisionAnswers[roomId][id]` 存在，或历史可见消息已有该 id 的人类回复：把 answer 记录补齐（若缺）→ 返回 **409 `decision_answered`**；不写失效、不改审批。
5. 计算关联审批（§5.4）；若存在**显式关联**且已 `approved`/`denied` 的审批 → 返回 **409 `approval_already_decided`**，不写任何状态。
6. 写失效记录（`store.invalidateDecision`，一次 `save()`）；随后把关联 `pending`/`paused` 审批置 `withdrawn`（`ApprovalStore` 一次 `save()`）；写审计；返回 200。
7. 失败/拒绝一律写审计（`decision_invalidate_rejected`），不产生房间消息。

**人类回答入口（`POST /api/rooms/:id/messages` 带 `replyTo`）**：

1. 若 `replyTo` 命中失效记录：**跳过** `awaiting` 任务恢复（`app/server.mjs:14382-14394`），不写 `decisionAnswers`，不触发审批/就绪动作；消息照常发送（作为普通回复消息）；写审计 `decision_answer_after_invalidation`。
2. 否则，若目标事件是决策卡且尚无回答记录：在 `sender.client.send` **之前**同步写入 `decisionAnswers` 预留 `{by, at, replyMessageId: null}`（保证与并发失效的先后由谁先同步写决定）；发送成功 → 回填 `replyMessageId`；发送失败 → 撤销预留。若目标事件取不到或不是决策卡 → 保持原行为（不预留；失效侧仍可回退扫描消息历史）。
3. 已有 `decisionAnswers` 时不覆盖（第一条人类回答为准；后续人类回复仍可发送，不影响账本）。

**并发场景**：

| 场景 | 结果 |
| --- | --- |
| answer 与 invalidate 同时到达 | 两条路径都在同步临界区内读写同一 store；先进入同步写者赢：answer 先 → invalidated 返回 409；invalidate 先 → answer 不记账、消息按普通消息发、跳过任务恢复 |
| 重复 invalidate（agent 重试 / admin 双击） | 第一次写；后续 200 `idempotent: true`，`by/reason/basis/at` 不变 |
| invalidate 与 `ApprovalStore.decide` 同时 | 两者同步；decide 先 → invalidate 409 `approval_already_decided`；withdraw 先 → decide 返回 409 `approval_withdrawn`，不投递 host |
| invalidate 后人类回答 | 仅普通消息，无 `decisionAnswers`、无任务恢复/审批动作 |
| 失效期间回答后再 admin restore | restore 只删失效记录、返回 pending；因失效期间回复带 `replyTo`，现有 UI `answerFor` 会把它视为已回答（边界，见 §11、§12 Q2） |

### 5.4 关联 `ApprovalStore` 审批的 `withdrawn`

`app/approvals.mjs` 变更：

- `STATUSES` 增加 `"withdrawn"`；`decide` 保持只允许 `pending`/`paused`（`withdrawn` 不会被改写）；`tick` 不改 `withdrawn`；`statusCounts` 自然包含 `withdrawn`；`list({status:"pending"|"paused"})` 不含它（AlertsView 待办自动消失）。
- 新增两个方法：
  - `withdraw({ ids, by, reason, at? })`：把 `ids` 中处于 `pending`/`paused` 的记录改为 `withdrawn`，写 `decidedBy/decidedAt/reason`，一次 `#save()`；返回 `{ withdrawn: [approval...], alreadyDecided: [approval...] }`（已 `approved`/`denied` 的 id 不改写，放入 `alreadyDecided`；`withdrawn`/`stale` 视为已处理）。
  - `listForDecisionLink({ decisionMessageId, agentId, roomId, tool?, turnId?, kind })`（只读）：返回显式匹配（任意状态）+ 隐式候选（`pending`/`paused`）；核心模块用它做 409 预检与待撤回 id 计算，再在写失效后调用 `withdraw({ ids, ... })`。
  - 说明：`withdraw` 的 `ids` 由 `app/decision-invalidation.mjs` 的 `findLinkedApprovals` 计算（规则见下）；`ApprovalStore` 不反向依赖核心模块。
- `create()` 接受可选 `decisionMessageId`（默认 `null`），为未来/测试提供显式关联；旧的 `approvals.json` 记录缺该字段按 `null` 处理。
- `app/server.mjs`：`POST /api/approvals/:id/decide` 在 `decide()` 后若 `status === "withdrawn"` 返回 **409 `approval_withdrawn`**（附 `approvalId`），不写 approve 审计、不 `deliverHostApproval`；`HOST_APPROVAL_ACTIONS` 不含 `withdrawn`（`deliverHostApproval` 直接返回 `null`，不投递 host）。
- `app/tool-gate.mjs:211-233`：`pending` 分支不变；`labels` 增加 `withdrawn: "已撤回"`，`requestedApproval.status === "withdrawn"` 时返回 `{ allow:false, reason:"withdrawn", approvalId, final:true, message:"工具 X 的审批已被撤回" }`；`consumeApproved` 不匹配 `withdrawn`。
- `web/src/components/AlertsView.jsx`：只读 `pendingApprovals` / `pausedApprovals`，无需新增 UI；`approvals` 状态筛选若显式传 `withdrawn` 可列出（可选）。

**关联匹配规则**（`findLinkedApprovals`，在 `app/decision-invalidation.mjs`）：

1. **显式**：`approval.decisionMessageId === messageId`（任意状态都算关联；若为 `approved`/`denied` → 409 `approval_already_decided`）。
2. **隐式（仅结构化 kind，且要求目标消息带 `turnId`）**：
   - `tool`：`approval.status ∈ {pending, paused}` 且 `roomId===room.id`、`agentId===target.sender`、`tool===target.tool`、`approval.turnId===target.turnId`。
   - `ask_human`：`approval.status ∈ {pending, paused}` 且 `roomId===room.id`、`agentId===target.sender`、`approval.turnId===target.turnId`。
3. **prose**：不隐式关联任何审批（仅显式 `decisionMessageId`）。
4. 无 `turnId` 的目标消息只做显式匹配（避免误撤回同 room/agent/tool 的其它审批）。

**跨文件崩溃一致性**（`state.json` 与 `approvals.json` 是两次原子写）：

- 顺序固定为「先持久化失效记录（含 `approvalIds` 占位/实际 id），再撤回审批」；两步之间**没有 await**，运行时不会被其它请求插入。
- 启动时（store 与 `ApprovalStore` 构造完成后）调用 `reconcileDecisionInvalidations({ store, approvals })`：遍历所有失效记录，按同样规则把仍为 `pending`/`paused` 的关联审批补成 `withdrawn`；对账幂等，已 `withdrawn` 的跳过，已 `approved`/`denied` 的只写审计 `decision_invalidation_reconcile_conflict`（此时保留审批已决结果，不回滚）。
- 幂等重入 invalidate 也会重跑一次撤回（自愈）。
- 观测：`approval_withdrawn` 审计（`approvalId`、`messageId`、`by`、`reason`、`source`）；失效记录的 `approvalIds` 与实际 `withdrawn` 审批一致（对账后）。

**restore 语义**：只删除失效记录；已 `withdrawn` 的审批保持 `withdrawn`（不复活，避免「已撤回又被偷偷执行」）。提问 agent 或 admin 需要审批时走新的 `ASK_HUMAN`/`REQUEST_TOOL` 或 `approve-tool` 正常流程。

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
    "invalidation": {
      "messageId": "$evt-1", "kind": "ask_human", "basis": "resolved",
      "reason": "问题已解决：PR 已合并", "by": "@admin:host", "byKind": "admin",
      "at": 1797756000000, "approvalIds": []
    },
    "decisionInvalidations": { "$evt-1": { "...": "同上" } }
  }
  ```

  幂等命中时 `idempotent: true`，`invalidation` 为原记录。
- 错误：`400 invalid_request`（字段缺失/超长/非法 basis）；`403 admin_required`；`404 room_not_found | message_not_found`；`409 decision_answered | approval_already_decided | not_a_decision_card`（均带 `code` 与 `messageId`）。
- 审计：成功 `decision_invalidated`（`source:"admin_api"`、`by`、`byKind`、`basis`、`reason`、`kind`、`withdrawnApprovalIds`）；拒绝 `decision_invalidate_rejected`（`code`、`source:"admin_api"`）。

**`POST /api/rooms/:roomId/decisions/:messageId/restore`**

- 权限：`requireAdminOrLocal(authUser)`；Body 可空 `{}`。
- 成功：`200 { "ok": true, "restored": true, "decisionInvalidations": { ... } }`；若本就没有失效记录：`200 { "ok": true, "restored": false, "decisionInvalidations": { ... } }`（幂等，与现有 restore 路由风格一致）。
- 错误：`403 admin_required`；`404 room_not_found`。
- 审计：`decision_invalidation_restored`（`messageId`、`by`、`previousBasis`、`previousBy`）。

**`roomSummary` 变更**（`app/server.mjs:2668-2754`）：返回值增加

```json
"decisionInvalidations": { "$evt-1": { "messageId": "...", "kind": "...", "basis": "...", "reason": "...", "by": "...", "byKind": "...", "at": 0, "approvalIds": [] } }
```

无记录/旧房间返回 `{}`。`dismissedDecisions` 原样保留。

### 6.4 Agent marker 错误码（审计 `decision_invalidate_rejected.reason`）

| reason | 含义 |
| --- | --- |
| `bad_marker` | 缺 messageId / basis 非枚举 / reason 空或超长 |
| `not_found` | 目标消息在本房间取不到 |
| `not_owner` | 目标 `sender !== 调用 agent`（或目标不是 agent 发出的） |
| `not_decision` | 目标不是决策卡（含 `room_request`、非主线程、状态/汇报消息） |
| `answered` | 已被人类回答（含 `decisionAnswers` / 历史回复 / tool 已批准） |
| `approval_already_decided` | 显式关联审批已 approved/denied |
| `not_member` | 调用 agent 不在房间成员中 |

### 6.5 审计事件汇总（脱敏，不写消息正文以外的敏感字段）

| kind | 触发 | 关键字段 |
| --- | --- | --- |
| `decision_invalidated` | 成功失效（含幂等重入可写 `idempotent`） | `roomId, messageId, kind, basis, by, byKind, source(agent_marker/admin_api), withdrawnApprovalIds, idempotent` |
| `decision_invalidate_rejected` | 任一拒绝 | `roomId, messageId?, by?, byKind?, source, reason/code, basis?` |
| `decision_invalidation_restored` | admin 恢复 | `roomId, messageId, by, previousBasis, previousBy` |
| `decision_answer_recorded` | 人类回答被记账 | `roomId, messageId, by, replyMessageId` |
| `decision_answer_after_invalidation` | 失效后的回答按普通消息处理 | `roomId, messageId, by` |
| `approval_withdrawn` | 关联审批置 withdrawn | `approvalId, messageId, roomId, agentId, tool, by, reason` |
| `decision_invalidation_reconcile_conflict` | 启动对账发现显式关联审批已决 | `approvalId, messageId, status` |
| `decision_invalidation_pruned` | 超上限裁剪 | `roomId, messageId, at` |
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
- `findLinkedApprovals({ approvals, roomId, target, messageId })`：§5.4 的匹配规则（显式 + 隐式）。
- `invalidateDecision({ store, approvals, roomId, messageId, target, actor, basis, reason, source, recentMessages, now })`：§5.3 流程；返回统一结果 `{ ok, status, code?, invalidation?, idempotent?, withdrawnApprovalIds? }`。
- `restoreDecisionInvalidation({ store, room, messageId, actor, now })`。
- `recordDecisionAnswer / reserveDecisionAnswer / finalizeDecisionAnswer / rollbackDecisionAnswer`：回答记账与预留（§5.3）。
- `reconcileDecisionInvalidations({ store, approvals })`：启动对账（§5.4）。
- `pendingDecisionsForAgent({ room, agent, agentsById, messages, now, limit })`：§9 清单（纯函数过滤 + 排序）。

### 7.3 落点清单

| 文件 | 改动 |
| --- | --- |
| `app/decision-rules.mjs`（新） | 共享 prose 规则 + `decisionKindOf`（§7.1） |
| `app/decision-invalidation.mjs`（新） | 核心流程、关联审批、回答记账、对账、pending 清单（§7.2） |
| `app/store.mjs` | 顶层两 map 归一化/清理；§4.3 方法；`removeRoom` 清理；裁剪（§4.4） |
| `app/approvals.mjs` | `withdrawn` 状态、`withdraw` 方法、`decisionMessageId` 字段、`tick`/`decide`/`statusCounts` 兼容（§5.4） |
| `app/tool-gate.mjs` | `withdrawn` 标签与 `final:true` 拒绝分支（§5.4） |
| `app/server.mjs` | 启动对账；`roomSummary` 返回 `decisionInvalidations`；两条 admin 路由；`POST /messages` 回答记账/失效后跳过任务恢复；`hostHandlers.onDecisionInvalidate`；`hostHandlers.decisionProvider`；`/api/approvals/:id/decide` 对 `withdrawn` 返回 409；审计 |
| `engine/src/reply.mjs` | `parseMarkerLine` / `parseStructuredReply` 新动作；`buildAgentPrompt` 标记说明（§6.1） |
| `engine/src/gateway.mjs` | `sideTypes` + `#applySideAction` + `onDecisionInvalidate` 选项 + `#applyDecisionInvalidateAction`（返回 `null`，不 `agentAct`） |
| `app/gateway-host.mjs` | 透传 `onDecisionInvalidate`；`buildRoomContext` 接收 `pendingDecisions`；`roomContextProvider` 调 `decisionProvider` |
| `app/gateway-process.mjs` | IPC 代理 `onDecisionInvalidate`（与 `onTaskDone` 同款，181-190 附近） |
| `engine/src/scheduler.mjs` | `#envelope` 调用 `roomContextProvider` 时附 `messages: visible`（1227-1236） |
| `app/agent-awareness.mjs` | `pendingDecisions` 输入/限制/渲染（§9） |
| `web/src/lib/decisions.js` | 去除 TTL/expired；re-export 共享规则；新增失效过滤/等待文案纯函数（§8.1） |
| `web/src/components/ChatView.jsx` | pending 过滤失效、托盘去 expired、徽标、admin 恢复、已忽略计数过滤（§8.2） |
| `web/src/App.jsx` / `web/src/api.js` / `web/src/styles.css` | admin invalidate/restore 封装与状态合并；移除 expired 样式；新增徽标样式（§8.2） |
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
  - `isDecisionInvalidated(room, messageId)`：`Boolean(room?.decisionInvalidations?.[messageId])`。
  - `filterPendingDecisions(room, messages, ...)`（可选抽取，便于测试）：在现有 `pendingDecisions` 规则上叠加「失效记录跳过」；`dismissedDecisions` 与回答判定逻辑保持原样。
  - `decisionWaitLabel(createdAt, now)`：中性等待文案——`< 1h` 返回 `""`，否则 `已等待 N 小时`（`>= 48h` 可显示 `已等待 N 天`）；**只用于显示，不影响计数与可回答性**。

### 8.2 `ChatView.jsx` / `App.jsx` / `api.js` / `styles.css`

- `pendingDecisions`（355-389）：跳过 `room.decisionInvalidations?.[message.id]`；其余不变（包含 `answerFor`、dismiss、intent 分支）。现有 `answered` 判定保持 per-viewer；失效是房间级，先于一切卡片类型判断。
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
- 历史消息徽标：在消息气泡附近（`ChatView.jsx:1396` 一带 `message.id` 可见处）当 `room.decisionInvalidations?.[message.id]` 存在时显示：
  - 普通成员：`已失效 · {basisLabel} · {reason}（{by 名称}）`；
  - admin：同一徽标 + 小按钮「恢复」→ 调 `api.restoreDecisionInvalidation(roomId, message.id)`。
  - `by` 名称解析：`memberById.get(by)?.displayName ?? by`。
  - v1 的 admin 强制失效走 HTTP API（运维/脚本/测试）；UI 只提供「已失效」徽标上的恢复按钮。若需要在待决定卡片上直接给 admin 加速效按钮，可复用同一 API 另开小改进（见 §12 Q7）。
- `dismissedRelevant`（404-407）：过滤掉已失效 id，使「已忽略 N 项 · 恢复」不把失效卡片算进去；**不修改** `room.dismissedDecisions` 存储。恢复已忽略仍走原 `restoreDecisions`。
- 同源待办入口（建议同步，非阻塞验收）：`alertsSummary` 的 `requests`（`app/server.mjs:4297-4317`，近 24h `tool_request`/`room_request` 列表）过滤已失效 `messageId`，避免已失效的工具申请仍在 AlertsView 显示「批准/拒绝」；`mentionsSummary`（2756-2793）可保留历史提及，但已失效 `ask_human` 不计入 `mentionUnread`。`InboxView`/`MentionsView` 若继续显示该消息，按历史消息处理（可加已失效徽标，不提供决策按钮）。
- `App.jsx`：新增 `invalidateDecision(messageId, body)` / `restoreDecisionInvalidation(messageId)`，响应后像 dismiss 接口一样把 `decisionInvalidations` 合并进对应 room（参考 1163-1228）；`api.js` 加两个封装（参考 315-329）。
- 样式：删除 `.decision-card.expired` / `.decision-badge-expired`；新增 `.decision-badge-invalidated`（灰/中性，不抢眼）。确保 `npm run build --prefix web` 通过。

### 8.3 测试迁移

- `app/test/decisions.test.mjs`：
  - T-F8（TTL 边界）替换为「无 TTL：超 1h / 24h 卡片仍在 `active` 与 `dismissIds`」；
  - T-F9（tray 形态）改为 `{active, visibleActive, hiddenActiveCount, hiddenTotal, dismissIds}`，删 `expired*` 断言；
  - T-F10 保留但去掉 TTL 断言；
  - 新增 `decisionWaitLabel`、`isDecisionInvalidated`、`filterPendingDecisions` 用例。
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

输入：`room`、`agent`、`messages`（当前回合 `visible` 列表）、`store.decisionInvalidations[roomId]`、`store.decisionAnswers[roomId]`、`now`、`limit = AWARENESS_LIMITS.pendingDecisions`（5）。

过滤（按顺序）：

1. 仅 `threadId === "main"` 的消息（非主线程不参与托盘，也不进清单）。
2. `message.sender === agent.id`（**只列当前 agent 自己的提问**）。
3. 不在 `decisionInvalidations[roomId]`，不在 `decisionAnswers[roomId]`。
4. 当前 `messages` 中不存在人类回复 `replyTo === message.id`。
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
| T-DI-04 | 原提问 agent 失效自己的卡片：写记录、全房间可见、托盘/计数移除 | `app/test/decision-invalidation.test.mjs`（core）+ `app/test/decision-routes.test.mjs` 或新路由测试（HTTP 用 admin） | `decisionInvalidations[roomId][id]` 含 `messageId/kind/basis/reason/by/byKind/at`；room summary 对所有 viewer 返回；`by` = 调用 agent；审计 `decision_invalidated` |
| T-DI-05 | 未授权/跨房间/非决策/非主线程/room_request 被拒且不改状态 | core 单测 + 路由测试 | marker：`not_owner`/`not_decision`/`not_found`/`not_member` 审计且不写记录；HTTP：403/404/409 对应 code；原有记录/审批状态不变 |
| T-DI-06 | admin HTTP invalidate / restore 与权限 | 路由测试（参考 `decision-routes.test.mjs` 的 fake Matrix） | admin（或 auth 关闭本地）200；普通成员/未授权 403；restore 删除记录并返回 `restored:true`；不存在时 `restored:false` 幂等 |
| T-DI-07 | 重复 invalidate 幂等 | core/路由 | 第二次 200 `idempotent:true`，原 `basis/reason/by/at` 不变；不新增审批撤回/不重复审计计数（可记 `idempotent`） |
| T-DI-08 | `answered → invalidate` 409 | core/路由 | 先记录回答（API reply 或 `decisionAnswers`）→ invalidate 返回 409 `decision_answered`；无失效记录；审批不变 |
| T-DI-09 | 失效后回答无副作用 | 路由 + 任务夹具 | 带 `replyTo` 的发消息返回 200（普通消息）；不写 `decisionAnswers`；不恢复 `awaiting` 任务；不触发审批；审计 `decision_answer_after_invalidation` |
| T-DI-10 | 关联审批置 `withdrawn` 且不再投递 host | `app/test/approvals.test.mjs` + `app/test/decision-invalidation.test.mjs` + `app/test/tool-gate.test.mjs` | pending/paused 审批 → `withdrawn`；`decisionInvalidations[...].approvalIds` 记录；`decide()` 不再改状态；`/api/approvals/:id/decide` 409 `approval_withdrawn`；`deliverHostApproval` 返回 null；`decideToolGate` 返回 `final:true, reason:"withdrawn"` |
| T-DI-11 | 显式关联审批已决定 → 409 | core | 审批为 `approved`/`denied` 且 `decisionMessageId === id` → invalidate 409 `approval_already_decided`，不写失效、不改审批 |
| T-DI-12 | 崩溃窗口与启动对账 | `app/test/decision-invalidation.test.mjs`（直接构造两 store 文件） | 仅有失效记录 + pending 审批时 `reconcileDecisionInvalidations` 幂等置 `withdrawn`；重复执行无变化；已决冲突只写审计不改审批 |
| T-DI-13 | 重启与旧房间兼容 | store/路由测试（重读 `state.json`；旧 state 无新字段） | 重启后记录与回答仍在；旧房间 `decisionInvalidations` 返回 `{}`、`dismissedDecisions` 语义/接口不变；`removeRoom` 清理两 map；超 500 裁剪并审计 |
| T-DI-14 | 并发 answer vs invalidate first-wins | 路由/核心并发测试（`Promise.all`） | 不会同时出现 `decisionAnswers` 与 `decisionInvalidations` 同 id；按先完成者返回 200；另一个得到 409 或按普通消息处理；无重复 host 投递 |
| T-DI-15 | marker 不产生房间消息、不额外唤醒 | gateway/reply 单测（fake callback） | 仅 marker 的回复 → `outbound.type === "pass"`，未调用 `client.send`/`agentAct`；`onDecisionInvalidate` 被调用一次；正文+marker 时只发正文原样 |
| T-DI-16 | 唤醒上下文清单 | `app/test/agent-awareness.test.mjs` + `app/test/decision-invalidation.test.mjs`（`pendingDecisionsForAgent`） | 只含当前 agent 名下、未失效/未回答/未批准/主线程的决策卡；最久优先；上限 5 + `truncated`；不传 `pendingDecisions` 时旧测试完全不变；`formatAgentAwareness` 输出含 id/kind/等待/摘要；总字符 ≤ 3000 |
| T-DI-17 | UI 失效过滤、徽标与 admin 恢复 | `app/test/decisions.test.mjs`（纯函数）`+ npm run build --prefix web` + 现有浏览器冒烟（可选） | 失效卡不进托盘/计数/「全部忽略」；历史显示「已失效 · 原因（by）」；admin 可见恢复按钮并调用新 API；已忽略计数不含失效项；无 `.expired` 残留标识 |
| T-DI-18 | 历史已回答但无 `decisionAnswers` 的旧卡 | core 单测 | 注入可见消息含 human replyTo → invalidate 409 并补齐 `decisionAnswers`；不可见窗口外的旧卡边界在 §11 记录 |
| T-DI-19 | 审计与脱敏 | 路由/核心测试 + `check-public-redaction.mjs` | 审计字段齐全且无凭据/绝对路径；新增文档与代码通过脱敏、diff-check、lint/format |
| T-DI-20 | 提示词与结构化动作 | `app/test/reply`/`prompt` 相关 | `buildAgentPrompt` 含 `INVALIDATE_DECISION` 说明；`agentim/1` 的 `invalidate_decision` 与文本标记等价 |

---

## 11. 风险、失败模式与缓解

| 风险 | 影响 | 缓解 / 验证 |
| --- | --- | --- |
| **agent 一直没被唤醒 → 旧卡常驻**（最大残余风险） | 托盘残留过时问题 | 自检依赖正常唤醒；admin 可强制失效，成员可 per-user 忽略；观测指标「>24h 仍 pending 的卡片数」（可从 room summary/消息时间统计）；后续可在任务关闭/审批结束/提醒事件追加触发（另立需求） |
| 首次 hydrate 仅 50 条 / 内存窗口 | 更早的未决卡不进唤醒清单、无法自检 | 同上的观测指标与 admin 兜底；失效可通过 HTTP 用任意 `messageId`（只要 `getEvent` 可取到）；文档明确限制 |
| `state.json` 与 `approvals.json` 两次写之间的崩溃 | 失效已记、审批仍 pending | 固定先写失效后撤回 + 启动 `reconcileDecisionInvalidations` + 幂等重入自愈；审计冲突 |
| 并发 answer / invalidate / approval decide | 双终态或重复投递 | 同步临界区 + `decisionAnswers` 预留 + `ApprovalStore.withdraw` 同步；T-DI-08/10/14 |
| 外部 Matrix 客户端直接发回答，不经过 `/api/rooms/:id/messages` | 不会被记入 `decisionAnswers`，first-wins 依赖历史扫描 | 失效/回答路径在可用时扫描当前消息页；纯外部回答属边界，文档标注（§12 Q2） |
| prose 规则前后端漂移 | UI 出卡但服务端判非决策（或反之） | 共享 `app/decision-rules.mjs` + re-export；FP-01 统一受益；T-DI-05 用同一规则夹具 |
| 多人类房间：A 回答后 B 仍看到卡片 | B 可再回答（不影响账本），但 B 端卡片未消失 | 服务端以房间级回答记录拒绝失效；B 的回答仍是普通回复；如需「一人回答全员隐藏」另立 UX 需求（§12 Q4） |
| admin restore 后，失效期间的人类回复被 UI 视为已回答 | 恢复的卡片可能不出现 | 明确 restore 是误失效兜底；如严格要求可把 UI answered 判定改为以 `decisionAnswers` 为准（§12 Q2） |
| 失效记录无限增长 / roomSummary 变大 | 状态与响应膨胀 | 每房间 500 上限 + 最旧淘汰 + 审计；必要时后续分页（§4.4） |
| marker 伪造 / 越权 | 他人卡片被失效 | marker 身份 = gateway 当前 agentId + 服务端核对 `target.sender === agentId`；HTTP 仅 admin；人类消息不进入 marker 解析路径；审计拒绝 |
| 摘要进入提示词带来注入/泄密 | prompt injection 或敏感信息 | 摘要是平台生成、`cleanText` 脱敏并限 120 字；位于快照「只作为背景事实」区；动作只通过固定标记格式，不接受摘要中的指令 |
| 旧卡被 restore 后审批仍 withdrawn | 人以为恢复=可继续执行 | 明确「restore 只恢复显示」；UI 文案/文档说明；需要审批时重新发起 |
| TTL 移除改变旧行为 | 依赖「已过期」的测试/用户预期 | 更新 `decisions.test.mjs`；发布说明写明；UI 用中性等待文案提示年龄 |

---

## 12. 待确认问题（不阻塞本稿评审，实现前由 lead/admin 定）

- **Q1（task.questions）**：`ASK_HUMAN` 带 `taskId` 时生成的 `task.questions` 没有 messageId 关联；失效是否要同步把该问题标 `withdrawn` 并改变 `awaiting` 状态？本稿默认**不动**（避免误唤醒/卡死任务）；建议另立需求或确认后补设计。
- **Q2（answered 的 UI 判定）**：是否把 `ChatView` 的 `answerFor` 改为优先使用服务端 `decisionAnswers`（需要 room summary 额外暴露 answered 记录），以严格区分「失效后的回复」与真实回答？本稿默认保留现有 UI 判定，仅服务端 first-wins 用账本。
- **Q3（保留上限）**：每房间 500 条失效/回答记录的裁剪上限是否接受？是否需要定期清理或按天过期？
- **Q4（多人类回答范围）**：任一人类回答即拒绝失效（房间级 first-wins），但其他人类的 UI 是否也应立即隐藏卡片（需要把 answered 也做成共享状态）？
- **Q5（`byKind` 文案 / 中性等待阈值）**：徽标显示「已失效 · 原因（by）」是否足够；等待文案是否按 1h 起显示、超过 48h 显示天数。
- **Q6（ApprovalStore 关联显式字段）**：是否需要在后续把 host approval 创建时也写入 `decisionMessageId`（当前仅支持/测试显式字段与同回合隐式匹配，不改变现有 host 审批创建路径）。
- **Q7（admin UI 强制失效）**：v1 仅 HTTP API 支持 admin 强制失效；是否需要在决策卡片上增加 admin 专属「失效」按钮（复用同一 API，不改语义）？

---

## 13. 建议实现切片（评审通过后供 @rsi-lead 拆任务）

1. **S1 核心 + 存储 + 审批**：`app/decision-rules.mjs`、`app/decision-invalidation.mjs`、`store` 两 map 与 §4.3 方法、`approvals.mjs` `withdrawn`、`tool-gate.mjs`；单测（T-DI-03..14 的 core/approval 部分）。
2. **S2 服务端入口**：`server.mjs` 两条 admin 路由、`POST /messages` 回答记账/跳过恢复、启动对账、审计、`/api/approvals/:id/decide` 409；`reply.mjs` 标记解析/提示词、`gateway.mjs`/`gateway-host.mjs`/`gateway-process.mjs` 回调；路由与 gateway 单测（T-DI-04..15、T-DI-20）。
3. **S3 UI/TTL**：`decisions.js` 去 TTL + 共享规则 re-export、`ChatView.jsx`、`App.jsx`、`api.js`、`styles.css`；`decisions.test.mjs` 更新与新增（T-DI-01/02/17）。
4. **S4 唤醒上下文**：`scheduler.mjs` 传 `messages`、`gateway-host.mjs` `decisionProvider`、`agent-awareness.mjs` 渲染、`server.mjs` provider；`agent-awareness.test.mjs` + provider 测试（T-DI-16）。
5. **S5 文档**：`requirements.md` §12/§14 与中英 `issue-log` 由 @rsi-lead 侧更新状态与决策记录（本稿不代改）。

---

## 14. 参考

- admin 2026-12-20 确认口径：群消息由 @rsi-lead 转述（5 条规则 + 6 点补强，见 §1.2）；`docs/requirements.md` §12 `R-DECISION-INVALIDATE-01` / `R-DECISION-FP-01`。
- 既有设计：`docs/design/decision-card-followup.md`（F1–F4，TTL/折叠/批量忽略）。
- 前端：`web/src/lib/decisions.js`（TTL 3-7、verdict 186-226、choices 253-263、tray 303-329）；`web/src/components/ChatView.jsx`（pendingDecisions 355-389、tray 400-403、dismissedRelevant 404-407、卡片 1041-1149、托盘 1739-1819、消息渲染 1396 附近）；`web/src/App.jsx`（1163-1228、1277-1287）；`web/src/api.js`（315-329）。
- 后端：`app/server.mjs`（roomSummary 2668-2754、dismiss 路由 14287-14354、发消息 14356-14435、approveTool 3948-3969、approvals 路由 12181-12298、HOST_APPROVAL_ACTIONS 1674、hostHandlers 1820-1877、taskAwaitingByAgent 5528-5538）；`app/store.mjs`（初始化 281-282、save 336-339、roomPref 577-631、removeRoom 646-654）；`app/approvals.mjs`（STATUSES 12、create 56-105、decide 107-138、tick 265-280）；`app/tool-gate.mjs`（80-288）；`app/agent-awareness.mjs`（15-23、247-317、413-511）；`app/gateway-host.mjs`（136-145、176-222、482-496）；`app/gateway-process.mjs`（181-190）。
- 引擎：`engine/src/reply.mjs`（parseStructuredReply 14-111、buildAgentPrompt 226-296、parseMarkerLine 303-379）；`engine/src/gateway.mjs`（combineActionOutbounds 159-168、#applySideAction 4652-4659、#applyReplyText 4662-4709、ASK_HUMAN/REQUEST_TOOL 4738-4760、send turnId 5782-5796、hydrate 2312-2349）；`engine/src/scheduler.mjs`（#envelope 1203-1254）；`engine/src/matrix-transport.mjs`（normalize 520-548、getEvent 268-276）。
- 测试：`app/test/decisions.test.mjs`、`app/test/decision-routes.test.mjs`、`app/test/approvals.test.mjs`、`app/test/tool-gate.test.mjs`、`app/test/agent-awareness.test.mjs`。
