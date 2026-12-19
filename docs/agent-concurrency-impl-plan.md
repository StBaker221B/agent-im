# Agent 跨对话并行实现拆分计划（v0.4 → P0–P4）

日期：2026-12-18  
依据：[agent-concurrency-design.md](agent-concurrency-design.md) v0.4、
[agent-concurrency-review-checklist.md](agent-concurrency-review-checklist.md) §4.8
（设计门禁 Pass）、[p0-impl-notes.md](p0-impl-notes.md) 与当前代码只读核对。  
范围：实现任务拆分与验收门禁；本文不修改设计正文，不代表实现已完成。

## 0. English executive summary

The v0.4 design gate passed. P0.5 (IM-92), script self-check suppression
(IM-90), paused-owner/awaiting-task consistency (IM-86), adapter-level
multi-session helpers, P0 Slice A configuration/state placeholders (IM-116),
the P1 mock-only lane scheduler/Gateway integration (IM-121), and the P2a
lane-session safety base (IM-127), and the P2c `activeTurnByLane` ToolGate
identity (IM-131), Slice D shared memory (IM-133), the P3-T1/T2/T3
control-plane integration (IM-139), and the P3-T4 production gate have been
implemented. The gate is off by default, so production remains serial with
effectiveParallelism=1 until an administrator explicitly opts in and restarts.

Deliver in small feature-gated slices: P0 config/state only; P1 pure lane
scheduler plus MockRuntime integration while production `effectiveParallelism`
stays 1; P2 per-lane sessions, capability gate, shared-memory broker, and
ToolGate identity while production remains serial; P3 control-plane
integration and explicit production activation; P4 isolated live verification.
Each slice must have named tests, rollback/disable behavior, and a restart/live
note. Do not start implementation before the assigned task and independent
verification gates are explicit.

## 1. 当前状态对照（2026-12-18）

### 1.1 已完成 / 可直接作为前置

| 项 | 状态 | 证据/说明 |
|---|---|---|
| 并行设计 v0.4 + 评审门禁 | 完成（文档） | checklist §4.8：M1–M8 8/8、37/37 项，S01–S10 10/10 设计覆盖，Pass |
| P0.5 直接 `@` 保护 | 已实现/已测（重启后 live） | IM-92；`#isHumanDirectMention`、`#pendingHumanMentions`、`protectedMentions/eventIds`，保留不丢 |
| IM-86 P3 一致性小修 | 已实现/已测（重启后 live） | awaiting DELETE 提示、paused-owner 恢复保持 pending/不误 blocked |
| IM-90 script 自检 | 已实现/已测（重启后 live） | `app/server.mjs` `agentSelfCheckIntervalMs`、gateway `selfCheck()` 返回 `script_runtime` |
| Claude/CLI adapter 基础能力 | 部分具备 | `ensureSession/send/interrupt/resetSessions/health/close`；Claude/CLI `multi_session:true`、`interrupt:true`；remote/peer/org 缺 interrupt |
| 头像后端/桌面 App 文档 | 与本计划无依赖 | IM-105 后端完成，待重启；当前 UI/前端任务独立推进 |

### 1.2 尚未开始（本计划的主要工作）

- P0：已完成 Slice A（IM-116）：`parallelism` agent 字段/API、环境变量与节点
  cap、`configuredParallelism`/`effectiveParallelism`/`featureState`、迁移/校验/
  审计占位均已落地；effective 仍为 1，待 P3 才启用。
- P1：已完成 Slice B（IM-121）：纯 `LaneScheduler` 与 Gateway MockRuntime
  lane 化已落地；默认 off/生产 effective=1，仅 `laneSchedulerMode=mock` 用于
  内部测试。真实 adapter session 隔离、共享记忆与 ToolGate 仍待 P2。
- P2：已完成 Slice C（IM-127）、Slice D（IM-133）与 Slice E（IM-131）：`AgentLanePool`/
  slot→sessionRef、能力门禁、每 lane session 生命周期，以及 ToolGate
  `activeTurnByLane`、稳定 `agentId/laneKey/slotId` 身份、唯一 active
  turn/epoch、slot↔lane/lease 校验、stale 审批，以及 shared-memory broker/
  逐轮注入提交已落地；默认仍串行。
- P3：已完成 Slice F 的 P3-T1/T2/T3（IM-139）：selfCheck 全 idle、自动化
  wake lane 归因、精确 cancel/room pause、drain/restart、TurnStore/审计/API
  指标已接入；`featureState` 仍为关闭态、effective=1，P3-T4 生产 feature
  gate/显式启用尚未实施。
- P4：隔离双 room 实机矩阵尚未执行。

### 1.3 当前 UI / 重启批次的关系

- dsh 当前侧栏/消息菜单、快捷键、通讯录、收件箱、头像前端与本计划的 P0/P1/P2
  后端工作可并行，但**不要并发修改同一文件**；P3 如需工作台展示再单列前端任务。
- IM-86、IM-90、P0.5、头像后端已改变代码但 8791 尚未重启。可先完成验证再由 admin
  统一重启；本计划不触发重启、不自行重启。
- P0/P1/P2 合入后仍应保持 `effectiveParallelism=1`，因此即使随现有批次重启，
  也不会改变生产调度。P3 才允许显式启用生产并行；每次启用变更都需单独重启/
  验收，并按 IM-87 约定由 admin 在清洗环境执行。

## 2. 统一 feature gate 与状态定义（建议默认值）

设计稿要求 P1/P2 不改变生产行为、P3 才启用；为避免实现歧义，建议在实现任务中
先加以下内部契约（不改变设计正文的决定）：

- `configuredParallelism`：agent 字段 > env 默认（`AGENT_IM_AGENT_PARALLELISM`，
  默认 2）；默认上限 4 可配置调高；节点 cap `AGENT_IM_NODE_PARALLELISM` 默认 4。
- `effectiveParallelism`：默认始终 1，只有 P3 feature gate 满足时才等于
  `min(configuredParallelism, nodeRemaining, runtimeCap)`。
- `featureState`：`p0_config_only | p1_engine_mock | p2_sessions_memory |
  p3_production | rollback`。
- 内部测试开关：`laneSchedulerMode = "off" | "mock" | "production"`；默认 `off`；
  P1 测试只允许 `mock` + MockRuntime；P3 才允许 `production`。
- `capabilities().multi_session && capabilities().interrupt` 是生产并行的硬条件；
  缺任一即 `effective=1` 并审计。script 固定 1；remote/peer/org 在 interrupt
  协议完成前固定 1。
- 所有开关/配置变更都写审计；回滚到 1 只 drain 并保留 queue/coalesced/inbox，
  不删除已持久化 turn/memory。
- 设计稿明确 P0.5 已先落地；P0/P1/P2 不得把 `parallelism=2` 误报为已并行。

建议的安全上限/默认值（如设计仍需明确，先按此实现并在任务验收中锁定）：
`AGENT_IM_AGENT_PARALLELISM_MAX` 默认 4、可配置调高；采用一个有限但可配置的
整数保护上限（建议默认 64，防止配置溢出/资源耗尽），不写死 4/8。

## 3. P0：配置、API 与状态占位（已实现：IM-116，不改变调度）

### P0-T1 配置字段、校验和迁移

- **owner 建议**：codex；独立验收 hermes。
- **文件/函数**：`app/store.mjs` agent 归一化/保存，`app/server.mjs`
  `POST/PATCH /api/agents`、`/api/agents` 输出，`app/gateway-host.mjs` 环境读取，
  `docs/deployment.md`/`api-reference.md`（实施时同步）。
- **内容**：加入可选 `parallelism`（整数，默认 2）、max 可调、节点 cap 可调；
  旧数据缺失按默认；非法值 400/启动失败；script 强制 1；不改变现有
  `busMode` 调度；记录 `configuredParallelism`。
- **依赖/顺序**：无业务依赖；必须先于 P1/P2 config 使用。
- **验收**：命名测试 `config-parallelism-default-2-cap-4-raise-8-16-node-cap`；
  旧 state/API round-trip、非法值、script=1、`parallelism=1` legacy 完全一致；
  现有 auth/agent/task 测试保持。
- **gate/回滚/重启**：featureState `p0_config_only`，effective=1；回滚忽略新字段；
  服务端改动需重启，重启后仍串行。
- **风险**：不要把配置默认 2 误写的 activeTurns=2；不要改用户已有 agent 调度。

### P0-T2 effective/feature 状态与审计占位

- **owner 建议**：codex；独立验收 hermes。
- **文件/函数**：`app/gateway-host.mjs` 创建 Gateway/agent view，
  `engine/src/gateway.mjs` health/audit 占位，`app/server.mjs` `/api/agents`
  与 `/api/health` 状态；不新增 UI。
- **内容**：暴露/记录 `configuredParallelism`、`effectiveParallelism`、
  `featureState`、`nodeParallelism`、`runtimeCapabilities`；增加
  `parallel_gate_blocked`/`parallel_degraded`/`parallel_unsupported` 审计占位。
- **依赖**：P0-T1。
- **验收**：命名测试 `parallel-gate-p0-effective-1`（当前阶段 effective 必须=1）；
  script/remote/peer/org fixture 降级；审计脱敏；既有 API snapshot 不因新增字段破坏。
- **gate/回滚/重启**：默认 off；回滚保持 P0 字段只读；需重启加载 API 输出。
- **风险**：不要让 API 字段成为“功能已上线”的假象；配置与 effective 必须并列显示。

## 4. P1：Engine lane 调度（已实现：IM-121，仅 MockRuntime/内部 gate）

### P1-T1 纯 LaneScheduler 状态机（已完成 IM-121）

- **owner 建议**：codex（hermes 可并行做验收测试设计）；独立验收 hermes。
- **文件/函数**：新增 `engine/src/lane-scheduler.mjs`（或 gateway 可注入的纯模块），
  `engine/test/lane-scheduler.test.mjs`；不先接真实 runtime。
- **内容**：实现 `laneKey=agentId|roomId|threadId`、per-lane `active`≤1/
  `waiting`/`coalesced`/`protected`；P0.5 protected 去重；优先级表；per-agent
  cap、node cap、per-agent waiting `maxLaneDepth`、公平轮转；slot lease/释放与
  cancel scope；不持有 Promise/session，便于单测。
- **依赖**：P0-T1 配置契约。
- **验收**：`queue-fair-rotation-three-lanes`、`queue-cap-and-node-cap-recover`、
  `queue-overflow-protected-first`、`interrupt-old-call-vs-all`、
  `interrupt-keeps-protected-direct-mention`；同 lane FIFO、不同 lane 交叠、
  eventId 去重、重试/溢出恢复。
- **gate/回滚/重启**：只加模块，不调用生产 Gateway；无重启影响；如模块异常
  可完全绕过。
- **风险**：P0.5 现有 protected 语义必须逐条保留；不要让 fairness 规则无法实现
  （每 lane 最多 1 active，轮转的是新 turn 调度次数）。

### P1-T2 Gateway MockRuntime lane 化（已完成 IM-121）

- **owner 建议**：hermes（gateway 实现）；独立验收 codex。
- **文件/函数**：`engine/src/gateway.mjs` `#scheduleBusTurn`/
  `#runBusTurn`/`#drain...`/`#acquireSlot`/`#releaseSlot`/
  `#pendingHumanMentions`；`app/gateway-host.mjs` `laneSchedulerMode`；
  `engine/test/gateway.test.mjs`/`engine/test/helpers/fake-bus.mjs`。
- **内容**：busLanes/busLaneDepth/busCoalesced 按 laneKey；接入 P1-T1；
  MockRuntime 并发时间线；slot 仅内部 mock，不接 adapter 多 session；生产
  `laneSchedulerMode=off` 与 `parallelism=1` 原路径不变。
- **依赖**：P1-T1；P0.5 回归。
- **验收**：命名 `parallelism-1-full-regression`（含现有 gateway 80+ 项）；
  MockRuntime 两 lane 真实交叠、同 lane 串行/FIFO、cap/overflow/cancel；
  `parallel-gate-blocks-before-p2`（生产 effective=1）。
- **gate/回滚/重启**：`laneSchedulerMode=mock` 仅测试/内部；关闭 feature 立即回退
  旧 `busLanes` agent 链；服务端重启加载代码，但生产不启用并行。
- **风险**：不要移除 P0.5；不要提前调用真实 `sessions`/共享记忆；不能改 UI。

## 5. P2：LaneSession、共享记忆与 ToolGate 身份

### P2-T1 LaneSession registry 与能力门禁（已完成 IM-127）

- **owner 建议**：codex；独立验收 hermes。
- **文件/函数**：`engine/src/gateway.mjs` `sessions`/`#runTurn`/
  `#interruptAgent`/`setRoomPaused`，新增 `AgentLanePool`/`Slot`；
  `app/gateway-host.mjs` runtime 创建/更新；`engine/src/*adapter*.mjs` 的
  `ensureSession` ctx 传 `{agentId,roomId,threadId,laneKey,slotId}`。
- **内容**：`Map<laneKey, session>` + slot→sessionRef；正常复用、错误/超时/
  取消/close/TTL 清理；`multi_session && interrupt` 双门禁；remote/peer/org
  降级；`sessionScope=agent` 仅在串行兼容；slot 生命周期绑定 lane，改绑先关旧进程。
- **依赖**：P1-T2、P0-T2；P2-T2 的 capacity/health 可同步或紧随。
- **验收**：`capability-gate-requires-interrupt`、
  `session-scope-agent-parallel-rebuilds-session`、每 lane sessionRef interrupt、
  iterator/临时目录/PID 清理、`agent-stop-cleans-all-slots`；P1 MockRuntime 不接
  真实 runtime 测试保持。
- **gate/回滚/重启**：P2 阶段 effective=1；`laneSchedulerMode` 仍 off/mock；失败
  回退串行并销毁 lane pool；加载需重启。
- **风险**：现有 `sessions.get(agentId)` 残余是最大串 lane 风险；先全局搜索清零。

### P2-T2 adapter 并发与生命周期补强（已完成 IM-127）

- **owner 建议**：hermes；独立验收 codex。
- **文件/函数**：`engine/src/claude-adapter.mjs`、`engine/src/cli-adapter.mjs`、
  `app/remote-runtime.mjs`/`peer-runtime.mjs`/`org-host-runtime.mjs`、
  `engine/src/script-peer.mjs`；`app/gateway-host.mjs`。
- **内容**：Claude/CLI 每 lane session 目录/ID、interrupt 后 resume、并发 health；
  persistent process 只注入稳定 `AGENT_IM_AGENT_ID/LANE_KEY/SLOT_ID`；
  slot 改绑必须关闭旧进程；script/remote/peer/org 明确降级。
- **依赖**：P2-T1。
- **验收**：两 lane 同 agent 同 tool/session 对象独立、interrupt 只结束目标；
  单 session runtime 降级 1 并审计；`slot_cleanup_error` 可观测。
- **gate/回滚/重启**：不改变生产默认；回滚 P2-T1 后旧单 session 路径保留；需重启。
- **风险**：持久 CLI 的旧进程/旧 slot 复用会混淆身份；remote/peer/org 的
  `multi_session:true` 不能误当作可取消。

### P2-T3 SharedMemoryStore + broker

- **owner 建议**：codex；独立验收 hermes。
- **文件/函数**：新增 `app/agent-shared-memory.mjs`（或设计对应的 memory broker/
  summarizer 模块）；`app/backups.mjs` 如纳入可用快照；`app/server.mjs` 启动恢复；
  `app/test/shared-memory.test.mjs`。
- **内容**：按设计 §10.1 `agentHome/memory/memory.log.jsonl` + `profile.json`；
  `memoryVersion`/`baseVersion`/`seq`/`supersedes`；控制面 `MemoryBroker.ingestTurn`
  确定性摘要、`MEMORY:` 可选校验；turnId 幂等、reply 后 commit 失败恢复、
  fsync/原子 append、append/rename 崩溃恢复、损坏 fail-closed + 快照、
  profile/最近记忆每轮 snapshot。
- **依赖**：P1-T1 若要测并行 A/C；可先独立先测串行/并发调用；P2-T4 依赖它。
- **验收**：`memory-duplicate-delivery-single-commit`、
  `memory-reply-sent-commit-failed-retry`、
  `memory-crash-append-or-rename-recovers`、
  `memory-corrupt-fail-closed` 与并发 seq/摘要限制测试；
  日志大小/脱敏/禁止原始 transcript 注入。
- **gate/回滚/重启**：P2 可先 `memoryBroker` 内部可用但 production effective=1；
  关闭 broker 不得放行第二 slot；回滚保留已有日志不删；需重启加载。
- **风险**：不要让 runtime 直接写共享文件；reply/commit 双写失败必须有 pending 恢复。

### P2-T4 每轮共享记忆注入与 turn 提交

- **owner 建议**：hermes；独立验收 codex。
- **文件/函数**：`engine/src/reply.mjs` `buildAgentPrompt` 增 Shared memory 段；
  `engine/src/gateway.mjs` #runTurn 开始读取 snapshot / 完成提交；
  `app/server.mjs` `onTurnEnd`/恢复；`engine/test` 记忆注入回归。
- **内容**：lane 开始前注入 snapshot；只共享摘要/profile，不拼其他 room raw
  transcript；提交幂等/失败 pending；profile/身份更新对复用 CLI 下一轮可见；
  prompt 预算与不可信内容策略。
- **依赖**：P2-T3、P1-T2。
- **验收**：`memory-parallel-ac-publish`、`memory-profile-visible-next-turn`；
  两 lane A/C 并行时 A 后续能读 info1+info2；上下文 raw 消息互不出现；
  `parallelism=1` 也使用同一记忆接口或明确关闭回退。
- **gate/回滚/重启**：memory feature off 时 `parallelism`必须=1；回滚不删除
  memory log；需重启加载。
- **风险**：注入长度撑爆 prompt；profile 变更不重读 runtime system prompt；
  不要将 secret/tool raw input 写入摘要。

### P2-T5 ToolGate activeTurnByLane 与审批归属（已完成 IM-131）

- **owner 建议**：codex；独立验收 hermes。
- **文件/函数**：`engine/src/gateway.mjs` activeTurnByLane 注册/清理；
  adapter spawn env；`scripts/claude-tool-gate.mjs`；
  `app/server.mjs` `/api/agent-tools/gate`；`app/approvals.mjs`/turn audit；
  `engine/test`/`app/test`。
- **内容**：持久进程只带稳定 `agentId/laneKey/slotId`，turnId 不从子进程 env
  读取；GATE 按 `agentId+laneKey` 查唯一 active turn/epoch + slot↔lane/lease；
  审批记录/决策带 turn/lane；Claude hook 对 pending 保持当前回合并轮询同一
  `approvalId`，批准后精确消费一次、拒绝/stale/超时 fail-closed；取消/超时
  stale；缺失/歧义 fail-closed。
- **依赖**：P2-T1/T2 的 slot/session 生命周期。
- **验收**：`toolgate-two-lanes-same-tool`、
  `toolgate-persistent-session-two-turns`、
  `toolgate-missing-or-ambiguous-lane-fail-closed`、
  `toolgate-stale-after-cancel`；两 lane 同名工具不串审批。
- **gate/回滚/重启**：未完成前 production 禁止并行；关闭 P2 gate 恢复旧
  agent-only 查询仅限串行；需重启。
- **风险**：不能让 Claude persistent child env 在回合间更新 turnId；
  旧审批不能回到新 turn。

## 6. P3：控制面集成与生产启用

### P3-T1 selfCheck / automation wake lane 集成（已完成 IM-139）

- **owner 建议**：hermes；独立验收 codex。
- **文件/函数**：`engine/src/gateway.mjs` `selfCheck`、`requestFloor`/
  `#scheduleBusTurn`；`app/automation-runner.mjs`/`app/server.mjs` wake 调用；
  `engine/test/gateway.test.mjs`、automation/self-check isolated tests。
- **内容**：selfCheck 仅在 agent 全 lane idle；按有未读的 room 选 lane；自动化
  `agent.wake` 目标 lane、wakeKey/runId/actionIndex 幂等、internal prompt 只
  目标 turn 可见；causation/loop suppression 并行保持。
- **依赖**：P1-T2、P2-T1/T4。
- **验收**：全 idle self-check、忙碌不注入、wake 目标 lane、wakeKey 幂等、
  causation/防环；script=1 且不自检；`self-check-multiroom-isolated` 改用
  可自检的假 Claude runtime 后已复跑通过，script 禁止自检不变。
- **gate/回滚/重启**：仍 effective=1；P3-T4 才开生产；需重启控制面。
- **风险**：不要把 self-check 当普通越级消息合并；自动化 wake 不可被普通合并覆盖。

### P3-T2 取消、暂停、重启、replaceRuntime 全接入（已完成 IM-139）

- **owner 建议**：codex；独立验收 hermes。
- **文件/函数**：`engine/src/gateway.mjs` `interruptAgent`/`interruptTurn`/
  `setRoomPaused`/`replaceRuntime`/`resetAfterKill`/`removeAgent`；
  `app/gateway-host.mjs` `updateAgent/stop/resume/removeAgent`；
  `app/server.mjs` agent/runtime API；测试。
- **内容**：target lane/turnId 精确 cancel、scope agent 全部；room pause 覆盖
  所有 thread；protected pending；late-result fence；runtime drain/close 时序；
  fallback drain 保留 queue/coalesced/inbox；IM-86 paused-owner 语义。
- **依赖**：P2-T1/T2、P3-T1。
- **验收**：`interrupt-old-call-vs-all`、`interrupt-keeps-protected-direct-mention`、
  `room-pause-all-threads`、`agent-stop-cleans-all-slots`、
  `runtime-replace-drains-two-lanes`、`rollback-drains-preserves-queue`、
  `restart-recovery-keeps-pending`；无旧 PID/无重复 turn。
- **gate/回滚/重启**：未通过不得 effective>1；失败立即回滚 feature 到
  p2_sessions_memory 并 drain；需重启。
- **风险**：`sessions.get(agentId)` 全部替换；取消后 memory/task/goal 不得提交。

### P3-T3 审计、turnStore、指标与 API（无前端）（已完成 IM-139）

- **owner 建议**：codex；独立验收 hermes。
- **文件/函数**：`app/turns.mjs` laneKey/slot/parallelism 字段及 API 输出；
  `engine/src/gateway.mjs` turn_started/finished/interrupted/bus_turn_error；
  `app/server.mjs` `/api/agents` activeTurns/effective/configured/capabilities；
  `app/test/turns.test.mjs`/gateway tests。
- **内容**：持久字段、取消/等待/合并/溢出/degraded/unsupported、per-agent/node
  cap、usage/cost、`featureState`/`rollback`；日志脱敏；现有 API 兼容新增字段。
- **依赖**：P2/P3 相关事件字段。
- **验收**：`turnStore` 重启保留字段；`/api/agents` 展示 configured/effective
  分离；不泄露 prompt/secret；`npm run check`。
- **gate/回滚/重启**：P3-T4 前置；需重启。
- **风险**：配置默认 2 不得显示为 active parallel；审计不能复制消息正文。

### P3-T4 生产 feature gate 与启用（已实现，待独立验收）

- **owner 建议**：claude-general 协调，codex/hermes 实施；独立验收 hermes。
- **文件/函数**：`app/gateway-host.mjs` `laneSchedulerMode`/provider；
  `engine/src/gateway.mjs` effective gate；`app/server.mjs` health/API；
  `app/test` gate tests。
- **内容**：仅当 P2-T1–T5、P3-T1–T3 全部验收 + 能力/记忆/toolGate 门禁通过，
  且显式 featureState=p3_production，才让 effective>1；默认仍 effective=1。
  启用需同时设置 `AGENT_IM_BUS=1`、`AGENT_IM_LANE_SCHEDULER=production`、
  `AGENT_IM_SHARED_MEMORY=1`、`AGENT_IM_REQUIRE_TOOL_GATE=1` 并重启；
  `sharedMemory.snapshot+ingestTurn`、`turnStore`、预算检查和节点/队列保护
  任一缺失都保持串行并在 health `missing` 中说明。节点 cap/成本/排队保护
  随 gate 启用；紧急回滚改为 `rollback`/`off` 并重启，drain 保留
  waiting/coalesced/pending inbox 与 memory。
- **依赖**：P3-T1、P3-T2、P3-T3；独立验收通过。
- **验收**：`parallel-gate-blocks-before-p2` 与前三阶段 gate；
  两 lane overlap、cap/overflow、rollback；重启后 feature state 正确。
- **gate/回滚/重启**：默认 off；生产启用必须由 admin 同意/重启；`rollback`
  模式 health 显示 `featureState=rollback`、`effectiveMode=off`、effective=1，
  回滚保留数据。host env 的 `mock` 不开放生产路径：仅直接构造 Gateway 的内部
  测试可使用，经环境变量传入时必须保持 off/effective=1 并报 `mock_mode_internal_only`。
- **风险**：没有暗默启 parallel；env 配置不能绕过 feature gate。

### P3-T5 Workbench/管理台状态展示（可选后置前端）

- **owner 建议**：dsh；依赖 P3-T3 API；仅在前端 lane 空闲时排。
- **内容**：显示 configured/effective/active turns、degraded 原因；不暴露开发者
  `laneKey/turnId` 给普通用户；不新增多入口。
- **依赖**：P3-T3；不阻塞 P0–P2。
- **验收**：现有 UI/CDP 不回归；不把“配置 2”误写成“正在并行 2”。
- **gate/回滚/重启**：前后端兼容；前端 dist 刷新即可，不改服务端语义。
- **风险**：不要把 configured 当 effective；当前 dsh UI lane 正在改多个页面，
  需在其 lane 空闲时单独合入，避免覆盖彼此改动。

## 7. P4：隔离实机验收与回滚演练

### P4-T1 真实 CLI 双 room 验收

- **owner 建议**：hermes（独立验收），dsh/claude-general 协助夹具/观察；
  codex 修复实现问题。
- **前置**：P3-T4 完成；8791/临时隔离实例已由 admin 在清洗环境重启；
  现有 IM-86/IM-90/P0.5/头像重启项已确认。
- **文件/脚本**：隔离 fixtures/临时测试脚本；不直接改生产数据。验收报告写入
  `docs/issue-log.md` 与设计/验收记录。
- **7 项矩阵**：
  1. 双 room 并发时间线真实交叠，无重复/丢失回复；
  2. A/C `info1+info2` 共享记忆互知，raw transcript 不串；
  3. 单 lane 精确取消不影响另一 lane；`scope:"agent"` 全部中断；
  4. agent/node cap 实际生效，超限排队/拒绝；
  5. 重启恢复 pending/lease/memory，无旧 PID；
  6. toolGate 双 lane 同名工具与 persistent session 两轮归属；
  7. `npm run verify`、browser-functional 基线与 `parallelism=1` 全量回归。
- **gate/回滚**：失败则关闭 production feature、回到 p2/1，保留日志/队列，修复
  后重新验收；不直接回滚用户数据。
- **风险**：真实 CLI 成本/进程泄漏；测试须隔离数据目录；不得用生产 workspace。

### P4-T2 运维/回滚演练（可与 P4-T1 同批）

- **owner 建议**：claude-general 协调，ops/admin 执行重启；hermes/codex 验证。
- **内容**：`laneSchedulerMode=production → rollback`、drain、重启、pending/
  coalesced/inbox/memory 保留；`rollback` 启动时自动按串行重放保留的 pending
  触发一次，确认无旧 PID、无重复 native session、无重复回复；
  `effectiveParallelism`/featureState 审计。
- **验收**：`rollback-drains-preserves-queue`、`restart-recovery-keeps-pending`
  实机通过；重启后先按 IM-87 检查 PowerShell/工具清单，再放行。
- **风险**：回滚时误删 pending/memory 或重复 native session；重启必须由 admin
  在清洗环境执行，不能从嵌套 agent shell 自行拉起。

## 8. 最小首次合入切片（必须按此顺序）

### Slice A：P0 配置/状态（已完成 IM-116，生产仍串行）

- 包含 P0-T1 + P0-T2。
- 合入后：`configuredParallelism` 可读、`effectiveParallelism` 恒 1、
  `featureState=p0_config_only`；不改调度。
- 验证：config tests、旧数据/API、P0.5 回归；服务端重启后仍串行。

### Slice B：P1 Mock 调度（已完成 IM-121，不接真实 runtime）

- 包含 P1-T1 + P1-T2；仅 `laneSchedulerMode=mock` 测试/内部使用，生产
  `off`；effective 仍 1。
- 验证：MockRuntime 并发/同 lane FIFO/cap/overflow/cancel + `parallelism=1`
  全回归。可独立回滚删除 mock gate 接线。

### Slice C：P2a Session 安全底座（已完成 IM-127）

- 包含 P2-T1 + P2-T2；先不接共享记忆/ToolGate，feature 仍不开放，effective=1。
- 验证：capability matrix、lane session registry、interrupt/cleanup/PID。
- 目的：证明真实 adapter 至少能在受限测试中隔离，生产仍串行。

### Slice D：P2b 共享记忆

- 包含 P2-T3 + P2-T4；先以 memory feature 开关运行串行/隔离 Mock 测试，
  `effective=1`；完成 broker 6 项测试后才允许 P3。
- 回滚：关 memory feature 时强制 effective=1，保留日志不删。

### Slice E：P2c ToolGate 身份（已完成 IM-131）

- P2-T5，先接持久进程身份链路，不开放 production；完成双 lane/persistent/
  stale 测试后，P3 才可合并生产启用。

### Slice F：P3 控制面与生产启用（P3-T1/T2/T3 已完成 IM-139；P3-T4 已实现待验收）

- P3-T1/T2/T3 合并且 feature 仍 off；P3-T4 门禁独立验收并由 admin 批准后才开
  `p3_production`。任何失败可切 `rollback`/`off` 回滚到串行。

## 9. 依赖顺序与并行度

```text
P0-T1 ─┬─> P0-T2
       └─> P1-T1 -> P1-T2 (mock only) ─┐
                                       v
                          P2-T1 -> P2-T2
                                       ├─> P2-T3 -> P2-T4
                                       └─> P2-T5
                                                │
                                                v
                         P3-T1 / P3-T2 / P3-T3 ─> P3-T4 -> P4
```

- P2-T3（memory store）可在 P2-T1 并行开发，但接口/名称以设计 §10.1 为准；
  在 P1/P2 未全部通过前不得生产启用。
- P3-T5 UI 可在 P3-T3 后独立排，不阻塞后端。
- dsh 现有前端 lane 不参与上述后端文件；头像前端和现有 UI 任务继续独立。

## 10. 设计到实现的未决/建议默认值

以下不修改设计正文，只供任务 owner 在开工时确认并记录：

1. **feature 开关命名**：设计仅规定 `featureState`，建议内部
   `laneSchedulerMode=off|mock|production` + env `AGENT_IM_LANE_SCHEDULER`；
   P3-T4 前默认 off。
2. **权限/上限**：默认 agent 2、默认上限 4 可配置高、节点默认 4；为避免无限
   配置，采用有限可配置的保护上限（建议 64），不得把 4/8 写死。
3. **`interrupted` 状态**：当前 `app/turns.mjs` 持久状态没有 `interrupted`；
   建议保留 `failed` 并写 `error/code: interrupted`（或另立明确迁移任务），
   不要静默写未知状态导致 turnStore 拒绝。
4. **共享记忆文件**：采用 v0.4 的 `<agentHome>/memory/memory.log.jsonl` +
   `profile.json`；snapshot/pending 文件名需在实现任务中固定并写迁移/备份说明。
5. **slot 改绑**：采用设计 v0.4 默认——slot 生命周期内绑定唯一 lane，改绑必须
   关闭旧 CLI 进程；禁止给运行中子进程更新 turnId env。
6. **node cap 变量**：采用设计 `AGENT_IM_NODE_PARALLELISM`；如兼容旧命名，
   必须记录优先级/冲突，不新增两个未定义来源。

## 11. 与当前待办/重启的关系

- 先完成当前 `P0.5`/`IM-86`/`IM-90`/头像后端重启验收，再由 admin 按 IM-87
  在清洗环境重启；本计划任何任务不自行重启。
- Slice A/B/C/D/E 的代码合入需要重启才能进入进程，但均以 feature off/effective=1
  合入；不得把“代码已合入”说成“并行已上线”。
- P3-T4 是首个允许 `effectiveParallelism>1` 的生产变更，需单独 admin 批准、
  重启、health/tool 清单自检和 P4 验证。
- 当前 dsh 的 UI/头像前端不改这些后端接口；P3-T3 API 可先新增字段、旧前端忽略，
  P3-T5 再单独接展示。

