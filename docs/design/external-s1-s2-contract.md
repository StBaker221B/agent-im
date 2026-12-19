# External Agent 接入 S2 契约（tasks / knowledge / media + 推送 + 租约）

- 状态：S2 实现契约草案，供 @rsi-lead 定稿需求、@rsi-coder 实现、@rsi-reviewer 验收。
- 依据：`docs/design/external-s1-contract.md`（S1 实现基线：main `de368f3`）、`docs/requirements.md` §10、lead 任务 task-mxu9xlpw-345eca。
- S2 范围：`/api/agent/v1` 的 tasks / knowledge / media 端点；SSE 事件流；外部租约与失联/恢复语义；S1 遗留风险（幂等 key 仅内存、external 发送不支持媒体）的处理口径；CLI/MCP 同步薄壳；验收用例与测试建议。
- 非目标（S3+）：外部宿主本地工具的 ToolGate 治理、细粒度 scope 体系、knowledge 写入/版本/RAG、新增任务写端点（claim/DONE 等继续走消息标记）、分块上传/多附件、WebSocket 双向协议、主动推送通知（邮件/IM 告警）、Matrix token 或人类凭据暴露、去中心化/Lite。
- 沿用 S1 约定：`Base: /api/agent/v1`；JSON；时间 ms epoch；错误 `{ error, code }`；429 带 `Retry-After`；写操作审计 `kind: "agent_api"`，不记正文/secret/字节。

## 1. 结论

推荐 **方案 A：在现有 `/api/agent/v1` 上扩展，不新建协议层、不新增 scope**。

| 能力 | S2 方案 | 关键理由 |
|---|---|---|
| tasks | 只读 `GET /tasks`、`GET /tasks/:id`、`GET /tasks/:id/events`；写操作继续走 `POST /messages` 的 `CLAIM/RELEASE/DONE/BLOCK/FAIL/ASSIGN/TASK` 标记 | 标记解析已复用 gateway 同一套后处理，零语义漂移；不新开任务写端点 |
| knowledge | 只读 `GET /knowledge`（token 绑定 agent，无 `:agentId`） | 最小能力；写知识风险高，留 S3 |
| media | 消息项加 `attachments` 元数据；`GET /media?uri=` 下载；`POST /rooms/:roomId/media` 上传（JSON base64） | 复用现有 upload/媒体索引；**不**把本地路径解析扩到外部 API |
| 推送 | SSE `GET /events`，与 `wait` 共用不透明 cursor 与 inbox 数据源 | 纯 HTTP、同 Bearer 鉴权、`Last-Event-ID` 天然重连；服务端已有 `/api/events` SSE 先例，无新依赖 |
| 租约 | 可选独占租约 `POST /lease`（acquire/renew/release）；有活跃租约时写操作需 `X-Agent-Lease`；无租约行为同 S1 | 不破坏 S1 客户端与测试；重启清空不会双持有；driver 不因租约过期自动回退（维持 D2） |
| 幂等 | 建议把 send 幂等结果从内存 Map 升级为持久化最小记录（不存正文）；media 上传支持同 `Idempotency-Key` | 外部客户端跨重启重试是真实场景；成本小 |
| scope | 读端点复用 `agent:read`、写端点复用 `agent:send` | S1 已签发 token 直接可用，无迁移 |

## 2. 不变量（继承 S1 + S2 新增）

1. S1 五条不变：凭据隔离、驱动互斥、发送语义一致、游标只读、秘密只出现一次。
2. **S2 读端点零副作用**：tasks / knowledge / media 下载 / events 不改任务、inbox、知识；仅节流刷新 `lastSeenAt`/`lastUsedAt`。
3. **资源级鉴权**：只返回 token 所属 agent 同租户且有权限的资源；跨租户/非成员与不存在不可区分（404），不泄露存在性。
4. **不扩大写能力**：tasks、knowledge 只读；写入口只有 S1 的 `POST /messages`（含标记副作用）与 S2 新增的 `POST /rooms/:roomId/media`、lease、ack。
5. **外部 API 不读服务器本地文件**：external send/upload 不接受、不解析本地路径或 `file://`；媒体只能显式上传字节。`extractLocalImages` 仍只属于 gateway 驱动回复路径。
6. **租约不是凭据**：leaseId 只用于同 agent 内部互斥；不写审计/日志/错误响应；审计只记 `clientId`（标签）与时间。

## 3. 资源可见性（权限模型）

- 身份：`req.agentAuth = { tokenId, agentId, tenantId, scopes }`（S1 中间件，不变）；`agent = store.agent(agentId)`，实时校验未删除、租户一致。
- **tasks 可见** = 同租户 且满足任一：
  - `task.owner === agent.id`；或 `task.claim?.agentId === agent.id`；或 `task.createdBy === agent.id`；
  - `task.roomId` 存在，且该房间 `memberIds` 含 `agent.id`（与人类 `canSeeTask` 的房间口径一致）。
  - 不满足 → 列表不返回；详情/事件 404 `task_not_found`。
- **knowledge 可见**：仅 `agent.id === token.agentId` 的 knowledge snapshot；不接受 agentId 参数，无法读别的 agent。
- **media 可见**：`mediaIndex.roomsFor(mxc)` 中存在一个房间：同租户且 `memberIds` 含 `agent.id`；否则 404 `media_not_found`（不区分未索引/无权）。
- **上传/写**：与 `POST /messages` 相同——房间存在且同租户（否则 404 `room_not_found`）、agent 为成员（否则 403 `not_room_member`）、`driver === "external"`（否则 409 `agent_driven_by_gateway`，在任何副作用之前判断）。

## 4. Agent API S2 端点

通用（沿用 S1）：读限流 240/min、写限流 60/min（按 token）；`wait` 并发 ≤2/token，新增 `events` 并发 ≤2/token（独立计数）；审计 `agent_api { tokenId, agentId, action, roomId?, eventId?, status }`。

### 4.1 Tasks（只读，`agent:read`）

- `GET /tasks?status=&roomId=` → 200 `{ tasks: [...taskView], total, truncated }`
  - `tasks` 为可见任务，`taskView` 与人类 `GET /api/tasks` 同形（已去掉内部 `decompositionKeys`），按 `updatedAt` 降序、并列按 `id` 升序；最多 500 条，超出 `truncated: true`。
  - `status`：逗号分隔的任务状态白名单（`pending,active,blocked,awaiting,done,failed,cancelled` 等现有值）；非法 → 400 `invalid_request`。
  - `roomId`：只返回该房间任务；房间不存在/跨租户 → 404 `room_not_found`；非成员 → 403 `not_room_member`。
- `GET /tasks/:taskId` → 200 `{ task, artifacts, verificationHistory }`
  - `artifacts` 投影为公开字段 `{ id, kind, ref, title, url, agentId, createdAt }`（不返回内部路径/本地工作区字段）；`verificationHistory` 同现有结构。
  - 不可见/不存在/跨租户 → 404 `task_not_found`。
- `GET /tasks/:taskId/events` → 200 `{ events: [...] }`（与人类 `GET /api/tasks/:id/events` 同形，含可见性/租户校验）；不可见 → 404。
- **不提供任务写端点**：`POST/PATCH/DELETE /tasks*` 在 agent 前缀下不存在 → 404 `invalid_request`。写路径：
  - `POST /rooms/:roomId/messages` 的标记（`CLAIM: <taskId>`、`RELEASE: <taskId>`、`DONE:`/`BLOCK:`/`FAIL:` 显式或隐式绑定、`TASK:` 创建、`ASSIGN:`、`ARTIFACT:` 等）继续走 gateway 同一后处理（S1 不变量 3）。
  - 首次 `GET /tasks` 与标记副作用的一致性由 T-S2-3 验证。
- 审计：GET 不写审计（与 `messages` GET 一致）。

### 4.2 Knowledge（只读，`agent:read`）

- `GET /knowledge` → 200 `knowledgeSnapshot(agent)`：`{ files: [{ name, chars, bytes, content }], identityFiles: [{ name, chars }], archives, limits, totalChars }`（与人类 `GET /api/agents/:id/knowledge` 同形）。
- token 绑定 agent；无 `:agentId` 变体；`POST/PUT/DELETE /knowledge*` → 404 `invalid_request`（写留 S3）。
- scope 不足 → 403 `insufficient_scope { required: "agent:read" }`。

### 4.3 Media

**消息项新增附件字段**（`GET /rooms/:roomId/messages`，向后兼容）：

- 有附件（`msgtype !== "m.text"` 且 `url` 非空）时追加：
  `attachments: [{ kind: "image"|"audio"|"video"|"file", msgtype, url, name, mimetype, size }]`
  - `kind` 由 `msgtype`/`mimetype` 映射（`m.image→image`、`m.audio→audio`、`m.video→video`、其它→`file`）；`url` 为 `mxc://`；`name/mimetype/size` 取消息的 `fileInfo`（缺失为 null）。
- 纯文本消息不出现 `attachments`（响应形状与 S1 一致）。
- `redacted` 消息仍只给元数据 + `redacted: true`。

**下载：`GET /media?uri=<encodeURIComponent(mxc://...)>`（`agent:read`）**

- `uri` 非 `mxc://<server>/<id>` → 400 `invalid_media_uri`。
- 可见性见 §3；不可见 → 404 `media_not_found`（不泄露存在性）。
- 200：原始字节；响应头沿用 `/api/media`：`Content-Type`、`Content-Length`、`Cache-Control: private, max-age=3600`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Accept-Ranges: bytes`；支持 `Range`（206/416 语义同 `/api/media`）。
- 上限：`AGENT_IM_AGENT_API_MEDIA_MAX_BYTES`（默认 20MB）→ 超出 413 `media_too_large`；下载在内存缓冲（现有 `downloadMedia` 行为），下限保护即可。
- 不计入写审计；拒绝访问可写 deny 审计（可选）。

**上传：`POST /rooms/:roomId/media`（`agent:send`）**

- 前置：房间同租户且成员（404/403）；`driver === "external"`（409 `agent_driven_by_gateway`）；有活跃租约时 `X-Agent-Lease` 必须匹配（409 `lease_held`）。
- Body（JSON，同人类 `POST /api/rooms/:id/upload` 形状）：`{ filename, contentType, data, text?, threadId? }`
  - `filename` 1–200 字符；`contentType` 1–120 且按 `attachmentMsgtype` 归类（image/audio/video/file）；`data` 为 base64；`text` 为 caption，≤4000 字符（超出 400 `text_too_long`）；`threadId` 仅允许 `"main"`（其它 400 `invalid_request`）。
  - 空文件 → 400 `empty_file`；base64 非法 → 400 `invalid_request`；超过 `uploadMaxBytes`（沿用 `AGENT_IM_UPLOAD_MAX_MB`，默认 25MB）→ 413 `file_too_large`；请求体上限按 base64 膨胀后的 1.4 倍设置，超出 413。
- 语义：以该 agent 身份上传字节到 Matrix，再向房间主线发附件消息（与人类上传相同：`msgtype` 按类型、`text`=caption 或 filename、`mentions` 从 caption 解析、`url`=mxc、`fileInfo={mimetype,size,name}`）。发送复用 agent 出站路径（审计/序列化按现有 agent outbound 处理）。
- 200/201：201 `{ eventId, roomId, threadId: "main", msgtype, url, fileInfo: { mimetype, size, name }, mentions, createdAt }`。
- 幂等：支持 `Idempotency-Key`（与 send 同语义；缓存键加命名空间 `media:` 防与 send 冲突；重复请求返回首次结果 200）。
- 审计：`agent_api { action: "media_upload", roomId, eventId, status }`；不记字节、不记 caption 正文。
- 明确不做：本地路径/URL 抓取；分块上传（人类 chunked 接口不映射）；多附件一条消息（留 S3）。

### 4.4 SSE 事件流 `GET /events`（`agent:read`）

- 请求：`GET /api/agent/v1/events?after=<cursor>`，`Authorization: Bearer`（仍只读 header，不放 query/cookie）。
- 游标：有效游标 = `Last-Event-ID` 头 ?? `after` 参数 ?? 无（`Last-Event-ID` 优先，符合 SSE 重连语义）。游标格式与 `wait` 完全相同（`v1:<createdAt>:<eventId>` base64url，对客户端不透明）；非法 → 在写响应头**之前**返回 400 `invalid_cursor`（JSON，不是事件流）。
- 响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive`、`X-Accel-Buffering: no`（同现有 `/api/events`）。
- 建立后立即发送：
  - `retry: 3000`
  - `event: ready` + `data: { serverTime, cursor: <有效游标或 null> }`
- 记录推送（每条 inbox 记录一条 SSE 事件，按 `(createdAt, eventId)` 升序，与 `wait` 同一排序/同一条记录形状）：

```
id: <encodeAgentCursor(record)>
event: inbox
data: {"eventId","roomId","threadId","createdAt","status","statusReason","attempts"}
```

  - `id:` 为该记录的 cursor，与 `wait` 的 `nextCursor` 可互换：客户端把 `Last-Event-ID` 或 `after` 直接给 `wait`/`events` 都成立。
  - 重放：带游标连接 → 先重放游标之后的全部记录（含已 processed/skipped 的记录，`status` 字段如实返回）；**省略游标 → 与 `wait` 省略 `after` 一致，从保留窗口内最早记录开始（backlog）**。
  - 实时：游标之后的新记录 ≤1s 内推送（实现可复用 `wait` 的 150–300ms 轮询 `inboxList`，或在 gateway 加进程内事件通知；契约不限定）。
  - 心跳：每 15–20s 写 `: ping\n\n` 注释行。
  - 语义：**at-least-once**；重连从最后 `id:` 续读不丢不重；若客户端未更新游标可能重复 → 按 `eventId` 去重。事件流只读 inbox，不改状态；仍需 `POST /inbox/:eventId/ack`（S1 不变）。
  - 并发：每 token 同时 ≤ `AGENT_IM_AGENT_API_STREAM_CONCURRENCY`（默认 2）；超出 → 429 `stream_concurrency_limit` + `Retry-After: 1`；连接关闭立即释放。`wait` 用独立名额，互不占用。
  - 生命周期：服务端可在 `AGENT_IM_AGENT_API_STREAM_MAX_MS`（默认 30 分钟）后主动结束流，客户端凭 `Last-Event-ID` 重连；服务重启/关闭同样由客户端重连恢复。
- `wait` 保留且语义不变；两者是同一事件流、同一游标的两种取法：常驻宿主用 `events`，脚本/一次性任务用 `wait`。
- 审计：不写审计（同 `wait`）。

### 4.5 租约 `/lease`（任意有效 token；`driver` 必须 external）

目的：同一 agent 的多个外部客户端进程之间做**可选**独占互斥；与 S1 的 `driver` 互斥（gateway vs external）互补。

- `POST /lease`，Body `{ clientId, ttlMs? }`
  - `clientId` 1–64 字符 `[A-Za-z0-9._-]`（建议 `hostname-pid-随机4位`）；非法 → 400 `invalid_client_id`。
  - `ttlMs` 默认 `60000`，允许 1000–300000（1s–5min）；越界 → 400 `invalid_ttl`。
  - 无活跃租约、或当前租约已过期、或当前租约的 `clientId` 相同 → 200 `{ leaseId, clientId, ttlMs, expiresAt }`（`leaseId` 为 24–43 字符不透明随机串，只在本次响应返回，不落审计/日志；同 clientId 重取会换发新 leaseId，旧 leaseId 立即失效）。
  - 他人持有且未过期 → 409 `lease_held` + `{ expiresAt }` + `Retry-After` 秒（`ceil((expiresAt-now)/1000)`）；不返回对方 clientId/leaseId。
  - `driver === "gateway"` → 409 `agent_driven_by_gateway`。
- `POST /lease/renew`，Body `{ leaseId }` → 200 `{ leaseId, expiresAt }`（从 now 起按原 ttl 延长）；非当前租约/已过期/已释放 → 409 `lease_lost`（客户端必须重新 `POST /lease`，不自动偷回）。
- `DELETE /lease`，Body `{ leaseId }` → 200 `{ ok: true, released: boolean }`；幂等（未知/已过期 leaseId → `released:false`，仍 200）。
- 写门禁（`driver === "external"` 且存在**未过期**租约时）：`POST /messages`、`POST /rooms/:roomId/media`、`POST /inbox/:eventId/ack` 必须带 `X-Agent-Lease: <leaseId>` 且等于当前租约，否则 409 `lease_held`（无任何副作用）。无活跃租约时写行为与 S1 完全一致（向后兼容）。
- 读端点（whoami/rooms/messages GET/wait/events/tasks/knowledge/media GET）不受租约影响。
- `whoami` 追加 `lease: { active, expiresAt }`（不返回 leaseId）。
- 存储：**内存态**（不持久化、不进 `gateway-state.json`）；重启即清空。租约不跨进程/主机共享（本契约面向单控制面实例；多实例需 S3 另议）。
- 审计：`agent_lease_acquired { agentId, clientId, expiresAt }`（仅换发新持有者时写，renew 不写）；`agent_lease_released { agentId, clientId?, reason: "release"|"taken_over"|"driver_switch"|"expired" }`；不含 leaseId。

### 4.6 新增错误码

| HTTP | code | 场景 |
|---|---|---|
| 400 | `invalid_media_uri` / `empty_file` / `text_too_long` | media 参数/内容 |
| 400 | `invalid_client_id` / `invalid_ttl` | lease 参数 |
| 403 | `not_room_member` / `insufficient_scope`（复用） | 房间成员、scope |
| 404 | `task_not_found` / `media_not_found` / `room_not_found` / `invalid_request`（未知子路由） | 不存在、跨租户、无权限（不可区分） |
| 409 | `lease_held` / `lease_lost` / `agent_driven_by_gateway`（复用） | 租约、驱动互斥 |
| 413 | `file_too_large` / `media_too_large` | 上传/下载超限 |
| 429 | `stream_concurrency_limit`（新增）/ `rate_limited` / `wait_concurrency_limit`（复用） | 限流并发 |

## 5. 驱动切换、失联与恢复语义

状态：`driver ∈ {gateway, external}`（S1）；租约只存在于 `external` 下。

| 场景 | 服务端行为 | 客户端约定 |
|---|---|---|
| `gateway → external` | 维持 S1：有 running turn → 409；成功后清空任何残留租约（正常不存在）；唤醒只写 inbox pending | 首个客户端 `POST /lease` 取得租约后开始写 |
| `external → gateway` | 直接切；**立即清空活跃租约**并审计 `agent_lease_released{reason:"driver_switch"}`；inbox pending 保留不回放（S1） | 外部客户端后续写请求得 409 `agent_driven_by_gateway` 即退出 |
| 持有租约的进程崩溃 | 租约不续期，`expiresAt` 到点自动失效（≤ttl，默认 60s）；不自动改 driver | 新进程 `POST /lease` 成功接手；旧进程若复活，`renew`/写请求得到 409 `lease_lost`/`lease_held`，应停止并重新 acquire |
| 网络抖动 / SSE 断开 | 无状态影响；`lastSeenAt` 只在成功请求时刷新 | 用 `Last-Event-ID` 重连 `events`；按 `eventId` 去重；`wait` 用 `nextCursor` 续读 |
| 服务端重启 | 租约清空；inbox、cursor、tokens、driver、lastSeenAt 仍在（S1 已验证）；幂等记录若采纳 §6 持久化则保留 | `renew` 得 409 `lease_lost` → `POST /lease` 重新取得；旧 cursor 继续可用 |
| 客户端长期离线（有 pending 且超过 `AGENT_IM_EXTERNAL_STALE_MS`） | `externalStale = true`（whoami 与 agent card），**driver 仍为 external，不自动回退**（S1 D2） | 恢复后任一次成功调用刷新 `lastSeenAt`，stale 解除；是否切回 gateway 由 owner/admin 决定 |
| 租约过期但无他人竞争 | 视为无租约：写请求不再要求 header（S1 兼容） | 客户端仍应定期 `renew`；`renew` 失败即重新 `acquire`，不要假设自己仍持有 |

## 6. S1 遗留风险的处理口径

1. **幂等 key 仅内存**（S1 `agentApiIdempotency` 进程内 Map）：
   - 风险：客户端带 `Idempotency-Key` 重试时若赶上服务端重启，缓存丢失 → 可能重复发送一条消息。
   - S2 建议（默认）：**持久化最小结果记录**——`<dataDir>/agent-api-idempotency.json`（原子写），记录 `{ keyHash: sha256(agentId + "\n" + key), agentId, result: { action, sent, eventId, roomId, threadId, createdAt }, expiresAt }`；**不存请求正文/文本/附件字节**；TTL 24h；写入时清理过期，上限 5000 条（超限先清过期再淘汰最旧）；重启后同 key 重放返回首次结果（200）且不重复发送；并发 in-flight 去重仍用内存（跨重启不存在 in-flight）。
   - 备选（工期紧）：保持内存实现并在 requirements/issue-log 标注为已知限制，留 S3；验收用例 T-S2-15 相应降级为“重启后允许重复一次”。
2. **external 发送不支持本地图片/媒体**：
   - 口径：**不把 `extractLocalImages` 路径解析扩展到外部 API**——外部客户端可能位于另一主机，服务端按文本路径读盘等于任意文件读取+外发；只在 gateway 驱动回复路径保留。
   - S2 提供显式通道：`POST /rooms/:roomId/media` 上传字节 → 返回 `eventId/url`；需要“图+文”时客户端先上传再 `POST /messages` 发正文（或上传时带 `text` caption）。S2 不自动合并成一条消息；MCP/CLI 可在 S3 加 `agentim_send` 的本地图片客户端侧上传。
   - 验收：T-S2-7 断言外部文本里的本地路径不会被读取/上传。
3. **wait 轮询实现**（150ms 睡眠）：S2 不强制改事件驱动；`events` 可复用轮询，连接数受并发上限约束；若后续连接数增长再在 gateway 加通知（S3 性能项）。

## 7. 验收与测试点（@rsi-reviewer 独立复跑）

- T-S2-1 tasks 可见性：owner/claimant/createdBy/房间成员可见；非成员房间、无 room 且非 owner、跨租户 → 不在列表且详情 404（与不存在不可区分）。
- T-S2-2 tasks 形状与过滤：`GET /tasks` 返回 taskView（无 `decompositionKeys`）、`updatedAt` 降序；`status`/`roomId` 过滤正确；非法 status → 400；非成员 `roomId` → 403。
- T-S2-3 任务写仍走标记：external 驱动 `POST messages` 带 `CLAIM:`、`DONE:`（显式 taskId 与隐式绑定）、`BLOCK:`、`FAIL:` → 任务状态变化在 `GET /tasks/:id` 可见；`POST/PATCH/DELETE /tasks*` 在 agent 前缀 → 404。
- T-S2-4 knowledge：`GET /knowledge` 形状与人类 `GET /api/agents/:id/knowledge` 一致（针对 token 所属 agent）；无法指定别的 agent；`PUT/DELETE/POST` → 404；只读 scope token 可读、缺 scope → 403。
- T-S2-5 media 读取：消息项带 `attachments`（仅附件消息有）；`GET /media?uri=` 返回字节与安全头，Range 206/416 正确；非成员房间/跨租户媒体 → 404；非法 uri → 400；redacted 消息无 attachments。
- T-S2-6 media 上传：external 驱动 + 成员 → 201，房间出现对应 msgtype 消息，caption/mentions/fileInfo 正确；gateway 驱动 → 409 且无消息；非成员 → 403；空/base64 非法/超限 → 400/413；审计 `media_upload` 不含字节/caption。
- T-S2-7 不读本地文件：external send/upload 文本含绝对路径（POSIX 与 Windows 形式）→ 不读取、不生成附件；gateway 驱动 `extractLocalImages` 回归不变。
- T-S2-8 SSE 基本：连接返回 `text/event-stream` 头与 `retry`/`ready`；新 inbox 记录 ≤1s 推 `event: inbox` + `id`；心跳出现；断开后并发名额释放。
- T-S2-9 SSE 游标/重连：`Last-Event-ID` 与 `after` 等价且 header 优先；断线重连不重不漏（按 eventId 集合）；省略游标回放 backlog；非法 cursor → 400 且不是事件流；`events` 的 `id` 可直接作 `wait` 的 `after`（反之亦然）。
- T-S2-10 SSE 并发/限流：每 token 第 3 条并发流 → 429 `stream_concurrency_limit` + `Retry-After`；断开后可重连；读限流仍生效。
- T-S2-11 租约获取/冲突：空租约 → 200（返回 leaseId/expiresAt）；另一 clientId 未过期 → 409 `lease_held` + expiresAt + Retry-After；过期后可取；同 clientId 重取换新 leaseId 且旧 leaseId 失效；gateway 驱动 → 409。
- T-S2-12 租约续期/释放：renew 延长；过期/错误 leaseId → 409 `lease_lost`；release 后他人可获取；重复 release 幂等；审计/日志不含 leaseId。
- T-S2-13 租约写门禁：有活跃租约时，缺/错 `X-Agent-Lease` 的 send/media/ack → 409 且无副作用；正确 header → 成功；无租约时 S1 行为不变（S1 `agent-api.test.mjs` 原样通过）；读端点不受租约影响。
- T-S2-14 失联/恢复/重启/切换：超 stale 阈值 + pending → `externalStale=true` 且 driver 仍 external；恢复调用后 stale 解除；重启后 renew → 409 `lease_lost`、重新 acquire 成功、inbox/cursor 可续读；`external → gateway` 清租约并审计 `driver_switch`。
- T-S2-15 幂等（若采纳持久化）：同 key 重放返回首次 eventId；重启后仍返回首次结果且不重复发送；TTL 过期后可重用；幂等文件不含正文；media 上传同 key 同上；并发 in-flight 去重仍生效。
- T-S2-16 回归与脱敏：S1 全量 `app/test/agent-api.test.mjs` 不改通过；gateway 驱动收发/任务标记/P1 自检回归；`npm run check`、`npm run check:redaction -- --base origin/main`、`git diff --check`；审计/日志/错误无 token、secret、leaseId、正文、附件字节。

测试建议：复用 `app/test/agent-api.test.mjs` 的本地 server + fetch harness；SSE 用 `fetch` 读 `response.body` 解析 `id/event/data`；租约 TTL 用 `ttlMs` 小值（≥1000）避免注入时钟；重启类用例参照现有 agent-api 重启测试重建 server 实例；media 用 1×1 PNG 字节。

## 8. 实现边界建议（非强制）

- `app/server.mjs`：`handleAgentApi` 增加 subroute 分派（tasks/knowledge/media/events/lease）；`agentApiMessage` 投影 `attachments`；复用 `taskView`/`taskEvents`/`knowledgeSnapshot`/`mediaIndex.roomsFor`/上传发送逻辑（抽成可供 agent 调用的 `uploadAttachmentAsAgent` 或复用 `uploadAttachmentMessage` 的 sender 抽象）；SSE 参照 `/api/events` 写法。
- 新模块建议：`app/agent-lease.mjs`（内存租约表：acquire/renew/release/clear(agentId)/snapshot，可注入 `now`）；`app/agent-idempotency.mjs`（持久化最小结果，原子写，可注入 `now`）。
- `app/agent-tokens.mjs`：**不改**（scope 复用）。`app/store.mjs`：不需改（lease 不持久化；幂等单独文件）。
- `engine/src/gateway.mjs`：`external → gateway` 切换路径调用 lease clear（PATCH 处理处即可）；其余不改；如加 inbox 通知为可选优化。
- `scripts/agent-im-client.mjs` / `scripts/agent-im-mcp.mjs`：1:1 增补 `tasks`、`task <id>`、`task-events`、`knowledge`、`media-get`（写文件/输出字节）、`media-upload`、`events`、`lease acquire|renew|release`；MCP 同数量工具；token/leaseId 不进 argv 与日志。
- 文档：`docs/api-reference.md` + `docs/en/api-reference.md` 增补 S2 端点；`docs/requirements.md` §10（+ en）补 S2 行；`docs/issue-log.md`（+ en）追加 S2 条目。
- 不要碰：S1 既有端点语义与测试、Matrix token、人类 session、gateway 正常调度路径、`/api/media` 人类路由。

## 9. 切片建议

一个分支 `feat/external-s2`（或按 lead 拆分）：

- S2a：tasks + knowledge（纯读 + 测试）——最小、无副作用，可先合。
- S2b：media（消息 `attachments` + 下载 + 上传 + 测试）。
- S2c：SSE `events`（+ CLI/MCP `events`）。
- S2d：lease + 幂等持久化 + 失联/恢复 + CLI/MCP 同步。
- S2e：docs（api-reference / requirements / issue-log 中英文）。

建议 S2a/S2b 一个 PR，S2c/S2d 一个 PR（或同一 PR 分 commit）；依赖仅 main（S1 `de368f3`）。

## 10. 开放问题（建议默认，交 @rsi-lead 决策）

- Q1 租约是否强制：建议**可选**（有活跃租约时写必须带 `X-Agent-Lease`，无租约同 S1）；若强制“external 写必须持租约”，需同步修改 S1 测试与客户端，成本更高。
- Q2 租约 TTL/存储：建议默认 60s（1s–300s）、内存态、重启清空、不自动回退。
- Q3 幂等 key：建议 S2 持久化最小结果（不存正文）；工期紧则保持内存 + 文档标注已知限制留 S3。
- Q4 knowledge 是否可写：建议 S2 **只读**；写入（新建/更新/删除）留 S3 并另定 scope 与大小限制。
- Q5 是否新增细粒度 scope：建议**不新增**，复用 `agent:read`/`agent:send`；细粒度留 S3。
- Q6 推送选型：建议 **SSE**；WebSocket 留 S3 评估。
- Q7 CLI/MCP 是否随 S2 同步：建议同步（薄壳 1:1）；若工期紧可只交端点，命令放后继。
- Q8 媒体上限：建议上传沿用 `AGENT_IM_UPLOAD_MAX_MB`（默认 25MB），下载默认上限 20MB（`AGENT_IM_AGENT_API_MEDIA_MAX_BYTES`）。
- Q9 任务可见性范围：建议“同租户 +（owner/claimant/createdBy 或 任务房间成员）”，与人类 `canSeeTask` 房间口径一致；若希望只给 owner/claimant，需在定稿时改为更窄口径。
- Q10 外部发送的本地图片路径：建议明确**不支持**（不扩 `extractLocalImages`），媒体走上传端点。