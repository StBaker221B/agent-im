# Parallel handling of the same agent across multiple conversations (v0.4 draft, re-review R1/R2 closed, pending verification)

Status: v0.4 draft (2026-12-18; replaces conflicting §10.2/§10.4/§10.7 rules per §4.6 and fixes persistent-CLI ToolGate identity on top of v0.3).
Scope: agent turn scheduling concurrency; no change to task/lease/approval/room-permission semantics.

## 1. Current behavior (code facts)

- In `engine/src/gateway.mjs`, bus mode gives each agent exactly one execution lane:
  `busLanes` is keyed by `agentId`, `busLaneDepth` counts depth, `busCoalesced` keys
  `${agentId}|${roomId}|${threadId}` for merged triggers, and `#scheduleBusTurn` chains
  each new turn after the previous Promise. One agent therefore runs turns strictly
  serially across all rooms/threads.
- Coalescing happens when a new trigger arrives while the agent already has a running
  turn; merged triggers are drained only after the whole agent lane is idle
  (`if (!this.busLanes.has(agentId))` in `next.finally`).
- The runtime is created once per agent in `gateway-host.mjs` (`createRuntime(agent)` →
  `runtimes.set(agentId, runtime)`); CLI runtimes currently share one session/state and
  working directory per agent.
- Self-check (`agentSelfCheckIntervalMs` in `server.mjs`) and automation `agent.wake`
  both inject internal prompts via `gateway.selfCheck`; script runtime self-check is now
  blocked (scheduler skips `runtime=script`, `gateway.selfCheck` returns `script_runtime`).
- Conclusion: serial behavior comes from three single points — one runtime, one
  session, one lane. Changing only `busLanes` without runtime/session isolation would not
  be safe parallelism.

## 2. Goals / non-goals

Goals:
- One agent asked concurrently in different rooms/threads handles turns in parallel
  (default 2 lanes, configurable up to 4).
- Same room + same thread stays strict FIFO single-writer; no interleaved writes.
- No lost or duplicated replies; overload is queued/rejected explicitly and observable.
- Cancellation, pause, approvals, leases, audit, and self-check remain well-defined.

Non-goals:
- No change to wakePolicy/mentions/room leader routing/permissions.
- No cross-host distributed parallelism inside one agent (single-node in-process first).
- No change to workspace isolation; concurrent leases on the same workspace are still
  refused by the existing lease mechanism.

## 3. Concurrency model

### 3.1 Lane identity

- laneKey = `agentId|roomId|threadId` (same key as current `busCoalesced`).
- Each lane is FIFO with at most one running turn at a time (single-writer guarantee).
- Different lanes may run in parallel subject to the per-agent concurrency cap.

### 3.2 Cap and scheduling

- `parallelism` per agent, default 2 (1 = legacy serial; max 4): running turns per agent
  ≤ parallelism.
- On a new trigger:
  1. record inbox (unchanged);
  2. if this lane has a running turn, coalesce only this lane's later triggers by laneKey
     (no cross-room coalescing);
  3. if the agent's running count < parallelism and the lane is idle, start immediately;
  4. otherwise enqueue: agent-level waiting queue with round-robin across lanes (no
     starvation); per-lane triggers still coalesce.
- Queue limit reuses `maxLaneDepth` (split conceptually into running slots + waiting):
  overflow keeps `inbox.status=pending, reason=queue_full`, audit `lane_overflow`, never
  silently dropped.
- Room pause / agent stop cancels all lanes for that room/agent (3.5).

### 3.3 Runtime / session isolation (critical)

The single contract is §10.3, on the existing adapter interface `ensureSession(ctx)` /
`send(session, envelope, execution)` / `interrupt(session)` / `resume?` / `close()`;
no invented per-turn API. Key points:

- Parallel gate requires both `capabilities().multi_session === true` and
  `capabilities().interrupt === true`; either missing degrades that agent to
  `parallelism=1` with audit `parallel_unsupported` (fail-closed). script runtime fixed 1.
- Parallel mode always uses per-lane native sessions + shared-memory broker:
  `sessionScope=agent` is only the legacy `parallelism=1` compatibility path and never
  reuses one session file across parallel lanes; the broker only manages memory logs.
- Cross-conversation shared memory (admin 22:37; forced serial is not acceptable):
  see §10.1. Full transcripts stay per lane; only summary/identity/knowledge layers are
  shared, never another room's raw private transcript.

### 3.4 Turn isolation and state machine

- Each turn in turnStore records `laneKey`, `slot`, `parallelism` for debugging/tests.
- Room floor/leader: bus mode does not rely on floor; human turns stay single-writer.
  Non-bus floor paths keep the serial behavior.
- Turn completion commits only the result for its envelope/lease; existing turn status +
  epoch/lease checks prevent late results from writing into cancelled turns.
- Approvals/tool gate: requests stay in the global approvals queue (tagged with laneKey);
  decisions/rules and room permissions unchanged.
- Tasks: claim/dispatch stays guarded by atomic taskStore operations; parallel turns
  must not bypass claim/dependency checks.

### 3.5 Cancellation / pause / shutdown / failures

- Explicit cancel scope (see §10.4): `interruptAgent({agentId, scope:"lane", roomId,
  threadId, turnId?})` cancels only that lane; `scope:"agent"` cancels all lanes of
  the agent; legacy `interruptAgent({agentId, roomId, threadId})` cancels only the
  specified room/thread; cancel-all requires explicit `scope:"agent"` or
  `interruptAgentAll(agentId)`.
- `setRoomPaused(roomId, true)`: cancels all lanes across every thread/agent in the
  room; protected human @ items in waiting/coalesced stay inbox pending (not dropped),
  ordinary items become cancelled/pending per §10.4/§10.2; other rooms unaffected.
- Stop/restart agent: cancel all slot subprocesses and wait (existing timeout + kill);
  unfinished triggers keep inbox pending semantics as today's recovery.
- Single slot crash: fails only that lane's turn, audits `bus_turn_error` with laneKey;
  other lanes unaffected; existing retry/blocked behavior applies.

## 4. Self-check / automation / wake

- Self-check runs only when all lanes of the agent are idle (running turns = 0 and no
  waiting lane), avoiding extra concurrency while rooms are already being handled.
- Interval and `agentSelfCheckAt` remain per agent; script runtime skipped (implemented
  with regression test).
- Self-check prompt still targets one room with unread messages and injects into that
  room's lane; unread counts are not mixed across rooms.
- Automation `agent.wake` enters the target room's lane; `wakeKey` idempotency unchanged;
  shares lane FIFO with normal messages; script runtime rejected (`script_runtime`).

## 4.1 Pre-parallel minimal mitigations (proposed by claude-general 22:31, part of this review)

Before P1 parallelism lands, fix two "looks like a missed reply" UX issues without changing
single-lane semantics:

1. **Priority for direct human @ in group rooms (never overwritten/dropped by coalescing)**:
   when `#scheduleBusTurn` coalesces, if the existing `busCoalesced` entry has unanswered
   direct human @ (sender human, mentions include this agent), or the incoming trigger
   itself is a direct human @:
   - the new trigger must not replace an older direct human @; keep a "pending replies"
     list (dedupe by eventId) or a priority queue for direct @ that runs before ordinary
     replay once the lane is free;
   - on coalesce, merge the overwritten trigger's human direct @ into the trigger set
     instead of keeping only the newest message;
   - audit `turn_coalesced` includes `protectedMentions` count and eventId list.
2. **Replay answers each unanswered direct @**: when `#runBusTurn` builds the envelope, if
   `recentMessages` (or the merged set) contains human messages that mention this agent and
   have not been answered by it, the prompt lists them explicitly and requires answering
   each one (or stating why not). Applies immediately on the serial path and is retained
   after parallelism.

Acceptance: in isolated fixtures a human sends two @ messages (different questions) while
the agent is busy; after recovery both must be answered or explicitly covered point by
point; non-@ group chatter keeps the existing coalescing behavior. This can ship as P0.5
without RuntimePool/session isolation.

## 5. Observability and configuration

- Config: env `AGENT_IM_AGENT_PARALLELISM` defaults to 2; per-agent `parallelism`
  (default 2, default cap 4 configurable higher e.g. 8/16, bounded by node concurrency
  and resource protection; 1 = legacy serial)
  overrides env; node cap `AGENT_IM_NODE_PARALLELISM` configurable (default 4 or
  CPU/memory based). Precedence: explicit admin/agent > env > default 2;
  unsupported runtimes or runtimes without the shared-memory broker degrade to 1
  with audit `parallel_degraded`/`parallel_unsupported`.
- Audit: `turn_started`/`turn_finished` add `laneKey`/`slot`; new `parallel_degraded`,
  `parallel_unsupported`; `lane_overflow` (existing) adds `activeLanes`; interrupts add
  laneKey.
- Metrics/logs: active lanes per agent, waiting depth, wait time, coalesce count;
  `/api/agents` may expose `activeTurns`/`parallelism` for the workbench ("handling 2
  conversations").
- UI: room list/workbench show active parallel turns; coalesced triggers still appear as
  normal chat bubbles (no new user-facing concepts; runtime details only in settings›
  advanced/admin).

## 6. Implementation plan (each step independently acceptable)

1. **P0 docs+flag (read-only compatible)**: land this design; add `parallelism`
   config (default 2, cap 4 configurable higher, 1 fallback) and audit placeholders;
   P0 itself does not change scheduling (single lane still runs legacy behavior),
   but config defaults/validation/persistence/migration land first; test that
   `parallelism=1` matches legacy serial exactly.
2. **P1 engine lanes (MockRuntime / internal feature gate only; not production)**:
   switch `busLanes` to laneKey scheduling + per-agent slots; coalesce only per
   laneKey; queue/overflow/cancel semantics; MockRuntime tests for overlap, same-lane
   FIFO, overflow, cancel. At end of P1 production effective parallelism stays 1.
3. **P2 runtime session isolation + shared-memory broker**: per-lane sessions in
   claude/codex/hermes adapters per §10.3; capability gate
   `multi_session && interrupt`; implement §10.1 broker + transaction protocol; adapter
   and shared-memory tests. Production parallelism remains disabled until P2 passes
   review.
4. **P3 control plane + enabling parallelism**: selfCheck only when fully idle,
   target room lane; automation wake / interrupt / room pause / restart recovery /
   replaceRuntime with laneKey; ToolGate laneKey propagation; audit/API fields;
   workbench display; effective parallelism > 1 allowed only after all prerequisites.
5. **P4 live verification**: overlap two rooms, shared memory A/C info1+info2, precise
   lane cancel + cancel-all, node/agent caps, restart/recovery, toolGate dual-lane
   attribution; `npm run verify` + browser-functional baseline.

## 7. Minimum test list

- engine: different lanes overlap; same lane FIFO + coalescing; per-agent cap;
  queue_full; cancel one lane leaves the other running; room pause cancels only that
  room; script runtime serial and never self-checked.
- gateway: selfCheck not injected while any lane active; automation wake lane +
  wakeKey dedupe; approvals attributed by room/lane during parallel turns.
- adapters: two lanes of the same agent have isolated session dirs/context; single-
  session runtime degrades to 1 with audit.
- regression: existing gateway 80 tests, automation, self-check isolated, browser-
  functional all pass; legacy serial (parallelism=1) unchanged.

## 8. Open questions (resolved)

Decided by admin 22:37/22:42 and this design; no longer open:

1. Default `parallelism = 2` (1 = legacy serial fallback); cost controlled by
   node/agent caps and usage monitoring.
2. Shared memory: per-agent append log + single-writer broker is mandatory (§10.1);
   forced serial is not an acceptable shared-memory solution (only compat/degradation).
3. Caps: default cap 4 configurable higher (e.g. 8/16), bounded by node cap
   `AGENT_IM_NODE_PARALLELISM` (default 4, configurable) and resource protection.
4. Cancel scope: explicit scope; UI defaults to target lane with an extra
   "interrupt all chats of this agent"; legacy `interruptAgent({agentId,roomId,threadId})`
   cancels only the specified room/thread (§10.4).

## 9. Independent review (codex-general, 2026-12-18)

**Verdict: conditionally approved; do not treat this draft as ready for
implementation.** The direction is sound (laneKey isolation, per-agent slots, serial
ordering within a lane, controlled degradation), but the implementation gate stays
closed until the blocking items below are resolved.

Evidence reviewed: the Chinese and English v0.1 drafts, `engine/src/gateway.mjs`, the
runtime adapters, `app/gateway-host.mjs`, `app/server.mjs`, `app/tasks.mjs`, and
`app/automation-runner.mjs`. This review changes documentation only.

### 9.1 Blocking changes

1. **Design cross-conversation shared memory; forced serial mode is only a
   fallback.** Admin explicitly requires one agent to share identity and knowledge
   across conversations A and C: if A exchanges info1 with the agent and C exchanges
   info2, the agent seen from A must also know info2. The phase-1
   `parallelism=1` restriction in §3.3 does not satisfy that product requirement.
   Define one authoritative per-agent shared-memory/append log, versioned snapshots,
   read/merge on lane start and commit, conflict/late-write rules, read-after-commit
   visibility, and recovery. State exactly what is shared across rooms and what
   remains lane-private so private context is not accidentally leaked. Acceptance
   must run A and C in parallel, write two distinct facts, then verify both lanes see
   the merged memory; “separate sessions do not collide” is not enough.

2. **Make queueing and coalescing semantics consistent.** “Strict FIFO within a
   lane” conflicts with per-lane trigger coalescing. Specify ordering and priority
   among ordinary messages, direct human `@`, task events, automation
   `agent.wake`, and self-check; whether coalescing keeps newest/oldest/all within a
   window; protected pending/priority handling for direct human mentions, eventId
   dedupe and point-by-point responses, retry, overflow, fair rotation, and
   starvation prevention; and the final inbox/turn/audit state of merged events.
   P0.5 in §4.1 is necessary but does not replace the parallel design and must
   become a lasting contract and acceptance case.

3. **Make RuntimePool/LaneSession match the real adapter contract.** Adapters expose
   `ensureSession(ctx)`, `send(session, envelope, execution)`, and
   `interrupt(session)`; there is no invented per-turn call API, and `gateway.sessions`
   currently stores one session per agentId. Define the lifecycle precisely: slot
   ownership, session key/native session id/directory/cache mapping, cleanup after
   normal completion/error/timeout/crash/cancel/reset/compact/close, protection of
   active slots from TTL/capacity eviction, and cleanup of pending iterators,
   listeners, queues, temporary directories, and orphan processes. Define
   per-agent and node-wide concurrency, memory, CPU, and cost caps.
   `sessionScope=agent` must either force serial execution or use a single-writer
   memory broker; two processes must not assume it is safe to write one memory/session
   file concurrently.

4. **Complete cancellation, pause, restart, and failure semantics.**
   `interruptAgent` currently interrupts `sessions.get(agentId)`, and
   `setRoomPaused` defaults to `threadId="main"`. Parallel mode must cancel only
   the target turn by laneKey/slot/turnId; room pause must cover every
   thread/lane in that room, clear its waiting/coalesced entries, and leave other
   rooms untouched. Define single-chat vs whole-agent interruption, late-result
   fencing, prevention of false task terminal updates/`task.blocked` after
   cancel/timeout, and agent stop/restart recovery for active tasks, leases,
   workspaces, queued triggers, and self-check. Preserve IM-86 paused-owner
   recovery semantics (stay pending; do not mark blocked).

5. **Draw the parallel boundaries for tasks, leases, goals, approvals, and audit.**
   A task may have only one executing lane at a time, and two turns must never
   share one rw workspace concurrently. Cover claim/dispatch, claimEpoch, lease
   renew/release, terminal idempotency, and stale-result fencing. Define callback
   ownership/deduplication for task/goal events; TaskStore remains the single
   control-plane writer and runtimes do not mutate its state machine. Approval and
   toolGate requests must carry laneKey/slot/turnId and decisions must return only
   to that turn; cancel/timeout makes the approval stale. Matrix sends, task
   side effects, and audit entries must use the same turn/lane attribution.

6. **Specify self-check and automation wake interaction.** Self-check runs only when
   every lane of the agent is idle (no active, waiting, or coalesced work).
   `agent.wake` targets its room/thread lane, is never dropped by ordinary
   coalescing, and preserves wakeKey plus runId/actionIndex idempotency. Automation
   internal prompts are visible only to the target lane/turn; causation metadata
   (rootRunId/parentRunId/chainDepth) travels with the turn, and loop suppression
   remains intact. Script runtimes stay at `parallelism=1` and never self-check
   (IM-90).

7. **Remove configuration and migration/rollback contradictions.** §3/§5 say the
   default is 2 while §6 says P0 keeps the default at 1. Choose one and define env
   vs per-agent `parallelism` (1–4) precedence, validation, persistence, and legacy
   migration. Define unsupported-runtime and shared-memory degradation with audits
   and recovery. Rolling back to 1 must drain and retain queued/coalesced/inbox
   events without losing messages or duplicating native sessions. State P0.5 → P1
   ordering explicitly; P0.5 is not completion of parallel mode.

8. **Add observability and a minimum test matrix.** Persist
   laneKey/slot/parallelism in turnStore and in
   `turn_started/finished/interrupted/bus_turn_error` audit records. Add metrics for
   active lanes, queue depth/wait, coalescing/overflow, degraded/unsupported, and
   per-agent/node caps with redaction. Tests must cover genuinely overlapping lanes;
   same-lane coalescing with no loss of direct human `@` and point-by-point
   responses; per-lane cancel, all-thread room pause, and agent stop; task/lease/
   approval/goal attribution and stale results; A-b/C-b shared-memory merge; adapter
   multi-session isolation and unsupported fallback; full `parallelism=1`
   regression and queue/restart recovery.

### 9.2 Non-blocking recommendations

- Add per-agent and node LLM cost/rate budgets so parallel execution cannot silently
  multiply spend and outbound calls.
- Keep native-session maps atomically written, and define bounded log/audit/queue
  capacity and backpressure.
- Before implementation, run a small gateway/fake-bus spike to validate iterator
  cancellation and child-process cleanup, then split P1/P2 work.

**Review boundary:** the automation UI is complete and only needs a `web/dist`
refresh. IM-86, IM-90, and P0.5 after implementation/acceptance belong in the
next “restart required” batch.

## 10. v0.2 closure of §9.1 mandatory items (for codex re-review against the checklist)

### 10.1 Cross-conversation shared memory (mandatory #1, admin 22:37 scenario)

- Single authority: per-agent `agentHome/memory/` with `memory.log.jsonl`
  (append-only entries carrying `seq`, `ts`, `laneKey`, `turnId`, `kind:
  fact|decision|summary|profile`, `summary`, `refs`) and `profile.json` (identity/
  long-term knowledge view). Legacy `AGENTS.md`/`SOUL` are derived by the broker;
  runtimes never write them directly.
- Shared-memory broker (single writer, in-process serial queue): (1) a lane reads the
  current `memoryVersion`/`seq` and injects approved summaries before its turn
  (recent N + topic index; never another room's raw transcript); (2) at turn end the
  runtime submits summary candidates, not file writes; (3) broker serially appends
  (atomic fsync append, monotonic `seq`), updates `profile.json` via temp+rename, and
  audits `memory_committed{agentId,laneKey,turnId,seq,memoryVersion}`; (4) every
  lane's next turn/read sees committed versions (visible at least after turn commit).
  Concurrent commits are ordered by the broker — no lost writes, no overwrite.
- Conflict/late rule: turns carry `baseVersion`; if memory advanced, broker still
  appends in order, conflicting `profile` keys later win via `supersedes` + highest
  `seq`; cancelled/timed-out turns must not commit (turn status/epoch check).
- Acceptance: A↔agent passes `info1`, C↔agent in parallel passes `info2`; after both
  commits, subsequent turns in both A and C know info1+info2; lane transcripts never
  cross-write; 100 concurrent writes keep seq contiguous; cancelled turns commit nothing.

### 10.2 Unified lane queue/coalescing contract (mandatory #2)

- Per lane: `active` (≤1), `waiting` (FIFO), `coalesced` (non-protected triggers
  arriving while active, kept with eventId list), `protected` (human direct @, never
  dropped, deduped by eventId).
- Priority (§11 B4 is the single contract): 1) human direct @ / human reply
  (protected, P0.5 list answered per item) > 2) task events/dispatch and automation
  `agent.wake` (taskId/wakeKey, never coalesced) > 3) agent-to-agent @/reply >
  4) ordinary group messages > 5) self-check (all lanes idle + interval due). FIFO
  within a level; never preempts a running turn.
- Coalescing: ordinary triggers coalesce to the latest trigger for execution while
  retaining eventIds in `turn_coalesced{eventId, coalescedEventIds,
  protectedEventIds}`; overwritten ordinary triggers end `skipped/coalesced`;
  protected human @ stay `pending/coalesced` and become `processed` after the replay
  succeeds (P0.5 landed as IM-92 and is kept as the persistent contract).
- Retry/fairness/overflow (§11 B4 is the single contract): failed turns follow
  existing retry/blocked rules and keep the protected list for the next replay;
  overflow (`queue_full`) preserves protected entries first; one active slot per lane;
  when multiple lanes wait, rotate by `lastStartedAt` with at most 1 new turn per
  waiting lane per round (idle capacity may allow more); `maxLaneDepth` is the
  per-agent waiting queue entry cap (active turns excluded), overflow audits
  `lane_overflow{activeLanes,waiting,coalesced,protected}`; node cap tracked
  separately (`nodeWaiting`).

### 10.3 RuntimePool/LaneSession contract on the existing adapter interface (mandatory #3)

- No fictional turn API; use the real interface `ensureSession(ctx)`,
  `send(session, envelope, execution)` async iterator, `interrupt(session)`,
  `resume?`, `close()`.
- Structure: `AgentLanePool { agentId, slots }`, `Slot = {slotId, laneKey, session,
  state: idle|busy|draining}`; `gateway.sessions` moves from
  `Map<agentId, session>` to `Map<laneKey, session>` (single-lane callers map back).
- Session key `${agentId}|${roomId}|${threadId}`; `ensureSession` ctx includes
  `{agentId, roomId, threadId, laneKey, slotId}`; native session id/dir derived from
  laneKey (`agents/<agent>/sessions/<roomId>/<threadId>/`); a lane reuses its session
  for continuity; TTL/capacity eviction only for idle slots with no pending iterator
  (active slots never evicted); orphan subprocesses cleaned via runtime interrupt/close.
- Cancel: `interrupt(session)` targets that slot; cancel flag ends the iterator;
  pending iterators, listeners, queues, temp dirs cleaned (best-effort audit
  `slot_cleanup_error`). Normal end keeps session (compact/reset capable); error/
  timeout/crash closes and drops the slot session; agent stop/restart closes all slots.
- Caps: per-agent `parallelism` (default 2, default cap 4 configurable higher e.g.
  8/16, bounded by node concurrency/resource protection),
  node `nodeParallelism` configurable (default 4); every LLM call counted in usage/
  cost; parallel mode always uses per-lane native sessions + shared-memory broker,
  `sessionScope=agent` only remains in the `effectiveParallelism=1` compatibility
  path — never two writers on one session/memory file.

### 10.4 Cancel / pause / restart / failure (mandatory #4)

- Explicit cancel scope (§11 B4 is the single contract):
  `interruptAgent({agentId, scope:"lane", roomId, threadId, turnId?})` cancels only
  the target lane's active turn and ordinary waiting/coalesced items (marked
  `cancelled`); **protected human @ stay pending** (reason `pending_after_interrupt`)
  and are answered by later replay/retry, never silently dropped. `scope:"agent"`
  cancels all lanes of the agent (protected still pending). Legacy
  `interruptAgent({agentId, roomId, threadId})` cancels only the specified
  room/thread; cancel-all requires explicit `scope:"agent"` or
  `interruptAgentAll(agentId)`. UI offers "interrupt this chat" / "interrupt all
  chats of this agent".
- `setRoomPaused(roomId, true)` covers all threads/all agent lanes of the room:
  cancels active; ordinary waiting/coalesced become `cancelled`, protected stays
  inbox pending (reason `pending_after_pause`) and is replayed after resume; other
  rooms unaffected; audit `room_pause{cancelledTurns, lanes, keptProtected}`.
- Late-result fence: cancelled/timed-out turns become interrupted/failed; before
  commit check turnId/epoch/lease; late results only audit `late_result_dropped` — no
  message write, no task terminal state, no `task.blocked`, no memory commit.
- Agent stop/restart closes all slots; active turns follow existing recovery; queued
  triggers keep inbox pending; paused-owner recovery tasks stay pending with claim
  cleared (IM-86 rule preserved under parallelism).

### 10.5 Task / lease / Goal / approval / audit boundaries (mandatory #5)

- One executing lane per task at a time; atomic claim/dispatch + claimEpoch; an rw
  workspace is only usable by its lease-holding slot; a second lane hitting busy/
  missing maps to existing `workspace_busy` instead of parallel writes.
- TaskStore/turnStore remain control-plane single writers; runtimes never write task
  state machines directly; task/goal callbacks carry laneKey/slot/turnId and are
  deduped by taskId + epoch.
- Approval/toolGate requests record laneKey/slot/turnId/roomId; decisions route only
  to the originating turn; after cancel/timeout approvals become stale (audit
  `approval_stale`) and cannot revive turns.
- Matrix sends, audit, artifact/Goal writes are tied to turnId/laneKey; send failures
  affect only that turn; audit rows include laneKey/slot where present.

### 10.6 Self-check and automation lane interaction (mandatory #6)

- Self-check runs only when all lanes are idle (no active/waiting/coalesced) and the
  interval elapsed; script runtime fixed at parallelism 1 and skipped (IM-90).
  Self-check injects into the chosen room's lane, never creates a new parallel lane.
- Automation `agent.wake` enters the target (room, thread) lane with `wakeKey`
  (runId:step) idempotency; if the lane is busy it queues as a higher-priority
  waiting item (above ordinary chat) under the same wakeKey; internal prompt visible
  only to the target turn.
- Causation (`rootRunId/parentRunId/chainDepth`) propagates with the envelope and
  outbound; loop suppression still keys on chainDepth and wakeKey; automation audit
  includes laneKey/slot/runId.

### 10.7 Defaults / config / migration / rollback (mandatory #7)

- Unified values: default `parallelism=2`; default cap `4` configurable higher (e.g.
  8/16, bounded by node concurrency/resource protection; not hard-fixed at 4); node
  cap `AGENT_IM_NODE_PARALLELISM` configurable (default 4); 1 = legacy serial.
- Precedence/persistence: per-agent `parallelism` (PATCH /api/agents/:id, integer
  1..max) > env `AGENT_IM_AGENT_PARALLELISM` > default 2; invalid values rejected
  with 400/startup error; old state without the field uses default 2; script runtime
  forced to 1; runtimes with `capabilities().multi_session === false` or
  `capabilities().interrupt === false` degrade to 1 with audit `parallel_unsupported`
  (never silent).
- Migration and phases (§6/§11 B6 is the single contract): P0 lands config
  fields/validation/audit placeholders only (scheduling stays single-lane); P0.5
  (IM-92) ships independently first; P1 is engine lanes + MockRuntime/internal feature
  gate only (no real runtime, production `effectiveParallelism` stays 1); P2 adds
  per-lane session isolation + shared-memory broker + capability gate; P3 integrates
  the control plane and only then allows production `effectiveParallelism > 1`
  (bounded by node cap); P4 live verification. Second-slot requests before
  prerequisites are rejected and audited.
- Rollback to 1: stop accepting new parallel slots, drain active turns (timeout then
  cancel), keep waiting/coalesced/inbox events for re-queue, no lost messages or
  duplicate native sessions; audit `parallel_rollback{active,waiting,coalesced}`.

### 10.8 Observability and test matrix (mandatory #8)

- Persisted fields: turnStore and `turn_started/finished/interrupted/bus_turn_error`
  audit include `laneKey`, `slot`, `parallelism`; `turn_queued`/`turn_coalesced` keep
  protected fields; metrics/logs add `activeLanes`, `waitingDepth`, `waitMs`,
  `coalescedCount`, `overflowCount`, `degraded`, `unsupported`, per-agent/node caps
  and usage/cost; no sensitive content/credentials.
- Minimum tests: (1) engine — two lanes truly overlap (interleaved timelines); same
  lane FIFO/coalescing; protected human direct @ answered per item (P0.5 tested);
  cancel one lane leaves the other running; room pause covers all threads of that
  room only; agent stop cleans all slots; overflow; fair rotation. (2) Shared memory
  — A/C parallel info1/info2 then both know both; 100 concurrent writes with
  contiguous seq; cancelled/timed-out turns do not commit; no transcript cross-write.
  (3) Task/lease/Goal/approval — one lane per task; second lane gets workspace_busy;
  stale results do not write terminal states; approvals return only to origin turn
  and go stale on cancel. (4) Self-check/automation — self-check only when fully
  idle; agent.wake lane attribution + wakeKey idempotency; causation/loop suppression
  preserved. (5) Adapter — per-lane session dirs isolated; single-session runtime
  degrades to 1 with audit; iterator cancel cleans subprocess/temp dirs. (6)
  Regression — full existing gateway/adapter/automation suites with parallelism=1;
  queue/restart recovery; `npm run verify`.

### 10.9 Mapping to §9.1

| §9.1 item | Closed in |
|---|---|
| 1 shared memory | §3.3, §10.1 |
| 2 lane queue/coalescing | §3.1–3.2, §4.1, §10.2 |
| 3 RuntimePool/LaneSession contract | §3.3, §10.3 |
| 4 cancel/pause/restart/failure | §3.5, §10.4 |
| 5 task/lease/Goal/approval/audit | §3.4, §10.5 |
| 6 self-check/automation | §4, §10.6 |
| 7 defaults/config/migration/rollback | §5–6, §10.7 |
| 8 observability/test matrix | §5, §7, §10.8 |

## 11. v0.3/v0.4 revision (closes re-review B1–B7 and R1–R2, for codex checklist §4)

### B1 stale text cleanup

- Removed §3.3's invented turn API / duplicate RuntimePool text; it now points
  only to §10.3's existing adapter contract. §6 phase order now matches §10.7: P0
  (config only) → P0.5 (landed) → P1 (engine lanes, MockRuntime/internal gate only) →
  P2 (session isolation + memory broker + capability gate) → P3 (control plane +
  enable parallelism) → P4 live.
- §8 is now "resolved": default parallelism 2; shared memory via broker (forced serial
  forbidden as the solution); default cap 4 configurable higher with configurable node
  cap; explicit cancel scope. No contradictory open items remain.

### B2 shared-memory transaction protocol (extends §10.1)

- Producer/transport: no private runtime channel. After turn end (final message/turn_end
  persisted), control-plane `MemoryBroker.ingestTurn({agentId, turnId, laneKey, envelope,
  replyText, toolEvents})` reads persisted messages/tool events and a deterministic
  summarizer produces candidates `{facts, decisions, profilePatches, refs}` (limits: ≤400
  chars/item, ≤20 items/turn, ≤8 KiB total; never secrets/credentials/raw file dumps;
  `refs` store eventId/turnId/path digest only, not raw private chats). Optional
  structured `MEMORY:` lines from the reply pass the same validator; the control-plane
  summarizer works by default.
- Idempotency: `commitKey = "${turnId}"`; a committed-turn index (or
  `memory.commits.json`) makes duplicate delivery/retry return the existing seq without
  appending; monotonic `seq` with `prevSeq` chain validation.
- Crash boundaries: reply is sent first (existing semantics), then memory commit. If the
  process crashes between reply and commit, startup recovery scans recent turns in
  `sent` state without a commitKey, re-summarizes from the persisted reply and commits
  idempotently (never resends the reply). Commit failure retries with exponential
  backoff (max 5), then audits `memory_commit_failed{turnId,laneKey,error}` and marks
  pending_commit (visible in audit/inbox; later turns unblocked); pending commits are
  completed on restart before the turn is considered fully finalized.
- Corruption/recovery: at startup validate JSON + seq chain; on corruption fail-closed —
  never overwrite/append to the corrupt file; atomically rename to
  `memory.log.corrupt-<ts>`, restore from last valid `memory.snapshot`/backup and audit
  `memory_corrupt{restoredFrom, droppedTail}`; without a snapshot enter read-only memory
  mode (new commits to `memory.pending.jsonl`) with alert, manual merge required;
  `profile.json` updated by temp+rename and rebuilt from the log if corrupt.
- Per-turn visibility: before `ensureSession`/turn start the broker re-reads the latest
  `memoryVersion` and injects read-only `sharedMemory` (current profile/identity summary
  + recent N approved memories + topic index) into the prompt envelope, not only the
  runtime-creation system prompt — reused CLI sessions see profile/identity updates and
  other lanes' commits on their next turn (visible at least after turn commit).
- Acceptance tests: `memory-parallel-ac-publish`, `memory-duplicate-delivery-single-commit`,
  `memory-reply-sent-commit-failed-retry`, `memory-crash-append-or-rename-recovers`,
  `memory-profile-visible-next-turn`, `memory-corrupt-fail-closed`.

### B3 capability gate and session scope (extends §10.3)

- Gate: `capabilities().multi_session === true && capabilities().interrupt === true`;
  otherwise `effectiveParallelism=1` + audit `parallel_unsupported{agentId, missing}`.
- Capability matrix (design verdict, update with measured values in implementation):
  local claude/codex/hermes CLI: multi_session true (per-lane session), interrupt true →
  allowed under cap; script/script-peer fixed 1, no self-check; remote/peer/org runtimes
  declare multi_session true but have **no interrupt** → **degrade to 1** until interrupt
  is implemented.
- `sessionScope=agent`: in parallel mode always per-lane native sessions + shared-memory
  broker (never one shared session file); `sessionScope=agent` is only the legacy
  `effectiveParallelism=1` path. Broker manages memory logs, not native sessions.
- Acceptance: fixture `multi_session=true, interrupt=false` degrades and occupies no
  second slot; `sessionScope=agent` rebuilds per-lane sessions in parallel mode and keeps
  legacy behavior in serial fallback.

### B4 fairness, priority and cancellation (extends §10.2/§10.4)

- Fairness: one active slot per lane max (the old impossible per-lane slot rule is
  removed).
  When lanes wait, scheduler rotates by `lastStartedAt` — each waiting lane gets at most
  1 new turn per round; idle capacity may allow more; no starvation (`lastServedSeq`).
- Queue cap scope: `maxLaneDepth` is the **per-agent waiting queue entry limit** (active
  turns excluded; protected human @ never dropped and retained first). Overflow →
  inbox `pending/queue_full`, audit `lane_overflow{activeLanes,waiting,coalesced,
  protected}`; node cap tracked separately (`nodeWaiting`).
- Priority (high→low): (1) human direct @ / human reply (incl. P0.5 protected list,
  answered per item); (2) task events/dispatch and automation `agent.wake` (taskId/
  wakeKey, never coalesced); (3) agent-to-agent @/reply; (4) ordinary group messages;
  (5) self-check (all lanes idle + interval due). FIFO within level; no preemption of a
  running turn (only queue order).
- Explicit cancel: `interruptAgent({agentId, scope:"lane", roomId, threadId, turnId?})`
  cancels target lane's active turn and ordinary waiting/coalesced items (marked
  `cancelled`); **protected human @ remain pending** (reason `pending_after_interrupt`)
  and are answered by later replay/retry — never silently dropped. `scope:"agent"`
  cancels all lanes (protected still pending). Legacy `interruptAgent({agentId, roomId,
  threadId})` only cancels the specified room/thread; new `scope:"agent"` or
  `interruptAgentAll(agentId)` for cancel-all. `setRoomPaused` covers all threads of the
  room, protected stay pending, ordinary waiting/coalesced get explicit terminal states
  with audit.
- Acceptance: `queue-fair-rotation-three-lanes`, `queue-cap-and-node-cap-recover`,
  `interrupt-old-call-vs-all`, `interrupt-keeps-protected-direct-mention`.

### B5 ToolGate laneKey propagation (extends §10.5)

- Adapter injects **stable** identity env at CLI spawn: `AGENT_IM_AGENT_ID`,
  `AGENT_IM_LANE_KEY`, `AGENT_IM_SLOT_ID`; the parent **never mutates** a running
  child's env. `turnId` **never** comes from child env: a persistent CLI keeping one
  process binds its slot to exactly one lane for the session lifetime (rebinding or
  releasing a slot must close the old process; no cross-lane reuse of a process). The
  control plane maintains `activeTurnByLane[agentId+laneKey] = {turnId, slotId, epoch,
  roomId, threadId}` per turn. PreToolUse hook sends only stable identity + call info
  `{agentId, laneKey, slotId, tool, input}` (if the adapter knows the current turnId it
  may add it as an optional non-authoritative hint) to `/api/agent-tools/gate`.
- Control plane resolution (authoritative): `/api/agent-tools/gate` finds the unique
  active turn of `agentId + laneKey` (validating slot↔lane binding and unexpired
  lease), resolves `turnId + epoch` at request time, and creates the approval record
  `{agentId, laneKey, slotId, turnId, roomId, threadId, tool, input, risk, epoch}`
  (the response may echo the resolved turnId/epoch for correlation only; hooks never
  cache/replay an old turnId). Decisions validate turnId + claimEpoch and route only to
  that turn/slot; after cancel/timeout approvals become stale (audit `approval_stale`)
  and cannot wake/write another lane. Hence a persistent process running two
  consecutive turns on the same lane sends stable laneKey/slotId both times; the
  control plane resolves the second turn's new turnId/epoch and never routes back to
  the first turn.
- Alternative (only for adapters that cannot bind persistent-process identity): spawn
  a fresh process per turn and inject that turn's `AGENT_IM_TURN_ID` at spawn; this
  changes existing session-reuse semantics and must be declared explicitly in the
  adapter contract — never assume a running process's env can be updated.
- Missing laneKey / wrong owner / slot-lane mismatch / multiple matching active turns:
  fail-closed (409/403) with audit
  `tool_gate_lane_missing`/`tool_gate_lane_ambiguous`; no approval prompt, no tool
  execution.
- Acceptance: two lanes same-tool concurrent approvals routed to correct room/turn;
  `toolgate-persistent-session-two-turns` (one Claude persistent process handles two
  consecutive same-lane turns: second hook carries no stale turnId, approval routes to
  the second turn); missing/ambiguous fail closed.

### B6 runtime replacement and phase activation (extends §10.3/§10.7)

- `updateAgent`/`replaceRuntime(agentId, newRuntime, oldRuntime)`: (1) stop allocating
  new slots for the agent (`draining=true`, new triggers queue); (2) drain all active
  lanes (wait natural end, then `interrupt(session)` after `drainTimeoutMs`); (3) wait
  all slots idle/cleaned, then `oldRuntime.close()`, create new RuntimePool; (4) preserve
  waiting/coalesced/inbox (including protected) and re-queue by original lane; old/new
  never share sessions; audit `runtime_replaced{agentId, drained, cancelled, preserved}`.
- Phase/effective state: expose `configuredParallelism` and `effectiveParallelism`
  separately in `/api/agents` + audit; `featureState` = `p0_config_only` /
  `p1_engine_mock` / `p2_sessions_memory` / `p3_production` / `rollback`. P1 is
  MockRuntime/internal feature gate only; production effective parallelism > 1 only
  after P2 session isolation + memory broker + capability gate + control-plane cancel
  all pass review (bounded by node cap). Second slot requests before prerequisites are
  rejected and audited.
- Acceptance: `runtime-replace-drains-two-lanes`, `parallel-gate-blocks-before-p2`,
  `rollback-drains-preserves-queue`.

### B7 minimum test and P4 live matrix

- Named tests added: `queue-fair-rotation-three-lanes`,
  `queue-cap-and-node-cap-recover`, `queue-overflow-protected-first`,
  `interrupt-old-call-vs-all`, `interrupt-keeps-protected-direct-mention`,
  `room-pause-all-threads`, `agent-stop-cleans-all-slots`,
  `capability-gate-requires-interrupt`, `session-scope-agent-parallel-rebuilds-session`,
  the six shared-memory tests from B2, `toolgate-two-lanes-same-tool`,
  `toolgate-persistent-session-two-turns`, `toolgate-missing-or-ambiguous-lane-fail-closed`,
  `toolgate-stale-after-cancel`,
  `runtime-replace-drains-two-lanes`, `parallel-gate-blocks-before-p2`,
  `rollback-drains-preserves-queue`,
  `config-parallelism-default-2-cap-4-raise-8-16-node-cap`,
  `parallelism-1-full-regression`, `restart-recovery-keeps-pending`.
- P4 live checklist (isolated instance + real LLM CLI): (1) two rooms overlapping
  timeline; (2) A/C info1+info2 shared-memory mutual knowledge with isolated contexts;
  (3) precise lane cancel not affecting the other lane + `scope:"agent"` cancel-all;
  (4) node/agent caps enforced (second slot controlled, overflow queued/rejected);
  (5) restart recovery preserves pending/lease/memory; (6) toolGate dual-lane same-tool
  attribution; (7) `npm run verify` + browser-functional baseline pass and full
  `parallelism=1` regression.
