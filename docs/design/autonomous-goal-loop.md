# 目标循环与自动化：作用域与必要性复核（2026-12-24 修订）

- 关联：`app/goals.mjs`、`app/automation-runner.mjs`、`engine/src/gateway.mjs`、`web/src/components/GoalsPanel.jsx`、`web/src/components/AutomationSettings.jsx`。
- 修订原因：admin 指出 goal/自动化不应上升到组织层面；单 Agent 与群聊应分别设计；先判断是否值得做，避免过度设计。

## 1. 结论（先判断必要性）

1. **不做组织/hub 层目标或统一自动化调度**：目标与自动化属于“本机/租户本地行为”，由 Agent/房间所在 host 的本地调度器执行；不写组织账本、不跨 edge 扫描/抢占、不依赖 hub。
2. **单 Agent 自主目标循环：值得做（最小版，P1）**：用户给 Agent 设定目标/验收标准后，Agent 在本机按轮次自驱推进（类似 Codex/DSH goal），有明确预算/轮数/停滞/人工审批护栏。只针对单个 Agent，不需要房间。
3. **群聊“自主大循环”：不建议做**。群目标只需要“共享结果 + 验收清单 + 进度展示”，由人类/房主显式“推进”或由群自动化定时/条件唤醒**一个**负责人（lead/facilitator）或发消息，不自动轮流唤醒所有成员，避免群内无限刷轮次/烧 token/互相打断。
4. **自动化：复用现有 `AutomationRule` 扩展，不另起引擎**：现有 schedule/task/webhook/room.message 触发、conditions、dedupe/limit/chainDepth、dry-run/retry 已覆盖大半；只需补 `agent` 与 `room` 两种作用域、`agent.wake` prompt、以及单 Agent 目标迭代触发即可。
5. **本次暂不实现**：组织级目标/自动化、跨主机目标协调、群成员自动循环、Agent 自建无审批自动化。后续有真实需求再立需求。

## 2. 两种作用域分开设计

| 维度 | 单 Agent 目标 / 自动化 | 群聊目标 / 自动化 |
|---|---|---|
| 归属 | Agent 的 owner（或 admin）；记录存本机该 Agent 配置 | 房间 owner/admin；记录存房间所在 host；远端成员只通过房间消息/任务参与 |
| 执行者 | 该 Agent 本身（`wakeAgent` / `wakeExternal`） | 只唤醒 **一个** 驱动者：人类指定的 `driverAgentId` / room leader；或只发房间消息/建任务，不自动给所有成员循环 |
| 目标 | 长期结果 + 验收清单；`loop` 可选开启，按轮推进 | 共享结果 + 验收清单 + 关联任务；默认 **不自动循环**；靠人类“推进”或房间自动化 nudge 驱动者 |
| 唤醒触发 | 本机 scheduler 只看该 Agent 的到期 goal/规则；无人类消息也可唤醒 | 房间级自动化按 cron/条件（如任务变化、目标停滞）发房间消息/建任务/唤醒驱动者；不按每个成员扫描 |
| 可见性 | Agent owner + 授权查看者；默认不广播到群 | 房间成员可见目标卡/进度/系统通知 |
| 验收 | Agent owner 或可选独立 reviewer；支持 self 复核 + 人工确认 | 人类 owner/admin 或指定 reviewer；驱动者不能独自宣布完成 |
| 停止 | 达到 maxIterations/时长/预算/无进展 -> waiting_human；owner 可暂停/取消 | 人类随时暂停/取消；不自动对每个成员续跑 |
| 调度位置 | 所在 host 的本地进程（每个 host 只调度自己的 Agent；多 host 各自本地，不跨 edge 扫描） | 规则存于房间所在 host；动作由该 host 执行，经现有 org/Matrix 路由到远端 agent/消息 |

> 说明：原稿中的“每个 edge 定时扫描”表述不准确。实际含义仅是：**Agent/房间所在 host 的本地 scheduler tick** 检查**本机拥有的**目标/规则；一台 host 不扫描其他 host 的目标，也没有组织级全局扫描/协调。

## 3. 单 Agent 自主目标最小设计

### 3.1 数据（本机 `goals.json` 扩展）

```jsonc
{
  "id": "goal-…", "tenantId": "default",
  "scope": "agent", "agentId": "@agent:host",   // 只有当 scope=agent 才启用 loop
  "title": "…", "description": "…", "acceptance": "可检查的验收清单",
  "loop": {
    "enabled": false,                 // 默认关闭，显式开启才自驱
    "maxIterations": 6,
    "maxDurationMs": 1800000,
    "maxTokens": 100000,
    "minIntervalMs": 2000,
    "maxIntervalMs": 120000,
    "maxNoProgressRounds": 2,
    "requireVerification": true,
    "verifier": "self" | "owner"     // self=下一轮新鲜上下文复核，owner=人类确认
  },
  "state": "idle|planning|executing|verifying|waiting_human|paused|blocked|done|failed",
  "iteration": 0, "nextWakeAt": null, "lastProgressAt": null, "noProgressRounds": 0,
  "lastCheckpoint": "…", "lastEvidence": [], "stopReason": null
}
```

- 仅在 `scope=agent && loop.enabled=true` 时进入自主循环；老 Goal/群 Goal 默认 `loop.enabled=false`。
- `GoalRun` 仅记录该 Agent 的迭代（trigger/plan/actions/checkpoint/evidence/tokens/nextWakeAt），有上限裁剪。

### 3.2 执行（本地、单写者）

1. 本机 scheduler tick（复用现有定时器，不新建 org 调度）取该 Agent 到期且 `state in idle/executing/verifying` 的目标；同一 Agent 同时只跑一个迭代。
2. 组 prompt：目标/验收/最近 checkpoint/剩余预算/上轮失败；要求本轮只做一个可验证动作，并输出：
   - `GOAL_CHECKPOINT: …`
   - `GOAL_NEXT: …` / `GOAL_WAIT: …`
   - `GOAL_DONE: 验收证据`（仅当验收全满足）
   - `GOAL_BLOCKED: …` / `ASK_HUMAN: …`
3. 通过 gateway 现有 wake 通道触发该 Agent 一轮（内部 `wakeAgent`；外部 Agent `wakeExternal` -> bridge/MCP 消费）；不要求人类在场。
4. 回合结束：更新 GoalRun/checkpoint/iteration；`GOAL_DONE` 进入 verifying（self 复核或 owner 确认）；阻塞转 waiting_human 并通知 owner；无进展计数/退避/上限/预算/超时触发停止或 waiting_human；解析失败按 no_progress 处理并保留原文审计。
5. 护栏：高危动作仍走 toolGate/approval；目标迭代来源标记不从目标循环再次触发自己；owner 可暂停/恢复/取消/编辑；默认 `loop.enabled=false`。

## 4. 群聊目标/自动化最小设计

- 群目标仅复用现有 Goal 的 `roomId` + 验收清单 + 关联任务 + 进度展示；不自动循环。
- 群自动化复用 `AutomationRule`，作用域 `{type:"room", roomId}`：
  - 触发：cron/every、`task.due/completed/failed`、`room.message`（筛选）、`webhook`、`goal.stalled/progress/completed`；
  - 动作：`room.message`、`task.create/assign`、`agent.wake`（**显式指定一个** agent，例如 leader/负责人，携带 prompt）、可选 `goal.done` 提醒人类验收；
  - 护栏：组规则只由房间 owner/admin 创建；保留现有 dedupe/chainDepth/max runs/静默时段；不自动唤醒所有群成员。
- 群聊若需要“持续推进”，推荐：人类/leader 发起一轮或设置群自动化周期性 nudge leader；不引入群成员级自主循环。

## 5. 自动化规则扩展（复用现有引擎）

- `AutomationRule` 增 `scope: {type:"agent", agentId}` 或 `{type:"room", roomId}`（缺省沿用旧全局/租户语义以兼容）。
- 触发补：`goal.stalled/progress/completed`（仅本地目标）、`agent.idle`（可选，基于该 Agent 最近活动）。
- 动作补：`agent.wake` 的 `prompt` 参数已存在/复用；新增 `goal.tick`（仅 agent 目标，本地）和 `room.message`/`task.create`（群作用域已有/扩展）。
- 执行位置：规则只由所属 host 的 scheduler 执行；不跨 edge、不写 org ledger。
- 外部 Agent：`wakeExternal` 写 inbox，由常驻 bridge 消费；若 MCP-only 空闲会话（R-EXT-03 未完成），目标会等待/超时并按 no_progress/owner 通知处理。

## 6. API / UI / 测试

- API：`POST /api/goals/:id/start|pause|resume|cancel|tick`（tick 仅本地立即跑一轮）；`GET /api/goals/:id/runs`；`/api/automations` 支持 scope 与上述 trigger/action；均校验 owner/admin 与本地归属。
- UI：
  - 单 Agent：Agent 设置/工作台目标增加“自主推进（仅该 Agent）”开关、轮数/预算/验收方式；显示 iteration/nextWake/checkpoint/暂停/继续/立即执行；
  - 房间目标：Workbench 目标页展示共享目标/验收/进度，不提供自动循环；房间自动化在设置→自动化与通知按 room 配置；
  - 自动化设置增加作用域选择（Agent / 群组）并保留 dry-run/运行历史/重试。
- 测试要点：Agent-local 多轮自动推进且需验收；无进展/预算/上限停止；人类暂停/取消；外部 Agent bridge 一轮迭代；房间自动化只唤醒指定一个 agent；不跨 host/不写组织层。

## 7. 优先级建议

- **P1（值得先做）**：单 Agent 目标最小 loop + 本机调度/唤醒/护栏；复用自动化引擎补 agent scope/agent.wake(goal)；UI 最小开关与状态。
- **P2（按需）**：房间目标验收/进度卡 + 群自动化 trigger/action；MCP 暴露 goals 工具。
- **明确不做**：组织级 goal/automation、每 edge 全局扫描、群成员自动循环、Agent 未授权自建自动化。
