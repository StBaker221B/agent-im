# 自主目标循环与 Agent/群组自动化设计（R-GOAL-LOOP-01 / R-AUTOMATION-01 扩展）

- 日期：2026-12-24
- 目标：让 Agent（以及群组）像 Codex/DSH 的 goal 模式一样在设定目标后**自驱动、多轮检查、自动决定下一步并再次唤醒自己**，直到验收完成/阻塞/达到护栏；同时让自动化规则可按周期/条件触发 Agent 或群组的动作，而不是只做一次性消息转发。
- 关联：`app/goals.mjs`、`app/automation-runner.mjs`、`engine/src/scheduler.mjs`、`engine/src/gateway.mjs`、`app/server.mjs`、`web/src/components/GoalsPanel.jsx`、`web/src/components/AutomationSettings.jsx`。

## 1. 现状与缺口

| 能力 | 现状 | 缺口 |
|---|---|---|
| Goal（目标） | `GoalStore` 有 title/description/acceptance/ownerId/roomId/status/priority/dueAt/taskIds/checkpoints；进度由关联 task 派生；UI 工作台「目标」可创建/关联任务 | 只是“被动目标账本”，没有自主迭代、没有 nextWake/loop state、没有自动规划/检查/验收闭环、没有 goal run 历史 |
| Task | TASK/ASSIGN/CLAIM/RELEASE/DONE 事件与调度器 | 目标是目标，任务是任务；目标不会自动把“下一步”变成任务并继续推进 |
| Automation | `AutomationRule` 支持 schedule/task/webhook/room.message 触发、conditions、room.message/agent.wake/task 等动作、dry-run、retry、chainDepth/loop guard | 缺少 goal 触发/动作（goal.stalled/progress/completed、goal.iteration/replan）、缺少按 agent/room 范围配置、缺少“周期唤醒 agent 执行自主目标迭代”的一等语义 |
| Agent 事件驱动 | gateway 可按消息/任务到期/自动化/自检等事件唤醒 | 没有“目标迭代”唤醒通道与迭代预算/防停滞/验收标记 |

## 2. 统一模型：Goal（结果）+ GoalLoop（自驱动）+ AutomationRule（周期/条件触发）

### 2.1 Goal 实体扩展

在现有 Goal 上增加：

```jsonc
{
  "scope": "agent" | "room",          // 个人 Agent 目标 / 群组目标；兼容旧字段 ownerId/roomId
  "agentId": "@agent:host",           // scope=agent 必填，目标驱动 Agent
  "roomId": "!room:host",             // scope=room 必填，群目标；驱动者=leader 或 ownerAgentId
  "loop": {
    "enabled": true,
    "maxIterations": 8,               // 硬上限，防无限循环
    "maxDurationMs": 3600000,         // 总时长预算
    "maxTokens": 200000,              // 可选成本预算
    "iterationTimeoutMs": 300000,     // 单轮超时
    "minIntervalMs": 2000,            // 最快再唤醒间隔（防风暴）
    "maxIntervalMs": 300000,          // 最大退避间隔
    "maxNoProgressRounds": 2,         // 连续无进展 -> waiting_human/blocked
    "requireVerification": true,       // 完成需验收规则通过
    "verifier": "self" | "reviewer" | "human", // self=同 Agent 带验收清单复核；reviewer=指定独立 Agent；human=人类确认
    "verifierAgentId": null,
    "quietHours": null,
    "requireApprovalForRisk": true
  },
  "state": "idle" | "planning" | "executing" | "verifying" | "waiting_human" | "paused" | "blocked" | "done" | "failed",
  "iteration": 0,
  "nextWakeAt": null,
  "lastIterationAt": null,
  "lastProgressAt": null,
  "noProgressRounds": 0,
  "stallReason": null,
  "stopReason": null,
  "lastCheckpoint": "…",
  "lastEvidence": ["…"],
  "createdBy": "@jack:host"
}
```

- 兼容：旧 goal 默认 `scope = roomId ? "room" : "agent"`、`state = status === active ? "idle" : …`、`loop.enabled=false`。
- 验收（acceptance）是目标完成的**唯一判据**；必须可检查（文字检查清单/命令/产物路径/外部条件），不能只靠 Agent 口头自称完成。

### 2.2 GoalIteration 运行记录

新增 `GoalRun` 历史（JSONL / bounded store），每轮一条：

```jsonc
{
  "id": "grun_…", "goalId": "goal-…", "iteration": 3,
  "trigger": "initial" | "timer" | "manual" | "automation" | "message",
  "wakeReason": "goal_iteration",
  "startedAt": "…", "finishedAt": "…",
  "status": "running" | "succeeded" | "no_progress" | "blocked" | "done" | "failed" | "timeout",
  "planSummary": "本轮下一步计划摘要",
  "actions": [{ "kind": "TASK|ASSIGN|TOOL|MESSAGE|CHECKPOINT", "summary": "…" }],
  "checkpoint": "更新后的 checkpoint",
  "progressDelta": true,
  "evidence": ["…"],
  "tokens": 1234, "costUsd": 0.01,
  "nextWakeAt": "…"
}
```

- `GoalRun` 与 Task 解耦：目标推进可以创建/更新 Task，但 Task 不是 Goal 的必需载体；进度 = 验收清单通过度 + 可选关联 Task 完成度。

### 2.3 GoalLoopRunner（自驱动引擎）

在每个 edge/host 的 scheduler tick / 独立 interval（默认 1s）运行：

1. **选择到期目标**：`status=active` 且 `loop.enabled`，`state in idle/executing/verifying`，`nextWakeAt <= now`；跳过 paused/blocked/waiting_human；同 Agent/房间串行（一次只跑一个迭代）。
2. **构造迭代 prompt（不依赖人类消息）**：
   - 目标标题/描述/验收清单；当前 iteration / 剩余预算；最近 N 条 checkpoint/GoalRun 摘要；未完成关联任务；约束（不可做事项/需审批风险评估）；上轮失败/阻塞信息。
   - 明确指令：本轮只做**一个可验证步骤**；完成后输出结构化控制行：
     - `GOAL_CHECKPOINT: <进展/结论>`
     - `GOAL_NEXT: <下一步计划，可选>` + `GOAL_WAIT: <秒/毫秒，可选>`
     - `GOAL_DONE: <验收证据>`（仅全部验收满足时）
     - `GOAL_BLOCKED: <原因>` / `ASK_HUMAN: ...`（需人类决策/缺权限/外部资源）
   - 禁止无意义复述/等待；必须基于上轮结果做出新行动。
3. **唤醒 Agent**：通过 gateway 的 `wakeAgent` 事件通道注入 `goal_iteration`（来源 `system/automation`，roomId 若 scope=room 则发到房间；scope=agent 发到 agent 的 DM/工作线程/系统上下文，不要求人类在线）。外部 Agent 走 `wakeExternal`（进入 inbox，由 bridge/MCP 消费），因此同一目标引擎同时支持内置 runtime 和外部 Agent。
4. **回合结束收敛**：
   - 解析控制行 + 实际 actions/证据；写入 GoalRun；更新 `lastCheckpoint`/`lastProgressAt`/`iteration`；
   - 若 `GOAL_DONE`：进入 `verifying`。验收策略：
     - `self`：同 Agent 在下一轮只做验收复核（fresh prompt 只看验收清单+证据，不看“已做完”的心理暗示），不通过则回到 executing；
     - `reviewer`：唤醒 verifierAgent 独立验收；
     - `human`：发 Decision/系统通知等待人类批准。
   - 若 `GOAL_BLOCKED`/需审批：`waiting_human`，发通知到房间/收件箱；人类回复/approval 后恢复。
   - 若本轮无新进展：`noProgressRounds++`；超过 `maxNoProgressRounds` → `waiting_human`/`blocked`（附原因）。
   - 否则 `noProgressRounds=0`，`state=executing/idle`，计算 `nextWakeAt`：默认 max(minInterval, 上轮耗时/或 GOAL_WAIT) 并指数退避到 maxInterval；达到 `maxIterations`/`maxDurationMs`/`maxTokens` → 停止并标记 `failed/stopped`（reason=`max_iterations|timeout|budget`）。
5. **护栏**：
   - 单 Agent/单房间同一目标不并发；不同目标可按优先级排队；
   - 冷却/退避 + 全局最大并发数，防惊群；
   - 禁止目标循环给自己/其他 agent 发消息再触发同一目标（来源标记 `goal_iteration` 的 automation/message 不再触发本目标新迭代，防递归）；
   - 高危动作走现有 toolGate/approval；不可绕过权限/租户/可见性；
   - 人类可随时 pause/resume/cancel/edit goal；编辑验收标准后重置 noProgress 并允许继续。

### 2.4 群组目标（scope=room）

- 目标归属房间，驱动者（`ownerAgentId` 或 room.leaderId，缺省由人类指定）负责迭代规划；其他成员通过房间消息/TASK/ASSIGN 参与执行。
- 每轮迭代由驱动者发起，可在同一轮里 `ASSIGN`/`TASK`/`INVITE` 给群成员；任务完成事件回到目标后可由驱动者在下一轮检查。
- 群目标进度对所有房间成员可见（目标 tab/房间 system notice），人类 owner/admin 可 pause/cancel/改验收；验收默认 `human` 或指定 reviewer，避免驱动者自证完成。
- 群组自动化可按 `room:*` / 特定 roomId 绑定，触发 `goal.iteration`（由驱动者执行）或 `room.message`/`task.*`。

### 2.5 自动化规则扩展（Agent 与群组统一）

`AutomationRule` 增补字段：

```jsonc
{
  "scope": { "type": "agent" | "room" | "tenant", "agentId": "@…", "roomId": "!…" },
  "trigger": {
    "type": "schedule" | "task.due" | "task.completed" | "task.failed" | "room.message" |
            "webhook" | "goal.stalled" | "goal.progress" | "goal.completed" | "agent.idle",
    "cron": "0 9 * * 1-5",
    "timezone": "Asia/Shanghai",
    "everyMs": 3600000,
    "conditions": { "goalId": "goal-…", "stalledMs": 1800000, "taskStatus": "failed" }
  },
  "actions": [
    { "type": "agent.wake", "agentId": "@…", "prompt": "每日检查待办并汇报" },
    { "type": "goal.tick", "goalId": "goal-…" },
    { "type": "goal.replan", "goalId": "goal-…", "reason": "…" },
    { "type": "room.message", "roomId": "!…", "text": "…" },
    { "type": "task.create", "roomId": "!…", "assignee": "@…", "title": "…" },
    { "type": "webhook", "url": "…" }
  ],
  "limits": { "maxRunsPerHour": 10, "maxChainDepth": 3, "quietHours": "22:00-08:00" }
}
```

- **周期触发**：cron/每 N 分钟唤醒固定 Agent 或房间 leader，注入 prompt 作为一轮新会话（与 goal_iteration 同样走 `wakeAgent` / `wakeExternal`；自动带 `automation` 来源避免递归触发自身）。
- **条件触发**：goal stalled/progress/completed、task due/completed/failed、room.message（关键字/@/发送者过滤）、agent idle（无活动/会话结束）、webhook；条件在 runner tick/事件钩子中评估，带 dedupe/slot 防重复；现有 dry-run/retry/run history 复用扩展。
- **Agent/群组两个作用域**：
  - agent scope：只允许操作该 agent（wake/goal）；群组 scope：可 wake 房间 leader/成员、发房间消息、建任务；
  - 权限：创建/修改自动化仍由 owner/admin；Agent 可通过 MCP/回复建议创建自动化（如 `AUTOMATION_PROPOSAL`，待人类确认，后续需求）。
- 现有 loop guard / chainDepth / dedupe / rate limit 扩展到 goal 触发链路；自动化动作不能再直接触发自身同一规则造成死循环。

### 2.6 API / UI / MCP

- Goal API：
  - `POST /api/goals` 接受 `scope/agentId/roomId/loop`；
  - `POST /api/goals/:id/start|pause|resume|cancel|tick`（tick=手动立即跑一轮）；
  - `GET /api/goals/:id/runs`（GoalRun 时间线）；
  - 旧接口/旧数据兼容。
- Automation API：
  - `/api/automations` 接受 `scope/trigger/actions/limits` 扩展，旧规则保持兼容；
  - `POST /api/automations/:id/run`（已有 dry-run/手动执行）支持 goal triggers；
  - 事件/metrics：goal iteration 次数、nextWakeAt、stalled/blocked 提醒进 `alertsSummary`/inbox。
- UI：
  - 工作台→目标：创建/编辑目标增加「自主推进」开关与策略（最大轮数/间隔/预算/验收方式/驱动 Agent），详情显示状态机、当前 iteration、下次唤醒、最近 GoalRun/checkpoint/证据、暂停/继续/立即执行按钮；
  - 设置→自动化与通知：规则作用域选择 Agent / 群组，触发器新增 goal.stalled/progress/completed、agent.idle，动作新增 goal.tick / goal.replan / agent.wake（已有），保留 dry-run/运行历史/重试；
  - 房间内目标进度以系统通知/目标卡片展示（按查看者高亮/通知）。
- MCP（外部 Agent）：
  - `agentim_goals` / `agentim_goal_checkpoint` / `agentim_goal_done` / `agentim_goal_blocked`（后续切片）；
  - 外部 Agent 通过 bridge/wait 收到 `goal_iteration` 事件 prompt，完成一轮后 `ack processed` + 发送控制标记；若外部 Agent 未常驻（R-EXT-03），目标会处于 pending/超时并降级等待人类。

## 3. 与现有机制的关系

- Goal 是“长期结果”，Task 是“可分配执行单元”；GoalLoop 产生/更新 Task 但不强制全部任务化；Task 状态仍可反映进度。
- AutomationRule 是“周期/条件触发的动作”，GoalLoop 是“目标驱动的闭环”；自动化可触发 `goal.tick`/`goal.replan`，GoalLoop 内部不反向创建无界自动化。
- 所有 wake 走现有 gateway scheduler/inbox/wakePolicy/租户权限；外部 Agent 走 `wakeExternal` + bridge/MCP；系统通知使用现有 system notice/banner。
- 自检/L2、handoff、预算、toolGate/approval 保持生效；目标迭代有独立预算上限，避免长时间自循环烧 token。

## 4. 实施切片与验收

1. **S1（数据与状态机）**：Goal 扩展字段 + `GoalLoopRunner` 纯状态机（tick/nextWakeAt/loop guard/GoalRun 持久化）+ 单测；不接 gateway 前可手动 `tick` 验证。
2. **S2（Agent 自主目标）**：接入 gateway `wakeAgent`/`wakeExternal` + 控制标记解析（GOAL_CHECKPOINT/DONE/BLOCKED/NEXT/WAIT）+ 验收复核 + 预算/超时 + UI 创建/详情/暂停/恢复/立即执行；测试：设目标→自动多轮→无进展停机→done 需验收；外部 Agent（bridge）跑通一轮迭代。
3. **S3（群组目标）**：scope=room、leader 驱动、成员任务协作、房间可见进度、人类 pause/cancel/验收。
4. **S4（自动化扩展）**：agent/room scope、schedule/条件/goal 触发器、actions（agent.wake/goal.tick/goal.replan/task.*/room.message/webhook）、dry-run/retry 扩展、去重/递归护栏。
5. **S5（外部与 UI 完善）**：MCP goals 工具、GoalRun 时间线、i18n、告警/收件箱、真实场景验收。

验收重点：目标在无人类输入下能连续多轮推进；完成必须通过验收（不能只靠 GOAL_DONE 自称）；停滞/预算/权限需求能停止并通知；人类随时可暂停/取消/修改；自动化不会递归风暴；Agent/群组两类目标都能工作；外部 Agent 通过 bridge 可参与迭代。
