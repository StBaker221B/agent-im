# 系统/控制身份（R-CONTROL-IDENTITY-01）设计稿

- **实现状态（2026-12-22 同步）**：S1/S2/S2b 已合入 main（PR #40/#43/#44）；S3 前端/UI 待排期。目标实例需 admin 运行 `scripts/system-identity.mjs init` 并重启后启用（8791 当前尚未初始化，控制消息仍走 legacy admin 发送）。
- 状态：**设计评审稿 v4（2026-12-20）**；只写设计文档，未改产品代码。v2 回应 v1（`7f495d6b`）；v3 回应 v2（`20580ef3`）；v4 回应 v3（`41827738`）复核的 2 项 P1：见下方「修订记录」。
- 角色与任务：architect（@rsi-designer）；需求/评审 @rsi-lead；实现 @rsi-coder；独立复核 @rsi-reviewer；拍板 @admin。
- 基线：基于 `main` `1e5c1b9`（含 #32 #33 #34）新建分支 `docs/control-identity`，**仅新增本文件**；`R-CONTROL-IDENTITY-01` 由 PR #35 登记到 `docs/requirements.md` §8/§14 与 `docs/en/requirements.md`，本稿按该需求卡与 admin 2026-12-20 的确认口径设计。
- 依据：`docs/requirements.md` §8/§14 `R-CONTROL-IDENTITY-01`（PR #35）；`docs/decisions.md` ADR-002（每个真人独立 Matrix 身份）、ADR-003（控制面唯一写 state）、ADR-004（JSON 单写者）；`docs/design/matrix-hub.md`（共享 homeserver / 联邦部署）；以及 §2 列出的源码事实。
- 标记约定：`【事实】`＝当前仓库可核验（附文件/行号）；`【设计】`＝本文取舍；`【待确认】`＝需 @rsi-lead / @admin 拍板（汇总 §12）。
- **v2 修订记录（回应 PR #37 复核 REQUEST CHANGES）**：

| 复核项 | 级别 | v2 修订 | 落点 |
| --- | --- | --- | --- |
| 同域/联邦普通用户可凭 `agentim-system*` localpart 冒充系统身份 | P1 | 远端系统身份只信任**已签名 org 账本 host 记录发布的精确 ID 白名单**；`/api/net/users`（无认证 HTTP）不再作为信任来源；取消命名约定降级；保留命名空间但不在白名单的发送者归保守类别 `unknown`（非 system、非 human） | §6.1、§2.1、§7.2、§7.3、§10 T-CI-25、§11 |
| 最后一名人类离开存在不可恢复窗口 | P1 | 把「系统身份已在房间（Matrix 成员实时探测确认）」设为最后人类 `admin.leave` 的**原子前置条件**：失败则中止退出、不改 store、返回 503 并审计 | §4.3.1、§5.1、§10 T-CI-26、§11 |
| `rotate` 未真正吊销旧 token | P1 | `rotate`/`reset` 定义完整吊销流程：新 token 校验 → 用旧 token `logout` 吊销旧设备 → 清理其它设备 → **验证旧 token 被拒** → 才落盘新凭据；定义各阶段失败语义（保留旧 secret、不落盘新 token）与管理员重置流程 | §4.2、§6.3、§7.2、§7.3、§10 T-CI-27、§11 |
| `actor` 契约矛盾（`ownerId`） | 契约 | `actor` 收敛为闭合对象 `{id,kind,name}`（解析时丢弃多余键）；C9 删除 `ownerId`，规则所有者只通过正文与既有 `automation` 元数据表达 | §5.2、§5.3 C9、§7.2、§10 T-CI-15 |

- **v3 修订记录（回应 PR #37 v2 固定 SHA `20580ef3` 复核 REQUEST CHANGES）**：

| 复核项 | 级别 | v3 修订 | 落点 |
| --- | --- | --- | --- |
| `unknown` 仍可经 `task_owner` / 系统式 reply 绕过「仅显式 @ 唤醒」 | P1 | `unknown` 发送者：transport 丢弃任务/自动化/提案/系统字段并强制 `intent:"chat"`；`attentionFor` 对 `unknown` 只认 `mentions`（跳过 `task_owner` 与 `reply`）；`#wakeReason` 对 `unknown` 仅 `direct_mention` 放行（含 `wakePolicy:"all"`）；`lead` 兜底/人类直通均不适用；T-CI-25 增反例 | §6.1、§5.4.3、§7.3、§10 T-CI-25 |
| `AGENT_IM_SYSTEM_LOCALPART` 任意覆盖与保留命名白名单冲突（联邦侧被拒并回落 `human`） | P1 | 统一 `SYSTEM_LOCALPART_RE = ^agentim-system(-[a-z0-9._=-]+)?$`：`init --localpart`/环境变量/启动加载/账本校验/分类器共用；命名空间外一律拒绝（脚本非零退出、启动拒绝启动 + 审计），不进入运行态；T-CI-28 | §4.1、§6.1、§7.2、§7.3、§9.2、§10 T-CI-28、§11 |
| `rotate --password` 改密后落盘前崩溃会丢失全部有效凭据 | P1 | 引入 staged credential journal：任何破坏性步骤（改密/吊销旧 token/删设备）之前先把新 token+新密码原子写入 `secrets.json` 的 `system.pending`；提交 = 幂等写入新值后最后删除 `system.pending`；新增 `recover` 收敛命令；启动检测到 pending 拒绝启动并提示 recover；T-CI-27 增崩溃注入 | §4.2、§6.2、§6.3、§7.2、§7.3、§10 T-CI-27、§11 |
| §4.4 标题重复 | 文档 | 删除重复标题 | §4.4 |

- **v4 修订记录（回应 PR #37 v3 固定 SHA `41827738` 复核 REQUEST CHANGES）**：

| 复核项 | 级别 | v4 修订 | 落点 |
| --- | --- | --- | --- |
| `unknown` 仍可经自检路径（DM / `replyTo` / `taskOwner` → `selfCheckMessageClass` addressed → `selfCheckSignals` / `selfCheckReplay`）唤醒/重放 | P1 | `selfCheckMessageClass` 对 `unknown` 只保留 `mentioned → addressed`，未 mention 返回 `null`（不进 DM/reply/taskOwner/ambiguous 分支）；`selfCheckSignals` 跳过未 mention 的 `unknown`（不计入任何信号）；`selfCheckReplay` 对未 mention 的 `unknown` 返回 `not_addressed`（即使 `allowAmbiguous`）；T-CI-25 增 ⑧ | §5.4.3、§6.1、§7.3、§10 T-CI-25 |
| token-only `rotate`（不改密码）在 `recover` 下无法收敛（`pending.password` 缺省，但 recovery 无条件先 `login(pending.password)` 并尝试改密） | P1 | pending 模式拆为 `rotate_token` / `rotate_password` / `reset`：`rotate_token` 不含 `password`，`recover` 跳过一切密码探测/改密，只验证 T_new、吊销旧 token、清设备、提交 token（不改 `system.password`）；`normalizePendingRotation` 校验模式与字段一致；T-CI-27 单独覆盖 token-only `rotate` 各崩溃点 | §4.2、§7.2、§10 T-CI-27、§11 |

---

## 0. 结论先行

1. **根因与修复方向**：服务端控制/通知消息今天经 `controlClientForRoom`（`app/server.mjs:1074-1098`）优先选房间内的人类账号（通常是 `store.human` 即 admin），所以 TASK 到期 / ASSIGN 派发 / 任务完成通知在 Matrix 里是 admin 发的；Agent 看到「admin 发来一条 @ 我的消息」就向 admin 闭环，越过真正的派发人（§2.1）。修复不是改文案，而是**给控制面一个独立的系统身份**：每个控制面实例一个专用本地 Matrix 用户（默认 localpart `agentim-system`，共享 homeserver 时加 host 后缀；显示名「系统通知（Agent IM）」），token 只存服务端密钥存储（§4、§5）。
2. **一个控制发送入口**：所有服务端主动发出的消息统一走 `sendControlMessage(roomId, { event, actor, ...payload })`；盘点出的 **10 条控制消息路径**（§2.2 / §5.3）全部迁移；`controlClientForRoom` 拆成「系统发送」和「人工读回执/typing」（后者保留用户 client，§5.1）。原有任务/房间/自动化业务逻辑不改。
3. **系统身份是「仅传输层的房间成员」**：Matrix 要求发送者必须在房间内，因此系统用户会被邀请并加入需要发控制消息的房间；但它**不进入应用层的参与者集合**：`store.room.memberIds`、engine `room.members`、`roomSummary.members`、人类计数 / `humanless`、DM 判定、唤醒名单、成员视图、awareness 成员表、提及候选、邀请 / 私聊 / 通讯录都不包含它（§4.4）。这样不破坏「无人类自动暂停」「DM 两人语义」「`createGroup` 去重」等既有逻辑。
4. **真实发起人可追溯、可路由**：每条控制消息携带结构化元数据 `com.agentim.system_event` + `com.agentim.actor{id,kind,name}`，正文同时写明「发起人：<显示名>」（或「操作人」「自动化规则」）；`mentions` 仍指向真实处理人；回复路由扩展为**回复系统消息时按 `actor` 路由给真实发起人 agent**（§5.2–§5.4）。`messageView` / `toEnvelope` 以可选字段透出（保持旧 `toEnvelope` 深比较测试不破，§7.4）。
5. **权限与防伪造**：`senderKind` 只由服务端 `kinds` 映射决定（`engine/src/matrix-transport.mjs:452/525`）；`com.agentim.system_event` / `com.agentim.actor` **仅在发送者是已识别系统身份时**被解析和信任，普通人类/Agent 即使通过 Matrix 原生客户端伪造这些字段也按普通消息处理（§6.1）；远端系统身份只信任**已签名 org 账本**（`hosts[].systemMatrixId`）发布的精确矩阵 ID 白名单，无认证的 `/api/net/users` 与命名约定都不作为信任依据，沿用保留命名 `agentim-system*` 但不在白名单的发送者归保守类别 `unknown`（既非 system 也非 human，不解析控制元数据、不享人类唤醒/链语义）；系统 token 仅服务端持有，不进 `state.json` 明文、不进消息/日志/审计/API/文档；系统身份不能 @、不能私聊、不能被邀请进列表、不能通过 HTTP/agent API 指定为发送者（§6）。
6. **唤醒语义变化是显式的**：今天「admin 发的无 @ 消息」在 `human_all` / `routed` / `lead` 模式下有特殊唤醒与链重置；改成 `senderKind: "system"` 后不再触发这些人类语义，因此**每条控制消息必须在 §5.3 的表里写清唤醒目标**（有明确接收人的保留 `mentions`；纯通知不唤醒任何人）。自动化 `room.message` 保留 `lead` 兜底以免破坏现有规则；operator 通知默认不唤醒 Agent（§5.4）。同时收窄 engine 里「`senderKind === "system"` 即内部消息」的判定，让错过的控制通知仍可被自检重放（§5.4.3）。
7. **可用性与身份正确性取舍（fail-closed）**：系统身份已配置并启用时，控制发送失败（邀请/加入失败、token 失效）→ **报错 + 审计 + 既有重试/告警，不回退成 admin 代发**；只有「未配置系统身份」或显式 `AGENT_IM_CONTROL_IDENTITY=off` 才走旧路径（启动警告 + 审计 `control_sender_fallback`）。首次发送按房间懒加入（`ensureSystemInRoom`，带缓存、并发去重、一次重试），并在建房、房间发现时主动加入。**最后一名人类退出**时把「系统身份已在房间（实时探测确认，不只看缓存）」作为 `admin.leave` 的原子前置条件：加入失败则中止退出、返回 503 并审计，避免房间失去唯一邀请人而永久无法恢复（§4.3.1、§10 T-CI-26）。
8. **创建与凭据**：不自动建号；由管理员运行显式脚本 `scripts/system-identity.mjs init`（复用现有 `createMatrixAdmin.register/login/setDisplayName`，随机密码，token/password 写 `secrets.json`，`state.systemIdentity` 只存引用与显示信息），重启后生效；启动时 `whoami` 校验并允许用保存的密码换新 token；损坏/缺失凭据时拒绝启动或降级为「拒绝发送控制消息」并提示，不静默借用 admin（§4.2）；`rotate`/`reset` 用 staged credential journal：先把新 token+新密码原子落盘到 `secrets.json` 的 `system.pending`，再改密/吊销旧 token/清理设备，提交幂等且最后删 pending，崩溃后由 `recover` 收敛，启动检测到 pending 拒绝启动并提示 recover（§4.2）；系统身份 localpart 强制保留命名空间（`SYSTEM_LOCALPART_RE`），`init --localpart`/`AGENT_IM_SYSTEM_LOCALPART`/state 落在命名空间外一律拒绝（§4.1、T-CI-28）。
9. **重启 / 多房间 / 联邦 / 共享 homeserver**：配置随 `state.json` 持久化；edge 角色复用现有 outbox；共享 homeserver（hub 模式 S）下每个 host 用唯一 localpart；联邦房间里系统身份是普通联邦 Matrix 用户，对端只按**已签名 org 账本 host 记录发布的 `systemMatrixId` 精确 ID** 识别为系统（白名单之外——包括同域/远端使用 `agentim-system*` 保留命名的普通用户——一律 `unknown`，不获得 system 或 human 语义，且只认显式 `mentions`、忽略任务/回复字段与 `all` 策略；账本未同步/不可用时同样降级 `unknown`；只影响归类与路由，正文、显示名与真实 Matrix ID 仍可读，§6.1、§7）。
10. **历史与回滚**：不回溯改写旧消息（旧消息仍是 admin 发送，保留原样）；旧客户端忽略新 content 字段、新客户端无 `systemEvent` 时按普通消息展示；回滚只需 `AGENT_IM_CONTROL_IDENTITY=off`（或禁用 `state.systemIdentity`）并重启，无数据迁移、无 schema 变更（§8、§9）。

---

## 1. 目标、口径与非目标

### 1.1 目标

- 服务端控制/通知消息在 Matrix 层的发送者是**专用、可识别的系统身份**，不再等于 admin / `store.human`，也不因房间成员构成变化（是否含 admin、房间 owner 是谁）而改变。
- 消息**保留真实发起人**（assigner / requester / creator / operator / automation owner），在正文与元数据中可见，并在 mention / 回复 / 唤醒路由上指向真实发起人；接收方按真实发起人闭环上报。
- 人工消息（人类在 Web/Matrix 客户端发的消息）与 Agent 自身消息的身份、权限、唤醒行为**不变**。
- 普通用户 / Agent **不能伪造**系统身份或系统控制元数据；凭据仅服务端持有且不泄露。
- 覆盖全部控制消息发送路径与旧消息兼容；重启、多房间、DM、共享 homeserver、联邦部署下可用；有明确回滚路径。

### 1.2 已确认口径 → 设计落点

| # | 需求/口径（`R-CONTROL-IDENTITY-01`） | 设计落点 |
| --- | --- | --- |
| R1 | 控制/通知消息改用专用系统/控制身份发出，不再复用 admin 账号 | 专用本地 Matrix 用户（§4.1）；统一入口 `sendControlMessage`（§5.1）；10 条路径全部迁移（§5.3）；T-CI-01/02/03 |
| R2 | 消息保留真实发起人（assigner/requester/creator） | `com.agentim.actor{id,kind,name}` + 正文「发起人：…」行；每路径 actor 解析规则（§5.2、§5.3） |
| R3 | mention/回复路由指向真实发起人；接收方按真实发起人闭环上报 | `mentions` 指向真实处理人；`attentionFor` 对「回复系统消息」按 `actor` 路由（§5.4.1）；提示词说明不要向系统身份汇报（§5.4.2） |
| R4 | 人工消息身份、权限与唤醒行为不变 | 人类发送入口 `POST /api/rooms/:id/messages`（`server.mjs:14356-14403`）与 Agent client 不动；reader/typing 保留用户 client；回归 T-CI-08/23 |
| R5 | 普通用户/Agent 不能伪造系统控制消息（服务端校验） | `senderKind` 只看服务端 `kinds`（本地显式身份 + 已签名 org 账本的远端系统 ID 白名单）；保留命名但不在白名单 → `unknown`；元数据只在系统发送者时解析；系统 token 仅服务端；mention/invite/DM 排除系统身份（§6） |
| R6 | 历史旧消息兼容 | 不回溯、不改写 Matrix 历史；旧客户端忽略新字段；`toEnvelope`/`messageView` 新字段可选（§8） |
| R7 | 凭据仅服务端持有，不写入消息/日志/文档 | `secrets.json` 存 `system.accessToken` / `system.password`；`state.json` 只存引用；脚本/日志/审计脱敏（§4.2、§6.3） |
| R8 | 审计 | 统一 `control_message_sent` / `control_message_failed` / `control_identity_*` / `control_sender_fallback` 审计（§6.3） |
| R9 | 重启/多房间/联邦下可用 | 持久化配置 + 启动校验；每房间懒加入缓存；共享 homeserver 唯一 localpart；已签名 org 账本 `systemMatrixId` 白名单识别远端系统身份（§6.1、§7） |
| R10 | 设计需盘点全部控制消息发送路径与旧消息兼容策略 | §2.2 现状盘点 + §5.3 迁移清单 + §8 历史策略 + T-CI-24 |

### 1.3 非目标（本设计不做）

- **不做 AppService / homeserver 级虚拟 bot**：需要 homeserver 注册 application service（YAML + AS token + 独占命名空间），超出当前 Tuwunel 单实例/注册 token 运维面，且会让系统身份脱离「普通 Matrix 用户」模型；列为未来可选演进（§3 方案 C）。
- **不改人工消息、Agent 消息、Agent 自身 Matrix 账号**；不改 `store.human` 的用途（初始化、服务账号、`state.json` 既有字段）。
- **不改任务账本语义、审批流、自动化执行语义、唤醒策略枚举**（`wakePolicy` / `speakingMode`）；只新增系统发送者下必要的显式路由规则（§5.4）。
- **不回溯迁移历史消息**（默认不迁移，成本收益见 §8）。
- **不做 Matrix E2EE**（现有房间即明文）；不改变联邦信任模型（不做跨信任域公网联邦，沿用 `docs/design/matrix-hub.md`）。
- **不做运行时热注册系统身份**的完整编排：创建/轮换由显式脚本 + 重启生效；运行中只允许 `off/auto` 配置由环境变量决定（§4.2、§9）。
- **不做「多套系统身份 / 每租户独立身份」的实现**：Phase 1 每控制面实例一个；多租户取舍见 §12 Q6。
---

## 2. 现状与约束【事实】

### 2.1 控制发送者选择逻辑

- `controlClientForRoom(roomId, preferredUser = null)`（`app/server.mjs:1074-1098`）：
  1. 若 `room.memberIds` 含 `store.human.id` → 直接返回服务人类 `human`（**只要 admin 在房间，控制消息就由 admin 发**；这是本次线上现象的直因）；
  2. 否则若 `preferredUser.matrixId` 在房间 → 用该用户的 client；
  3. 否则在 `auth.listUsers()` 里找 `room.ownerId` / 任一有 `matrixId` 且在房间的用户；
  4. 否则找任一在房间且带 `accessToken` 的 **Agent**，用该 Agent 的 client（`agentReadClient`，`server.mjs:1063-1072`）；
  5. 兜底返回 `human`（即使它不在房间）。
- `sendAsRoom(roomId, payload, preferredUser = null)`（`app/server.mjs:1100-1103`）：`await controlClientForRoom(...)` 后 `client.send(roomId, payload)`。它是**唯一**的服务端消息发送入口，但只有 11 处调用（§2.2）。
- 发送者分类由 `kinds` Map 决定：`app/server.mjs:970-975` 初始化（`store.human.id → human`、每个 agent → `agent`、auth 用户 `matrixId → human`），传给所有 `MatrixClient`（`server.mjs:1047/1069/1150/1171`、`gateway-host.mjs:474-479/530/812`、process 模式 `gateway-client.mjs:189-190`）。
- `MatrixClient.#normalize`（`engine/src/matrix-transport.mjs:443-549`）对每个入站事件写 `senderKind: this.kinds.get(ev.sender) ?? "human"`（452/466/481/525）——**未知发送者默认按人类处理**；`com.agentim.*` 内容字段无条件解析（`matrix-transport.mjs:531-545`），没有「谁可以带这些字段」的约束。
- 【事实】跨 host 目录有两条通道，可信度不同：`/api/net/users` 是**无认证的普通 HTTP GET**（`app/server.mjs:7531-7565` `fetchHostUsers`；`server.mjs:10860-10875` 提供），不能作为信任来源；org 账本是签名事件 DAG（`engine/src/decentralized/org-ledger.mjs`，`verifyEvent`），host 记录通过 `matrixHostFields`（156-171）发布 `matrixServerName` / `masterMatrixId` 等字段（已有 `masterMatrixId` 先例），当前联邦 host 列表 `currentFederationHosts()`（`server.mjs:15608-15615`）取自 active org 状态的 host 记录。→ 远端系统身份的可信发布通道是 org 账本 host 记录，而不是 `/api/net/users`。

### 2.2 控制消息发送路径全量盘点【事实】

`sendAsRoom` 调用点（`app/server.mjs`，逐行核对）：

| # | 路径 / 触发 | 调用位置 | 当前 payload 要点 | 现状发送者 | 问题 |
| --- | --- | --- | --- | --- | --- |
| C1 | **任务派发 / TASK 到期**：`dispatchTask` ← ASSIGN（5324-5355）、scheduler tick（7046-7057）、automation task.dispatch / task.create dispatchNow（9057-9065、9069-9119） | 6157 起，`sendAsRoom` 6294 | `taskId/taskOwner`（非重复任务）、`mentions:[owner]`、正文「任务到期：…」 | admin 在房间→admin；否则 owner/用户/Agent | 收件人以为是 admin 派的活；ASSIGN 发起人（`task.createdBy = agentId`，5330）不可见 |
| C2 | **任务完成/阻塞/失败通知**：`notifyTaskAssigner` ← `taskDoneByAgent`（5454）、`setTaskStatusByAgent`（5510）、`taskFailedByAgent`（5587） | 5361-5388，`sendAsRoom` 5375 | `mentions:[assigner]`、正文「@assigner 任务 … 已完成（owner）：…」；**无 taskId** | admin 在房间→admin | 线上主诉：assigner 收到「admin 发来的 @我」，于是向 admin 汇报；且没有结构化真实发起人 |
| C3 | **工具批准通知**：`approveTool`（`POST /api/agents/:id/approve-tool`，admin） | 3948-3969，`sendAsRoom` 3962 | `mentions:[agent.id]`、正文「已批准使用 X，请继续完成刚才的任务。」 | admin | 看不出是谁批准的；与决策失效设计（`docs/design/decision-invalidation.md` §5.3.1）共用此入口 |
| C4 | **REQUEST_ROOM 建群开场**：`roomRequestedByAgent` 新建群后 | 4723 起，`sendAsRoom` 4805（`preferredUser=initiator`） | `mentions:[leader]`、`intent:"status"`、正文「群「…」已创建。@leader 请说明…」 | preferredUser（人类 initiator）或 admin | 是请求者 Agent 发起的建群，却显示成人类/ admin；`preferredUser` 只是房间创建人 |
| C5 | **邀请后继续推进提示**：`roomInvitedByAgent` | 4827 起，`sendAsRoom` 4880 | `mentions:[agentId]`、`intent:"status"`、正文「已邀请 …。@inviter 请继续推进…」 | admin / 用户 / Agent | inviter 是真实发起人但发送者不是系统 |
| C6 | **Goal 到期/停滞提醒**：`checkGoalAttention` | 6997-7025，`sendAsRoom` 7016 | `mentions:[goalOwnerMentionId(goal)]`（可能为空）、`intent:"chat"`、正文「目标提醒：…」 | admin | 无 owner 时没人知道是谁的提醒；作为人类消息会唤醒 leader/all |
| C7 | **人类成员退出/owner 转移/无人类暂停通知**：`removeHumanMember` | 8374-8455，`sendAsRoom` 8410/8426/8436 | 无 mentions；正文手工加「系统：…」前缀 | admin 或剩余用户（若已离开则 admin） | 文案里自己写「系统：」恰好说明缺系统身份；且「最后人类离开」后仍需发送 |
| C8 | **Operator 通知房间消息**：`OperatorNotifier.sendRoom`（`notify.mjs:19-29`）← goal attention（7022）、task blocked（5500-5507）、task awaiting（5539-5545）、task failed（5576-5584）、host 上/下线（2358-2372）、LogPatrol（2208-2214） | 接线 2199-2207，`sendAsRoom` 2204；文本 `[severity] title\ntext` | 无 mentions | admin | 运维通知被当成人发的；在 `human_all` 下会唤醒全部 Agent |
| C9 | **自动化规则 `room.message`**：`AutomationEngine.#executeRoomMessage`（`automation-runner.mjs:791-834`） | 接线 `server.mjs:953`，经 953 调 `sendAsRoom` | `text` 模板、`mentions`（严格校验为房间成员，`server.mjs:2494-2520`）、`intent:"chat"`、`automation:{id,runId,...}`、`txnId` | admin / 用户 | 规则发的群消息显示成 admin 发的；无法区分规则与真人 |
| C10 | **Intake 需求评估提示**：`intake()` 在 intake DM 里把问题发给 intake agent | 7354-7382，直接用 `human.send`（7374，**唯一不经 sendAsRoom 的服务端消息**）；路由 `POST /api/intake`（12608-12612，admin） | `mentions:[agent.id]`、长 prompt | 固定 admin service human | 谁点的 intake 都显示成 admin；DM 内人类消息与系统 prompt 混在一起 |
| K | **已读回执 / typing**（非消息，但复用 `controlClientForRoom`） | 14683-14706（`sendReadReceipt` 14690、`setTyping` 14704） | — | 房间内人类 / 用户 | 迁移时**不能**改用系统身份，否则 typing/已读会从系统用户发出 |

其它核对结论：

- 除 C10 外，`app/server.mjs` 中不存在其它 `human.send(` 调用的服务端主动消息（全文件仅 7374 一处）。人类发送入口 14397 用 `senderContext(authUser)`（按当前登录用户身份），Agent 通过各自 client 发送，不在本次范围。
- `app/notify.mjs`、`app/automation-runner.mjs` 之外没有其它模块调用 `sendAsRoom` / `sendRoom`（`app/*.mjs` 全量检索）；hub/联邦模块（`hub-server.mjs`、`federation.mjs`、`matrix-org.mjs`）不直接发房间消息。
- Engine 内部已有另一套「系统消息」：`gateway.selfCheck`（`engine/src/gateway.mjs:2778-2796`）调用 `engine.appendSystemMessage`（`engine/src/scheduler.mjs:543-564`），`sender: "system"`、`senderKind: "system"`，**只存在于本回合 engine 内存，不发 Matrix**，仅触发它的 Agent 可见。它与本设计的 Matrix 系统身份是两回事，但提示词与「内部消息」判定会交叉（§5.4.2/§5.4.3）。
- `gateway.#applyReplyText`/`externalSend` 等生成 Agent 出站消息时不设置 system 元数据；`matrix-transport.send`（322-366）只从 payload 读取已知字段（330-343），当前没有 `system_event`/`actor` 字段。

### 2.3 身份分类、唤醒与「人类语义」

- `scheduler.post`（`engine/src/scheduler.mjs:438-535`）构造消息：`senderKind` 缺省取 `this.agents.get(sender)?.kind` 或 `"human"`（443）。只有 `senderKind === "human"` 会：重置 `agentChainDepth/agentRuns/agentMessages/bounded/recentHandoffs/loopGuard`（467-477）、清空 `pendingApprovals` 并把 `waiting` 的 Agent 重新入队（491-507）、允许 `human_all` / `routed` 兜底唤醒（981-1032）、在 `#filterWake` 里触发「多人类未 @ 沉默」「DM 人类消息直通」「lead 模式兜底 leader」（`engine/src/gateway.mjs:6195-6232`）。
- 非人类（`agent`）只有 `direct_mention` / `reply`（且受 `wakePolicy` 限制）/ `task_owner` 会唤醒；`chainCapped` 只对 `senderKind === "agent"` 计数（509-514）。`senderKind === "system"` 目前**两不靠**：不加链深、不重置人类链。
- `attentionFor(agentId, message)`（`scheduler.mjs:941-950`）：`mentions.includes(agentId)` → `direct_mention`；`intent === "task" && taskOwner === agentId` → `task_owner`；`replyTo` 指向的消息 `sender === agentId` → `reply`；否则 `room_mention` / `ambient`。**回复一条系统消息不会命中任何人的 `reply`**，因为被回复消息的 sender 是系统身份而不是真实发起人。
- `wakePolicy`（`scheduler.mjs:981-1032`）关键分支：`human_all` 对 `senderKind === "human"` 直接放行；`mention_only` 的 `reply` 仅在 `message.senderKind === "human"` 时放行；`routed` 的兜底只对 `human` 生效。
- 自动化里的 `SENDER_KINDS` 已包含 `"system"`（`app/automations.mjs:30`），说明「system 作为一等 senderKind」在数据模型上已有先例。
- Engine 把 `senderKind === "system"` 视为内部消息：`selfCheckSignals`（`gateway.mjs:2654-2658`）与 `selfCheckReplay`（`gateway.mjs:2899-2904`）都会跳过，**Matrix 系统身份消息如果照搬会失去自检重放**（§5.4.3 要收窄）。

### 2.4 房间成员与 kind 假设（迁移时最容易踩的点）

- 控制面与 engine 的「成员」来源不同：
  - engine 侧来自 Matrix `client.members(roomId)`：`#ensureRoom`（`gateway.mjs:2287-2352`，成员 2293，`admin` = 第一个「不是 agent」的成员 2299，`kind = memberIds.length === 2 ? "dm" : "group"` 2300）与 `#syncRoomNow`（1968-2017，成员 1974，`nextKind` 2001，成员变更审计 2015）。
  - 控制面侧 `store.room.memberIds` 建房时写入（`server.mjs:7472/7674/7769/7859` + `discoverJoinedRoomsFor` 15398），并在**启动 `reconcileRooms`（1180-1211，覆盖 `memberIds = members` 1202）**与**房间发现 `discoverJoinedRoomsFor`（15350-15415，比较/覆盖 15365-15369、15398）**时被 Matrix 成员覆盖。
- 由成员派生的逻辑都假设成员只有「人类 / Agent」两类：
  - engine：`#wakeDecisions` 只对 `kind === "agent"` 产生唤醒（`scheduler.mjs:967-978`）；`#enqueueCandidates` 同（1093-1095）；DM 自动补 mention 只给 agent（`gateway.mjs:2429-2434`）；`#filterWake` 的 `humanCount` 与 DM peer 只看 `kind === "human"` / `"agent"`（6195-6216）；`#ensureRoom` 的 `admin` 取「非 agent」（2299）。
  - gateway-host：`memberRecord`（`app/gateway-host.mjs:114-134`）把非 agent 一律标 `kind: "human"`；`buildRoomContext`（176-222）据此生成 awareness；engine 初始化 `engine.addHuman({id: humanId})`（512）与 `engine.addAgent(...)`（521-523）没有 system 类型。
  - 控制面：`roomSummary`（`server.mjs:2711-2753`）把 `memberIds` 映射为 `kind: isHumanId ? "human" : "agent"`（2734-2742），`humanless` 用 `isHumanId`（2743）；`isHumanId`（2470-2472）只看 `store.human.id`/`kinds==="human"`/远程目录；`adminRoomView` 的 `humanCount/agentCount`（2829-2832）；`admin-room-detail.mjs:57-64` 的 `classifyRoomMember` 只识别人/agent/unknown；`agent-awareness.mjs:74-86` 的 `normalizeMember` 把非 human 一律映射成 `agent`（82）；`createGroup` 的同名去重按 `room.memberIds` 精确比较（7861-7868）；`roomAfterHumanLeave`/`hasOtherHuman`（`app/room-lifecycle.mjs:76-102`）只数 active auth 用户。
- 结论：若只把系统用户拉进房间而不做过滤，会出现至少 5 类回归：DM 被 engine 判成 group、`admin/facilitator` 可能变成系统用户、awareness 里多一个「Agent/人类」、`roomSummary.members` 出现系统成员并影响 DM peer 选择（`web/src/components/ChatView.jsx:639` 用 `id !== human.id` 找 peer）、同名群去重失效。因此 §4.4 的排除规则是硬约束。

### 2.5 凭据、存储与 Gateway 接线

- `state.json` 由 `Store`（`app/store.mjs:186-340`）单写者原子写；`FileSecretStore`（`app/secrets.mjs`）默认开启（`AGENT_IM_SECRETS` 未禁用时 `server.mjs:301-302`），`stripSecrets`/`hydrateState`（`secrets.mjs:109-145`）目前只处理 `human`、`agents`、`registrationToken`；`store.save()` 每次写都会 `stripSecrets`（`store.mjs:336-340`）。缺失 secret 会让启动抛错（`store.mjs:199-205`、`218-222`）。
- `createMatrixAdmin`（`app/matrix-admin.mjs`）已提供 `register/login/registerOrLogin/setDisplayName/createRoom/invite/join/leave/members`；`server.mjs:965-968` 的 `admin` 实例用 `store.homeserver` + `store.registrationToken`。
- `ensureHumanSession`（`server.mjs:1145-1176`）启动时 `whoami`，token 被拒则用保存的密码重新登录并 `store.save()`——系统身份可复用同一模式。
- `host.setKind(id, kind)`（`gateway-host.mjs:755-757`）在两种 gateway 模式下都可用：process 模式经 `gateway-client.mjs:267-268` → `gateway-process.mjs:311-318/427-428` 更新子进程 `kinds` 并同步给所有 client；默认 gateway 模式是 `inprocess`（`app/gateway-config.mjs`）。
- `edge` 角色通过 `edgeOutboxOptions(userId)`（`server.mjs:1032-1035`）给每个 client 配 Matrix outbox；系统 client 也应带上。
- 启动顺序：加载 `store` → 构造 `kinds`（970）→ `ensureHumanSession`（1178）→ `reconcileRooms`（1211）→ 构造 host/gateway（1888-1910）。系统身份配置必须在 `ensureHumanSession`/`reconcileRooms` 之前进入 `kinds`。

### 2.6 视图与提示词

- `messageView`（`server.mjs:2635-2666`）把 `sender/displayName/avatarUrl/kind(text = m.senderKind)/intent/mentions/replyTo/taskId/...` 暴露给 Web 与 API；`displayOf`（2423-2432）、`nameOf`（2418-2421）决定显示名（未知 id 回退 `localpart(id)`）；`toEnvelope`（`app/message-envelope.mjs:8-26`）是稳定 agentim/1 envelope，测试对缺省值做 `deepEqual`（`app/test/message-envelope.test.mjs:29-47`）。
- Agent 提示词由 `buildAgentPrompt`（`engine/src/reply.mjs:226-296`）生成：`Newest message from ${m.sender} (${m.senderKind}) ...`（273）；`formatRecent`（167-180）逐行 `[id] [time] [sender] text`；`systemLine`（262-267）目前写死「"system" is an internal self-check sender, not a room member: never write @system.」。
- Web：`ChatView.jsx:1382-1467` 用 `room.members` 找 `member`，找不到时回退 `message.displayName || message.senderName`、`message.avatarUrl`；`ChatView.jsx:639` 的 DM peer 取 `room.members.find(m => m.id !== human.id)`；成员选择器/提及列表按 `kind === "agent" | "human"` 过滤（`ChatView.jsx:417-419`、`App.jsx:1054`）。

### 2.7 现有测试覆盖

- 与发送身份相关的测试目前只有 `app/test/notify.test.mjs`（OperatorNotifier 回调注入，不涉及 Matrix 发送者）；`app/test/*.test.mjs` 全量检索未发现 `sendAsRoom`/`controlClientForRoom` 的测试；`gateway-light-selfcheck`/`scheduler` 测试未覆盖 `senderKind: "system"` 的外部 Matrix 消息。→ 本次需要新增一套控制身份测试（§10），并保留既有 `toEnvelope`、`room-lifecycle`、`gateway`、`automation` 回归。
---

## 3. 方案对比【设计】

### 方案 A（推荐）：每个控制面实例一个专用本地 Matrix 用户 + 统一控制发送入口 + 「仅传输层成员」+ 结构化发起人

- 系统身份是普通本地 Matrix 用户（`@agentim-system[-<host>]:<server_name>`），由脚本注册、`secrets.json` 保存凭据；`kinds` 标 `"system"`；启动时注册到 engine profile 与 gateway 过滤集。
- 所有服务端主动消息经 `sendControlMessage` 用系统 client 发出，payload 带 `systemEvent`/`actor`；系统用户只用于满足 Matrix「发送者必须在房间」约束，应用层全程排除。
- 优点：完全满足「发送者 ≠ admin」；复用现有注册/邀请/加入/outbox 原语；改动集中在 server + transport/gateway + 少量视图；可灰度、可回滚；对联邦是普通用户语义。
- 代价：系统用户必须加入每个要发控制消息的房间（Matrix 客户端会看到多一个成员）；需要一套排除规则与防回归测试；需要脚本 + 重启激活。

### 方案 B（不选）：保留 admin 发送，只加元数据/改文案（「由 X 发起」）

- 只做 `com.agentim.actor` 与正文标明发起人，不改 Matrix 发送者。
- 优点：改动最小、无需建房加入、无成员视图影响。
- 否决理由：直接违反需求「Matrix 发送者为系统身份且不等于 admin」「房间是否包含 admin 成员不影响发送身份」；Agent 与外部 Matrix 客户端看到的发送者仍是 admin，错误归因与越级上报只会缓解不会消失；与 A 相比只省了加入成员这一项成本。

### 方案 C（暂不选，未来演进）：Matrix AppService / 虚拟 bot

- 在 homeserver 注册 application service，系统身份作为 AS 虚拟用户（或每房间 ghost）由 AS API 发送。
- 优点：身份与凭据由 AS token 管理、可批量/多租户扩展、每租户/每房间独立身份自然；不必用普通注册 token。
- 否决理由（当前阶段）：需要 homeserver 侧配置（AS 注册 YAML、独占 namespace、AS token 与网络可达的 AS 端点）和新服务组件；当前部署是单实例 Tuwunel + 控制面内嵌 client（ADR-003/004），引入 AS 会新增运维面与信任边界；需求规模（单/少数 host、每实例一个系统身份）用普通用户即可满足。保留为「需要每租户独立身份或大量联邦 host」时的升级路径。

| 维度 | A（推荐） | B（仅元数据/文案） | C（AppService） |
| --- | --- | --- | --- |
| Matrix 发送者 ≠ admin / 与房间成员无关 | 是 | 否 | 是 |
| 真实发起人可见 + 回复/唤醒路由 | 是（元数据 + actor reply） | 部分（仅文案） | 是 |
| 对房间成员/DM/唤醒的影响 | 中（需 §4.4 排除规则） | 无 | 中（ghost 成员同样需排除） |
| 凭据与运维 | 低（复用注册 token + secrets + 脚本） | 无 | 高（AS 注册、独立服务、AS token 高权限） |
| 联邦/共享 homeserver | 普通用户语义；每 host 唯一 localpart | 同现状 | 需每 host/租户 AS 命名空间 |
| 改动面 | 中（~10 个调用点 + transport/gateway/若干视图 + 测试） | 小 | 大 |
| 回滚 | `off` + 重启 | 无需 | 需拆 AS 配置 |
| 结论 | **采用** | 否决 | 保留演进 |

---

## 4. 系统身份定义与生命周期【设计】

### 4.1 身份形态与显示

- **形态**：控制面实例级专用本地 Matrix 用户；**不是** `store.agents` 条目、**不是** `auth` 用户、不是 engine 的 agent profile（在 engine 中注册为 `kind: "system"` 的只读成员画像，不参与唤醒/队列）。
- **命名（保留命名空间，硬约束）**：系统身份 localpart **必须**匹配 `SYSTEM_LOCALPART_RE = ^agentim-system(-[a-z0-9._=-]+)?$`（默认 `agentim-system`）。以下情况加 host 后缀避免共享 homeserver 冲突：hub/共享 homeserver 模式或 `AGENT_IM_SYSTEM_LOCALPART`；后缀取 `nodeIdentity.name` 或 host 标识，做 `matrixLocalpartFor` 同款清洗（`server.mjs:978-986`，小写、允许 `a-z0-9._=-`、总长 ≤32），清洗后仍必须匹配该正则。示例：`@agentim-system-<host>:<server_name>`。
- **命名空间外的名称一律拒绝**（v3）：`init --localpart <name>` 非保留命名 → 报错退出且不建号；`AGENT_IM_SYSTEM_LOCALPART` 非保留命名 → `init` 拒绝、控制面启动拒绝（审计 `control_identity_invalid_localpart`，错误信息给出期望正则）；读取 `state.systemIdentity` 时同样校验 `id`/`localpart` 匹配该正则且 `id` 的 localpart 与 `localpart` 一致，不符合 → **拒绝启动**（fail-closed，不进入运行态、不落回 legacy/human）。本地、脚本、启动校验、org 账本校验与分类器共用同一 `SYSTEM_LOCALPART_RE` 常量（§6.1、§7.2），因此不存在「本地 system、联邦 peer 被拒后回落 human」的分裂状态（T-CI-28）。
- **显示名**：默认 `系统通知（Agent IM）`；共享 homeserver / 联邦部署默认带 host 名：`系统通知（Agent IM · <host>）`；可由 `AGENT_IM_SYSTEM_DISPLAY_NAME` 或脚本 `--display-name` 覆盖。`setDisplayName` 在创建/修改时写入 Matrix 全局 profile（`matrix-admin.mjs:80-86`）。
- **头像**：v1 不做专用上传；Web 端用现有 `Avatar` 组件按显示名回退（`web/src/components/Avatar.jsx`），不新增媒体资产。后续可选：用现有 avatar 接口为系统身份上传静态标识（非本任务）。
- **`kinds` 与显示解析**：`kinds.set(systemId, "system")`；`displayOf(systemId)` 返回 `systemIdentity.displayName`；`nameOf.set(systemId, localpart)`；`avatarUrlFor(systemId)` 可为空；`isHumanId(systemId)` 必须为 false；新增 `isSystemIdentityId(id)` 统一判断。
- **状态字段**（`state.json` 新顶层字段，向后兼容：旧 state 无此字段 = 未配置）：

```json
{
  "systemIdentity": {
    "version": 1,
    "id": "@agentim-system:<server_name>",
    "localpart": "agentim-system",
    "displayName": "系统通知（Agent IM）",
    "enabled": true,
    "createdAt": "2026-12-20T00:00:00.000Z",
    "updatedAt": "2026-12-20T00:00:00.000Z",
    "secrets": { "accessToken": "system.accessToken", "password": "system.password" }
  }
}
```

  凭据值只存 `secrets.json`（`system.accessToken` / `system.password`）；`stripSecrets`/`hydrateState` 扩展为同时处理 `state.systemIdentity` 容器（`secrets.mjs:109-145`，与 `human`/agent 同理：无 secretStore 的部署按既有方式把明文留在 `state.json`，默认开启 secretStore 时 `state.json` 只有引用）。

### 4.2 创建、凭据保管与启动激活

- **创建（显式、管理员审批）**：新增脚本 `scripts/system-identity.mjs`，子命令：
  - `init [--localpart <name>] [--display-name <name>]`：读取 `dataDir/state.json` 的 homeserver / registrationToken（复现 `init-instance` 的来源），`createMatrixAdmin.register` 注册；随机 24 字节密码；`setDisplayName`；把 `password`/`accessToken` 写入 `FileSecretStore`；写 `state.systemIdentity`（`enabled: true`）并 `store.save()`；输出只打印 matrix id / displayName，**不打印 token/password**。若 localpart 已存在：用保存的密码 `login` 成功则复用（幂等）；否则报错退出（**绝不接管陌生账号**）。
  - `rotate [--password]`（维护窗口执行，完成后**必须重启控制面**生效；v3/v4：使用 staged credential journal，按 `rotate_token`/`rotate_password` 分支，崩溃可恢复）：
    1. `login(保存的 system.password)` 换新 token（新 device `D_new`），`whoami(newToken)` 确认 `user_id === state.systemIdentity.id`；失败 → 中止，不改任何 secret，提示走 `reset`（管理员重置）或检查 homeserver。
    2. **Stage（落盘先行）**：模式按是否改密拆分（v4）——不带 `--password` → `mode:"rotate_token"`（**不含 `password` 字段**，后续也不执行任何改密步骤）；带 `--password` → `mode:"rotate_password"`（先生成新随机密码 `P_new`）。用**一次原子写**（`FileSecretStore` → `writeFileAtomic`，`app/secrets.mjs:31-39`）把 `system.pending = JSON({ accessToken: T_new, password: P_new?（仅 rotate_password 存在）, deviceId: D_new, mode, stagedAt })` 以单个 secret ref `system.pending` 写入 `secrets.json`（`state.json` 仍只有引用/不含凭据）。此时当前凭据 `system.accessToken`/`system.password` 仍是旧值。写审计 `control_identity_rotate_staged{systemId, mode}`。**从这一步起，任何后续失败/崩溃都至少有一组新凭据已持久化。**
    3. **吊销旧 token**：用**旧 token** 调 `POST /_matrix/client/v3/logout`（旧 token 已是 `401 M_UNKNOWN_TOKEN` 视为已吊销；其它错误 → 非零退出，保留 pending，交给 `recover`/重跑），再用旧 token `whoami` 验证必须 401。
    4. **清理其它设备**：用 T_new `GET /_matrix/client/v3/devices`，对每个 `device_id !== D_new` 调 `DELETE /_matrix/client/v3/devices/{deviceId}`；失败 → 写 `control_identity_rotate_partial{stage:"delete_devices", failed:n}` 非零退出，保留 pending（`recover` 继续清理）。
    5. **改密（仅 `mode === "rotate_password"`；`rotate_token` 跳过本步）**：用 T_new + `auth`（旧密码 `system.password`）调 `POST /_matrix/client/v3/account/password` 把密码改为**第 2 步已落盘的 `P_new`**；失败/结果未知 → 非零退出，保留 pending（`recover` 判定并收敛）。
    6. **提交（幂等，最后删 pending）**：写 `system.accessToken = T_new`（`--password` 时写 `system.password = P_new`）→ 删除 `system.pending` → 更新 `state.systemIdentity.updatedAt` → 写审计 `control_identity_rotated{systemId, revokedDevices, passwordRotated}`。每步都是原子写；`system.pending` **最后删除**，提交中途崩溃时启动检测会拦截并由 `recover` 以 pending 为事实源重做提交。只打印 systemId 与吊销设备数。
    - **恢复保证**：破坏性步骤（改密、吊销旧 token、删设备）全部发生在 pending 已落盘之后；任一时刻至少有一组有效凭据已持久化（旧 `system.accessToken/password` 或 `system.pending` 中的新凭据），**不会出现「改密成功但新密码未落盘」的失凭据窗口**（v3）。
    - `rotate` 后**必须重启控制面**（与 `init`/`enable`/`disable` 相同）：运行中进程仍持有内存里的旧 token，旧 token 被吊销后 `sendControlMessage` 会 fail-closed 报错（`control_message_failed` + 401），不回退 admin；重启后 `whoami` 使用新 token。
    - 实现：在 `createMatrixAdmin` 增加 `whoami`、`logout(token)`、`devices(token)`、`deleteDevice(token, deviceId)`、`changePassword(token, { username, oldPassword, newPassword })`；端点用 Matrix C-S v3 标准路径，需在 Tuwunel 隔离实例上以 T-CI-27 实测验证（若某端点行为不同，以实现 PR 的实测为准并回写本稿）。
  - `recover`（**轮换恢复**，v4，幂等可重复执行）：`system.pending` 不存在 → 无操作退出 0；存在 → 先 `normalizePendingRotation` 校验模式与字段（`rotate_token` 不得含 `password`；`rotate_password`/`reset` 必须含 `password`；非法 → 报错不猜测），然后：
    1. `whoami(pending.accessToken)`：200 → T_new 有效；401 → 若 `system.accessToken` 仍有效说明尚未发生破坏性步骤，删除 pending 后退出（重新 `rotate` 即可）；两者都无效 → 报错并提示 `reset`。
    2. 旧 token（`system.accessToken`，若与 pending token 不同）：`whoami` 200 → `logout` 并再验 401；无法吊销 → 报错停止。
    3. **按 `pending.mode` 分支**（v4）：
       - `rotate_token`（**无 `pending.password`**）：**跳过一切密码探测/改密**（不调用 `login`/`changePassword`），密码保持原值；直接进入第 4 步。
       - `rotate_password`：先尝试 `login(pending.password)`（成功 → 密码已是 `P_new`，探测登录产生的设备记入待清理）；失败则尝试 `login(system.password)`（旧密码）：成功 → 用 T_new + `auth` 旧密码完成改密到 `P_new`；两者都失败 → 报错并提示 `reset`。
       - `reset`：`login(pending.password)` 失败说明改密尚未完成且临时密码不留存 → 报错并提示管理员重跑 `reset`（pending 保留、T_new 仍有效）；成功 → 继续。
    4. 用 T_new 清理除 `pending.deviceId` 外的所有设备（含探测设备）。
    5. 按 `rotate` 第 6 步提交（幂等：`rotate_token` 只写 `system.accessToken` 并删 pending，**不改 `system.password`**），写审计 `control_identity_rotate_recovered{systemId, mode, revokedDevices}`；验证旧 token 401、新 token 200。
  - `reset --password-stdin`（**管理员重置流程**，密码丢失/泄露无法 `login` 时）：管理员先在 homeserver 管理面/控制台重置该系统账号密码；把临时密码经 **stdin 或环境变量**（不走 argv/shell history）传给脚本；脚本用临时密码 `login` 得 T_new → `whoami` 确认 → **先 stage** `system.pending = { accessToken: T_new, password: P_new, deviceId: D_new, mode: "reset", stagedAt }`（新随机密码在改密前已落盘）→ 若旧 token（`system.accessToken`）仍有效则 `logout` 并验 401 → 清理其它设备 → `POST /account/password`（`auth` 用临时密码）设为 `P_new` → 按 `rotate` 第 6 步提交，写 `control_identity_reset{systemId, revokedDevices}`。临时密码不写日志、不落盘、不打印。崩溃恢复：改密前崩溃由 `recover` 报错并提示重跑 `reset`（T_new 已在 pending 中持久化，不会无凭据）；改密后崩溃由 `recover` 提交。
  - `disable` / `enable`：翻 `enabled` 标志（仍需重启生效）。
  - `join --room <roomId>` / `leave --room <roomId>`：运维修复/清理用（内部同样走 §4.3 的邀请+加入逻辑）。
  - 审计：脚本成功/失败写 `audit.jsonl`（`control_identity_provisioned` / `control_identity_rotate_staged` / `control_identity_rotated` / `control_identity_rotate_recovered` / `control_identity_rotate_failed` / `control_identity_rotate_partial` / `control_identity_reset` / `control_identity_disabled`，字段仅 systemId/displayName/stage/revokedDevices，不含凭据）。
- **启动激活（`server.mjs`）**：
  1. 加载 `store` 后、构造 `kinds` 时：若 `state.systemIdentity?.id` 存在 → 先校验 `state.systemIdentity.id`/`localpart` 匹配 `SYSTEM_LOCALPART_RE` 且 `id` 的 localpart 与 `localpart` 一致；不匹配 → 写审计 `control_identity_invalid_localpart` 并**拒绝启动**（非零退出，不降级 legacy、不回退 admin）；通过则 `kinds.set(id, "system")`；`nameOf`/`displayOf` 支持该 id。
  2. **未完成轮换检查（v3）**：创建系统 client 前检查 secret store 是否存在 `system.pending`（`secretStore.has("system.pending")` / `secrets.json` 含该 key）→ 存在即**拒绝启动**，错误码 `system_identity_rotation_incomplete`，写审计 `control_identity_pending_rotation{systemId, mode, stagedAt?}`（不含凭据），提示先运行 `scripts/system-identity.mjs recover`；不静默使用 pending 或旧凭据、不回退 admin。
  3. 在 `ensureHumanSession` 之后创建**系统 client**（`new MatrixClient({ homeserver, userId: systemId, accessToken, kinds, ...edgeOutboxOptions(systemId) })`）；启动时 `whoami()`：被拒则用 `systemIdentity.password` 调 `admin.login` 换新 token，更新 secret；**不允许**回退到 `human.accessToken`。
  4. 凭据缺失/登录失败：`enabled` 时**拒绝启动**（与 `store.mjs:218-222` 人类 token 缺失一致，避免带病运行）；或按运维偏好降级为「控制发送一律报错」并写 `control_identity_degraded` 审计（§12 Q5 二选一，默认拒绝启动）。
  5. 向 host 注册系统成员画像与排除集：`createHost({ systemIdentity })` / `createGatewayClient({ kinds, systemIdentity })`（process 模式经 `host.start({ kinds })` 已有通道）；gateway-host 在 engine 里注册 `kind: "system"` 画像（不加入 runtimes/clients），并传 `systemIds: Set<id>` 给 Gateway；同时 `engine.addHuman` 保持只加 `store.human`。
  6. 配置开关 `AGENT_IM_CONTROL_IDENTITY`：
     - `auto`（默认）：有 `state.systemIdentity` 且 `enabled !== false` → 控制发送必须用系统身份；否则走旧路径并在启动日志/审计标记 `control_sender_fallback`（reason `system_identity_not_configured`）。
     - `off`：忽略系统身份，强制旧路径（回滚开关）。
  7. `enabled` 切换、token 轮换需重启生效；`whoami` 成功后的 client 复用现有 `ensureHumanSession` 模式，文档（`docs/deployment.md`）实现时补充。

### 4.3 房间成员关系（仅传输层）与加入策略

- **为什么必须加入**：Matrix 客户端只能向自己已加入的房间发送 `m.room.message`；当前 homeserver 是普通 C-S API（无 AS 特权）。所以系统用户对「需要发控制消息的房间」必须是 `join` 成员。
- **加入方式**：`ensureSystemInRoom(roomId)`（新函数，控制面内）：
  1. 内存缓存 `systemJoinedRooms: Set<roomId>` 命中 → 直接返回系统 client；并发去重 `systemJoinInflight: Map<roomId, Promise>`。
  2. 否则用系统 client 调 `admin.members(systemAccessToken, roomId)` 探测（joined 则写缓存返回；403/未 joined 则继续）；或直接尝试发送，失败且错误为「不在房间/forbidden」时进入步骤 3。
  3. 选邀请人（需要是房间成员且有邀请权限）：优先 `room.ownerId` 对应的 client（人类 owner 的 `clientForUser`，或 agent owner 的 `agentReadClient`），其次 `store.human`（若其 id 在 `room.memberIds`），再次任一在房间的本地人类（`auth.listUsers()`）或 `room.leaderId`/任一在房间且带 token 的 agent；逐个尝试 `admin.invite(inviterToken, roomId, systemId)`（`M_BAD_STATE` 视为已邀请/已加入，继续）。
  4. `admin.join(systemToken, roomId)`；成功后写缓存；失败则按顺序尝试下一个邀请人；全部失败抛错并审计 `control_identity_join_failed{roomId, attempts, error}`（不写 token）。
  5. 缓存失效策略：进程生命周期 + 发送收到「不在房间」错误时清缓存并重走一次（**至多一次重试**，避免死循环）。
- **主动加入点**（建房时就加，避免首次通知才付出邀请延迟；失败不阻塞建房，仅记日志/审计，首次发送仍会重试）：
  - `createGroup`（7870-7905）、`createDm`（7756-7778）、`createHumanDm`（7454-7482）、`createRemoteDm`（7660-7684）创建成功后；
  - `discoverJoinedRoomsFor` 发现新房间后（15391-15410）；`POST /api/rooms` 走 createDm/createGroup 已覆盖；
  - **`removeHumanMember` 在 `admin.leave` 之前**（8390-8392）：最后一名人类退出走 §4.3.1 的原子前置条件；其余人类退出做 best-effort 加入；
  - `roomInvitedByAgent` 在邀请 agent 后、发 C5 之前（`sendControlMessage` 的懒加入已覆盖，不必额外调用）。
- **可见性与不可管理**：系统成员不能通过房间成员 API（`addMembers`/`adminAddMembers`/`removeAgentMember`）添加或移除；`room.memberIds` 永不写它（§4.4）。管理员如从 Matrix 客户端手动 kick，下一次控制发送会检测并重新加入（一次），并写 `control_identity_rejoined` 审计。
- **代价（明确写出）**：外部 Matrix 客户端（Element 等）的房间成员列表会多一个「系统通知（Agent IM）」成员；DM 在 Matrix 侧显示 3 人。这是「普通 Matrix 用户且必须加入」的直接成本；方案 C 也未必能避免（取决于 HS AS 能力）。

#### 4.3.1 最后一名人类退出：原子前置条件（v2 新增）

问题：系统身份靠「房间内仍有邀请权限者」加入。若最后一个人类先 `admin.leave` 而系统身份尚未加入（邀请/加入临时失败、或未及执行），房间此后没有任何可邀请它的成员，控制消息永久发不出且无法恢复。

规则（`removeHumanMember`，`server.mjs:8374-8455`；覆盖 `14795` 移除成员与 `14805` 本人退出两个路由）：

1. **先算后做**：在调用 `admin.leave` 之前先算 `after = roomAfterHumanLeave(...)`（纯函数，`app/room-lifecycle.mjs:88-102`）判断 `after.lastHuman`；此前不做任何 store 变更。
2. **仅当 `controlIdentityMode() === "system"` 且 `after.lastHuman`**：调用 `ensureSystemInRoom(roomId, { strict: true, inviterPreference: [target] })`——**不以内存缓存直接放行**，必须用系统 token 实时探测 Matrix 成员（`admin.members(systemToken, roomId)` 含 systemId；未加入则按 §4.3 步骤邀请+加入，加入后**再次探测确认**）。此时离开者仍在房间，可作为邀请人；其它在房成员/owner/leader 也可作为邀请人。
3. **失败即中止**：探测/邀请/加入/确认任一步失败 →
   - **不调用 `admin.leave`**，不修改 `room.memberIds` / `ownerId` / `paused`，不 `store.save()`；
   - 抛 `{ status: 503, code: "system_identity_leave_guard_failed", message }`（路由原样返回错误；人类仍是房间成员，可重试或运维用 `scripts/system-identity.mjs join --room` 修复后重试）；
   - 写审计 `control_identity_leave_guard_failed{roomId, memberId, stage, error}`。
4. **确认后执行**：探测确认系统已在房间 → `admin.leave(token, roomId)` → 应用 `after` 到 store → `store.save()` → `host.syncRoom` → 发 C7（`sendControlMessage`）。若 `admin.leave` 自己失败，返回既有错误且 store 不变（系统身份留在房间无副作用）。
5. **非最后人类退出**：不阻塞（房间仍有其他人类可作邀请人）；仍做一次 best-effort `ensureSystemInRoom`，失败只审计 `control_identity_join_failed`，不阻断退出。
6. **`controlIdentityMode() !== "system"`（未配置/`off`）**：保持现状，不加前置条件（无系统身份可加入）。
7. **无法预检的路径**：`dropStaleRoomMember`（`server.mjs:8461-8496`，Matrix 侧已离开的滞后修复）与 `roomAfterHumanLeave` 触发的 DM 删除无法阻止人类已在 Matrix 离开；保持 best-effort（暂停前尝试 `ensureSystemInRoom`），失败写审计 `control_identity_leave_guard_skipped{roomId, reason:"already_left"}`；该房间后续控制发送按 §5.1 fail-closed 报错，需运维 `join --room`（若已无邀请人，只能重建房间或由管理员在 Matrix 侧邀请系统用户）。
8. **并发**：两个人类同时退出时用房间级互斥（复用 `systemJoinInflight` + `leaveGuardInflight`）串行化「探测→加入→leave」；后到者重新计算 `after`，若仍为 `lastHuman`，探测已确认系统在房则复用，不重复邀请。

### 4.4 应用层排除规则（硬约束）

统一判定：`isSystemIdentityId(id)`（`id === store.systemIdentity?.id`；engine/gateway 侧用 `systemIds` 集或 `engine.agents.get(id)?.kind === "system"`）。以下位置**必须**把它当作不存在：

| 层 | 位置 | 规则 |
| --- | --- | --- |
| 控制面存储 | `reconcileRooms` 1202、`discoverJoinedRoomsFor` 15365/15367/15398、`addMembers` 等任何写 `memberIds` 的地方 | 写入前过滤系统 id；`discoverJoinedRoomsFor` 的 `others`/`kind`/`display name` 计算也要先过滤（否则 3 人 DM 判成 group、名字/peer 错） |
| 控制面视图 | `roomSummary` 2734-2743、`adminRoomView` 2829-2832、`isHumanId` 2470、`roomSummary` DM 命名 2713-2722 | `room.memberIds` 已不含系统 id；`isHumanId` 明确返回 false；`members` 不出现系统成员；`humanless` 不把系统算人类 |
| 管理台 | `admin-room-detail.mjs:57-64` | `classifyRoomMember` 增加 `system` 分支（配置存在时按只读行展示 `kind:"system"`，不提供移除/改角色）；`candidateLists` 不列系统身份 |
| Engine 成员 | `gateway.mjs:1974-2005/2293-2308` | `#ensureRoom`/`#syncRoomNow` 先把系统 id 从 `memberIds` 过滤，再算 `kind`、`admin/facilitator`、`changes`、`states`；`room.members` 保持只有人类/Agent |
| Engine 画像/awareness | `gateway-host.mjs:114-134` `memberRecord`；`agent-awareness.mjs:74-86` | 白名单系统 id → `kind:"system"`；保留命名但不在白名单的发送者（`unknown`）也不能标成 `human`（`memberRecord` 先看 `kinds.get(id)`，缺省按保守 `unknown`）；awareness `normalizeMember` 不把 `system`/`unknown` 当 agent；渲染（326-340）不把系统列为可 @ 成员（若房间有系统身份，可在提示词说明，而不是列进成员表） |
| 提及与目标 | `mentionIdsIn` 2485、`strictAutomationMentionIds` 2494、`parseMentionIds`（`engine/src/mentions.mjs`）调用方、`ChatView` 提及候选 417-419、`App.jsx` 1054 | 候选集不含系统 id；`@系统通知` 之类的文本不解析成 mentions；自动化显式 `mentions` 若填系统 id 按 `unresolved_mention` 拒绝 |
| 私聊/邀请/通讯录 | `createDm` 7687、`createGroup` 7791-7852、`canInviteAgent`/visibility、`REQUEST_ROOM` targets、`adminAddMembers`、`/api/net/users` 目录 | 系统身份不出现在可选择的人/Agent 列表里；对系统 id 发起的 DM/邀请返回 404/400（not found） |
| 自动化/Goal/Intake | `automationOwnerUser`、`goalOwnerMentionId` 4604、房间成员校验 | 系统 id 不是合法 owner/发起人/成员；不会因过滤而误通过 |
| 房间去重/生命周期 | `createGroup` 7861-7868、`roomAfterHumanLeave`、`removeHumanMember` 8374-8455、`deleteRoom` | 去重只比较应用层成员；人类离开仍触发 `humanless` 暂停（系统不算人类）；删除房间时系统成员随 Matrix 房间一起消失，无需特殊处理 |

**不变量**（写入 §10 验收）：`store.room.memberIds` 与 engine `room.members` 在任何时刻都不包含系统身份 id；`room.kind` 判定与 `roomSummary.members` 与未迁移前完全一致。
---

## 5. 控制消息契约与真实发起人【设计】

### 5.1 统一发送入口

新增/重构（`app/server.mjs`；建议把纯逻辑放 `app/system-identity.mjs`，见 §7）：

```js
// 仅服务端调用；所有控制/通知消息唯一出口
async function sendControlMessage(roomId, { event, actor = null, ...payload })
// 返回 { eventId, senderId, senderKind, fallback, event }
```

处理顺序：

1. **解析控制身份模式**：`controlIdentityMode()`：
   - 系统身份已配置且启用且 `AGENT_IM_CONTROL_IDENTITY !== "off"` → `system`：`ensureSystemInRoom(roomId)` 取系统 client；发送失败→**抛错**（不换 admin），写 `control_message_failed`；
   - 未配置/被 `off` → `legacy`：走原 `controlClientForRoom`（保留行为，但建议修掉「最后兜底选 Agent 当发送者」（1096-1097），legacy 只允许人类/服务人类，缺失则抛错而不是 Agent 冒充——影响极小，列在 §7.3 落点），写 `control_message_sent{fallback:true}`；
   - 已配置但凭据/加入失败 → 抛错 + `control_identity_*` 审计，不回退。
2. **构造 payload**：保持各自原有业务字段（`mentions`、`intent`、`taskId`、`taskOwner`、`automation`、`txnId`、`threadId` 等不动），附加 `systemEvent` 与 `actor`（§5.2）；`actor` 由调用方传解析后的对象（§5.3 表）。
3. **发送**：`client.send(roomId, payload)`；返回 `eventId` 等。
4. **审计**：写 `control_message_sent`（脱敏，不含正文全文；见 §6.3）。
5. **旧 `sendAsRoom`**：保留为内部别名（仅供 legacy 分支），不再被业务路径直接调用；`preferredUser` 参数从业务路径移除（C4 的 `initiator` 不再决定发送者）。

`controlClientForRoom` 改名为 `presenceClientForRoom(roomId, preferredUser)` 专供 14689/14703 的已读回执与 typing（保持「谁在看房间就用谁的 client」），不再用于消息发送。

### 5.2 元数据契约

Matrix 事件 content 增加两个自定义字段（与现有 `com.agentim.*` 同命名空间，`matrix-transport.mjs:331-343`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `com.agentim.system_event` | string，闭集 | 控制事件类型：`task_dispatch` / `task_notify` / `tool_approved` / `room_seed` / `invite_nudge` / `goal_attention` / `operator_notify` / `automation_message` / `room_notice` / `intake_prompt`；未知值丢弃为 `null` |
| `com.agentim.actor` | object \| 省略 | **闭合对象，仅** `{ id, kind, name }`：`id` 真实发起人（Matrix ID，或 `automation:<ruleId>` / `scheduler` 等合成 id）；`kind` ∈ `agent` \| `human` \| `automation` \| `system`；`name` 显示名（≤80 字符）。**不允许第四个键**（如 `ownerId`）：写入端 `buildControlMetadata` 只输出这三键，读取端 `parseControlMetadata` 白名单拷贝 `id/kind/name`、丢弃未知键（不报错、不保留） |

约束：

- 字段长度/形态在 transport 解析时清洗（`id` ≤255、`name` ≤80、`event` ≤40；非法对象整体丢弃）；`actor` 只白名单拷贝 `id/kind/name` 三键（`ownerId` 等额外键丢弃）；仅当 `senderKind === "system"` 时解析并保留；非系统发送者带这些字段 → 一律忽略（`systemEvent: null, actor: null`），不报错、不信任（§6.1）。
- `messageView`（`server.mjs:2635-2666`）增加**条件字段**：`...(m.systemEvent ? { systemEvent: m.systemEvent } : {})`、`...(m.actor ? { actor: m.actor } : {})`；`toEnvelope` 同样只在存在时追加（保持 `app/test/message-envelope.test.mjs` 的缺省 `deepEqual` 与旧消费者兼容）。
- `scheduler.post`（`scheduler.mjs:438-456`）与 `gateway.#ingest`（2462-2482）透传这两个字段；`appendSystemMessage`（543-564）保持内部 `system` sender 不变，不写 Matrix `systemEvent`。
- 不把 `taskId`/`taskOwner` 加到 C2（完成通知）payload：`reply.mjs:249-251` 会因 `m.taskId` 给收件人插入「完成任务后回复 DONE」提示，会误导 assigner；C1 已有 `taskId` 行为不变。

### 5.3 迁移清单（10 条路径 → event / actor / 唤醒目标 / 文本变化）

| 路径 | `systemEvent` | `actor` 解析 | `mentions`（唤醒目标）与 `intent` | 正文变化 |
| --- | --- | --- | --- | --- |
| C1 `dispatchTask` 6294 | `task_dispatch` | `task.createdBy`：agent id → `{id, kind:"agent", name:displayOf}`；auth 用户 id/matrixId → `{id: matrixId, kind:"human", name: displayName}`；`task.origin?.kind==="automation"` → `{id:"automation:<ruleId>", kind:"automation", name}`（规则名，**不含 ownerId**）；无 → `null` | 不变：`[owner]`（`taskOwner`/`taskId` 仅非重复），`intent` 默认 chat | 在「任务到期：…」后加一行 `发起人：<名称>`（ASSIGN 的 description 已有「由 X 指派」，仍保留；所有来源统一补充）；不加 assigner 到 mentions（避免二次唤醒 assigner） |
| C2 `notifyTaskAssigner` 5375 | `task_notify` | `assigner = task.createdBy`：同样解析为 `{id, kind, name}`（必须可映射到 matrix id 才会被 mentions 命中；`notifyTaskAssigner` 已有房间成员/非 owner 检查） | 不变：`[assigner]`，`intent` 默认 | 文本保持不变（已 `@assigner ...`）；补 `actor` 元数据，使回复路由指向 assigner |
| C3 `approveTool` 3962 | `tool_approved` | 审批人：`authUser`（admin/local）→ `{id: matrixId, kind:"human", name: displayName}` | 不变：`[agent.id]`，`intent` 默认 | 末尾加 `（操作人：<displayName>）`；保持「已批准使用 X，请继续完成刚才的任务。」主体 |
| C4 `roomRequestedByAgent` 4805 | `room_seed` | 请求者 Agent：`{ id: agentId, kind:"agent", name: displayOf(agentId) }`；忽略 `initiator`（只用于建房） | 不变：`[leader]`，`intent:"status"` | 正文不变（已 `@leader`）；补 actor 元数据 |
| C5 `roomInvitedByAgent` 4880 | `invite_nudge` | 邀请者：`{ id: agentId, kind:"agent", name: displayOf(agentId) }` | 不变：`[agentId]`，`intent:"status"` | 不变 |
| C6 `checkGoalAttention` 7016 | `goal_attention` | goal owner（若可解析为 matrix id）：`{id, kind:"agent"|"human", name: goalOwnerName}`；否则 `{id:"scheduler", kind:"system", name:"scheduler"}` | `mentions: [goalOwnerMentionId(goal)]`；若为空则回退 `[room.leaderId]`（若为 agent 成员），否则 `[]`；`intent:"chat"` 保持 | 正文不变（已有「目标提醒：」）；补 actor |
| C7 `removeHumanMember` 8410/8426/8436 | `room_notice` | 操作人：`actor` 用户（authUser）或离场人类；退出通知 `{id: leavingMatrixId, kind:"human", name}`；无 actor 时 `null` | owner 转移：`[nextOwner.matrixId]`（提醒新 owner）；其余：`[]`（纯通知，不唤醒）；`intent` 默认 | 去掉手工「系统：」前缀（现在发送者就是系统）；保留原句义：「owner 已转给 X」「X 已退出房间」「X 已退出房间；没有人类成员，房间已自动暂停。」 |
| C8 `OperatorNotifier` 2201-2205 | `operator_notify` | 来源子系统：goal → goal owner；task → task assigner；log_patrol/host → `{id:"operator", kind:"system", name:"operator"}`；由调用方在 `notifier.notify({..., actor, event})` 传入（`notify.mjs` 回调签名改为 `sendRoom(roomId, { text, actor, event })`，`notify.test` 同步更新） | 无 mentions（`[]`）；`intent:"system_notice"`（§5.4.3：不唤醒 Agent；房间内人类在 UI 看到） | 保持 `[severity] title\ntext`（webhook/email 不变；仅房间消息路径改） |
| C9 自动化 `room.message`（`automation-runner.mjs:819-832`） | `automation_message` | `{ id: "automation:<ruleId>", kind:"automation", name: rule.name || rule.id }`（**仅三键，不含 `ownerId`**；`actor.id` 合成 id 不用于 reply 唤醒 agent；规则所有者若需展示，只在正文写「自动化规则：<name>（所有者：<owner 显示名>）」，由调用方拼文本，不进入 actor 契约） | 不变：`action.config.mentions`（严格成员校验）；`intent:"chat"`；既有 `automation:{id,runId,...}` payload 字段原样保留 | 默认模板不变；发送者改为系统后，无 mentions 时按 §5.4.3 保留 leader 兜底 |
| C10 `intake` 7374 | `intake_prompt` | 调用人：`authUser`（`POST /api/intake` 需 admin/local）→ `{id, kind:"human", name}`；`intake(body, user)` 需传入 `user`（路由 12611 改为 `intake(body, authUser)`） | 不变：`[agent.id]`；`intent` 默认 | 正文不变；DM 房间内显示为系统发起的 intake 请求 |
| K 回执/typing 14689/14703 | — | — | 不改身份：改用 `presenceClientForRoom(roomId, authUser)` | 无 |

补充：

- C8 的 `OperatorNotifier` 回调在 `server.mjs:2199-2207` 接收纯文本；实现时把回调参数扩成对象（或加第 3 参数 ctx），并让 `notify.mjs` 保持向后兼容（`sendRoom(roomId, textOrObj)`），`notify.test.mjs` 与 `log-patrol` 调用不变或同步小改。
- `automationEngine.sendRoom`（953）目前丢弃第 3 个参数 `{rule, run, step}`（`automation-runner.mjs:832`）；实现时把第 3 参数接到 `sendControlMessage` 用来解析 actor/event。
- C1/C2 的 `createdBy` 可能是 `user.id`（非 matrixId，如 `5798`、`13213`）；`resolveActor` 必须经 `auth.listUsers()` / `store.human` / `store.agent` 映射到 mention 可用的 matrix id；映射不到时 `actor.id` 用原 id、`mentions` 行为保持原样（`notifyTaskAssigner` 原本就 `room.memberIds.includes(assigner)` 才发）。
- 旧路径 `sendAsRoom` 的 `preferredUser`（C4 的 `initiator`）不再影响发送者；保留参数仅为最小 diff，实现时在注释说明。

### 5.4 回复 / 唤醒路由

#### 5.4.1 回复路由（`attentionFor` 扩展）

`engine/src/scheduler.mjs:941-950`：

```js
attentionFor(agentId, message) {
  if (message.mentions?.includes(agentId)) return "direct_mention";
  if (message.intent === "task" && message.taskOwner === agentId) return "task_owner";
  if (message.replyTo) {
    const replied = this.#findMessage(message.roomId, message.threadId, message.replyTo);
    if (replied?.sender === agentId) return "reply";
    if (replied?.senderKind === "system" && replied.actor?.kind === "agent" && replied.actor.id === agentId)
      return "reply"; // 回复系统控制消息 → 路由给记录的真实发起人 agent
  }
  if (message.mentions?.length) return "room_mention";
  return "ambient";
}
```

- 语义：人对 C1 派发（actor=assigner）点「回复」→ assigner 得到 `reply`（`mention_only` 下也因 `senderKind === "human"` 而唤醒）；Agent 回复系统消息同理走既有 `reply` 规则（`agent` 发送者仅在 `mention_or_reply`/`routed` 等策略生效，与现状一致）。
- 不改变任何 `wakePolicy` 枚举与人类消息行为；只有「被回复消息是系统消息且记录了 agent actor」时新增命中。
- C2（actor=assigner）被 assigner 自己回复不会唤醒自己；若要指挥 owner，assigner 需要 @owner（与现状一致）或走 `ASSIGN:` 标记。
- `senderKind === "unknown"` 的消息不走 `task_owner` 与 `reply` 分支（`attentionFor` 只认 `mentions`，见 §6.1 v3）。

#### 5.4.2 提示词（`engine/src/reply.mjs`）

- `systemLine`（262-267）必须区分两种「system」：
  - 引擎内部自检 sender（`sender === "system"`、`intent === "self_check"`/自动化）：保留原文「internal self-check sender, not a room member: never write @system」。
  - Matrix 系统通知身份（`senderKind === "system"` 且 sender 是 matrix id）：新增说明，例如：
    `System notifications from <systemIdentityId> (senderKind=system) are generated by the Agent IM server, not by a human or agent. Do not report to or @ the system identity. The real initiator/owner is named in the message ("发起人：…" / actor metadata); address that person/agent explicitly when you need to reply or report.`
    仅在本次 envelope 的 message/recentMessages 出现 Matrix 系统身份时附加（控制 prompt 预算，参考 260-267 的条件模式）。
- `Newest message from ...`（273）保持现有格式（`(system)` 会出现）；可选追加 `actor=<id>` 当 `m.actor` 存在（不计入硬性要求）。
- `formatRecent`（167-180）保持简洁；系统消息正文自带「发起人：…」，足够让模型识别。若实现选择在行内加 `[system]` 标注，需保持长度预算与既有测试。

#### 5.4.3 唤醒矩阵与自检

`sendControlMessage` 发送后的实际唤醒效果（`senderKind: "system"`，`#wakeReason` 见 `scheduler.mjs:981-1032`、`#filterWake` 见 `gateway.mjs:6185-6233`）：

| 消息 | mentions | `human_all` | `mention_only` | `mention_or_reply`/`ambient`/`routed` | `lead` 说话模式 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| C1 派发 | `[owner]` | 唤醒 owner | 唤醒 owner | 唤醒 owner | 唤醒 owner（显式） | 与现状一致 |
| C2 完成通知 | `[assigner]` | 唤醒 assigner | 唤醒 assigner | 唤醒 assigner | 唤醒 assigner | 与现状一致，但发送者不再是 admin |
| C3 批准 | `[agent]` | 唤醒该 agent | 唤醒 | 唤醒 | 唤醒 | 与现状一致 |
| C4/C5 | `[leader]` / `[inviter]` | 唤醒 | 唤醒 | 唤醒 | 唤醒 | 与现状一致 |
| C6 Goal | `[owner]` 或 `[leader]` 或 `[]` | 有则唤醒 | 有则唤醒 | 有则唤醒 | 有则唤醒 | 无 owner/leader 时不唤醒（旧行为会按人类消息触发 leader/all） |
| C7 成员通知 | 仅 owner 转移 `[nextOwner]` | 同左 | 同左 | 同左 | 同左 | 其余纯通知不唤醒 |
| C8 Operator | `[]` | 不唤醒 | 不唤醒 | 不唤醒 | 不唤醒 | **行为变化**：旧行为作为人类消息可能唤醒 all/leader；通知面向人类运维，不应驱动 Agent |
| C9 自动化 | 配置的 `mentions` | 唤醒被 @ 者 | 同左 | 同左 | 同左；**无 mentions 时兜底 leader**（仅 `systemEvent==="automation_message"`） | 兜底为保留自动化旧语义（旧人类消息在 lead 模式会落到 leader）；`mentions` 模式仍不兜底（与旧一致） |
| C10 Intake | `[intake agent]` | 唤醒 | 唤醒 | 唤醒 | 唤醒 | 与现状一致 |
| 回复系统消息（§5.4.1） | 由回复者决定 | 命中 actor `reply` 时唤醒 actor（human 回复）；Agent 回复按 `mention_only` 规则 | 同左 | 同左 | 同左 | 新增能力 |

- `#filterWake` 补充（`gateway.mjs:6219` 之后）：当 `senderKind === "system"` 且 `message.systemEvent === "automation_message"` 且 `!explicitWake.length` 且 `mode === "lead"` → 返回 leader（逻辑复用 6225-6232）；其它系统事件在 `lead` 模式下只走 `explicitWake`（现行为 6219）。
- **自检（L1/L0）**：`gateway.mjs:2654-2658`、`2899-2904` 的「internal」判定把 `senderKind === "system"` 整体排除；改为仅排除**本地内部系统消息**：`message.sender === "system"`（内部自检/automation 提示）或 `intent === "self_check"`/`intent === "automation"` 或空文本；**不排除**带 Matrix system id 的 control 消息（它们有真实 `systemEvent`、被 @ 的接收人未处理时仍可由 L1 `selfCheckReplay` 重放，且 `selfCheckSignals` 能看到未读控制通知）。对应更新测试（§10 T-CI-17）。
- **`unknown` 与自检（v4）**：`selfCheckMessageClass`（`gateway.mjs:143-156`）对 `senderKind === "unknown"` **只保留** `mentioned → "addressed"`，未 mention 直接返回 `null`（**不进** `room.kind === "dm"`、`replyTo && repliedSender === agentId`、`taskOwner === agentId && taskId` 三个分支，也不进 `ambiguous`）；`selfCheckSignals`（2570-2730，判类 2677）**跳过未 mention 的 `unknown`**（与内部消息同等：不计入 `count/addressed/ambiguous/mentions/latestAddressed`，不产生任何可重放信号）；`selfCheckReplay`（2828-2911，判类 2908-2911）对未 mention 的 `unknown` 返回 `rejectFound("not_addressed")`（即使 `allowAmbiguous` 也不放行）；被显式 mention 的 `unknown` 与普通 addressed 消息同等（可产生信号、可 replay）。三层同时生效（纵深防御），T-CI-25 ⑧。
- `skipAcks`（6058）只对 human：系统消息不会被当 ack 吞掉。
- **`unknown` 发送者（v3）**：仅 `attention === "direct_mention"` 可唤醒（任何 `wakePolicy` 与 `speakingMode` 均同，含 `wakePolicy:"all"`）；`task_owner`、系统式 `reply`、`lead` 兜底、`human_all`/`routed`/DM 直通均不适用（§6.1）。白名单 `system` 与 `human` 行为不变。

### 5.5 文本约定

- 每条控制消息正文必须让人类/Agent 一眼看出「这是系统通知 + 谁发起 + 要我做什么」：
  - 统一出现 `发起人：<显示名>`（agent/human）、`自动化规则：<名称>`（automation）、`操作人：<显示名>`（人类触发）；`actor` 为空时省略或写 `发起人：系统`。
  - 不再手工写「系统：」前缀（发送者与系统身份已表达；旧消息保留原样）。
  - 保留现有 `@displayName` 文本与 `mentions` 数组一致；`发起人：` 行**不带 `@`**，避免被解析为额外 mention 或触发额外唤醒（只通过 `mentions`/`actor` 路由）。
- 显示名用 `displayOf()`；不要写入 matrix token、room 之外的信息或内部路径。

---

## 6. 权限、防伪造与审计【设计】

### 6.1 信任边界

- **`kinds` 是唯一身份分类依据**：`senderKind` 由服务端内存中的 `kinds`（本地显式：`store.human` / agents / auth 用户 / `state.systemIdentity`；远端：已验签 org 账本的 `systemMatrixId` 白名单）决定（`matrix-transport.mjs:452/525`），不看消息内容或显示名。写 `com.agentim.*` 字段或把显示名改成「系统通知」不改变分类：本地其他用户仍是 human/agent（元数据丢弃）；保留命名 `agentim-system*` 但不在白名单者归 `unknown`（见下）。
- **系统凭据**：`system.accessToken` / `system.password` 仅存在于 `secrets.json`（文件权限 0600，`secrets.mjs:31-38`）与进程内存；不写入 `state.json`（默认 secretStore 开启；关闭 secretStore 的部署沿用既有明文兼容，文档提示风险）、不写入 `audit.jsonl`、不写入日志、不返回任何 API、不写入 `docs/`。
- **发送入口**：`sendControlMessage` 只在服务端模块内调用；HTTP 路由不接受「发送者身份」字段（人类消息走 `senderContext(authUser)`；`POST /api/rooms/:id/messages` 的 body 只读 `text/replyTo/threadId`，`server.mjs:14360-14366`）；`/api/agent/v1/.../messages` 走 Agent 自己的 client；Agent 回复由 gateway 自己的 client 发送（`gateway.clients`），`#applyReplyText` 不设置 `systemEvent`/`actor`（`matrix-transport.send` 只从 payload 读这两个字段，Agent 侧 payload 由 gateway 构造，不包含它们）。
- **入站解析**：`matrix-transport.#normalize` 仅在 `senderKind === "system"` 时解析 `com.agentim.system_event` / `com.agentim.actor`；否则丢弃（可加审计计数 `control_metadata_ignored`，按事件聚合防刷屏，不记录正文）。
- **远端系统身份的识别（联邦/共享 homeserver；v2 修订）**：
  - **唯一信任来源＝精确 ID 白名单**：本地＝`state.systemIdentity.id`（进 `kinds`）；远端＝已签名 org 账本 host 记录中由该 host 自己发布的 `systemMatrixId`（新增可选字段，落在 `matrixHostFields`，`engine/src/decentralized/org-ledger.mjs:156-171`，与 `masterMatrixId` 同属被验签的签名事件 DAG，随 `orgHost.orgState` 验证与共享）。**不信任** `/api/net/users`（无认证普通 HTTP GET，`server.mjs:7531-7565`）、**不信任**显示名、**不信任** localpart 命名规则。
  - **接受条件**（任一不满足即丢弃条目并写审计 `control_identity_ledger_rejected{hostId, systemMatrixId, reason}`）：所在 org 未解散且 host 为 active；`systemMatrixId` 形如 `@<local>:<domain>`；`<domain>` === 该 host 记录的 `matrixServerName`（防 A host 发布 B 域 ID）；`<local>` 匹配保留命名 `^agentim-system(-[a-z0-9._=-]+)?$`；该 ID 未被本地 `kinds` 标为 `human` / `agent`（本地显式身份优先）。
  - **加载与刷新**：org 状态变化/周期刷新时重算 `remoteSystemIds`，写 `kinds`（`kinds.set(id, "system")` / 移除已不在白名单的旧条目），经既有 `host.setKind` / gateway 同步通道下发到 client 与 process 模式子进程（`gateway-client.mjs:267-268`、`gateway-process.mjs:311-318`）；进程重启/账本未同步时远端集合为空（保守）。
  - **不在白名单的发送者**（v3 收紧）：
    - 本地/同域/远端任何发送者，localpart 匹配保留命名 `SYSTEM_LOCALPART_RE` 但不在白名单 → `senderKind: "unknown"`（**既不是 `system` 也不是 `human`**）：不解析 `com.agentim.system_event` / `actor`（=null）、不显示系统徽标、不参与 actor reply 路由；不触发任何人类语义（不重置人类链、不享受 `human_all` / `routed` 直通、DM 不自动直通、不计入 `humanCount`、不触发 `lead` 兜底）。展示用其真实显示名与完整 Matrix ID。
    - **`unknown` 只认显式 `mentions`，其它内容字段一律不产生路由/唤醒**（v3）：
      - transport（`matrix-transport.#normalize`，531-545）：`unknown` 时丢弃 `com.agentim.intent`（强制 `"chat"`）、`task_id`、`task_owner`、`automation`、`proposal_id`、`system_event`、`actor`、`options`/`question`/`tool`/`room`；`replyTo` 仅保留用于线程展示。
      - `scheduler.attentionFor`：`message.senderKind === "unknown"` 时只判 `mentions.includes(agentId) → "direct_mention"`，否则 `"ambient"`；**跳过** `task_owner` 与 `reply` 分支（伪造 `com.agentim.intent=task`/`task_owner` 或回复某 Agent 消息都不会命中）。
      - `#wakeReason`：`senderKind === "unknown"` 时仅 `attention === "direct_mention"` 放行，否则返回 `"policy:unknown_sender"`——**`wakePolicy: "all"` 也不例外**；`#filterWake` 的 `lead` 兜底与 mode 直通只对 `human` 或显式 `automation_message` 系统事件生效，`unknown` 不适用。
      - 自检路径（v4）：`selfCheckMessageClass` / `selfCheckSignals` / `selfCheckReplay` 同样施加 `unknown → 仅显式 mentions`——未 mention 的 `unknown` 在 DM、`replyTo` 回复 Agent、`taskOwner+taskId` 上都不算 addressed、不产生自检信号、不可 replay（§5.4.3）。
    - 其它未知发送者（非保留命名、不在 `kinds`）保持现状默认（`kinds.get(sender) ?? "human"`，既有行为不变；回归基线 T-CI-08/T-CI-24）。
  - **命名空间一致性（v3）**：`SYSTEM_LOCALPART_RE = ^agentim-system(-[a-z0-9._=-]+)?$` 是唯一正则（§4.1、§7.2），`init`/`--localpart`/`AGENT_IM_SYSTEM_LOCALPART`/启动加载/账本校验/分类器共用；非保留命名的本地系统身份无法进入运行态（启动拒绝），peer 账本中非保留命名的 `systemMatrixId` 被丢弃，因此不会出现「本地 system、peer 回落 human」的分裂（T-CI-28）。
  - **分类优先级**（`matrix-transport.#normalize` 与 `scheduler.post` 缺省共用 `classifySenderKind`）：`kinds.get(sender)`（本地显式 human/agent/system 与已验签远端 system）→ localpart 匹配 `SYSTEM_LOCALPART_RE` 且不在 `kinds` → `"unknown"` → 其它 → `"human"`（现状）。
  - **边界**：远端系统身份只是归类，不授予任何本地权限（不能是 owner/assigner/mentions 成员、不能触发本地动作）；`com.agentim.actor` 仍只在 `senderKind === "system"` 时解析；对未配对公网联邦不做保证（与 `docs/design/matrix-hub.md`「不做公网跨信任域开放联邦」一致）。共享 homeserver 上的其它 host 同样走 org 账本白名单，同域普通用户注册 `agentim-system*` 不能获得 system。
- **不可冒充/不可指使**：
  - 系统身份不能作为任何 API 的 `ownerId`/`createdBy`/`assigner`/mentions；`strictAutomationMentionIds` 对非成员抛 `unresolved_mention`（系统 id 不在 `room.memberIds`，自然被拒）。
  - 系统身份不是 engine agent（无 runtime、无 inbox、无 turn），不会执行 marker；`@系统通知` 不会解析成 mention（§4.4）。
  - 私聊/邀请/联系人接口对系统 id 返回 404/400（它不在 `auth.listUsers()` 也不在 `store.agents`，但 `createDm` 等要用统一 `isSystemIdentityId` 挡掉 `body.humanId/agentId` 传入系统 id 的情况，避免误建 DM）。
  - 系统身份不授予任何 agent token/登录会话；不能登录 Web（`auth` 无记录）。

### 6.2 威胁与失败模式 → 缓解

| 场景 | 结果/风险 | 缓解 |
| --- | --- | --- |
| 人类/Agent 在 Matrix 原生客户端伪造 `com.agentim.actor=admin` 或 `system_event` | 若被信任会导致错误唤醒/展示 | 仅 `senderKind==="system"` 解析；本地 `kinds` 权威；UI 仅在 `kind==="system"` 时显示标记（§6.1） |
| 用户把显示名改成「系统通知」 | 视觉混淆 | UI 徽标/头像按 `kind` 而不是显示名；文档说明以 Matrix ID 为准；审计/管理台显示真实 sender id |
| 系统 token 泄露（日志/备份/文件） | 他人可冒发系统通知 | token 只进 `secrets.json`（0600）；不打印不记录；备份把 state+secrets 一起保护（既有备份流程）；`rotate`/`reset` **吊销旧 token 与其它设备并验证旧 token 401 后才落盘**（§4.2、T-CI-27）；审计记录所有 `control_message_sent` 的 eventId 可核对 |
| 系统身份被房内管理员/成员踢出或房间 invite 权限收紧 | 发送失败 | 发送失败时探测→重新邀请/加入一次并重试；失败抛错 + `control_identity_join_failed` 审计；运维用 `scripts/system-identity.mjs join --room` 修复；不回退 admin（§4.2） |
| 系统身份配置存在但服务异常/凭据缺失 | 误以为仍生效 | 启动 `whoami`+login；失败则拒绝启动（或 degraded 模式：所有控制发送报错 + 审计/UI 告警），**绝不**改用 admin（§4.2、§9） |
| 未配置系统身份的老部署升级 | 行为应不变 | `auto` 且无 `systemIdentity` → legacy 路径 + 启动警告/`control_sender_fallback` 审计；验收 T-CI-16 |
| 忘记/误设 `AGENT_IM_CONTROL_IDENTITY=off` | 控制消息回归 admin 发送 | 启动写 `control_sender_fallback{reason:"disabled"}` 审计；部署/回滚文档明确说明；管理接口可查状态（§6.4） |
| 控制消息在 DM/房间中触发预期外唤醒/链 | 额外 turn/成本 | §5.4.3 唤醒矩阵 + 测试；系统消息不计入 agent chain、不重置人类链；operator 通知默认不唤醒 |
| 自动化规则配了不存在的 mention | 发送被拒 | 现有 `strictAutomationMentionIds` 提前抛出；迁移后系统 id 也视为非法 mention |
| 消息重复（发送成功但响应丢失、重试） | 重复通知 | 与现状一致；`ensureSystemInRoom` 重试只发生在「发送明确失败（未加入/forbidden）」且只重试一次；`txnId` 由调用方（自动化）传入时保持幂等；其余不新增自动重试，沿用任务派发既有重试机制 |
| 系统身份加入导致房间成员数/外部 Matrix 客户端显示变化 | 用户困惑/外部客户端 3 人 DM | 已列为成本；文档与发布说明注明；应用内成员视图/计数/提及全部过滤（§4.4） |
| **同域/远端普通用户注册 `agentim-system*` 保留命名冒充系统身份**（v2） | 若按命名放行：获系统徽标、`automation_message` leader 兜底、actor reply 路由 | 白名单为唯一信任（本地 `state.systemIdentity.id` + 已验签 org 账本 `systemMatrixId`，域/命名双重校验）；保留命名但不在白名单 → `unknown`（无 system/human 语义、元数据丢弃），T-CI-25 |
| **org 账本未同步/不可用/peer 未发布 `systemMatrixId`** | 合法远端系统消息被归为 `unknown` | 保守降级：不授予 system/human 语义，仍按显示名 + 正文发起人行可读；只影响归类/路由；账本刷新后恢复；不按命名或无认证目录放行 |
| 账本 host 记录发布越权/错域 `systemMatrixId` | 他人 ID 被标成 system | 只接受 active host 且 domain === `matrixServerName` 且匹配保留命名的 ID；本地 `kinds` 显式身份优先；非法条目丢弃 + 审计 `control_identity_ledger_rejected` |
| **最后一名人类退出时系统身份加入失败**（v2） | 房间失去唯一邀请人，控制消息永久发不出 | 原子前置条件：`admin.leave` 前实时探测并确保系统在房间，失败则中止退出、不改 store、返回 503（§4.3.1、T-CI-26）；运维 `join --room` 修复后重试 |
| **`rotate` 阶段失败或轮换后未重启**（v2/v4） | 旧 token 仍有效 / 新 token 未生效 / 失凭据 | 破坏性步骤前先原子落盘 `system.pending`（`rotate_token` 仅新 token；`rotate_password`/`reset` 新 token+新密码），提交幂等且最后删 pending，`recover` 按 mode 收敛（token-only 跳过密码探测/改密），启动检测 pending 拒绝启动；`rotate` 后必须重启，运行中旧 token 被吊销后发送 fail-closed 报错、不回退 admin（§4.2、T-CI-27） |
| **`unknown` 发送者伪造任务/回复字段绕过唤醒限制**（v3） | 普通用户注册保留命名后构造 `intent=task`+`task_owner` 或 reply 唤醒 Agent | `unknown` transport 丢弃任务/自动化/提案字段并强制 `intent:"chat"`；`attentionFor` 只认 `mentions`；`#wakeReason` 仅 `direct_mention`（含 `all` 策略）；T-CI-25 反例 |
| **自定义 localpart 落在保留命名空间外**（v3） | 本地是 system、peer 账本拒绝后回落 human，身份分裂 | `SYSTEM_LOCALPART_RE` 单一正则；`init`/环境变量/启动/账本全部校验，非保留命名直接拒绝（脚本非零退出、启动拒绝），不进入运行态；T-CI-28 |

### 6.3 审计事件

沿用 `writeAudit`（`app/audit-tenant.mjs` 负责租户归属；`server.mjs` 内多处调用），新增：

| kind | 触发 | 字段（脱敏） |
| --- | --- | --- |
| `control_message_sent` | 每次 `sendControlMessage` 成功 | `roomId, event, actorId, actorKind, senderId, senderKind("system"|"legacy"), fallback(Boolean), eventId, taskId?, at`（不写正文/凭据） |
| `control_message_failed` | 发送/加入失败 | `roomId, event, actorId, senderId, error(≤500), attempt` |
| `control_identity_joined` / `control_identity_join_failed` | `ensureSystemInRoom` 成功/失败 | `roomId, systemId, inviterId/attempts, error?` |
| `control_identity_rejoined` | 被踢/离开后自动重加成功 | `roomId, systemId` |
| `control_identity_provisioned` / `control_identity_rotate_staged` / `control_identity_rotated` / `control_identity_rotate_recovered` / `control_identity_disabled` / `control_identity_reset` | 脚本操作成功（stage/提交/恢复/重置） | `systemId, displayName, mode?, revokedDevices?, passwordRotated?, by:"cli"`（不含凭据） |
| `control_identity_rotate_failed` / `control_identity_rotate_partial` | 轮换/重置某阶段失败 | `systemId, stage("login"|"whoami"|"staged"|"logout_old"|"delete_devices"|"verify_old_token"|"change_password"|"commit"), failed?, error?` |
| `control_identity_pending_rotation` | 启动检测到未完成轮换（`system.pending`）拒绝启动 | `systemId, mode, stagedAt?`（不含凭据） |
| `control_identity_invalid_localpart` | `init --localpart` 或启动校验发现非保留命名/不一致 | `localpart, expected:"agentim-system(-<suffix>)", by:"cli"|"startup"` |
| `control_identity_leave_guard_failed` / `control_identity_leave_guard_skipped` | 最后人类退出前置失败 / 无法预检路径 | `roomId, memberId, stage?, error? / reason` |
| `control_identity_ledger_rejected` | org 账本 host 记录的 `systemMatrixId` 未通过校验 | `hostId, systemMatrixId, reason` |
| `control_identity_degraded` | 启动校验失败/降级 | `reason`（不含 secret 值） |
| `control_sender_fallback` | legacy 模式启动或首次发送 | `reason("not_configured"|"disabled"), roomId?` |
| `control_metadata_ignored`（可选） | 非系统发送者携带控制字段（按 sender/room 节流） | `roomId, sender, fields`（不记正文） |

保留既有业务审计（`task_dispatch` 6296、`task_done_notify`/`task_status_notify` 5380、`goal_attention` 7007、`room_owner_transfer` 8414 等），不改变其字段语义。

### 6.4 管理面

- 可选只读接口 `GET /api/admin/system-identity`（`requireAdminOrLocal`）：返回 `{ configured, enabled, matrixId, displayName, mode("system"|"legacy"), lastJoinError? }`，不含 token；供设置页或运维脚本使用（v1 可只做接口 + 脚本，UI 可选）。
- 管理台房间详情：若已配置系统身份，`members` 附加一条只读 `{kind:"system", matrixId, displayName}`（来自配置，不来自 `room.memberIds`），便于管理员知道该房间的控制消息由谁发送；不提供移除按钮。
---

## 7. 代码落点、数据流与实现切片【设计】

### 7.1 数据流

```
调用点 (C1..C10)
  → resolveActor(...) / event 枚举
  → sendControlMessage(roomId, {event, actor, ...payload})
      → mode = system? ensureSystemInRoom(roomId) → systemClient.send(roomId, payload+meta)
      → audit control_message_sent
  → Matrix room event (sender=@agentim-system…, content.com.agentim.system_event/actor)
      → 人类 Web：messageView（kind:"system", displayName, systemEvent, actor）
      → Agent：gateway #ingest → engine.post（透传 systemEvent/actor）
           → attentionFor（actor reply 路由）/ #wakeReason / #filterWake
           → buildAgentPrompt（system 说明 + 正文发起人行）
```

### 7.2 新增模块 `app/system-identity.mjs`（纯函数，便于单测）

- `SYSTEM_EVENT_TYPES` 闭集、`ACTOR_KINDS`、`ACTOR_KEYS = ["id","kind","name"]`（闭合契约：`build`/`parse` 都只保留这三键，多余键丢弃）；
- `normalizeSystemIdentity(raw)`（state 字段校验/归一化）、`resolveSystemLocalpart({ nodeName, sharedHomeserver, env })`、`defaultSystemDisplayName({ hostName })`；
- `buildControlMetadata({ event, actor })`、`parseControlMetadata(content, { senderKind })`（transport 可复用；为避免跨包循环，纯函数可放 `engine/src/control-identity.mjs` 由 app 导入，遵循现有 app→engine 依赖方向，保证单一事实源）；
- `SYSTEM_LOCALPART_RE = /^agentim-system(-[a-z0-9._=-]+)?$/`（**唯一**保留命名正则）、`isSystemLocalpart(localpart)`、`isSystemMatrixId(id, systemIds)`、`filterParticipantIds(ids, systemIds)`；`resolveSystemLocalpart` / `validateSystemIdentityConfig({ id, localpart })` 对命名空间外或 `id` 与 `localpart` 不一致直接抛错（`init`/启动/账本共用）；
- `validateLedgerSystemMatrixId({ systemMatrixId, matrixServerName })`（§6.1 接受条件；`org-ledger.mjs` 的 `matrixHostFields` 与 server 侧账本读取共用同一 `SYSTEM_LOCALPART_RE`）；
- `classifySenderKind({ senderId, kinds })`：`kinds` 命中 → 该值；localpart 匹配 `SYSTEM_LOCALPART_RE` 且未命中 → `"unknown"`；否则 → `"human"`（现状缺省）；transport 与 `scheduler.post` 缺省共用，避免两处漂移；
- `normalizePendingRotation(raw)`（`system.pending` JSON 校验/归一化：`mode ∈ "rotate_token" | "rotate_password" | "reset"`；`rotate_token` **禁止** `password` 字段，`rotate_password`/`reset` **必须**有 `password`；缺字段/模式非法/组合不一致 → 视为损坏的 pending，`recover` 报错不猜测）；`rotationRecoveryPlan(pending, { hasOldToken })`（纯函数：按 mode 返回 `{ skipPassword: true }` 或密码探测/改密步骤，便于 T-CI-27 断言 token-only 不调用 `login`/`changePassword`）；`nextRotationCommit(...)`（纯函数给出提交步骤序列）；
- `resolveActorFromTask(task, { auth, agents, human })` 等 actor 解析 helper（可留在 server，纯函数部分放本模块）。

### 7.3 落点清单（按文件）

| 文件 | 改动 | 说明 |
| --- | --- | --- |
| `app/system-identity.mjs`（新） | §7.2 | 纯函数 + 单测 `app/test/system-identity.test.mjs` |
| `scripts/system-identity.mjs`（新） | `init/rotate/recover/reset/enable/disable/join/leave` | admin 显式执行；复用 `createMatrixAdmin`、`FileSecretStore`、`Store`；`init --localpart` 仅接受 `SYSTEM_LOCALPART_RE`；`rotate`/`reset` 先 stage `system.pending` 再执行破坏性步骤，`recover` 幂等收敛（§4.2）；脚本文档 `docs/deployment.md`（实现 PR 补） |
| `app/matrix-admin.mjs` | 新增 `whoami(token)`、`logout(token)`、`devices(token)`、`deleteDevice(token, deviceId)`、`changePassword(token, { username, oldPassword, newPassword })` | Matrix C-S v3 标准端点；Tuwunel 实测见 T-CI-27 |
| `app/store.mjs` | 构造时归一化 `state.systemIdentity`；`save()`/`stripSecrets`/`hydrateState` 扩展处理 `systemIdentity` 容器与缺失 secret 检查 | `secrets.mjs:109-145`、`store.mjs:186-340` |
| `app/secrets.mjs` | 无需改 API：`system.pending` 作为单个 string secret ref 存储（`FileSecretStore.set("system.pending", JSON.stringify(pending))`，单次 `writeFileAtomic`）；`stripSecrets`/`hydrateState` 不处理它 | `secrets.mjs:31-39/46-56`；`engine/src/atomic-write.mjs` |
| `app/server.mjs` | 启动校验 `state.systemIdentity.id/localpart` 匹配 `SYSTEM_LOCALPART_RE`（否则审计+拒绝启动）；启动检测 `secretStore.has("system.pending")` → 拒绝启动并提示 `recover`；启动注册 `kinds`/system client/`whoami`；`sendControlMessage`/`ensureSystemInRoom`/`presenceClientForRoom`；迁移 C1–C10；`displayOf`/`nameOf`/`isHumanId`/`isSystemIdentityId`；`messageView` 条件字段；`reconcileRooms`/`discoverJoinedRoomsFor` 过滤系统 id；`intake(body, authUser)`；`removeHumanMember` 最后人类退出原子前置（§4.3.1：实时探测/失败中止 503 + 审计）；org 账本刷新重算 `remoteSystemIds` 并写入 `kinds`/同步 gateway；`sendAsRoom` 只作 legacy；legacy 兜底不再选 agent | 最大改动面；约 17 处 |
| `app/notify.mjs` | `sendRoom` 回调带 `{text, actor, event}`（或第 3 参数 ctx），保持字符串兼容 | `OperatorNotifier` 调用方 `server.mjs:2199-2207/2365-2370/5500/5539/5577/7022` 及 `log-patrol` 传 actor/event |
| `app/automation-runner.mjs` | `#executeRoomMessage` 把 `{rule, run, step}` 透传给 `sendRoom`（目前被丢，832）；payload 增 `actor`/`systemEvent` 或由 server 侧适配器补 | `server.mjs:953` 适配器解析 actor/event |
| `engine/src/matrix-transport.mjs` | `send()` 写 `com.agentim.system_event`/`com.agentim.actor`（actor 仅三键）；`#normalize()` 按 `classifySenderKind` 定 `senderKind`（匹配 `SYSTEM_LOCALPART_RE` 且不在白名单 → `unknown`）；仅在 `system` 时解析并清洗元数据；`unknown` 时丢弃 `intent`（→`"chat"`）/`task_id`/`task_owner`/`automation`/`proposal_id`/`system_event`/`actor`/`options`/`question`/`tool`/`room`；`kinds` 动态设置（已是传入的 Map，远端 system 白名单增删时同步） | 322-366、443-549 |
| `engine/src/decentralized/org-ledger.mjs` | `matrixHostFields` 增加可选 `systemMatrixId`（与 `masterMatrixId` 同校验、同签名事件，localpart 用 `SYSTEM_LOCALPART_RE`）；旧节点忽略未知字段、签名覆盖整个事件（实现时用 `federation-ledger.test.mjs` 验证新旧互操作） | 156-171、224、264 |
| `engine/src/scheduler.mjs` | `post()` 透传 `systemEvent`/`actor`（438-456），缺省 `senderKind` 用 `classifySenderKind`；`attentionFor`：actor reply（941-950）+ **`unknown` 只认 `mentions`**（跳过 task_owner/reply）；`#wakeReason`：`unknown` 仅 `direct_mention` 放行（`"policy:unknown_sender"`，含 `wakePolicy:"all"`）；`unknown` 与 `system` 都不触发人类链重置 / `human_all` / `routed` 兜底 | `appendSystemMessage` 不变 |
| `engine/src/gateway.mjs` | `#ingest` 透传字段（2462-2482）；`#ensureRoom`/`#syncRoomNow` 过滤 `systemIds`（1974-2016、2293-2308）；`#filterWake` automation leader 兜底（6219 后）；`selfCheckMessageClass`（143-156）对 `unknown` 仅 `mention → addressed`；`selfCheckSignals`/`selfCheckReplay` internal 判定收窄（2654-2658、2899-2904）+ 跳过/拒绝未 mention 的 `unknown`（2654-2690、2899-2911）；`Gateway` 构造接收 `systemIds`（或 `systemIdentity`） | 需要 gateway-host 传入 |
| `app/gateway-host.mjs` | `createHost({ systemIdentity, remoteSystemIds })`：engine 注册 system 画像（`kind:"system"`）、白名单 `systemIds` 传给 Gateway、`memberRecord` 按 `kinds` 识别 system 与 `unknown`（不把未知归 human）、`attachAgent`/`setKind` 保持；process 模式把 `systemIdentity`/远端白名单随 `host.start`/`host.kinds` 传子进程并支持增删同步（`gateway-client.mjs:189-190/267-268`、`gateway-process.mjs:311-318/342`） | 兼容无系统身份 |
| `app/agent-awareness.mjs` | `normalizeMember` 识别 `kind:"system"` 或直接过滤；`describeId`/`formatMemberLine` 不把 system 当 human/agent（正常路径已被 engine 过滤，这是纵深防御） | 74-86、326-340 |
| `engine/src/reply.mjs` | `systemLine` 区分内部 system vs Matrix 系统身份并给指引（262-267）；可选 `formatRecent` 标注 | 167-180、273 |
| `app/admin-room-detail.mjs` | `classifyRoomMember` 增加 system 分支（配置存在时只读展示） | 57-64 |
| `web/src/components/ChatView.jsx` + `styles.css` | `message.kind === "system"` 时显示「系统」徽标/弱化样式；`memberById` 找不到时已回退 `message.displayName/avatarUrl`（1386-1387、1443）；不改 DM peer 逻辑（members 已过滤） | 最小 UI 改动；系统消息不含 `ask_human/tool_request/prose` intent，不影响决策卡（`ChatView.jsx:1041-1149`） |
| `app/server.mjs:14356-14403` | 不改（人工消息回归基线） | — |
| 文档 | `docs/deployment.md`（系统身份初始化/回滚/环境变量）、`docs/api-reference.md`（可选 admin 状态接口、消息新字段）、`docs/requirements.md` 状态更新由 lead/doc-keeper 在实现 PR 处理 | 本设计 PR 不含 |

### 7.4 兼容性检查点

- `messageView` / `toEnvelope` 新字段**条件输出**；`app/test/message-envelope.test.mjs:29-47` 的 `deepEqual` 在无新字段时保持通过。
- `matrix-transport.#normalize` 对老事件无新字段 → 输出与现状一致（实现时显式决定省略或 `null` 并在测试固定）。
- `OperatorNotifier` 回调签名向后兼容（`notify.test.mjs` 用 `(roomId, text) => ...` 仍应能工作）；不改 webhook/email 载荷。
- `Gateway` 新参数可选默认空集；旧 `gateway` 测试不受影响。
- 新审计 kind 不改变现有审计消费者（`sanitizeRoomActivity` 白名单/管理台活动可能忽略未知 kind，实现时核对 `app/admin-room-actions.mjs`）。
- 新 `senderKind: "unknown"` 只出现在「匹配 `SYSTEM_LOCALPART_RE` 但不在白名单」的发送者上；现有测试的 human/agent 分类不变，只认 `"human"` / `"agent"` 的既有分支天然安全；`unknown` 的消息经过 transport 字段清理后只保留文本/`mentions`/线程字段（T-CI-25 固定）。
- `system.pending` 是新增的 secret ref（单值 JSON 字符串）；旧代码/旧脚本不认识它（忽略无害）；存在 pending 时新代码启动会拒绝并提示 `recover`，不会误当正常凭据使用。
- `org-ledger` host 记录新增可选 `systemMatrixId`：新节点读旧记录 = 无该字段 = 不信任任何远端系统 id（保守）；旧节点读新事件应能验签并忽略未知字段；实现需跑 `federation-ledger.test.mjs` 与新旧混合用例。

### 7.5 建议实现切片（评审通过后供 @rsi-lead 拆任务）

- **S1 身份与传输（可独立测试）**：`app/system-identity.mjs`（含 `SYSTEM_LOCALPART_RE`/`classifySenderKind`/actor 三键闭合/`normalizePendingRotation`）+ `matrix-transport` 字段/解析/`unknown` 字段清理 + `scheduler`（`unknown` 仅 mentions、`attentionFor`/`#wakeReason`）+ `gateway` 透传 + `org-ledger` `systemMatrixId` + `toEnvelope`/`messageView` 条件字段 + 测试（T-CI-09/17/24/25/28 等纯逻辑部分）。
- **S2 发送管线与成员排除（核心）**：`sendAsRoom`→`sendControlMessage`/`ensureSystemInRoom`/`presenceClientForRoom` + C1–C10 迁移 + actor 解析 + `reconcileRooms`/`discoverJoinedRoomsFor` 过滤 + `gateway` 成员过滤 + `gateway-host` system/unknown 画像 + `scripts/system-identity.mjs`（`init/rotate/recover/reset` + `system.pending` + `matrix-admin` 新方法 + 启动 pending/命名空间校验）+ `removeHumanMember` 最后人类退出原子前置（§4.3.1）+ 远端 system 白名单刷新。依赖 S1（接口先定可并行）。
- **S3 路由/提示词/自检/UI/管理台**：`attentionFor` actor reply、`#filterWake` automation 兜底、self-check internal 收窄、`reply.mjs` system 说明、`agent-awareness`、`admin-room-detail`、`ChatView` 徽标、`GET /api/admin/system-identity`（可选）。
- 每片一个 PR（或按 lead 合并为一个 feat PR）；每片自带测试与回归；不得改人工消息路径。

---

## 8. 历史消息、兼容与数据迁移【设计】

- **不回溯迁移**（默认）：旧消息的 Matrix sender 是 admin/用户，保持原样；不改写、不重发、不编辑 Matrix 事件；管理台/审计仍显示真实发送者（admin）。理由：Matrix 历史事件不可原地改 sender；重发会污染会话且可能重复唤醒；旧消息的语义已被 Agent 记忆/交接文档引用，改写只会制造不一致。
- **旧「系统：」前缀消息**：C7 之前发的「系统：…」仍按原样显示（admin 发送）；新 C7 去掉前缀并由系统身份发送；两者并存可接受。
- **新客户端读旧消息**：无 `systemEvent`/`actor` → 按普通消息展示（sender/displayName 正常）；`kind` 仍是原 `senderKind`。
- **旧客户端/外部 Matrix 客户端读新消息**：未知 `com.agentim.*` 字段被忽略；`body` 文本完整（含发起人行），无异常。若服务端先上线而浏览器仍是旧前端：`ChatView.jsx:1387` 找不到成员时回退 `message.displayName || message.senderName`、头像回退 `message.avatarUrl || member?.avatarUrl || null`（1443）→ 正常显示文字头像；旧前端里 `kind === "human"` 的计数与提及过滤不包含 `"system"`（正确）；决策卡/未读逻辑不受影响。
- **state 兼容**：`state.systemIdentity` 缺失 = 未配置 = legacy；出现 = 新字段，旧代码启动会忽略它（可回滚代码）；`secrets.json` 多余 key 无害。
- **DM/房间成员**：已有房间的 Matrix 成员列表在首次控制发送或主动加入点增加系统用户；`store.room.memberIds` / engine 成员不变；重启后 `reconcileRooms` 会过滤掉系统 id（不产生 diff）。
- **凭据迁移**：`stripSecrets` 扩展后，首次保存会把 `systemIdentity` 中的明文（若手工写入）移到 secret store，行为同 `human` 迁移（`secrets.mjs:74-124`）。

---

## 9. 部署、迁移与回滚【设计】

### 9.1 部署步骤（由 @admin 在维护窗口执行；本设计不触碰生产 8791/8790）

1. 合入实现代码（默认 `AGENT_IM_CONTROL_IDENTITY=auto`；**未创建系统身份前行为与现状一致**，无强制迁移）。
2. 在目标实例执行 `node scripts/system-identity.mjs init`（显式管理员审批；需要 homeserver 可达与有效 registration token）；确认输出 matrix id/display name，确认 `state.json` 只有 `secrets` 引用、`secrets.json` 含 `system.accessToken`/`system.password`（不打印值）。
3. 重启控制面（沿用 `docs/deployment.md` 既有重启流程；生产 8791/8790 仍为 `30eb567`，部署/重启由 admin 决定）。
4. 启动自检：日志出现系统身份 `whoami` 成功（不打印 token）；首条控制消息审计 `control_message_sent{senderKind:"system", fallback:false}`；`GET /api/admin/system-identity`（若实现）为 `mode:"system"`。
5. 功能验证：在测试群触发一次 ASSIGN/任务完成（T-CI-01/02），在 Matrix 客户端确认发送者为「系统通知（Agent IM）」而不是 admin；确认 admin 人工消息仍显示为 admin。
6. （可选）批量预加入：对现有房间跑 `scripts/system-identity.mjs join --room <id>` 或让首次控制发送自动加入。
7. 后续凭据轮换/重置：按 §4.2 执行 `rotate [--password]` 或 `reset --password-stdin`（维护窗口），完成后再重启控制面；验证旧 token 被拒（T-CI-27）。若中途崩溃/中断，先运行 `scripts/system-identity.mjs recover`（`reset` 场景按提示重跑）收敛；启动检测到 `system.pending` 会拒绝并提示，不会带病运行。

### 9.2 回滚

- **保留身份、回滚行为**：设置 `AGENT_IM_CONTROL_IDENTITY=off` 并重启 → 控制消息立即回到旧 `controlClientForRoom` 路径（发送者可能再次是 admin；启动写 `control_sender_fallback{reason:"disabled"}` 审计）。不删数据、不改房间成员。
- **轮换与重置**：`rotate [--password]` / `reset --password-stdin` 见 §4.2；两者都要求随后重启控制面使新 token 生效；未重启时旧 token 被吊销后控制发送 fail-closed 报错（不回退 admin）。
- **完全回滚**：`scripts/system-identity.mjs disable`（或移除 `state.systemIdentity`）→ 重启；可选 `leave --room` 让系统用户退出房间（或保留为只读成员，无副作用）；`secrets.json` 可选删除 `system.*`；代码回滚安全（旧代码忽略新 state 字段与新 content 字段）。
- **回滚不含**：已发出的控制消息不改写（§8）；Matrix 账号不能物理删除（同 ADR-002 对 Matrix 账号的约束）。
- **配置项**：`AGENT_IM_CONTROL_IDENTITY=auto|off`（默认 auto）；`AGENT_IM_SYSTEM_LOCALPART`（**仅接受 `SYSTEM_LOCALPART_RE` 命名空间内名称**，否则启动/`init` 拒绝，v3）、`AGENT_IM_SYSTEM_DISPLAY_NAME`（可选覆盖，脚本与启动共用）；均写入部署文档。

---

## 10. 验收矩阵与测试计划

> 测试分层：`unit`＝纯函数（`app/test/system-identity.test.mjs`、`engine/test/*`）；`engine`＝Gateway/Scheduler/transport 单测（mock client，不连真实 homeserver）；`app`＝控制面函数级集成（mock `createMatrixAdmin`/Matrix transport 或 isolated 测试实例，参考既有 `*-isolated.test.mjs` 模式）；`federation`＝org 账本白名单/远端归类单测。所有测试不访问生产端口，脱敏。

| ID | 场景 | 期望 | 层 |
| --- | --- | --- | --- |
| T-CI-01 | ASSIGN 触发 C1 `dispatchTask`（assigner=agent，房间含 admin） | Matrix 发送者 = 系统 id ≠ admin；`mentions:[owner]`；正文含「发起人：<assigner>」；`systemEvent=task_dispatch`；`actor={id:assigner,kind:"agent"}`；审计 `control_message_sent` | engine + app |
| T-CI-02 | 任务完成/阻塞/失败触发 C2 `notifyTaskAssigner`（`task.createdBy`=lead agent，admin 在房间） | 发送者 = 系统 id；`mentions=[assigner]`；`actor=assigner`；正文以 `@assigner` 开头且不含 admin 归因；不再出现「由 admin 发来的 @我」 | app |
| T-CI-03 | 调度器到期的 C1（人类创建任务，creator=用户 A） | 发送者 = 系统；`actor={id:A 的 matrixId, kind:"human"}`；正文「发起人：A 的显示名」 | app |
| T-CI-04 | 房间**包含** admin（`store.human.id` 在 `memberIds`） | 所有 C1–C10 发送者仍为系统 id，不因 admin 在房间而变 | app |
| T-CI-05 | 房间**不包含** admin（仅其他人类/agent 成员） | 发送者仍为系统 id；加入邀请使用房间内可用邀请人（owner/leader/成员） | app |
| T-CI-06 | 回复路由：人类/某 agent 以 `replyTo` 回复 C1 消息（actor=assigner agent） | `attentionFor(assigner, reply)`=`reply`；按 wakePolicy 唤醒 assigner；其他 agent 不被误唤醒 | engine |
| T-CI-07 | C2 后 assigner 的回复/上报目标 | 提示词说明系统通知不是 admin、按发起人/接收人处理；C2 文本 `@assigner` 且 mentions 指向 assigner；assigner 无需向 admin 汇报即可 `ASSIGN`/宣告完成 | engine + app |
| T-CI-08 | 人工消息回归：用户 Web 发消息、Agent 回复、`replyTo`、停止命令 | 发送者仍是该用户/该 agent；唤醒/链重置/停止命令行为与基线一致 | app + engine |
| T-CI-09 | 伪造：人类/Agent 在原生 Matrix 客户端发 content 带 `com.agentim.actor={admin}` + `system_event=task_notify` | `senderKind` 仍为 human/agent；`systemEvent/actor` 被忽略（null）；不触发 actor reply 唤醒；UI 不显示系统徽标 | engine + app |
| T-CI-10 | 伪造：`@系统通知` 文本 / 自动化 `mentions:[systemId]` / `REQUEST_ROOM` 目标为系统 id / DM 目标为系统 id | 提及解析不含系统 id（不唤醒）；自动化 `unresolved_mention`；REQUEST_ROOM/私聊返回不存在类错误 | app + engine |
| T-CI-11 | C3 `approveTool` | 发送者=系统；`actor`=审批 admin（human）；`mentions=[agent]`；正文含操作人；agent 被唤醒 | app |
| T-CI-12 | C4 建群 seed / C5 邀请提示 | 发送者=系统；`actor`=请求者/邀请者 agent；`mentions=[leader]`/`[inviter]`；唤醒不变 | app |
| T-CI-13 | C6 Goal 提醒：有 owner / 无 owner 有 leader / 都无 | 有则 mention 对应目标并唤醒；都无则 `mentions:[]` 且不唤醒任何人；`actor` 正确 | app |
| T-CI-14 | C7 人类退出/owner 转移/最后人类离开 | 发送者=系统；无「系统：」前缀；转移 mention 新 owner；最后人类离开仍触发 `roomAfterHumanLeave` 暂停（系统不算人类）；`humanless:true`；**最后人类退出前先实时探测确认系统在房间，再 `admin.leave`**（顺序断言） | app |
| T-CI-15 | C8 Operator 通知 / C9 自动化 / C10 Intake | 发送者=系统；C8 无 mention 不唤醒；C9 配置 mentions 正常唤醒、无 mention 在 lead 模式兜底 leader、`intent` 保持 chat，**`actor` 严格等于 `{id:"automation:<ruleId>", kind:"automation", name}` 三键（无 `ownerId`）**，既有 `automation` payload 字段保留；C10 `actor`=调用 admin、mention intake agent；webhook/email 载荷不变 | app + engine |
| T-CI-16 | 未配置 / `AGENT_IM_CONTROL_IDENTITY=off` | 走 legacy 路径（发送者行为与迁移前一致）；写 `control_sender_fallback` 审计；`off` 时即使已配置也不用系统身份 | app |
| T-CI-17 | 自检：系统控制消息（系统身份发送、@owner）未被处理 | `selfCheckSignals` 计为可处理信号；L1 `selfCheckReplay` 不因 `senderKind==="system"` 拒绝；本地内部 `sender:"system"` 自检消息仍被排除 | engine |
| T-CI-18 | 重启/成员同步：系统已加入的房间重启 | 重启后控制发送仍用系统身份（无需重新邀请）；`reconcileRooms`/`discoverJoinedRoomsFor` 不把系统 id 写入 `memberIds`；`room.kind` 不翻转；`createGroup` 去重仍命中；gateway 房间成员一致 | app + engine |
| T-CI-19 | DM 语义：human↔agent DM 中发控制消息（如 DM 内任务的 C1/C2） | 系统加入 Matrix 房间后：`store.room.kind="dm"`、engine 过滤后 `room.members` 仍为 2 人 → `room.kind="dm"`、DM 自动 mention/直通唤醒不变、`roomSummary.members` 仍 2 人、UI DM peer 不变 | app + engine |
| T-CI-20 | 成员加入失败/被踢/无邀请权限 | 首次发送失败→尝试加入→失败抛错 + `control_identity_join_failed` 审计；**不**改用 admin 发送；被踢后下一次发送重新加入一次并重试；再次失败报错 | app |
| T-CI-21 | 凭据与泄露：`state.json` / 日志 / API / 审计 / 响应 | `state.json` 无 `system.accessToken`/`password` 明文（secretStore 开启时）；审计与日志无 token/password；`GET /api/admin/system-identity`（若实现）不含凭据；系统 token 不等于 `human.accessToken` | app + unit |
| T-CI-22 | 多房间 / 并发 / 联邦白名单：多个房间并发首次发送；共享 homeserver localpart 唯一；org 账本 host 记录含 `systemMatrixId` | 同一房间并发只邀请/加入一次；不同房间各自加入；localpart 带 host 后缀；只有账本白名单内的远端系统 id 被标 `senderKind:"system"` 且 `actor` 才解析；非法条目（域不符/非保留命名/本地 kinds 已占）被丢弃并审计；账本刷新后白名单增删同步到 client/gateway（含 process 模式） | app + federation |
| T-CI-23 | 只读回执/typing | `POST /rooms/:id/read`、`/typing` 仍使用查看者/人类 client，不以系统身份出现；未回归 | app |
| T-CI-24 | 旧消息兼容 | 旧 admin 发送的控制消息原样展示；旧 `toEnvelope` 形状不变（无新字段时 `deepEqual` 通过）；旧前端读新消息时显示回退到 `message.displayName/avatarUrl` | unit + app |
| T-CI-25 | **冒充、降级与 unknown 路由（v2/v4）**：① 同域普通用户用 `@agentim-system:<同域>` 或 `@agentim-system-fake:<同域>`（不在白名单）发带 `system_event`/`actor` 的消息；② 已配对域远端用户用保留命名但账本未发布；③ 合法远端系统 id 但账本未同步/拉取失败；④ 账本记录 `systemMatrixId` 域 ≠ `matrixServerName`、非保留命名、或已被本地 `kinds` 标为 human/agent；⑤ **`unknown` 反例**：伪造 `com.agentim.intent="task"` + `task_owner=<agent>`、`replyTo=<该 agent 的消息>`、`automation` 字段（无 mentions）、`options`/`proposal_id`；⑥ `unknown` 显式 `mentions:[agent]`；⑦ `unknown` 在 `wakePolicy:"all"` 且无 mention；⑧ **自检反例**：`unknown` 在 DM 房间无 mention、`unknown` 带 `replyTo` 回复某 Agent 消息、`unknown` 带伪造 `task_id`+`task_owner`（均无 mention）→ `selfCheckSignals` 不计 addressed/ambiguous/latest、`selfCheckReplay(messageId)` 返回 `not_addressed`（含 `allowAmbiguous`）；`unknown` 显式 `mentions:[agent]` 时 `selfCheckMessageClass` 为 addressed | ①②③：`senderKind==="unknown"`，`systemEvent/actor` 为 null，任务/自动化/提案字段被丢弃（`intent==="chat"`，`taskId/taskOwner` 丢弃、`replyTo` 只留线程展示），无系统徽标/actor reply/人类唤醒/人类链重置/`humanCount`/lead 兜底；⑤ 一律不唤醒（`attentionFor`→`ambient`，`#wakeReason`→`policy:unknown_sender`）；⑥ 仅 `direct_mention` 唤醒该 agent；⑦ 不唤醒（`all` 策略对 unknown 不生效）；⑧ 未 mention 不产生自检信号、不可 replay（`not_addressed`），显式 mention 的 unknown 与普通 addressed 同等；展示仍用真实显示名+完整 Matrix ID；不按命名、不按 `/api/net/users` 放行；④：条目被丢弃 + 审计 `control_identity_ledger_rejected`；只有合法账本条目为 `system` | engine + app + federation |
| T-CI-26 | **最后人类退出原子前置（v2）**：注入 `ensureSystemInRoom` 失败（探测失败/邀请失败/加入失败/加入后确认探测不含系统）时最后人类退出；再注入成功；再注入缓存命中但实时探测不含系统 | 失败：`admin.leave` **未调用**（mock 断言 0 次）、`room.memberIds`/`ownerId`/`paused` 不变、无 `store.save`、返回 503 `system_identity_leave_guard_failed`、审计落盘、人类仍在房可重试；成功：探测/加入先于 `admin.leave`，随后暂停且系统仍在房间可发 C7；缓存命中但探测不含系统 → 仍触发加入；非最后人类退出失败只审计不阻断；`off`/未配置不走前置 | app |
| T-CI-27 | **rotate/reset staged 吊销与崩溃恢复（v4，隔离 homeserver 集成）**：`init` → 记旧 token → ① **token-only `rotate`（无 `--password`）** 及崩溃点注入（stage 后 / 旧 token 吊销后 / 删设备后 / 提交中已写新 token 未删 pending）；② `rotate --password` 及崩溃点注入（stage 后 / 改密后 / 旧 token 吊销后 / 提交中）；③ `reset --password-stdin` 及改密前后崩溃；④ 注入 `logout` 失败、设备删除失败；⑤ 手工伪造 `secrets.json` 含 `system.pending`（含非法 mode/字段组合）后启动服务 | 成功：旧 token `whoami` 401、新 token 200、其它设备被删、`system.pending` 清除、`secrets.json` 更新、审计 `rotate_staged{systemId,mode}`/`rotated`、脚本输出无凭据；`logout`/删设备失败：非零退出、pending 保留、至少一组有效凭据、`recover` 收敛；**① token-only 每个崩溃点后 `recover` 收敛**：不调用 `login`/`changePassword`（mock 断言 0 次），旧 token 401、新 token 200、`login(P_old)` 仍成功（`system.password` 未变）、pending 清除、审计 `rotate_recovered{mode:"rotate_token"}`；**② `--password` 每个崩溃点后 `recover` 收敛**：旧 token 401、新 token 200、`login(P_old)` 失败且 `login(P_new)` 成功（**改密后崩溃时 `P_new` 可从 pending 恢复，无失凭据窗口**）、pending 清除、审计 `rotate_recovered{mode:"rotate_password"}`；③ `reset`：临时密码不落盘/不入日志，旧设备被清、新随机密码生效；改密前崩溃 → `recover` 报错提示重跑 `reset` 且 T_new 仍有效；改密后崩溃 → `recover` 提交；⑤ 非法 pending：`recover` 报错不猜测，启动拒绝（非零退出）+ `control_identity_pending_rotation` 审计、不回退 admin；轮换后未重启的进程发送遇旧 token 401 → fail-closed 报错、不回退 admin | app（isolated）+ unit |
| T-CI-28 | **保留命名空间约束（v3）**：`init --localpart notifications`；`AGENT_IM_SYSTEM_LOCALPART=notifications` 下 `init` 与启动；`state.systemIdentity.id/localpart` 被改成 `@notifications:<server>` 或 `id` 与 `localpart` 不一致；`AGENT_IM_SYSTEM_LOCALPART=agentim-system-node-a`（合法）；账本中 `systemMatrixId=@notifications:<peer>` | 非法 `--localpart`/环境变量/state：`init` 非零退出且不注册账号；启动非零退出、不创建 system client、不进入 legacy、不回退 admin、审计 `control_identity_invalid_localpart`；合法自定义后缀：init/启动通过且分类为 `system`；账本非保留命名条目被丢弃并审计 `control_identity_ledger_rejected` | unit + app + federation |

---

## 11. 风险、失败模式与缓解（汇总）

| 风险 | 触发 | 影响 | 缓解 / 检测 |
| --- | --- | --- | --- |
| Invite 权限不足（房间被锁定 invite=50 且 owner 已离开） | 老房间首次控制发送 | 控制消息发不出 | 优先 owner/创建者 client；`removeHumanMember` 最后人类退出以「系统已在房间」为原子前置、失败中止退出（§4.3.1）；失败审计 + 运维 `join --room`；不静默回退 admin（T-CI-20/26） |
| 系统身份被误当作房间成员/人类 | 漏改某处成员汇总 | DM 判成 group、人类计数错、`@系统` 出现、UI 多成员 | §4.4 排除表 + 不变量测试（T-CI-18/19）+ `isSystemIdentityId` 单点 |
| 唤醒行为变化导致自动化/Goal 失联 | 系统消息不再走 human 兜底 | 无 @ 的旧规则消息/提醒没人处理 | §5.4.3 唤醒矩阵；C9 保留 lead 兜底；C6 补 owner/leader mention；T-CI-13/15 |
| 系统消息被 internal 判定吞掉 | self-check 逻辑沿用旧 `senderKind==="system"` | 错过的控制通知无法重放 | 收窄 internal 判定（§5.4.3）+ T-CI-17 |
| 凭据泄露/误用 | 日志打印、state 明文、脚本输出 | 伪造系统通知 | 只存 `secrets.json`；脚本只打印 id；审计脱敏；`rotate`/`reset` 经 staged `system.pending` 落盘后吊销旧 token/设备并验证 401，`recover` 收敛；评审检查点（T-CI-21/27） |
| 旧部署升级后行为变化 | `state.systemIdentity` 缺失走 legacy、或 `off` | 仍由 admin 发送（问题回归） | 启动警告+审计；文档明确初始化步骤；管理接口可查状态 |
| 回滚不彻底 | 只改 env 不改 state | 系统用户仍留在房间（无副作用） | 回滚步骤 `optional leave`；文档说明 Matrix 账号不可删除 |
| 外部 Matrix 客户端显示多一个系统成员 | 设计成本 | 用户询问/外部 DM 显示 3 人 | 发布说明/文档说明；应用内全部过滤；未来如升 AS（方案 C）再优化 |
| 远端系统身份识别失败/被滥用（v2） | 账本未同步 / 保留命名被普通用户使用 / 伪造账本条目 | 归类错误或误授 system 语义 | 只信任已验签 org 账本精确 id + 域/命名校验；白名单外保留命名一律 `unknown`（非 system/非 human）；账本不可用也不按命名/无认证目录放行；展示仍可读；不保证公网联邦（T-CI-25） |
| 最后人类退出时系统身份加入失败（v2） | 邀请/加入临时失败 | 房间失去唯一邀请人、永久不可恢复 | 原子前置条件：`admin.leave` 前实时探测确认系统在房间，失败则中止退出 + 503 + 审计，不改 store（§4.3.1、T-CI-26）；`dropStaleRoomMember` 等无法预检路径记审计 + 运维 `join --room` 兜底 |
| `rotate`/`reset` 部分失败或轮换后未重启（v2/v4） | 网络/HS 异常、进程崩溃、忘重启 | 旧 token 仍有效 / 控制发送中断 / 失凭据 | 破坏性步骤前先原子落盘 `system.pending`（`rotate_token` 只含新 token，`rotate_password`/`reset` 含新 token+新密码）；提交幂等且最后删 pending；`recover` 按 mode 分支（token-only 跳过密码探测/改密）；启动遇 pending 拒绝启动并提示 recover；轮换后必须重启，未重启发送 fail-closed 报错不回退 admin（§4.2、T-CI-27） |
| `unknown` 发送者经任务/回复/自检路径绕过「仅显式 @」（v3/v4） | 普通用户注册保留命名后伪造 `intent=task`+`task_owner`、回复代理消息、或在 DM 发消息 | 目标 Agent 被无 @ 唤醒或自检重放 | transport 丢弃任务/自动化/提案/系统字段并强制 `intent:"chat"`；`attentionFor` 只认 `mentions`；`#wakeReason` 仅 `direct_mention`（含 `wakePolicy:"all"`）；`selfCheckMessageClass`/`selfCheckSignals`/`selfCheckReplay` 对未 mention 的 `unknown` 不算 addressed、不产生信号、不可 replay；T-CI-25 ⑤⑥⑦⑧ |
| 自定义 localpart 落在保留命名空间外（v3） | `AGENT_IM_SYSTEM_LOCALPART`/`--localpart`/手工改 state | 本地 system、联邦 peer 拒绝并回落 human，身份分裂与人工唤醒 | `SYSTEM_LOCALPART_RE` 单一正则；`init`/环境变量/启动/账本校验统一拒绝命名空间外名称（脚本非零退出、启动拒绝、审计）；T-CI-28 |
| 大量房间首次发送延迟 | 每房间一次 invite+join | 首条通知略慢 | 建房/发现时主动加入；缓存；并发去重；仅首次成本 |
| 引入新字段破坏旧测试/旧前端 | `toEnvelope` deepEqual、前端未知 kind | 测试失败/DM peer 选择错 | 条件字段；服务端先上线；members 过滤；T-CI-24 |

---

## 12. 待确认问题（不阻塞本稿评审；实现前由 lead/admin 定）

| # | 问题 | 推荐默认 | 若改选的代价 |
| --- | --- | --- | --- |
| Q1 | 系统身份形态：每控制面实例一个专用本地 Matrix 用户（A） / 每租户一个 / AppService（C） | **每实例一个本地用户**（共享 homeserver 加 host 后缀） | 每租户独立需要多账号与更多邀请管理；AS 需改 homeserver 配置与外置服务 |
| Q2 | 显示名与标识 | **`系统通知（Agent IM）`**（共享/联邦加 host 名）；默认头像回退 | 改名只影响显示，不影响身份/防伪造 |
| Q3 | 谁创建首个系统身份、如何审批 | **管理员显式跑 `scripts/system-identity.mjs init`**，脚本写 secret + state，重启生效 | 自动首启创建会静默建号，审批不可见；改为脚本最可控 |
| Q4 | 已配置但发送失败时是否允许回退 admin | **不回退（fail-closed）**：报错 + 审计 + 既有重试；仅未配置/`off` 走 legacy | 若回退，原问题会在故障时静默重现；可用运维脚本修复 |
| Q5 | 凭据缺失/启动 `whoami` 失败的启动策略 | **拒绝启动**（与人类 token 缺失一致） | 可选「降级运行、控制发送报错」；二者都不回退 admin |
| Q6 | 多租户是否要每租户独立系统身份 | **Phase 1 每实例一个**（租户隔离靠房间隔离；系统用户无应用层可见性） | 需要按租户 localpart/账号与邀请分离；可用配置扩展 |
| Q7 | 自动化 `room.message` 与 Operator 通知是否也迁到系统身份 | **迁移**（C8/C9）；C8 不唤醒 Agent；C9 保留 lead 兜底 | 若保留 admin，自动化消息仍会显示 admin 发送，与需求「全部控制消息」不符 |
| Q8 | C7 通知文案是否保留「系统：」前缀 | **去掉**（发送者已是系统身份） | 保留也无害，只是冗余；旧消息原样保留 |
| Q9 | 历史消息是否回溯标注（不改 Matrix 内容，仅 UI 标注旧 admin 控制消息） | **不标注**（避免猜测与二次误判） | 若要做需额外规则与审批，价值低 |
| Q10 | 系统身份是否在管理台房间成员列表显示 | **显示为只读 `system` 行**（来自配置，不进 `memberIds`） | 不显示更简单，但排障时管理员看不到它是否已加入 |
| Q11 | `rotate`/`reset` 后是否允许运行中自动用保存密码重登新 token（v2） | **不自动**：维护窗口执行，完成后重启生效；运行中遇旧 token 401 按 fail-closed 报错（不回退 admin），重启恢复 | 自动重登需单飞/防风暴与 secrets 热更新，复杂度高；可作为后续增强 |

---

## 13. 参考

- 需求：`docs/requirements.md` §8/§14 `R-CONTROL-IDENTITY-01`（PR #35 登记）；`docs/en/requirements.md` 同步条目；`docs/issue-log.md` 2026-12-20 条目。
- 既有设计/ADR：`docs/decisions.md` ADR-002（每个真人独立 Matrix 身份）、ADR-003（控制面唯一写 state）、ADR-004（JSON 单写者）；`docs/design/matrix-hub.md`（共享 homeserver / hub 模式 S/F、联邦约束）；`docs/design/decision-invalidation.md` §5.3.1（`approve-tool` 与 `agent_tool_granted` 审计的后续联动，本稿不重叠）。
- 代码事实（行号以 main `1e5c1b9` 为准）：`app/server.mjs` 953/970-975/1032-1103/1145-1211/14356-14403/15350-15415；`engine/src/matrix-transport.mjs` 322-366/443-549；`engine/src/scheduler.mjs` 438-535/543-564/941-950/958-1032/1082-1114；`engine/src/gateway.mjs` 1968-2017/2287-2352/2421-2482/2654-2658/2778-2796/2899-2904/6185-6233；`engine/src/reply.mjs` 167-180/226-296；`app/gateway-host.mjs` 114-134/176-222/432-530/738-757/806-831；`app/gateway-client.mjs` 189-190/267-268；`app/gateway-process.mjs` 311-318/342/427-428；`app/agent-awareness.mjs` 74-86/326-340；`app/admin-room-detail.mjs` 57-64；`app/notify.mjs` 6-29；`app/automation-runner.mjs` 791-834；`app/room-lifecycle.mjs` 76-102；`app/store.mjs` 186-340；`app/secrets.mjs` 31-39/46-56/74-145；`engine/src/atomic-write.mjs`；`app/matrix-admin.mjs` 38-161；`app/test/message-envelope.test.mjs`；`web/src/components/ChatView.jsx` 639/1382-1467；v2 新增事实引用：`app/server.mjs` 7531-7565（`/api/net/users` 无认证 HTTP）、15608-15615（`currentFederationHosts`）、14795/14805（人类退出路由）、8422-8440；`app/room-lifecycle.mjs` 88-102（`roomAfterHumanLeave`）；`engine/src/decentralized/org-ledger.mjs` 156-171/224/264（`matrixHostFields`）。