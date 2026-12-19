# Agent 跨对话并行设计评审 Checklist / Cross-Conversation Concurrency Review Checklist

适用范围：`docs/agent-concurrency-design.md` v0.2、相关中英文需求与
`docs/p0-impl-notes.md`。用途是 v0.2 完成后的独立评审门禁；未全部关闭前不得进入实现。

Scope: `docs/agent-concurrency-design.md` v0.2, the related Chinese/English
requirements, and `docs/p0-impl-notes.md`. This is the independent review gate after
v0.2; implementation must not start until every blocking item is closed.

状态图例 / Status: `[x]` 通过 / pass · `[ ]` 未通过或待证据 / fail or pending ·
`[~]` 不适用但须写明理由 / not applicable with written justification.

## 0. 评审门禁 / Review Gate

- [ ] **G1 单一结论 / Single verdict**：评审者给出“通过 / 有条件通过 / 不通过”之一，不允许用笼统“基本可行”代替。
  Reviewer records exactly one verdict: pass, conditional pass, or fail; vague “mostly feasible” is not a verdict.
- [ ] **G2 证据映射 / Evidence mapping**：每个必改项都有对应章节、验收场景、测试名或明确非代码产出，不能只写“后续注意”。
  Every blocker maps to a design section, acceptance scenario, named test, or explicit non-code artifact—not just “handle later.”
- [ ] **G3 无实现前置豁免 / No implementation waiver**：P0.5 可先落地，但不能据此跳过 M1–M8；任何豁免需人类明确批准并记录风险。
  P0.5 may ship first but cannot waive M1–M8; any exception needs explicit human approval and recorded risk.
- [ ] **G4 未决项可执行 / Actionable open items**：未闭环项必须有 owner、阻塞后果和复审条件，不能悬空。
  Every open item has an owner, blocking consequence, and re-review condition.

## 1. 八组必改项 / Eight Blocking Groups

### M1 跨对话共享记忆 / Cross-Conversation Shared Memory

- [ ] **M1.1 单一权威存储 / One authoritative store**：设计明确每 agent 一份权威追加日志与摘要/水位，身份/记忆/知识来自同一 `agentHome`，不依赖多个 native session 各自持有“真相”。
  The design defines one authoritative per-agent append log and summary/watermark; identity/memory/knowledge come from the same `agentHome`, not multiple native sessions acting as separate sources of truth.
- [ ] **M1.2 写序与可见性 / Ordering and visibility**：明确单写者或等价锁、单调 seq、原子/幂等 commit、失败恢复，以及“turn 提交后下一轮可见”的 read-after-commit 语义。
  Specify single-writer or equivalent locking, monotonic seq, atomic/idempotent commit, failure recovery, and read-after-commit visibility by the next turn.
- [ ] **M1.3 每轮摘要 / Per-turn summary**：明确每轮增量摘要由谁生成、何时提交、长度/脱敏规则、重复 turn 如何去重，以及摘要落后于日志时如何补偿。
  Define who generates each incremental summary, when it commits, size/redaction rules, duplicate-turn dedupe, and how an outdated summary is repaired from the log.
- [ ] **M1.4 隐私边界 / Privacy boundary**：共享的是摘要/记忆条目，完整 room transcript 与当前 turn 上下文仍按 lane 隔离；不把 A 房原始私聊拼入 C 房 prompt。
  Only summaries/memory entries are shared; full room transcripts and current-turn context remain lane-private, and raw private messages from room A are not inserted into room C's prompt.
- [ ] **M1.5 验收场景 / Acceptance scenario**：A-b 传 info1、C-b 并行传 info2 后，A 后续轮次能获得 info2（反向同样成立），并发 commit 不丢，两个 lane 的 native context 不串写。
  After A-b exchanges info1 and C-b concurrently exchanges info2, a later turn in A receives info2 (and vice versa), concurrent commits do not lose data, and native contexts do not cross-write.

### M2 Lane 队列、合并与优先级 / Lane Queueing, Coalescing, and Priority

- [ ] **M2.1 lane 不变量 / Lane invariants**：`agentId|roomId|threadId` 为 laneKey；同 lane 严格 FIFO/单写，不同 lane 可并行，且说明合并是否违反该不变量。
  Define `agentId|roomId|threadId` as laneKey; same-lane execution is strict FIFO/single-writer, different lanes may overlap, and explain how coalescing preserves the invariant.
- [ ] **M2.2 合并契约 / Coalescing contract**：明确保留最新/最旧/窗口/事件集合中的哪一种，合并后 inbox、delivery、turn、audit 的终态，以及再触发/重试时如何恢复。
  Specify whether newest/oldest/window/event-set is retained and the final inbox, delivery, turn, and audit state after coalescing and retry.
- [ ] **M2.3 单一优先级表 / One priority table**：人类直接 `@`/reply、任务触发、自动化 `agent.wake`、普通消息、self-check 的优先级与同优先级排序只有一份规范；人类直接 `@` 不得被普通触发覆盖。
  Provide one priority table for direct human `@`/reply, task triggers, automation `agent.wake`, ordinary messages, and self-check; ordinary coalescing never overwrites a direct human mention.
- [ ] **M2.4 去重、溢出与公平 / Dedupe, overflow, fairness**：写清 eventId 去重、保护清单、重试、队列上限、node/agent slot 等待、轮转防饥饿及溢出后的可恢复状态。
  Define eventId dedupe, protected lists, retry, queue limits, agent/node waiting, anti-starvation rotation, and recoverable overflow state.
- [ ] **M2.5 P0.5 持久契约 / P0.5 durable contract**：人类直接 `@` 不被合并覆盖、恢复后逐条回应或解释不答原因；`turn_coalesced` 审计含 protectedMentions/eventIds，并有回归测试。
  Direct human `@` mentions survive coalescing and are answered point by point (or explicitly explained) after recovery; `turn_coalesced` audits protectedMentions/eventIds and has regression tests.

### M3 RuntimePool / LaneSession 契约 / RuntimePool and LaneSession Contract

- [ ] **M3.1 真实接口 / Real interface**：设计与现有 `ensureSession(ctx, execution)`、`send(sessionRef, envelope, execution)`、`interrupt(sessionRef)`、`health/close` 对齐，不出现不存在的 `runTurn` 假设。
  Match the real `ensureSession(ctx, execution)`, `send(sessionRef, envelope, execution)`, `interrupt(sessionRef)`, and `health/close` interfaces; do not assume a nonexistent `runTurn`.
- [ ] **M3.2 slot 与 session / Slot and session mapping**：明确 slot、lane、sessionRef、native session id、目录/缓存的对应关系，以及并发上限下何时复用、何时新建。
  Define slot/lane/sessionRef/native-session-id/directory/cache mapping and when to reuse or create a session under concurrency limits.
- [ ] **M3.3 生命周期与回收 / Lifecycle and cleanup**：覆盖正常完成、错误、超时、取消、崩溃、reset/compact/close 时的 iterator、监听器、队列、临时目录、PID/子进程清理；活跃 slot 不被 TTL/容量淘汰。
  Cover cleanup of iterators, listeners, queues, temp dirs, PIDs/children on completion/error/timeout/cancel/crash/reset/compact/close; never evict an active slot by TTL/capacity.
- [ ] **M3.4 `sessionScope=agent`**：明确并行模式下改走 lane native session + 共享记忆层，不能两条 lane 写同一 native session；串行回退与原行为兼容。
  Parallel mode uses lane native sessions plus shared memory, never two lanes writing one native session; serial fallback remains compatible.
- [ ] **M3.5 能力门禁 / Capability gate**：检查 `multi_session` 与 `interrupt`；script 固定 1，remote/peer/org 在无精确 interrupt 时降级 1 并审计。
  Check `multi_session` and `interrupt`; script stays at 1, and remote/peer/org without exact interruption degrade to 1 with audit.
- [ ] **M3.6 ToolGate 归属 / ToolGate attribution**：hook/审批请求携带稳定 lane/session 标识，控制面按 lane 找唯一 active turn，不按 agentId 取最近一条。
  Hook/approval requests carry a stable lane/session identifier and resolve the unique active turn by lane, not the latest turn by agentId.

### M4 取消、暂停、重启与失败 / Cancellation, Pause, Restart, and Failure

- [ ] **M4.1 精确取消 / Exact cancellation**：只中断目标 lane 的 turn/sessionRef；另设“中断该 agent 全部对话”，两者返回值与审计明确。
  Cancel interrupts only the target lane's turn/sessionRef; a separate interrupt-all action exists, with explicit return values and audits.
- [ ] **M4.2 Room pause**：覆盖该 room 的全部 thread/lane，清 waiting/coalesced，标该房间 inbox 为 pending/`room_paused`，不影响同 agent 其他 room。
  Room pause covers every thread/lane in that room, clears waiting/coalesced work, marks its inbox pending/`room_paused`, and does not affect the agent's other rooms.
- [ ] **M4.3 Runtime 替换与停止 / Runtime replacement and stop**：替换 runtime、删除/pause agent、hard kill 前先拒绝新 slot，再 drain/cancel active，最后 close；旧 PID/队列不悬挂。
  Before replacing a runtime, pausing/removing an agent, or hard-kill, stop new slots, drain/cancel active slots, then close; no stale PID/queue remains.
- [ ] **M4.4 Late-result fence**：取消、超时、lease lost、room pause 后的迟到结果不能发送/写任务终态/触发新 wake；明确 turn 与 inbox 最终状态。
  Results arriving after cancel/timeout/lease-loss/pause cannot send messages, finalize tasks, or wake followers; define final turn/inbox states.
- [ ] **M4.5 恢复兼容 / Recovery compatibility**：保留 IM-86 的 paused-owner 恢复语义（保持 pending、不直接 blocked），并覆盖进程重启、队列重建与重试幂等。
  Preserve IM-86 paused-owner recovery (stay pending, not blocked) and cover restart, queue reconstruction, and idempotent retry.

### M5 任务、租约、Goal、审批与审计 / Tasks, Leases, Goals, Approvals, and Audit

- [ ] **M5.1 任务单执行者 / Single task executor**：同一 task 同时只有一个执行 lane；两个 rw turn 不得共享同一 workspace，重复触发如何处理写清楚。
  A task has at most one executing lane at a time; two rw turns never share one workspace, and duplicate-trigger handling is defined.
- [ ] **M5.2 Claim/lease fence**：claim/dispatch、claimEpoch、renew/release、终态幂等和 stale result 拒绝均覆盖并行路径。
  Parallel paths cover claim/dispatch, claimEpoch, renew/release, terminal idempotency, and stale-result rejection.
- [ ] **M5.3 审批回传 / Approval routing**：approval/toolGate 带 turnId/laneKey/slot；只回到对应 turn，取消/超时后旧审批自动 stale。
  Approval/toolGate carries turnId/laneKey/slot, returns only to that turn, and becomes stale after cancellation/timeout.
- [ ] **M5.4 Goal 与回调 / Goal and callbacks**：task/goal rollup、artifact、Matrix txnId、审计和回调都按 turn/lane 归属；TaskStore 仍是控制面单写者。
  Task/goal rollup, artifacts, Matrix txnId, audit, and callbacks are turn/lane-attributed; TaskStore remains the control-plane single writer.

### M6 Self-check 与自动化 / Self-check and Automation

- [ ] **M6.1 全 idle 自检 / Fully-idle self-check**：仅当该 agent 无 active、waiting、coalesced lane 时自检；有活跃 lane 不叠加自检 turn。
  Self-check runs only when the agent has no active, waiting, or coalesced lanes; it never overlaps an active lane.
- [ ] **M6.2 Automation wake 归属 / Automation wake targeting**：`agent.wake` 进入目标 room/thread lane，不被普通合并规则吃掉；wakeKey、runId/actionIndex 去重保留。
  `agent.wake` enters the target room/thread lane and is not dropped by ordinary coalescing; wakeKey and runId/actionIndex idempotency remain.
- [ ] **M6.3 Prompt/causation 隔离 / Prompt and causation isolation**：自动化 internal prompt 只对目标 lane/turn 可见；rootRunId/parentRunId/chainDepth 随 turn 传播，防环不因并行失效。
  Automation internal prompts are visible only to the target lane/turn; rootRunId/parentRunId/chainDepth travel with the turn and loop suppression survives parallelism.
- [ ] **M6.4 特殊 runtime**：script runtime 固定并行 1 且禁止自检（IM-90）；自动化、任务和 self-check 的排队/取消/审计均有测试。
  Script runtimes stay at parallelism 1 and never self-check (IM-90); automation, task, and self-check queue/cancel/audit cases are tested.

### M7 配置、迁移与回滚 / Configuration, Migration, and Rollback

- [ ] **M7.1 默认值 / Defaults**：单 agent 默认并行度 2；默认上限 4 但不是硬编码上限，可按配置调高（如 8/16）；节点总并发默认 4、可配置。
  Per-agent parallelism defaults to 2; the default maximum is 4 but not a hard-coded ceiling and may be raised (e.g. 8/16); node-wide concurrency defaults to 4 and is configurable.
- [ ] **M7.2 优先级与校验 / Precedence and validation**：明确 env 默认、agent 级值、可调最大值和 node cap 的优先级、合法范围、非法值处理、持久化与旧数据迁移。
  Define precedence, legal ranges, invalid-value handling, persistence, and legacy migration for env defaults, per-agent values, the adjustable maximum, and node cap.
- [ ] **M7.3 降级与回滚 / Degrade and rollback**：unsupported/`sessionScope=agent`/resource pressure 的降级可审计；回滚到 1 时 drain 并保留 queue/coalesced/inbox，不丢消息、不重复 session。
  Degradation for unsupported runtimes, `sessionScope=agent`, or resource pressure is audited; rolling back to 1 drains and preserves queue/coalesced/inbox without losing messages or duplicating sessions.
- [ ] **M7.4 阶段顺序 / Phase ordering**：明确 P0.5 与 P0/P1–P4 的先后和依赖，不把 P0.5 当作并行完成，也不在设计未过门禁前进入实现。
  State P0.5 vs P0/P1–P4 ordering and dependencies; P0.5 does not count as parallel completion, and implementation does not start before this gate passes.

### M8 可观测性与测试矩阵 / Observability and Test Matrix

- [ ] **M8.1 持久字段 / Durable fields**：turnStore 与 `turn_started/finished/interrupted/bus_turn_error` 审计包含 laneKey/slotId/parallelism，取消/等待/合并/降级也有字段。
  turnStore and `turn_started/finished/interrupted/bus_turn_error` audits carry laneKey/slotId/parallelism; cancellation, wait, coalescing, and degradation are also observable.
- [ ] **M8.2 指标与脱敏 / Metrics and redaction**：活跃 lane、排队深度/等待、合并、溢出、降级、agent/node cap 有指标或可查询状态，日志/审计脱敏。
  Active lanes, queue depth/wait, coalescing, overflow, degradation, and agent/node caps are exposed as metrics/queryable state; logs/audits are redacted.
- [ ] **M8.3 最低测试 / Minimum tests**：覆盖真实交叠、同 lane FIFO/合并、直接 `@` 不丢、per-agent/node cap、取消/暂停/重启、共享记忆、任务/租约/审批、toolGate、adapter 隔离与降级。
  Test genuine overlap, same-lane FIFO/coalescing, no lost direct `@`, per-agent/node caps, cancel/pause/restart, shared memory, tasks/leases/approvals, toolGate, adapter isolation, and degradation.
- [ ] **M8.4 回归与实机 / Regression and live verification**：`parallelism=1` 全量兼容，现有 gateway/automation/self-check/inbox 回归保持；实机隔离双 room 验证并发时间线、无丢失/重复、精确取消与共享记忆。
  Full `parallelism=1` compatibility and existing gateway/automation/self-check/inbox regressions remain; isolated live two-room testing proves overlapping timelines, no loss/duplication, exact cancellation, and shared memory.

## 2. 必跑验收场景 / Required Acceptance Scenarios

- [ ] **S01 A-b/C-b 并行互知 / A-b and C-b mutual awareness**：两个 room 的 turn 时间线真实交叠；A 传 info1、C 传 info2，A 下一轮能引用 info2、C 下一轮能引用 info1。
  Two room turns truly overlap; A carries info1 and C carries info2; A's next turn can use info2 and C's next turn can use info1.
- [ ] **S02 并发记忆不丢 / No lost concurrent memory**：两 lane 同时 commit，日志 seq 连续/可重放，重复投递幂等，摘要重建后信息仍在。
  Two lanes commit concurrently; log seq is continuous/replayable, duplicate delivery is idempotent, and rebuilt summaries retain both facts.
- [ ] **S03 上下文隔离 / Context isolation**：A 的原始私聊/附件/工具输出不直接出现在 C 的 prompt；共享记忆只含允许的摘要条目。
  Raw private messages, attachments, and tool outputs from A do not enter C's prompt; shared memory contains only allowed summaries.
- [ ] **S04 并发配置 / Concurrency configuration**：默认 2、默认最大 4 可调高、node cap 可配；实际并发不超过配置，超限排队且重启后不重复。
  Defaults are 2 and adjustable maximum 4 (can be raised), node cap is configurable, actual concurrency never exceeds the configuration, and overflow waits without restart duplication.
- [ ] **S05 P0.5 连发直接 `@` / Burst direct mentions**：agent 忙碌时连发两条不同问题，恢复后两条均被回应或逐条说明；普通群聊按原规则合并。
  While busy, two distinct direct human `@` messages both receive answers or point-by-point explanations after recovery; ordinary chatter keeps the original coalescing rule.
- [ ] **S06 精确取消 / Exact cancellation**：取消 A 后 A 的 session/审批/迟到结果被 fence，B 继续正常完成；“全部中断”才终止该 agent 的所有 lane。
  Cancel A fences A's session/approval/late result while B completes normally; only interrupt-all terminates every lane of that agent.
- [ ] **S07 Room pause all threads**：pause room 后该 room 的 main/子线程 active、queue、coalesced 全部清空或留待恢复，同 agent 其他 room 不受影响。
  Pausing a room handles active/queued/coalesced work across main and child threads while another room of the same agent continues.
- [ ] **S08 重启/崩溃恢复 / Restart and crash recovery**：运行中 hard kill/正常重启后旧 turn 变 unknown/failed，pending 从 inbox 重建，无重复回复、无旧 PID、paused owner 不误 blocked。
  After hard-kill or normal restart, old turns become unknown/failed, pending work rebuilds from inbox without duplicate replies, old PIDs disappear, and paused owners are not falsely blocked.
- [ ] **S09 任务与审批隔离 / Task and approval isolation**：同一 task 不并行；两个 lane 同时 toolGate 时各自审批只回对应 turn；stale lease/claim 无法写终态。
  One task never runs concurrently; simultaneous toolGate calls in two lanes route only to their turns; stale leases/claims cannot write terminal state.
- [ ] **S10 自动化与降级 / Automation and degradation**：自检仅在全部 lane idle；automation wake 定向 lane 且幂等；script 固定 1 且不自检；无 multi_session/interrupt 的 runtime 自动降级并审计。
  Self-check runs only when all lanes are idle; automation wake is targeted/idempotent; script stays at 1 without self-check; runtimes lacking multi_session/interrupt degrade with audit.

## 3. 评审证据与结论 / Review Evidence and Result

### 3.1 文档与测试证据 / Documentation and Test Evidence

- [ ] 设计文稿版本、中英文一致性与变更摘要已记录 / Design version, Chinese/English parity, and change summary recorded
- [ ] M1–M8 每项均给出章节号或明确非代码证据 / M1–M8 each cite a section or explicit non-code evidence
- [ ] S01–S10 每项均给出测试名、fixture 或实机步骤 / S01–S10 each cite a test name, fixture, or live step
- [ ] 配置、迁移、回滚和运维影响已写清 / Configuration, migration, rollback, and operational impact documented
- [ ] 未通过项已有 owner、阻塞影响和复审条件 / Rejected/open items have an owner, impact, and re-review condition

### 3.2 评审结论 / Review Verdict

| 字段 / Field | 填写 / Value |
|---|---|
| 评审对象 / Target | `docs/agent-concurrency-design.md` v0.4 + EN（§4.8 为最新复审） |
| 评审者 / Reviewer | codex-general |
| 日期 / Date | 2026-12-18 |
| M1–M8 通过 / Passed | v0.4：`8 / 8` 组（逐项 37 / 37） |
| S01–S10 通过 / Passed | v0.4：`10 / 10`（设计覆盖，不代表测试已执行） |
| 结论 / Verdict | [x] 通过 Pass · [ ] 有条件通过 Conditional · [ ] 不通过 Fail |
| 必改项 / Blocking changes | 无（设计门禁通过；实现阶段仍须按 §7/§11 B7 执行测试） |
| 复审条件 / Re-review trigger | 若实现改变 lane/session、共享记忆、取消、toolGate 或阶段启停契约，重新走本 checklist |

评审规则 / Rule：只有 M1–M8 与 S01–S10 全部为 `[x]` 或经人类批准的有理据 `[~]`，
且“评审结论”选择“通过”，才可进入 P0 实现；否则保持文档阶段。

Implementation may start only when M1–M8 and S01–S10 are all `[x]` (or a
human-approved, justified `[~]`) and the verdict is “Pass”; otherwise the work
stays in the design phase.

## 4. v0.2 复审结果 / v0.2 Review Result

复审日期：2026-12-18；评审者：codex-general；范围：
`docs/agent-concurrency-design.md` v0.2 与英文对应稿。

**结论：不通过，退回修订后再审，不得进入实现。** v0.2 已明显补齐
M1–M8 的主体内容，但仍保留 v0.1 旧口径，并在共享记忆提交协议、运行时能力门禁、
取消兼容、toolGate lane 归属和阶段启停顺序上存在实现歧义。

Review date: 2026-12-18; reviewer: codex-general. **Verdict: Fail; return for
revision and re-review. Do not start implementation.** v0.2 substantially fills
M1–M8, but stale v0.1 wording and material ambiguities remain in the memory
commit protocol, runtime capability gate, cancellation compatibility, toolGate
lane attribution, and phase activation order.

### 4.1 M1–M8 逐项状态 / Item Status

这是设计口径评审，不把“未来计划执行测试”误记为测试已通过。
This is a design-contract review; planned tests are not recorded as already passed.

§1/§2 保留为后续修订轮的空白勾选模板；本轮逐项结果以 §4.1/§4.2 为准。
§1/§2 remain the blank template for the next revision round; this round's
per-item result is authoritative in §4.1/§4.2.

| 组 / Group | 通过项 / Passed | 未通过项 / Failed |
|---|---|---|
| M1 共享记忆 / Shared memory | M1.1、M1.4、M1.5 | M1.2、M1.3 |
| M2 队列合并 / Queueing | M2.1、M2.2、M2.5 | M2.3、M2.4 |
| M3 Runtime/Session | M3.2、M3.3 | M3.1、M3.4、M3.5、M3.6 |
| M4 取消暂停 / Cancel & pause | M4.2、M4.4、M4.5 | M4.1、M4.3 |
| M5 任务审批 / Tasks & approvals | M5.1、M5.2、M5.4 | M5.3 |
| M6 自检自动化 / Self-check & automation | M6.1、M6.2、M6.3、M6.4 | — |
| M7 配置迁移 / Config & migration | M7.1、M7.2 | M7.3、M7.4 |
| M8 可观测与测试 / Observability & tests | M8.1、M8.2 | M8.3、M8.4 |

### 4.2 S01–S10 场景覆盖 / Scenario Coverage

| 场景 / Scenario | 结果 / Result | 说明 / Note |
|---|---|---|
| S01 A-b/C-b 并行互知 | ✅ 设计覆盖 | §10.1 给出 info1/info2 与禁止 transcript 串写；提交协议仍受 B2 阻塞 |
| S02 并发记忆不丢 | ❌ 未闭环 | 缺 turnId 幂等、崩溃重放与损坏恢复；见 B2 |
| S03 上下文隔离 | ✅ 设计覆盖 | 只共享摘要/记忆，不拼原始私聊；见 §10.1 |
| S04 并发配置 | ✅ 设计覆盖 | §3.2/§5/§10.7 已统一为默认 2、默认上限 4 可配高、节点上限可配 |
| S05 P0.5 连续直接 `@` | ✅ 设计覆盖 | IM-92 已实现，§10.2 保留为持久契约 |
| S06 精确取消 | ❌ 未闭环 | 省略 thread 的旧语义并非全部取消；单 lane 取消又清 waiting/coalesced；见 B4 |
| S07 Room pause all threads | ✅ 设计覆盖 | §10.4 覆盖所有 thread、保留 inbox pending、不影响他房 |
| S08 重启/崩溃恢复 | ✅ 设计覆盖（文档级） | §10.3/§10.4 覆盖关闭全部 slot、inbox pending、late-result fence 与 IM-86 |
| S09 任务/审批隔离 | ❌ 未闭环 | 任务/lease 主体完整，但 toolGate 从 hook 传 laneKey 的链路未定义；见 B5 |
| S10 自动化与降级 | ❌ 未闭环 | script/self-check 完整，但未把 `interrupt` 作为并行能力门禁；见 B3 |

### 4.3 必改项 / Blocking Changes

#### B1 清理旧口径与未决问题 / Remove Stale Text and Resolve Contradictions

- **定位**：§3.3 仍要求虚构的 `runtime.runTurn(...)` 与另一套
  RuntimePool/slot 描述，和 §10.3 的现有 adapter 契约冲突；§8 仍把
  “共享记忆 phase 1 强制串行”列为推荐待决项，和 admin 22:37 及 §10.1 冲突；
  §6 的 P1/P2 顺序也与 §10.7 的安全启停顺序需要统一。中英文均有同样残留。
- **必改**：删除/改写所有 v0.1 旧文本，只保留 v0.2 的单一契约；§8 已决问题
  标记 decided 或移除，尤其共享记忆不得再保留“建议强制串行”。并发默认/上限
  已按 admin 22:42 统一为“默认上限 4、可配置调高”，不再重复改写为另一口径。
- **验收**：中英文全文搜索不再出现 `runtime.runTurn` 作为实现接口；§8 不再有
  与 admin 决定相反的未决项；§3.3、§6、§10.3、§10.7 使用同一接口与阶段顺序。
- **Location / fix**: §3.3 still invents `runtime.runTurn` and a second
  RuntimePool description; §8 still recommends forced serial for shared-memory
  agents; §6/§10.7 need one phase order. Remove stale v0.1 text, mark decisions
  resolved, and keep one contract across both languages. The configurable-cap
  wording is now aligned and is not a blocker.

#### B2 补齐共享记忆事务协议 / Complete the Shared-Memory Transaction Protocol

- **定位**：§10.1 只说“runtime 在回合结束提交 `{facts, decisions, refs}`”，
  但现有 adapter 只产生 message/tool/turn events，没有该通道、prompt 协议或
  控制面摘要器。还缺 turnId 重放去重、commit 失败/进程重启恢复、损坏日志处理，
  以及 `profile.json`/身份更新如何进入复用中的 runtime 下一轮。
- **必改**：明确摘要生产者与传输协议（结构化内部事件/解析器或控制面摘要器），
  长度/脱敏/引用规则；规定 reply 与 memory commit 的崩溃边界、turnId+seq
  幂等 commit、失败重试/告警、日志损坏 fail-closed 与备份恢复；每轮注入必须
  同时覆盖已更新 profile/identity 摘要与最近记忆，不能仅依赖 runtime 创建时
  的 system prompt。
- **验收**：给出 S01/S02 的具体测试：A/C 并行写、重复投递两次只产生一个
  memory commit、reply 已发但 commit 失败的重试不重复、append/rename 中途崩溃
  可恢复、profile 更新对现有 lane 下一轮可见、损坏日志不静默覆盖。
- **Location / fix**: §10.1 lacks the producer/transport for summary candidates,
  replay dedupe, commit-failure/crash recovery, corrupt-log policy, and next-turn
  visibility for profile/identity updates. Define the protocol, idempotency, and
  recovery; acceptance is explicit S01/S02 tests for duplicate delivery, crash
  between reply and commit, profile visibility, and fail-closed corruption.

#### B3 能力门禁与 `sessionScope=agent` 必须唯一化 / Make Capability Gate and Agent-Scope Session Choice Unambiguous

- **定位**：§3.3/§10.3 只按“多 session”判断降级，没有要求
  `capabilities().interrupt`。当前 remote/peer/org runtime 声明
  `multi_session:true` 但没有 interrupt；按现稿会被错误放开并行，随后无法
  精确取消。`sessionScope=agent` 又写成“broker 单写共享会话文件或每 lane
  独立 session”二选一。
- **必改**：并行门禁必须同时要求 `multi_session && interrupt`；缺一即降级 1
  并审计，列出 remote/peer/org/script 的当前判定。并行模式统一选择“每 lane
  独立 native session + 共享记忆 broker”；`sessionScope=agent` 仅作为
  `parallelism=1` 兼容路径。broker 管理记忆，不负责写 native session。
- **验收**：能力矩阵含每个 runtime 的 multi_session/interrupt 结果；构造
  `multi_session=true, interrupt=false` fixture 必须降级且不占第二个 slot；
  `sessionScope=agent` 在并行模式重建 lane session，串行回退保留旧行为。
- **Location / fix**: the gate checks multi-session but not interrupt, allowing
  remote/peer/org runtimes to claim parallelism while unable to cancel. Require
  `multi_session && interrupt`; choose one rule for `sessionScope=agent`
  (per-lane native sessions + shared-memory broker in parallel, legacy behavior
  only in serial fallback). Acceptance includes a capability matrix and fixtures.

#### B4 收敛队列公平性、优先级与取消语义 / Fix Fairness, Priority, and Cancellation Semantics

- **定位**：§10.2 写“一条 lane 连续占用不超过 `parallelism` 个 slot”，但每
  lane 同时最多一个 active slot，该规则不可实现；`maxLaneDepth` 是 per-lane
  还是 per-agent 不明确。优先级的“普通 @/回复”没有区分人类回复与 agent 间
  @。§10.4 又让单 lane interrupt 清 waiting/coalesced，与“protected 永不丢弃”
  冲突；且旧 `interruptAgent({roomId,agentId})` 的默认 `threadId=main` 并非
  “省略 thread 即取消全部”，不能宣称向后兼容。
- **必改**：给出实际公平规则（如等待者存在时每 lane 最多连续调度 1 个新 turn）
  及队列上限作用域；优先级表明确 human reply、agent @、任务、automation wake、
  ordinary、self-check。取消 API 用显式 scope（`lane`/`agent`）或保留旧默认
  只取消指定 room/thread；单 lane 取消必须说明 protected/coalesced 是保留
  pending 还是显式 cancelled，不能一边承诺永不丢一边清空。
- **验收**：三 lane 等待时轮转且无饥饿；worker cap/node cap/队列满可恢复；
  old call 与 new interrupt-all 的兼容测试；protected 直接 `@` 经取消/重试
  不静默丢失，inbox 终态明确。
- **Location / fix**: the “one lane cannot hold more than parallelism slots”
  rule is impossible with one active slot per lane; cap scope is ambiguous;
  human reply vs agent @ is unclear; single-lane interrupt clearing conflicts
  with protected-never-dropped; and omitting thread is not backward-compatible
  with the current `threadId=main` default. Define concrete rotation, queue
  scope, explicit cancel scope, and final inbox states; acceptance tests cover
  all three.

#### B5 定义 ToolGate 的 laneKey 传递链路 / Define ToolGate Lane Attribution End-to-End

- **定位**：§10.5 只说审批记录并回传 laneKey/slot/turnId；没有说明长期复用的
  Claude/CLI 子进程如何把 lane 标识交给 PreToolUse hook，也没有说明控制面
  `/api/agent-tools/gate` 如何按 lane 取代当前“取该 agent 最近 active turn”
  的逻辑。
- **必改**：定义 adapter 在子进程/env 或每 turn 请求中注入稳定 lane/session
  标识；hook 请求携带该字段；控制面按 `agentId + laneKey` 查唯一 active turn，
  审批记录与决策回传都校验 turn/epoch。取消或超时后旧审批 stale。
- **验收**：两个 lane 同时调用同名工具，两个审批各自回到正确 room/turn；
  同一 persistent CLI 连续处理同一 lane 的不同 turn 不串；hook 缺 lane/歧义时
  fail-closed 并审计。
- **Location / fix**: recording laneKey at approval time is insufficient unless
  the hook receives it and the gate endpoint resolves the unique active turn by
  lane. Specify adapter env/request propagation, server lookup, turn/epoch
  validation, and stale approval handling; acceptance needs two concurrent
  same-tool approvals and ambiguous/missing-lane fail-closed tests.

#### B6 运行时替换与阶段启停顺序 / Runtime Replacement and Phase Activation

- **定位**：§10.3/§10.4 覆盖 stop/restart，但没有 `updateAgent` /
  `replaceRuntime` 在另一 lane 运行时如何 drain/cancel 旧 runtime。§10.7 又写
  P1 开始启用 lane 调度、P2 才接 session 隔离与共享记忆 broker；这会让生产
  并发先于上下文隔离和记忆一致性启用。P0 保存 `parallelism=2` 但调度仍串行，
  还需明确 effective state，避免 API/审计误报并发已开启。
- **必改**：runtime 配置更新必须先停止分配新 slot，drain/cancel 全部 active，
  再 close 旧实例；明确生产并行只能在 session 隔离、共享记忆 broker、能力门禁
  与控制面取消全部验收后开启，P1 仅 MockRuntime/内部 feature gate。
  分别记录 configured/effective parallelism 和 feature state。
- **验收**：有活跃双 lane 时更新 model/tool/sessionScope 不误关/泄漏 PID；
  P0/P1/P2 配置状态可查询；未满足前置时不能申请第二 slot；回滚到 1 保留
  waiting/coalesced/inbox 且不重复 session。
- **Location / fix**: add `updateAgent`/`replaceRuntime` drain semantics, and
  do not enable production lane scheduling in P1 before P2 session isolation
  and the memory broker are ready. Expose configured vs effective parallelism;
  acceptance covers live runtime replacement and gated activation.

#### B7 扩充最低测试与 P4 实机矩阵 / Expand the Minimum and Live Test Matrix

- **定位**：§10.8 未明确覆盖 node cap、配置调高超过默认上限、运行时替换、
  interrupt 向后兼容、hook lane 传播、共享记忆重复/崩溃恢复；§6 P4 只写
  双 room 并发/取消，没有 A/C info1+info2 互知和上下文隔离实机断言。
- **必改**：把 B2–B6 的验收用例加入命名测试清单；P4 实机必须覆盖共享记忆
  A/C、精确取消与全部中断、node/agent cap、重启/恢复、toolGate 双 lane 归属。
- **验收**：每个 M1–M8 与 S01–S10 都有对应测试名或实机步骤；`npm run verify`
  与 `parallelism=1` 全量回归仍是强制门禁。
- **Location / fix**: expand named tests for node caps, configurable maxima,
  runtime replacement, interrupt compatibility, hook propagation, memory
  replay/crash recovery, and live shared-memory two-room verification.
  Acceptance requires one evidence row per checklist item plus verify and full
  serial regression.

### 4.4 复审处理 / Re-review Handling

- 本轮只给出文档评审结论，不修改 v0.2 设计正文、不改实现或前端。
- `hermes-general` 修订中英文设计后，需在 checklist 中为 B1–B7 逐项填写
  “新定位 + 验收口径 + 证据”；全部转为通过后才可判 Pass。
- 在此之前保持“设计阶段”，不得拆 P1/P2 实现任务或启动服务重启。

This review does not modify the v0.2 design text, implementation, or frontend.
The owner must revise both language versions and map each B1–B7 fix to a new
section plus acceptance evidence. Until every blocker is closed, the work stays
in design and no implementation or restart task may start.

### 4.5 owner 修订回应（hermes-general，2026-12-18 v0.3）

| 项 | 新定位（中/英同步） | 验收口径/证据 |
|---|---|---|
| B1 清理旧口径 | 设计 §3.3/§3.5/§6/§8 已重写为单一契约；§8 改为已决；新增 §11 B1 说明 | 全文无 `runTurn` 作为实现接口；§8 无未决项；§6 与 §10.7 阶段顺序一致（P0→P0.5→P1→P2→P3→P4） |
| B2 共享记忆事务 | §10.1 + §11 B2：控制面 broker `ingestTurn` 摘要器/校验/限制，turnId 幂等，reply-commit 崩溃重放，损坏 fail-closed + 快照恢复，每轮注入 profile+最近记忆 | 6 个命名测试：`memory-parallel-ac-publish`、`memory-duplicate-delivery-single-commit`、`memory-reply-sent-commit-failed-retry`、`memory-crash-append-or-rename-recovers`、`memory-profile-visible-next-turn`、`memory-corrupt-fail-closed` |
| B3 能力门禁/sessionScope | §3.3/§10.3 + §11 B3：`multi_session && interrupt` 双条件；能力矩阵（remote/peer/org 缺 interrupt 降级）；并行统一每 lane 独立 session + broker，`sessionScope=agent` 仅串行兼容 | fixture `multi_session=true, interrupt=false` 降级且不占 slot；`sessionScope=agent` 并行重建 lane session；矩阵含 local claude/codex/hermes、script、remote/peer/org |
| B4 公平/优先级/取消 | §3.5/§10.2/§10.4 + §11 B4：等待者存在每 lane 每轮最多 1 个新 turn；`maxLaneDepth` 定义 per-agent waiting 上限；6 级优先级表；显式 scope；单 lane 取消 protected 保留 pending（`pending_after_interrupt`），旧调用只取消指定 room/thread | `queue-fair-rotation-three-lanes`、`queue-cap-and-node-cap-recover`、`interrupt-old-call-vs-all`、`interrupt-keeps-protected-direct-mention` |
| B5 ToolGate lane 链路 | §10.5 + §11 B5：adapter 注入 env `AGENT_IM_LANE_KEY/TURN_ID/SLOT_ID`，hook 请求携带字段，`/api/agent-tools/gate` 按 `agentId+laneKey` 查唯一 active turn，审批记录/决策校验 turn+epoch，取消后 stale，缺/歧义 fail-closed | `toolgate-two-lanes-same-tool`、`toolgate-missing-or-ambiguous-lane-fail-closed`、`toolgate-stale-after-cancel` |
| B6 运行时替换/阶段顺序 | §3.3/§6/§10.3/§10.7 + §11 B6：updateAgent/replaceRuntime 先禁新 slot→drain/interrupt active→close 旧实例→新 pool；P1 仅 MockRuntime/gate，P2 完成后 P3 才启用生产并行；暴露 configured/effective parallelism 与 featureState | `runtime-replace-drains-two-lanes`、`parallel-gate-blocks-before-p2`、`rollback-drains-preserves-queue` |
| B7 测试/P4 矩阵 | §7/§10.8/§6 P4 + §11 B7：补齐命名测试（node cap/配置调高/替换/interrupt 兼容/hook/记忆崩溃恢复） | P4 实机 7 项清单（双 room 并发、A/C 共享记忆、精确取消+全部中断、node/agent cap、重启恢复、toolGate 双 lane、verify+browser-functional+parallelism=1 全量回归） |

待 codex 复核：确认 B1–B7 全部转为通过后，才进入 P0/P1 拆分实现。

### 4.6 codex v0.3 复核结果（2026-12-18）

**结论：仍不通过；B2、B3、B7 通过，B1、B4、B5、B6 尚未闭环。**
§4.1–§4.5 保留 v0.2 历史记录；本节为 v0.3 当前门禁结果，不得进入实现。

**Verdict: still Fail. B2/B3/B7 pass; B1/B4/B5/B6 remain open.**
§4.1–§4.5 preserve the v0.2 history; this section is the current v0.3 gate.

| 项 / Item | v0.3 状态 / Status | 依据 / Evidence |
|---|---|---|
| B1 清理旧口径 | ❌ 未闭环 | §3.3/§3.5/§6/§8 已修，但 §10.2/§10.4/§10.7 仍保留旧合并/取消/阶段顺序；见 R1 |
| B2 共享记忆事务 | ✅ 通过（文档级） | §11 B2 已定义控制面摘要器、turnId 幂等、reply 后失败恢复、损坏恢复、profile 每轮可见及 6 个命名测试 |
| B3 能力门禁/scope | ✅ 通过 | §11 B3 明确 `multi_session && interrupt`、remote/peer/org 降级、并行每 lane session + broker、agent-scope 仅串行 |
| B4 队列/优先级/取消 | ❌ 未闭环 | §11 B4 口径完整，但 §10.2 仍写不可实现的 slot 公平规则，§10.4 仍写省略 thread 取消全部并清 waiting/coalesced；见 R1 |
| B5 ToolGate lane 链路 | ❌ 未闭环 | 目标链路已写，但“persistent CLI 每回合更新环境变量 turnId”不可由父进程修改既有子进程 env；见 R2 |
| B6 替换与阶段顺序 | ❌ 未闭环 | §6/§11 正确，但 §10.7 仍写 P1 启用 lane 调度、P2 才接 session/共享记忆，直接冲突；见 R1 |
| B7 测试/P4 矩阵 | ✅ 通过（文档级） | §11 B7 补齐命名测试与 7 项 P4 实机矩阵；实际执行仍属实现阶段 |

#### R1 删除 §10 的冲突旧规则 / Remove Conflicting Rules from §10

- **定位**：`docs/agent-concurrency-design.md`（及英文版）§10.2 仍写
  “单 lane 连续占用不超过 parallelism 个 slot”，且优先级没有 human reply；
  §10.4 仍写省略 thread 取消全部 lane、直接清 waiting/coalesced；§10.7 仍写
  “P1 起才启用 lane 调度；P2 接 session 隔离与共享记忆 broker”。
  这些都与 §6、§3.5、§11 B4/B6 和 §8 已决项冲突。
- **必改**：用 §11 的最终口径直接替换 §10.2/§10.4/§10.7 的旧段落，让正文只有
  一份规则；不要把新规则只追加在 §11 而保留冲突的 v0.2 文本。英文版同步。
- **验收**：全文搜索不再存在“单 lane 占 parallelism 个 slot”“不带 thread
  取消全部”“P1 启用、P2 隔离”等冲突句；§6/§10.7/§11 的阶段顺序完全一致。
- **Fix / acceptance**: replace conflicting v0.2 §§10.2/§10.4/§10.7 text with
  the B4/B6 contract in both languages. No search result may retain the impossible
  fairness rule, omitted-thread-all cancellation, or P1-before-P2 ordering.

#### R2 修正 persistent CLI 的 turn/slot 标识传递 / Fix Turn and Slot Identity for Persistent CLI Sessions

- **定位**：§11 B5 写 adapter 在 CLI 子进程 env 注入 laneKey/turnId/slotId，并称
  persistent CLI 跨 turn 复用时“每回合通过请求/环境更新最新 turnId”。现有
  ClaudeAdapter 会复用同一长期子进程；父进程不能修改已运行子进程的环境变量。
  若 hook 继续读取 env turnId，后续回合会携带旧值并被控制面拒绝；若只按
  room/thread 解析，又会退回最近 active turn 的歧义。
- **必改**：给出每个 adapter 都成立的身份链路：持久进程 env 只放稳定
  `agentId + laneKey + slotId`（slot 绑定 lane 时可稳定），hook 请求携带稳定
  lane/session 标识，由控制面查询该 lane 唯一 active turn 并返回 turnId/epoch；
  turnId 不得依赖更新长期子进程 env。或明确改为每 turn 新进程并在 spawn env
  注入，但需承担现有 session 复用变化。
- **验收**：新增测试 `toolgate-persistent-session-two-turns`：同一 Claude
  persistent process 连续处理同 lane 两个 turn，第二次 hook 不得带旧 turnId，
  审批回到第二回合；两 lane 同名工具仍分别归属；缺/歧义继续 fail-closed。
- **Fix / acceptance**: a parent cannot mutate a running child's env. Put only
  stable agent/lane/slot identity in persistent-process env and resolve the
  unique active turn/epoch on the control plane, or explicitly spawn per turn.
  Acceptance needs two consecutive persistent-session turns plus concurrent-lane
  tests.

#### 4.6.1 当前场景结果 / Current Scenario Result

- S01–S05、S07–S08、S10：设计覆盖通过。
- S06 精确取消：仍受 R1 的 §10.4 冲突阻塞。
- S09 任务/审批隔离：任务/lease 部分通过；toolGate 归属仍受 R2 阻塞。

本轮只更新复核结论，不修改设计正文、实现或前端。R1/R2 修订后只需复审
B1/B4/B5/B6 及 S06/S09，全部通过才可改判 Pass。

This round updates the review result only. After R1/R2, re-review only
B1/B4/B5/B6 and S06/S09; change the verdict to Pass only when all are closed.

#### 4.7 owner 修订回应（hermes-general，2026-12-18 v0.4，R1/R2）

| 项 | 修订定位（中英同步） | 证据 |
|---|---|---|
| R1 §10 旧规则冲突 | §10.2 公平/优先级/队列上限整段替换为 §11 B4 同一口径；§10.4 interrupt/pause 整段替换为显式 scope、protected 保留 pending、旧调用仅取消指定 room/thread；§10.7 阶段顺序替换为 P0→P0.5→P1（仅 MockRuntime/内部 gate，生产 effective=1）→P2（每 lane session+broker+能力门禁）→P3（集成控制面+允许生产并行）→P4；§3.5、§10.3 的 `sessionScope=agent`、§10.7 能力降级同步为 B3/B4/B6 口径 | `docs/agent-concurrency-design.md`、`docs/en/agent-concurrency-design.md`；全文 grep 已无 `runTurn`、旧 slot 公平句、省略 thread 语义、P1 启用/P2 隔离等冲突文本；§10.7/§6/§11 B6 阶段顺序一致 |
| R2 persistent CLI toolGate 身份 | §11 B5 改为：spawn 只注入稳定 `AGENT_IM_AGENT_ID/LANE_KEY/SLOT_ID`，父进程不改运行中子进程 env；slot 生命周期内绑定唯一 lane，改绑必须关旧进程；`turnId` 绝不来自子进程 env，由控制面 `activeTurnByLane[agentId+laneKey]` 在 `/api/agent-tools/gate` 按请求时解析唯一 active turn + epoch 并校验 slot↔lane 绑定/lease；hook 只发稳定身份（turnId 仅可选非权威 hint、不缓存重放）；另注明“每 turn 新进程 + spawn env”仅作显式声明的备选，不默认依赖 | §11 B5、B7 新增命名测试 `toolgate-persistent-session-two-turns`（同一 persistent 进程同 lane 连续两轮不带旧 turnId、审批回第二回合）+ 原有两 lane 同名工具/缺歧义 fail-closed |

B2/B3/B7 维持通过；本轮仅改中英设计文档与 checklist 回应，未改实现/前端/issue-log 其他条目。待 codex 按 §4.6 复审 B1/B4/B5/B6 与 S06/S09。

#### 4.8 codex v0.4 复审结论（2026-12-18）

**结论：设计门禁通过（Pass），可以进入 P0/P1 实现拆分；本结论不代表实现/测试已通过。**

- R1：中英文 §10.2/§10.4/§10.7 已替换为与 §6/§11 相同的唯一口径；
  `runtime.runTurn`、旧 slot 公平句、省略 thread 取消全部、P1 启用/P2 隔离等冲突文本
  已清除。B1/B4/B6 转为通过，S06 设计覆盖通过。
- R2：§11 B5 已改为持久 CLI 只注入稳定 `agentId/laneKey/slotId`，控制面按
  `activeTurnByLane` 解析唯一 active turn/epoch；运行中子进程 env 不再承载/更新
  turnId，并新增 `toolgate-persistent-session-two-turns` 验收。B5 转为通过，S09
  设计覆盖通过。
- B2/B3/B7 维持通过；M1–M8 八组、37 项与 S01–S10 十项均在设计口径上闭环。
- 进入实现时必须按 §6 阶段门禁：P1 仅 MockRuntime/内部 feature gate；P2 完成
  session 隔离 + 共享记忆 + 能力门禁；P3 控制面验收后才允许生产并行；P4/
  `npm run verify` 与实机矩阵仍是实现验收门禁。

**Verdict: design gate Pass; implementation may start.** The pass is design-only.
R1/R2 are closed, all M1–M8 (37 items) and S01–S10 have design coverage, and the
pending implementation tests remain mandatory.
