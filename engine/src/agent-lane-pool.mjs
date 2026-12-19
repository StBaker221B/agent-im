// Per-agent lane session ownership for the P2 session safety layer.
// Pool slots are bound to one lane for their lifetime; rebinding a job slot
// to a different lane first interrupts/closes the previous session.

export function runtimeParallelCapability(runtime, { runtimeName = null } = {}) {
  let raw = null;
  try {
    raw = runtime?.capabilities?.() ?? null;
  } catch {
    raw = null;
  }
  if (!raw) {
    return {
      available: false,
      multi_session: false,
      interrupt: false,
      parallelEligible: false,
      reasons: ["runtime_unavailable"],
    };
  }
  const multiSession = Boolean(raw.multi_session);
  const interrupt = Boolean(raw.interrupt);
  const reasons = [];
  if (runtimeName === "script") reasons.push("script_runtime");
  if (!multiSession) reasons.push("multi_session");
  if (!interrupt) reasons.push("interrupt");
  return {
    available: true,
    multi_session: multiSession,
    interrupt,
    parallelEligible: runtimeName !== "script" && multiSession && interrupt,
    reasons,
  };
}

export class AgentLanePool {
  constructor({
    agentId,
    runtime,
    runtimeName = null,
    sessionScope = "room",
    maxSessions = 8,
    idleTtlMs = 30 * 60_000,
    now = () => Date.now(),
    onEvent = null,
    log = () => {},
  } = {}) {
    if (!agentId) throw new Error("AgentLanePool requires agentId");
    if (!runtime) throw new Error("AgentLanePool requires runtime");
    this.agentId = agentId;
    this.runtime = runtime;
    this.runtimeName = runtimeName;
    this.sessionScope = sessionScope;
    this.maxSessions = Math.max(1, Number(maxSessions) || 8);
    this.idleTtlMs = Math.max(0, Number(idleTtlMs) || 0);
    this.now = now;
    this.onEvent = onEvent;
    this.log = log;
    this.capability = runtimeParallelCapability(runtime, { runtimeName });
    this.slots = new Map();
    this.laneSlots = new Map();
    this.jobSlots = new Map();
    this.slotSeq = 0;
    this.closed = false;
  }

  async #closeSlot(slot, reason) {
    if (!slot.interrupted) {
      try {
        await Promise.resolve(this.runtime.interrupt?.(slot.sessionRef));
        slot.interrupted = true;
      } catch (err) {
        this.onEvent?.({
          type: "slot_cleanup_error",
          agentId: this.agentId,
          laneKey: slot.laneKey,
          slotId: slot.slotId,
          reason,
          error: String(err?.message ?? err),
        });
        this.log(`[lane-pool] cleanup failed ${this.agentId} ${slot.slotId}: ${err.message}`);
      }
    }
    try {
      await Promise.resolve(this.runtime.releaseSession?.(slot.sessionRef));
    } catch (err) {
      this.onEvent?.({
        type: "slot_cleanup_error",
        agentId: this.agentId,
        laneKey: slot.laneKey,
        slotId: slot.slotId,
        reason,
        phase: "release_session",
        error: String(err?.message ?? err),
      });
      this.log(`[lane-pool] session release failed ${this.agentId} ${slot.slotId}: ${err.message}`);
    }
    this.slots.delete(slot.slotId);
    if (this.laneSlots.get(slot.laneKey) === slot) this.laneSlots.delete(slot.laneKey);
    for (const jobSlotId of slot.activeJobs) this.jobSlots.delete(jobSlotId);
    slot.activeJobs.clear();
  }

  async prune({ force = false } = {}) {
    if (this.closed) return [];
    const now = this.now();
    const idle = [...this.slots.values()]
      .filter((slot) => slot.activeJobs.size === 0)
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt);
    const victims = [];
    const targetSize = force ? Math.max(0, this.maxSessions - 1) : this.maxSessions;
    let remaining = this.slots.size;
    for (const slot of idle) {
      const expired = this.idleTtlMs > 0 && now - slot.lastUsedAt >= this.idleTtlMs;
      const overCapacity = remaining > targetSize;
      if (expired || overCapacity) {
        victims.push(slot);
        remaining -= 1;
      }
    }
    for (const slot of victims) await this.#closeSlot(slot, "idle_eviction");
    return victims.map((slot) => slot.slotId);
  }

  async acquire({ jobSlotId, laneKey, ctx = {}, execution = null } = {}) {
    if (this.closed) throw new Error("lane pool closed");
    if (!laneKey) throw new Error("laneKey required");
    await this.prune();
    const previousJob = this.jobSlots.get(jobSlotId);
    if (previousJob && previousJob.laneKey !== laneKey) {
      await this.release(jobSlotId, { discard: true, reason: "slot_rebound" });
    }
    let slot = this.laneSlots.get(laneKey);
    if (slot && slot.activeJobs.size && !slot.activeJobs.has(jobSlotId)) {
      throw new Error("lane session is already active");
    }
    const createdSlot = !slot;
    if (!slot) {
      if (this.slots.size >= this.maxSessions) {
        const evicted = await this.prune({ force: true });
        if (!evicted.length) throw new Error("lane session capacity reached");
      }
      slot = {
        slotId: `lane-session-${++this.slotSeq}`,
        laneKey,
        sessionRef: null,
        activeJobs: new Set(),
        lastUsedAt: this.now(),
        cancelled: false,
        cancelReason: null,
        interrupted: false,
      };
      this.slots.set(slot.slotId, slot);
      this.laneSlots.set(laneKey, slot);
    }
    const ensureCtx = {
      ...ctx,
      agentId: this.agentId,
      laneKey,
      slotId: slot.slotId,
      forceLaneSession: true,
    };
    let sessionRef;
    try {
      sessionRef = await this.runtime.ensureSession(ensureCtx, execution);
    } catch (err) {
      if (createdSlot) {
        this.slots.delete(slot.slotId);
        if (this.laneSlots.get(laneKey) === slot) this.laneSlots.delete(laneKey);
      }
      throw err;
    }
    slot.sessionRef = sessionRef;
    slot.lastUsedAt = this.now();
    slot.activeJobs.add(jobSlotId);
    this.jobSlots.set(jobSlotId, slot);
    return {
      slotId: slot.slotId,
      laneKey,
      sessionRef,
      forceLaneSession: true,
    };
  }

  sessionForJob(jobSlotId) {
    return this.jobSlots.get(jobSlotId)?.sessionRef ?? null;
  }

  activeCount() {
    return [...this.slots.values()].filter((slot) => slot.activeJobs.size > 0).length;
  }

  async interruptJob(jobSlotId, { reason = "interrupted" } = {}) {
    const slot = this.jobSlots.get(jobSlotId);
    if (!slot?.sessionRef) return null;
    slot.cancelled = true;
    slot.cancelReason = reason;
    if (!slot.interrupted) {
      await Promise.resolve(this.runtime.interrupt?.(slot.sessionRef));
      slot.interrupted = true;
    }
    return slot.sessionRef;
  }

  async release(jobSlotId, { discard = false, reason = "completed" } = {}) {
    const slot = this.jobSlots.get(jobSlotId);
    if (!slot) return null;
    slot.activeJobs.delete(jobSlotId);
    this.jobSlots.delete(jobSlotId);
    slot.lastUsedAt = this.now();
    if (discard || slot.cancelled) {
      await this.#closeSlot(slot, slot.cancelled ? (slot.cancelReason ?? reason) : reason);
    }
    return slot.slotId;
  }

  async close() {
    this.closed = true;
    for (const slot of [...this.slots.values()]) {
      await this.#closeSlot(slot, "pool_closed");
    }
  }

  snapshot() {
    return {
      agentId: this.agentId,
      runtimeName: this.runtimeName,
      sessionScope: this.sessionScope,
      capability: { ...this.capability, reasons: [...this.capability.reasons] },
      closed: this.closed,
      activeSlots: this.activeCount(),
      slots: [...this.slots.values()].map((slot) => ({
        slotId: slot.slotId,
        laneKey: slot.laneKey,
        activeJobs: slot.activeJobs.size,
        hasSession: Boolean(slot.sessionRef),
        lastUsedAt: slot.lastUsedAt,
      })),
    };
  }
}
