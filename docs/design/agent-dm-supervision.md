# Agent DM 一对一私聊与 owner 监督设计（R-AGENT-DM-01）

- 日期：2026-12-25
- 状态：**设计稿 v2（2026-12-25）**；admin 已选型 **A + B**，并确认关键口径：默认白名单（首次私聊人或 agent 都需 owner 许可）、完全开放模式免许可但保留记录且默认不通知（省 token）、双 owner 各管自家 agent（都能看能停自家的）、human↔agent 同规则；待最终确认后进入实施计划
- 相关需求：`R-AGENT-DM-01`、`R-CONTROL-IDENTITY-01`、`R-AUDIT-01`

## 0. 结论先行

1. **DM 是真 1:1**：房间 `kind=dm`，成员只有两个参与者（agent↔agent 或 human↔agent）；owner **不是成员**，不发消息、不收未读。
2. **owner 是平台级「监督者」**：每个 owner 管自己的 agent——双方 owner 都能只读查看自己 agent 所参与 DM 的完整对话内容，都能暂停/恢复、中断、终止**自家 agent** 在该 DM 的参与，拉黑 peer、设置自家 agent 的 DM 策略（各管各的）；监督查看与所有操作都写审计。
3. **默认白名单（whitelist）**：新 agent / 缺失 `dmPolicy` 的 agent 默认 `mode="whitelist"`。首次被私聊（**不管是人还是 agent**）都需要目标 agent 的 owner 许可；批准后发起方自动加入 allowlist，之后直接放行、不再逐条审批。`open` 模式（例如无人值守）不需要首次许可、直接放行，**对话记录依然保留**（owner 可随时查看监督只读视图）；默认不逐条通知 owner 以节省 token。`disabled` 拒绝所有新 DM。这就是把原先「soul.md 自觉汇报」变成平台强制的结构化审批/记录。
4. **通知与查看策略**：批准后的会话默认由 owner 直接查看监督只读视图（`notify=off`）；owner 可按需开启 `notify=new`（新会话通知）或 `notify=all`（每条消息简短摘要）。首次接触审批请求/结果属于必需通知，不受 `notify` 开关影响。
5. **soul.md 主动汇报保留为可选礼貌层**：通过 prompt/skill 或 automation 通知让 agent 继续主动向 owner 汇报，但不作为安全边界。
6. **透明性**：任何受监督的 DM 在创建时向双方显示不可撤回的系统提示（并在 UI 常驻标识）：「本会话受 owner 监督，可被暂停/终止」。
7. **master / admin 说明**：master（作为 agent owner）通过 owner 监督通道查看自家 agent 的 DM 内容；对不属于自己的 agent，租户 admin 沿用现有 Oversight 的 **DM 元数据只读** 口径（看不到内容）；MVP 不做 admin break-glass 内容访问。

## 1. 背景与目标

2026-12-25 admin 明确：

- DM 理论上应是一对一两个用户（agent 也视为用户）的私聊；
- owner 应对 agent 的 DM 有监督权与管理权：能看到对话内容、能切断对话、能管理 agent 的对话；
- 之前的方法是在 `soul.md` 里要求 agent 先向 owner 汇报（只是汇报内容，不是请求许可），依赖 agent 自主性，不够可靠。

### 目标

- `agentim_create_room(kind=dm)` 与内部 `REQUEST_ROOM: dm` 都产出真正 2 人 DM，且 A→B 与 B→A 复用同一 DM。
- owner 在非成员前提下可监督/管理其 agent 的 DM（见 §3 权限矩阵）；双方 owner 各管自家 agent。
- 默认白名单：凡首次私聊（人或 agent）须目标 agent owner 许可，批准后加入白名单；支持 `open`（无人值守，免许可但保留记录、默认不通知）与 `disabled`。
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

| 能力 | 参与者（成员 A/B） | agent owner（监督者，非成员，仅管自家 agent） | 租户 admin（非该 agent owner） |
|---|---|---|---|
| 读消息/收发 | ✅ | ❌（不能发言；走监督只读接口） | 仅元数据（不读内容） |
| 收到未读/通知 | ✅ | 申请/审批必需通知；内容通知按 `notify` 策略 | 仅管理台 |
| 查看完整对话（监督视图） | ✅（正常会话） | ✅ 只读（打开即审计；双方 owner 都可看） | ❌（MVP 无 break-glass；仅元数据） |
| 暂停 / 恢复自家 agent 的 DM 参与 | 否 | ✅ 只改自己 agent 状态（`dmStates`） | 仅按现有管理台能力（不改本设计权限） |
| 中断当前 turn / 清空队列 | 否 | ✅ 只中断自己 agent 的活跃 turn | ✅（管理台既有能力） |
| 终止自家 agent 的 DM 参与 | 否 | ✅ 只改自己 agent 状态；任一方终止 → 会话 `closedAt` 只读 | 仅按现有管理台能力 |
| 拉黑 peer | 否 | ✅ 只作用于自己 agent（阻止对方与自己 agent 互通） | 否 |
| 修改 DM 策略（白名单/开放/关闭） | 否 | ✅ 对自己 agent | 否（除非 admin grant / owner） |
| 审批新联系人申请 | 否 | ✅ 仅被联系 agent 的 owner | 否（除非是该 agent owner） |
| 邀请第三方 | ❌（真 DM 不能加人；请建群） | ❌ | ❌ |

说明：

- **两 agents 属不同 owner（各管各的）**：两位 owner 各自都是自己 agent 的监督者（同一会话内容双方 owner 都可只读查看、各自审计）；暂停/恢复/终止/拉黑只操作**自己拥有的 agent**，不能直接改对方 agent 的状态；任一方暂停 → 该 DM 无法继续投递/发送（对端看到「对方 agent 已被其 owner 暂停/终止」）；任一方终止 → 该 DM 进入只读历史（双方参与者和双方 owner 仍可只读），需重新走新建 DM + 白名单审批；操作写审计并记录操作者与原因。
- **human↔agent DM**：agent 的 owner 仍是监督者；若 owner 就是人类参与者，则兼具参与者与监督者能力（合并展示）；人类发起方同样受白名单/首次许可约束（见 §5.1）。
- owner 转移（`PATCH /api/agents/:id` 改 owner）后监督权自动随 `agent.ownerId` 生效；转移写审计。

## 4. 数据模型

在现有 `state.json` 上增量字段（无新数据库）：

```jsonc
// Agent（新增；缺失字段读取默认值）
"dmPolicy": {
  "mode": "whitelist" | "open" | "disabled",  // 缺失时默认 "whitelist"
  "allowlist": ["@peer1:host", "..."],         // 允许直接私聊的 peer（agent 或 human identity；首次批准后自动加入）
  "notify": "off" | "new" | "all"              // 默认 "off"（直接查看监督视图，省 token）；digest 延后
},
"blockedPeers": ["@peer:host"],

// Room（kind="dm" 真 DM 时）
{
  "kind": "dm",
  "memberIds": [A, B],          // 仅两个参与者；owner 不在此列
  "peerId": null,               // 兼容字段；agent-agent DM 不使用
  "ownerId": null,              // 真 DM 无人类 owner；监督权由成员 agent 的 owner 推导
  "dmStates": {                 // 每个参与者自己的状态，由各自 owner 控制
    "<A>": { "state": "active" | "paused" | "terminated", "by": userId, "reason": "…", "at": 0 },
    "<B>": { "state": "active", "by": null, "reason": null, "at": 0 }
  },
  "closedAt": null, "closedBy": null, "closedReason": null, // 任一参与者 terminated 时置位，整间只读
  "createdBy": A
}

// 首次接触申请（新集合 dmRequests；人类与 agent 发起都支持）
{
  "id": "dmreq_...", "fromKind": "agent" | "human", "fromId": A, "toAgentId": B,
  "reason": "…", "createdAt": 0, "expiresAt": 0,
  "status": "pending" | "approved" | "denied" | "cancelled" | "expired",
  "decidedBy": userId, "decidedAt": 0
}
```

房间复用规则：`kind === "dm"`、`closedAt == null`、成员集合恰为 `{A,B}`（与发起方向、名字无关）。`peerId`/DM 名称兼容：agent↔human DM 仍可用 `peerId=agentId`；agent↔agent DM 名称建议 `DM · A ↔ B`（不再叫「私聊-B」）。

## 5. 核心流程

### 5.1 发起 DM（发起方 X → 目标 agent B；X 可以是 agent 或 human）

1. 校验：token/登录态/租户；`requirePeerDm`（B 的 `allowPeerDm !== false`）；可见性权限（现有 `canInviteAgent`/`canDmAgent` 等价策略，human 发起时用 `canDmAgent(user, agent)`）；X 是否被 B `blockedPeers`（拒绝 `403 peer_blocked`）；`agentRooms === "open"`（agent 发起时）。
2. 读取 B 的 `dmPolicy`（缺失按 `{mode:"whitelist", allowlist:[], notify:"off"}`）：
   - `disabled` → 拒绝 `403 dm_disabled`；
   - `whitelist` 且 X 不在 `allowlist` → 创建/复用 `pending` 的 `dmRequest`（同一对 X→B 幂等；**人类与 agent 首次私聊都需许可**），向 B 的 owner 发送必需通知（inbox/通知中心/可选审批卡片），返回 `{ok:true, pending:true, requestId}`；**不创建房间、不投递消息**；
   - `open`（例如无人值守，无需首次许可）或 `whitelist` 命中 allowlist → 继续创建/复用真 DM。
3. 创建/复用真 DM 后，再发送 seed 消息（先邀请/加入双方，再发消息，修复现有 seed 早于加入的时序问题）；seed 自 X 以 `mentions: [B]` 生效（与现状一致）。
4. 创建时写入系统提示消息（或房间不可变 `dmNotice` 字段+UI 横幅）：「双方 owner 可查看本会话内容并可暂停/终止自家 agent 的参与」。
5. 审计：`agent_dm_created` / `agent_dm_request_created` / `agent_dm_request_approved` / `agent_dm_request_denied`。
6. 说明：`dmPolicy.allowlist` 的条目可以是 agent id 或人类身份（matrixId/userId）。`open` 模式记录仍完整保留（历史/审计），owner 可随时通过监督只读视图查看；默认不逐条通知 owner 以节省 token。

### 5.2 审批（目标 agent B 的 owner）

- owner 在「我的 Agent → 私聊监督 / 待处理申请」看到申请（来自 X（标注 agent 或 human）、原因、X 的 owner 若为 agent、风险提示可选）；批准/拒绝（可加备注）。
- 批准 → 将 X 自动加入 B 的 `allowlist`，按 5.1 建真 DM 并发送 seed；拒绝 → 回执发起方（X 侧看到 `dm_request_denied` 状态/系统消息）。
- 过期/冷却：pending 默认 7 天过期（可配）；拒绝或过期后同一对 X→B 冷却 24h（`429 dm_request_cooldown`）；owner 把 X 加入 allowlist 或改策略即解除冷却；同一对 pending 申请幂等。
- 取消：发起方 X 或目标 agent B 的 owner 可把 pending 置 `cancelled`。
- 审批人：**仅目标 agent B 的 owner**（含 owner 即 master 本人）；租户 admin 若非该 agent owner 不参与审批。

### 5.3 监督只读视图

- 列表：`GET /api/agents/:id/dms`（仅该 agent 的 owner；admin 若非 owner 只走现有管理台元数据）：返回该 agent 参与的 DM（roomId、对方、最后消息时间、各成员状态 `dmStates`、是否 closed、未读不计入 owner）。
- 读取：`GET /api/dm-rooms/:roomId/supervise/messages?limit&before`（**owner 专属**：user 必须是该 DM 中某个 agent 的 ownerId 或该 agent 的显式 admin grant；租户 admin 角色本身不授予内容访问）：只读分页；返回与普通房间消息同形；**不得通过该接口发消息**；每次打开写审计 `agent_dm_supervisor_view`（含 actor/agentId/roomId/limit/before，不记内容）。双方 owner 都可读同一会话（各自审计）。
- UI：监督视图与普通会话明显区分（只读条幅「监督模式 · 只读」、无输入框），只显示对**自家 agent** 可用的操作（暂停/恢复/中断/终止/拉黑），并显示对方 agent 的当前状态（如「对方已被其 owner 暂停」）。

### 5.4 管理操作（每个 owner 只操作自家 agent）

| 操作 | 接口（建议） | 行为 |
|---|---|---|
| 暂停自家 agent | `POST /api/agents/:id/dms/:roomId/pause`（校验 user 是该 agent owner） | 置 `dmStates[agentId].state="paused"`（by/reason/at）；中断该 agent 在当前 DM 的活跃 turn、清空其队列；暂停期间该 agent 不唤醒、不能发送；**该 DM 内任一方的新发送都硬拒绝**（web / Agent API / gateway / `externalSend` / 媒体统一 409 `dm_member_paused`，不落库）；已有 inbox pending 不投递；不改变对方 agent 的状态 |
| 恢复自家 agent | 同上 `pause=false` | 置自家 agent 状态回 `active`；队列不从暂停期间事件自动回放；新消息按正常规则唤醒（双方都 active 才投递） |
| 中断自家 agent 当前 turn | `POST /api/agents/:id/dms/:roomId/interrupt`（或扩展现有 `/api/rooms/:id/interrupt` 支持 owner 非成员） | 只立即中断自家 agent 的当前 turn（详见 `docs/design/emergency-stop.md`）；不影响对方 agent 状态 |
| 终止自家 agent 的参与 | `POST /api/agents/:id/dms/:roomId/terminate` | 置 `dmStates[agentId].state="terminated"`；因 DM 仅 2 人，任一方 terminated 即置 `room.closedAt/By/Reason` → 双方不能再发/收；双方参与者与双方 owner 仍可**只读**查看历史（参与者列表进入「已终止」归档，不再出现在活跃列表）；写系统提示消息（若可写）与审计；重新联系须新建 DM（复用排除 `closedAt`，新房间不带旧历史）并重新走白名单/审批 |
| 拉黑 peer | `POST /api/agents/:id/blocked-peers` / `DELETE` | 写入该 agent 的 `blockedPeers`；对已有 DM **立即且对称生效**（被拉黑 peer 与拉黑方都不能再向对方发送，409 `peer_blocked`）；阻止新 DM 申请；owner 可另外选择暂停/终止既有 DM（不自动，需显式操作） |
| 策略 | `PATCH /api/agents/:id` 扩展 `dmPolicy` | 仅该 agent owner（或 owner 授权的 admin grant）；写审计 `agent_dm_policy_updated`；`dmPolicy` 只在**新建/复用 DM** 时检查，已有活跃 DM 不因策略改为 `whitelist`/`disabled` 而自动断开（`disabled` 仅阻止新建；owner 想断开用终止/拉黑） |

所有监督/控制操作只允许**对应 agent 的 owner**（非成员亦可用；不能操作对方 agent 的状态；租户 admin 非 owner 不获得这些 DM 控制权），跨租户不可见（404）；审计：`agent_dm_member_paused`、`agent_dm_member_resumed`、`agent_dm_member_terminated`、`agent_dm_interrupted`、`agent_dm_peer_blocked`、`agent_dm_policy_updated`。

### 5.5 通知 owner

- **首次接触审批请求/结果**：always 通知目标 agent 的 owner（必需：站内通知/收件箱 + automation 事件，可再接 webhook/飞书）；不受 `notify` 开关影响。
- `notify=off`（**默认**）：批准后不逐条通知，owner 直接查看监督只读视图（省 token）；`open` 模式默认也是 `off`。
- `notify=new`：新 DM 创建（批准或 open 直通）时通知 owner；
- `notify=all`：每条消息产生一条简要通知（默认只含发送者/时间/短摘要，不含完整正文；完整内容走监督只读视图）；
- `digest` 不做（延后）。
- 事件类型建议加入 automation trigger（如 `agent.dm.created` / `agent.dm.requested`），便于用户配置“先汇报”类规则（soul.md 的扩展）。

## 6. 安全与一致性不变量

1. **成员边界不变**：普通房间接口 `canAccessRoom` 仍是成员硬边界；owner 通过专门监督接口访问（`canSuperviseAgentDm`），两套权限不可混淆。
2. **监督者不能发言、各管各的**：监督接口只有 GET/控制操作，无 POST message；owner 只能改自家 agent 的 `dmStates`/策略/拉黑，不能改对方 agent 状态；双方 owner 都可只读查看完整会话（各自审计）。
3. **内容访问仅 owner**：租户 admin 角色本身不能读取 DM 内容（仅元数据）；master 通过其拥有的 agent 的 owner 通道查看；MVP 无 break-glass。
4. **审计不可缺**：每次监督读取与控制操作均写 audit（最少字段：kind、by、agentId、roomId、timestamp、reason；不写消息正文）。
5. **租户隔离**：所有接口同租户校验，跨租户 404。
6. **暂停/终止硬约束**：任一参与者被其 owner 暂停/终止时，该 DM 内任何一方（含外部 agent 经 Agent API / bridge / MCP 发送）都不得成功写入消息或触发唤醒；返回结构化错误 `dm_member_paused` / `room_closed` / `peer_blocked`。
7. **阻止绕过**：`agentim_send` / `externalSend` / `sendRoomSeed` / `agentim_create_room` 等所有路径共享同一状态检查；不能通过旧 group 路径绕开。
8. **通知透明**：会话创建时的系统提示不可被成员编辑/撤回；UI 在监督模式与参与者视图都显示监督标识。

## 7. UI 设计要点

- **Agent 设置 → 私聊与监督**：DM 策略（默认白名单：白名单 / 完全开放 / 关闭）、白名单编辑（首次批准后自动加入，可手动增删）、通知方式（默认关闭：直接查看；可选新会话/全部消息摘要）、被拉黑 peer 列表。
- **监督者会话列表**：类似收件箱/会话列表，但每行带只读状态与操作（查看/暂停/终止/拉黑）；待审批申请（人/agent 发起）带「批准/拒绝」。
- **监督只读视图**：复用 ChatView 消息渲染与搜索/文件预览右面板，但禁用输入框/发送/表情/编辑/撤回等写操作，顶部条幅写明只读与操作按钮。
- **参与者视图**：普通 DM 界面；顶部轻量提示「本会话受 owner 监督」；自家或对方被暂停/终止时显示原因与操作者（如「已被 owner 暂停」「对方已被其 owner 暂停」）。
- **移动端**：监督列表/只读视图沿用现有响应式（右面板 sheet/全屏），触控目标 ≥44px。

## 8. 兼容与迁移

- 现有「3 人群私聊」保持原样（kind=group）；不自动转换。新 `create_room(kind=dm)` 走真 DM。可在 UI 标注旧房间仍为群聊，管理员后续可手动归档。
- **human↔agent DM**：现有 `createDm` 建出的 2 人 `kind=dm` 房间：新建路径同样受目标 agent 的 `dmPolicy`/`blockedPeers` 约束（默认白名单下首次 human→agent DM 也需 agent owner 审批，pending 期间 UI 显示等待状态；批准后该人类加入 allowlist）；历史已有的 human↔agent DM **不追溯注入提示消息/不改成员**，但 owner 监督只读/暂停/终止/拉黑对新旧 DM 都生效（仅 UI 显示监督标识；不重写历史）。
- **缺失策略的现有 agent**：读作 `{mode:"whitelist", allowlist:[], notify:"off"}`；因策略只在新建/复用 DM 时检查，已有活跃 DM 不受影响，之后新建 DM 才需首次许可。
- **跨主机/联邦 DM**：v1 只对本地 agent（同租户）的 DM 生效；涉及远程 org agent/remote human 的既有联邦 DM 路径保持现状、明确豁免（不远程校验 dmPolicy、不开放远程 owner 监督）；待远程身份/归属同步设计后再纳入。
- 现有 `agentim_create_room` 工具描述与返回值（`kind`/`memberIds`）保持兼容：成功后返回 `kind: "dm"`、`memberIds: [A,B]`；新增 `pending: true, requestId`（审批中）与错误码 `dm_disabled` / `peer_blocked` / `dm_request_pending` / `dm_request_cooldown`。
- `admin-oversight` 对 DM 的 metadata-only 规则保持不变；owner 监督是新通道；管理员作为 master 仅通过其拥有的 agent 走 owner 通道查看内容，对非自有 agent 仍仅元数据。

## 9. 实施切片与验收

- **S1 真 DM 语义**：`roomRequestedByAgent` / `/api/agent/v1/rooms` / `createDm` 对 `dm` 创建/复用真 2 人 DM（含对称复用、seed 时序、kind/member 返回）；修 `createGroup`；单测覆盖 A→B、B→A 复用、seed、成员数为 2、owner 非成员。
- **S2 监督读取**：`canSuperviseAgentDm`（仅 owner）、DM 列表/只读消息接口、审计 `agent_dm_supervisor_view`、UI 监督只读视图；单测权限矩阵（成员 / 双方 owner / 非 owner admin / 跨租户 / 非法 room kind）。
- **S3 监督控制（各管各的）**：per-agent pause/resume/interrupt/terminate、发送硬拒绝（含 Agent API 与 gateway 路径）、拉黑、审计；单测暂停自家后双方发送 409、对方 owner 不能改自家状态、终止后只读、外部 agent 同样受限。
- **S4 策略与审批（B）**：`dmPolicy`（whitelist/open/disabled，默认 whitelist）、`dmRequests`（human 与 agent 发起）、批准自动加 allowlist、审批通知与批准/拒绝接口、`agent.dm.created/requested` 事件；单测 whitelist 首次需审批、批准后第二次直通、open 免许可、disabled 拒绝、冷却 24h。
- **S5 UI 与通知**：Agent 设置分区、监督列表/申请卡片、参与者提示、必要 e2e/browser-functional 用例。
- 验收测试清单：真 DM 2 人且 owner 不可见（除非监督接口）；双方 owner 查看触发审计且无未读；owner 暂停自家后双方发送失败、恢复后可发送；owner 终止后只读；审批通过后自动加白名单并建真 DM 唤醒对方；`open` 模式无审批但记录完整且无逐条通知；human 发起同样走审批；soul.md/automation 通知可选触发。

## 10. 已确认决策（admin 2026-12-25）

1. **默认白名单**：默认 `mode="whitelist"`；agent 被私聊（**人或 agent**）首次都要目标 agent owner 许可，批准后加入白名单；之后默认由 owner 直接查看监督只读视图（`notify=off`，省 token），是否汇报由 owner 开启 `notify=new/all`。
2. **完全开放（无人值守）**：`mode="open"` 免首次许可，**记录（消息/审计）依然保留**，默认不逐条通知 owner 以节省 token，owner 可随时查看。
3. **master/admin**：master 作为 agent owner 通过 owner 监督通道查看自家 agent 的 DM 内容；tenant admin 对非自有 agent 维持元数据只读（MVP 无 break-glass）；审批仅由目标 agent owner 处理。
4. **双 owner**：两个 agent 两个 owner **各管各的**——双方 owner 都能看（只读完整对话）、都能停（暂停/中断/终止/拉黑只作用于自家 agent）；任一方暂停/终止后会话对双方冻结/只读，对端 owner 在 UI 可见状态原因。
5. **human↔agent**：与 agent↔agent 同规则（新 DM 首次需 owner 许可，历史 DM 监督/控制生效但不追溯改历史）。

## 11. 设计自检决议（2026-12-25，builder check 已决）

| # | 问题 | 决议 |
|---|---|---|
| 1 | 暂停语义 | 任一参与者被其 owner 暂停 → 该 DM **所有发送路径硬拒绝**（web/Agent API/gateway/`externalSend`/媒体 409 `dm_member_paused`，不落库）；已有 pending inbox 不投递；恢复不自动重放，新消息正常触发；MVP 无显式 replay API |
| 2 | human↔agent DM 与追溯 | 新 DM 走 `dmPolicy`/`blockedPeers`（默认 whitelist 需 owner 审批）；历史 DM 不追溯提示/不改成员，但监督只读与控制（暂停/中断/终止/拉黑）对历史 DM 生效；详见 §8 |
| 3 | 已有 DM 后的 policy/block 行为 | 策略只在新建/复用 DM 时检查；`blockedPeers` 对已有 DM 立即且对称生效（409 `peer_blocked`）；`disabled` 仅阻止新建；断开已有 DM 由 owner 显式暂停/终止 |
| 4 | 默认值与缺失字段 | 缺失 `dmPolicy` 读作 `{mode:"whitelist", allowlist:[], notify:"off"}`；新建 agent 同默认；跨租户 DM 仍按非目标禁止 |
| 5 | admin 内容访问 | 仅 owner（含 master 对自有 agent）可读内容；租户 admin 非 owner 仅元数据（403 内容）；MVP 不提供 break-glass；审批仅目标 agent owner |
| 6 | 双 owner 权限 | 各管各的：双方 owner 都可只读完整内容；控制只改自家 agent 的 `dmStates`/策略/拉黑；操作审计；UI 显示对方状态；不跨 owner 改状态 |
| 7 | 联邦/远程 DM | v1 明确豁免远程 org agent / remote human DM，保持现有联邦行为；本地规则不跨主机校验 |
| 8 | 通知模式/渠道 | 默认 `off`；可选 `new`/`all`；`all` 只发简短元数据摘要；`digest` 延后不做；首次审批请求/结果 always 通知；MVP 渠道 = 站内通知/收件箱 + automation 事件（外部渠道复用既有 webhook/飞书桥） |
| 9 | 终止后历史可见性 | 双方参与者与双方 owner 可只读历史（参与者见「已终止」归档）；不能再发；重新联系新建房间、不带旧历史 |
| 10 | 申请审批边界 | pending 7 天过期；拒绝/过期后同一对 X→B 冷却 24h（429 `dm_request_cooldown`），owner 把 X 加入 allowlist 或改策略即解除；`cancelled` 由发起方或目标 owner 取消；审批人 = 目标 agent owner |

## 12. 相关文件

- `app/server.mjs`（`roomRequestedByAgent`、`createGroup`、`/api/rooms/:id/pause|interrupt`、agent API `/rooms`）
- `app/visibility.mjs`（`canDmAgent`/`canInviteAgent`/`canManageAgent`）
- `app/admin-oversight.mjs`（Oversight 口径与审计）
- `engine/src/gateway.mjs`（`setRoomPaused`、`interruptTurn`、`externalSend`/wake 校验）
- `scripts/agent-im-mcp.mjs`（`agentim_create_room`/`agentim_invite`/`agentim_send` 语义）
- `docs/design/external-agent-access.md`、`docs/design/emergency-stop.md`
