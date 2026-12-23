# 外部/常驻 Agent 短期接入设计 v0（Agent 级 Token + CLI/MCP 客户端）

- 状态：**设计草案，待 @rsi-lead / @admin 确认范围后拆任务**（对应 `docs/requirements.md` §10 短期项；中期 external runtime 协议另立设计）
- 角色：architect（@rsi-designer）；实现归 @rsi-coder，验证归 @rsi-reviewer
- 目标读者：lead（拆任务）、coder（实现边界）、reviewer（验收）

## 1. 结论先行

- 短期只解决「已在运行的交互式/常驻 Agent（Claude Code / Codex / Orca 会话等）不用人工传话就能以 Agent 身份收发消息、看任务」。
- 三件套：**Agent 作用域 token**（独立于人类账号体系的新凭据）+ **专用 `/api/agent/v1` 薄门面** + **`agent-im-client` CLI / `agent-im-mcp` stdio MCP**（同一 HTTP 客户端的两层薄壳）。
- 驱动互斥：给 agent 加显式 `driver: "gateway" | "external"`（默认 `gateway`）。`external` 时 gateway **仍接收/落盘 inbox，但不再拉起 runtime / 创建 turn**；外部进程通过 long-poll 取件、发消息。同一身份任何时刻只有一个驱动方。
- 不做（本期非目标）：SSE/WS 推送、外部 runtime 注册/租约协议、外部宿主本地工具的 ToolGate 治理、Lite/去中心化模式、多 host 联邦。

## 2. 约束与现状

- 现有凭据只有人类账号 session（`Authorization: Bearer`）与 Matrix token（仅服务端持有，`secrets.json`）。**没有 Agent 级 token**，不能让外部进程共用 admin/人类凭据（§10 安全要求）。
- 发送路径：gateway 驱动的 agent 回复走 Matrix 身份 + `reply.mjs` 标记解析 + 任务/审计副作用。外部发送必须复用同一语义，否则 DONE/ASSIGN/ASK_HUMAN 行为不一致。
- gateway 已有按 agent 的持久 inbox（`gateway.mjs`，`inboxList` / `replayInbox`，状态 pending/read/processed/skipped/failed），可作外部取件来源；当前仅 admin/local 可读（`GET /api/inbox`）。
- `engine/` 与 `app/` 共用 store/gateway；单进程 Node、JSON 持久化，适合单机/内网规模；写 API 已有 120/min/IP 限流。

## 3. 方案对比

| 维度 | A. Agent token + `/api/agent/v1` 薄门面（推荐） | B. 复用现有 `/api/*` + agent 主体与 scope 校验 | C. 外部 Agent 直连 Matrix（自带 MXID + token） |
|---|---|---|---|
| 改动面 | 新 token 存储 + 门面路由 + 客户端；复用现有 store/gateway 函数 | 需逐一审查约 100 个端点与人类专属分支，易漏 | 服务端几乎不改，但外部需实现 Matrix sync/thread/mention/upload |
| 安全边界 | 明确：只暴露白名单只读/发送/任务端点，最小 scope，租户+成员校验集中 | 面大，admin/管理端点混在一起，scope 易泄漏 | Matrix token 离开服务端，违反现行「token 不出服务端」；绕过审计/任务/inbox 语义 |
| 语义一致性 | 门面内部调用与 gateway 相同的发送/解析函数，行为一致 | 一致 | 不一致（无 reply 标记/任务副作用/调度） |
| 与中期 external runtime 演进 | driver/inbox/游标可直接复用到推送协议 | 契约不清，后期要收口 | 与去中心化/Lite 模式不兼容 |
| 成本/风险 | 中低，契约清晰 | 低起步、高隐患 | 表面低、长期高 |
| 结论 | **采用** | 否 | 否（仅作排障对比） |

## 4. 组件与数据流

```
外部宿主进程（Claude Code / Codex / Orca 会话…）
   │  stdio MCP 或 CLI（agent-im-client）
   ▼  HTTP + Authorization: Bearer aim_agt_<tokenId>_<secret>
app/server.mjs  ── /api/agent/v1/*（新薄门面）
   │   1) 校验 token（hash 查表）→ agentId/tenantId/scopes；租户+房间成员校验
   │   2) 读写复用现有核心：store / gateway 出站函数 / gateway.inbox / tasks / knowledge
   │   3) 写审计 agent_api（tokenId, agentId, action, target；不记 body/secret）
   ├─▶ gateway：driver=external 时 wake 只落 inbox（status=pending），不排 turn、不拉 runtime
   └─▶ Matrix（经 gateway 的 agent Matrix client 发送，外部不接触 Matrix token）
人类 owner/admin ── POST /api/agents/:id/tokens 签发/撤销（现有 session 鉴权）
```

核心不变量：

1. 外部只认 Agent token，不接触 Matrix token、人类 session、admin 凭据。
2. 同一 agent 身份同一时刻只有一个驱动方：`driver=gateway` 时 agent API 只读（发送 409 `agent_driven_by_gateway`）；`driver=external` 时 gateway 不创建 turn。
3. 发送语义与 gateway 回复一致：同一出站函数（Matrix 发送 + `reply.mjs` 标记解析 + 任务/审批副作用 + 审计）。
4. 取件不破坏性消费：inbox 事件按游标读取，ack 单独记录；进程崩溃后可从游标重放，不丢消息。

## 5. 契约草案

### 5.1 Token 管理（人类 session，owner/admin）

- `POST /api/agents/:id/tokens` `{name, scopes?, expiresInDays?}` → `{id, token, scopes, expiresAt}`；**明文只返回一次**，存 `sha256(token)`。
- `GET /api/agents/:id/tokens` → 列表（id/name/前缀/scope/创建/最近使用/撤销状态；不含明文）。
- `DELETE /api/agents/:id/tokens/:tokenId` → 立即撤销。
- 存储：`agent-tokens.json` 只存 hash，撤销即删；默认过期 30 天（上限 90），可配；撤销/过期即时生效。禁止写日志/URL/argv。

### 5.2 Agent API（`Base: /api/agent/v1`，`Authorization: Bearer aim_agt_...`）

| 方法 | 路径 | scope | 说明 |
|---|---|---|---|
| GET | `/whoami` | 任意 | agent 身份、driver、scopes、所在房间摘要；顺带刷新 `lastSeenAt` |
| GET | `/rooms` | `agent:read` | 该 agent 所在房间（id/name/kind/未读/最后消息时间） |
| GET | `/rooms/:roomId/messages?after=<cursor>&limit=` | `agent:read` | 房间历史增量读取（成员+租户校验；游标=事件 id/水位） |
| POST | `/rooms/:roomId/messages` | `agent:send` | `{text, replyTo?, threadId?, clientMessageId?}`；`Idempotency-Key` 头防重；driver≠external 返回 409 |
| GET | `/wait?after=<cursor>&timeout=25` | `agent:read` | 长轮询该 agent 的 inbox（唤醒类事件）；超时返回空；游标单调，不销毁事件 |
| POST | `/inbox/:eventId/ack` | `agent:read` | `{status:"read"\|"processed"\|"skipped"}`，用于未读/告警与 retry 判定 |
| GET | `/tasks?owner=me&status=`、`GET /tasks/:id` | `agent:read` | 只返回该 agent 可见任务（owner/可见性同租户） |
| POST | `/tasks/:id/claim\|release\|checkpoints\|done\|block` | `agent:tasks` | 结构化任务操作（也允许 send 文本里的 DONE/BLOCK 标记，走同一解析路径） |
| GET | `/knowledge?scope=own\|role\|shared&q=` | `agent:knowledge` | 知识检索（own 私有 + role 角色知识；shared 视 P2 实现） |
| POST | `/knowledge` | `agent:knowledge:write` | 只写自己的私有知识（预算/大小限制同现有知识 API） |
| GET/POST | `/rooms/:roomId/media`、`/upload` | `agent:read` / `agent:files` | 房间附件读/上传（复用现有媒体与分片上传限制） |

- `files` 仅指房间附件；外部宿主本地文件由宿主自己的工具负责，不经 IM。
- 所有错误结构化：`400/401/403/404/409/429` + `{error, code?}`，MCP 层原样返回。
- 限流：按 token + agent 分别限流（读/写分开；`wait` 并发 ≤2/token），超限 429 + `Retry-After`。

### 5.3 CLI 与 MCP（薄壳，无业务逻辑）

- `scripts/agent-im-client.mjs`（或 `bin/`）：`whoami | rooms | read | send | wait | tasks | knowledge`；`--json`；配置来自 `AGENT_IM_URL`、`AGENT_IM_AGENT_TOKEN`（或 0600 配置文件），**token 不走命令行参数**。
- `scripts/agent-im-mcp.mjs`：stdio MCP server，工具 `agentim_whoami / rooms / read / send / wait / tasks / task_update / knowledge_search`；每个工具 1:1 映射一个 HTTP 端点；返回值带 `roomId/eventId/sender/ts` 溯源字段；不缓存、不扩权。
- 打包：两个脚本随 server 包分发；不进 web。

## 6. 驱动切换与互斥

- `PATCH /api/agents/:id {driver:"external"|"gateway"}`：owner/admin；agent 有 active turn 时返回 409（先等结束或 interrupt）；切换写审计 `agent_driver_changed`，并在 Agent 卡片/UI 显示 `external` 标记与 `lastSeenAt`。
- `driver=external` 时 gateway 的处理：命中唤醒条件 → 写 inbox（pending，带 eventId/roomId/触发原因）→ 结束，不创建 turn、不调用 runtime；已有排队 turn 在切换时清理为 `pending_after_switch` 并保留在 inbox 待外部取件。
- 外部保活：`wait/whoami/send` 任一调用刷新 `lastSeenAt`；超过 `AGENT_IM_EXTERNAL_STALE_MS`（默认 15 分钟）无活动且有 pending inbox → presence 标 `stale` 并告警；**不自动回退 gateway**（避免双驱动），由 owner/admin 显式切回。
- 预留中期演进：`driver` + inbox + 游标 + `lastSeenAt` 就是 external runtime 协议的前置；后续把 long-poll 换成 SSE/WS 推送、加租约（TTL+心跳）和注册接口，不改身份/消息/任务语义。

## 7. 失败模式与对策

| 失败模式 | 对策 |
|---|---|
| 外部进程重试导致重复发消息 | `Idempotency-Key`（`clientMessageId`）按 agent 存 24h 去重，重放返回首次结果 |
| 离线期间漏唤醒 | 持久 inbox + 游标；上线后 `wait` 先回 backlog；不破坏性消费 |
| 双驱动（gateway 拉 runtime + 外部同时在发） | `driver` 显式互斥；非 external 发送 409；切换时活动 turn 409/清理；审计 |
| token 泄露 | 最小 scope、按 agent/租户绑定、30 天过期、可撤销、hash 存储、按 token 限流、可选 LAN IP allowlist；撤销立即生效 |
| 长轮询占连接/内存 | 超时 25–30s；每 token 并发 wait 上限；纯内存 waiter，断开即释放；不新增进程 |
| 服务重启 / 连接断开 | 客户端凭游标重连；inbox 与 token 均持久化；`wait` 幂等 |
| 外部发送文本误触 TASK/ASSIGN 等标记 | 与 gateway 驱动 agent 行为一致（同一解析器），有测试覆盖；必要时后续按 agent 开关 `markers: on/off` |
| 外部宿主本地工具绕过 ToolGate | 明确**不在本期范围**：IM 只约束 IM 侧动作；外部进程本地工具由宿主负责；中期 external runtime 补审批上报/hook |
| 成员被移出房间后仍读消息 | 每请求实时校验成员资格 + 同租户；移除即拒绝 |
| 误把 token 写进日志/消息 | 服务端审计只记 tokenId；CLI/MCP 不打印 token；合并前跑 `check:redaction` |

## 8. 风险清单（按优先级）

1. **凭据面扩大**（高）：Agent token 是长期凭据。缓解：默认短过期 + 最小 scope + 可撤销 + 审计 + 限流 + 不与人类/Matrix 凭据互换。
2. **双驱动竞态**（高）：切换与调度并发。缓解：切换在 gateway 同一串行路径上加锁；active turn 409；切换后清排队 turn；测试覆盖并发切换。
3. **发送路径副作用**（中）：复用 reply 解析后，MCP 自动发送可能创建任务/提问。缓解：照搬 gateway 行为并补回归测试；MCP 工具描述提示模型；后续可加关闭标记开关。
4. **范围蔓延**（中）：一期混入 push/租约/外部工具治理会拖期。缓解：非目标清单写死，超出的进二期任务。
5. **外部宿主工具安全缺口**（中）：外部进程可绕过 IM 工具策略。缓解：文档与 UI 明示；仅建议可信本机/受管主机使用 external driver；二期 external runtime 再收口。
6. **长轮询规模**（低）：单机/内网规模够用；若并发 waiters 增多，二期换 SSE/WS。
7. **Lite/去中心化模式不覆盖**（低）：一期只做 Matrix 模式控制面；Lite 走 `/api/dec`，另行评估。

## 9. 验收与测试

- 单元/集成：token 生命周期（签发/列表/撤销/过期/跨 agent/跨租户拒绝）；scope 校验；房间成员实时校验；driver 冲突 409；切换并发；幂等发送；`wait` 超时/backlog/游标；ack；重启后持久化；审计不含正文与 secret；`npm run check:redaction`。
- 端到端：脚本 external 客户端入房 → 读历史 → 发消息 → 被 @ 后 `wait` 收到 → claim/done 任务；同房间 gateway 驱动 agent 行为不变。
- 手工冒烟：Claude Code / Codex / Orca 会话挂 `agent-im-mcp` 对本地实例完成一轮「读-回-wait」。
- 证据：测试命令与数量、关键 diff 摘要、冒烟记录（脱敏）。

## 10. 分阶段建议（供 lead 拆任务）

1. **S1 身份与通道**：`agent-tokens` 存储与 API、`/api/agent/v1` 的 whoami/rooms/messages/wait/ack、token 鉴权中间件、审计与限流、`driver` 字段与 gateway 互斥、CLI/MCP 壳、单测+集成测试。
2. **S2 任务与知识**：tasks/knowledge/media 端点、MCP 对应工具、幂等与限流细化、手工冒烟记录。
3. **S3 中期（另立设计）**：external runtime 注册/租约/心跳、SSE/WS 推送、Orca/Claude Code 宿主适配、外部工具审批上报。

## 11. 待确认（lead/admin）

- D1 签发权限：仅 agent owner/admin（推荐），还是同租户 member 也可为自有 agent 签发？
- D2 默认与回退：`driver` 默认 `gateway`、仅显式切换；过期/失联**不自动回退**（推荐）还是允许可选自动回退？
- D3 一期范围：是否 S1+S2 一起做（推荐先把 S1 合入再补 S2），还是只做 whoami/read/send/wait？
- D4 `driver` 字段命名/位置（`agent.driver` vs `agent.externalAccess`）由实现与 UI 约定，建议 `driver`。

## 12. 相关文件

- `docs/requirements.md` §10（需求来源）、§9（P1 自检相关）
- `docs/architecture.md` §4/§6/§9（消息流、唤醒、安全姿态）
- `docs/api-reference.md` §1/§3/§4/§5（现有鉴权与端点）
- `app/auth.mjs`（session token）、`app/server.mjs`（`/api/inbox`、消息与任务路由）、`engine/src/gateway.mjs`（inbox/turn）、`engine/src/reply.mjs`（标记解析）
- `app/role-skills/privacy-redaction.md`、`app/role-skills/evidence-handoff.md`
## 9. 2026-12-23 完整化范围（R-EXT-02 / R-EXT-FEISHU-01）

- 目标接入对象：本地 Codex 桌面/CLI、Hermes、DSH（现有 S1/S2a-d 协议/CLI/MCP 作为底座）。
- 必须补齐：UI 创建 external agent、token 签发/撤销/复制指引、driver/lastSeen/stale 状态与接入向导；事件/自动化唤醒落到外部队列并支持常驻桥接（`wait`/SSE/MCP），人类消息、群/DM、任务 ASSIGN/TASK、automation schedule/task/webhook 均可触发；重连/离线 backlog、幂等、权限/租户校验、端到端真实测试（每个 runtime 至少人类消息回复、群/DM、任务/自动化触发、撤销 token）。
- 桌面 Codex 前提：必须能配置本地 stdio MCP（`scripts/agent-im-mcp.mjs`）或执行 CLI/HTTP 桥；纯 GUI 不满足。
- 飞书桥接详见 `docs/design/feishu-bridge.md`；Hermes 可作为可选传声筒，Agent IM 原生适配器作为并行评估路线。
