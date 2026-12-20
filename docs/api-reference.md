# HTTP API Reference

简体中文 | [English](en/api-reference.md)

- 状态：对应当前 `app/server.mjs` 的 HTTP 接口；面向客户端/脚本集成。
- 约定：JSON；错误统一 `{error}`；状态码 `400/401/403/404/409/429/500`。
- 认证：默认 auth on。浏览器使用 HttpOnly session cookie；脚本使用 `Authorization: Bearer <token>`。
- 公开端点：`GET /api/health`、`GET /api/auth/me`、`GET /api/auth/config`、`POST /api/auth/login`。
- Host/Origin：默认只接受 `127.0.0.1`/`localhost`/`5173`；可用 `AGENT_IM_ALLOWED_ORIGINS` 扩展。
- 写 API（POST/PATCH/DELETE）默认按 IP 限流 120 次/分钟，超限 429。

## 1. Auth / 账号

| 方法   | 路径                     | 说明                                                                                                                                            |
| ------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/auth/me`           | `{enabled, user}`；公开                                                                                                                         |
| GET    | `/api/auth/config`       | `{enabled, registration:{mode,requiresInvite,codeConfigured}}`；公开                                                                            |
| POST   | `/api/auth/login`        | `{username,password}` → `{user,token,expiresAt}` + Set-Cookie；失败 401；5 次/10 分钟限流 429                                                   |
| POST   | `/api/auth/register`     | `{username,password,displayName,inviteCode?}`；创建 app user + 独立 Matrix 身份；`AGENT_IM_REGISTRATION=closed` 时 403，`invite` 模式校验邀请码 |
| POST   | `/api/auth/logout`       | 撤销当前 session + 清 cookie                                                                                                                    |
| GET    | `/api/auth/sessions`     | 当前用户 session 列表（id/createdAt/expiresAt/current）                                                                                         |
| POST   | `/api/auth/password`     | `{currentPassword,newPassword}`；保留当前 session，撤销其他                                                                                     |
| POST   | `/api/auth/logout-all`   | 撤销当前用户全部 session                                                                                                                        |
| DELETE | `/api/auth/sessions/:id` | 撤销指定 session                                                                                                                                |
| GET    | `/api/avatars/:userId`   | 读取头像原始字节；需登录且同 tenant；支持 `?v=<version>` 私有不可变缓存与 ETag/304，缺失、旧版本或跨 tenant 返回 404                     |
| POST   | `/api/me/avatar`         | 原始图片 body，`Content-Type: image/png\|image/jpeg\|image/webp`，≤1MB；上传/更换当前用户头像，返回 `{ok,avatarUrl,avatar,user}`；格式错误 415，超限 413 |
| DELETE | `/api/me/avatar`         | 移除当前用户头像，返回 `{ok,removed,avatarUrl:null,user}`                                                                                       |

### 用户管理（admin）

| 方法   | 路径             | 说明                                                                                          |
| ------ | ---------------- | --------------------------------------------------------------------------------------------- |
| GET    | `/api/users`     | 用户列表（status/role/tenant）；只返回调用者 tenant                                           |
| POST   | `/api/users`     | `{username,password,displayName,role,tenantId}`；跨 tenant 403                                |
| PATCH  | `/api/users/:id` | `{password}` 重置 / `{status:active\|disabled\|deleted}`；拥有 agent 或绑定人类的用户会被拒绝 |
| DELETE | `/api/users/:id` | 软删除；同上限制                                                                              |
| GET    | `/api/tenants`   | 当前 tenant（admin 只看本 tenant；auth 关闭返回全部）                                         |

## 2. 布局 / 目录

| 方法     | 路径                             | 说明                                                                                    |
| -------- | -------------------------------- | --------------------------------------------------------------------------------------- |
| GET      | `/api/bootstrap`                 | rooms（按 membership）、agents（按 visibility）、presence、policy、unread               |
| GET/POST | `/api/presence`                  | 同 tenant humans（online/away/offline）与 agents 状态；心跳 `{status:"online"\|"away"}` |
| GET      | `/api/directory?q=`              | 可见 agent 卡片搜索                                                                     |
| GET      | `/api/agents?q=`                 | 与 `/api/directory` 同源：返回可见 agent 卡片；含分离的 `configuredParallelism/effectiveParallelism/runtimeCapabilities`、门禁原因 `parallelismBlockedReason/parallelismMissing`，以及脱敏的 `activeTurns/activeTurnCount`（不返回 prompt/trace） |
| GET      | `/api/rooms/directory?q=`        | 普通目录：已加入 + public/team 可见房间；private 对非成员不可搜                         |
| GET      | `/api/agents/:id/card`           | agent card v1（cardVersion/trust/skills/owner/visibility/security）                     |
| GET      | `/api/role-templates`            | 角色模板列表                                                                            |
| GET      | `/api/team-templates`            | 团队模板列表                                                                            |
| POST     | `/api/team-templates/:id/create` | 建团队（admin/local）；`{prefix,groupName}`                                             |

## 3. Agent

| 方法        | 路径                              | 说明                                                                                                                                                                                                                                                                                                                                                               |
| ----------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST        | `/api/agents`                     | 创建（已登录用户/local）：`{username,displayName,runtime,templateId,toolsMode,dailyBudgetUsd,parallelism?,cwd,roles,systemPrompt,visibility,hostId,...}`；注册 Matrix 用户并 attach；`parallelism` 默认 2（script 强制 1）；返回 `configuredParallelism` 与当前 gate 决定的 `effectiveParallelism`、`featureState`（默认 `p0_config_only`/1）、`nodeParallelism`、`runtimeCapabilities` |
| PATCH       | `/api/agents/:id`                 | owner/admin/admin-grant；支持 displayName/templateId/tools/budget/context/model/sessionScope/visibility/hostId/allowPeerDm/ownerId/grants/status/triage/systemPrompt/workspaceOnly/fullAccess、parallelism（整数 1..当前 max；script 强制 1）等                                                                                                                  |
| DELETE      | `/api/agents/:id`                 | 软删除；运行中 409                                                                                                                                                                                                                                                                                                                                                 |
| GET         | `/api/agents/deleted`             | 已删除 agent 列表（admin）                                                                                                                                                                                                                                                                                                                                         |
| POST        | `/api/agents/:id/restore`         | 恢复已删除 agent（恢复后需重新邀请入房间）                                                                                                                                                                                                                                                                                                                         |
| GET         | `/api/agents/:id/grants`          | owner/admin；grant 列表                                                                                                                                                                                                                                                                                                                                            |
| POST        | `/api/agents/:id/approve-tool`    | 单工具持久授权                                                                                                                                                                                                                                                                                                                                                     |
| POST        | `/api/agents/:id/session/reset`   | 清 native session                                                                                                                                                                                                                                                                                                                                                  |
| POST        | `/api/agents/:id/session/compact` | 确定性摘要 + 重启 session                                                                                                                                                                                                                                                                                                                                          |
| POST        | `/api/agents/:id/session/handoff` | 手动 handoff（写 `handoff-latest.md` 并重启 session）                                                                                                                                                                                                                                                                                                              |
| POST/DELETE | `/api/agents/:id/worktree`        | 创建/移除 git worktree                                                                                                                                                                                                                                                                                                                                             |
| POST        | `/api/agents/:id/worktree/merge`  | 人工确认 merge                                                                                                                                                                                                                                                                                                                                                     |
| GET         | `/api/inbox?agentId&status&limit` | 持久收件箱（pending/read/processed/skipped/failed/undeliverable）；admin/local                                                                                                                                                                                                                                                                                     |
| POST        | `/api/agents/:id/inbox/replay`    | `{limit,eventId}`；手动重放 pending/failed 收件箱事件                                                                                                                                                                                                                                                                                                              |

## 4. 房间 / 消息 / 媒体

| 方法   | 路径                                       | 说明                                                                                                                                                                                                                        |
| ------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/rooms`                               | `{kind:"dm"\|"group",name,agentId\|agentIds}`；DM 需 `dm` grant、群邀请 agent 需 `invite` grant（public/team/owner/admin 例外）                                                                                             |
| PATCH  | `/api/rooms/:id`                           | `{visibility?,invitePolicy?,speakingMode?,mode?,leaderId?,dailyBudgetUsd?}`；owner/admin                                                                                                                                    |
| DELETE | `/api/rooms/:id`                           | 删除房间（受 tenant 约束；写 `room_delete` 审计）                                                                                                                                                                           |
| POST   | `/api/rooms/:id/members`                   | `{agentIds,userIds}`；agent 需 invite 能力；人类需 admin/room owner 且已有 MXID                                                                                                                                             |
| DELETE | `/api/rooms/:id/members/:agentId`          | 移除 agent（运行中 409）                                                                                                                                                                                                    |
| GET    | `/api/rooms/:id/messages?from&limit`       | 历史分页（Matrix end token）；消息含 `turnId`/`schemaVersion`/`correlationId`/delivery/envelope                                                                                                                             |
| POST   | `/api/rooms/:id/messages`                  | `{text,replyTo,threadId}`；必须是房间成员                                                                                                                                                                                   |
| GET    | `/api/rooms/:id/threads/:rootId`           | thread 消息                                                                                                                                                                                                                 |
| POST   | `/api/rooms/:id/reactions`                 | `{messageId,key}`                                                                                                                                                                                                           |
| DELETE | `/api/rooms/:id/reactions/:id`             | 撤销 reaction                                                                                                                                                                                                               |
| POST   | `/api/rooms/:id/upload`                    | `{filename,contentType,data(base64),text}`；默认 ≤25MB（`AGENT_IM_UPLOAD_MAX_MB` 1–200 可配）；`image/*`→`m.image`、`audio/*`→`m.audio`、`video/*`→`m.video`、其余→`m.file`；`/api/bootstrap` 的 `upload` 返回上限/分片大小 |
| POST   | `/api/rooms/:id/upload/init`               | 分片上传初始化 `{filename,contentType,size,text}` → `{uploadId,chunkBytes,maxBytes,maxMb}`；声明 size 超限/为 0 返回 400；按用户/总量配额已满返回 429                                                                       |
| PUT    | `/api/rooms/:id/upload/:uploadId?offset=N` | 追加原始二进制分片（`Content-Type: application/octet-stream`，≤`chunkBytes`）；缺少/非法 offset 返回 400，offset 不等于已收字节返回 409；返回 `{received}`                                                                  |
| POST   | `/api/rooms/:id/upload/:uploadId/complete` | 完成分片上传 `{text?}`；校验声明大小并发送附件消息；返回与单次上传相同的 `{eventId,mentions,message}`                                                                                                                       |
| DELETE | `/api/rooms/:id/upload/:uploadId`          | 取消分片上传会话（仅发起者）                                                                                                                                                                                                |
| POST   | `/api/rooms/:id/typing`                    | `{typing}`；转发 Matrix typing；房间成员                                                                                                                                                                                    |
| POST   | `/api/rooms/:id/read`                      | `{ts,eventId}`；写已读并发送 Matrix `m.read` receipt                                                                                                                                                                        |
| POST   | `/api/rooms/:id/interrupt`                 | `{agentId?,threadId?,turnId?,scope?:"lane"\|"agent",reason?}`；`turnId` 精确取消目标 active turn，`scope=agent` 取消该 agent 全部 lane；不带 agentId 时停止房间当前 turn（保护的人类直接 @ 仍保留 pending） |
| GET    | `/api/media?uri=mxc://...`                 | 媒体代理（按房间可见性授权；支持 `Range` 返回 206/416；HTML/SVG 响应带 CSP sandbox）                                                                                                                                        |
| GET    | `/api/search?q&limit&cursor`               | 只搜可访问房间的消息；优先 Matrix 全文搜索，失败回退有界扫描                                                                                                                                                                |

- **房间 `mode` 与 `speakingMode`**：`mode`（`brief|discussion`，默认 `brief`）是房间级元数据，仅 owner/admin 可在管理台房间详情或 `PATCH /api/rooms/:id` 修改；普通房间设置只暴露控制唤醒路由的 `speakingMode`（`lead|mentions|all`），`mode` 本身不改变唤醒策略。

## 5. 任务台账 / 工作台

| 方法   | 路径                                         | 说明                                                                                                                                                                   |
| ------ | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/tasks`                                 | 按可见性过滤                                                                                                                                                           |
| POST   | `/api/tasks`                                 | `{title,description,owner,roomId,goalId,dueAt,intervalMinutes,cron,timezone,maxRetries,retryBackoffMinutes,priority,dependsOn[],parentId,acceptance,...}`；admin/local |
| GET    | `/api/goals`                                 | 同租户 Goal 列表；`?status=&ownerId=`；含动态 progress/needsAttention                                                                                                  |
| POST   | `/api/goals`                                 | 创建 Goal（title/owner/acceptance/room/priority/dueAt/taskIds）；跨租户引用 404                                                                                        |
| GET    | `/api/goals/:id`                             | Goal 详情、checkpoints 与可见关联任务树                                                                                                                                |
| PATCH  | `/api/goals/:id`                             | owner/creator/host admin 更新字段或状态；未知字段 400                                                                                                                  |
| DELETE | `/api/goals/:id`                             | 无未终态关联任务时删除；否则 409，提示改为 abandoned                                                                                                                   |
| POST   | `/api/goals/:id/checkpoint`                  | 追加 `{text}` 检查点                                                                                                                                                   |
| GET    | `/api/automations?enabled=&trigger=`         | host admin 列出本租户自动化规则；可按启停和触发器类型过滤                                                                                                              |
| POST   | `/api/automations`                           | host admin 创建规则；校验 trigger/conditions/actions、静态目标与 owner（须 active host admin）；未知字段 400                                                           |
| GET    | `/api/automations/:id`                       | host admin 读取规则；跨租户/不存在 404                                                                                                                                 |
| PATCH  | `/api/automations/:id`                       | 更新规则并递增 revision；启停写 `automation_enabled/disabled` 审计，其余写 `automation_updated`                                                                        |
| DELETE | `/api/automations/:id`                       | 删除规则并写 `automation_deleted` 审计                                                                                                                                 |
| GET    | `/api/automations/:id/runs`                  | host admin 查看规则运行历史；`?status=&limit=1..200&cursor=`；返回 `hasMore/nextCursor`；规则删除后仍可读；不返回持久化模板上下文                                      |
| GET    | `/api/automation-runs/:runId`                | host admin 查看单次 run 的步骤、状态、错误码摘要                                                                                                                       |
| POST   | `/api/automations/:id/rotate-webhook-secret` | 轮换 Webhook 触发器 HMAC secret；新 secret 仅本次响应返回，旧 secret 立即失效                                                                                          |
| POST   | `/api/automation-hooks/:publicId`            | 公开入站 Webhook；JSON HMAC-SHA256、±300 秒时间戳、事件幂等、64 KiB 上限与每 publicId/IP 限流；不依赖登录态/不读 Cookie                                                |
| PATCH  | `/api/tasks/:id`                             | 更新白名单字段（title/description/owner/roomId/dueAt/interval/cron/timezone/需要关注/状态等）；内部字段 400                                                            |
| DELETE | `/api/tasks/:id`                             | 删除任务；`?cascade=1` 级联删子任务；active/claimed/被依赖 409                                                                                                         |
| GET    | `/api/tasks/:id/events`                      | checkpoints + audit 时间线；`task.questions` 记录多个 ASK_HUMAN 问题                                                                                                   |
| POST   | `/api/tasks/:id/questions/:index/resolve`    | 标记一个 ASK_HUMAN 问题已回答；最后一个解决后任务回 pending 并立即到期                                                                                                 |
| POST   | `/api/tasks/:id/checkpoints`                 | 追加 `{text}` 检查点                                                                                                                                                   |
| POST   | `/api/tasks/:id/dispatch`                    | 手动派发；依赖未 done 409                                                                                                                                              |
| POST   | `/api/tasks/:id/retry`                       | failed/blocked/cancelled 重置并立即派发                                                                                                                                |
| POST   | `/api/tasks/:id/claim` / `release`           | 认领/释放任务（协作式；日常由 agent 标记触发）                                                                                                                         |

- **自动化规则**：`/api/automations*` 全部要求当前租户 host admin；owner 必须是 active host admin。创建/更新拒绝未知字段、超限内容、危险条件路径、无效 cron/timezone 与越权房间/Goal/Agent/任务目标。
- **入站 Webhook**：`POST /api/automation-hooks/:publicId` 无登录态/Cookie/CORS 授权；`Content-Type: application/json`，body ≤64 KiB、JSON object、深度 ≤8，`X-AgentIM-Timestamp` ±300 秒，`X-AgentIM-Signature: sha256=<HMAC-SHA256(secret, timestamp+"."+rawBody)>`；`X-AgentIM-Event-Id` 幂等（缺失时规范化 body hash 10 分钟）。验签失败/未知 publicId 统一 401 `webhook_rejected`，超限 413，限流/退避 429；审计不记录 body/签名/secret/IP。
- **运行历史**：`GET /api/automations/:id/runs` 支持 `status`/`limit`/`cursor` 并返回 `hasMore/nextCursor`；规则删除后历史仍按快照读取；详情不返回持久化 `trigger.data`。
- **出站 Webhook**：`webhook.post` 使用 DNS 钉定、全私网/元数据地址拦截、禁重定向、5 秒超时和 64 KiB 响应体上限；`AGENT_IM_AUTOMATION_WEBHOOK_ALLOWLIST` 仅允许 host admin 精确配置受管 `host:port`。
- **任务删除保护**：`DELETE /api/tasks/:id` 对 active 任务返回 409「cancel it first」；对 awaiting 任务返回 409「awaiting verification; verify it or cancel it first」，避免误删待验收任务。
- **暂停 owner 的恢复**：重启时 active 任务回到 `pending` 并清 claim；owner 为 paused 时派发返回 409 且不改状态，owner 恢复后由调度器重新派发，不会直接置为 blocked。

## 6. 执行前审批

| 方法   | 路径                                        | 说明                                                                                                 |
| ------ | ------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| GET    | `/api/approvals?status=`                    | admin/local；按可见性过滤                                                                            |
| POST   | `/api/approvals`                            | `{agentId,roomId,tool,risk,options,timeoutMs,timeoutAction,...}`；admin/local                        |
| POST   | `/api/approvals/:id/decide`                 | `{action:"allow"\|"deny"\|"pause",reason,choice,alwaysAllow}`；admin、agent owner、room owner 可决定 |
| GET    | `/api/approvals/grants`                     | 房间内 always-allow 列表                                                                             |
| DELETE | `/api/approvals/grants?agentId&roomId&tool` | 撤销 always-allow                                                                                    |

- 状态机：`pending → approved | denied | paused | stale`；超时默认 `paused`（可配置 `deny`）；取消/回合结束或 epoch 变化后的旧 lane 审批转 `stale`。
- always-allow 作用域：agent + room + tool，默认 7 天 TTL。

## 7. 告警 / 用量 / 审计 / Turn / 日志

| 方法 | 路径                                                                                | 说明                                                                                                                           |
| ---- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| GET  | `/api/alerts`                                                                       | 24h 请求、pending/paused approvals、需关注任务、unknown turn、revisions、context 70/85%、预算、security、inbox、admin 日志计数 |
| GET  | `/api/usage`                                                                        | 可见 agents 的 turns/USD/owners；非 Claude 估算（`~`）；含 `contextPercent`；`agents[].origins` 与顶层 `origins` 按 `origin`（`turn`/`self_check_replay`/`self_check_light`）拆分 turns/cost/input/output/cache/uncached token，`self_check_light` 用量来自 L2 独立短会话                                                    |
| GET  | `/api/audit?kind&agentId&turnId&taskId&roomId&eventId&ruleId&runId&limit&order=asc` | admin/local；只返回本 tenant 事件；最近 5000 行过滤；返回 `ruleId/runId/actionIndex/triggerType/status/errorCode`              |
| GET  | `/api/audit/export`                                                                 | admin/local；按 tenant 过滤后的 `audit.jsonl` 下载                                                                             |
| GET  | `/api/turns?status&limit`                                                           | turn receipt 列表；admin/local                                                                                                 |
| GET  | `/api/turns/:id`                                                                    | turn 详情（含 trace/prompt/context）；admin/owner                                                                              |
| GET  | `/api/turns/:id/events`                                                             | 按 turnId 回看关联 audit（asc）                                                                                                |
| POST | `/api/turns/:id/discard`                                                            | 仅 unknown turn                                                                                                                |
| POST | `/api/turns/:id/retry`                                                              | unknown/failed；手动重放原 trigger（计 attempts）                                                                              |
| GET  | `/api/logs/summary`                                                                 | server/audit 日志聚合；admin/local                                                                                             |

## 8. 运维 / 管理台 / 配置

| 方法         | 路径                                             | 说明                                                                                                                   |
| ------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| GET          | `/api/health`                                    | 公开；`{ok,running,killed,rooms[],uptimeSec,rssMb,parallelism,laneScheduler}`；`parallelism` 含实际 featureState/configured/effective/rollback；`laneScheduler` 含 configuredMode/effectiveMode（off/mock/production）、requestedFeatureState、featureState（p0/p2/p3/rollback）、effectiveParallelism、blockedReason、missing、protection 与 active/waiting/coalesced/node 指标。默认 effective=1；仅 P3-T4 全门禁通过时 production 才 >1；auth on 且匿名时 rooms 为空 |
| POST         | `/api/admin/parallelism/rollback`                | admin/local；`{reason?（1–64 位标识符）,timeoutMs?}`（timeout 0–60000ms）。仅 production 活跃时接受；停止新 slot、drain/超时中断 active，保留 waiting/coalesced/inbox/memory，写脱敏 rollback 审计；返回 `restartRequired:true`，随后把 `AGENT_IM_LANE_SCHEDULER` 设为 `rollback`/`off` 并重启串行运行 |
| GET          | `/api/events`                                    | SSE；按用户可见性过滤；带 `id`，支持 `Last-Event-ID/since` 补发最近 200 条                                             |
| GET/POST     | `/api/workspaces`                                | 列表/登记（已存在绝对目录）                                                                                            |
| PATCH/DELETE | `/api/workspaces/:id`                            | 更新名称/配额（`quotaBytes=0` 不限）/只删记录不删文件                                                                  |
| GET          | `/api/workspaces/usage`                          | 每个 workspace 的用量与 `overQuota`                                                                                    |
| POST         | `/api/workspaces/:id/snapshot`                   | 有界复制到 `workspace-snapshots/`，可登记 artifact                                                                     |
| GET/POST     | `/api/admin/backups`                             | 备份列表 / 立即备份（admin/local）                                                                                     |
| POST         | `/api/admin/backup`                              | 立即备份                                                                                                               |
| GET          | `/api/admin/rooms?q=`                            | 全量房间元数据（管理台列表）；admin/local                                                                              |
| GET          | `/api/admin/rooms/:id`                           | 房间详情：room/viewer/oversight/members/settings/tasks/activity/candidates；DM activity 为空；元数据白名单             |
| GET          | `/api/admin/rooms/:id/messages?limit=50&before=` | 审计式只读 Oversight：仅 group 且含 agent 成员；DM 返回 403；读取写 `admin_room_messages_view`                         |
| PATCH        | `/api/admin/rooms/:id`                           | 房间设置（先全量校验再写入；写审计）                                                                                   |
| POST         | `/api/admin/rooms/:id/owner`                     | 转移 owner（仅群聊；目标须为同 tenant、active、有 matrixId 且在房中）                                                  |
| POST         | `/api/admin/rooms/:id/members`                   | 批量加人/加 agent（上限 20；部分成功返回 207）                                                                         |
| DELETE       | `/api/admin/rooms/:id/members/:memberId`         | 移除成员（DM 400；写审计）                                                                                             |
| POST         | `/api/admin/rooms/:id/join`                      | 当前 admin 显式加入房间                                                                                                |
| POST         | `/api/admin/pause-all`                           | `{paused}`；全局暂停/恢复 agents                                                                                       |
| POST         | `/api/admin/kill`                                | `{kill}`；硬 kill/恢复 gateway sync 与 runtime                                                                         |
| PATCH        | `/api/settings`                                  | policy（agentRooms/agentContact/approval/autoReplay/autoRetry/maxAutoRetries）；admin/local                            |
| POST         | `/api/intake`                                    | 需求顾问；admin/local                                                                                                  |
| GET          | `/api/hosts` / `POST /api/hosts`                 | 注册/列出 runtime host（host token 只显示一次）                                                                        |
| GET          | `/api/hosts/:id/turns/next`                      | host token；拉取下一个 turn                                                                                            |
| POST         | `/api/hosts/:id/turns/:turnId/events`            | host token；回传事件（message/text_delta/tool_use/tool_result/turn_end 等）                                            |
| GET          | `/api/hosts/:id/control-events`                  | host token；轮询审批/控制事件（`?ack=` / `?since=`）                                                                   |
| POST         | `/api/agent-tools/gate`                          | 工具门禁回调（Bearer toolGateToken）：`{agentId,laneKey?,slotId?,tool,input,waitForApproval?,approvalId?}` → `{allow,reason,approvalId,wait,final,expiresAt,message}` |
| GET          | `/api/issues` / `GET /api/feedback`              | issue/反馈存储（admin/local 或按权限）                                                                                 |

## 9. 权限摘要

- Agent 创建：已登录用户（含 `member`；auth 关闭时本地）均可创建；创建者成为 `ownerId`，`tenantId` 继承创建者。`visibility=public` 对同租户所有成员可见并可私聊/邀请/使用，`private` 仅 owner/grant 可见。
- `canSeeAgent`：tenant + admin/owner/visibility/grant。
- `canAccessRoom`：tenant + `room.memberIds` 命中。
- `canManageAgent`：admin/owner/`admin` grant。
- `canInviteAgent`：public/team/owner/admin/`invite` grant。
- 跨 tenant 一律拒绝；拒绝访问写 `access_deny` 审计（method/path/userId/reason/资源 id）。
- 管理台 `/api/admin/rooms*` 统一审计门禁：auth off 本地放行；已登录非 admin 写 `access_deny(admin_only)` 后 403；跨 tenant/不存在统一 404。

## 10. 通用限制与未完成

- API 版本化 / OpenAPI schema 尚未提供；写限流按 IP 而非用户/租户细分。
- 媒体代理目前 admin-only；成员级 room↔mxc 映射未完成。
- 收件箱自动补课、undeliverable 通知 UI、经典 floor 模式的 replay 未完整实现。
- 部分 experimental/内部调试脚本接口可能随版本调整。

## 11. 节点网络（LAN 节点发现 / 配对 / 远端执行）

| 方法   | 路径                     | 说明                                                                                                                                                                                                                  |
| ------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/node`              | admin/local；返回本节点 `{nodeId,name,publicKey,fingerprint,endpoint}`、已配对节点、发现到的 LAN 节点（UDP 组播）、`discoveryEnabled`                                                                                 |
| POST   | `/api/node/pairing-code` | admin/local；生成一次性 6 位配对码（2 分钟有效），返回 `{code,expiresAt,ttlMs}`                                                                                                                                       |
| POST   | `/api/node/pair`         | 公开端点（配对码 + Ed25519 proof 保护）；接受对方配对请求，返回本节点 info + 反向 token/proof                                                                                                                         |
| GET    | `/api/peers`             | admin/local；已配对节点列表（不返回 token）                                                                                                                                                                           |
| POST   | `/api/peers/pair`        | admin/local；`{endpoint,code}` 向对方节点发起配对，成功后保存双向凭证                                                                                                                                                 |
| DELETE | `/api/peers/:nodeId`     | admin/local；移除配对节点                                                                                                                                                                                             |
| POST   | `/api/peer/unpair`       | peer 认证；对方节点移除本节点配对时撤销记录                                                                                                                                                                           |
| POST   | `/api/peer/ping`         | peer 认证（`X-AgentIM-Node` + Bearer token）；返回节点 info                                                                                                                                                           |
| POST   | `/api/peer/events`       | peer 认证；接收跨节点 task/approval 事件流（按 event id 幂等写入 `peer-inbox.json`），返回 `{accepted,acceptedIds,duplicates}`                                                                                        |
| GET    | `/api/peer/events`       | admin/local；查看本节点收到的 peer 事件（最近 `limit` 条）                                                                                                                                                            |
| POST   | `/api/peer/turn`         | peer 认证；在**本节点**执行远端 agent turn，返回 NDJSON 事件流（`agentConfig.cwd` 强制按本节点 workspace 解析；支持 claude/codex 的 `toolGate`，body 需带 `toolGate:{url,token}` 指向控制面 `/api/agent-tools/gate`） |

- 已配对节点可作为 agent 的 `hostId`：`peer:<nodeId>`（`POST /api/agents` / `PATCH /api/agents/:id` 支持）；
- `GET /api/bootstrap` 返回 `node`（本节点 public info）和 `nodePeers`（配对的节点摘要），供 UI 选择运行位置。

## 12. 近期修正 / 补充端点与权限说明（2026-12 基线）

- **内嵌组织网络 `/api/dec/*`**：除 `POST /api/dec/guest/challenge`、`POST /api/dec/guest/login`、`GET /api/dec/guest/me` 外，`/api/dec/*` 在 auth on 时要求本地 **admin** session（非管理员返回 403），普通 member 仅允许 `GET /api/dec/bootstrap`。组织管理端点：
  - `POST /api/dec/orgs`、`POST /api/dec/orgs/:id/invite-host|invite|sync|dissolve|leave|remove-local|hosts/bind`、`POST /api/dec/orgs/:id/teams`、`PATCH/DELETE /api/dec/orgs/:id/teams/:teamId...`、`PATCH /api/dec/orgs/:id/policy`、`DELETE /api/dec/orgs/:id/members/:memberId|hosts/:hostId`、`POST /api/dec/invitations/:id/accept|decline`、`GET/POST /api/dec/guests`、`DELETE /api/dec/guests/:userId`、`GET /api/dec/export`、`POST /api/dec/import`、`GET /api/dec/audit`。
  - **管理员变更协同签名**：`POST /api/dec/orgs/:id/admins` 在单管理员时立即落账；多管理员时返回 `{pending:true,request,threshold}` 并向其他管理员主机发送签名请求；接收主机通过 peer 签名路由 `POST /api/net/orgs/:id/admin-change/{request,cosign,reject}` 处理；本机管理员在设置页（或 `POST /api/dec/orgs/:id/admin-change/:requestId/approve|reject`）批准/拒绝；`GET /api/dec/bootstrap` 返回 `pendingAdminChanges`。
- **跨主机用户目录**：`GET /api/net/users`（LAN 联邦节点拉取本机活跃 Matrix 用户）；`GET /api/dec/bootstrap`/主 `GET /api/bootstrap` 中 `humans` 合并远端组织普通用户与公开 Agent。
- **房间成员邀请**：`POST /api/rooms/:id/members` 支持本地/远端组织用户（`userIds`）与本地/远端目录 Agent（`agentIds`，远端 agent 仅联邦邀请，不本地 join）。
- **自检 L2 配置**：`POST /api/agents` 与 `PATCH /api/agents/:id` 支持 `selfCheckL2`（严格布尔，默认 `false`；仅 `selfCheck !== false && selfCheckL2 === true` 时启用歧义信号 L2）与 `selfCheckModel`（可选字符串/null，trim 后 ≤100 字符，空/null 表示沿用 Agent 模型）；非法类型/超长返回 400 且不修改 Agent；`/api/bootstrap`、`/api/agents` 与 create/update 响应返回显式 `selfCheckL2` 与 `selfCheckModel`。`AgentSettings` 保存会回写显式值，默认不打开 L2。审计 `self_check_light`（`result`/`elapsedMs`/`usage`/`degraded`/`origin=self_check_light`，不记正文/凭据）与 `origin=self_check_light` 的 `usage` 行；`self_check_replay` 的 turn/usage 带 `origin=self_check_replay`。
- **Agent 配置**：`POST /api/agents` 支持 `teamIds`（校验同租户 team）与 `parallelism`；`PATCH /api/agents/:id` 接受影响 runtime 的字段并触发热替换（先 drain 活跃 lane，超时按 `AGENT_IM_RUNTIME_DRAIN_TIMEOUT_MS` 中断，队列/coalesced/inbox 保留），也接受 `parallelism`（仅配置/状态，不开放生产并行）；`GET /api/agents` 与 `/api/directory` 返回同一可见卡片集并带 `activeTurns/activeTurnCount`；`GET /api/agents/:id/grants`；`POST /api/agents/:id/session/{reset,handoff,compact}`（handoff/compact 返回 `{path,reset,reloaded,...}`，并重建 runtime 注入交接摘要）。
- **设置/通知**：`PATCH /api/settings` 支持 `agentRooms`、`operator.{roomId,webhookUrl,webhookType(generic|feishu),email,weeklyDigest}`、`approval.{mode,requesterFallback,highRiskApprover,timeoutAction,timeoutMs,alwaysAllowScope,alwaysAllowTtlMs,offline:"wait"}`、`autoReplay`、`autoRetry`、`maxAutoRetries(1..5)`；`POST /api/feedback` 创建 issue 并在 high/critical 且新 issue 时经 OperatorNotifier 发房间/Webhook/邮件通知；`GET/PATCH /api/issues`、`POST /api/approvals`、`GET /api/approvals`、`POST /api/approvals/:id/decide`、`GET/DELETE /api/approvals/grants`。
- **ToolGate**：`POST /api/agent-tools/gate` 仅接受 `Authorization: Bearer <toolGateToken>`（服务内部/peer 调用）；hook 请求携带稳定的 `agentId/laneKey/slotId`（不携带权威 `turnId`），lane 路径按 `agentId+laneKey` 解析唯一 active `turnId/epoch` 并校验 slot↔lane/lease，缺失、歧义或 stale 时 409/403 fail-closed；响应附带解析出的 `turnId/laneKey/slotId/epoch`。高风险工具产生待办审批，审批记录保存 turn/lane/slot/epoch；`waitForApproval:true` 的调用拿到 `approvalId/wait/expiresAt` 后轮询同一审批，后续请求带 `approvalId`，批准时精确消费一次、拒绝/暂停/stale 时返回 `final:true`，不会重复建审批；取消或回合结束后旧请求仍转为 `stale`。`approve-tool` 仍用于 agent 主动 `REQUEST_TOOL` 的持久批准（加入 approvedTools）。gate 对 Bash/PowerShell/Shell 做别名匹配。
- **Peer / Runtime Host**：`POST /api/peers/pair` 与 `POST /api/node/pair` 成功后均刷新该 peer 上已有 agent runtime；`POST /api/peer/turn` 对缺失 peer 的 agent 由本地 `UnavailableRuntime` 优雅失败；`POST /api/hosts`、`GET /api/hosts`、`POST /api/hosts/:id/revoke|agents`、`GET /api/hosts/:id/turns/next`、`POST /api/hosts/:id/turns/:turnId/events`、`GET /api/hosts/:id/control-events`、`POST /api/hosts/:id/heartbeat`（host token Bearer）。
- **其他**：`POST /api/agents/:id/inbox/replay`、`GET /api/inbox`、`GET /api/turns`、`GET /api/turns/:id`（turn 记录含 `laneKey/slotId/epoch/parallelism/errorCode/usage/costUsd`，中断保留 `status=failed`）、`POST /api/turns/:id/{discard,retry}`、`GET /api/search?q&limit&cursor`、`GET /api/directory`、`GET /api/rooms/directory`、`GET /api/audit`、`GET /api/audit/export`、`POST /api/admin/kill`、`POST /api/admin/pause-all`、`POST /api/admin/tools-mode`、`POST /api/admin/backup`、`GET /api/admin/backups`、`GET /api/admin/rooms*`（admin-only，含 Oversight 消息/Owner 转移/成员/暂停/删除）。`POST /api/auth/register` 受 `AGENT_IM_REGISTRATION` 策略控制；`GET /api/auth/me` 未登录时仍返回 200 但 `user:null`（脚本请用 `/api/bootstrap` 等鉴权端点判断会话有效性）。
- **错误语义**：畸形 JSON → 400 `invalid JSON body`；请求体超限 → 413；写 API 限流 → 429 `too many requests`；登录失败限流 → 429 `too many login attempts`。

## 13. 组织节点远程执行与组织 Host 列表（2026-12-18）

- `GET /api/bootstrap` 新增 `orgHosts`：当前已加入联邦组织中与共享组织内的其他活跃 Host（`hostId`、`name`、`matrixServerName`、`orgIds`、`orgNames`）；本地 Agent 若 `hostId` 为 `org:<hostId>` 会带 `hostName`。
- `POST /api/agents` / `PATCH /api/agents/:id` 的 `hostId` 新增 `org:<hostId>`：校验目标为共享组织内活跃 Host；Agent 仍在本机创建，`ownerId` 为创建者、`tenantId` 继承创建者；组织节点暂不支持 toolGate（返回 400）；`hostStatusFor` 对离线组织节点返回 `offline`。
- 组织账本节点间签名接口（非浏览器调用，需 `X-AgentIM-Host`/`X-AgentIM-Ts`/`X-AgentIM-Sig`，发送方须与本机共享组织且均为活跃 Host）：
  - `GET /api/net/exec/info`：返回 `{ok,hostId,name,remoteExecution}`。
  - `POST /api/net/exec/turn`：请求 `{turnId,agentId,sessionKey,taskId,agentConfig,envelope}`；执行端强制 `agentConfig.cwd=null`、在本地用 `createLocalRuntime` 运行并返回 NDJSON 事件流；写 `org_host_exec_turn` 审计；`AGENT_IM_ORG_REMOTE_EXEC=0` 时返回 403。
- 工作区：执行节点把 workspace 建在 `AGENT_IM_WORKSPACE_ROOT/org-hosts/<发起 hostId>/agents/<agent>/`（未设置时 `<dataDir>/org-exec-hosts/<发起 hostId>/agents/<agent>/`）；带 `taskId` 时用 task workspace。native session 保存在执行节点，切换 `hostId` 不迁移。
- `POST /api/net/*` 权限：仍由内嵌 `DecentralizedHost` 的签名校验与组织账本控制，浏览器 `/api/net/*` 代理不额外放宽。

## 14. 外部 Agent 接入 S1（`/api/agent/v1`，2026-12-19）

- **Token 管理（人类 session，`canManageAgent`）**：`POST /api/agents/:id/tokens` `{name, scopes?, expiresInDays?}` → 201 `{id, token, name, prefix, scopes, createdAt, expiresAt}`（明文仅返回一次，只存 sha256）；`GET /api/agents/:id/tokens` → `{tokens}`（无明文/无 hash）；`DELETE /api/agents/:id/tokens/:tokenId` → `{ok,id,revokedAt}`（未知 404 `token_not_found`，重复撤销幂等）。默认 30 天，`expiresInDays` 1–90，每 agent 活跃 token ≤20；错误 `invalid_name`/`invalid_scope`/`invalid_expiry`/`too_many_tokens`/`forbidden`/`agent_not_found`。
- **Agent API**：`Authorization: Bearer aim_agt_<id>_<secret>`（不读 cookie/query；失败统一 401 `invalid_agent_token`；scope 不足 403 `insufficient_scope`+`required`）。路由：`GET /whoami`、`GET /rooms`、`GET|POST /rooms/:roomId/messages`、`GET /wait`、`GET /events`、`POST /inbox/:eventId/ack`；错误统一 `{error, code}`；按 token 限流（读 240/min、写 60/min、wait 与 events 各并发 ≤2，env `AGENT_IM_AGENT_API_READ_RPM`/`AGENT_IM_AGENT_API_WRITE_RPM`/`AGENT_IM_AGENT_API_WAIT_CONCURRENCY`/`AGENT_IM_AGENT_API_STREAM_CONCURRENCY`），写审计 `{kind:"agent_api", tokenId, agentId, action, roomId?, eventId?, status}` 不含正文/secret。
- **driver 互斥**：`PATCH /api/agents/:id {driver: "gateway"|"external"}`；非法 400 `invalid_driver`；有 active turn 切 external → 409 `agent_has_active_turn`；external 期间唤醒只落 inbox pending（reason `external_driver`）、不建 turn/不拉 runtime；gateway 驱动时 POST messages → 409 `agent_driven_by_gateway`。Agent 视图/card 返回 `driver` 与 `lastSeenAt`；card 与 whoami 返回 `externalStale`（env `AGENT_IM_EXTERNAL_STALE_MS`，默认 900000）。
- **发送**：`POST /rooms/:roomId/messages` `{text, replyTo?, threadId?, clientMessageId?, taskId?}` 复用 gateway 回复解析/副作用；PASS → 200 `{action:"pass",sent:false,eventId:null}`，消息 → 201 `{action:"message",sent:true,eventId,roomId,threadId,createdAt}`；`Idempotency-Key` 头优先于 `clientMessageId`，`(agentId,key)` 24h 重复返回首次结果（200）。
- **CLI/MCP**：`scripts/agent-im-client.mjs`（`whoami`/`rooms`/`read`/`send`/`wait`/`ack`/`events`，`AGENT_IM_URL` + `AGENT_IM_AGENT_TOKEN` 或 `--config` 0600 文件）与 `scripts/agent-im-mcp.mjs`（stdio，`agentim_whoami`/`agentim_rooms`/`agentim_read`/`agentim_send`/`agentim_wait`/`agentim_ack`/`agentim_events`）。`events` 映射 SSE 端点：CLI 支持 `--after`/`--last-event-id`/`--max-events`/`--timeout` 并按行输出 JSON 事件，MCP `agentim_events` 收集 `after`/`lastEventId`/`maxEvents`/`timeoutMs` 范围内的事件；token 不进 argv/日志。
- **S2a 只读 tasks/knowledge（`agent:read`，token 绑定 agent）**：`GET /tasks?status=&roomId=` → `{tasks, total, truncated}`（`taskView` 无 `decompositionKeys`，`updatedAt` 降序/id 升序，最多 500；`status` 逗号白名单非法 400 `invalid_request`；`roomId` 不存在/跨租户 404 `room_not_found`，非成员 403 `not_room_member`；可见性 = 同租户且 owner/claimant/createdBy 或任务房间成员）；`GET /tasks/:taskId` → `{task, artifacts, verificationHistory}`（artifacts 公开投影 `{id,kind,ref,title,url,agentId,createdAt}`）；`GET /tasks/:taskId/events` → 与人类 `GET /api/tasks/:id/events` 同形且 sanitize 私有字段；不可见/不存在/跨租户统一 404 `task_not_found`。`GET /knowledge` → 与人类 `GET /api/agents/:id/knowledge` 同形（无 `:agentId` 变体）；`/tasks*` 与 `/knowledge*` 的 POST/PUT/PATCH/DELETE 在 agent 前缀返回 404 `invalid_request`。GET 不写审计；任务写仍走 `POST /rooms/:roomId/messages` 标记。
- **S2b 媒体（`agent:read` / `agent:send`）**：`GET /rooms/:roomId/messages` 中非 `m.text` 且有 `url` 的消息项追加 `attachments: [{kind,msgtype,url,name,mimetype,size}]`（红消息/redacted 无 attachments）；`GET /media?uri=<encodeURIComponent(mxc://...)>` 校验 `mxc://<server>/<id>`（非法 400 `invalid_media_uri`）与 media-index 同租户房间成员可见性（跨租户/非成员/不存在统一 404 `media_not_found`），返回原始字节 + `/api/media` 安全头，支持 Range 206/416，下载上限 `AGENT_IM_AGENT_API_MEDIA_MAX_BYTES`（默认 20MB，超出 413 `media_too_large`）。`POST /rooms/:roomId/media` JSON `{filename,contentType,data,text?,threadId?}`：房间/成员/驱动校验（404 `room_not_found`、403 `not_room_member`、gateway 驱动 409 `agent_driven_by_gateway`）；文件名 1–200、contentType 1–120、caption ≤4000（400 `text_too_long`）、threadId 可省略（默认 main）；显式 null/空串/空白/带空格/非字符串/其它非 main 值 400 invalid_request、空文件 400 `empty_file`、非法 base64 400 `invalid_request`、超 25MB/1.4 倍请求体 413 `file_too_large`；成功 201 `{eventId,roomId,threadId:"main",msgtype,url,fileInfo,mentions,createdAt}`；`Idempotency-Key` 同载荷重放 200/并发去重、不同载荷 409 `idempotency_conflict`（持久化与租约门禁在 S2d）；审计 `agent_api action=media_upload` 不记字节/caption；外部发送/上传不解析本地路径。
- **S2c SSE events（`agent:read`）**：`GET /api/agent/v1/events`（仅 header Bearer）；游标优先级 `Last-Event-ID` 头 > `after` 查询参数 > 无（与 `wait` 同格式不透明 cursor `v1:<createdAt>:<eventId>` base64url，可互换）；游标必须是规范 base64url（尾部多余字符/填充/非规范编码均拒绝），非法游标在写响应头前返回 400 JSON `invalid_cursor`（不是事件流）；同一 `createdAt` 的事件按与增量游标过滤相同的比较器排序。响应头同 `/api/events`：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive`、`X-Accel-Buffering: no`；建连立即发送 `retry: 3000` 与 `event: ready` + `data: {serverTime, cursor}`（无游标为 null）。随后按 `(createdAt, eventId)` 升序推送游标之后（无游标时从保留窗口最早开始 backlog，含 processed/skipped 记录）的每条 inbox 记录：`id: <encodeAgentCursor(record)>`、`event: inbox`、`data: {eventId,roomId,threadId,createdAt,status,statusReason,attempts}`（与 `wait` 同形）；实时新记录 ≤1s 推送，空闲心跳 `: ping`（默认 15s，env `AGENT_IM_AGENT_API_STREAM_HEARTBEAT_MS`）。语义 at-least-once，只读 inbox 不改状态、不写审计；并发每 token ≤ `AGENT_IM_AGENT_API_STREAM_CONCURRENCY`（默认 2，与 `wait` 独立），超出 429 `stream_concurrency_limit` + `Retry-After: 1`，连接关闭立即释放；`AGENT_IM_AGENT_API_STREAM_MAX_MS`（默认 30 分钟）到期服务端主动结束流，客户端凭 `Last-Event-ID` 重连。

- **S2d 租约与持久化幂等（§4.5/§6.1）**：`POST /lease` `{clientId, ttlMs?}`（`clientId` 1–64 字符 `[A-Za-z0-9._-]`，非法 400 `invalid_client_id`；`ttlMs` 默认 60000、整数 1000–300000，越界/非整数 400 `invalid_ttl`；gateway 驱动 409 `agent_driven_by_gateway`）→ 200 `{leaseId, clientId, ttlMs, expiresAt}`（`leaseId` 32 字符不透明随机串，仅本次响应返回，不进审计/日志/错误；同 `clientId` 重取换发新 `leaseId` 且旧值立即失效；他人未过期持有 409 `lease_held` + `{expiresAt}` + `Retry-After`）。`POST /lease/renew` `{leaseId}` → 200 `{leaseId, expiresAt}`（按原 ttl 从当前时间延长；非当前/过期/释放后 409 `lease_lost`，不自动偷回）。`DELETE /lease` `{leaseId}` → 200 `{ok:true, released:boolean}`（未知/已过期幂等返回 `released:false`）。租约为内存态、不持久化；`whoami` 追加 `lease: {active, expiresAt}`（不返回 leaseId/clientId）。写门禁：`driver=external` 且存在未过期租约时，`POST /rooms/:roomId/messages`、`POST /rooms/:roomId/media`、`POST /inbox/:eventId/ack` 必须携带匹配的 `X-Agent-Lease`，否则 409 `lease_held` 且无副作用；无活跃租约时保持 S1 行为；读端点不受影响；`external → gateway` 切换清空租约并审计 `agent_lease_released{reason:"driver_switch"}`；成功 acquire 审计 `agent_lease_acquired{agentId,clientId,expiresAt}`（renew 不审计），释放/接管/过期/切换审计 `agent_lease_released{agentId,clientId?,reason}`，均不含 leaseId。持久化幂等最小结果写入 `<dataDir>/agent-api-idempotency.json`（原子写，`{version, records:[{keyHash, agentId, result, expiresAt, fingerprint?}]}`；`keyHash = sha256(agentId + "\n" + key)`，media 使用 `media:` 命名空间；send/media 共用，TTL 24h、写入清理过期、上限 5000 先清过期再淘汰最旧；不存正文/文本/附件字节，media 仅存派生 payload fingerprint 维持冲突检测；并发 in-flight 仍内存去重；重启后同 key 重放返回首次结果 200 不重复发送，不同载荷同 media key 仍 409 `idempotency_conflict`）。CLI 新增 `tasks`/`task <id>`/`task-events <id>`/`knowledge`/`media-get <uri> [--output <path>]`/`media-upload <roomId> --file <path>`/`lease acquire --client-id <id> [--ttl-ms <ms>]`/`lease renew`/`lease release`（写命令自动带 `AGENT_IM_AGENT_LEASE` 或 `--config` leaseId 作为 `X-Agent-Lease`，token/leaseId 不进 argv）；MCP 新增 `agentim_tasks`/`agentim_task`/`agentim_task_events`/`agentim_knowledge`/`agentim_media_get`/`agentim_media_upload`/`agentim_lease_acquire`/`agentim_lease_renew`/`agentim_lease_release`，`agentim_send`/`agentim_ack`/`agentim_media_upload` 支持可选 `leaseId` 参数映射为 header。
