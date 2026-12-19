# 同一 Agent 多对话并行处理设计（v0.4 草案，已闭环复核 R1/R2，待复核）

状态：设计草案 v0.4（2026-12-18；在 v0.3 基础上按 §4.6 替换 §10.2/§10.4/§10.7 冲突旧规则并修正 persistent CLI toolGate 身份链路）。
范围：agent 回合调度并发模型；不改变任务/租约/审批/房间权限语义。

## 1. 现状（代码事实）

- `engine/src/gateway.mjs` 中 bus 模式下每个 agent 只有一条执行 lane：
  `busLanes` 以 `agentId` 为 key，`busLaneDepth` 计数，`busCoalesced` 用
  `${agentId}|${roomId}|${threadId}` 记录被合并的触发；`#scheduleBusTurn` 把新回合
  接在上一条 Promise 之后，因此同一 agent 在任意房间/线程的回合严格串行。
- 合并（`turn_coalesced`）发生在新回合到达且该 agent 已有回合在跑时；被合并的触发
  等整条 lane 空闲后才按 `busLanes` 为空的条件重新调度（见 `next.finally` 中
  `if (!this.busLanes.has(agentId))` 的 drain）。
- runtime 按 agent 只创建一份：`gateway-host.mjs` 的 `createRuntime(agent)` 进入
  `runtimes.set(agentId, runtime)`；CLI 运行时（claude/codex/hermes 等）的会话状态
  与工作目录当前按 agent 维度复用。
- 自检（`server.mjs` 的 `agentSelfCheckIntervalMs`）与自动化 `agent.wake` 都通过
  `gateway.selfCheck` 注入内部提示；script runtime 已禁止自检（本轮修复：调度器
  跳过 `runtime=script`，`gateway.selfCheck` 返回 `script_runtime`）。
- 结论：串行是“单 runtime + 单 session + 单 lane”三个单点叠加的结果；仅把
  `busLanes` 改成按房间并不能安全并行，必须同时解决 runtime/session 隔离。

## 2. 目标 / 非目标

目标：
- 同一 agent 在不同房间/线程被同时提问时能并行处理（默认允许 2 路，可配置到 4）。
- 同一房间同一线程内仍保持严格 FIFO 单写，不出现两个回合交错写同一线程。
- 不丢消息、不重复回复；过载时显式排队/拒绝并有可观测信号。
- 取消、暂停、审批、租约、审计、自检语义保持清晰。

非目标：
- 不改变跨 agent 的唤醒策略（mention/wakePolicy）、房间 leader 路由与权限。
- 不为单个 agent 提供跨主机分布式并行（仍是单节点进程内并行；跨节点由 host 层后再议）。
- 不改变任务 worktree 隔离；同一 workspace 的并发租约仍由现有 lease 机制拒绝。

## 3. 并发模型

### 3.1 Lane 身份

- laneKey = `agentId|roomId|threadId`（与现有 `busCoalesced` key 一致）。
- 每个 lane 内部 FIFO；同一 lane 同时最多 1 个运行中回合（单写保证）。
- 不同 lane 可并行，但受 agent 级并发上限约束。

### 3.2 并发上限与调度

- `parallelism`（agent 级，默认 2；1 = 兼容旧串行；默认上限 4，可按配置/env 调高
  到 8/16 等，受节点总并发与资源保护阈值约束）：
  同一 agent 同时运行的回合数 ≤ parallelism。
- 新触发到达时：
  1. 记录 inbox（现状不变）；
  2. 若该 lane 有回合在跑，则只合并该 lane 的后续触发（按 laneKey，不再跨房间）；
  3. 若 agent 运行中回合数 < parallelism 且该 lane 空闲，立即启动；
  4. 否则进入等待队列（全局按 agent FIFO，但不同 lane 轮转避免饥饿；
     同一 lane 的回合数仍遵循合并规则）。
- 队列上限沿用 `maxLaneDepth`（当前按 agent 深度）：
  - 建议拆为 `lanes` 运行槽 + `queue` 待运行；超过上限按现有语义
    `inbox.status=pending, reason=queue_full`，审计 `lane_overflow`，不静默丢弃。
- 房间暂停/停止 agent：取消该房间/agent 下所有 lane（见 3.5）。

### 3.3 Runtime / session 隔离（关键）

唯一契约见 §10.3（基于现有 adapter 接口 `ensureSession(ctx)` / `send(session,
envelope, execution)` / `interrupt(session)` / `resume?` / `close()`，不使用任何
虚构的 per-turn API）。要点：

- 并行门禁必须同时满足 `capabilities().multi_session === true` 且
  `capabilities().interrupt === true`；任一缺失即该 agent 降级 `parallelism=1`
  并审计 `parallel_unsupported`（fail-closed）。script runtime 固定 1。
- 并行模式统一采用「每 lane 独立 native session + 共享记忆 broker」：
  `sessionScope=agent` 只作为 `parallelism=1` 的旧兼容路径，并行时不复用同一
  会话文件；broker 只管理记忆日志，不写 native session。
- 跨对话共享记忆（admin 22:37 已确认，不能用强制串行替代）：见 §10.1；完整
  transcript 按 lane 隔离，只共享摘要/身份/知识层，不拼其他房间原始私聊。

### 3.4 回合隔离与状态机

- 每个回合在 turnStore 记录 `laneKey`、`slot`、`parallelism`，便于排障与测试。
- 房间 floor/leader 状态：bus 模式当前不依赖 floor；人类回合仍单写。若房间有
  floor 语义（非 bus 模式），保持串行路径不变。
- 回合结束只提交本回合 envelope/lease 对应结果；用现有 turn status + epoch/lease
  防止晚到结果写入已取消回合。
- 审批/工具门：审批请求按原样进入全局审批队列（附 laneKey），不因并行改变决策
  规则；`toolGate` 与房间权限不变。
- 任务：同一任务 claim/dispatch 仍由 taskStore 原子操作保护；并行回合中的任务
  派发不应绕过 `claim` 与依赖检查（复用现有逻辑）。

### 3.5 取消 / 暂停 / 关闭 / 故障

- 取消 API 显式 scope（见 §10.4）：`interruptAgent({agentId, scope:"lane",
  roomId, threadId, turnId?})` 只取消目标 lane；`scope:"agent"` 取消该 agent
  全部 lane；旧调用 `interruptAgent({agentId, roomId, threadId})` 只作用于指定的
  room/thread lane；取消全部必须显式 `scope:"agent"` 或 `interruptAgentAll(agentId)`。
- `setRoomPaused(roomId, true)`：取消该房间所有 thread/agent 的 active lane，
  waiting/coalesced 中的 protected 项保留为 inbox pending 而不是丢弃；普通项按
  `cancelled` 或 `pending` 记录（见 §10.4/§10.2）；其他房间不受影响。
- 停止/重启 agent：取消全部 slot 子进程并等待退出（沿用现有超时 + kill），
  未完成触发保留 inbox pending 语义由启动恢复决定（与现有一致）。
- 单 slot 子进程崩溃：只失败该 lane 回合并记录 audit `bus_turn_error`（含 laneKey），
  其他 lane 不受影响；runner 复用现有重试/blocked 逻辑。

## 4. 自检 / 自动化 / 唤醒

- 自检只在 agent 所有 lane 都 idle（运行中回合数 = 0 且无待运行 lane）时触发，
  避免“一边处理 A 房，一边又收到 B 房自检”造成额外并行干扰。
- 自检间隔与 `agentSelfCheckAt` 仍按 agent 记录；script runtime 直接跳过（本轮
  已实现并加回归）。
- 自检 prompt 仍按“有未读的房间”选一个房间注入对应 lane；不跨房间混合未读计数。
- 自动化 `agent.wake`：进入目标房间对应 lane；同 `wakeKey` 幂等去重沿用；
  与普通消息共享 lane FIFO；script runtime 按本轮修复被拒绝（`script_runtime`）。

## 4.1 并行前最小缓解（claude-general 22:31 提议，纳入本设计评审）

在 P1 并行落地前，先修两处“看起来漏回”的体验问题，且不改变单 lane 语义：

1. **人类群里直接 @ 优先，不被合并覆盖/丢弃**：`#scheduleBusTurn` 合并时，如果当前
   `busCoalesced` 已有未处理的直接 @（`mentions` 含本 agent 且 sender 为人类），
   或者新触发本身是人类直接 @，则：
   - 新触发不得覆盖旧触发里的人类直接 @；保存为“待回应清单”（按 eventId 去重），
     或为直接 @ 单开优先队列，在 lane 空闲后先于普通补跑执行；
   - 合并发生时把被覆盖触发的人类直接 @ 合并进触发集合，而不是只留最新一条；
   - audit 的 `turn_coalesced` 记录 `protectedMentions` 数量与 eventId 列表，便于验收。
2. **补跑时逐条回应未回应的直接 @**：`#runBusTurn` 构造 envelope 时，若
   `recentMessages`（或合并清单）里存在 sender 为人类、mentions 含本 agent、且尚未
   被本 agent 回复过的消息，prompt 里明确列出并要求逐条回应（或明确说明不回应原因），
   避免“上下文里有但只回最新一条”。该项对当前串行路径立即生效，并行后同样保留。

验收：隔离 fixtures 中人类在 agent 忙碌时连发两条 @（不同问题），恢复后必须两条都被
回应或在回复中逐条覆盖；同时普通群聊非 @ 消息仍按原合并规则处理。该缓解可单独列为
P0.5，不依赖 RuntimePool/session 隔离。

## 5. 可观测性与配置

- 配置：环境变量 `AGENT_IM_AGENT_PARALLELISM` 默认 2；agent 级 `parallelism`
  （默认 2，默认上限 4、可配置调高如 8/16，受节点总并发与资源保护约束；1 = 兼容
  串行），agent 级优先于环境
  变量；节点级 `AGENT_IM_NODE_PARALLELISM` 可配（默认 4 或按 CPU/内存设定）。
  优先级：admin/agent 显式 > 环境变量 > 默认 2；不支持/共享记忆未接 broker 的
  旧 runtime 自动降级 1 并写审计 `parallel_degraded`/`parallel_unsupported`。
- 审计：`turn_started`/`turn_finished` 增加 `laneKey`、`slot`；新增
  `lane_overflow`（已有，补 `activeLanes`）、`parallel_degraded`、
  `parallel_unsupported`；取消记 `turn_interrupted`（已有）加 laneKey。
- 指标/日志：agent 活跃 lane 数、排队深度、等待时长、合并次数；`/api/agents`
  可暴露 `activeTurns`/`parallelism` 供工作台展示“正在处理 2 个对话”。
- UI：房间列表与工作台显示 agent 当前并行回合数；被合并的触发仍按聊天气泡
  正常显示（不新增用户概念，只在设置›高级/管理台暴露运行细节）。

## 6. 实施拆分（建议按顺序，每步可验收）

1. **P0 文档+开关（只读兼容）**：本设计合入；加入 `parallelism` 配置（默认 2，
   上限 4 可配置调高，1 可回退）与审计字段占位；P0 本身不改变调度行为（单 lane
   仍按旧逻辑跑），但配置默认值/校验/持久化/迁移先落地；补单测确认
   `parallelism=1` 与旧串行完全一致。
2. **P1 engine lane 化（仅 MockRuntime/内部 feature gate，不面向生产启用）**：
   `busLanes` 改为按 laneKey 调度 + agent 并发槽；`busCoalesced` 只按 laneKey
   合并；队列/溢出/取消语义；用 MockRuntime 并发测试证明不同 lane 同时运行、
   同 lane 串行/FIFO、overflow 与取消正确。P1 结束时生产 effective parallelism
   仍为 1。
3. **P2 runtime session 隔离 + 共享记忆 broker**：按 §10.3 接入
   claude/codex/hermes 适配器（每 lane 独立 session）；能力门禁
   `multi_session && interrupt`；实现 §10.1 共享记忆 broker 与事务协议；补适配器
   与共享记忆测试。P2 完成并经评审前不得在生产开启并行。
4. **P3 控制面集成与并行启用**：selfCheck 全 idle 才触发、按房间选 lane；
   automation wake / interrupt / room pause / 重启恢复 / replaceRuntime 接入
   laneKey；ToolGate laneKey 传递链路；审计与 API 字段；工作台展示；全部前置
   验收后才允许 effective parallelism > 1。
5. **P4 实机验证**：覆盖双 room 并发、共享记忆 A/C info1+info2 互知、精确取消
   与全部中断、node/agent cap、重启/恢复、toolGate 双 lane 归属；跑
   `npm run verify` 与 browser-functional 基线。

## 7. 测试清单（最低）

- engine：不同 lane 并行（记录开始/结束顺序互相交错）；同 lane FIFO + 合并；
  每 agent 并发不超过 parallelism；队列满触发 `queue_full`；取消单 lane 不影响
  另 lane；room pause 只取消该房间 lane；script runtime 固定串行且不自检。
- gateway：selfCheck 在同 agent 有活跃 lane 时不注入；自动化 wake 的 lane 归属
  与 wakeKey 幂等；工具审批在并行回合中仍正确按 room/lane 归因。
- 适配器：同 agent 两 lane 同时运行时 session 目录/上下文互不污染；运行时只支持
  单 session 时降级 1 并审计。
- 回归：现有 gateway 80 项、automation、self-check isolated、browser-functional
  全部通过；legacy 串行（parallelism=1）路径不变。

## 8. 待决定问题（已决 / resolved）

以下问题已由 admin 22:37/22:42 与本案决定，不再作为未决项：

1. **默认 parallelism = 2**（1 = 兼容串行可回退）；成本接受度由节点/agent 并发上限与
   usage 监控控制。
2. **共享记忆**：必须实现 per-agent 追加日志 + 单写 broker（§10.1），禁止把“强制
   串行”作为共享记忆方案；parallelism=1 仅作为兼容/降级路径。
3. **并发上限**：默认上限 4、可配置调高（如 8/16），受节点总并发
   `AGENT_IM_NODE_PARALLELISM`（默认 4，可配）与资源保护约束。
4. **取消范围**：显式 scope；默认 UI 仅目标 lane，另提供「中断该 agent 全部」；
   旧 `interruptAgent({agentId,roomId,threadId})` 只取消指定 room/thread（§10.4）。

## 9. 独立评审（codex-general，2026-12-18）

**结论：有条件通过，但不能据此直接进入实现。** 方向（laneKey 隔离、per-agent
并发槽、同 lane 串行、受控降级）可行；下列必改项关掉前，实现验收门禁不通过。

评审依据：中英文 v0.1、`engine/src/gateway.mjs`、各 runtime adapter、
`app/gateway-host.mjs`、`app/server.mjs`、`app/tasks.mjs` 与
`app/automation-runner.mjs`。本轮只评审文档，不修改实现。

### 9.1 必改项

1. **补齐跨对话共享记忆，不能把“强制串行”当最终答案。** admin 已明确要求：
   同一 agent 在 A、C 两个对话中共享同一身份和知识；A 与 agent 传递 info1、C 与
   同一 agent 传递 info2 后，A 侧也须知道 info2，保持“同一个对话对象”。§3.3
   的 phase 1 强制 `parallelism=1` 只能作临时降级，不能满足产品要求。必须定义
   单一权威的 per-agent 共享记忆/追加日志、版本或快照、lane 启动时读取与提交时
   合并、并发写入冲突/迟到写入规则、可见性（至少 turn 提交后可读）及恢复语义；
   明确哪些内容跨房间共享、哪些上下文仍按 lane 隔离，避免把完整私有对话上下文
   无意泄露到另一条 lane。验收必须包含 A-b/C-b 并行写入两种信息后，两条 lane
   都能读到合并结果；不能只验证“各自 session 不串”。

2. **统一 lane 队列与合并规则。** “同 lane 严格 FIFO”和“新触发按 laneKey
   合并”目前语义冲突。必须写清普通消息、人类直接 `@`、任务事件、自动化
   `agent.wake`、自检的排序/优先级；同 lane 合并是保留最新、保留最旧、保留
   窗口还是逐条合并；人类直接 `@` 的 protected pending list/priority queue、
   eventId 去重、逐条回应、重试、溢出、公平轮转和防饥饿规则；被合并/覆盖事件
   在 inbox、turn 与审计中的最终状态。§4.1 的 P0.5 是必要缓解，不是并行设计
   的替代品，应升格为持久契约和验收条件。

3. **把 RuntimePool/LaneSession 写成现有接口可落地的契约。** 当前 adapter 的
   实际接口是 `ensureSession(ctx)`、`send(session, envelope, execution)` 与
   `interrupt(session)`，没有虚构的单次 turn 调用接口；`gateway.sessions` 当前
   按 agentId 只保存一份 session。设计必须改为现有接口的明确生命周期：slot 与
   runtime/session 是否一对一；session key、native session id、目录和缓存的关系；
   正常、异常、超时、崩溃、取消、reset/compact/close 时的清理；活跃 slot 不被
   TTL/容量淘汰；pending iterator、监听器、队列、临时目录和孤儿进程的回收；
   per-agent 与 node-wide 并发、内存、CPU、成本上限。`sessionScope=agent`
   必须明确降级或由共享记忆 broker 单写，不能假设两个进程能安全并发写同一
   会话文件/记忆。

4. **补全取消、暂停、重启和失败语义。** 当前 `interruptAgent` 取的是
   `sessions.get(agentId)`，`setRoomPaused` 默认只覆盖 `threadId="main"`。
   并行后必须按 laneKey/slot/turnId 精确取消目标回合，room pause 覆盖该房间
   所有 thread/lane，并清除该房间 waiting/coalesced 项且不影响其他房间；明确
   “中断单对话/中断整个 agent”两档、late-result fence、取消/超时后不误写任务
   终态、不误调 `task.blocked`。同时定义 agent stop/restart 对活跃任务、租约、
   workspace、排队触发和自检的恢复规则，并保持 IM-86 的 paused-owner 恢复语义
   （保持 pending、不直接 blocked）。

5. **划清任务、租约、Goal、审批与审计的并行边界。** 同一 task 同时只能有一个
   执行 lane，禁止两个回合并行共享同一 rw workspace；claim/dispatch、
   claimEpoch、lease renew/release、终态幂等和 stale result fencing 必须覆盖。
   说明 task/goal 回调的归属与去重，TaskStore 仍为控制面单写者，不由 runtime
   直接写状态机。approval/toolGate 请求必须带 laneKey/slot/turnId，决策只能回到
   对应 turn；取消或超时后审批变 stale。Matrix 发送、任务和审计副作用同样按
   turnId/laneKey 关联，防止跨 lane 串写。

6. **明确自检与自动化的 lane 交互。** 自检只在 agent 全部 lane idle（无
   active、waiting、coalesced）时触发；`agent.wake` 进入目标 room/thread lane，
   不因普通合并规则丢失，并保留 wakeKey、runId/actionIndex 幂等去重。自动化
   internal prompt 仅目标 lane/turn 可见，causation metadata
   （rootRunId/parentRunId/chainDepth）随并行回合传播，loop suppression 不被
   并行破坏。script runtime 固定 `parallelism=1` 且禁止自检（IM-90）。

7. **消除默认值、配置与迁移/回滚矛盾。** §3/§5 写默认并发 2，§6 P0 又写默认
   保持 1，必须统一；明确环境变量、agent 级 `parallelism`（1–4）的优先级、
   校验、持久化和旧数据迁移。定义 unsupported runtime 与共享记忆模式的降级、
   审计和恢复；回滚到 1 时必须 drain 并保留 queued/coalesced/inbox 事件，不丢
   消息、不重复 native session；写清 P0.5 与 P1 的顺序，不能让 P0.5 被当作并行
   完成。

8. **补足可观测性与最低测试矩阵。** turnStore 与
   `turn_started/finished/interrupted/bus_turn_error` 审计持久化
   laneKey/slot/parallelism；增加活跃 lane、排队深度/等待时长、合并/溢出、
   degraded/unsupported、per-agent/node cap 指标并脱敏。最低测试须覆盖：不同
   lane 真正交叠；同 lane 合并与人类直接 `@` 不丢且逐条回应；单 lane 取消、
   room pause 覆盖全部 thread、agent stop；任务/租约/审批/Goal 归属与 stale
   result；共享记忆 A-b/C-b 合并；adapter 多 session 隔离与 unsupported 降级；
   `parallelism=1` 全量回归和队列/重启恢复。

### 9.2 非阻塞建议

- 为每 agent/节点增加 LLM 成本与速率预算，防止并行使费用和外部调用按倍增长。
- native session 映射保持原子写；明确日志/审计/队列容量与背压策略。
- 实现前用现有 gateway 假总线先做最小 spike，验证 adapter 的 iterator 取消与
  子进程清理，再拆 P1/P2 任务。

**评审边界：** 自动化 UI 已完成并只需刷新 `web/dist`；IM-86、IM-90 及后续
验收通过的 P0.5 才进入“需重启生效”批次。

## 10. v0.2 闭环说明（逐条对应 §9.1 八组必改项，待 codex 按 checklist 复审）

### 10.1 跨对话共享记忆（mandatory #1，admin 22:37 验收场景）

- 单一权威：每个 agent 一个 `agentHome/memory/` 目录，包含
  `memory.log.jsonl`（append-only，事件带 `seq`、`ts`、`laneKey`、`turnId`、
  `kind: fact|decision|summary|profile`、`summary`、`refs`）与 `profile.json`
  （身份/长期知识镜像）。`AGENTS.md`/`SOUL` 等 legacy 文件只由 broker 生成派生视图，
  不允许 runtime 直接写。
- 共享记忆 broker（单写者，进程内串行队列）：
  1. lane 回合开始前读取当前 `memoryVersion`（`seq` 起点）并注入“已认可摘要”
     （最近 N 条 + 主题索引；不注入其他房间原始 transcript）；
  2. 回合结束时运行时提交增量摘要候选 `{facts, decisions, refs}`（不直接写文件）；
  3. broker 按提交顺序串行追加到 `memory.log.jsonl`（fsync/原子 append，`seq`
     单调），更新 `profile.json`（临时文件+rename），写审计
     `memory_committed{agentId,laneKey,turnId,seq,memoryVersion}`；
  4. 任一 lane 的下一条回合/下一轮读取时看到已提交的 `memoryVersion`（至少 turn
     提交后可读）。同一 agent 的并发提交由 broker 排序，不丢写、不覆盖。
- 冲突/迟到规则：回合携带开始时的 `baseVersion`；若回合结束发现 `memoryVersion`
  已前进，broker 仍按顺序追加其摘要（append-only 不冲突），但若摘要与已有条目
  `key` 冲突（如 profile 字段更新），后到者以 `supersedes` 记录并在 profile 视图
  取最新 `seq`；被取消/超时回合不得提交（检查 turn 状态/epoch）。
- 验收：A 与 agent 传 `info1`、C 与其并行传 `info2`，两 round 提交摘要后，A 侧
  后续轮次与 C 侧后续轮次均得到合并记忆（互知 info1/info2）；两条 lane 会话上下文
  （原始 transcript）互不串写；并发写 100 次无丢失（seq 连续）；取消回合不产生
  记忆提交。

### 10.2 统一 lane 队列/合并规则（mandatory #2）

- 每 lane 维护：`active`（≤1）、`waiting`（待执行触发 FIFO）、`coalesced`（当前
  运行期间到达的非受保护触发，按到达顺序合并，保留 eventId 列表）与
  `protected`（人类直接 @，永不丢弃、eventId 去重）。
- 优先级（与 §11 B4 同一口径）：1) 人类直接 @ / 人类 reply（protected，含 P0.5 清单逐条回应） > 2) 任务事件/任务派发与自动化 `agent.wake`（带 taskId/wakeKey，不合并） > 3) agent 间 @/回复 > 4) 普通群消息 > 5) 自检（仅全 lane idle 且冷却到点）；同级 FIFO，不抢占已运行回合。
- 普通消息合并契约：同 lane 运行时到达的普通触发不各自开回合；保留“最新触发”
  作为执行触发，但保留窗口内全部 eventId 于 `pendingDirectMentions`（人类 @）与
  审计 `turn_coalesced{eventId, coalescedEventIds, protectedEventIds}`；被覆盖
  普通触发的 inbox 状态 `skipped/coalesced`，受保护触发保持 `pending/coalesced`
  并在补跑成功后 `processed`（P0.5 已落地，见 IM-92，作为持久契约保留）。
- 重试：失败回合的触发按现有重试/blocked 规则；protected 清单在失败时不清空，
  下一次补跑仍携带；溢出 `queue_full` 时 protected 触发优先保留在队列。
- 公平轮转（与 §11 B4 一致）：每 lane 同时最多 1 个 active slot；当多个 lane waiting 时按 `lastStartedAt` 轮转，每个等待中的 lane 每轮最多被调度 1 个新 turn，空闲资源足够才连续分配；`maxLaneDepth` 为每 agent 等待队列条目上限（active 不计入，protected 不丢弃且优先保留），溢出审计 `lane_overflow{activeLanes,waiting,coalesced,protected}`，节点 cap 另计 `nodeWaiting`。

### 10.3 RuntimePool/LaneSession 现有接口契约（mandatory #3）

- 不新增虚构的 turn API；基于现有 adapter 接口实现：
  `ensureSession(ctx) -> session`、`send(session, envelope, execution)`（异步
  iterator）、`interrupt(session)`、`resume?`、`close()`。
- 结构：`AgentLanePool { agentId, slots: Slot[] }`；`Slot = { slotId, laneKey,
  session, runtimeRef?, state: idle|busy|draining }`；`gateway.sessions` 从
  `Map<agentId, session>` 迁移为 `Map<laneKey, session>`（兼容读：单 lane 时
  key=laneKey 仍可映射回 agent）。
- session key：`${agentId}|${roomId}|${threadId}`；`ensureSession` 的 ctx 传
  `{agentId, roomId, threadId, laneKey, slotId}`；native session id / 目录按
  laneKey 派生（`agents/<agent>/sessions/<roomId>/<threadId>/`）；同一 lane
  复用其 session 以保持上下文，slot 空闲超时/容量淘汰只回收 idle 且无 pending
  iterator 的 slot，活跃 slot 永不淘汰；孤儿进程按 runtime.close/interrupt 清理。
- 取消：`interrupt(session)` 针对该 slot 的 session；同时置 cancel flag，让
  iterator 抛错/结束，清理 pending iterator、监听器、queue、临时目录（best-effort
  记录 `slot_cleanup_error`）。
- 生命周期：正常结束保留 session（可 compact/reset）；异常/超时/崩溃关闭并丢弃
  该 slot session，下一回合重建；agent stop/restart 关闭全部 slot 子进程；容量
  淘汰 LRU 只作用于 idle session；slot 创建/销毁/淘汰审计。
- 并发/成本上限：每 agent `parallelism`（默认 2，默认上限 4，可配置调高如 8/16，
  受节点总并发/资源保护阈值约束），
  节点 `nodeParallelism` 可配（默认 4）；每次 LLM 调用计入现有 usage/cost 统计，
  并提供 `maxConcurrentTurns` 与排队等待上限；并行模式统一“每 lane 独立 native
  session + 共享记忆 broker”，`sessionScope=agent` 仅在 `effectiveParallelism=1`
  兼容路径保留，禁止两个进程并发写同一 session/记忆文件。

### 10.4 取消/暂停/重启/失败（mandatory #4）

- 取消显式 scope（与 §11 B4 一致）：`interruptAgent({agentId, scope:"lane", roomId, threadId, turnId?})` 只取消目标 lane 的 active turn 与该 lane waiting/coalesced 中的**普通**项（标 `cancelled`）；**protected 人类直接 @ 保留 pending**（reason `pending_after_interrupt`，后续补跑/重试继续回应，不静默丢弃）。`scope:"agent"` 取消该 agent 全部 lane（protected 仍保留 pending）。旧调用 `interruptAgent({agentId, roomId, threadId})` 只取消指定 room/thread；取消全部必须显式 `scope:"agent"` 或 `interruptAgentAll(agentId)`。UI 两档：“中断该对话”/“中断该 agent 全部”。
- `setRoomPaused(roomId, true)`：覆盖该房间所有 thread 的所有 agent lane：取消 active；waiting/coalesced 中普通项标 `cancelled`，protected 保留 inbox pending（reason `pending_after_pause`，恢复后重排继续回应）；不影响其他房间；审计 `room_pause{cancelledTurns, lanes, keptProtected}`。
- late-result fence：取消/超时后 turn 状态置 interrupted/failed，结果提交前检查
  turnId/epoch/lease；晚到结果只记 `late_result_dropped`，不写消息、不写任务终态、
  不调用 task.blocked、不提交记忆。
- agent stop/restart：关闭全部 slot；active 回合按现有恢复策略处理；排队触发保留
  inbox pending；paused owner 的恢复任务保持 pending 并清 claim（沿用 IM-86 语义，
  不因并行改为 blocked）；恢复后自检/调度重建 slot。

### 10.5 任务/租约/Goal/审批/审计边界（mandatory #5）

- 同一 task 同时只允许一个执行 lane；claim/dispatch 原子化，claimEpoch 校验，
  rw workspace 只能被持租约的 slot 使用；第二 lane 命中 busy/missing 时按现有
  `workspace_busy` 处理而不是并行写；lease renew/release 只绑定获取它的 turn。
- TaskStore/turnStore 仍由控制面单写；runtime 不直接写任务状态机，只通过回调；
  task/goal 回调带 laneKey/slot/turnId，重复/迟到回调按 taskId + epoch 幂等去重。
- approval/toolGate 请求记录 laneKey/slot/turnId/roomId；决策只回到发起 turn 的
  slot；取消/超时后审批过期（审计 `approval_stale`），不复活回合。
- Matrix 发送、审计、artifact/Goal 写入按 turnId/laneKey 关联；发送失败只影响该
  turn；审计字段统一带 laneKey/slot（无则省略不伪造）。

### 10.6 自检/自动化 lane 交互（mandatory #6）

- 自检条件：agent 的所有 lane 都 idle（无 active/waiting/coalesced）且距上次自检
  ≥ interval；script runtime 固定 parallelism=1 且跳过自检（IM-90）。自检注入
  目标房间 lane，不新建并行 lane；自检回合同样携带 laneKey。
- 自动化 `agent.wake`：进入 (agent, room, thread) lane；带 `wakeKey`（runId:step）
  幂等去重，不因普通合并被丢弃；若 lane 忙，作为 waiting 优先级队列项（高于普通
  消息）执行，重试沿用同一 wakeKey；internal prompt 只对目标 turn 可见。
- causation（rootRunId/parentRunId/chainDepth）随 envelope/outbound 传播；
  loop suppression 仍按 chainDepth 与 wakeKey，不因并行放宽；自动化审计带
  laneKey/slot/runId。

### 10.7 默认值/配置/迁移/回滚（mandatory #7）

- 统一口径：默认 `parallelism=2`；默认上限 `4`（可配置调高如 8/16，受节点总并发
  与资源保护；不写死为 4）；节点
  上限 `AGENT_IM_NODE_PARALLELISM` 可配（默认 4）；1 = 兼容串行。
- 优先级与持久化：agent 级 `parallelism`（PATCH /api/agents/:id，校验整数 1..max）
  > 环境变量 `AGENT_IM_AGENT_PARALLELISM` > 默认 2；非法值拒绝 400 或启动报错；
  旧数据缺失字段按默认 2；script runtime 强制 1；`capabilities().multi_session` 或
  `capabilities().interrupt` 任一为 false 的 runtime 自动降级 1 并审计
  `parallel_unsupported`（不静默）。
- 迁移与阶段（与 §6/§11 B6 一致）：P0 只落配置字段/校验/审计占位（调度仍单 lane）；P0.5（IM-92）独立先行；P1 仅 engine lane + MockRuntime/内部 feature gate（不接真实 runtime、生产 effectiveParallelism 仍为 1）；P2 接每 lane session 隔离 + 共享记忆 broker + 能力门禁；P3 才集成控制面并允许生产 `effectiveParallelism > 1`（受节点 cap 约束）；P4 实机验收。任何前置未通过时申请第二 slot 必须拒绝并审计。
- 回滚到 1：停止接收新并行 slot，等在飞 active 回合结束（drain，带超时后取消），
  保留 waiting/coalesced/inbox（按原 lane 重排），不丢消息、不重复 native session；
  回滚审计 `parallel_rollback{active,waiting,coalesced}`。

### 10.8 可观测性与测试矩阵（mandatory #8）

- 持久化字段：turnStore 与 `turn_started/finished/interrupted/bus_turn_error`
  审计加 `laneKey`、`slot`、`parallelism`；`turn_queued`、`turn_coalesced` 已有
  protected 字段；指标/日志加 `activeLanes`、`waitingDepth`、`waitMs`、
  `coalescedCount`、`overflowCount`、`degraded`、`unsupported`、per-agent/node cap
  与 usage/cost；不打印敏感内容/凭据。
- 最低测试矩阵：
  1. engine：两 lane 真正交叠（timeline 交叉）；同 lane FIFO/合并；protected
     人类直接 @ 逐条回应（P0.5 已测）；单 lane 取消不影响另一 lane；room pause
     覆盖该房间所有 thread 且只影响该房间；agent stop 清理全部 slot；溢出；
     公平轮转。
  2. 共享记忆：A/C 并行写 info1/info2 后双方后续轮次互知；并发 100 次 seq 连续
     无丢写；取消/超时不提交；原始 transcript 不串 lane。
  3. 任务/租约/Goal/审批：同 task 仅一 lane；第二 lane 拒绝并 workspace_busy；
     stale result 不写终态；审批只回发起 turn、取消后 stale。
  4. 自检/自动化：全 idle 才自检；agent.wake lane 归属与 wakeKey 幂等；
     causation/loop suppression 保持。
  5. adapter：同 agent 多 lane session 目录隔离；单 session runtime 降级 1 并
     审计；iterator 取消后子进程/临时目录清理。
  6. 回归：`parallelism=1` 全量既有 gateway/adapter/automation 测试；队列/重启
     恢复；`npm run verify`。

### 10.9 v0.2 对 §9.1 的逐条映射

| §9.1 项 | 闭环位置 |
|---|---|
| 1 共享记忆 | §3.3、§10.1 |
| 2 lane 队列/合并 | §3.1–3.2、§4.1、§10.2 |
| 3 RuntimePool/LaneSession 接口 | §3.3、§10.3 |
| 4 取消/暂停/重启/失败 | §3.5、§10.4 |
| 5 任务/租约/Goal/审批/审计 | §3.4、§10.5 |
| 6 自检/自动化 | §4、§10.6 |
| 7 默认值/配置/迁移/回滚 | §5–6、§10.7 |
| 8 可观测性/测试矩阵 | §5、§7、§10.8 |

## 11. v0.3/v0.4 修订（闭环复审 B1–B7 与复核 R1–R2，待 codex 按 checklist §4 复核）

### B1 清理旧口径与未决项

- 已删除 §3.3 的虚构 turn API 与重复 RuntimePool 描述，统一指向 §10.3
  现有 adapter 接口契约；§6 阶段顺序与 §10.7 统一为 P0（仅配置）→ P0.5（已落地）
  → P1（engine lane，仅 MockRuntime/内部 feature gate）→ P2（session 隔离+共享
  记忆 broker，能力门禁）→ P3（控制面集成+启用并行）→ P4 实机。
- §8 已改为“已决/resolved”：默认并行 2、共享记忆用 broker（禁止强制串行）、
  默认上限 4 可配置调高且节点上限可配、取消采用显式 scope。
- 中英文全文不再出现虚构 turn API 作为实现接口；不再有与 admin 决定相反的
  未决项。

### B2 共享记忆事务协议（补 §10.1）

- **生产者/传输**：不新增 runtime 私有通道。回合结束（turn_end/最终 message 已
  提交）后由控制面 `MemoryBroker.ingestTurn({agentId, turnId, laneKey, envelope,
  replyText, toolEvents})` 读取本轮已持久化的消息与工具事件，用确定性摘要器
  生成候选 `{facts, decisions, profilePatches, refs}`（限制：每条 ≤400 字、单
  回合 ≤20 条、总量 ≤8 KiB；禁止写密钥/凭据/文件原文；`refs` 只存
  eventId/turnId/路径摘要，不存完整私聊）。也可由 prompt 中可选
  `MEMORY:` 结构化行提供候选，但必须经过同一校验器；默认控制面摘要器即可工作。
- **提交幂等**：每回合以 `commitKey = "${turnId}"` 唯一；日志文件头索引记录
  已提交 turnId 集合（或 `memory.commits.json`）。重复投递/重试同一 turnId 返回
  已存在 seq，不再追加；`seq` 全局单调递增（每条日志带 prevSeq 校验链）。
- **崩溃边界**：先发送 reply（现有语义）→ 再提交记忆。若 reply 已发但 commit 未
  完成（进程崩溃/重启），启动恢复扫描最近 turns：状态 sent 且无 commitKey 的
  回合按 reply 文本重新汇总并幂等提交（不重发 reply）；commit 失败重试指数退避
  （上限 5 次），持续失败写审计 `memory_commit_failed{turnId,laneKey,error}` 并在
  收件箱/审计可见，不阻塞后续回合但标记待补。记忆提交在 turn 终态前完成或记录
  pending_commit，重启后补齐。
- **损坏/恢复**：`memory.log.jsonl` 启动时校验 seq 链与 JSON；损坏则 fail-closed：
  不覆盖、不继续追加到损坏文件，将其原子重命名为
  `memory.log.corrupt-<ts>`，从最近校验通过的 `memory.snapshot`/备份恢复并写审计
  `memory_corrupt{restoredFrom, droppedTail}`；无可用快照时进入只读记忆模式
  （新提交进 `memory.pending.jsonl`）并告警，人工确认后可合并；`profile.json`
  临时文件+rename 原子更新，损坏时从日志重放重建。
- **每轮可见性**：lane 每次 `ensureSession`/回合开始前由 broker 重新读取最新
  `memoryVersion`，把“当前 profile/identity 摘要 + 最近 N 条已认可记忆 + 主题索引”
  作为 envelope 的只读 `sharedMemory` 块注入 prompt（不仅依赖 runtime 创建时的
  system prompt）；因此复用中的 CLI session 下一轮即可看到 profile/身份更新与
  其他 lane 的提交（至少 turn 提交后可读）。
- **验收测试**：`memory-parallel-ac-publish`（A/C 并行 info1/info2 互知）、
  `memory-duplicate-delivery-single-commit`（重复投递只 1 条）、
  `memory-reply-sent-commit-failed-retry`（reply 已发 commit 失败重试不重复 reply/
  不重复记忆）、`memory-crash-append-or-rename-recovers`（append/rename 中途崩溃可
  恢复）、`memory-profile-visible-next-turn`、`memory-corrupt-fail-closed`（损坏不
  静默覆盖）。

### B3 能力门禁与会话 scope（补 §10.3）

- 并行门禁：`capabilities().multi_session === true && capabilities().interrupt ===
  true`；任一不满足即 `effectiveParallelism=1` + 审计
  `parallel_unsupported{agentId, missing:["interrupt"|"multi_session"]}`。
- 当前能力矩阵（设计判定，实现时按实测更新）：
  | runtime | multi_session | interrupt | 并行判定 |
  |---|---|---|---|
  | local claude / codex / hermes CLI | true（每 lane session） | true | 允许（受 cap） |
  | script / script-peer | false/固定 | — | 固定 1、禁自检 |
  | remote / peer / org runtime | 声明 true | **无 interrupt** | **降级 1**，直到实现 interrupt |
- `sessionScope=agent`：并行模式下统一为「每 lane 独立 native session + 共享记忆
  broker」，不复用同一 session 文件；`sessionScope=agent` 仅在 `effective
  parallelism=1` 的兼容路径保留旧行为。broker 只负责记忆日志，不写 native session。
- 验收：能力 fixture `multi_session=true, interrupt=false` 必须降级且不占第二个
  slot；`sessionScope=agent` 在并行模式重建 lane session，串行回退保持旧行为。

### B4 队列公平性、优先级与取消语义（补 §10.2/§10.4）

- 公平规则：每 lane 同时最多 1 个 active slot（旧的不可能 slot 占用规则已删除）。
  当多个 lane waiting 时，调度器按 `lastStartedAt` 轮转，每个等待中的 lane 每轮
  最多被调度 1 个新 turn（不等到其他 lane），空闲资源足够才连续分配；active
  计数达 cap 时等待，释放后公平选取；无饥饿（记录 `lastServedSeq`）。
- 队列上限作用域：`maxLaneDepth` 为**每 agent 等待队列条目上限**（active 回合不计
  入，protected human @ 永不计入丢弃且优先保留）；等待队列满时新普通触发进
  inbox `pending/queue_full` 并审计 `lane_overflow{activeLanes, waiting, coalesced,
  protected}`；节点 cap 另计 `nodeWaiting`。
- 优先级表（高→低）：1) human direct @ / human reply（含 P0.5 protected 清单，
   逐条回应）；2) task 事件/任务派发与 automation `agent.wake`（带 taskId/wakeKey，
   不合并）；3) agent 间 @/reply；4) ordinary group 消息；5) self-check（仅全 lane
   idle 且冷却到点）。同级 FIFO；跨级不抢占已运行回合（仅排队顺序）。（本节即唯一规则，§10.2 已同步替换）
- 取消显式 scope：`interruptAgent({agentId, scope:"lane", roomId, threadId, turnId?})
  只取消目标 lane 的 active turn 与 waiting/coalesced 中**普通**项（标
  `cancelled`）；**protected human @ 保留为 pending**（reason 变为
  `pending_after_interrupt`，可被后续补跑/重试继续回应，绝不静默丢弃）。`scope:
  "agent"` 取消该 agent 全部 lane（同样保留 protected pending）。旧调用
  `interruptAgent({agentId, roomId, threadId})` 只取消指定 room/thread；取消全部
  必须显式 `scope:"agent"` 或 `interruptAgentAll(agentId)`。`setRoomPaused` 覆盖该房间所有 thread，protected 保留 pending，
  普通 waiting/coalesced 标 `cancelled`/`pending` 并写审计终态。
- 验收：`queue-fair-rotation-three-lanes`（三 lane 无饥饿）、
  `queue-cap-and-node-cap-recover`、`interrupt-old-call-vs-all`、
  `interrupt-keeps-protected-direct-mention`（取消/重试后仍被回应，inbox 终态明确）。

### B5 ToolGate laneKey 传递链路（补 §10.5）

- adapter 在 CLI 子进程 spawn 时注入**稳定**身份环境变量：`AGENT_IM_AGENT_ID`、
  `AGENT_IM_LANE_KEY`、`AGENT_IM_SLOT_ID`；子进程运行期间父进程**不修改**其 env。
  `turnId` **绝不**依赖子进程环境变量：persistent CLI 长期复用同一进程时，slot 在
  其 session 生命周期内只绑定一个 lane（slot 若被释放/改绑必须关闭旧进程，不能
  跨 lane 复用）；每回合由控制面维护 `activeTurnByLane[agentId+laneKey] =
  {turnId, slotId, epoch, roomId, threadId}`。PreToolUse hook 只发送稳定标识 +
  调用信息 `{agentId, laneKey, slotId, tool, input}`（如 adapter 能拿到本轮
  turnId 可作为可选 hint 附带，但控制面不以 hint 为权威）到
  `/api/agent-tools/gate`。
- 控制面解析（权威）：`/api/agent-tools/gate` 按 `agentId + laneKey` 查该 lane
  唯一 active turn（校验 slotId 与 lane 绑定、lease 未过期），当场解析
  `turnId + epoch` 并创建 approval 记录 `{agentId, laneKey, slotId, turnId, roomId,
  threadId, tool, input, risk, epoch}`，响应可返回解析出的 turnId/epoch 仅用于
  关联/审计；hook 不缓存/不重放旧 turnId。决策回传校验 turnId + claimEpoch 且只
  投递到该 turn/slot；取消/超时后旧审批置 stale（审计 `approval_stale`），不得
  唤醒/写入其他 lane。因此同一 persistent 进程连续处理同 lane 两个 turn 时，第二次
  hook 用稳定 laneKey/slotId 请求，控制面解析到第二回合的新 turnId/epoch，不会带
  旧 turnId 也不会回到第一回合。
- 备选（仅在某个 adapter 不支持持久进程身份绑定时）：改为每 turn 新进程/spawn，
  允许在 spawn env 注入本轮 `AGENT_IM_TURN_ID`；但必须承担现有 session 复用语义
  变化并在 adapter 契约中显式声明，不得默认依赖更新运行中进程 env。
- 缺 laneKey / laneKey 不属于该 agent / slot 与 lane 不匹配 / 多个 active turn
  匹配（歧义）：fail-closed 返回 409/403 并审计
  `tool_gate_lane_missing`/`tool_gate_lane_ambiguous`，不弹审批不执行工具。
- 验收：两个 lane 同时调用同名工具，两条审批分别回到正确 room/turn；
  `toolgate-persistent-session-two-turns`（同一 Claude persistent process 连续
  处理同 lane 两个 turn，第二次 hook 不带旧 turnId、审批回到第二回合）；缺 lane/
  歧义 fail-closed 审计。

### B6 运行时替换与阶段启停（补 §10.3/§10.7）

- `updateAgent` / `replaceRuntime(agentId, newRuntime, oldRuntime)`：
  1. 先停止向该 agent 分配新 slot（portal gate：`draining=true`，新触发排队）；
  2. 对所有 active lane 先 drain（等待当前回合自然结束，超时 `drainTimeoutMs`
     后 `interrupt(session)` 取消）；
  3. 等全部 slot idle/清理完成后再 `oldRuntime.close()`，再创建新 RuntimePool；
  4. 期间 waiting/coalesced/inbox（含 protected）保留不丢；替换完成后按原 lane
     重新排队；新旧 runtime 不共享 session；审计 `runtime_replaced{agentId,
     drained, cancelled, preserved}`。
- 阶段与 effective 状态：`configuredParallelism`（配置/默认值）与
  `effectiveParallelism`（当前实际）分开暴露在 `/api/agents` 与审计；`featureState`
  明确 `p0_config_only` / `p1_engine_mock` / `p2_sessions_memory` /
  `p3_production` / `rollback`。P1 仅 MockRuntime/内部 feature gate；只有 P2
  session 隔离 + 共享记忆 broker + 能力门禁 + 控制面取消全部验收通过，P3 才允许
  生产 `effectiveParallelism = configuredParallelism`（上限受节点 cap 约束）。
  未满足前置时申请第二个 slot 必须拒绝并审计。
- 验收：`runtime-replace-drains-two-lanes`（活跃双 lane 更新 model/tool/
  sessionScope 不泄漏 PID、不误关新 runtime）、`parallel-gate-blocks-before-p2`
  （前置未满足 effective=1）、`rollback-drains-preserves-queue`（回滚保留
  waiting/coalesced/inbox、不重复 native session）。

### B7 最低测试与 P4 实机矩阵

- 命名测试（在 §7 与 §10.8 基础上补齐）：
  - `queue-fair-rotation-three-lanes`、`queue-cap-and-node-cap-recover`、
    `queue-overflow-protected-first`；
  - `interrupt-old-call-vs-all`、`interrupt-keeps-protected-direct-mention`、
    `room-pause-all-threads`、`agent-stop-cleans-all-slots`；
  - `capability-gate-requires-interrupt`（fixture multi_session=true，
    interrupt=false 降级且不占 slot）、`session-scope-agent-parallel-rebuilds-session`；
  - 共享记忆 6 项（见 B2 验收）；
  - `toolgate-two-lanes-same-tool`、`toolgate-persistent-session-two-turns`（同一
    persistent process 同 lane 连续两轮不带旧 turnId、审批回第二回合）、
    `toolgate-missing-or-ambiguous-lane-fail-closed`、`toolgate-stale-after-cancel`；
  - `runtime-replace-drains-two-lanes`、`parallel-gate-blocks-before-p2`、
    `rollback-drains-preserves-queue`；
  - `config-parallelism-default-2-cap-4-raise-8-16-node-cap`、
    `parallelism-1-full-regression`、`restart-recovery-keeps-pending`。
- P4 实机清单（隔离实例、真实 LLM CLI）：① 双 room 并发时间线交叠；② A/C
  info1+info2 共享记忆互知且上下文隔离；③ 精确取消单 lane 不影响另一 lane +
  `scope:"agent"` 全部中断；④ 节点/agent cap 生效（申请第二 slot 受控、超限排队/
  拒绝）；⑤ 重启恢复保留 pending/lease/记忆；⑥ toolGate 双 lane 同名工具归属；
  ⑦ `npm run verify` 与 browser-functional 基线通过；`parallelism=1` 全量回归。
