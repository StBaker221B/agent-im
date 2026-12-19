# 自动化规则 / 工作流设计（v0.1 评审修订版；阶段1–4后端与设置页 UI 已实现）

简体中文 | [English](en/automation-design.md)

> 状态：**阶段1–4后端与设置页 UI 已实现**（规则存储/CRUD、schedule/task/webhook 事件、五类动作、Webhook secret 生成/轮换、公开入站验签/防重放/限流、持久化 run 历史与分页审计、幂等去重、causation 防环与安全出站，以及设置›自动化规则管理界面；见 issue-log IM-64/IM-69/IM-75/IM-80/IM-92）。独立评审结论为“有条件通过”，6 项必改与同类建议已回写；dry-run 与手动重试仍待后续阶段。来源：`docs/requirements.md` §8 的 P2 新需求。

## 1. 目标与原则

- **规则解决重复动作**：当某件事发生时，在满足条件后自动执行一组固定动作；Agent 仍负责需要判断、协作和执行工具的工作。
- **可解释、可停用、可审计**：每条规则都能用“当……且……则……”读懂；每次触发生成独立 run，逐步记录结果；管理员可立即停用。
- **复用现有能力**：定时复用任务调度器；消息复用 Matrix 入站归一化与 `mentionIdsIn`；任务复用 TaskStore 状态机和派发规则；通知复用 OperatorNotifier；审计复用 `audit.jsonl`；备份复用现有备份清单。
- **默认防环、最小权限**：自动化产生的消息/任务/唤醒默认不会再次触发自动化；v0 只允许租户管理员配置，不冒充人类或 Agent 身份。
- **先做线性规则**：v0 是单触发器、条件列表、顺序动作；不做任意脚本、分支/循环、并行扇出或第三方 OAuth。

## 2. v0 范围

### 包含

- 触发器：定时 `cron` / 间隔、任务事件、消息关键字 / `@`、附件到达、入站 Webhook。
- 条件：对规范化事件字段做 `eq` / `neq` / `contains` / `in` / `exists`，最多 10 条，全部满足。
- 动作：向房间发消息、创建任务、派发既有关联任务、向 Agent 注入内部唤醒、调用出站 Webhook。
- 启停、手动 dry-run、手动运行、去重、运行历史、失败重试、限流、审计、备份。

### 不包含

- 用户自定义 JavaScript、模板内函数调用、正则表达式、网络抓取或数据库查询。
- 分支、循环、并行、子工作流、人工审批节点。
- 跨租户规则、跨组织共享规则、规则定义经 Matrix/联邦同步。
- 邮件动作、飞书双向回调、任意自定义 HTTP Header 或凭证代理。
- 附件内容识别/OCR、Agent 自主创建规则。

## 3. 数据模型

新增 `app/automations.mjs`，持久化两个文件：

- `data/automations.json`：规则定义，加载时严格归一化、损坏 fail-closed。
- `data/automation-runs.json`：有界运行历史（默认保留 30 天且最多 5000 条，可配置），原子写入。

规则与运行记录都纳入默认备份、初始化数据目录和恢复清单。

```text
AutomationRule = {
  id: "auto-<ts>-<rand>",
  tenantId,
  name, description,
  enabled,
  trigger: { type, config },
  conditions: { all: [{ path, op, value }] },
  actions: [{ type, config }],
  ownerId, createdBy,
  revision: 1,
  createdAt, updatedAt
}

AutomationRun = {
  id: "arun-<ts>-<rand>",
  ruleId, ruleRevision, ruleName, tenantId,
  trigger: { type, sourceEventId, occurredAt, summary },
  status: "queued"|"running"|"succeeded"|"partial"|"failed"|"skipped",
  dedupeKey, rootRunId, parentRunId?, chainDepth,
  startedAt, finishedAt, errorCode?, errorMessage?,
  steps: [{
    index, actionType,
    status: "pending"|"succeeded"|"failed"|"not_run"|"skipped",
    targetSummary, startedAt, finishedAt, errorCode?
  }]
}
```

- 运行记录保存规则名和 revision 快照；规则之后修改或删除，历史仍可读。
- 运行历史不保存完整消息正文、Webhook 原始 body 或任何 secret；只保存脱敏摘要、目标 ID、结果和错误码。
- 规则/运行 ID 全局唯一；所有读写同时校验 `tenantId`。

## 4. 事件模型与触发器

服务内发布统一的 `AutomationEvent`；只有领域状态**已持久化成功后**才发布，避免失败回滚后执行副作用。

```text
AutomationEvent = {
  id, tenantId, type, occurredAt,
  actor: { kind: "human"|"agent"|"system", id? },
  roomId?, taskId?, goalId?, agentId?,
  data: {...白名单字段...},
  origin: {
    source: "live"|"automation"|"automation_effect",
    ruleId?, runId?, rootRunId?, chainDepth
  }
}
```

### 4.1 定时触发器

- `schedule` 支持五段 cron（IANA 时区）或 `intervalMinutes >= 1`，二选一。
- 复用现有 30 秒调度 tick 与 `app/tasks.mjs` 的 cron/timezone 求值语义；最小时间粒度为 1 分钟。由 UTC 分钟槽计算下一次触发，DST 重复/缺失时间保持同一语义。
- 重启或停机期间错过的多个槽位默认**只补跑当前一个槽位**；不连续补发。单次 tick 对同一规则最多产生一个 run。
- 去重键包含规则 ID 与 UTC 槽位，重复 tick/重启不会重复执行同一槽位。

### 4.2 任务事件

- 类型：`task.created`、`task.dispatched`、`task.done`、`task.failed`、`task.blocked`、`task.awaiting`、`task.cancelled`。
- 事件来自 TaskStore 持久化后的状态转换；Task 增加持久化、单调递增的 `revision`（创建为 1）。TaskStore 的所有持久化变更入口（create/update、dispatch、claim/release、status、verify、rollup/reconcile、recover 等）都必须在写盘成功后递增一次，事件 ID 使用 `task:<taskId>:<revision>`；不能用可能重复的 `updatedAt` 代替。
- 过滤字段：`roomId`、`goalId`、`ownerId`、`status`、`kind`、`priority`、`needsAttention`。
- 普通编辑不触发状态事件；只有实际状态/关注字段变化才触发。

### 4.3 消息与附件触发器

- `message` 只处理新入站 `m.room.message`；编辑、撤回、reaction、内部 self-check 默认不触发。
- 过滤字段：房间集合、发送者类型（human/agent/system）、消息类型、字面量关键字列表（默认不区分大小写）、被 `@` 的成员 ID。
- `attachment` 是消息事件的专用投影，按房间、MIME 类型和字节数过滤。事件 `data` 固定含 `{roomId,senderId,eventId,partIndex,filename,mimeType,bytes}`；当前一条消息一个附件时 `partIndex=0`，未来一条消息多附件时每文件发一个事件，ID 为 `<eventId>:<partIndex>`，避免只处理第一个或重复触发。
- 关键字在 Unicode 规范化后的纯文本上匹配；v0 不支持正则，避免 ReDoS。关键字最多 20 个、每个最多 100 字符。
- 入站消息先完成租户/房间成员解析与 mention 解析；被删除账号、redacted 消息和内部提示不进入自动化。

### 4.4 入站 Webhook

- 每个 Webhook 触发器有不可猜测的 `publicId` 和独立 HMAC secret；secret 只存 `secrets.json`，规则文件只保存引用。
- 公开端点：`POST /api/automation-hooks/:publicId`，不依赖登录态；要求：
  - `Content-Type: application/json`，body 必须是 JSON object，最大 64 KiB；
  - `X-AgentIM-Timestamp` 为 Unix 秒或毫秒整数，且在服务器时间 ±300 秒内；
  - `X-AgentIM-Signature: sha256=<HMAC-SHA256(secret, timestamp + "." + rawBody)>`；
  - `X-AgentIM-Event-Id` 为幂等键；缺失时使用规范化 body 的 SHA-256，并在 10 分钟内去重。
- 验签失败、过期、超限、重复事件写脱敏审计，不创建新 run；重复事件返回 `200 {"ok":true,"duplicate":true,...}`，验签失败统一返回 `401 {"error":"webhook_rejected"}`，超限 413，限流 429。
- 公开路由只精确匹配该路径的 `POST`，不进入普通会话鉴权旁路，不允许通配 CORS，不读 Cookie 作为授权。读 body 前先拒绝超过全局 64 KiB 的 `Content-Length`；无长度/分块请求在流式读取达到 64 KiB 时立即中止。规则自定义的较小 `maxBytes` 在验签后按实际字节数校验，避免未认证请求借 413/401 差异枚举规则配置。JSON 最大嵌套深度 8，拒绝数组根与非 object 根。
- HMAC 用 `crypto.timingSafeEqual` 比较等长摘要；未知 `publicId` 使用 dummy secret 走同样计算，对外统一返回 `401 {"error":"webhook_rejected"}`（仅限流用 429、超限用 413），细节只进 audit，避免枚举触发器和泄露原因。
- 限流在验签/建 run 前执行：每个 `publicId` 60 次/分钟、每来源 IP 120 次/分钟；同一 `publicId+IP` 在 5 分钟内签名或时间戳校验失败 10 次后退避 5 分钟（429）。限流计数只存内存并定期清理，不把原始 IP 写运行历史或审计。
- secret 引用键固定为 `automation.webhook.<ruleId>.<triggerId>:<generation>`；轮换先写新 generation，再原子提交规则 revision/引用，提交后旧 generation 立即失效，旧 secret 异步清理。secret 只在创建/轮换响应中显示一次，接口不返回明文。

## 5. 条件与模板

- 条件只可读取事件白名单路径（如 `trigger.task.status`、`trigger.message.text`、`trigger.webhook.payload.env`），不允许原型路径、下标表达式或任意属性访问。
- 操作符：`eq`、`neq`、`contains`、`in`、`exists`、`gt`、`gte`、`lt`、`lte`；`gt/gte/lt/lte` 仅用于有限的 number 字段（如附件字节数、优先级），全部条件为 AND，最多 10 条。
- 文本模板只允许 `{{trigger.task.title}}`、`{{trigger.message.senderName}}`、`{{rule.name}}` 这类固定占位符；不执行 JavaScript/Handlebars helper。
- 渲染结果有硬上限：消息 8 KiB、任务标题 200 字符、任务描述 8 KiB、唤醒提示 4 KiB、Webhook JSON 64 KiB。
- 条件或模板求值失败时，整个 run 标为 `skipped`（`condition_error`），不执行任何动作。

## 6. 动作

### 6.1 `room.message`

- 字段：`roomId`、`textTemplate`、`mentions`（成员 ID 数组）、可选 `threadId`。
- 保存时和执行时都校验房间属于规则租户且规则 owner 可访问；mention 必须是该房间成员。
- 渲染后必须用与入站相同的文本 `@` 解析规则生成最终 mention 集合：显式 `mentions` 与正文中可解析的 `@handle` 取并集。任何看起来像 `@token`、但无法唯一解析为当前房间成员的内容都使该动作失败（`unresolved_mention`），不得偷偷唤醒或保留悬空 `@`；`m.mentions` 与可见正文必须一致。
- 以自动化服务身份发送，消息 metadata 带 `com.agentim.automation_id` / `automation_run_id`，客户端显示“自动化”标记，不冒充人类或 Agent。
- Matrix transaction ID 由 `runId + actionIndex` 确定，重复投递可幂等。

### 6.2 `task.create`

- 复用 `POST /api/tasks` 的字段与校验：标题、描述、验收标准、房间、owner/assignee、Goal、优先级、到期、依赖等。
- 可设 `dispatchNow`（默认 false）；true 时沿用现有调度资格检查（未暂停、房间成员、workspace/claim 规则），不绕过审批或阻塞条件。
- 任务记录 `origin = { kind: "automation", ruleId, runId, actionIndex }`；相同来源键只创建一次。

### 6.3 `task.dispatch`

- 用于“把当前事件关联的任务派给 Agent”或指定一个同租户 pending 任务；字段：`taskId`（可来自事件）、可选 `agentId`。
- 执行前重新检查任务状态、租户、房间成员、Agent 可见/active/未暂停、依赖/子任务/claim 资格。
- 调用现有 `dispatchTask`，不复制另一套派发状态机；已终态或已派发的任务视为幂等 no-op。

### 6.4 `agent.wake`

- 字段：`agentId`、`roomId`、可选 `promptTemplate`。
- 通过 gateway/调度器追加仅目标 Agent 本回合可见的内部 `intent=automation` 提示，不写入 Matrix；提示含规则名、事件摘要、`rootRunId/parentRunId/chainDepth`，并明确 sender 不是房间成员。
- 校验 Agent active、未暂停、同租户、在目标房间中；同一 `runId + actionIndex` 只唤醒一次。
- 目标 Agent 仍在忙碌时沿用现有 per-agent coalescing；自动化不能抢占或中断当前 turn。
- 该内部提示附带的自动化 causation 必须随 turn 传播：gateway 对该 turn 产生的 Matrix 回复、任务创建/状态变更和其他副作用写入 `origin.source="automation_effect"` 及相同的 `rootRunId/chainDepth+1`。因此 Agent 回复再次带 `@`，或回复中创建/推进任务时，默认规则仍不会命中，不能只靠动作消息自身的 `source="automation"` 防环。

### 6.5 `webhook.post`

- 只支持 `POST` 到 HTTP(S) URL，拒绝 URL 内凭证、非标准端口策略、自定义敏感 Header、代理环境变量和非 JSON 类型。保存时用公共校验；执行时必须走独立 `safeOutboundWebhookFetch`，不能直接调用裸 `fetch`。
- `safeOutboundWebhookFetch` 在每次执行时解析 A/AAAA；除精确命中主机级 allowlist 的 `host:port` 外，拒绝 loopback、unspecified、link-local、multicast、reserved、metadata、IPv4 私网（10/8、172.16/12、192.168/16）与 IPv6 ULA（fc00::/7）等非公网地址。解析出的**任一**地址不合格即拒绝；随后固定选中的 IP 建立连接（保持原 Host 与 TLS SNI），避免 DNS rebinding；不跟随重定向。
- 如部署确实需要内网 Webhook，只能由 host admin 在主机设置显式配置 `automation.outboundWebhookAllowlist`（精确 host:port，默认空）；规则作者不能自行放宽。连接时再次检查固定 IP，响应体最多读取并丢弃 64 KiB，5 秒超时。
- body 是模板渲染后的 JSON，最大 64 KiB；使用 `Idempotency-Key: <runId>:<actionIndex>`。消息正文、任务描述等标为 `sensitive` 的字段默认不能进入出站模板；规则显式设 `allowSensitivePayload:true` 才可读取，保存/运行前需二次确认并写 audit。
- 2xx 为成功；超时、429、5xx 可重试，其他 4xx 不重试。外部接收方若不支持幂等键，仍应按 at-least-once 语义处理。
- **上线门槛**：`safeOutboundWebhookFetch`、DNS 钉定、私网全段拦截、禁重定向、响应体上限和对应测试未完成时，M2 不启用 `webhook.post`；不得退回现有只做字面量检查的 `validateOutboundWebhookUrl`。

## 7. 执行流水线

1. 领域代码提交状态，发布 `AutomationEvent`。
2. 匹配同租户 `enabled=true` 且触发器类型一致的规则。
3. 用规则当前 revision 求值条件，计算稳定的 `dedupeKey`，原子写入一条 `queued` run；重复键直接返回已有 run。
4. 如果同一规则已有 `queued/running` run，本次记录为 `skipped`（`rule_busy`），不排队。
5. 动作初始化为 `pending`，串行执行；每个动作重新校验当前权限/目标存在性并写 step 结果。默认遇到失败停止后续动作，后续步骤标为 `not_run`，run 标为 `partial`（此前有成功步骤）或 `failed`。
6. 完成时写最终状态和 audit；失败不会回滚已成功的副作用。

失败重试：

- `POST /api/automation-runs/:id/retry` 不重跑 `succeeded` 步骤；从首个 `failed` 步骤起，把该步骤及其后的 `not_run` 步骤恢复为 `pending` 再按原顺序继续。永久 4xx/权限/校验错误允许人工修正目标后重试，不能自动重试。
- 所有动作适配器必须使用第 6 节的稳定幂等键；Webhook 以外卖型语义明确记录为 at-least-once。
- 自动重试只针对超时/429/5xx，最多 2 次退避重试（5s、30s）；校验、权限、400/404 不重试。
- 启动恢复：`queued` run 保持 `queued` 并重新入队（若规则已禁用/删除则标 `skipped`）；`running` run 转 `failed(errorCode="interrupted")`，可按幂等键重试失败步骤。若某规则已有待恢复的 `queued/running` run，新触发仍记 `rule_busy` 跳过，但已有 run 不会被删除或永久跳过。

## 8. 去重、限流与防环

- 去重键：
  - schedule：`ruleId + UTC 槽位`
  - task：`ruleId + task:<taskId>:<revision>`
  - message/attachment：`ruleId + Matrix eventId`
  - webhook：`ruleId + X-AgentIM-Event-Id`（或 body hash）
- 去重至少保留 7 天；运行历史保留时间不得短于去重窗口。
- `origin.source="automation"`（规则直接动作）和 `origin.source="automation_effect"`（自动化唤醒 turn 产生的 Agent 回复、任务和后续状态变更）都不进入自动化匹配；需要链式自动化时以后单独设计显式 opt-in。
- causation 随动作结果、Matrix 消息 metadata、内部 wake envelope 与 Task `origin` 传播；默认每条链最多 `chainDepth=2`、最多 8 个 run。达到上限即使未来显式开启链式规则也记录 `chain_limit` 并停止，当前 v0 则直接 `loop_suppressed`。
- 每个租户最多 200 条规则；每条规则最多 10 个动作、每分钟最多 20 次 run；每租户每分钟最多 200 次 run。
- 队列为单进程内存队列 + 持久化 run 状态，默认并发 4 个 run；超限留在 `queued`，重启后重新入队。`rule_busy` 只跳过本次新触发，不取消已经排队的 run。
- paused 房间仍可保留规则，但默认不执行发送到该房间的动作，并记录 `target_paused`；任务/唤醒还须检查 Agent 状态。

## 9. 权限、审计与隐私

- v0 规则管理仅限**当前租户的 host admin**；所有 `/api/automations*` 管理路由必须调用 `requireHostTenantAdmin`（不得使用缺少 host-tenant 校验的 `requireAdminOrLocal`），list/detail/CRUD/dry-run/run/retry/rotate/run-history 全部同权，成员 403、跨租户 404。公开 Webhook 端点单独按 §4.4 验签。
- 规则 `ownerId` 必须是 active 的当前租户 admin。owner 被降级、禁用或删除时，规则自动置 `enabled=false` 并写 `automation_owner_invalid` audit；不得在检查时自动换 owner，须由现 host admin 通过 PATCH 指定新 owner 并重新启用。
- 目标权限在保存、dry-run 和执行时都要校验：房间可访问、Agent active/未暂停/同租户、任务可见且属于同租户。
- 规则写入/启停/删除、Webhook secret 轮换、手动运行、每个 run 的开始/结束/跳过/失败都写 audit：
  `automation_created|updated|enabled|disabled|deleted`、`automation_triggered`、`automation_run_started|finished|failed|skipped`、`automation_action_failed`、`automation_webhook_rejected`。
- 审计只记录 `ruleId/runId/actionIndex/type/status/errorCode/targetIds`，不记录正文、原始 Webhook body、签名或 secret；目标 Agent 的内部唤醒不进入 Matrix。
- 规则 JSON 不接受内联 secret/Header；入站签名 secret 进 secret store。所有 API 输出遵守租户隔离和字段白名单。

## 10. API

| 方法与路径                                        | 作用                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------- |
| `GET /api/automations?enabled=&trigger=`          | 管理员列出本租户规则                                                    |
| `POST /api/automations`                           | 创建规则并校验触发器/条件/动作/目标                                     |
| `GET /api/automations/:id`                        | 规则详情、最近运行摘要                                                  |
| `PATCH /api/automations/:id`                      | 更新字段并递增 revision；`enabled` 启停                                 |
| `DELETE /api/automations/:id`                     | 删除规则；历史 run 保留                                                 |
| `POST /api/automations/:id/dry-run`               | 用样例事件校验条件、渲染和解析目标，不产生副作用                        |
| `POST /api/automations/:id/run`                   | 管理员手动触发一次（禁用规则需显式 `force:true`）                       |
| `GET /api/automations/:id/runs`                   | 按 `status`/`limit`/`cursor` 分页查看运行历史；规则删除后仍可按快照读取 |
| `GET /api/automation-runs/:runId`                 | 查看步骤级结果                                                          |
| `POST /api/automation-runs/:runId/retry`          | 只重试失败步骤                                                          |
| `POST /api/automations/:id/rotate-webhook-secret` | 轮换入站 Webhook secret，旧 secret 立即失效                             |
| `POST /api/automation-hooks/:publicId`            | 验签后的公开入站 Webhook                                                |

创建/更新必须拒绝未知字段、超限内容、无效 cron/timezone、内联 secret、越权目标；错误使用 400/403/404/409，并返回稳定错误码。`DELETE` 后历史仍按 run 快照可读；`GET /api/audit` 支持按 `kind/ruleId/runId` 过滤并返回自动化审计字段。

## 11. UI

- 放在 **设置 → 自动化与通知 → 自动化规则**（仅 host admin 可见）；入口展示启用数与最近失败数，普通成员看不到入口且服务端仍返回 403。
- 列表：名称、说明、触发器摘要、动作摘要、启停开关、最近运行状态/时间/错误码、Webhook Public ID；支持按触发器与启停状态筛选，空态提供“新建规则”主操作。
- 编辑器为可滚动模态抽屉，按“当 / 且 / 则”组织：触发器支持 cron/interval、任务事件、房间消息、入站 Webhook；条件提供当前触发器允许路径与模板占位符提示；动作支持 `room.message`/`task.create`/`task.dispatch`/`agent.wake`/`webhook.post` 的对应表单字段；保存时执行与后端一致的 cron/interval/长度/条件路径/动作配置校验。
- 运行历史为独立弹窗：按状态过滤，显示 run 状态、时间、步骤动作、目标摘要与错误码，支持 cursor 的“加载更多”；空列表与加载/错误重试齐全。
- Webhook secret 在创建/改为 Webhook 触发器或轮换后以独立弹窗仅显示一次，提供 Public ID、接收地址与复制按钮；关闭后不再出现在规则列表。删除规则需确认并说明历史保留、停用立即生效但不可撤销已发生动作。
- 状态齐全：加载骨架（`role=status`）、错误原因+重试（`role=alert`）、空态/筛选空态、禁用与忙碌状态；模态框使用焦点隔离、Esc 关闭与焦点归还，图标按钮有 `aria-label`，移动端单列布局不出现横向滚动。

## 12. 存储、跨模式与运维

- `automations.json` 与 `automation-runs.json` 采用原子写；加载时版本化迁移并严格校验，损坏时 fail-closed 并保留 `.corrupt-*`，不得静默清空规则。
- 备份/恢复、`scripts/init-instance.mjs`、`scripts/build-clean-data.mjs` 和部署文档加入两个文件；恢复后 scheduler 从持久化槽位/历史重新计算下一次触发，不补发多个历史槽位。
- Matrix 联邦模式下，规则只存在控制面主机；本地入站消息/本地任务状态变化可触发规则，跨主机 Agent 通过现有任务派发/Matrix 通道收到动作。
- 规则定义不通过 Matrix 或联邦同步；远端节点离线时动作沿用现有任务/消息重试语义并记录失败，不另造分布式队列。
- Lite/去中心化 host 暂不复刻该引擎；若后续需要，沿用同一数据模型与动作语义，但需单独设计签名规则与事件账本。

## 13. 测试与验收

- 单元测试：schema 校验、cron/timezone/DST、条件（含数值比较）/模板、文本 `@` 严格解析、去重键、限流、causation 传播、版本快照、Task `revision` 全入口递增、持久化与损坏 fail-closed、备份清单。
- API/集成测试（fake Matrix + 真实 server）：`requireHostTenantAdmin` 权限与跨租户 404；任务事件触发 `room.message` / `task.create`；定时触发；消息关键字与单/多附件触发；入站 Webhook 验签/过期/重放/大小限制/早停/统一错误/限流；`task.dispatch` 权限与资格；`agent.wake` 不写 Matrix；出站 Webhook 的 2xx/429/5xx/超时和重试。
- 幂等/恢复测试：同一 Matrix event ID、同一定时槽位、同一 Webhook 事件只产生一个 run；任务创建和 Matrix 发送使用固定幂等键；重启时 `queued` 重入队、`running` 标 interrupted；手动重试从 failed 恢复到 not_run；成功步骤不重复。
- 防环测试：`agent.wake → Agent 回复 @ → message trigger` 与 `agent.wake → Agent 创建/推进任务 → task trigger` 都被 `automation_effect` 阻断；达到 depth/8-run 上限停止。
- 安全测试：内联 secret 被拒、目标越权被拒、Webhook 错误签名/未知 publicId 统一响应、错误 URL/私网全段/DNS rebinding/重定向/超限响应被拦、敏感模板默认拒绝、审计不含正文/body/secret。
- 浏览器验收：管理员创建/编辑/dry-run/启停/查看 run/重试失败步骤；非管理员看不到入口且 API 403；空态/错误态/移动端可用。
- 实现完成后必须通过 `npm run verify`，新增 `docs/issue-log.md`（中英）条目，并在 Go-Live 前完成一次独立评审。

## 14. 分阶段实现与已确认口径

1. **M1 核心**：store + 事件总线 + conditions/templates + schedule/task 触发器 + `room.message`/`task.create` + Task revision + API/audit/run 历史；上线前完成 host-admin、文本 @ 严格解析、基础防环与恢复测试。
2. **M2 扩展**：message/attachment/webhook 触发器，`task.dispatch`/`agent.wake`/`webhook.post`，UI 与恢复/重试；`agent.wake` 必须先完成 causation 全链路传播测试，`webhook.post` 必须先完成安全出站适配器测试，否则该动作不随版本启用。
3. **后续可选**：委托给房间 owner、队列并发策略、显式链式自动化、邮件动作、跨节点同步。

## 15. 独立评审回写记录

第 14 节之后不再扩展范围；本节用于实现交接：

1. 防环由单一来源标记升级为全链路 causation，覆盖 Agent 回复和任务副作用。
2. 明确 `queued` 恢复、`running` 中断与 `failed + not_run` 的人工重试语义。
3. `webhook.post` 增加 DNS 钉定、私网全段、禁重定向、响应体上限与显式内网 allowlist；安全适配器未完成则不启用该动作。
4. `room.message` 渲染后严格重解析文本 `@`，非成员/歧义即失败。
5. 入站 Webhook 增加公开路由白名单、读入前限额、常量时间验签、dummy secret、统一错误、限流退避与原子 secret 轮换。
6. 管理 API 统一 `requireHostTenantAdmin`，owner 失去 admin 时自动停用。

同时吸收非阻塞建议：条件增加数值比较、定义附件事件结构、Task `revision` 明确全入口递增、出站敏感字段默认禁止、cron 复用现有求值语义。评审确认的 v0 口径不变：host admin only、同规则重叠跳过、入站 HMAC + 时间窗 + Event ID、不做分支/循环/任意 HTTP 抓取。
