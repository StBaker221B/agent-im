# External Agent 接入 S1（身份与通道）接口契约

- 状态：S1 实现契约，供 @rsi-coder 实现、@rsi-reviewer 验收、@rsi-lead 拆解与 PR 核对。
- 依据：`docs/design/external-agent-access.md` v0 + @Admin 已批准决定：方案 A；D1 仅 agent owner/admin 可签发 token；D2 `driver` 默认 `gateway`、失联不自动回退；D3 先 S1 后 S2；D4 字段名 `driver`。
- S1 范围：Agent token 管理、`/api/agent/v1`（whoami / rooms / messages 读 + 发 / wait / ack）、`driver` 互斥、CLI/MCP 薄壳、审计与限流。
- 非目标（S2/S3）：tasks / knowledge / media 端点、SSE/WS 推送、租约与注册、外部宿主本地工具治理、任何 Matrix token 或人类凭据暴露。

## 1. 不变量

1. 凭据隔离：agent token 只用于 `/api/agent/v1/*`；人类 session/cookie 调 agent API 一律 401；agent token 调其余 `/api/*` 一律 401。
2. 驱动互斥：同一 agent 同一时刻只有一个驱动方。`driver=gateway` 时 agent API 只读（写端点 409）；`driver=external` 时 gateway 只把唤醒事件写入 inbox（pending），不排队、不建 turn、不拉 runtime。
3. 发送语义一致：外部发送复用 gateway 回复的同一套后处理（`parseReplyAllDetailed` → 任务/标记副作用 → outbound 发送 → 审计），不得另写简化版解析。
4. 游标只读：`messages`/`wait` 不改 inbox 记录；只有 `ack` 改状态（`read`/`processed`/`skipped`），永不删除记录。
5. 秘密只出现一次：明文 token 只在签发响应返回；审计/日志/错误只出现 tokenId、前缀、action，不出现 secret、正文或 hash。

## 2. 数据模型

### 2.1 `agent.driver` 与 presence

- `agent.driver`：`"gateway" | "external"`，缺省视为 `gateway`；持久化在 agent 记录；现有 agent 视图/卡片/`whoami` 返回该字段。
- `agent.lastSeenAt`（ms epoch）：外部 token 调 `whoami`/`wait`/`send`/`ack` 任一成功时刷新；按 agent 节流（≥60s 写一次即可），需重启保留（放 store 或 token 存储均可）。
- `externalStale`（计算字段，不单独持久化）：`driver === "external"` 且 `now - (lastSeenAt ?? 0) > AGENT_IM_EXTERNAL_STALE_MS`（默认 900000）且该 agent 有 pending inbox。S1 只在 `whoami` 与 agent 卡片 `/api/agents/:id/card` 暴露该布尔值；主动告警/通知不在 S1（见 §9）。

### 2.2 Agent token 记录

存储：`agent-tokens.json`（`dataDir` 下，原子写；等价持久化位置由 coder 定，但需重启保留、不得进 git）。

字段：`{ id, agentId, tenantId, name, tokenHash, prefix, scopes[], createdAt, createdBy, expiresAt, lastUsedAt, revokedAt }`

- 明文格式：`aim_agt_<id>_<secret>`；`id` 为 12 位 `[A-Za-z0-9]` 随机串；`secret` 为 32 字节 base64url（43 字符）；`tokenHash = sha256(完整 token)`（hex，比对用 `timingSafeEqual`）。
- 解析：`^aim_agt_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{32,64})$`；按 `id` 查表 → 校验 hash、`revokedAt`、`expiresAt`、agent 存在且未 deleted。
- `prefix` = 完整 token 前 12 字符，仅用于列表/审计辨认。
- S1 scopes：`agent:read`（`whoami` 任意有效 token 可调；其余读端点需要它）、`agent:send`（发消息）；签发默认 `[agent:read, agent:send]`；未知 scope → 400 `invalid_scope`。
- 过期：默认 30 天，`expiresInDays` 允许 1–90，超范围 400 `invalid_expiry`。
- 每 agent 活跃（未撤销未过期）token 上限 20 → 超出 409 `too_many_tokens`。

### 2.3 鉴权中间件（`/api/agent/v1/*`）

- 只读 `Authorization: Bearer aim_agt_<id>_<secret>`；不读 cookie/query。成功 → `req.agentAuth = { tokenId, agentId, tenantId, scopes }`，节流更新 `lastUsedAt` / `lastSeenAt`。
- 失败统一 401 `{ error: "unauthorized", code: "invalid_agent_token" }`（不区分不存在/过期/撤销/格式错，避免枚举）。
- 每个请求实时校验：agent 存在且 `status !== "deleted"`、租户一致、房间成员资格（房间类端点）。不得使用签发时快照。
- scope 不足 → 403 `{ error: "insufficient scope", code: "insufficient_scope", required: "<scope>" }`。
- 该前缀路由在人类 session 鉴权之前分流：不要求 session、不设 cookie。

## 3. Token 管理与切换 API（人类 session）

鉴权：复用 `canManageAgent(authUser, agent)`（owner/admin/admin grant；同租户普通 member 403 `forbidden`；跨租户按不存在 404）。

| 方法 | 路径 | 请求体 | 成功响应 |
|---|---|---|---|
| POST | `/api/agents/:id/tokens` | `{ name, scopes?, expiresInDays? }` | 201 `{ id, token, name, prefix, scopes, createdAt, expiresAt }`（`token` 仅此一次） |
| GET | `/api/agents/:id/tokens` | — | 200 `{ tokens: [{ id, name, prefix, scopes, createdAt, createdBy, expiresAt, lastUsedAt, revokedAt }] }` |
| DELETE | `/api/agents/:id/tokens/:tokenId` | — | 200 `{ ok: true, id, revokedAt }`；未知/不属于该 agent → 404 `token_not_found` |
| PATCH | `/api/agents/:id`（现有） | 增加 `driver?: "gateway" \| "external"` | 200 现有 agent 视图（含 `driver`） |

- `name` 必填，1–64 字符；非法 → 400 `invalid_name`。
- 撤销立即生效（下一次 agent API 请求即 401）；已撤销 token 重复 DELETE 幂等返回 200。
- 写审计：`agent_token_created` / `agent_token_revoked` / `agent_driver_changed`（`{ agentId, tokenId?, name?, scopes?, from?, to?, by }`；不记明文）。
- `driver` 非法值 → 400 `invalid_driver`；切换冲突见 §5。

## 4. Agent API（`Base: /api/agent/v1`）

通用：

- 请求/响应 `application/json`；时间为 ms epoch；`eventId`/`roomId` 为不透明字符串。
- 错误统一 `{ error, code }`；429 额外带 `Retry-After` 秒。
- 限流（按 token）：读 240/min；写 60/min；`wait` 并发 ≤2/token；可用 env 覆盖（建议 `AGENT_IM_AGENT_API_READ_RPM` / `AGENT_IM_AGENT_API_WRITE_RPM` / `AGENT_IM_AGENT_API_WAIT_CONCURRENCY`）。
- 审计：每个写操作写 `{ kind: "agent_api", tokenId, agentId, action, roomId?, eventId?, status }`；不记 text。

### 4.1 `GET /whoami`（任意有效 token）

200 `{ agent: { id, name, role, templateId, tenantId, driver }, scopes, lastSeenAt, externalStale, pendingInbox, serverTime }`；刷新 `lastSeenAt`。

### 4.2 `GET /rooms`（`agent:read`）

200 `{ rooms: [{ id, name, kind, memberCount, pendingInbox, lastMessageAt }] }`：仅该 agent 为成员且同租户的房间。

- `pendingInbox` = 该 agent 在该房间 inbox `status === "pending"` 的数量。
- `lastMessageAt` = 该房间主线最后一条消息时间（无则 null）。

### 4.3 `GET /rooms/:roomId/messages?after=<eventId>&limit=50`（`agent:read`）

- `limit` 1–100，默认 50。省略 `after` → 返回最近 `limit` 条（按 `createdAt` 升序）；带 `after` → 返回该事件之后的 `limit` 条（升序）。
- 200 `{ messages: [{ eventId, roomId, threadId, sender, senderKind, text, createdAt, mentions?, redacted?, truncated? }], nextCursor, hasMore }`。
  - `text` 单条最多 4000 字符，截断时 `truncated: true`；redacted 消息只给元数据（`redacted: true`，无 text）。
  - `nextCursor` = 本页最后一条的 `eventId`；空页返回原 `after` 或 null。
  - `after` 无法定位（不在该房间/已不可见）→ 409 `cursor_expired`（客户端去掉 `after` 重拉最近消息）。
- 非成员 → 403 `not_room_member`；房间不存在/跨租户 → 404 `room_not_found`。

### 4.4 `POST /rooms/:roomId/messages`（`agent:send`）

- Body：`{ text, replyTo?, threadId?, clientMessageId?, taskId? }`；`Idempotency-Key` 头与 `clientMessageId` 等价（头优先）。
- `text`：1–16000 字符；空白 → 400 `empty_message`；超长 → 400 `text_too_long`。
- `driver !== "external"` → 409 `{ error: "agent is driven by gateway", code: "agent_driven_by_gateway" }`（在任何副作用之前判断）。
- `replyTo` 不存在/不在该房间 → 404 `reply_target_not_found`。
- 幂等：key 按 `(agentId, key)` 记 24h；重复请求返回首次结果（200 而非 201）。key 1–128 字符。
- 语义：与 gateway 回复后处理相同（标记解析 + 任务/审批副作用 + outbound 发送 + 审计）。按解析结果返回：
  - 200 `{ action: "pass", sent: false, eventId: null }`（文本解析为 PASS/无终态消息）；
  - 201 `{ action: "message", sent: true, eventId, roomId, threadId, createdAt }`；
  - 其它终态按 gateway 同语义返回，并带 `sent` 布尔。
- `taskId` 可选：仅用于标记副作用（DONE/BLOCK 等）绑定任务；不传时与 gateway 无 taskId 时行为一致。任务端点本身属于 S2。
- 写入记 `agent_api` 审计。

### 4.5 `GET /wait?after=<cursor>&timeout=25`（`agent:read`）

- 长轮询该 agent 的 inbox 记录。`timeout` 0–30，默认 25，越界 400 `invalid_timeout`。
- `cursor`：对客户端不透明；服务端实现为 `v1:<createdAt>:<eventId>` 的 base64url；排序键 `(createdAt, eventId)` 升序。省略 `after` → 从保留窗口内最早记录开始（backlog）。
- 有新记录立即返回；否则等到超时返回空。≤1s 延迟可接受（轮询或事件唤醒均可）。不修改记录状态。
- 200 `{ events: [{ eventId, roomId, threadId, createdAt, status, statusReason, attempts }], nextCursor, hasMore }`（单批最多 20 条；`status` ∈ pending/read/processed/skipped/failed/undeliverable）。
- 非法 cursor → 400 `invalid_cursor`。每 token 并发 wait > 2 → 429 `{ code: "wait_concurrency_limit" }`；连接关闭即释放占用并结束等待。

### 4.6 `POST /inbox/:eventId/ack`（`agent:read`）

- Body `{ status: "read" | "processed" | "skipped" }`；其它值 400 `invalid_status`。
- 200 `{ ok: true, eventId, status }`（`status` 为生效后的值）。
- 规则：记录不存在或不属于该 agent → 404 `inbox_event_not_found`；`read` 不能覆盖已为 `processed`/`skipped` 的记录（保持原状态返回 200）；终态可覆盖终态（最后写入生效）；整体幂等。
- 只更新记录的 `status`/`reason=null`/`updatedAt`；不删除、不触发 turn。

### 4.7 错误码汇总

| HTTP | code | 场景 |
|---|---|---|
| 400 | `invalid_request` / `invalid_json` | 参数或 JSON 非法 |
| 400 | `invalid_scope` / `invalid_expiry` / `invalid_name` / `invalid_driver` | token 或切换参数非法 |
| 400 | `invalid_cursor` / `invalid_timeout` / `invalid_status` | wait/ack 参数非法 |
| 400 | `empty_message` / `text_too_long` | 发送文本非法 |
| 401 | `invalid_agent_token` | 缺 token/格式错/不存在/过期/撤销 |
| 403 | `insufficient_scope` / `not_room_member` / `forbidden` | scope、房间成员、token 管理权限 |
| 404 | `room_not_found` / `reply_target_not_found` / `inbox_event_not_found` / `token_not_found` / `agent_not_found` | 目标不存在或跨租户 |
| 409 | `agent_driven_by_gateway` / `agent_has_active_turn` / `cursor_expired` / `too_many_tokens` | 状态冲突 |
| 429 | `rate_limited` / `wait_concurrency_limit` | 限流/并发（带 `Retry-After`） |

## 5. 驱动切换与网关行为

- 切换入口：`PATCH /api/agents/:id { driver }`（owner/admin）。
- `gateway → external`：该 agent 有 running turn → 409 `agent_has_active_turn`（先等结束或 interrupt）。已排队/已调度但未启动的 wake：首选取消并保留 inbox `pending`（reason `pending_after_switch`）；若现有队列接口难以安全取消，可退化为同样返回 409 并在 PR 说明。底线：切换成功后不得再启动 turn。
- `external → gateway`：直接切；inbox 中 pending 记录保留，不自动回放（避免重复）；后续由 owner/admin 或重放机制处理。
- `external` 期间：唤醒条件命中 → `#recordInbox` 写 pending（reason 如 `external_driver`），**不**进入 lane、不建 turn、不调用 runtime、不写 `sent` 状态；自检/重放等触发路径同样受 driver 约束（入口以合并 P1-S1 后的 gateway 为准：`#scheduleBusTurn` 与自检 replay 路径）。
- 所有切换写审计 `agent_driver_changed` `{ agentId, from, to, by }`。
- 参考：`gateway.activeTurnSnapshot()` 可用于 409 判定。

## 6. CLI 与 MCP 薄壳（S1 最小集）

- `scripts/agent-im-client.mjs`：
  - 配置：`AGENT_IM_URL`（如 `http://localhost:8791`，必须显式给出）与 `AGENT_IM_AGENT_TOKEN`（或 `--config <0600 文件>`）；token 不得出现在 argv、日志、错误输出、shell 历史。
  - 命令：`whoami`、`rooms`、`read <roomId> [--after <eventId>] [--limit N]`、`send <roomId> (--text <t> | --stdin)`、`wait [--after <cursor>] [--timeout S]`、`ack <eventId> --status read|processed|skipped`。
  - stdout 仅输出 API JSON；失败时 stderr 输出 `{error, code}`、退出码 1；不重试、不缓存。
- `scripts/agent-im-mcp.mjs`：stdio MCP server；工具 `agentim_whoami` / `agentim_rooms` / `agentim_read` / `agentim_send` / `agentim_wait` / `agentim_ack`，每个 1:1 映射一个端点；返回 JSON 文本；错误以工具错误返回 `code`；无本地状态、不扩权。

## 7. 验收与测试点（rsi-reviewer 独立复跑）

- T-E1 token 生命周期：owner/admin 可签发；同租户非 owner 403；明文只出现一次；list 无明文/无 hash；revoke 后立即 401；过期 401；重启后仍生效。
- T-E2 鉴权隔离：人类 session/cookie 调 `whoami` → 401；agent token 调 `/api/agents` 或其它 `/api/*` → 401；缺/错 token → 401 且响应不区分原因；仅 `agent:read` 的 token 调 send → 403 `insufficient_scope`。
- T-E3 实时授权：token 访问非成员房间 → 403；成员被移出后下一请求即 403；ack 他 agent 的 inbox 事件 → 404。
- T-E4 driver 互斥：默认 gateway 时 send → 409 `agent_driven_by_gateway` 且无消息落库；切 external（running turn 时 409；无 turn 成功 + 审计）；external 期间 @ 该 agent 只产生 inbox pending、runtime/turn 调用数为 0；切回 gateway 行为恢复。
- T-E5 发送语义一致：外部 send 带 `DONE:`/`TASK:`/`ASSIGN:` 等标记与 gateway 驱动同样生效；解析为 `PASS` 时 `sent:false` 且无房间消息。
- T-E6 幂等：同 `Idempotency-Key` 重放返回同一 `eventId`，只发一条；不带 key 两次发两条。
- T-E7 wait/ack：ack 前 `wait` 能读到且状态不变；`after` 游标不重不漏；无 `after` 返回 backlog；超时返回空；`read` 不回退终态；重复 ack 幂等；非法 cursor 400。
- T-E8 重启：重启后 token、driver、lastSeenAt、inbox 保留；cursor 仍可解析。
- T-E9 限流并发：超读写上限 429 + `Retry-After`；每 token 第 3 个并发 wait → 429 且断开后释放。
- T-E10 审计/脱敏：审计含 tokenId/action 不含 secret/正文；`npm run check:redaction` 通过；日志/错误不回显 token。
- T-E11 CLI/MCP：CLI 命令冒烟（对本地实例）输出纯 JSON；MCP 工具 6 个且 1:1 映射；token 错误时退出码 1、stderr 无 token。
- T-E12 回归：gateway 驱动 agent 的收发/turn、P1-S1 自检测试、现有定向测试全部通过。

## 8. 实现边界建议（非强制，供 coder 取舍）

- 新增：`app/agent-tokens.mjs`（或等价模块：存储 + 签发/撤销/校验）；`app/agent-api.mjs` 或 server.mjs 内路由组；`scripts/agent-im-client.mjs`、`scripts/agent-im-mcp.mjs`；`app/test/agent-tokens.test.mjs`、`app/test/agent-api.test.mjs`。
- 修改：`app/server.mjs`（路由分流、token 端点、`PATCH /api/agents/:id` 的 driver 校验、agent 卡片字段）、`engine/src/gateway.mjs`（driver 短路、外部发送复用回复后处理）、`app/store.mjs`（driver 默认值/持久化、lastSeenAt）；公开字段有变则同步 `docs/api-reference.md`。
- 不要碰：Matrix token、人类 session 结构、gateway 驱动的正常调度路径。

## 9. 假设与待确认

- 假设 A：S1 的“通道”包含 `POST /rooms/:roomId/messages`（发送），任务/知识/媒体端点留 S2。
- 假设 B：S1 只暴露 `externalStale` 字段，不内置主动告警通道（告警/通知留给 ops 或 S2 评估）。
- 假设 C：cursor 格式对客户端不透明，可随实现调整，但保持“不回退、不重复”的语义。
- 待确认（lead/coder）：`driver` 切 external 时对“已排队未启动 turn”的处理——按 §5 首选保留 inbox pending；若实现成本高可改为 409 并在 PR 说明。
