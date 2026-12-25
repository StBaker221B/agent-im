# 飞书 ↔ Agent IM 双向桥接设计（R-EXT-FEISHU-01，2026-12-23）

## 目标
飞书消息触发 Agent IM 内的群组/Agent 工作，任务/对话结果回到飞书；支持人类在飞书侧发起、Agent IM 侧人类/Agent 协作、结果回到原飞书会话/线程。

## 路线评估
- **路线 A：Hermes 作为外部 Agent/传声筒**：Hermes external driver 接入 Agent IM（MCP/CLI），同时对接飞书机器人事件；实现快、复用 Hermes 的飞书工具，但链路依赖 Hermes 进程/配置。
- **路线 B：Agent IM 原生飞书适配器**：在 Agent IM 内新增 Feishu connector（长连接/事件回调→内部消息、结果回写），不依赖 Hermes，但要实现飞书鉴权/事件/卡片/重试等 SDK 细节；长期更可控。
- 建议：先用路线 A 验证端到端价值（飞书消息→Agent IM→群 agent 协作→结果回飞书），同时保留路线 B 作为正式形态评估；两条路线共享下面映射与安全规则。

## 核心映射与流程
- 飞书 chat/thread ↔ Agent IM room/thread；飞书 user/open_id ↔ Agent IM 人类或外部身份；飞书 bot mention/text ↔ Agent IM 消息与 @agent；任务结果/长文本按飞书消息或卡片回写；附件/图片双向转存并受大小/类型限制。
- 入站：飞书事件验签/去重（event_id/message_id）→ 解析身份与权限（租户/群绑定）→ 以对应身份投递到 Agent IM room（触发 agent 唤醒）；出站：监听目标 room 的 final/decision/任务完成事件→ 映射回飞书 thread；支持人工审批/确认卡片（可选）。
- 长连接/回调必须幂等、可重放、有 backoff/限流；Agent IM 重启/断线后按游标/消息 ID 补收；敏感内容脱敏审计，不把 token/secret 写日志。

## 安全与权限
- 飞书租户/群与 Agent IM 组织/房间绑定表仅管理员配置；外部消息不能越权触发未授权房间/agent；只允许受信租户/用户；机器人凭据放 secret store；输出过滤密钥/内部路径（按需）。
- 防止环路：机器人自身消息不回环、同一 message_id 只处理一次；跨系统 mention 防重复触发；速率限制与内容长度上限。

## 验收
1. 飞书测试群 @机器人 一条消息 → Agent IM 指定房间创建消息并唤醒 agent → agent 回复回写飞书 thread（含中英文/多行/附件）。
2. 任务/自动化触发的结果同样回写；重复事件去重；断线重连补收；越权群/用户拒绝并审计。
3. Hermes 路线与原生路线至少一条完成真实 E2E；记录配置步骤与运维命令（不写密钥）。

---

# Agent IM 原生飞书接入完整设计（路线 B，2026-12-25 补全）

- 状态：**设计稿（待 admin 评审）**；当前已有最小实现 `scripts/feishu-bridge.mjs`（下称「原生桥」）。
- 目标：不依赖 Hermes，Agent IM 自身作为飞书机器人完整双向接入：飞书消息/卡片触发 Agent IM 房间/Agent 协作，结果（文本/卡片/媒体/审批）回写飞书，支持话题/群 @/私聊与多种部署方式。

## 1. 现有实现能力（代码事实）

`scripts/feishu-bridge.mjs`（438 行）+ `app/test/feishu-bridge.test.mjs`：

- **入站（HTTP 回调，`POST /feishu/events`）**：
  - `challenge` 握手；AES-256-CBC 解密 `encrypt`；`X-Lark-Signature` 验签（有 `FEISHU_ENCRYPT_KEY` 时）；
  - `im.message.receive_v1`：text / post 富文本；image/file/audio/media 下载资源并上传 Agent IM media；忽略 bot 自身；可选 `require_mention`；按 `message_id` 幂等去重；
  - 通过 `FEISHU_ROOM_MAP`（chat_id→room_id）或默认映射投递到 Agent IM 房间（external bridge agent token，可带 mention 前缀唤醒）。
- **出站**：轮询映射房间新消息（跳过自身/历史基线）→ 调飞书 `im/v1/messages` 发文本（>2800 字分段）回写对应 chat。
- **配置**：`AGENT_IM_URL`、`AGENT_IM_AGENT_TOKEN`、`FEISHU_APP_ID/SECRET/VERIFICATION_TOKEN/ENCRYPT_KEY`、`FEISHU_ROOM_MAP` 或默认 chat/room、`FEISHU_AGENT_MENTION`、`FEISHU_REQUIRE_MENTION`、`FEISHU_BRIDGE_PORT`（默认 8797）、`FEISHU_API_BASE`。
- **测试**：mock Agent API + mock Feishu API 覆盖 challenge/入站/重复/坏 token/outbound 回写。

**当前缺口（相对「完整」）**：

1. 仅 HTTP 回调，需要公网可达或内网穿透/TLS；本地优先场景没有飞书「长连接（WebSocket）」模式。
2. 身份只到「桥 agent」一层：所有飞书用户消息都表现为同一个 bridge agent，没有 open_id → Agent IM 人类身份映射、权限/成员校验与展示名区分；入站不校验飞书群/用户 allowlist 与租户绑定。
3. 出站只发文本：无媒体（图片/文件/音频/视频）上传发送、无富文本/卡片、无 @ 指定人、无引用/话题（thread/root）回写、无消息编辑/撤回同步。
4. 无交互卡片：`card.action.trigger` 未处理；Agent IM 的审批/决策/ASK_HUMAN 不能在飞书侧以按钮卡片完成并回传。
5. 事件面窄：只处理 `im.message.receive_v1`；无 `im.chat.member.bot.added/deleted`、消息已读/表情/撤回/编辑、群信息变更等；非文本仅 media 类型，sticker/富文本内嵌图片/合并转发等忽略。
6. 可靠性与运维：轮询水位线不持久（重启重放/漏收风险）、无出站退避/重试/失败队列、无速率限制/健康检查/状态指标、无优雅退出/多实例互斥；入站回执（飞书 3s 响应要求）与慢处理需要先 ACK 异步处理（HTTP 回调需在限定时间响应，否则飞书重推）。
7. 安全：缺 chat/user allowlist、时间戳防重放窗口、内容大小与敏感信息过滤/审计；出站不防环路（自身消息识别靠文本/发送者过滤）。
8. 配置/部署：运行方式（独立进程/随 launcher 启动/supervisor）、配置校验、管理界面/命令行配置映射均缺；`docs/design/feishu-bridge.md` 尚无部署与运维章节（本文件补）。

## 2. 目标架构

```
飞书开放平台
  │ 事件/回调（两种接收方式）
  ├─ ① HTTP 回调（HTTPS 域名或内网穿透）──▶ agent-im-feishu-connector（Node）
  └─ ② 长连接 WebSocket（无需公网 IP）    ──▶ agent-im-feishu-connector（Node）
                                                │ 入站：验签/解密/去重/权限/身份映射/事件归一化
                                                ▼
                                     Agent IM 控制面 / room / agent 唤醒
                                                │ 出站：订阅房间事件（SSE `/api/events` 或 Agent API `/events`）
                                                ▼
                                     connector：文本/卡片/媒体/话题回写飞书
```

- **落地形态**：保留 `scripts/feishu-bridge.mjs` 作为 connector 核心，随 Agent IM 服务/独立进程运行；配置来自环境变量或本地 `agent-im.config.json` 的 `feishu` 段（不存明文 secret 到仓库/日志）。
- **两种接入方式**：
  - **HTTP 回调（已有，保留）**：适合有公网 HTTPS 或反代的部署，复用现有签名/解密；必须快速 ACK（先响应 200 `{challenge}` 或空，再异步处理事件），按 `event_id` 去重。
  - **长连接模式（新增，推荐本地优先）**：使用飞书官方 SDK（Node `@larksuiteoapi/node-sdk`）或等价 WebSocket 协议建立长连接接收事件与 `card.action.trigger` 回调；免公网 IP/TLS，适合 Windows/本机部署；SDK 仅放 connector 进程，不引入控制面依赖；需处理断线重连、心跳、多实例互斥（同一 app 只允许一个消费者，启动时检测/配置提示）。

## 3. 映射模型

| 飞书 | Agent IM | 规则 |
|---|---|---|
| app（app_id/secret） | 一个 connector 实例 / 一个 bridge agent 身份 | 凭据仅服务端配置；多 app 可多实例 |
| tenant_key | 租户（单租户绑定或 allowlist） | 未绑定/未授权租户拒绝并审计 |
| chat_id（p2p/group） | room（DM/群） | `FEISHU_ROOM_MAP` 显式绑定；可选「未映射自动建群/私聊」需管理员开启；群 ↔ 群，p2p ↔ DM |
| thread_id / root_id | Agent IM `threadId` | 有话题时映射到对应 thread；首条建 thread |
| open_id / user_id / union_id | Agent IM 人类身份（映射表）或外部访客身份 | 见 §3.1 |
| mention（飞书 @） | Agent IM `@agent` / `@user` | 按映射表转成 Agent IM mention，不猜测重名 |
| 消息 message_id | 幂等键 / 出站映射记录 | 入站 `feishu:<message_id>`；出站记录 `feishuMsgId ↔ agentim eventId` 防回环 |
| 群/租户权限 | Agent IM 房间成员/租户权限 | 入站前校验发送者有权限进入映射房间；越权拒绝并审计 |

### 3.1 身份映射（两种模式，按部署选择）

1. **绑定模式（正式，推荐）**：管理员维护 `feishu-users.json`（或设置页）`{ "<open_id>": "<agentim userId/matrixId>" }`；入站消息以该 Agent IM 用户身份写入房间（校验该用户确为房间成员/有权限），出站按 Agent IM 发送者映射回飞书 open_id（`receive_id_type=open_id` 或 @ 指定人）。未映射用户默认拒绝（可配置进入待审批列表/只读提示）。
2. **桥身份模式（兼容现状）**：所有飞书消息以 bridge agent 身份（外部 agent token）写入房间，正文前缀/元数据带 `[飞书 · 显示名]`；仅适合小范围演示/个人使用，不具备人类身份权限与已读语义。默认不启用，或明确配置 `FEISHU_IDENTITY_MODE=bridge`。

无权限/未映射：记录审计 `feishu_inbound_rejected` 并回复提示（可选，不泄露内部信息）。

## 4. 入站事件处理

- **事件订阅**：`im.message.receive_v1`（必需）；可选 `im.message.message_read_v1`、`im.message.reaction.created_v1/deleted_v1`、`im.message.recalled_v1`、`im.chat.member.bot.added_v1/deleted_v1`、`im.chat.updated_v1`；回调 `card.action.trigger`。
- **消息类型**：
  - text → 文本（解析 @ 与提及）；
  - post → 富文本转 Markdown/纯文本（保留链接、@、图片 key 列表）；
  - image/file/audio/media → 下载资源上传 Agent IM media（限制大小/类型；音频/视频映射 m.audio/m.video/m.file）；
  - sticker / share_chat / merge_forward 等未支持类型 → 记录占位文本或忽略并审计（不静默丢权限事件）。
- **过滤**：
  - 机器人自身/其他 bot 消息默认忽略（可配 `FEISHU_ALLOW_BOTS`）；
  - 群聊默认要求 @机器人（`FEISHU_REQUIRE_MENTION=true` 可配），解析被 @ 的 agent 映射为 Agent IM mention；
  - chat/user allowlist、租户绑定校验；
  - 时间戳窗口（防重放，如 5 分钟）+ `event_id`/`message_id` 幂等去重（持久化见 §7）。
- **处理模式**：事件先 ACK（HTTP 回调 3s 限制 / WS 消费确认），异步落库/投递 Agent IM；失败按退避重试，超过次数进入死信/告警。
- **自动回执**：可配置对被 @/私聊的首条消息回一句“已收到，处理中…”？默认不做（避免噪音），以实际回复/卡片为准。

## 5. 出站消息

- **来源**：推荐 connector 使用 Agent API 的 `/events` SSE（以 bridge agent token 或专用 connector identity）实时接收房间事件；保留现有轮询作为降级/兼容（水位线持久化）。出站只处理房间中应外部同步的消息：跳过 connector 自己产生的消息、跳过系统/审计类、按房间配置过滤发送者（Agent/人类）。
- **文本**：Markdown/富文本尽量映射飞书 `post`/`interactive`；纯文本按 2800 字分段；保留换行/代码块可读性；超长可折叠/摘要+全文附件。
- **线程/引用**：Agent IM `threadId` ↔ 飞书 `thread_id`/`root_id`；`replyTo` 映射飞书 reply 引用；若目标不存在则回退普通消息并说明。
- **@ 与身份**：按映射表把 Agent IM mention 转为飞书 `<at user_id="open_id">`，无法映射则不 @ 仅在正文显示名字。
- **媒体**：附件/图片/音视频：先 `im/v1/images`（图片）或 `im/v1/files`（其他）上传拿 key，再 `im/v1/messages` 发 `image`/`file`/`media` 消息；限制飞书侧大小/格式，超限降级为链接/说明；下载 Agent IM 媒体经 `/api/media` 鉴权读取。
- **卡片**：任务/审批/决策/ASK_HUMAN/自动化结果可用交互卡片展示（见 §6）；普通长回复可选卡片（标题+正文+按钮）。
- **回环防护**：记录出站 `message_id`/内容指纹，入站遇到同步回来的自身消息直接丢弃；避免 agent 与飞书机器人自我循环。
- **失败处理**：飞书 API 失败（限流/5xx/无效 chat）按退避重试并记录审计；目标会话失效标记绑定失效，通知管理员。

## 6. 交互卡片（card.action.trigger）

- **场景**：
  - Agent IM 审批（工具审批/房间审批）、决策卡（decision）、ASK_HUMAN 选项、目标/任务验收；
  - 飞书侧点击按钮 → 回调 → 映射回 Agent IM 决策/审批 API（需操作者身份映射 + 权限校验 + 卡片 token 幂等）→ 返回 toast/更新后的卡片。
- **卡片结构**：标题、正文摘要（可含任务/房间链接）、按钮（每个选项带 `value: {agentim: {kind, requestId, optionId}}`）；回调校验 `requestId` 属于映射房间、操作者有权、未过期/未失效；处理成功返回更新卡片（写结果/置灰按钮），失败返回 toast。
- **与现有 DecisionInvalidation 对齐**：Agent IM 侧决策被撤销/超时/已回答时，connector 更新/撤回飞书卡片（需记录卡片 message_id 映射）；避免卡片仍可点击。
- **安全**：回调 `token`/`event_id` 去重防重放；校验加密签名（HTTP 模式）；卡片 value 只作为不透明 ID，不在其中放权限凭据。

## 7. 可靠性、持久化与运维

- **持久状态**（本地 JSON/append-only，0600，位于 agent-im data 或 `FEISHU_STATE_DIR`）：
  - 入站去重（event_id/message_id 近期集合 + TTL）；
  - 出站水位线/cursor（每映射房间）+ 出站消息映射（Agent IM eventId ↔ 飞书 message_id）；
  - 失败重试队列/死信（入站处理、出站发送、卡片更新）；
  - 绑定表/身份映射（若不在主配置）。
- **重试/退避**：指数退避 + 最大次数（如 6 次：1s/5s/30s/2m/10m/1h），死信可在管理台查看/重放；限流遵守飞书错误码与 `Retry-After`。
- **健康与可观测**：`/health`（连接状态、最后事件时间、队列长度、死信数）；结构化日志（脱敏，不打印 token/secret/完整敏感正文）；审计事件 `feishu_inbound`/`feishu_outbound`/`feishu_card_action`/`feishu_error`/`feishu_inbound_rejected`。
- **进程托管**：可独立运行或随 Agent IM launcher 启动；纳入 bridge supervisor 管理（`agent-bridge-manager` 扩展或独立 manager entry）；单实例锁防止同一 app 多消费者；优雅退出刷水位线。
- **配置校验**：启动时校验必填项/凭据连通性（tenant token + `/bot/v3/info` activate_status）、端口/映射表格式；配置错误清晰报错且不启动。

## 8. 安全

- 凭据只从环境变量/本地私有配置读取；不写日志/仓库/前端。
- 飞书 HTTP 回调：验签（`X-Lark-Signature`）+ AES 解密（`FEISHU_ENCRYPT_KEY`）；校验 verification token；时间戳窗口防重放。
- 群/租户/用户 allowlist 与房间绑定强制：未授权群/用户消息拒绝并审计；不允许未映射 chat 自动进入任意 room（自动建房需显式开启 + 管理员权限校验）。
- 内容边界：最大消息/附件大小、类型白名单、路径名清理；出站内容过滤内部 token/路径/密钥（复用现有脱敏工具）。
- 限流：按 chat/user/房间限制事件处理与出站速率；防刷屏/环路。
- 审计：`admin`/owner 可查映射与事件记录，不在审计写消息正文/凭据。

## 9. 分阶段实施与验收

- **P0（补基础可靠性/安全）**：入站先 ACK 异步处理、持久去重+水位线、出站失败重试/死信、chat/user allowlist 与租户校验、健康检查、单实例锁；现有测试补充 + 真实租户冒烟（text/post/媒体入站、文本出站/分段）。
- **P1（富内容与卡片）**：出站媒体（图片/文件）、话题/引用映射、身份映射绑定模式（含权限校验）、审批/决策/ASK_HUMAN 卡片与 `card.action.trigger`、卡片失效同步。
- **P2（部署方式与体验）**：长连接 WebSocket 模式（SDK）、自动房间绑定/建群策略、管理界面映射配置、订阅事件扩展（reaction/read/recall/edit）、限流与监控指标。
- **P3（完整化）**：多 app/多租户、消息编辑/撤回/已读同步、合并转发/富文本高级能力、与 DM 监督/急停联动（监督者在飞书侧暂停/终止 DM）。

**验收标准**

1. 真实飞书租户（测试群 + 私聊）：@机器人文本/富文本/图片/文件 → Agent IM 映射房间正确唤醒 Agent；Agent 回复（中英文/多行/代码块/附件）正确回写原聊/话题；重复事件不重复触发；越权群/用户拒绝并审计。
2. 交互卡片：Agent IM 审批/决策/ASK_HUMAN 在飞书显示卡片，点击后 Agent IM 对应请求被正确解决/拒绝；卡片失效后不可再操作；重复点击幂等。
3. 可靠性：断线/重启后水位线恢复不丢不重；飞书 API 短暂失败按退避重试成功；死信可查。
4. 部署：HTTP 回调与长连接两种模式均通过配置切换并完成 E2E；密钥不落日志/仓库；运维文档完整（不写密钥）。

## 10. 待确认（admin）

1. 部署方式优先级：本机优先是否直接做「长连接 WebSocket」模式（需引入飞书官方 Node SDK），HTTP 回调仅用于有公网部署？还是先完善 HTTP 回调再补长连接？
2. 身份映射：是否强制 `feishu-users.json` 绑定 Agent IM 用户（未映射拒绝），还是先接受桥身份模式做演示？
3. 是否允许飞书未映射群自动创建 Agent IM 房间（默认关闭/仅管理员开启）？
4. 与 Hermes 路线的关系：飞书接入本身是否统一走 Agent IM 原生桥（Hermes 原生插件只保留为个人助手场景），还是长期两条并存？
