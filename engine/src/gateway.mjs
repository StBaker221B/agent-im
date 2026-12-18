// Gateway: bridges an IM transport to the deterministic Engine and native
// runtimes. One process can host several agent identities, each with its own
// transport client and runtime.
//
// v0 simplifications (documented in docs/09 §14):
// - One global async queue serializes ingestion AND turns. Different threads
//   do not parallelize yet; same-thread single-writer is guaranteed.
// - Inbound ids are persisted before the turn runs. A crash mid-turn loses
//   that reply instead of re-running and risking a duplicate.
// - Replies use deterministic Matrix txn ids derived from (agent, trigger),
//   so a retried send is deduplicated by the homeserver.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { writeFileAtomic } from "./atomic-write.mjs";
import { dirname, join } from "node:path";
import { AuditLog } from "./audit.mjs";
import { parseReplyAllDetailed } from "./reply.mjs";
import { parseMentionIds } from "./mentions.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MEDIA_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "application/json": ".json",
};

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Combine receipts from multiple side-effect markers into one outbound. */
function combineActionOutbounds(results) {
  const list = (Array.isArray(results) ? results : []).filter(Boolean);
  if (!list.length) return { type: "pass" };
  if (list.length === 1) return list[0];
  return {
    type: "message",
    text: list
      .map((item) => String(item.text ?? "").trim())
      .filter(Boolean)
      .join("\n"),
    intent: list.some((item) => item.intent === "task") ? "task" : "chat",
  };
}

/** Keep a small, readable tool input for the turn trace. */
function summarizeToolInput(input) {
  if (!input || typeof input !== "object") return String(input ?? "").slice(0, 300);
  const picked = {};
  for (const key of ["file_path", "path", "command", "description", "query", "url"]) {
    if (input[key] !== undefined) picked[key] = String(input[key]).slice(0, 300);
  }
  if (Object.keys(picked).length) return picked;
  try {
    return JSON.stringify(input).slice(0, 500);
  } catch {
    return "";
  }
}

export class Gateway {
  constructor({
    engine,
    clients,
    runtimes,
    rooms = null,
    statePath = null,
    auditPath = null,
    audit = null,
    syncTimeoutMs = 30_000,
    tickMs = 1000,
    memberRefreshMs = 0,
    maxQueued = 5000,
    maxQueueDepth = 1000,
    maxLaneDepth = 32,
    autoReplay = false,
    autoReplayIntervalMs = 15_000,
    autoRetry = false,
    autoRetryIntervalMs = 30_000,
    maxAutoRetries = 1,
    requireToolGate = false,
    mediaDir = null,
    triage = {},
    budgetCheck = null,
    onUsage = null,
    onTurnEnd = null,
    onEvent = null,
    onTaskCreate = null,
    onTaskAssign = null,
    onTaskDone = null,
    onTaskBlocked = null,
    onTaskFailed = null,
    onTaskAwaiting = null,
    onTaskClaim = null,
    onTaskRelease = null,
    onRoomRequest = null,
    onRoomInvite = null,
    onInviteReceived = null,
    autoAcceptInvites = false,
    onTurnError = null,
    onArtifact = null,
    executionProvider = null,
    onLeaseRenew = null,
    onLeaseRelease = null,
    leaseRenewMs = 300_000,
    turnStore = null,
    roomMetaProvider = null,
    busMode = false,
    now = () => Date.now(),
    log = console.log,
  }) {
    this.engine = engine;
    // Bus mode: fan out woken agents into per-agent lanes instead of
    // serializing them through the thread floor.
    this.busMode = Boolean(busMode);
    this.pendingQueue = 0;
    this.maxQueueDepth = Math.max(1, Number(maxQueueDepth) || 1000);
    this.busLanes = new Map();
    this.busLaneDepth = new Map();
    this.busCoalesced = new Map();
    this.maxLaneDepth = Math.max(1, Number(maxLaneDepth) || 32);
    this.autoReplay = Boolean(autoReplay);
    this.autoReplayIntervalMs = Math.max(0, Number(autoReplayIntervalMs) || 0);
    this.lastAutoReplayAt = 0;
    this.autoRetry = Boolean(autoRetry);
    this.autoRetryIntervalMs = Math.max(0, Number(autoRetryIntervalMs) || 0);
    this.maxAutoRetries = Math.max(1, Number(maxAutoRetries) || 1);
    this.requireToolGate = Boolean(requireToolGate);
    this.lastAutoRetryAt = 0;
    // Turn ids interrupted by a human. #runTurn checks this after the runtime
    // returns so a late/hung CLI result cannot be committed.
    this.interruptedTurns = new Set();
    this.pendingInvites = new Map();
    this.delivery = new Map();
    this.deliveryOrder = [];
    // Durable per-agent inbox. A woken message is recorded before the turn is
    // scheduled; if the runtime is missing (offline/paused/room paused) the
    // record stays pending and can be inspected/replayed later.
    this.inbox = new Map();
    this.maxInbox = 2000;
    this.clients = clients;
    this.runtimes = runtimes;
    this.roomMetaProvider = roomMetaProvider;
    this.rooms = rooms ? [...rooms] : [];
    this.statePath = statePath;
    // The app injects a tenant-aware writer; tests/scripts use the plain file.
    this.audit = audit ?? new AuditLog(auditPath);
    this.syncTimeoutMs = syncTimeoutMs;
    this.tickMs = tickMs;
    // Optional periodic Matrix membership refresh. Matrix membership events
    // are not ingested by the sync loop, so out-of-band joins/leaves are only
    // otherwise seen by an explicit syncRoom() from the control plane.
    this.memberRefreshMs = Math.max(0, Number(memberRefreshMs) || 0);
    this.lastMemberRefreshAt = 0;
    this.memberRefreshRunning = false;
    this.maxQueued = maxQueued;
    this.now = now;
    this.log = log;
    this.mediaDir = mediaDir;
    this.mediaCache = new Map();
    // Cheap, rule-based triage before a full model turn. Direct mentions and
    // replies always run; ambient wakes can be skipped by ack/cooldown/cap.
    this.triage = { cooldownMs: 15_000, maxTurnsPerHour: 30, skipAcks: true, ...triage };
    this.budgetCheck = budgetCheck;
    this.onUsage = onUsage;
    this.onTurnEnd = onTurnEnd;
    this.lastTurnUsage = new Map();
    this.onEvent = onEvent;
    this.onTaskCreate = onTaskCreate;
    this.onTaskAssign = onTaskAssign;
    this.onTaskDone = onTaskDone;
    this.onTaskBlocked = onTaskBlocked;
    this.onTaskFailed = onTaskFailed;
    this.onTaskAwaiting = onTaskAwaiting;
    this.onTaskClaim = onTaskClaim;
    this.onTaskRelease = onTaskRelease;
    this.onRoomRequest = onRoomRequest;
    this.onRoomInvite = onRoomInvite;
    this.onInviteReceived = onInviteReceived;
    this.autoAcceptInvites = Boolean(autoAcceptInvites);
    this.onTurnError = onTurnError;
    this.onArtifact = onArtifact;
    this.executionProvider = executionProvider;
    this.onLeaseRenew = onLeaseRenew;
    this.onLeaseRelease = onLeaseRelease;
    this.leaseRenewMs = Math.max(0, Number(leaseRenewMs) || 0);
    this.turnStore = turnStore;
    this.lastTurnAt = new Map();
    this.turnTimes = new Map();
    // Wall-clock attach time for agents registered after startup. Used as the
    // join watermark when the room is first discovered.
    this.agentAddedAt = new Map();

    this.since = new Map();
    this.processed = new Set();
    this.lastTs = 0;
    this.sessions = new Map();
    this.roomClients = new Map();
    this.queue = Promise.resolve();
    this.loops = [];
    this.runGeneration = 0;
    this.tickTimer = null;
    this.saveTimer = null;
    this.running = false;
    this.#loadState();
  }

  #loadState() {
    if (!this.statePath || !existsSync(this.statePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8"));
      for (const [id, token] of Object.entries(raw?.since ?? {})) this.since.set(id, token);
      for (const id of raw?.processed ?? []) this.processed.add(id);
      for (const record of raw?.inbox ?? []) {
        if (record?.agentId && record?.eventId) {
          this.inbox.set(this.#inboxKey(record.agentId, record.eventId), record);
        }
      }
      for (const entry of raw?.delivery ?? []) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [eventId, statuses] = entry;
        if (!eventId || !statuses || typeof statuses !== "object") continue;
        this.delivery.set(eventId, statuses);
        this.deliveryOrder.push(eventId);
      }
      this.lastTs = raw?.lastTs ?? 0;
      this.log(
        `[gateway] state loaded: since=${this.since.size} processed=${this.processed.size} lastTs=${this.lastTs}`,
      );
    } catch (err) {
      this.log(`[gateway] ignoring unreadable state: ${err.message}`);
    }
  }

  save() {
    if (!this.statePath) return;
    mkdirSync(dirname(this.statePath), { recursive: true });
    const state = {
      since: Object.fromEntries(this.since),
      lastTs: this.lastTs,
      processed: [...this.processed].slice(-this.maxQueued),
      inbox: [...this.inbox.values()]
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .slice(-this.maxInbox),
      delivery: this.deliveryOrder
        .map((eventId) => [eventId, this.delivery.get(eventId)])
        .filter(([, statuses]) => statuses && Object.keys(statuses).length)
        .slice(-2000),
    };
    writeFileAtomic(this.statePath, JSON.stringify(state, null, 2));
  }

  #scheduleSave() {
    if (!this.statePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 100);
    this.saveTimer.unref?.();
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.runGeneration += 1;
    this.lastMemberRefreshAt = this.now();
    const stale = this.turnStore?.markStale?.() ?? 0;
    if (stale) this.log(`[gateway] ${stale} turn receipt(s) marked unknown after restart`);
    const inboxReconciled = this.reconcileInbox();
    if (inboxReconciled) this.log(`[gateway] inbox reconciled: ${inboxReconciled}`);
    this.loops = [];
    for (const [agentId, client] of this.clients) {
      try {
        await client.connect?.();
      } catch (err) {
        this.log(`[gateway] connect ${agentId} failed: ${err.message}`);
      }
    }
    for (const roomId of this.rooms) {
      await this.#enqueue(() => this.#ensureRoom(roomId));
    }
    this.tickTimer = setInterval(() => this.#tick(), this.tickMs);
    this.tickTimer.unref?.();
    for (const [agentId, client] of this.clients) {
      this.loops.push(this.#syncLoop(agentId, client));
    }
    this.log(
      `[gateway] started rooms=${this.rooms.join(",") || "(discover)"} agents=${[...this.clients.keys()].join(",")}`,
    );
  }

  async stop({ timeoutMs = 2000 } = {}) {
    if (!this.running) return;
    this.running = false;
    this.runGeneration += 1;
    for (const key of [...this.pendingInvites.keys()]) this.#clearPendingInvite(key);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await Promise.race([Promise.allSettled(this.loops), sleep(timeoutMs)]);
    await Promise.race([this.queue.catch(() => {}), sleep(timeoutMs)]);
    this.save();
    for (const runtime of this.runtimes.values()) {
      try {
        await runtime.close?.();
      } catch (err) {
        this.log(`[gateway] close runtime failed: ${err.message}`);
      }
    }
    for (const client of this.clients.values()) {
      try {
        await client.close?.();
      } catch (err) {
        this.log(`[gateway] close client failed: ${err.message}`);
      }
    }
    this.log("[gateway] stopped");
  }

  /**
   * Stop the turn currently holding the floor in a room/thread. The engine
   * fences the preempted lease so a late result cannot be committed; local
   * runtimes are also interrupted so the CLI process stops spending tokens.
   */
  /**
   * When a turn for a task-bound message fails, the task must not stay active
   * forever. The control plane owns task state; this only reports the block.
   */
  #blockTaskForTrigger(
    agentId,
    roomId,
    threadId,
    triggerId,
    reason,
    turnId = null,
    claimantAgentId = null,
    claimEpoch = null,
  ) {
    if (claimantAgentId && claimantAgentId !== agentId) return;
    if (!triggerId || !this.onTaskBlocked) return;
    const message = this.engine.getThread(roomId, threadId)?.messages.find((m) => m.id === triggerId);
    const taskId = message?.taskId;
    if (!taskId) return;
    Promise.resolve(
      this.onTaskBlocked({
        taskId,
        agentId,
        roomId,
        summary: reason,
        turnId,
        claimEpoch,
      }),
    ).catch((err) => this.log(`[gateway] block task ${taskId} failed: ${err.message}`));
  }

  #activeTurnsInRoom(roomId, threadId = "main") {
    return (this.turnStore?.turns ?? []).filter(
      (turn) =>
        turn.roomId === roomId &&
        turn.threadId === threadId &&
        (turn.status === "running" || turn.status === "awaiting_approval"),
    );
  }

  /**
   * Stop one agent's in-flight turn. This is the bus-safe primitive: there is
   * no cross-agent floor to revoke, so track the active turn, interrupt the
   * local CLI, and fence the late result.
   */
  async interruptAgent({ roomId, threadId = "main", agentId, by, reason = "interrupted by human" }) {
    if (!agentId) throw new Error("agentId required");
    const active = this.turnStore?.findActive?.({ roomId, threadId, agentId }) ?? null;
    if (!active) {
      this.audit.write({ kind: "turn_interrupt_noop", roomId, threadId, agentId, by });
      return { ok: false, reason: "no active turn", agentId, turnId: null };
    }
    this.interruptedTurns.add(active.id);
    try {
      this.turnStore.update(active.id, { status: "failed", error: reason });
    } catch (err) {
      this.log(`[gateway] mark interrupted turn failed: ${err.message}`);
    }
    if (active.triggerEventId) {
      this.#setInboxStatus(agentId, active.triggerEventId, "failed", "interrupted");
      this.#blockTaskForTrigger(agentId, roomId, threadId, active.triggerEventId, reason, active.id);
    }
    const runtime = this.runtimes.get(agentId);
    const session = this.sessions.get(agentId);
    await Promise.resolve(runtime?.interrupt?.(session)).catch((err) =>
      this.log(`[gateway] interrupt ${agentId} failed: ${err.message}`),
    );
    this.audit.write({
      kind: "turn_interrupt",
      roomId,
      threadId,
      agentId,
      turnId: active.id,
      by: by ?? null,
      reason,
    });
    this.log(`[gateway] interrupted ${agentId} in ${roomId}/${threadId} (${active.id})`);
    return { ok: true, agentId, turnId: active.id };
  }

  async interruptTurn({
    roomId,
    threadId = "main",
    agentId = null,
    by,
    reason = "interrupted by human",
  } = {}) {
    const thread = this.engine.getThread(roomId, threadId);
    if (!thread) throw new Error("unknown thread");
    if (agentId) {
      const result = await this.interruptAgent({ roomId, threadId, agentId, by, reason });
      if (!this.busMode && thread.floor.holder === agentId) {
        this.engine.interrupt(roomId, threadId, by, { clearQueue: true });
      }
      return result;
    }
    if (this.busMode) {
      const active = this.#activeTurnsInRoom(roomId, threadId);
      const agents = [...new Set(active.map((turn) => turn.agentId))];
      for (const id of agents) {
        await this.interruptAgent({ roomId, threadId, agentId: id, by, reason });
      }
      const result = this.engine.interrupt(roomId, threadId, by, { clearQueue: true });
      return { ok: true, ...result, agents, turnIds: active.map((turn) => turn.id) };
    }
    const holder = thread.floor.holder && thread.floor.holder !== by ? thread.floor.holder : null;
    let active = null;
    if (holder && this.turnStore?.findActive) {
      try {
        active = this.turnStore.findActive({ roomId, threadId, agentId: holder });
      } catch {
        active = null;
      }
    }
    const result = this.engine.interrupt(roomId, threadId, by, { clearQueue: true });
    if (active) {
      try {
        await this.turnStore.update(active.id, { status: "failed", error: reason });
      } catch (err) {
        this.log(`[gateway] mark interrupted turn failed: ${err.message}`);
      }
    }
    if (holder) {
      const runtime = this.runtimes.get(holder);
      const session = this.sessions.get(holder);
      await Promise.resolve(runtime?.interrupt?.(session)).catch((err) =>
        this.log(`[gateway] interrupt ${holder} failed: ${err.message}`),
      );
    }
    this.audit.write({
      kind: "turn_interrupt",
      roomId,
      threadId,
      agentId: holder,
      turnId: active?.id ?? null,
      previous: result.previous ?? null,
      by: by ?? null,
    });
    this.log(`[gateway] interrupted ${holder ?? "(no active agent)"} in ${roomId}/${threadId}`);
    return { ok: true, ...result, agentId: holder, turnId: active?.id ?? null };
  }

  /**
   * Pause/resume a room. Pausing clears the queue and revokes the active lease
   * so late results cannot be committed; new messages are recorded but do not
   * wake agents until resume.
   */
  async setRoomPaused({
    roomId,
    threadId = "main",
    paused,
    by = null,
    reason = "room paused by human",
    silent = false,
  } = {}) {
    const thread = this.engine.getThread(roomId, threadId);
    const activeTurns = paused
      ? this.busMode
        ? this.#activeTurnsInRoom(roomId, threadId)
        : (() => {
            const holder = thread?.floor.holder && thread.floor.holder !== by ? thread.floor.holder : null;
            if (!holder) return [];
            const active = this.turnStore?.findActive?.({ roomId, threadId, agentId: holder }) ?? null;
            return active ? [active] : [];
          })()
      : [];
    const agents = [...new Set(activeTurns.map((turn) => turn.agentId))];
    this.engine.setRoomPaused(roomId, Boolean(paused), by);
    for (const id of agents) {
      await this.interruptAgent({ roomId, threadId, agentId: id, by, reason });
    }
    if (!silent) {
      this.audit.write({
        kind: paused ? "room_pause" : "room_resume",
        roomId,
        threadId,
        agentId: agents[0] ?? null,
        agents,
        turnIds: activeTurns.map((turn) => turn.id),
        by,
      });
    }
    this.log(`[gateway] ${paused ? "paused" : "resumed"} room ${roomId}`);
    return {
      ok: true,
      paused: Boolean(paused),
      agentId: agents[0] ?? null,
      agents,
      turnIds: activeTurns.map((turn) => turn.id),
    };
  }

  /**
   * Attach an agent identity created after startup. The control plane calls
   * this when a new agent is registered; existing rooms are discovered by the
   * normal sync loop.
   */
  async addAgent({ agentId, client, runtime, profile = {} }) {
    if (this.clients.has(agentId)) return { added: false, reason: "already attached" };
    this.engine.addAgent({ id: agentId, ...profile });
    this.agentAddedAt.set(agentId, this.now());
    this.clients.set(agentId, client);
    this.runtimes.set(agentId, runtime);
    try {
      await client.connect?.();
    } catch (err) {
      this.log(`[gateway] connect ${agentId} failed: ${err.message}`);
    }
    if (this.running) this.loops.push(this.#syncLoop(agentId, client));
    this.log(`[gateway] agent added ${agentId}`);
    return { added: true };
  }

  /** Swap the runtime used by a live agent (after config updates or resume). */
  async replaceRuntime(agentId, runtime, previousRuntime = null) {
    const attached = this.clients.has(agentId);
    // Callers share the runtimes Map with the host, so by the time this runs
    // the map may already point at `runtime`; take the caller's previous ref.
    const old = previousRuntime ?? this.runtimes.get(agentId);
    if (attached) this.runtimes.set(agentId, runtime);
    if (old && old !== runtime) {
      try {
        await old.close?.();
      } catch (err) {
        this.log(`[gateway] close replaced runtime ${agentId} failed: ${err.message}`);
      }
    }
    return attached;
  }

  /** Stop syncing and remove an agent from the engine (soft delete helper). */
  async removeAgent(agentId) {
    const client = this.clients.get(agentId);
    const runtime = this.runtimes.get(agentId);
    this.clients.delete(agentId);
    this.runtimes.delete(agentId);
    try {
      await runtime?.close?.();
    } catch {
      // runtime is best-effort
    }
    for (const [roomId, room] of this.engine.rooms) {
      if (room.members.includes(agentId)) {
        this.engine.noteMembership(room.id, "leave", agentId);
        this.engine.removeRoomMember(roomId, agentId);
      }
    }
    this.engine.agents.delete(agentId);
    this.agentAddedAt.delete(agentId);
    for (const [roomId, roomClient] of this.roomClients) {
      if (roomClient === client) this.roomClients.delete(roomId);
    }
    this.log(`[gateway] agent removed ${agentId}`);
    return Boolean(client);
  }

  /** Drop stale turn/floor state after a hard kill; call before resume. */
  resetAfterKill() {
    for (const thread of this.engine.threads.values()) {
      if (thread.floor?.holder) thread.states.set(thread.floor.holder, "error");
      if (thread.floor) {
        thread.floor.holder = null;
        thread.floor.human = false;
        thread.floor.expiresAt = null;
        thread.floor.leaseId = null;
        thread.floor.queue = [];
        thread.floor.version += 1;
      }
      if (thread.mailbox) thread.mailbox.lease = null;
      thread.pendingApprovals?.clear();
    }
    this.queue = Promise.resolve();
    this.sessions.clear();
    this.lastTurnAt.clear();
    this.turnTimes.clear();
    this.log("[gateway] stale turn/floor state cleared after kill");
  }

  /** Read-only per-thread mailbox/lease view (control plane and tests). */
  mailboxState(roomId, threadId = "main") {
    return this.engine.mailboxOf(roomId, threadId);
  }

  /** Read-only durable inbox view; pending/failed records are replayable. */
  inboxList({ agentId = null, status = null, limit = 200 } = {}) {
    const max = Math.max(1, Math.min(1000, Number(limit) || 200));
    return [...this.inbox.values()]
      .filter((record) => (!agentId || record.agentId === agentId) && (!status || record.status === status))
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .slice(-max)
      .map((record) => ({ ...record }));
  }

  /** Read-only delivery receipts for restart/IPC mirrors (bounded). */
  deliverySnapshot({ limit = 2000 } = {}) {
    const max = Math.max(1, Math.min(5000, Number(limit) || 2000));
    return Object.fromEntries([...this.delivery.entries()].slice(-max));
  }

  /** Read-only delivery receipt for one event (persisted across restart). */
  deliveryFor(eventId) {
    const statuses = this.delivery.get(eventId);
    return statuses ? { ...statuses } : null;
  }

  /**
   * Repair inbox records left in `read` by a crash: match them to their turn
   * receipt and move to failed/processed. Called at startup; also exposed for
   * tests/ops. Automatic replay is still a separate decision.
   */
  reconcileInbox() {
    let changed = 0;
    for (const record of this.inbox.values()) {
      if (record.status !== "read") continue;
      const turn = this.turnStore?.findByTrigger?.({
        roomId: record.roomId,
        threadId: record.threadId,
        triggerEventId: record.eventId,
        agentId: record.agentId,
      });
      let status = null;
      let reason = null;
      if (!turn) {
        status = "failed";
        reason = "turn receipt missing";
      } else if (turn.status === "unknown") {
        status = "failed";
        reason = "stale after restart";
      } else if (turn.status === "failed") {
        status = "failed";
        reason = turn.error ?? "turn failed";
      } else if (turn.status === "sent") {
        status = "processed";
      }
      if (!status) continue;
      record.status = status;
      record.reason = reason;
      record.updatedAt = this.now();
      changed += 1;
    }
    if (changed) this.#scheduleSave();
    return changed;
  }

  /**
   * Replay pending/failed inbox records for an agent (or one event). Manual by
   * design: replaying turns has cost/duplicate side effects, so auto replay is
   * a separate opt-in. Requires bus mode (the app default).
   */
  async replayInbox({
    agentId = null,
    eventId = null,
    limit = 20,
    ttlMs = 24 * 60 * 60_000,
    statuses = ["pending", "failed"],
    reason = "replay",
  } = {}) {
    if (!this.busMode) {
      return { replayed: 0, undeliverable: 0, skipped: 0, error: "inbox replay requires bus mode" };
    }
    const allowed = new Set(Array.isArray(statuses) ? statuses : ["pending", "failed"]);
    const max = Math.max(1, Math.min(200, Number(limit) || 20));
    const now = this.now();
    const candidates = [...this.inbox.values()]
      .filter(
        (record) => (!agentId || record.agentId === agentId) && (!eventId || record.eventId === eventId),
      )
      .filter((record) => allowed.has(record.status))
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .slice(0, max);
    let replayed = 0;
    let undeliverable = 0;
    for (const record of candidates) {
      if (reason === "auto_retry" && (record.attempts ?? 0) >= this.maxAutoRetries) {
        this.#setInboxStatus(record.agentId, record.eventId, "failed", "retry_exhausted");
        continue;
      }
      if (now - (record.createdAt ?? 0) > ttlMs) {
        this.#setInboxStatus(record.agentId, record.eventId, "undeliverable", "ttl exceeded");
        undeliverable += 1;
        continue;
      }
      const thread = this.engine.getThread(record.roomId, record.threadId);
      const message = thread?.messages.find((item) => item.id === record.eventId);
      if (!message || message.redacted) {
        this.#setInboxStatus(
          record.agentId,
          record.eventId,
          "undeliverable",
          message ? "message redacted" : "message missing",
        );
        undeliverable += 1;
        continue;
      }
      if (!this.runtimes.get(record.agentId)) {
        record.reason = "no runtime";
        continue;
      }
      if ((this.busLaneDepth.get(record.agentId) ?? 0) >= this.maxLaneDepth) {
        record.reason = "queue_full";
        continue;
      }
      const turn = this.turnStore?.findByTrigger?.({
        roomId: record.roomId,
        threadId: record.threadId,
        triggerEventId: record.eventId,
        agentId: record.agentId,
      });
      if (turn?.status === "sent") {
        this.#setInboxStatus(record.agentId, record.eventId, "processed", "already sent");
        continue;
      }
      if (turn && ["running", "granted", "received"].includes(turn.status)) {
        record.reason = `turn ${turn.status}`;
        continue;
      }
      if (turn && ["unknown", "failed"].includes(turn.status)) {
        this.turnStore.reopen(turn.id, reason === "auto_retry" ? "auto retry" : "inbox replay");
      }
      record.attempts = (record.attempts ?? 0) + 1;
      record.status = "pending";
      record.reason = reason;
      this.#scheduleBusTurn(record.agentId, record.roomId, record.threadId, message);
      replayed += 1;
    }
    this.#scheduleSave();
    return { replayed, undeliverable, skipped: candidates.length - replayed - undeliverable };
  }

  /** Drop a member from an engine room after their Matrix leave succeeded. */
  removeRoomMember(roomId, agentId) {
    if (this.engine.rooms.get(roomId)?.members.includes(agentId)) {
      this.engine.noteMembership(roomId, "leave", agentId);
    }
    this.engine.removeRoomMember(roomId, agentId);
    this.roomClients.delete(roomId);
    this.log(`[gateway] room member removed ${agentId} from ${roomId}`);
  }

  /** Register a room created after startup and hydrate it into the engine. */
  async addRoom(roomId) {
    if (!this.rooms.includes(roomId)) this.rooms.push(roomId);
    if (!this.running) return null;
    return this.#enqueue(() => this.#ensureRoom(roomId));
  }

  /** Refresh a room's member list after an invite (control plane). */
  async syncRoom(roomId) {
    if (!this.running) return null;
    return this.#enqueue(async () => {
      if (!this.engine.rooms.has(roomId)) return this.#ensureRoom(roomId);
      const client = await this.#clientForRoom(roomId);
      if (!client) return null;
      const memberIds = await client.members(roomId);
      const room = this.engine.rooms.get(roomId);
      const before = new Set(room.members);
      const after = new Set(memberIds);
      const changes = [];
      for (const memberId of before) {
        if (!after.has(memberId)) {
          this.engine.noteMembership(roomId, "leave", memberId);
          this.engine.removeRoomMember(roomId, memberId);
          changes.push({ action: "leave", id: memberId });
        }
      }
      for (const memberId of after) {
        // Only the newly added members get a watermark; existing members keep
        // their history and context.
        if (!before.has(memberId)) {
          this.engine.addRoomMember(roomId, memberId, { joinedAt: this.now() });
          this.engine.noteMembership(roomId, "join", memberId);
          changes.push({ action: "join", id: memberId });
        }
      }
      room.members = memberIds;
      const thread = this.engine.getThread(roomId, "main");
      if (thread) {
        for (const memberId of memberIds) {
          const member = this.engine.agents.get(memberId);
          if (member?.kind !== "agent") continue;
          if (!thread.states.has(memberId)) thread.states.set(memberId, "idle");
          if (!thread.seenVersion.has(memberId)) thread.seenVersion.set(memberId, thread.version);
        }
      }
      if (changes.length) this.audit.write({ kind: "room_members", roomId, members: memberIds, changes });
      return memberIds;
    });
  }

  /**
   * Refresh every engine room's member list from Matrix. This is the only
   * non-control-plane path for out-of-band joins/leaves: the sync loop ingests
   * room messages, not m.room.member events.
   */
  async refreshMembers() {
    if (!this.running) return [];
    const refreshed = [];
    for (const roomId of [...this.engine.rooms.keys()]) {
      try {
        await this.syncRoom(roomId);
        refreshed.push(roomId);
      } catch (err) {
        this.log(`[gateway] member refresh ${roomId} failed: ${err.message}`);
      }
    }
    return refreshed;
  }

  #maybeRefreshMembers() {
    if (!(this.memberRefreshMs > 0) || this.memberRefreshRunning) return;
    const now = this.now();
    if (now - this.lastMemberRefreshAt < this.memberRefreshMs) return;
    this.lastMemberRefreshAt = now;
    this.memberRefreshRunning = true;
    this.refreshMembers()
      .catch((err) => this.log(`[gateway] member refresh failed: ${err.message}`))
      .finally(() => {
        this.memberRefreshRunning = false;
      });
  }

  /** Drop a room from the engine after the last local member leaves. */
  async removeRoom(roomId) {
    if (!this.running) return;
    return this.#enqueue(async () => {
      this.rooms = this.rooms.filter((id) => id !== roomId);
      this.engine.rooms.delete(roomId);
      for (const key of [...this.engine.threads.keys()]) {
        if (key.startsWith(`${roomId}/`)) this.engine.threads.delete(key);
      }
      this.roomClients.delete(roomId);
      this.audit.write({ kind: "room_removed", roomId });
    });
  }

  async #syncLoop(agentId, client) {
    const generation = this.runGeneration;
    while (this.running && generation === this.runGeneration) {
      try {
        const since = this.since.get(agentId);
        const { events, nextToken, presence, invites } = await client.sync(since, {
          timeoutMs: this.syncTimeoutMs,
        });
        if (!this.running || generation !== this.runGeneration || !this.clients.has(agentId)) break;
        for (const item of presence ?? []) this.onEvent?.(item);
        for (const invite of invites ?? []) {
          await this.#enqueue(() => this.#handleInvite(agentId, client, invite));
        }
        for (const ev of events) {
          await this.waitForQueueSlot();
          await this.#enqueue(() => this.#ingest(ev, client));
        }
        if (nextToken !== undefined && nextToken !== null) {
          this.since.set(agentId, nextToken);
          this.#scheduleSave();
        }
      } catch (err) {
        if (!this.running) break;
        this.log(`[sync:${agentId}] ${err.message}`);
        await sleep(1000);
      }
    }
  }

  /**
   * A remote homeserver (another org host) invited this agent to a room.
   * Ask the control plane whether the sender is trusted (e.g. same org) and
   * join so federated events start flowing through the normal sync loop.
   */
  async #handleInvite(agentId, client, invite) {
    const roomId = invite?.roomId;
    if (!roomId || this.engine.rooms.has(roomId)) return;
    const key = `${agentId}|${roomId}`;
    let pending = this.pendingInvites.get(key) ?? null;
    // A pending invite stays visible in sync while we wait to retry; ignore
    // duplicates while an attempt is in flight or a backoff timer is armed.
    if (pending && (pending.inFlight || pending.timer)) return;
    if (!pending) {
      let allowed = this.autoAcceptInvites;
      if (this.onInviteReceived) {
        try {
          allowed = Boolean(await this.onInviteReceived({ agentId, roomId, sender: invite.sender ?? null }));
        } catch {
          allowed = false;
        }
      }
      if (!allowed) {
        this.audit.write({ kind: "room_invite_ignored", agentId, roomId, sender: invite.sender ?? null });
        return;
      }
      pending = { agentId, roomId, sender: invite.sender ?? null, attempts: 0, timer: null, inFlight: false };
      this.pendingInvites.set(key, pending);
    }
    pending.attempts += 1;
    pending.inFlight = true;
    try {
      await client.joinRoom(roomId);
      this.#clearPendingInvite(key);
      await this.#ensureRoom(roomId, { client });
      this.audit.write({ kind: "room_invite_accepted", agentId, roomId, sender: pending.sender });
      this.log(`[gateway] ${agentId} joined invited room ${roomId}`);
    } catch (err) {
      pending.inFlight = false;
      // A federated room may not be joinable the instant its invite arrives
      // (the inviting server can still be finalizing room creation). Retry
      // with backoff instead of dropping the invite.
      const maxAttempts = 8;
      if (pending.attempts >= maxAttempts) {
        this.#clearPendingInvite(key);
        this.audit.write({
          kind: "room_invite_error",
          agentId,
          roomId,
          attempts: pending.attempts,
          error: String(err?.message ?? err),
        });
        this.log(
          `[gateway] ${agentId} join ${roomId} failed after ${pending.attempts} attempts: ${err.message}`,
        );
        return;
      }
      if (pending.attempts === 1) {
        this.audit.write({
          kind: "room_invite_retry",
          agentId,
          roomId,
          error: String(err?.message ?? err),
        });
      }
      this.log(
        `[gateway] ${agentId} join ${roomId} failed (attempt ${pending.attempts}); retrying: ${err.message}`,
      );
      const delay = Math.min(5000, 400 * 2 ** (pending.attempts - 1));
      pending.timer = setTimeout(() => {
        pending.timer = null;
        if (!this.running || !this.clients.has(agentId)) return;
        void this.#enqueue(() => this.#handleInvite(agentId, client, { roomId, sender: pending.sender }));
      }, delay);
      pending.timer.unref?.();
    }
  }

  #clearPendingInvite(key) {
    const pending = this.pendingInvites.get(key);
    if (pending?.timer) clearTimeout(pending.timer);
    this.pendingInvites.delete(key);
  }

  #enqueue(task) {
    this.pendingQueue += 1;
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => {},
      () => {},
    );
    const decrement = () => {
      this.pendingQueue = Math.max(0, this.pendingQueue - 1);
    };
    run.then(decrement, decrement);
    return run;
  }

  /** Ingress waits instead of dropping events when the global queue is full. */
  async waitForQueueSlot() {
    while (this.running && this.pendingQueue >= this.maxQueueDepth) {
      await sleep(25);
    }
  }

  queueState() {
    return { pending: this.pendingQueue, max: this.maxQueueDepth };
  }

  /** Pick a client that is actually joined to the room (DM peers differ). */
  async #clientForRoom(roomId, preferred = null) {
    if (preferred) {
      this.roomClients.set(roomId, preferred);
      return preferred;
    }
    if (this.roomClients.has(roomId)) return this.roomClients.get(roomId);
    for (const client of this.clients.values()) {
      try {
        await client.members(roomId);
        this.roomClients.set(roomId, client);
        return client;
      } catch {
        // not joined as this user; try the next one
      }
    }
    return null;
  }

  async #ensureRoom(roomId, { beforeTs, client: preferred } = {}) {
    if (this.engine.rooms.has(roomId)) return;
    const client = await this.#clientForRoom(roomId, preferred);
    if (!client) return;
    let memberIds;
    try {
      memberIds = await client.members(roomId);
    } catch (err) {
      this.log(`[gateway] members ${roomId} failed: ${err.message}`);
      return;
    }
    if (!memberIds.length) return;
    const admin = memberIds.find((m) => this.engine.agents.get(m)?.kind !== "agent") ?? null;
    const kind = memberIds.length === 2 ? "dm" : "group";
    // Agents attached after startup joined recently; messages older than that
    // must not reach them when this room is discovered through an old event.
    const memberJoinedAt = {};
    for (const memberId of memberIds) {
      const at = this.agentAddedAt.get(memberId);
      if (at !== undefined) memberJoinedAt[memberId] = at;
    }
    this.engine.addRoom({ id: roomId, members: memberIds, facilitator: admin, admin, kind, memberJoinedAt });
    this.engine.createThread({ roomId, threadId: "main" });
    this.engine.setNow(this.now());

    // Hydrate only history that predates the triggering event (if any) and the
    // persisted high-water mark. It is treated as already consumed.
    const cutoff = this.lastTs > 0 ? this.lastTs : (beforeTs ?? Number.POSITIVE_INFINITY);
    try {
      const history = await client.getMessages(roomId, { limit: 50 });
      // Apply edits/redactions from history so hydrated transcripts match the
      // room state. Revision events are not messages and must not be hydrated.
      const revisions = new Map();
      for (const m of history) {
        if (m.kind === "edit" && m.targetId) revisions.set(m.targetId, m);
        if (m.kind === "redaction" && m.targetId) revisions.set(m.targetId, { redacted: true });
      }
      const main = history
        .filter(
          (m) =>
            m.kind !== "edit" &&
            m.kind !== "redaction" &&
            m.threadId === "main" &&
            (m.createdAt ?? 0) < (beforeTs ?? Number.POSITIVE_INFINITY) &&
            (m.createdAt ?? 0) <= cutoff,
        )
        .map((m) => {
          const revision = revisions.get(m.id);
          if (!revision) return m;
          if (revision.redacted) return { ...m, text: "", mentions: [], redacted: true };
          return {
            ...m,
            text: revision.text ?? m.text,
            mentions: revision.mentions ?? m.mentions,
            editedAt: revision.createdAt,
          };
        });
      if (main.length) this.engine.hydrateThread({ roomId, threadId: "main", messages: main });
      if (!this.lastTs && main.length) {
        this.lastTs = Math.max(...main.map((m) => m.createdAt ?? 0));
      }
    } catch (err) {
      this.log(`[gateway] history ${roomId} failed: ${err.message}`);
    }
    this.audit.write({ kind: "room_ready", roomId, kind, members: memberIds });
  }

  async #ensureThread(ev, client = null) {
    const threadId = ev.threadId ?? "main";
    if (this.engine.getThread(ev.roomId, threadId)) return;
    this.engine.createThread({ roomId: ev.roomId, threadId });
    if (threadId !== "main") {
      const joined = client ?? (await this.#clientForRoom(ev.roomId));
      if (!joined) return;
      try {
        const root = await joined.getEvent(ev.roomId, threadId);
        if (root) this.engine.hydrateThread({ roomId: ev.roomId, threadId, messages: [root] });
      } catch (err) {
        this.log(`[gateway] thread root ${threadId} failed: ${err.message}`);
      }
    }
  }

  async #ingest(ev, client = null) {
    // Track the high-water mark for every event we see, including our own
    // echoes. Restart hydration uses it to include past agent replies.
    if (ev?.createdAt) this.lastTs = Math.max(this.lastTs, ev.createdAt);
    if (!ev?.id || this.processed.has(ev.id)) return;
    if (ev.kind === "reaction") {
      this.processed.add(ev.id);
      return;
    }
    await this.#ensureRoom(ev.roomId, { beforeTs: ev.createdAt, client });
    const room = this.engine.rooms.get(ev.roomId);
    if (!room) return;

    // Message revisions are metadata updates, not new messages: apply them to
    // the existing transcript and never wake anyone. Edits with @mentions must
    // not re-trigger the mentioned agents.
    if (ev.kind === "redaction" || ev.redacted) {
      const targetId = ev.kind === "redaction" ? ev.targetId : ev.id;
      const revised = this.engine.reviseMessage(ev.roomId, targetId, { redacted: true });
      this.processed.add(ev.id);
      this.audit.write({
        kind: "message_redacted",
        id: ev.id,
        targetId,
        roomId: ev.roomId,
        by: ev.sender,
        applied: Boolean(revised),
      });
      if (revised) this.#markRevisionStale(ev.roomId, targetId, "redaction");
      this.#scheduleSave();
      return;
    }
    if (ev.kind === "edit") {
      const revised = this.engine.reviseMessage(ev.roomId, ev.targetId, {
        text: ev.text,
        mentions: ev.mentions ?? [],
      });
      this.processed.add(ev.id);
      this.audit.write({
        kind: "message_edited",
        id: ev.id,
        targetId: ev.targetId,
        roomId: ev.roomId,
        by: ev.sender,
        applied: Boolean(revised),
      });
      if (revised) this.#markRevisionStale(ev.roomId, ev.targetId, "edit");
      this.#scheduleSave();
      return;
    }

    // In a 2-person room everything is addressed to the other participant.
    let mentions = [...(ev.mentions ?? [])];
    if (room.kind === "dm") {
      for (const m of room.members) {
        if (m !== ev.sender && this.engine.agents.get(m)?.kind === "agent" && !mentions.includes(m))
          mentions.push(m);
      }
    }

    // Our own agents' messages are recorded when sent (agentAct). Ignore echoes
    // and hydrated history.
    const sender = this.engine.agents.get(ev.sender);
    if (sender?.kind === "agent" && this.clients.has(ev.sender)) {
      this.processed.add(ev.id);
      return;
    }

    await this.#ensureThread(ev, client);
    // Runtimes only receive text; after caching the media locally, give agents
    // a path they can open with their Read tool.
    const mediaPath = await this.#cacheMedia(ev, client);
    const agentText =
      ev.msgtype === "m.image"
        ? `[图片] ${ev.text}${mediaPath ? `\n本地文件: ${mediaPath}` : ""}`
        : ev.msgtype === "m.file"
          ? `[文件] ${ev.text}${mediaPath ? `\n本地文件: ${mediaPath}` : ""}`
          : ev.text;
    const result = this.engine.post({
      id: ev.id,
      roomId: ev.roomId,
      threadId: ev.threadId ?? "main",
      sender: ev.sender,
      senderKind: ev.senderKind,
      text: agentText,
      intent: ev.intent,
      mentions,
      replyTo: ev.replyTo,
      proposalId: ev.proposalId,
      taskId: ev.taskId,
      taskOwner: ev.taskOwner,
      artifact: ev.artifact,
      // Keep the transport origin time: a new agent's first sync can replay
      // messages created before it joined, and the engine filters those.
      createdAt: ev.createdAt,
    });
    if (result.duplicate) {
      this.processed.add(ev.id);
      return;
    }
    this.processed.add(ev.id);
    this.lastTs = Math.max(this.lastTs, ev.createdAt ?? 0);
    this.#scheduleSave();
    this.audit.write({
      kind: "inbound",
      id: ev.id,
      roomId: ev.roomId,
      threadId: ev.threadId ?? "main",
      sender: ev.sender,
      intent: ev.intent,
      mentions,
      text: ev.text,
      wake: result.wake ?? [],
      wakeSkips: result.wakeSkips ?? [],
    });

    this.#initDelivery(result.message);

    const wakeTargets = this.#filterWake(ev.roomId, result);
    if (!wakeTargets.length && ev.senderKind === "human") {
      this.audit.write({
        kind: "wake_skip",
        id: ev.id,
        roomId: ev.roomId,
        threadId: ev.threadId ?? "main",
        skips: result.wakeSkips ?? [],
      });
      this.onEvent?.({
        type: "wake_skip",
        roomId: ev.roomId,
        id: ev.id,
        skips: result.wakeSkips ?? [],
      });
    }

    if (this.busMode) {
      // Wake-only fan-out: every woken agent gets its own lane. There is no
      // cross-agent floor and no per-thread queue. Room-level speaking mode is
      // still applied.
      for (const agentId of new Set(wakeTargets)) {
        this.#scheduleBusTurn(agentId, ev.roomId, ev.threadId ?? "main", result.message);
      }
      return;
    }

    // Track agents already run by the granted chain (agent A may have @-ed B
    // and B already took its turn) so the wake list does not run them twice.
    const dispatched = new Set();
    await this.#dispatch(result.granted, dispatched);

    // wakePolicy=all agents that were not auto-granted ask for the floor.
    for (const agentId of wakeTargets) {
      if (dispatched.has(agentId)) continue;
      if (this.engine.getThread(ev.roomId, ev.threadId ?? "main")?.floor.holder) break;
      const agent = this.engine.agents.get(agentId);
      const attention = this.engine.attentionFor(agentId, result.message);
      const skip = agent ? this.#triageSkip(agent, result.message, attention) : null;
      if (skip) {
        this.audit.write({ kind: "triage_skip", agentId, roomId: ev.roomId, reason: skip, text: ev.text });
        this.onEvent?.({
          type: "skip",
          agentId,
          roomId: ev.roomId,
          threadId: ev.threadId ?? "main",
          reason: skip,
        });
        continue;
      }
      const req = this.engine.requestFloor(ev.roomId, ev.threadId ?? "main", agentId, {
        priority: 2,
        reason: "volunteer",
      });
      if (req?.granted) await this.#dispatch(req.granted, dispatched);
    }
  }

  /** External trigger for a volunteer turn (cron/script/demo). */
  async requestFloor(agentId, { roomId, threadId = "main" } = {}) {
    const rid = roomId ?? this.rooms[0] ?? [...this.engine.rooms.keys()][0];
    if (!rid) throw new Error("gateway: no room");
    if (this.busMode) {
      const thread = this.engine.getThread(rid, threadId);
      const trigger = thread?.messages.at(-1);
      if (!trigger) return { enqueued: false, reason: "no_trigger" };
      this.#scheduleBusTurn(agentId, rid, threadId, trigger);
      return { enqueued: true, granted: null };
    }
    return this.#enqueue(async () => {
      const req = this.engine.requestFloor(rid, threadId, agentId, { priority: 2, reason: "volunteer" });
      if (req?.granted) return this.#dispatch(req.granted);
      return req;
    });
  }

  #agentRecipients(roomId, sender) {
    const room = this.engine.rooms.get(roomId);
    if (!room) return [];
    return room.members.filter((id) => id !== sender && this.engine.agents.get(id)?.kind === "agent");
  }

  #inboxKey(agentId, eventId) {
    return `${agentId}\n${eventId}`;
  }

  #recordInbox(agentId, message) {
    if (!agentId || !message?.id) return null;
    const key = this.#inboxKey(agentId, message.id);
    const existing = this.inbox.get(key);
    if (existing) return existing;
    const record = {
      agentId,
      eventId: message.id,
      roomId: message.roomId,
      threadId: message.threadId ?? "main",
      createdAt: message.createdAt ?? this.now(),
      status: "pending",
      reason: null,
      attempts: 0,
    };
    this.inbox.set(key, record);
    if (this.inbox.size > this.maxInbox) {
      for (const [key, item] of this.inbox) {
        if (this.inbox.size <= this.maxInbox) break;
        if (!["pending", "failed"].includes(item.status)) this.inbox.delete(key);
      }
    }
    this.#scheduleSave();
    return record;
  }

  #setInboxStatus(agentId, eventId, status, reason = null) {
    const record = this.inbox.get(this.#inboxKey(agentId, eventId));
    if (!record) return null;
    record.status = status;
    record.reason = reason;
    record.updatedAt = this.now();
    this.#scheduleSave();
    return record;
  }

  #emitDelivery(eventId, roomId, statuses) {
    if (!eventId) return;
    const current = this.delivery.get(eventId) ?? {};
    Object.assign(current, statuses);
    if (!this.delivery.has(eventId)) {
      this.deliveryOrder.push(eventId);
      while (this.deliveryOrder.length > 2000) {
        const oldest = this.deliveryOrder.shift();
        this.delivery.delete(oldest);
      }
    }
    this.delivery.set(eventId, current);
    this.onEvent?.({
      type: "delivery",
      eventId,
      roomId,
      statuses: { ...current },
    });
  }

  #initDelivery(message) {
    if (!message?.id) return;
    const statuses = {};
    for (const agentId of this.#agentRecipients(message.roomId, message.sender)) {
      statuses[agentId] = "delivered";
    }
    if (Object.keys(statuses).length) this.#emitDelivery(message.id, message.roomId, statuses);
  }

  #setDelivery(eventId, roomId, agentId, status) {
    if (!eventId || !agentId) return;
    this.#emitDelivery(eventId, roomId, { [agentId]: status });
  }

  #scheduleBusTurn(agentId, roomId, threadId, trigger) {
    if (!trigger?.id) return;
    const record = this.#recordInbox(agentId, trigger);
    if (record && ["read", "processed"].includes(record.status)) return;
    if (this.engine.rooms.get(roomId)?.paused) {
      this.#setInboxStatus(agentId, trigger.id, "pending", "room_paused");
      return;
    }
    if (!this.runtimes.get(agentId)) {
      this.audit.write({ kind: "no_runtime", agentId, roomId, threadId });
      this.#setInboxStatus(agentId, trigger.id, "pending", "no_runtime");
      return;
    }
    const depth = this.busLaneDepth.get(agentId) ?? 0;
    if (depth >= this.maxLaneDepth) {
      this.audit.write({
        kind: "lane_overflow",
        agentId,
        roomId,
        threadId,
        depth,
        limit: this.maxLaneDepth,
      });
      this.#setInboxStatus(agentId, trigger.id, "pending", "queue_full");
      this.onEvent?.({
        type: "skip",
        agentId,
        roomId,
        threadId,
        reason: "queue_full",
      });
      return;
    }
    const laneKey = `${agentId}|${roomId}|${threadId}`;
    if (depth > 0 && !trigger.taskId) {
      const previous = this.busCoalesced.get(laneKey);
      if (previous && previous.trigger.id !== trigger.id) {
        this.#setInboxStatus(agentId, previous.trigger.id, "skipped", "coalesced");
      }
      this.busCoalesced.set(laneKey, { roomId, threadId, trigger });
      this.#setInboxStatus(agentId, trigger.id, "pending", "coalesced");
      this.audit.write({
        kind: "turn_coalesced",
        agentId,
        roomId,
        threadId,
        eventId: trigger.id,
        depth,
      });
      return;
    }
    this.busLaneDepth.set(agentId, depth + 1);
    const previous = this.busLanes.get(agentId) ?? Promise.resolve();
    const next = previous
      .then(() => this.#runBusTurn(agentId, roomId, threadId, trigger))
      .catch((err) => {
        this.audit.write({
          kind: "bus_turn_error",
          agentId,
          roomId,
          threadId,
          error: String(err),
        });
        this.log(`[gateway] bus turn failed ${agentId}: ${err.message}`);
      });
    this.busLanes.set(agentId, next);
    next.finally(() => {
      const left = (this.busLaneDepth.get(agentId) ?? 1) - 1;
      if (left > 0) this.busLaneDepth.set(agentId, left);
      else this.busLaneDepth.delete(agentId);
      if (this.busLanes.get(agentId) === next) this.busLanes.delete(agentId);
      const pending = this.busCoalesced.get(laneKey);
      if (pending && !this.busLanes.has(agentId)) {
        this.busCoalesced.delete(laneKey);
        this.#scheduleBusTurn(agentId, pending.roomId, pending.threadId, pending.trigger);
      }
    });
  }

  async #runBusTurn(agentId, roomId, threadId, trigger) {
    const runtime = this.runtimes.get(agentId);
    const envelope = this.engine.envelopeFor(roomId, threadId, agentId, trigger);
    if (!runtime || !envelope) return;
    if (this.requireToolGate && !this.#agentToolProtected(agentId)) {
      this.audit.write({
        kind: "unprotected_tools_blocked",
        agentId,
        roomId,
        threadId,
        eventId: trigger.id,
      });
      this.#setInboxStatus(agentId, trigger.id, "skipped", "unprotected_tools");
      this.engine.setState(roomId, threadId, agentId, "error");
      this.onEvent?.({ type: "skip", agentId, roomId, threadId, reason: "unprotected_tools" });
      return;
    }
    this.engine.setState(roomId, threadId, agentId, "thinking");
    try {
      await this.#runTurn(agentId, runtime, envelope, null, true);
      const record = this.inbox.get(this.#inboxKey(agentId, trigger.id));
      if (record?.status === "read") {
        const turn = this.turnStore?.findByTrigger?.({
          roomId,
          threadId,
          triggerEventId: trigger.id,
          agentId,
        });
        if (turn?.status === "failed") {
          this.#setInboxStatus(agentId, trigger.id, "failed", turn.error ?? "turn failed");
        } else {
          this.#setInboxStatus(agentId, trigger.id, "processed");
        }
      }
    } catch (err) {
      this.#setInboxStatus(agentId, trigger.id, "failed", err.message);
      this.engine.setState(roomId, threadId, agentId, "error");
      throw err;
    }
  }

  async #dispatch(granted, dispatched = null) {
    let current = granted;
    while (current) {
      const { agentId, envelope, lease } = current;
      if (dispatched) dispatched.add(agentId);
      const runtime = this.runtimes.get(agentId);
      const roomId = envelope?.message?.roomId;
      const threadId = envelope?.message?.threadId ?? "main";
      if (!runtime) {
        this.audit.write({ kind: "no_runtime", agentId, roomId, threadId });
        this.#recordInbox(agentId, envelope.message);
        this.#setInboxStatus(agentId, envelope.message.id, "pending", "no_runtime");
        const res = this.engine.failTurn(roomId, threadId, agentId, "no runtime");
        current = res.granted;
        continue;
      }
      this.lastTurnUsage.delete(agentId);
      current = await this.#runTurn(agentId, runtime, envelope, lease);
      try {
        await this.onTurnEnd?.({
          agentId,
          roomId,
          threadId,
          usage: this.lastTurnUsage.get(agentId) ?? null,
        });
      } catch (err) {
        this.audit.write({ kind: "on_turn_end_error", agentId, roomId, error: String(err) });
      }
    }
  }

  /** Persist one TASK marker. Shared by the single- and multi-action paths. */
  async #applyTaskAction(action, { agentId, roomId, threadId }) {
    let created = null;
    let createError = null;
    try {
      created = await this.onTaskCreate?.({
        agentId,
        roomId,
        threadId,
        title: action.title,
        dueAt: action.dueAt,
        parentId: action.parentId,
        acceptance: action.acceptance,
        kind: action.kind,
        mode: action.mode,
      });
    } catch (err) {
      createError = String(err.message ?? err);
      this.audit.write({ kind: "task_create_error", agentId, error: String(err) });
    }
    if (created?.id) {
      this.audit.write({ kind: "task_create", agentId, taskId: created.id });
      return {
        type: "task",
        text: `已记录任务：${action.title}（${created.id}）`,
        intent: "task",
      };
    }
    if (!createError) {
      this.audit.write({
        kind: "task_create_rejected",
        agentId,
        title: action.title,
        reason: "handler returned no task id",
      });
    }
    return {
      type: "message",
      text: "任务未记录：创建未生效（标题为空、父任务不可用或服务端拒绝）。",
      intent: "chat",
    };
  }

  /** Persist one ASSIGN marker. Shared by the single- and multi-action paths. */
  async #applyAssignAction(action, { agentId, roomId, threadId }) {
    const targets = this.#resolveMentions(action.body ?? "", agentId).filter((id) => id !== agentId);
    const clean = String(action.body ?? "")
      .replace(/@[\p{L}\p{N}._=-]+(?::[A-Za-z0-9.-]+)?/gu, "")
      .replace(/\s+/g, " ")
      .trim();
    const parts = clean.split("|").map((part) => part.trim());
    const title = parts[0] || "";
    const dueAt = parts[1] || null;
    const dependsOn = [
      ...new Set(
        parts
          .slice(2)
          .join(" ")
          .match(/task-[a-z0-9-]+/gi) ?? [],
      ),
    ];
    if (!targets.length || !title) {
      return {
        type: "message",
        text: "指派失败：需要 @ 至少一个 agent，并写任务标题。",
        intent: "chat",
      };
    }
    let assigned = null;
    try {
      assigned = await this.onTaskAssign?.({
        agentId,
        roomId,
        threadId,
        targets,
        title,
        dueAt,
        dependsOn,
      });
    } catch (err) {
      this.audit.write({ kind: "task_assign_error", agentId, error: String(err) });
    }
    if (assigned?.created?.length) {
      const names = assigned.created.map(
        (task) => this.engine.agents.get(task.owner)?.displayName ?? task.owner,
      );
      this.audit.write({
        kind: "task_assigned",
        agentId,
        targets,
        title,
        taskIds: assigned.created.map((task) => task.id),
      });
      return {
        type: "message",
        text: `已指派 ${assigned.created.length} 个任务：${title}（${names.join("、")}）`,
        intent: "task",
      };
    }
    return {
      type: "message",
      text: `指派失败：${assigned?.error ?? "目标不可用"}`,
      intent: "chat",
    };
  }

  /** Persist one CLAIM/RELEASE marker. */
  async #applyClaimReleaseAction(action, { agentId, roomId, threadId, claimEpoch = null }) {
    const release = action.type === "release";
    const verb = release ? "释放" : "认领";
    const auditKind = release ? "task_release_error" : "task_claim_error";
    const taskId = String(action.taskId ?? "").trim();
    if (!taskId) {
      this.audit.write({ kind: auditKind, agentId, roomId, threadId, error: "missing task id" });
      return { type: "message", text: `${verb}失败：缺少任务 id。`, intent: "chat" };
    }
    let updated = null;
    let failed = false;
    try {
      updated = await (release ? this.onTaskRelease : this.onTaskClaim)?.({
        agentId,
        roomId,
        threadId,
        taskId,
        claimEpoch,
      });
    } catch (err) {
      failed = true;
      this.audit.write({
        kind: auditKind,
        agentId,
        roomId,
        threadId,
        taskId,
        error: String(err.message ?? err),
      });
    }
    if (updated?.noop) {
      return {
        type: "message",
        text: updated.reason === "not_found" ? "任务不存在，无需释放。" : "任务未认领，无需释放。",
        intent: "chat",
      };
    }
    if (updated?.stale) {
      return {
        type: "message",
        text: `${verb}失败：租约已变更（stale claim）。`,
        intent: "chat",
      };
    }
    const persistedId = String(updated?.task?.id ?? "").trim();
    if (!failed && persistedId) {
      return {
        type: "message",
        text: `${release ? "已释放任务" : "已认领任务"} ${persistedId}`,
        intent: "chat",
      };
    }
    if (!failed) {
      this.audit.write({
        kind: auditKind,
        agentId,
        roomId,
        threadId,
        taskId,
        error: "handler returned no persisted task id",
      });
    }
    return {
      type: "message",
      text: release
        ? "释放失败：任务不存在、未被认领或无权释放。"
        : "认领失败：任务不存在、不可认领或无权认领。",
      intent: "chat",
    };
  }

  /** Persist one ARTIFACT marker. */
  async #applyArtifactAction(action, { agentId, roomId, threadId, taskId, turnId, claimEpoch = null }) {
    try {
      const created = await this.onArtifact?.({
        agentId,
        roomId,
        threadId,
        taskId,
        claimEpoch,
        kind: action.kind,
        ref: action.ref,
        title: action.title,
      });
      if (created?.stale) {
        return {
          type: "message",
          text: "产物未登记：租约已变更，请重新认领后再提交。",
          intent: "chat",
        };
      }
      return {
        type: "message",
        text: created
          ? `产物已登记：${created.kind} ${created.ref}${created.title ? `（${created.title}）` : ""}`
          : "产物引用为空或未登记",
        intent: "chat",
      };
    } catch (err) {
      this.audit.write({ kind: "artifact_error", agentId, error: String(err), turnId: turnId ?? null });
      return { type: "message", text: `产物登记失败：${err.message}`, intent: "chat" };
    }
  }

  async #applySideAction(action, ctx) {
    if (action.type === "task") return this.#applyTaskAction(action, ctx);
    if (action.type === "assign") return this.#applyAssignAction(action, ctx);
    if (action.type === "claim" || action.type === "release") {
      return this.#applyClaimReleaseAction(action, ctx);
    }
    if (action.type === "artifact") return this.#applyArtifactAction(action, ctx);
    return null;
  }

  async #runTurn(agentId, runtime, envelope, lease = null, bus = false, recovered = false) {
    const {
      roomId,
      threadId = envelope.message.threadId ?? "main",
      id: triggerId,
      taskId,
    } = envelope.message;
    const leaseId = lease?.id ?? envelope?.floor?.leaseId ?? null;
    const floorVersion = lease?.floorVersion ?? envelope?.floor?.version ?? null;
    const fence = bus ? { bus: true } : { leaseId, floorVersion };
    const profile = this.engine.agents.get(agentId);
    if (profile?.paused) {
      this.audit.write({ kind: "paused_skip", agentId, roomId, threadId });
      this.#setInboxStatus(agentId, triggerId, "skipped", "paused");
      this.onEvent?.({ type: "skip", agentId, roomId, threadId, reason: "paused" });
      const res = this.engine.agentAct(roomId, threadId, agentId, {
        id: `paused-${fnv1a(agentId + ":" + triggerId)}`,
        type: "pass",
        ...fence,
      });
      return res.granted ?? null;
    }
    const budget = this.budgetCheck?.(agentId, roomId);
    if (budget?.exceeded) {
      this.audit.write({
        kind: "budget_skip",
        agentId,
        roomId,
        threadId,
        spent: budget.spent,
        cap: budget.cap,
        scope: budget.scope ?? "agent",
      });
      this.log(
        `[gateway] budget skip: ${agentId} scope=${budget.scope ?? "agent"} spent=${budget.spent.toFixed(3)} cap=${budget.cap}`,
      );
      this.#setInboxStatus(agentId, triggerId, "skipped", "budget");
      this.onEvent?.({ type: "skip", agentId, roomId, threadId, reason: "budget" });
      const res = this.engine.agentAct(roomId, threadId, agentId, {
        id: `budget-${fnv1a(agentId + ":" + triggerId)}`,
        type: "pass",
        ...fence,
      });
      return res.granted ?? null;
    }

    let resolved = null;
    try {
      resolved = this.executionProvider ? await this.executionProvider({ agentId, roomId, taskId }) : null;
    } catch (err) {
      this.audit.write({ kind: "execution_resolve_error", agentId, roomId, taskId, error: String(err) });
      resolved = {
        execution: null,
        claimantAgentId: null,
        blocker: { code: "execution_unresolved", message: err.message },
      };
    }
    const execution = resolved?.execution ?? null;
    const claimantAgentId = resolved?.claimantAgentId ?? null;
    const releaseLease = async (reason) => {
      if (!execution?.taskId) return;
      try {
        await this.onLeaseRelease?.({
          taskId: execution.taskId,
          agentId,
          workspaceId: execution.workspaceId,
          claimEpoch: execution.claimEpoch,
          reason,
        });
      } catch (err) {
        this.log(`[gateway] lease release failed: ${err.message}`);
      }
    };
    if (resolved?.blocker) {
      const message = resolved.blocker.message ?? resolved.blocker.code ?? "execution blocked";
      this.audit.write({
        kind: "execution_blocked",
        agentId,
        roomId,
        taskId: taskId ?? null,
        reason: resolved.blocker.code ?? "blocked",
        message,
      });
      this.#setInboxStatus(agentId, triggerId, "skipped", resolved.blocker.code ?? "blocked");
      this.#blockTaskForTrigger(agentId, roomId, threadId, triggerId, message, null, claimantAgentId);
      try {
        await this.onLeaseRelease?.({
          taskId,
          agentId,
          workspaceId: null,
          claimEpoch: null,
          reason: resolved.blocker.code ?? "blocked",
        });
      } catch (err) {
        this.log(`[gateway] lease release after execution block failed: ${err.message}`);
      }
      this.onEvent?.({ type: "turn_failed", agentId, roomId, threadId, reason: message });
      return this.engine.failTurn(roomId, threadId, agentId, message, { bus }).granted;
    }
    this.#recordTurn(agentId);
    const thread = this.engine.getThread(roomId, threadId);
    const turn = this.turnStore?.create({
      roomId,
      threadId,
      triggerEventId: triggerId,
      agentId,
      floorVersion: floorVersion ?? thread?.floor?.version ?? 0,
    });
    this.onEvent?.({ type: "turn_start", agentId, roomId, threadId });
    this.#setInboxStatus(agentId, triggerId, "read");
    const client = this.clients.get(agentId);
    let session;
    try {
      session = await runtime.ensureSession({ roomId, threadId }, execution);
      this.sessions.set(agentId, session);
    } catch (err) {
      this.audit.write({ kind: "session_error", agentId, error: String(err), turnId: turn?.id });
      this.onEvent?.({
        type: "turn_failed",
        agentId,
        roomId,
        threadId,
        reason: `session: ${err.message}`,
      });
      this.turnStore?.update(turn.id, { status: "failed", error: `session: ${err.message}` });
      await releaseLease("session_error");
      return this.engine.failTurn(roomId, threadId, agentId, `session: ${err.message}`, { bus }).granted;
    }

    const collected = [];
    let finalText = "";
    const trace = {
      schemaVersion: 1,
      text: "",
      prompt: "",
      tools: [],
      context: {
        roomId,
        threadId,
        triggerEventId: triggerId,
        agentId,
        taskId: taskId ?? null,
        workspaceId: execution?.workspaceId ?? null,
        cwd: execution?.cwd ?? null,
        mode: execution?.mode ?? null,
        claimEpoch: execution?.claimEpoch ?? null,
        recentCount: envelope.recentMessages?.length ?? 0,
        olderSummaryChars: String(envelope.olderSummary ?? "").length,
        threadRootId: envelope.threadRoot?.id ?? null,
      },
    };
    let sawDelta = false;
    let lastTraceSave = 0;
    let renewTimer = null;
    let leaseLost = null;
    const loseLease = (err) => {
      if (!execution?.taskId || leaseLost) return;
      leaseLost = new Error(`lease lost: ${err?.message ?? err}`);
      this.audit.write({
        kind: "lease_lost",
        agentId,
        taskId: execution.taskId,
        error: String(err?.message ?? err),
      });
      try {
        const current = this.sessions.get(agentId);
        Promise.resolve(runtime.interrupt?.(current)).catch(() => {});
      } catch {
        // best effort; the leaseLost flag still fails the turn
      }
    };
    const renewLease = () => {
      if (!execution?.taskId || leaseLost) return;
      try {
        const pending = this.onLeaseRenew?.({
          taskId: execution.taskId,
          agentId,
          workspaceId: execution.workspaceId,
          claimEpoch: execution.claimEpoch,
        });
        if (pending?.then) {
          pending
            .then((result) => {
              if (result && result.ok === false) {
                loseLease(new Error(result.error ?? "lease renewal failed"));
              }
            })
            .catch(loseLease);
        } else if (pending && pending.ok === false) {
          loseLease(new Error(pending.error ?? "lease renewal failed"));
        }
      } catch (err) {
        loseLease(err);
      }
    };
    if (execution?.taskId) {
      renewLease();
      if (this.leaseRenewMs > 0) {
        renewTimer = setInterval(renewLease, this.leaseRenewMs);
        renewTimer.unref?.();
      }
    }
    try {
      if (leaseLost) throw leaseLost;
      await client?.setTyping?.(roomId, true);
      this.turnStore?.update(turn.id, { status: "running" });
      this.#setDelivery(triggerId, roomId, agentId, "read");
      for await (const ev of runtime.send(session, envelope, execution)) {
        if (turn && this.interruptedTurns.has(turn.id)) break;
        if (leaseLost) throw leaseLost;
        if (ev.type === "message") {
          collected.push(ev.text);
          if (!sawDelta) trace.text = `${trace.text}${ev.text}`.slice(-16000);
        } else if (ev.type === "prompt") {
          trace.prompt = String(ev.text ?? "").slice(-16000);
        } else if (ev.type === "progress") {
          this.onEvent?.({ type: "progress", agentId, roomId, threadId });
        } else if (ev.type === "text_delta") {
          sawDelta = true;
          trace.text = `${trace.text}${ev.text}`.slice(-16000);
          this.onEvent?.({ type: "text_delta", agentId, roomId, threadId, text: ev.text });
        } else if (ev.type === "turn_end") finalText = ev.text ?? collected.join("");
        else if (ev.type === "usage") {
          this.lastTurnUsage.set(agentId, ev.usage ?? null);
          this.audit.write({
            kind: "usage",
            agentId,
            usage: ev.usage,
            costUsd: ev.costUsd,
            sessionId: ev.sessionId,
            roomId,
            turnId: turn?.id,
          });
          this.onUsage?.(agentId, Number(ev.costUsd) || 0, ev.usage, roomId);
        } else if (ev.type === "tool_use") {
          trace.tools.push({
            id: ev.id ?? null,
            name: ev.name,
            input: summarizeToolInput(ev.input),
            at: Date.now(),
          });
          if (trace.tools.length > 30) trace.tools.shift();
          this.audit.write({ kind: "tool_use", agentId, name: ev.name, input: ev.input });
          this.onEvent?.({
            type: "tool_use",
            agentId,
            roomId,
            threadId,
            id: ev.id ?? null,
            name: ev.name,
            input: ev.input,
          });
        } else if (ev.type === "tool_result") {
          const tool =
            [...trace.tools].reverse().find((item) => item.id && item.id === ev.toolUseId) ??
            trace.tools.at(-1);
          if (tool) {
            tool.output = String(ev.output ?? "").slice(0, 6000);
            tool.isError = Boolean(ev.isError);
          }
          this.audit.write({
            kind: "tool_result",
            agentId,
            toolUseId: ev.toolUseId,
            isError: ev.isError,
            output: String(ev.output ?? "").slice(0, 6000),
          });
          this.onEvent?.({
            type: "tool_result",
            agentId,
            roomId,
            threadId,
            toolUseId: ev.toolUseId,
            isError: ev.isError,
            output: ev.output,
          });
        }
        // Keep a partial trace on disk so an abrupt restart still leaves the
        // work-in-progress visible (the turn itself is not replayed).
        if ((ev.type === "text_delta" || ev.type === "tool_use") && Date.now() - lastTraceSave >= 5000) {
          lastTraceSave = Date.now();
          this.#saveTurnTrace(turn, trace);
        }
      }
      this.#saveTurnTrace(turn, trace);
    } catch (err) {
      this.#saveTurnTrace(turn, trace);
      this.audit.write({ kind: "turn_error", agentId, error: String(err), turnId: turn?.id });
      if (turn && this.interruptedTurns.has(turn.id)) {
        if (turn) this.interruptedTurns.delete(turn.id);
        this.turnStore?.update(turn.id, { status: "failed", error: "interrupted by human" });
        this.#blockTaskForTrigger(
          agentId,
          roomId,
          threadId,
          turn.triggerEventId ?? envelope.message.id,
          "interrupted by human",
          turn.id,
          claimantAgentId,
          execution?.claimEpoch ?? null,
        );
        await releaseLease("interrupted");
        this.onEvent?.({ type: "turn_failed", agentId, roomId, threadId, reason: "interrupted" });
        return this.engine.failTurn(roomId, threadId, agentId, "interrupted", { bus }).granted;
      }
      if (leaseLost) {
        this.turnStore?.update(turn?.id, { status: "failed", error: leaseLost.message });
        this.#blockTaskForTrigger(
          agentId,
          roomId,
          threadId,
          turn?.triggerEventId ?? envelope.message.id,
          leaseLost.message,
          turn?.id,
          claimantAgentId,
          execution?.claimEpoch ?? null,
        );
        await releaseLease("lease_lost");
        this.onEvent?.({ type: "turn_failed", agentId, roomId, threadId, reason: "lease_lost" });
        return this.engine.failTurn(roomId, threadId, agentId, leaseLost.message, { bus }).granted;
      }
      let retry = false;
      try {
        const recovery = await this.onTurnError?.({
          agentId,
          roomId,
          threadId,
          error: String(err.message ?? err),
          retried: recovered,
        });
        retry = Boolean(recovery?.retry) && !recovered;
      } catch (recoveryError) {
        this.audit.write({
          kind: "turn_recovery_error",
          agentId,
          error: String(recoveryError),
          turnId: turn?.id,
        });
      }
      if (retry) {
        this.audit.write({
          kind: "turn_retry",
          agentId,
          roomId,
          threadId,
          error: String(err.message ?? err),
          turnId: turn?.id,
        });
        return this.#runTurn(agentId, runtime, envelope, lease, bus, true);
      }
      this.onEvent?.({
        type: "turn_failed",
        agentId,
        roomId,
        threadId,
        reason: String(err.message ?? err),
      });
      this.turnStore?.update(turn.id, { status: "failed", error: err.message });
      this.#blockTaskForTrigger(
        agentId,
        roomId,
        threadId,
        turn?.triggerEventId ?? envelope.message.id,
        `turn error: ${err.message}`,
        turn?.id,
        claimantAgentId,
        execution?.claimEpoch ?? null,
      );
      await releaseLease("turn_error");
      return this.engine.failTurn(roomId, threadId, agentId, err.message, { bus }).granted;
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      await client?.setTyping?.(roomId, false);
    }
    if (!finalText) finalText = collected.join("");

    if (turn && this.interruptedTurns.has(turn.id)) {
      if (turn) this.interruptedTurns.delete(turn.id);
      this.turnStore?.update(turn.id, { status: "failed", error: "interrupted by human" });
      this.onEvent?.({ type: "turn_failed", agentId, roomId, threadId, reason: "interrupted" });
      await releaseLease("interrupted");
      return this.engine.failTurn(roomId, threadId, agentId, "interrupted", { bus }).granted;
    }

    if (
      /maximum context length|context_length_exceeded|too many tokens|requested \d+ tokens/i.test(finalText)
    ) {
      const message = `context overflow: ${finalText.slice(0, 300)}`;
      this.audit.write({ kind: "context_overflow", agentId, error: message, turnId: turn?.id });
      let retry = false;
      try {
        const recovery = await this.onTurnError?.({
          agentId,
          roomId,
          threadId,
          error: message,
          retried: recovered,
        });
        retry = Boolean(recovery?.retry) && !recovered;
      } catch (err) {
        this.audit.write({ kind: "turn_recovery_error", agentId, error: String(err) });
      }
      if (retry) {
        this.audit.write({ kind: "turn_retry", agentId, roomId, threadId, error: message });
        return this.#runTurn(agentId, runtime, envelope, lease, bus, true);
      }
      this.turnStore?.update(turn.id, { status: "failed", error: message });
      await releaseLease("context_overflow");
      return this.engine.failTurn(roomId, threadId, agentId, message, { bus }).granted;
    }

    const { actions, dropped } = parseReplyAllDetailed(finalText);
    // Side-effect markers (TASK/ASSIGN/CLAIM/RELEASE/ARTIFACT) are applied in
    // message order. Exactly one terminal action (the first non-side-effect
    // marker) supplies the room-facing effects; later terminals are dropped
    // with a receipt + audit. The terminal effect itself is evaluated after the
    // side effects; if a side effect appeared after it, that fact is audited.
    const sideTypes = new Set(["task", "assign", "claim", "release", "artifact"]);
    const sideResults = [];
    const droppedTerminals = [];
    let terminal = null;
    let sawTerminal = false;
    let sideEffectsAfterTerminal = 0;
    for (const item of actions) {
      if (sideTypes.has(item.type)) {
        if (sawTerminal) sideEffectsAfterTerminal += 1;
        sideResults.push(
          await this.#applySideAction(item, {
            agentId,
            roomId,
            threadId,
            taskId,
            turnId: turn?.id ?? null,
            claimEpoch: execution?.claimEpoch ?? null,
          }),
        );
      } else if (!terminal) {
        terminal = item;
        sawTerminal = true;
      } else {
        droppedTerminals.push(item);
      }
    }
    const action = terminal ?? { type: "pass" };
    let outbound;
    if (!terminal) {
      outbound = combineActionOutbounds(sideResults);
    } else if (action.type === "pass" || (action.type === "message" && !action.text.trim())) {
      outbound = { type: "pass" };
    } else if (action.type === "reaction") {
      try {
        const target = await client.getEvent(roomId, action.messageId);
        if (!target?.text) throw new Error("target message not found");
        await client.sendReaction(roomId, action.messageId, action.key);
        this.audit.write({
          kind: "reaction",
          agentId,
          roomId,
          messageId: action.messageId,
          key: action.key,
        });
        outbound = { type: "pass" };
      } catch (err) {
        this.audit.write({ kind: "reaction_error", agentId, error: String(err) });
        outbound = {
          type: "message",
          text: `Reaction 失败：${err.message}`,
          intent: "chat",
        };
      }
    } else if (action.type === "ack") {
      outbound = { type: "ack", messageId: action.messageId };
    } else if (action.type === "ask_human") {
      if (taskId) {
        try {
          await this.onTaskAwaiting?.({ taskId, agentId, roomId, summary: action.question });
          this.audit.write({ kind: "task_awaiting", agentId, taskId });
        } catch (err) {
          this.audit.write({ kind: "task_awaiting_error", agentId, taskId, error: String(err) });
        }
      }
      outbound = {
        type: "ask_human",
        question: action.question,
        text: action.question,
        intent: "ask_human",
        options: action.options ?? [],
      };
    } else if (action.type === "tool_request") {
      outbound = {
        type: "tool_request",
        text: `申请工具：${action.tool}${action.reason ? `（${action.reason}）` : ""}`,
        intent: "tool_request",
        tool: action.tool,
      };
    } else if (action.type === "task") {
      outbound = await this.#applyTaskAction(action, { agentId, roomId, threadId });
    } else if (action.type === "assign") {
      outbound = await this.#applyAssignAction(action, { agentId, roomId, threadId });
    } else if (action.type === "room_request") {
      const targets = this.#resolveMentions(action.body ?? "", agentId).filter((id) => id !== agentId);
      const kind = action.roomKind || (targets.length === 1 ? "dm" : "group");
      if (!targets.length || (kind === "dm" && targets.length !== 1)) {
        outbound = {
          type: "message",
          text:
            kind === "dm"
              ? "申请房间失败：私聊需要且只能 @ 一个 agent。"
              : "申请房间失败：需要 @ 至少一个 agent。",
          intent: "chat",
        };
      } else {
        const names = targets.map((id) => this.engine.agents.get(id)?.displayName ?? id);
        const name = kind === "group" ? action.roomName || `群聊-${names.join("-")}` : `私聊-${names[0]}`;
        let created = null;
        try {
          created = await this.onRoomRequest?.({
            agentId,
            roomId,
            roomKind: kind,
            roomName: name,
            targets,
            requester: envelope.message.sender,
            requesterKind: envelope.message.senderKind,
          });
        } catch (err) {
          this.audit.write({ kind: "room_create_error", agentId, error: String(err) });
        }
        if (created?.room) {
          outbound = {
            type: "room_created",
            text: `已创建${kind === "dm" ? "私聊" : "群"}「${created.room.name}」`,
            intent: "room_created",
          };
          this.audit.write({ kind: "room_created", agentId, roomId: created.room.id });
        } else {
          outbound = {
            type: "room_request",
            text:
              kind === "dm"
                ? `申请创建私聊：${names.map((n) => `@${n}`).join("、")}（人类可见）`
                : `申请创建群「${name}」：${names.map((n) => `@${n}`).join("、")}`,
            intent: "room_request",
            room: { kind, name, agentIds: targets },
          };
        }
      }
    } else if (action.type === "invite") {
      const members = this.engine.rooms.get(roomId)?.members ?? [];
      const targets = this.#resolveMentions(action.body ?? "", agentId).filter((id) => !members.includes(id));
      if (!targets.length) {
        outbound = {
          type: "message",
          text: "邀请失败：请 @ 至少一个不在本房间的 agent。",
          intent: "chat",
        };
      } else {
        let invited = null;
        try {
          invited = await this.onRoomInvite?.({ agentId, roomId, targets });
        } catch (err) {
          this.audit.write({ kind: "room_invite_error", agentId, roomId, error: String(err) });
        }
        if (invited?.added?.length) {
          const names = invited.added.map(
            (id) => this.engine.agents.get(id)?.displayName ?? String(id).replace(/^@/, ""),
          );
          outbound = {
            type: "message",
            text: `已邀请 ${names.join("、")} 加入本房间。`,
            intent: "chat",
          };
          this.audit.write({ kind: "room_invited", agentId, roomId, added: invited.added });
        } else {
          const reasons =
            invited?.skipped?.map((item) => `${item.id}: ${item.reason}`).join("；") ||
            invited?.error ||
            "没有权限，或目标不在同一 tenant";
          outbound = { type: "message", text: `邀请失败：${reasons}`, intent: "chat" };
        }
      }
    } else if (action.type === "claim" || action.type === "release") {
      outbound = await this.#applyClaimReleaseAction(action, { agentId, roomId, threadId });
    } else if (action.type === "block" || action.type === "fail") {
      const failed = action.type === "fail";
      outbound = {
        type: failed ? "failed" : "blocked",
        text: `${failed ? "任务失败" : "任务阻塞"}：${action.reason}`,
        intent: failed ? "failed" : "blocked",
      };
      if (taskId) {
        try {
          const updated = await (failed ? this.onTaskFailed : this.onTaskBlocked)?.({
            taskId,
            agentId,
            roomId,
            summary: action.reason,
            claimEpoch: execution?.claimEpoch ?? null,
          });
          if (updated && !updated.stale) {
            this.audit.write({ kind: failed ? "task_failed" : "task_blocked", agentId, taskId });
          }
        } catch (err) {
          this.audit.write({
            kind: "task_status_error",
            agentId,
            taskId,
            error: String(err),
          });
        }
      }
    } else if (action.type === "artifact") {
      outbound = await this.#applyArtifactAction(action, {
        agentId,
        roomId,
        threadId,
        taskId,
        turnId: turn?.id ?? null,
      });
    } else if (action.type === "done") {
      outbound = { type: "done", reason: action.reason, text: action.reason, intent: "done" };
      if (taskId) {
        try {
          const done = await this.onTaskDone?.({
            taskId,
            agentId,
            roomId,
            summary: action.reason,
            claimEpoch: execution?.claimEpoch ?? null,
          });
          if (done && !done.stale) this.audit.write({ kind: "task_done", agentId, taskId });
        } catch (err) {
          this.audit.write({ kind: "task_done_error", agentId, taskId, error: String(err) });
        }
      }
    } else if (action.type === "message") {
      outbound = {
        type: "message",
        text: action.text,
        intent: action.intent ?? "chat",
        ...(action.options?.length ? { options: action.options } : {}),
        ...(action.question ? { question: action.question } : {}),
      };
    } else {
      outbound = { type: "message", text: action.text, intent: "chat" };
    }
    if (terminal && sideResults.length) {
      const prefix = sideResults
        .map((item) => String(item?.text ?? "").trim())
        .filter(Boolean)
        .join("\n");
      if (prefix) {
        if (outbound.type === "pass") {
          // A PASS reply would silently hide side effects; surface receipts.
          outbound = { type: "message", text: prefix, intent: "task" };
        } else {
          outbound.text = `${prefix}\n${outbound.text ?? ""}`.trim();
        }
      }
    }
    const droppedNotes = [];
    if (dropped > 0) {
      this.audit.write({ kind: "reply_markers_truncated", agentId, dropped });
      droppedNotes.push(`另有 ${dropped} 个标记超出单条回复动作标记上限未处理`);
    }
    if (droppedTerminals.length) {
      const labels = droppedTerminals.map((item) => (item.decision ? "DECISION" : item.type.toUpperCase()));
      const types = droppedTerminals.map((item) => (item.decision ? "decision" : item.type));
      this.audit.write({ kind: "reply_actions_dropped", agentId, types });
      droppedNotes.push(`忽略后续动作：${labels.join("、")}`);
    }
    if (sideEffectsAfterTerminal > 0) {
      this.audit.write({
        kind: "reply_actions_reordered",
        agentId,
        terminal: terminal?.type ?? null,
        sideEffectsAfterTerminal,
      });
    }
    if (droppedNotes.length) {
      const note = `（${droppedNotes.join("；")}）`;
      if (outbound.type === "pass") outbound = { type: "message", text: note, intent: "chat" };
      else outbound.text = `${outbound.text ?? ""}\n${note}`.trim();
    }
    // The engine renders done/blocked/failed messages from `reason`, while the
    // transport sends `text`; keep both on the merged room-facing receipt.
    if (["done", "blocked", "failed"].includes(outbound.type)) {
      outbound.reason = outbound.text;
    }
    // The engine renders ask_human text from `question`; keep the prefixed
    // receipts visible while preserving the options.
    if (outbound.type === "ask_human") {
      outbound.question = outbound.text;
    }
    // Multi-action turns must not trip the prose-based auto-close heuristic;
    // their terminal path already owns completion.
    const multiAction = sideResults.length > 0 || dropped > 0 || droppedTerminals.length > 0;
    const mentions = this.#resolveMentions(outbound.text ?? "", agentId);
    // A task owner may report a strong completion in prose instead of using
    // DONE:. Close the task so it does not stay active forever; keep DONE as
    // the explicit path and skip partial/blocked/next-step reports.
    if (outbound.type === "message" && taskId && !multiAction && this.#strongTaskCompletion(outbound.text)) {
      try {
        const done = await this.onTaskDone?.({
          taskId,
          agentId,
          roomId,
          summary: outbound.text,
          claimEpoch: execution?.claimEpoch ?? null,
        });
        if (done && !done.stale) this.audit.write({ kind: "task_auto_done", agentId, taskId });
      } catch (err) {
        this.audit.write({ kind: "task_auto_done_error", agentId, taskId, error: String(err) });
      }
    }
    // Completion feedback: if this looks like a substantive result, make sure
    // the human/agent who triggered the turn is mentioned, so the assigner
    // gets a notification instead of having to poll the room.
    const requester = envelope.message?.sender;
    const resultLike =
      outbound.type === "done" ||
      /(已落盘|已完成|完成|已修复|已提交|已处理|PASS|commit|DONE|done|BLOCKED|阻塞|失败|请在)/i.test(
        outbound.text ?? "",
      );
    // If this turn was explicitly addressed to me, my answer is an answer to
    // that asker; visible @ keeps the conversation chain alive even when the
    // text is a short confirmation rather than a result report.
    const addressedToMe = (envelope.message?.mentions ?? []).includes(agentId);
    // Task-scoped DONE already produces task_done_notify for the assigner;
    // don't add a second requester/leader receipt to the same completion.
    const taskDoneReceipt = outbound.type === "done" && Boolean(taskId);
    if (
      !taskDoneReceipt &&
      outbound.type !== "pass" &&
      requester &&
      requester !== agentId &&
      (resultLike || addressedToMe)
    ) {
      // Notify the person/agent who asked, and (for results) the room leader
      // who owns the next-step decision.
      const meta = this.roomMetaProvider?.(roomId) ?? null;
      const targets = [requester];
      if (
        resultLike &&
        meta?.leaderId &&
        meta.leaderId !== agentId &&
        this.engine.agents.get(meta.leaderId)?.kind === "agent"
      ) {
        targets.push(meta.leaderId);
      }
      const prefixes = [];
      for (const id of new Set(targets)) {
        const name = this.engine.agents.get(id)?.displayName ?? String(id).replace(/^@/, "").split(":")[0];
        if (!mentions.includes(id)) mentions.push(id);
        if (!String(outbound.text ?? "").includes(`@${name}`)) prefixes.push(`@${name}`);
      }
      if (prefixes.length) {
        outbound.text = `${prefixes.join(" ")} ${outbound.text ?? ""}`.trim();
      }
      this.audit.write({
        kind: "requester_notified",
        agentId,
        requester,
        leaderId: meta?.leaderId ?? null,
        targets: [...new Set(targets)],
        roomId,
        threadId,
        turnId: turn?.id,
      });
    }
    // Fencing: the turn captured a lease when it was granted. A timeout,
    // interrupt, or re-grant since then means this result is stale even if
    // the same agent currently holds the floor again.
    const stale = bus ? null : this.engine.fenceReason(roomId, threadId, agentId, fence);
    if (stale) {
      this.audit.write({
        kind: "stale_reply",
        agentId,
        reason: stale,
        leaseId,
        floorVersion,
        text: outbound.text,
        turnId: turn?.id,
      });
      this.onEvent?.({ type: "turn_failed", agentId, roomId, threadId, reason: "floor lost" });
      this.turnStore?.update(turn.id, { status: "failed", error: "floor lost" });
      return null;
    }
    let messageId = `local-${fnv1a(agentId + ":" + triggerId)}`;

    if (outbound.type === "ack") {
      const ackId = String(outbound.messageId ?? "").trim();
      if (!ackId) {
        this.audit.write({ kind: "ack_invalid", agentId, roomId, threadId, turnId: turn?.id });
        return null;
      }
      this.audit.write({
        kind: "message_ack",
        agentId,
        roomId,
        threadId,
        messageId: ackId,
        turnId: turn?.id,
      });
      this.onEvent?.({
        type: "ack",
        agentId,
        roomId,
        threadId,
        messageId: ackId,
        turnId: turn?.id ?? null,
      });
      this.#setDelivery(triggerId, roomId, agentId, "processed");
      const ackAct = this.engine.agentAct(roomId, threadId, agentId, {
        id: `ack-${fnv1a(agentId + ":" + triggerId)}`,
        type: "pass",
        text: "",
        mentions,
        ...fence,
      });
      if (ackAct?.accepted === false) {
        this.audit.write({
          kind: "stale_reply",
          agentId,
          reason: ackAct.reason,
          turnId: turn?.id,
        });
        this.turnStore?.update(turn.id, { status: "failed", error: ackAct.reason ?? "stale ack" });
        return null;
      }
      this.turnStore?.update(turn.id, { status: "sent", outboundEventId: null });
      return null;
    }

    if (outbound.type !== "pass" && (outbound.text ?? "").trim()) {
      const txnId = `ai-${fnv1a(agentId + ":" + triggerId)}`;
      try {
        const sent = await client.send(roomId, {
          threadId,
          text: outbound.text,
          intent: outbound.intent,
          tool: outbound.tool,
          room: outbound.room,
          options: outbound.options,
          question: outbound.question,
          turnId: turn?.id,
          schemaVersion: "1",
          correlationId: triggerId,
          mentions,
          txnId,
        });
        messageId = sent.eventId;
        this.processed.add(messageId);
      } catch (err) {
        this.audit.write({ kind: "send_error", agentId, error: String(err), turnId: turn?.id });
        this.onEvent?.({
          type: "turn_failed",
          agentId,
          roomId,
          threadId,
          reason: `send: ${err.message}`,
        });
        this.turnStore?.update(turn.id, { status: "failed", error: `send: ${err.message}` });
        this.#blockTaskForTrigger(
          agentId,
          roomId,
          threadId,
          triggerId,
          `send failed: ${err.message}`,
          turn?.id,
          claimantAgentId,
          execution?.claimEpoch ?? null,
        );
        return this.engine.failTurn(roomId, threadId, agentId, `send: ${err.message}`, { bus }).granted;
      }
    }

    const act = this.engine.agentAct(roomId, threadId, agentId, {
      id: messageId,
      ...outbound,
      mentions,
      ...fence,
    });
    if (act.duplicate) {
      this.turnStore?.update(turn.id, { status: "sent", outboundEventId: messageId });
      return null;
    }
    if (act.accepted === false) {
      this.audit.write({
        kind: "stale_reply",
        agentId,
        reason: act.reason,
        leaseId,
        floorVersion,
        text: outbound.text,
        turnId: turn?.id,
      });
      this.onEvent?.({
        type: "turn_failed",
        agentId,
        roomId,
        threadId,
        reason: act.reason ?? "stale reply",
      });
      this.turnStore?.update(turn.id, { status: "failed", error: act.reason ?? "stale reply" });
      return null;
    }
    if (act.message) this.#initDelivery(act.message);
    this.#setDelivery(triggerId, roomId, agentId, "processed");
    if (bus && act.wake?.length) {
      const nextTrigger = act.message ?? envelope.message;
      const targets = this.#filterWake(roomId, { wake: act.wake, message: nextTrigger });
      for (const target of new Set(targets)) {
        this.#scheduleBusTurn(target, roomId, threadId, nextTrigger);
      }
    }
    this.audit.write({
      kind: "outbound",
      agentId,
      messageId,
      type: outbound.type,
      text: outbound.text,
      mentions,
      intent: outbound.intent,
      turnId: turn?.id,
    });
    this.turnStore?.update(turn.id, { status: "sent", outboundEventId: messageId });
    this.onEvent?.({
      type: "turn_end",
      agentId,
      roomId,
      threadId,
      text: outbound.text ?? "",
      pass: outbound.type === "pass",
      messageId,
    });
    return act.granted ?? null;
  }

  /** Download room media once so agent runtimes can Read a local file. */
  async #cacheMedia(ev, client) {
    if (!this.mediaDir || !ev?.url || !client?.downloadMedia) return null;
    const cached = this.mediaCache.get(ev.url);
    if (cached) return cached;
    const match = String(ev.url).match(/^mxc:\/\/([^/]+)\/(.+)$/);
    if (!match) return null;
    const [, serverName, mediaId] = match;
    try {
      const media = await client.downloadMedia(serverName, mediaId);
      mkdirSync(this.mediaDir, { recursive: true });
      const ext = MEDIA_EXT[media.contentType] ?? (ev.msgtype === "m.image" ? ".img" : ".bin");
      const file = join(this.mediaDir, `${mediaId}${ext}`);
      if (!existsSync(file)) writeFileSync(file, media.body);
      const promptPath = file.replaceAll("\\", "/");
      this.mediaCache.set(ev.url, promptPath);
      return promptPath;
    } catch (err) {
      this.log(`[gateway] media cache failed: ${err.message}`);
      return null;
    }
  }

  #strongTaskCompletion(text) {
    const t = String(text ?? "");
    if (!/(已落盘|已完成|已修复|已提交|已处理|PASS|worktree clean|commit\s+[0-9a-f]{7,})/i.test(t)) {
      return false;
    }
    // Do not auto-close on partial/progress/blocked reports.
    return !/(未完成|尚未|未落盘|未修复|未提交|未验证|待验证|待测|部分|阶段|第一批|阻塞|失败|blocked|待办|下一步|剩余|not complete|remaining)/i.test(
      t,
    );
  }

  #isAck(text) {
    const t = String(text ?? "")
      .trim()
      .toLowerCase();
    if (!t) return true;
    const stop = new Set([
      "ok",
      "okay",
      "k",
      "收到",
      "好的",
      "好",
      "谢谢",
      "谢了",
      "thanks",
      "thank you",
      "thx",
      "👍",
      "👌",
      "🙏",
    ]);
    return stop.has(t) || /^[\p{Extended_Pictographic}\s]+$/u.test(t);
  }

  /** Return a skip reason, or null when the agent may take a turn. */
  #triageSkip(agent, message, attention) {
    if (["direct_mention", "reply", "task_owner"].includes(attention)) return null;
    const cfg = { ...this.triage, ...(agent.triage ?? {}) };
    if (cfg.skipAcks && message.senderKind === "human" && this.#isAck(message.text)) {
      return "ack";
    }
    const now = this.now();
    const last = this.lastTurnAt.get(agent.id);
    if (last !== undefined && now - last < cfg.cooldownMs) return "cooldown";
    const times = (this.turnTimes.get(agent.id) ?? []).filter((t) => t > now - 3_600_000);
    this.turnTimes.set(agent.id, times);
    if (cfg.maxTurnsPerHour > 0 && times.length >= cfg.maxTurnsPerHour) return "hourly_cap";
    return null;
  }

  #agentToolProtected(agentId) {
    const agent = this.engine.agents.get(agentId);
    if (!agent) return true;
    if ((agent.toolsMode ?? "off") === "off") return true;
    return Boolean(agent.toolGate) && ["claude", "codex"].includes(agent.runtime);
  }

  #markRevisionStale(roomId, targetId, revisionKind) {
    if (!this.turnStore) return 0;
    const active = this.turnStore
      .list({ limit: 2000 })
      .filter(
        (turn) =>
          turn.roomId === roomId &&
          ["received", "granted", "running", "awaiting_approval"].includes(turn.status),
      );
    for (const turn of active) {
      const trace = turn.trace ?? {};
      const context = {
        ...(trace.context ?? {}),
        revisionStale: true,
        revisedTargetId: targetId,
        revisionKind,
      };
      this.turnStore.update(turn.id, {
        trace: {
          schemaVersion: trace.schemaVersion ?? 1,
          text: trace.text ?? "",
          prompt: trace.prompt ?? "",
          tools: trace.tools ?? [],
          context,
        },
      });
      this.audit.write({
        kind: "turn_revision_stale",
        turnId: turn.id,
        agentId: turn.agentId,
        roomId,
        targetId,
        revisionKind,
      });
      this.onEvent?.({ type: "turn_revision_stale", turnId: turn.id, agentId: turn.agentId, roomId });
    }
    return active.length;
  }

  #saveTurnTrace(turn, trace) {
    if (!turn || !this.turnStore) return;
    const text = String(trace?.text ?? "").trim();
    const tools = (Array.isArray(trace?.tools) ? trace.tools : []).slice(-20).map((tool) => ({
      id: tool.id ?? null,
      name: String(tool.name ?? ""),
      input: tool.input ?? null,
      output: String(tool.output ?? "").slice(-3000),
      isError: Boolean(tool.isError),
      at: tool.at ?? null,
    }));
    if (!text && !tools.length && !trace?.context) return;
    try {
      this.turnStore.update(turn.id, {
        trace: {
          schemaVersion: trace.schemaVersion ?? 1,
          text: text.slice(-16000),
          prompt: String(trace.prompt ?? "").slice(-16000),
          tools,
          ...(trace.context ? { context: { ...trace.context, ...(turn.trace?.context ?? {}) } } : {}),
        },
      });
    } catch (err) {
      this.audit.write({
        kind: "turn_trace_error",
        agentId: turn.agentId,
        turnId: turn.id,
        error: String(err),
      });
    }
  }

  #recordTurn(agentId) {
    const now = this.now();
    this.lastTurnAt.set(agentId, now);
    const times = (this.turnTimes.get(agentId) ?? []).filter((t) => t > now - 3_600_000);
    times.push(now);
    this.turnTimes.set(agentId, times);
  }

  #resolveMentions(text, selfId) {
    return parseMentionIds(text, [...this.engine.agents.keys()], {
      excludeId: selfId,
      localpartOf: (id) => String(id).replace(/^@/, "").split(":")[0],
      displayNameOf: (id) => this.engine.agents.get(id)?.displayName ?? "",
      agentOf: (id) => this.engine.agents.get(id),
    });
  }

  /**
   * Room-level speaking mode is applied on top of per-agent wake policies:
   * all      - keep every engine wake
   * mentions - only direct mentions/replies/task owners run
   * lead     - for a human message without mentions, only the leader runs;
   *            leader can @ others to bring them in.
   */
  #filterWake(roomId, result) {
    const meta = this.roomMetaProvider?.(roomId) ?? null;
    const mode = meta?.speakingMode ?? "all";
    const wake = [...(result.wake ?? [])];
    const explicit = (agentId) =>
      ["direct_mention", "reply", "task_owner"].includes(this.engine.attentionFor(agentId, result.message));
    const explicitWake = wake.filter(explicit);
    // In a room with more than one human, an unaddressed human message is
    // usually human-to-human conversation, not a request for an agent. Stay
    // silent; @/reply/task is the explicit way to wake an agent.
    if (result.message.senderKind === "human" && !explicitWake.length && meta?.kind !== "dm") {
      const members = this.engine.rooms.get(roomId)?.members ?? [];
      const humanCount = members.filter((id) => this.engine.agents.get(id)?.kind === "human").length;
      if (humanCount > 1) {
        this.audit.write({
          kind: "human_unaddressed_silent",
          roomId,
          eventId: result.message.id,
          text: result.message.text,
        });
        return [];
      }
    }
    // A DM is a direct channel even under bus/mention-only mode: a human
    // message with no @ should wake the agent peer (if any).
    if (meta?.kind === "dm" && result.message.senderKind === "human" && !explicitWake.length) {
      const members = this.engine.rooms.get(roomId)?.members ?? [];
      const peers = members.filter(
        (id) => id !== result.message.sender && this.engine.agents.get(id)?.kind === "agent",
      );
      if (peers.length) return peers;
    }
    if (mode === "all") return wake;
    if (mode === "mentions") return explicitWake;
    if (result.message.senderKind !== "human") return explicitWake;
    // A human reply/@/task assignment is a direct address and must win over
    // the leader fallback. Otherwise "reply to Claude Dev" would be routed to
    // whoever happens to be room leader.
    const addressed = explicitWake;
    if (addressed.length) return addressed;
    const members = this.engine.rooms.get(roomId)?.members ?? [];
    const leader =
      meta?.leaderId &&
      members.includes(meta.leaderId) &&
      this.engine.agents.get(meta.leaderId)?.kind === "agent"
        ? meta.leaderId
        : (members.find((id) => this.engine.agents.get(id)?.kind === "agent") ?? null);
    return leader ? [leader] : [];
  }

  #tick() {
    if (!this.running) return;
    if (this.autoReplay && this.now() - this.lastAutoReplayAt >= this.autoReplayIntervalMs) {
      this.lastAutoReplayAt = this.now();
      this.replayInbox({ limit: 10, statuses: ["pending"], reason: "auto_replay" }).catch((err) =>
        this.log(`[gateway] auto replay failed: ${err.message}`),
      );
    }
    if (this.autoRetry && this.now() - this.lastAutoRetryAt >= this.autoRetryIntervalMs) {
      this.lastAutoRetryAt = this.now();
      this.replayInbox({ limit: 5, statuses: ["failed"], reason: "auto_retry" }).catch((err) =>
        this.log(`[gateway] auto retry failed: ${err.message}`),
      );
    }
    this.#maybeRefreshMembers();
    const results = this.engine.tick(this.now());
    for (const r of results) {
      if (r.type === "turn_timeout") {
        const timeoutTurn = this.turnStore?.findActive?.({
          roomId: r.roomId,
          threadId: r.threadId,
          agentId: r.agentId,
        });
        if (timeoutTurn) {
          this.turnStore.update(timeoutTurn.id, { status: "failed", error: "turn timeout" });
          if (timeoutTurn.triggerEventId) {
            this.#setInboxStatus(r.agentId, timeoutTurn.triggerEventId, "failed", "turn timeout");
            this.#blockTaskForTrigger(
              r.agentId,
              r.roomId,
              r.threadId,
              timeoutTurn.triggerEventId,
              "turn timeout",
              timeoutTurn.id,
            );
          }
        }
        this.audit.write({ kind: "turn_timeout", ...r, turnId: timeoutTurn?.id });
        const runtime = this.runtimes.get(r.agentId);
        const session = this.sessions.get(r.agentId);
        Promise.resolve(runtime?.interrupt?.(session)).catch((err) =>
          this.log(`[gateway] interrupt ${r.agentId} failed: ${err.message}`),
        );
        this.log(`[gateway] turn timeout: ${r.agentId}`);
      } else if (r.type === "granted" && r.grant) {
        this.#enqueue(() => this.#dispatch(r.grant, new Set())).catch((err) =>
          this.log(`[gateway] dispatch after timeout failed: ${err.message}`),
        );
      } else if (r.type === "quiescent") {
        this.audit.write({ kind: "quiescent", thread: r.thread });
        this.log(`[gateway] quiescent: ${r.thread}`);
      } else {
        this.audit.write({ kind: r.type, ...r });
      }
    }
  }

  async health() {
    const agents = {};
    for (const [id, runtime] of this.runtimes) {
      agents[id] = { capabilities: runtime.capabilities?.(), health: await runtime.health?.() };
    }
    return {
      running: this.running,
      rooms: [...this.engine.rooms.keys()],
      since: Object.fromEntries(this.since),
      agents,
    };
  }
}
