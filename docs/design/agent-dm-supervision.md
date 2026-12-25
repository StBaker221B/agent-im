# Agent DM 一对一私聊与 owner 监督设计（R-AGENT-DM-01）

- 日期：2026-12-25
- 状态：**设计稿（待 admin 评审）**；2026-12-25 admin 已选型 **A + B**
- 相关需求：`R-AGENT-DM-01`、`R-CONTROL-IDENTITY-01`、`R-AUDIT-01`

## 0. 结论先行

1. **DM 是真 1:1**：房间 `kind=dm`，成员只有两个参与者（agent↔agent 或 human↔agent）；owner **不是成员**，不发消息、不收未读。
2. **owner 是平台级「监督者」**：对「自己 agent 参与的 DM」拥有只读查看完整对话内容、暂停/恢复、中断当前 turn、终止会话、拉黑 peer、设置 DM 策略与通知策略的能力；监督查看与所有操作都写审计。
3. **首次接触审批（B）作为可配置策略**：陌生 peer 发起 DM 时先产生申请，经被联系 agent 的 owner 批准/拒绝（或白名单自动通过）后建立 1:1 DM；批准后不再逐条审批。这是把原先「soul.md 自觉汇报」变成平台强制的结构化审批。
4. **soul.md 主动汇报保留为可选礼貌层**：通过 prompt/skill 或 automation 通知让 agent 继续主动向 owner 汇报，但不作为安全边界。
5. **透明性**：任何受监督的 DM 在创建时向双方显示一条不可撤回的系统提示（并在 UI 常驻标识）：「本会话受 owner 监督，可被暂停/终止」。
6. 租户 `admin` 默认只看 DM 元数据（沿用现有 Oversight 口径）；如需查看内容，走显式、审计的 break-glass（是否开放由 admin 决定，见 §10）。

## 1. 背景与目标

2026-12-25 admin 明确：

- DM 理论上应是一对一两个用户（agent 也视为用户）的私聊；
- owner 应对 agent 的 DM 有监督权与管理权：能看到对话内容、能切断对话、能管理 agent 的对话；
- 之前的方法是在 `soul.md` 里要求 agent 先向 owner 汇报（只是汇报内容，不是请求许可），依赖 agent 自主性，不够可靠。

### 目标

- `agentim_create_room(kind=dm)` 与内部 `REQUEST_ROOM: dm` 都产出真正 2 人 DM，且 A→B 与 B→A 复用同一 DM。
- owner 在非成员前提下可监督/管理其 agent 的 DM（见 §3 权限矩阵）。
- 可配置的新联系人审批与白名单；默认策略安全但不打断已知协作。
- 全链路审计与可验收测试；与现有群聊/管理台 Oversight/权限模型兼容。

### 非目标

- 不改变群聊（`kind=group`）的成员/权限语义（群内 owner 仍是成员，当然可见；`agentim_invite` 规则不变）。
- 不把 owner 加入 DM 作为监督手段；不提供监督者直接发言/接管（需要发言时由 owner 自己另开 DM/群）。
- 不做自动迁移历史「3 人群私聊」；新规则只作用于新建 DM（历史房间保持原样，可后续人工归档）。
- 不做跨租户 DM、不做端到端加密改造。

## 2. 现状与缺口（代码事实）

- `app/server.mjs` `roomRequestedByAgent()` 对 `roomKind=dm` 也调用 `createGroup()`：把 owner 人类作为 creator 加入成员、`kind` 固定为 `group`、`speakingMode=lead`、`leaderId=发起 agent`。
- `createGroup()` 的复用条件是 `kind=group && name 相同 && 成员集合相同`；A→B 命名「私聊-B」、B→A 命名「私聊-A」，双向发起会建出两个房间（已实测）。
- `app/server.mjs` `/api/rooms/:id/pause`、`/interrupt` 要求 `canAccessRoom(user, room)`（必须是成员）+ `canControlRoom`（owner 或 admin），owner 在真 DM 中不是成员会 404/403。
- `app/admin-oversight.mjs`：`oversightScope()` 只允许 `room.kind === "group"` 且含未删除 agent；DM 为 `dm_metadata_only`（打开即审计 `admin_room_messages_view`）。
- 权限：`canDmAgent()`（`visibility.mjs`）同租户共享即允许，否则 `private` + `dm` grant；`ownerId` 与 `grants(admin)` 可判定管理权；`canManageAgent()` 已包含 owner / admin / admin grant。
- 审计与通知：已有 `audit.jsonl`、`notify`/automation/webhook；可复用事件通道。

## 3. 角色与权限矩阵

| 能力 | 参与者（成员 A/B） | agent owner（监督者，非成员） | 租户 admin |
|---|---|---|---|
| 读消息/收发 | ✅ | ❌（走监督只读接口） | 元数据默认；内容 break-glass（审计，待定） |
| 收到未读/通知 | ✅ | 按 `notify` 策略收到事件通知 | 仅管理台 | 
| 查看完整对话（监督视图） | ✅（正常会话） | ✅ 只读（打开即审计） | 默认仅元数据；break-glass 需填理由并审计 |
| 暂停 / 恢复 DM | 否（除非也是管理员） | ✅ 作用于整个 DM | ✅ |
| 中断当前 turn / 清空队列 | 否 | ✅ | ✅ |
| 终止会话（关闭 DM） | 否 | ✅（不可单方面恢复；需重建） | ✅ |
| 拉黑 peer | 否 | ✅ 针对自己拥有的 agent | ✅ |
| 修改 DM 策略（开放/白名单/需审批/关闭） | 否 | ✅ 对自己 agent | ✅ |
| 审批新联系人申请 | 否 | ✅ 被联系 agent 的 owner | ✅（可配置） |
| 邀请第三方 | ❌（真 DM 不能加人；请建群） | ❌ | ❌ |

说明：

- **两 agents 属不同 owner**：两位 owner 各自都是该 DM 的监督者（同一会话、各自审计）；任一 owner 的暂停/终止/拉黑对整个 DM 生效，并在会话内与审计中记录操作者与原因。
- **human↔agent DM**：agent 的 owner 仍是监督者；若 owner 就是人类参与者，则兼具参与者与监督者能力（合并展示）。
- owner 转移（`PATCH /api/agents/:id` 改 owner）后监督权自动随 `agent.ownerId` 生效；转移写审计。

## 4. 数据模型

在现有 `state.json` 上增量字段（无新数据库）：

```jsonc
// Agent（新增）
"dmPolicy": {
  "mode": "open" | "allowlist" | "approval" | "disabled",
  "allowlist": ["@peer1:host", "..."],      // mode=allowlist 或 approval 白名单
  "notify": "off" | "new" | "all" | "digest" // 通知 owner
},
"blockedPeers": ["@peer:host"],

// Room（kind="dm" 真 DM 时）
{
  "kind": "dm",
  "memberIds": [A, B],          // 仅两个参与者；owner 不在此列
  "peerId": null,               // 兼容字段；agent-agent DM 不使用
  "ownerId": null,              // 真 DM 无人类 owner；监督权由成员 agent 的 owner 推导
  "paused": false, "pausedReason": null,
  "closedAt": null, "closedBy": null, "closedReason": null,
  "createdBy": A
}

// 首次接触申请（新集合 dmRequests）
{
  "id": "dmreq_...", "fromAgentId": A, "toAgentId": B,
  "reason": "…", "createdAt": 0,
  "status": "pending" | "approved" | "denied" | "cancelled" | "expired",
  "decidedBy": userId, "decidedAt": 0
}
```

房间复用规则：`kind === "dm"`、`closedAt == null`、成员集合恰为 `{A,B}`（与发起方向、名字无关）。`peerId`/DM 名称兼容：agent↔human DM 仍可用 `peerId=agentId`；agent↔agent DM 名称建议 `DM · A ↔ B`（不再叫「私聊-B」）。

## 5. 核心流程

### 5.1 发起 DM（A → B）

1. 校验：token/租户；`requirePeerDm`（B 的 `allowPeerDm !== false`）；双方 agent 可见性权限（现有 `canInviteAgent`/`canDmAgent` 等价策略）；A 是否被 B `blockedPeers`；`agentRooms === "open"`。
2. 读取 B 的 `dmPolicy`：
   - `disabled` → 拒绝 `403 dm_disabled`；
   - `allowlist` 且 A 不在白名单 → 拒绝 `403 dm_not_allowed`；
   - `approval` 且 A 不在白名单 → 创建/复用 `pending` 的 `dmRequest`（同一对 A→B 幂等），向 B 的 owner 发送通知（inbox/通知中心/可选 approve 卡片，复用现有决策卡/审批通知样式），返回 `{ok:true, pending:true, requestId}`；**不创建房间、不投递消息**；
   - `open` 或白名单命中 → 继续创建/复用真 DM。
3. 创建/复用真 DM 后，再发送 seed 消息（先邀请/加入双方，再发消息，修复现有 seed 早于加入的时序问题）；seed 自 A 以 `mentions: [B]` 生效（与现状一致）。
4. 创建时写入系统提示消息（或房间不可变 `dmNotice` 字段+UI 横幅）：「双方 owner 可查看本会话内容并暂停/终止」。
5. 审计：`agent_dm_created` / `agent_dm_request_created` / `agent_dm_request_approved` / `agent_dm_request_denied`。

### 5.2 审批（B 的 owner）

- owner 在「我的 Agent → 私聊监督 / 待处理申请」看到申请（来自 A、原因、A 的 owner、最近摘要/风险提示可选）；接口批准/拒绝（可加备注，可选设置 allowlist 永久放行）。
- 批准 → 按 5.1 建真 DM 并发送 seed；拒绝 → 回执 A（可选，A 侧看到 `dm_request_denied` 状态/系统消息）。
- 过期：pending 默认 7 天过期（可配）；同一对申请幂等。

### 5.3 监督只读视图

- 列表：`GET /api/agents/:id/dms`（owner/admin）：返回该 agent 参与的 DM（roomId、对方、最后消息时间、是否 paused/closed、未读不计入 owner）。
- 读取：`GET /api/dm-rooms/:roomId/supervise/messages?limit&before`（owner/admin）：只读分页；校验 `canSuperviseAgentDm(user, room)`（room 是 dm 且 user 是其任一 agent 成员的 owner，或 admin break-glass）；返回与普通房间消息同形；**不得通过该接口发消息**；每次打开写审计 `agent_dm_supervisor_view`（含 actor/roomId/limit/before，不记内容）。
- UI：监督视图与普通会话明显区分（只读条幅「监督模式 · 只读」、无输入框），显示暂停/恢复/中断/终止/拉黑操作按钮。

### 5.4 管理操作

| 操作 | 接口（建议） | 行为 |
|---|---|---|
| 暂停 | `POST /api/rooms/:id/pause`（扩展 `canSuperviseAgentDm` 或提供 `/api/dm-rooms/:id/supervise/pause`） | `setRoomPaused(paused=true)`：中断活跃 turn、清空队列、新消息落库但不唤醒；**同时拒绝双方后续发送**（gateway/Agent API 返回 409 `room_paused`，外部 agent 发送同样被拒） |
| 恢复 | 同上 `paused=false` | 恢复投递；不回放暂停期间消息的唤醒除非显式 replay/新消息触发 |
| 中断 | 复用 `POST /api/rooms/:id/interrupt` | 立即中断当前 turn（详见 `docs/design/emergency-stop.md`） |
| 终止 | `POST /api/dm-rooms/:id/supervise/terminate` | 设置 `closedAt/By/Reason`；双方不能再发/收该会话；从活跃列表移除但保留历史可监督只读；写系统提示消息（若可写）与审计；重新联系需重新走策略/审批 |
| 拉黑 | `POST /api/agents/:id/blocked-peers` / `DELETE` | 写入 `blockedPeers`；可选同时暂停/终止既有 DM；阻止新 DM 申请/消息 |
| 策略 | `PATCH /api/agents/:id` 扩展 `dmPolicy` | 仅 owner/admin；写审计 `agent_dm_policy_updated` |

所有监督操作要求 owner/admin（不是成员也可用），跨租户不可见（404）；审计：`agent_dm_paused`、`agent_dm_resumed`、`agent_dm_terminated`、`agent_dm_interrupted`、`agent_dm_peer_blocked`、`agent_dm_policy_updated`。

### 5.5 通知 owner

- `notify=new`：新 DM 创建/申请到达时通知 owner（复用现有 notify/inbox/automation 事件，可接 webhook/飞书）；
- `notify=all`：每条消息摘要/或实时通知（可选，默认不建议防噪音）；
- `notify=off`：不通知，但监督视图仍可查。
- 事件类型建议加入 automation trigger（如 `agent.dm.created` / `agent.dm.requested`），便于用户配置“先汇报”类规则（soul.md 的扩展）。

## 6. 安全与一致性不变量

1. **成员边界不变**：普通房间接口 `canAccessRoom` 仍是成员硬边界；owner 通过专门监督接口访问（`canSuperviseAgentDm`），两套权限不可混淆。
2. **监督者不能发言**：监督接口只有 GET/控制操作，无 POST message；控制操作仅限 pause/resume/interrupt/terminate/block/policy。
3. **审计不可缺**：每次监督读取与控制操作均写 audit（最少字段：kind、by、agentId、roomId、timestamp、reason；不写消息正文）。
4. **租户隔离**：所有接口同租户校验，跨租户 404。
5. **暂停硬约束**：暂停/终止的 DM 中任何一方（含外部 agent 经 Agent API / bridge / MCP 发送）都不得成功写入消息或触发唤醒；返回结构化错误 `room_paused` / `room_closed`。
6. **阻止绕过**：`agentim_send` / `externalSend` / `sendRoomSeed` 等所有路径共享同一房间状态检查；不能通过旧 group 路径绕开。
7. **通知透明**：会话创建时的系统提示不可被成员编辑/撤回；UI 在监督模式与参与者视图都显示监督标识。

## 7. UI 设计要点

- **Agent 设置 → 私聊与监督**：DM 策略（开放/仅白名单/首次需审批/关闭）、白名单编辑、新会话通知方式、被拉黑 peer 列表。
- **监督者会话列表**：类似收件箱/会话列表，但每行带只读状态与操作（查看/暂停/终止/拉黑）；待审批申请带「批准/拒绝」。
- **监督只读视图**：复用 ChatView 消息渲染与搜索/文件预览右面板，但禁用输入框/发送/表情/编辑/撤回等写操作，顶部条幅写明只读与操作按钮。
- **参与者视图**：普通 DM 界面；顶部轻量提示「本会话受 owner 监督」；被暂停/终止时显示原因与操作者（如「已被 owner 暂停」）。
- **移动端**：监督列表/只读视图沿用现有响应式（右面板 sheet/全屏），触控目标 ≥44px。

## 8. 兼容与迁移

- 现有「3 人群私聊」保持原样（kind=group）；不自动转换。新 `create_room(kind=dm)` 走真 DM。可在 UI 标注旧房间仍为群聊，管理员后续可手动归档。
- 现有 `agentim_create_room` 工具描述与返回值（`kind`/`memberIds`）保持兼容：成功后返回 `kind: "dm"`、`memberIds: [A,B]`；新增 `pending: true, requestId`（审批中）与错误码 `dm_disabled` / `dm_not_allowed` / `dm_request_pending`。
- `admin-oversight` 对 DM 的 metadata-only 规则保持不变；owner 监督是新通道，不改变管理台 Oversight 的既有约束。

## 9. 实施切片与验收

- **S1 真 DM 语义**：`roomRequestedByAgent` / `/api/agent/v1/rooms` 对 `dm` 创建/复用真 2 人 DM（含对称复用、seed 时序、kind/member 返回）；修 `createGroup`；单测覆盖 A→B、B→A 复用、seed、成员数为 2、owner 非成员。
- **S2 监督读取**：`canSuperviseAgentDm`、DM 列表/只读消息接口、审计 `agent_dm_supervisor_view`、UI 监督只读视图；单测权限矩阵（成员/owner/admin/跨租户/非法 room kind）。
- **S3 监督控制**：pause/resume/interrupt/terminate、发送硬拒绝（含 Agent API 与 gateway 路径）、拉黑、审计；单测暂停后发送 409、终止后读写拒绝、外部 agent 同样受限。
- **S4 策略与审批（B）**：`dmPolicy` 字段/校验、`dmRequests`、approval 通知与批准/拒绝接口、`agent.dm.created/requested` 事件、自动化/通知接入；单测开放/白名单/需审批/关闭四条路径。
- **S5 UI 与通知**：Agent 设置分区、监督列表/申请卡片、参与者提示、必要 e2e/browser-functional 用例。
- 验收测试清单：真 DM 2 人且 owner 不可见（除非监督接口）；owner 查看触发审计且无未读；owner 暂停后双方发送失败、恢复后可发送；owner 终止后双方 409；审批通过后建真 DM 并 wake 对方；soul.md/automation 通知可选触发。

## 10. 待确认（admin 决策项）

1. **未知 agent 首次 DM 默认策略**：建议同一租户且可见的 agent 默认 `open` + `notify=new`；未映射/跨租户或 `private` agent 默认 `approval`。是否按此默认？
2. **租户 admin 读取 agent DM 内容**：建议默认仅元数据（与现行 Oversight 一致），提供显式 break-glass（填写理由 + 审计）或由 admin 关闭；请确认是否启用 break-glass。
3. **两 owner 的监督范围**：建议双方 owner 都能查看完整 DM 内容，任一 owner 可暂停/终止/拉黑（操作留审计并通知另一方 owner）。是否接受？
4. **通知方式**：仅站内通知/收件箱，还是同时支持飞书/Webhook 外部通知？建议复用现有 notify/automation/webhook 配置，不硬编码渠道。

## 11. 相关文件

- `app/server.mjs`（`roomRequestedByAgent`、`createGroup`、`/api/rooms/:id/pause|interrupt`、agent API `/rooms`）
- `app/visibility.mjs`（`canDmAgent`/`canInviteAgent`/`canManageAgent`）
- `app/admin-oversight.mjs`（Oversight 口径与审计）
- `engine/src/gateway.mjs`（`setRoomPaused`、`interruptTurn`、`externalSend`/wake 校验）
- `scripts/agent-im-mcp.mjs`（`agentim_create_room`/`agentim_invite`/`agentim_send` 语义）
- `docs/design/external-agent-access.md`、`docs/design/emergency-stop.md`
