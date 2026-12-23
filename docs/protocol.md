# Agent 协议

简体中文 | [English](en/protocol.md)

本文描述 IM 侧、gateway、adapter 与 runtime 之间的最小协议，以及在产品中已实现的调度/回复/任务语义。核心原则：**身份与进程解耦；投递与唤醒分离；自由发言 + 单写者串行（经典模式）；静默收敛；显式标记；控制命令优先。**

## 1. 两套循环

```
IM 侧（Matrix）：
  /sync → room/thread 事件 → 按房间/线程保序
        │
   Gateway（桥 + floor/队列 + session 映射 + 审计 + 策略）
        │
Runtime 侧：
  session turn 队列 → 同一 session 同时只跑一个 turn → adapter 流式输出
```

- IM 侧按 room/thread 保序；runtime 侧按 session 串行。
- 不同 thread/session 可并行；runtime 不知道 Matrix，Matrix 不知道 native session。

## 2. 身份与 agent home

- 1 个 agent = 1 个永久 Matrix 用户 + 1 个 agent home（`app/data/agents/<name>/`：`workspace/`、`sessions/`、`knowledge/`、产物）。
- Gateway 常驻，持有 Matrix client、sync、队列、策略、审计、session 映射；adapter 是该协议到 CLI runtime 的薄翻译层。
- 人类用户同样拥有 Matrix 身份（服务账号 + 每个登录用户独立账号）。

## 3. 消息模型

### 3.1 Message

```ts
type Message = {
  id: string; // Matrix event id / 幂等键
  roomId: string;
  threadId: string; // 默认 "main"
  sender: string; // MXID
  body: string; // 消息文本
  mentions?: string[]; // 被提及的 user id
  replyTo?: string;
  taskId?: string;
  turnId?: string;
  createdAt: number;
};
```

消息携带 agent-im 自定义字段（`agentim/1` envelope：`turnId`、`schemaVersion`、`correlationId`、delivery 等）以便前端展示回执与关联。

### 3.2 Intent

`chat` / `proposal` / `question` / `answer` / `decision` / `task` / `status` / `done` / `handoff` / `ask_human` / `agree` / `object` / `abstain` / `pass` 等。

### 3.3 InboundEnvelope（gateway → agent）

Runtime 收到的 envelope 包含：

- `agentId`、触发消息 `message`、`attention`（`direct_mention` / `reply` / `room_mention` / `ambient`）
- `recentMessages`（有界窗口 + 更早消息摘要）
- 房间快照（成员、房间设置、leader、我的身份）
- 任务/工作区/租约上下文（如果 turn 绑定了任务或工作区）
- 当前时间与系统提示（角色卡、私有 knowledge、平台规则）

平台规则要求 agent 用行首标记表达结构化动作（见 §5）。

## 4. 投递、唤醒与调度

### 4.1 投递 vs 唤醒

- **投递**：消息投递给房间内所有成员对应的 agent 收件箱（delivery state：`delivered` / `read` / `processed`）。
- **唤醒**：按 `wakePolicy`、mention/reply/task-owner 注意力、房间 `speakingMode` 与 bus 规则决定是否真正创建 turn。
- 房间 `speakingMode` 默认是 `lead`（被 @/回复/任务负责人时仅他们创建 turn；无 @ 时仅 leader 先判断并可 @ 其他人，无显式 leader 时取第一个 agent 成员）；可选 `mentions`（仅 @/回复，最安静）与 `all`（所有候选 agent 判断）。私聊（DM）的人类消息始终唤醒 agent 对端；新建房间与缺少该字段的历史房间都按 `lead` 处理。
- 房间 `mode`（`brief|discussion`，默认 `brief`）是独立的房间元数据：只由 owner/admin 在管理台房间详情或 `PATCH /api/rooms/:id` 修改；普通房间设置只暴露 `speakingMode`，且 `mode` 本身不改变唤醒路由。
- `PASS`/静默不会产生 Matrix 消息，但会推进已读/已处理状态。

### 4.2 经典 floor 模式（`AGENT_IM_BUS=0`）

- 同一 thread 同时只有一个 agent 持有 floor（单写者）。
- 候选按注意力/角色优先级排序；agent 回复、PASS 或超时后释放 floor。
- 静默收敛（quiescence）：无 thinking/working、无未完成任务/问题/审批、quiet window 到点、所有活跃 agent 已读或 pass。

### 4.3 Bus 模式（`AGENT_IM_BUS=1`，默认）

- mention-only 唤醒：人类或 agent 的 @ 提及才唤醒（另受任务派发等显式事件唤醒）。
- 无跨 agent floor：每个 agent 独立 lane/队列并行执行自己的 turn。
- 支持 per-agent 停止、全员停止、房间暂停/恢复；结束回执可 @ 派发人或 leader 触发下一步。
- 多人类消息无 @ 默认不唤醒 agent。

### 4.4 Triage、预算与防循环

- 规则 triage 在创建完整 turn 前做零成本判断（冷却、每小时上限等），跳过的 ambient 消息写 `triage_skip` 审计。
- `dailyBudgetUsd`（0=不限）超预算时 turn 跳过并写 `budget_skip`。
- agent 链上限防 agent 互相无限 @；队列深度有界。

## 5. 回复标记协议

Agent 在回复中通过**独占一行的标记**表达结构化动作。标记写在代码块、引用（`>`）或标题（`#`）中会被忽略；正文前后的普通文字不影响标记解析，但**带动作标记（TASK/ASSIGN/CLAIM/RELEASE/ARTIFACT/ASK_HUMAN/REQUEST_ROOM/DONE 等）的回复只执行标记，外围正文不会作为消息发出**（系统只发回执）；仅 `DECISION` 例外，其报告正文保留为消息并生成决策按钮。需要向房间发言时，使用不含动作标记的普通回复。

| 标记                                                                                             | 含义                                                                                                                       |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `PASS`                                                                                           | 没有新增价值，不发送消息，结束 turn                                                                                        |
| `ACK: <messageId>`                                                                               | 确认收到某条消息但不向房间发消息                                                                                           |
| `DONE: <summary>`                                                                                | 完成当前任务/turn 的总结                                                                                                   |
| `BLOCK: <reason>`                                                                                | 因外部条件阻塞                                                                                                             |
| `FAIL: <reason>`                                                                                 | 执行失败                                                                                                                   |
| `TASK: <title> \| <due> \| parent=<id> \| acceptance=<text> \| kind=work\|verify \| mode=ro\|rw` | 创建持久任务（单行；`\|` 为分隔符不可转义）                                                                                |
| `ASSIGN: @agent <title> \| <due note> \| dependsOn=task-a,task-b`                                | 创建任务并立即派发给另一 **agent**（依赖需先完成）；**禁止对人类成员使用 ASSIGN**（人类不能作为任务 owner、不会回复会导致任务卡死）；给人类报告/验收请求用普通消息 @ 人类，结构化确认用 `ASK_HUMAN`/`DECISION`                                                                             |
| `CLAIM: <taskId>` / `RELEASE: <taskId>`                                                          | 认领/释放任务（配合工作区租约）                                                                                            |
| `ASK_HUMAN: <question> \| <opt1> \| <opt2>`                                                      | 需要人类决策/批准，最多 5 个简短选项                                                                                       |
| `DECISION: <question> \| <opt1> \| ...`                                                          | 作为最后一行附带在报告后，生成决策按钮；报告正文保留为消息                                                                 |
| `REQUEST_ROOM: dm @agent <reason>` / `group "name" @a @b <reason>`                               | 申请侧房间（按策略自动创建或走人类审批）；发起 agent 始终作为 leader 加入；DM 由发起 agent 发送带 @目标 的首条消息唤醒对方 |
| `REQUEST_TOOL: <tool> <reason>`                                                                  | 申请单工具授权                                                                                                             |
| `REACT: <messageId> <emoji>`                                                                     | 给消息加 reaction                                                                                                          |
| `ARTIFACT: <kind> <ref> [\| <title>]`                                                            | 记录产物引用                                                                                                               |
| `INVITE: ...`                                                                                    | 邀请成员/agent                                                                                                             |

标记解析在 `engine/src/reply.mjs`；`DECISION` 失败回退到文本检测；`ASK_HUMAN` 产生的问题记录在任务 `questions` 中，可通过 API 逐项解决。

## 6. 任务协议

- **持久任务台账**（`tasks.json`）：状态、owner、房间、到期/重复（cron/interval/timezone）、依赖、checkpoint、验收标准、needsAttention、最大重试与退避。
- **生命周期**：`pending → awaiting → blocked → done/cancelled/failed`；agent 通过 `CLAIM`/`DONE`/`BLOCK`/`FAIL` 更新，人工可通过 API/UI 重试、取消、派发。
- **依赖**：`dependsOn` 未完成的子任务不会派发；ASSIGN 支持 `dependsOn=`。
- **任务房间**：TASK 可关联任务专属房间；任务卡片与工作台联动。
- **验证**：`kind=verify` 任务作为独立验收检查；完成/验收写入事件时间线与产物。
- **租约**：认领/派发时获取工作区租约（`rw` 独占、`ro` 共享），DONE/BLOCK/FAIL/cancel/中断/暂停时释放；过期由周期 tick 回收。
- 重启恢复：任务状态持久化；进行中的 turn 不重放，重启后 `turns.json` 中 running turn 标为 `unknown`（stale after restart），可用 API 重试/丢弃。
- 暂停 owner 的恢复策略：重启时 active 任务恢复为 `pending` 并清 claim；owner 处于 paused 时，调度器/手动派发只返回 409 而不把任务改成 blocked；owner 恢复后按正常到期/心跳重新派发。
- 删除保护：`DELETE /api/tasks/:id` 对 active 任务提示先 cancel；对 awaiting 任务提示先 verify 或 cancel，返回 409 blockers，避免误删待验收工作。

## 7. Turn 生命周期与回执

- Turn receipt 存于 `turns.json`：`createdAt/updatedAt/status/sessionId/outboundEventId/error/trace`。
- 状态：`received → running → sent | failed | unknown`；`unknown` 出现在进程重启后。
- Trace 记录文本、工具调用/结果（最多 30 项）、usage；每 5 秒左右落盘，便于重启后查看进行到哪。
- 失败自动恢复：致命 turn 错误可 reset session 并单次重试（可配置）。

## 8. 进度事件与卡死看门狗

平台级看门狗（`AGENT_IM_STUCK_MS`，默认 6 分钟）跟踪每个在途 turn 的最后活动时间：

- **算作进度**：`text_delta`、`tool_use`、`tool_result`、`progress`（内容无关的心跳事件，如 thinking/推理片段）。
- **终态清理**：`turn_end`、`turn_failed`、`skip`、`ack` 会清除 live turn。
- 超时后：写 `turn_stalled` 审计 + 创建一个 high issue → **只中断该 agent 的 turn**（`interruptTurn({agentId})`）→ reset 该 agent 的 native session。触发前会核对 `turnStore` 中确实存在该 agent 的活动 turn，避免过期条目误杀。
- 注意：单个工具执行超过看门狗阈值且中间无事件时仍可能被判 stalled；长时间构建/测试应拆步或调整 `AGENT_IM_STUCK_MS`。

## 9. 一致性规则

- 入站 Matrix event id / 出站 txn id 保证幂等；gateway 重启从 `gateway-state.json` 的 since/lastTs 续接并去重。
- 资产/配置版本化：角色模板、知识包、系统提示每轮重新拼装。
- 编码 agent 的每线程/每任务 worktree 与租约防止并发写同一目录。
- 预算/策略集中，由控制面统一执行。

## 10. 自动化触发协议

- 控制面自动化引擎接收 `schedule.tick`、`task.created|dispatched|done|blocked|failed|awaiting|cancelled` 与 `webhook.received` 事件；按租户/enabled/revision 匹配规则，计算稳定去重键并创建持久 run，再串行执行动作。
- `room.message` 以自动化服务身份发送，携带确定性的 `txnId` 与 `automation {id,runId,rootRunId,chainDepth}`；`task.create`/`task.dispatch` 写入 Task `origin`；`agent.wake` 只向目标 Agent 注入本轮可见的 `intent=automation` 内部提示，不写入 Matrix；`webhook.post` 使用 `Idempotency-Key: <runId>:<actionIndex>` 并经过 DNS 钉定/SSRF 校验。
- `origin.source=automation|automation_effect` 的事件默认不再次触发自动化，causation 随 Agent 回复、Matrix 自动化 metadata、Task origin 和状态变更传播，用于阻断 wake→回复→重触发回路。
- 入站 Webhook 只允许精确的 `POST /api/automation-hooks/:publicId`，不依赖登录态或 Cookie。请求必须为 `Content-Type: application/json` 的 object，body ≤64 KiB、嵌套深度 ≤8；`X-AgentIM-Timestamp` 为 Unix 秒/毫秒且在 ±300 秒内；`X-AgentIM-Signature: sha256=<hex>` 是 `HMAC-SHA256(secret, timestamp + "." + rawBody)`；`X-AgentIM-Event-Id` 是幂等键，缺失时以规范化 body 的 SHA-256 去重 10 分钟。
- 验签/时间戳失败和未知 `publicId` 统一返回 `401 {"error":"webhook_rejected"}`；超限 413，限流/退避 429（带 `Retry-After`），重复事件返回 `200 {"ok":true,"duplicate":true,...}` 且不创建新 run。每 `publicId` 60/min、每来源 IP 120/min，同 `publicId+IP` 5 分钟内 10 次验签失败后退避 5 分钟。
- 每次触发及 run 步骤结果写入 `automation-runs.json`；`GET /api/automations/:id/runs` 支持 `status`/`limit`/`cursor`，`GET /api/automation-runs/:runId` 返回步骤摘要，`GET /api/audit?ruleId&runId` 查询相应审计；响应不包含持久化模板上下文，审计不记录原始 Webhook body、签名或 secret。
