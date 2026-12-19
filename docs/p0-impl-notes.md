# P0 落地调研：跨对话并行 + 跨对话共享记忆

日期：2026-12-18  
范围：只读代码对照与实施设计；本文不表示功能已实现，不改 UI。

## 1. 已确认目标

同一 agent 在不同 room/thread 中可以并行运行，但仍是同一个对话对象：

- lane 标识：`agentId|roomId|threadId`；同一 lane FIFO 单写，不同 lane 的
  transcript 与 native session 上下文隔离。
- 每个 agent 默认并行度 2、默认上限 4（可配置调高，不写死）；整机同时运行的
  turn 默认上限 4，也可配置。
- 取消默认只中断目标 lane，另提供“中断该 agent 全部对话”。
- 同一 agent 共用 `agentHome` 中的身份、记忆和知识；新增权威追加日志与每轮增量
  摘要，下一轮可见。只共享摘要/记忆层认可的信息，不把 A 房原始私聊直接拼入 C 房。
- 人类直接 `@` 不被普通合并覆盖，恢复后逐条回应；这是 P0.5，需在并行调度中保留。

## 2. 现有代码事实

| 位置 | 当前行为 | P0 影响 |
|---|---|---|
| `engine/src/gateway.mjs` `busLanes` / `busLaneDepth` / `busCoalesced` | 均按 `agentId`，每 agent 只有一条串行 Promise 链；合并也是跨 room/thread | 必须改成 lane 级队列/合并，另维护 per-agent 与 node 活跃槽计数 |
| `#scheduleBusTurn` | 以 `depth > 0` 阻止并行；结束后的 drain 会挑该 agent 任意 lane | lane 完成后只能 drain 自己的队列；跨 lane 由并发调度器争抢槽位 |
| `#runBusTurn` / `#runTurn` | `#runTurn` 是完整执行体；`bus=true` 时绕过 floor fence，但 sessions/usage/状态仍按 agentId | 传入 slot/lane 上下文；所有错误、取消、审批、任务、审计副作用按 turn/lane 归因 |
| `sessions` / `interruptAgent` / `setRoomPaused` | `sessions` 每 agent 一份；interrupt 读取 `sessions.get(agentId)`；pause 默认只处理一个 thread | 改为 slot/lane -> sessionRef；interrupt 精确到 session；room pause 遍历该 room 全部 lane |
| `selfCheck` / `requestFloor` | 直接走 `#scheduleBusTurn`；没有“该 agent 全部 lane idle”判断 | 并行后仅在全部 lane idle 时触发；自动化 wake 仍定向目标 lane |
| `replayInbox` / `reconcileInbox` | durable inbox 已按 agent + event 去重，但重放直接按 agent depth 检查 | 重放恢复 laneKey，受 per-agent/node cap 约束；重启只恢复 pending，不恢复半截 Promise |
| `resetAfterKill` / `replaceRuntime` | 清理单 agent sessions/floor；替换 runtime 时立即 close 旧实例 | 先阻止新派发并 drain/cancel 全部 slots，再关闭旧 runtime；同时清空 lane/queue/coalesced |
| `app/gateway-host.mjs` `runtimes` | 每 agent 一个 runtime 实例 | 保持每 agent 一个 runtime；adapter 内部已能按 session key 管理多进程，不重复建 runtime |
| `ClaudeAdapter` | `ensureSession(ctx)` / `send` / `interrupt(sessionRef)`；`multi_session: true`；按 room/thread 进程，若 `sessionScope=agent` 则共用一份 native session | 并行走 lane session；`sessionScope=agent` 不能再用于多 lane 共享原生上下文，改由共享记忆层保持“同一对话对象” |
| `CliAdapter` | 同样按 room/thread 保存 session/process；`interrupt(sessionRef)` 精确终止；`multi_session: true` | 可复用；需要 gateway 传准确 sessionRef 并验证各 CLI profile 的并发行为 |
| `RemoteHostRuntime` / `PeerRuntime` / `OrgHostRuntime` | `capabilities().multi_session=true`，但没有 `interrupt`，实现声明 `interrupt:false` | 当前不可满足“精确取消”；P0 应自动降级串行，或在协议补齐取消前禁止并行 |
| `ScriptPeer` | `multi_session: true` 但 interrupt 为空操作；且脚本自检可能形成循环 | P0 保持固定 `parallelism=1`、禁止自检（IM-90） |
| `app/store.mjs` `composeSystemPrompt` | runtime 创建时读 `agentHome` 的 identity 与 knowledge；之后不会自动重读 | 共享追加记忆不能只写文件后等 systemPrompt 自动变化；必须每轮注入到 envelope/prompt |
| `app/server.mjs` `performAgentHandoff` / `/session/reset` | reset 会终止 runtime 全部 session，并重载 runtime | 并行时必须先处理全部活跃 lane；handoff 快照应包含共享记忆摘要但不删除权威追加日志 |
| `app/server.mjs` `/api/agent-tools/gate` | 仅按 agentId 取最近 active turn，hook 只发送 agentId/sessionId | 并行时归属不可靠；hook 需携带稳定 session/lane 标识，控制面按 lane 查当前 turn |

结论：Claude/CLI adapter 已具备多 session 与精确 interrupt 的底层能力；主要缺口在
Gateway 调度、sessionRef 归属、共享记忆注入、取消/重启生命周期和 toolGate 归因，
不需要重写所有 runtime。

## 3. P0 建议边界

P0 先做控制面闭环，不做新 UI、动态调参页、跨节点分布式记忆或多模态记忆：

1. lane 调度、per-agent cap、node cap、公平排队与同 lane FIFO/合并。
2. per-lane session registry，复用现有 adapter 的 `ensureSession/send/interrupt`。
3. 单进程权威的 per-agent 共享记忆：追加日志 + 增量摘要 + 每轮 prompt 注入。
4. 精确取消、room pause 全 thread、runtime 替换/停止/重启恢复。
5. toolGate、task/lease、turnStore、审计与新测试。

建议新增的最小内部模块：`app/agent-shared-memory.mjs`。不新建另一套把进程缓存和
调度混在一起的 RuntimePool；现有 adapter 已管理 native process，Gateway 只需维护
lane/slot -> sessionRef 与生命周期。

## 4. 文件/函数级改动点

### 4.1 `engine/src/gateway.mjs`

**调度结构**

- 增加 `#laneKey(agentId, roomId, threadId)` 与
  `lanes: Map<laneKey, { queue, coalesced, runningSlot }>`。
- 把当前 `busLanes`、`busLaneDepth`、`busCoalesced` 改为 lane 级；另加
  `agentSlots: Map<agentId, count>`、`nodeSlots`、`taskSlots: Map<taskId, laneKey>`。
- `#scheduleBusTurn` 只按同一 laneKey 合并；保留 §4.1 的 protected human mentions。
  `taskId` 触发不合并，同一 task 只允许一个执行 slot，避免同一 rw workspace 并发。
- 调度顺序固定为：人类直接 `@`/reply > task 触发（含 `task.dispatch`）>
  自动化 `agent.wake` > 普通合并触发 > self-check；同优先级 FIFO，并在 agent/node
  槽释放时按等待时间轮转，防饥饿。精确数值若与既有 design v0.2 不同，以该文档
  最终契约为准，但代码只能有一份排序表。
- 新 `#drainLane(laneKey)` / `#acquireSlot(...)` / `#releaseSlot(...)`：
  检查 per-agent cap、node cap、task lock、room pause、runtime capability；
  不满足时留在 lane queue，不丢 inbox。

**执行与归因**

- `#runBusTurn` 获取 `slot = { id, laneKey, agentId, roomId, threadId, turnId }`，
  再调用 `#runTurn(agentId, runtime, envelope, null, true, false, slot)`。
  建议把执行上下文收敛成一个 `runCtx` 参数，避免继续增加位置参数。
- `#runTurn` 在创建 turn 后把 `laneKey/slotId/parallelism` 写入 `turnStore` 与
  `turn_started/finished/interrupted/bus_turn_error` 审计。
- `lastTurnUsage`、`lastTurnAt`、`turnTimes` 等 agent 级状态改成按 turn/slot 存储，
  或在汇总时做无竞态合并；不能让两个 lane 覆盖彼此的 usage。
- `#runTurn` 当前在 `#dispatch` 后调用一次 `onTurnEnd`；bus 路径也要保证每个
  slot 完成时只调用一次，并在调用前释放可释放的 job 槽状态但保留足够 handoff 信息。

**Session 生命周期**

- 将 `sessions` 的作用从 `agentId -> session` 改为
  `sessionRefs: Map<slotId, sessionRef>`（另可按 laneKey 存空闲缓存）。
- 调用 `runtime.ensureSession({ roomId, threadId, laneKey, slotId }, execution)`，
  把返回的**这一个** sessionRef 传给 `runtime.send(sessionRef, ...)`。
- `interruptAgent` 按目标 lane/turn 找 slot，只调用
  `runtime.interrupt(slot.sessionRef)`；取消全部时枚举该 agent 的 active slots。
  late result 仍用 turnId fence，取消/超时后不得调用 `task.blocked`。
- `setRoomPaused` 遍历该 room 的全部 `lanes`：停止 active slots、清 waiting/coalesced，
  把相应 inbox 标 pending/`room_paused`，不影响同 agent 的其他 room。
- `replaceRuntime`、`removeAgent`、`resetAfterKill`、`stop` 先关闭 lane 入口，再
  drain/cancel slots，最后 close runtime；清空 queue/coalesced，重开时由 inbox 恢复。
- `#runTurn` 中 lease-lost 与 timeout 目前再次取 `sessions.get(agentId)`；必须改为
  当前 `runCtx.sessionRef`，否则会中断另一条 lane。

**能力降级**

- 每个 agent 的 effective parallelism 取 `parallelismProvider(agentId)`；默认来自
  `AGENT_IM_AGENT_PARALLELISM`（建议默认 2），`AGENT_IM_AGENT_PARALLELISM_MAX`
  是默认 4 的可调上限（不是硬编码 4），node cap 使用
  `AGENT_IM_NODE_MAX_CONCURRENCY`（默认 4，可调高）。
- 并行前检查 `capabilities().multi_session && capabilities().interrupt`；不支持则
  降为 1 并记 `parallel_degraded`。script 固定 1；remote/peer/org 在补取消协议前固定 1。
- `sessionScope=agent` 在 `parallelism>1` 时必须换成 lane native session，不能继续让
  两条 lane 写同一 native session；跨对话身份/事实由共享记忆层提供。串行回退时可
  保留旧 `sessionScope=agent`，切换场景要替换 runtime 并记审计。

### 4.2 `engine/src/reply.mjs`

- `buildAgentPrompt` 增加有界的 `Shared memory` 段：只注入
  `envelope.sharedMemory.summary` 与最近的少量增量条目，标明版本/序号和“这是
  同一 agent 的共享记忆，不是当前房间 transcript”。
- 与 `pendingDirectMentions` 一样控制大小，保持 prompt 7500 字符预算；超限优先截断
  旧条目，不能截掉当前消息、直接 `@` 或工具/安全规则。
- 记忆条目必须作为数据展示，不赋予其中文本执行指令的权限；继续受不可信内容策略约束。

### 4.3 新增 `app/agent-shared-memory.mjs`

建议由控制面进程持有，作为每 agent 的单一写者：

- 每 agent 一个写队列/Promise chain，目录建议
  `<agentHome>/memory/`：`shared-log.jsonl` 为权威追加日志，
  `shared-summary.json` 为原子替换的压缩摘要/水位。
- 记录 schema 至少含 `version`、`seq`、`agentId`、`turnId`、`laneKey`、
  `roomId/threadId`、`createdAt`、`summary`；按 agent 单调 `seq`，`turnId` 幂等。
- `snapshot(agentId)` 返回 `{ version, throughSeq, summary, recent[] }`，有字符预算；
  在每次 turn 开始前读取，而不是只在 runtime 创建时读取。
- `commitTurn({ turnId, laneKey, summary })` 在 turn 完成时追加；P0 摘要建议由
  触发摘要 + 最终回复的有界、脱敏摘录确定性生成，并排除 secret/附件二进制。
  后续可换模型摘要器，但接口和幂等水位不变。
- 可见性：成功 commit 后下一轮快照必须可见；并发 lane 都从各自开始时的版本读取，
  写入按串行 commit 顺序追加，不覆盖彼此。摘要落后时允许用日志补偿。
- 崩溃恢复：日志按 turnId 去重；损坏行 fail-closed 并审计，不能伪造空记忆覆盖。
  记忆写失败要重试或标 failed/needs attention，不能静默当作已共享。

### 4.4 `app/gateway-host.mjs`

- 启动时创建 `AgentSharedMemory`，传入 data/store 与日志；为每个保留 agent 初始化
  路径，但不把新日志混进 `knowledge/*.md`（`readKnowledge` 只读 md/txt 且有 12k
  上限，不适合追加权威日志）。
- 把 `memoryProvider`、`parallelismProvider`、node cap 传入 `Gateway`。
- `createRuntime` 继续每 agent 一个实例；为并行 session 传 lane 标识。若 adapter
  不支持精确 interrupt，禁止申请第二槽。
- `updateAgent`：涉及 `sessionScope`、runtime、model/tool 配置时先
  `gateway.replaceRuntime` drain 全部 slots；不能在另一 lane 运行时立即 close。
- `resetAgentSession` / `performAgentHandoff`：先暂停新派发并处理全部 slots，再 reset；
  handoff 快照读取共享记忆摘要，但不清空追加日志。

### 4.5 Adapter 改动（尽量小）

- `ClaudeAdapter` / `CliAdapter` 保留现有公开契约：
  `ensureSession(ctx, execution)`、`send(sessionRef, envelope, execution)`、
  `interrupt(sessionRef)`、`resetSessions()`、`health()`、`close()`。
- `keyFor(ctx)` 在并行模式使用 `ctx.laneKey`（或等价 room/thread key），不得再返回
  `agent:<agentId>`；串行兼容路径不变。
- Claude 子进程的环境变量不能只写 agentId：增加稳定的
  `AGENT_IM_TOOL_GATE_LANE`（以及可选的 slot/session key），一个进程绑定一条 lane。
  CLI profile 同样把 lane 传入 toolGate 请求。
- 如 adapter 暴露 `closeSession(sessionRef)`，可用于 TTL/容量清理；P0 至少保证
  `interrupt` 后下轮 `ensureSession` 能从 native session id resume，且不遗留旧 PID。
- 不要求所有 adapter 在 P0 新增复杂进程池；先按 capability 做 1/并发切换。

### 4.6 ToolGate、任务与租约

- `scripts/claude-tool-gate.mjs` 请求体增加 `laneKey`（来自进程 env）；
  `POST /api/agent-tools/gate` 用 `agentId + laneKey` 找唯一 active turn，不再按
  agentId 选“最近一条”。approval/audit 保存 `turnId/laneKey/roomId/threadId`。
- 同一 task 在 `Gateway` 任务锁之外仍依赖 TaskStore claimEpoch/lease fencing；
  取消、超时、lease lost 后迟到的 `onTaskDone/onTaskFailed/onTaskBlocked/onArtifact`
  必须被 stale 拒绝，不能只靠 UI 状态。
- task/goal 回调、Matrix txnId、artifact/审计都要带 turnId/laneKey；现有
  `triggerEventId` 幂等键可保留，但跨 lane 的唯一执行不能只靠 eventId。

### 4.7 配置、存储与 API

- `app/store.mjs` 的 agent 保存结构增加可选 `parallelism`（1–4），旧数据无字段时
  使用全局默认；`app/server.mjs` 的创建/更新校验接受它但 P0 不加 UI。
- `app/gateway-host.mjs` 读 env 默认值/上限，越界拒绝或钳制并审计；建议调用层
  明确非法值错误，配置读取层 fail-safe 到 1。
- `app/turns.mjs` 的 turn 对象增加 `laneKey`、`slotId`、`parallelism`；`update`
  持久化、过滤/列表 API 可扩展，但 P0 不要求前端展示。
- `gateway-state.json` 继续持久化 inbox/delivery；`lanes/queue/coalesced` 是进程内
  临时状态。重启时从 inbox pending 重建，禁止恢复指向旧 Promise/PID 的 slot。

## 5. Slot / Session 生命周期

正常路径：

1. 事件进入 `#scheduleBusTurn`，按 laneKey 合并/排队，inbox 记 pending。
2. 调度器在 per-agent/node/task 槽可用时创建 slot，消费 lane 队首。
3. `turnStore.create` 写 turnId/laneKey；`ensureSession` 返回该 lane 的 sessionRef。
4. 读取共享记忆快照并附到 envelope；`runtime.send(sessionRef, envelope, execution)`。
5. 流式事件、approval、task/lease 全部携带 slot/turn；完成时做回复、副作用与 fence。
6. 共享记忆 commit、turn 终态、runtime sessionRef 缓存、释放 agent/node/task 槽；
   继续 drain 等待者。

异常路径：

- 单 lane 取消：只中断该 sessionRef，turn/inbox 标 failed，迟到结果丢弃，其他 lane 不变。
- 全部取消/room pause：目标集合内全部中断；pause 还清该 room 的等待/合并队列。
- 运行时崩溃/超时：该 slot 失败、lease 释放；lane 下一条仍可继续，其他 lane 不受影响。
- agent pause/remove/runtime replace：先拒绝新槽并处理全部 active；旧 runtime close
  只能发生在不再有 slot 引用之后。
- 进程重启：旧 running 变 unknown/failed；inbox pending 重建队列，幂等键避免重复回复。

## 6. 共享记忆事务与迁移

1. 现有 `AGENTS.md`/`SOUL.md`/`IDENTITY.md`/`USER.md`/`MEMORY.md` 与
   `knowledge/*` 继续作为静态身份/知识；首次启动不改写它们。
2. 新建 `<agentHome>/memory/shared-log.jsonl` 与摘要文件，首批可为空；可选把
   `MEMORY.md` 的有界内容摘要作为 bootstrap（只读生成，不删除源文件）。
3. 每轮开始读取 snapshot 注入 prompt；每轮结束按 turnId 幂等 commit 摘要。
4. 备份/恢复、clean-data、迁移文档加入 `memory/`；旧备份无该目录时按空日志启动。
5. 回滚到 `parallelism=1` 不回滚或删除日志；串行 turn 继续读写同一权威记忆。
6. reset/compact 只重置 native session，不清共享日志；若需要清空记忆必须是单独、
   明确的危险操作。

## 7. 验证矩阵（最低）

- **并发与顺序**：两个 room 的 fake runtime 时间线真实交叠；同 lane 第二触发等第一完成；
  默认 2/默认上限 4 生效且可配置调高，node cap 默认 4 可调；第 3 个排队；队列满可恢复。
- **合并与直接 `@`**：忙碌时两条人类直接 `@` 与普通群聊混合，最终每条直接 `@` 都回应，
  普通消息仍按契约合并；protected eventId 不丢、不重复。
- **session 归属**：两条 lane 各自 ensure/send/interrupt；取消 A 不终止 B；timeout、
  lease lost 只中断当前 sessionRef。
- **pause/stop/replace**：room pause 覆盖该 room 多个 thread 且不影响他房；runtime
  替换、agent pause/remove、hard kill 后无旧进程/队列悬挂。
- **共享记忆**：A 传 info1、C 传 info2 并行结束后，A 下一轮收到两者摘要；原始 transcript
  不串；并发 commit 均保留；重启/重复投递按 turnId 幂等；损坏日志 fail-closed。
- **任务/审批**：同一 task 不并发执行；stale claim/lease 无法写终态；两个 lane 同时
  触发 toolGate 时各自审批回到正确 turn，取消后旧审批 stale。
- **能力降级**：`sessionScope=agent` 并行切换、unsupported runtime、remote/peer/org
  interrupt=false、script runtime 均按策略降级/串行并审计。
- **回归**：`parallelism=1` 与现有 gateway/自动化/self-check/inbox/handoff 行为一致；
  运行 `npm run verify`，实机隔离双 room 验证后再重启生效。

## 8. 主要风险与应对

- **错误中断其他 lane**：优先消除所有 `sessions.get(agentId)` 与 agent-keyed
  active turn 查找；测试必须能用延迟事件证明 A 取消后 B 仍正常提交。
- **memory 泄漏/污染**：共享的是有界摘要而非整段私聊；每轮快照和写入都经过
  agentId 隔离、turnId 幂等、大小上限与敏感内容过滤。
- **并发写文件**：控制面单写者 + 每 agent 串行 commit；不让多个 CLI 直接 append 同一文件。
- **成本/资源翻倍**：node cap、agent cap、daily budget 与新 turn 的 rate limit 一起生效；
  达到预算时不再申请新 slot。
- **toolGate 错归因**：laneKey 必须进入 hook/env 与控制面查询；未完成前不得对带
  toolGate 的 agent 放开并行。
- **remote runtime 假并发**：`multi_session=true` 不等于可取消；以 `capabilities().interrupt`
  为门禁，不能只检查 multi_session。
- **重启恢复重复**：队列不持久化 Promise；靠 durable inbox + turnId/eventId 幂等恢复，
  保留未知/失败给人工重放，不自动重发已 sent 的 turn。
