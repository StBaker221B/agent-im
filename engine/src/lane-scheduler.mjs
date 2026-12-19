// Pure lane scheduling state for the mock-gated P1 integration.
// No runtime, Promise, session, or persistent state lives here.

export const LANE_PRIORITY = Object.freeze({
  protected: 0,
  task: 1,
  agent: 2,
  ordinary: 3,
  selfCheck: 4,
});

export function laneKeyFor({ agentId, roomId, threadId = "main" }) {
  return `${agentId}|${roomId}|${threadId || "main"}`;
}

function isHumanProtected(agentId, trigger) {
  if (!trigger || trigger.senderKind !== "human") return false;
  return Boolean((Array.isArray(trigger.mentions) && trigger.mentions.includes(agentId)) || trigger.replyTo);
}

function jobPriority(agentId, trigger) {
  if (isHumanProtected(agentId, trigger)) return LANE_PRIORITY.protected;
  if (
    trigger?.taskId ||
    trigger?.wakeKey ||
    trigger?.automation ||
    ["task", "automation", "agent_wake"].includes(trigger?.intent)
  ) {
    return LANE_PRIORITY.task;
  }
  if (
    trigger?.senderKind === "agent" &&
    ((Array.isArray(trigger.mentions) && trigger.mentions.includes(agentId)) || trigger.replyTo)
  ) {
    return LANE_PRIORITY.agent;
  }
  if (trigger?.intent === "self_check" || trigger?.sender === "system") {
    return LANE_PRIORITY.selfCheck;
  }
  return LANE_PRIORITY.ordinary;
}

function isTaskLike(trigger) {
  return Boolean(
    trigger?.taskId ||
    trigger?.wakeKey ||
    trigger?.automation ||
    ["task", "automation", "agent_wake"].includes(trigger?.intent),
  );
}

function isSelfCheck(trigger) {
  return (
    trigger?.intent === "self_check" || (trigger?.sender === "system" && trigger?.intent !== "automation")
  );
}

function protectedEntry(agentId, trigger) {
  if (!trigger?.id || !isHumanProtected(agentId, trigger)) return null;
  return {
    id: trigger.id,
    sender: trigger.sender ?? null,
    senderKind: "human",
    createdAt: trigger.createdAt ?? null,
    text: String(trigger.text ?? "").slice(0, 600),
  };
}

export class LaneScheduler {
  constructor({
    maxLaneDepth = 32,
    nodeParallelism = 4,
    parallelismFor = () => 1,
    isRoomPaused = () => false,
    canStart = () => true,
    now = () => Date.now(),
  } = {}) {
    this.maxLaneDepth = Math.max(1, Number(maxLaneDepth) || 32);
    this.nodeParallelism = Math.max(1, Number(nodeParallelism) || 1);
    this.parallelismFor = parallelismFor;
    this.isRoomPaused = isRoomPaused;
    this.canStart = canStart;
    this.now = now;
    this.lanes = new Map();
    this.slots = new Map();
    this.agentActive = new Map();
    this.nodeActive = 0;
    this.enqueueSeq = 0;
    this.serveSeq = 0;
    this.slotSeq = 0;
  }

  #capacity(agentId) {
    const value = Math.max(1, Math.trunc(Number(this.parallelismFor(agentId)) || 1));
    return value;
  }

  #lane(agentId, roomId, threadId) {
    const laneKey = laneKeyFor({ agentId, roomId, threadId });
    let lane = this.lanes.get(laneKey);
    if (!lane) {
      lane = {
        laneKey,
        agentId,
        roomId,
        threadId: threadId || "main",
        active: null,
        waiting: [],
        coalesced: null,
        lastStartedSeq: 0,
      };
      this.lanes.set(laneKey, lane);
    }
    return lane;
  }

  #agentBusy(agentId) {
    for (const lane of this.lanes.values()) {
      if (lane.agentId !== agentId) continue;
      if (lane.active || lane.waiting.length || lane.coalesced) return true;
    }
    return false;
  }

  #queuedCount(agentId) {
    let count = 0;
    for (const lane of this.lanes.values()) {
      if (lane.agentId !== agentId) continue;
      count += lane.waiting.length + (lane.coalesced ? 1 : 0);
    }
    return count;
  }

  #makeJob(agentId, roomId, threadId, trigger, inheritedProtected = []) {
    const protectedMap = new Map();
    const addProtected = (entry) => {
      if (!entry?.id || protectedMap.has(entry.id)) return;
      protectedMap.set(entry.id, {
        id: entry.id,
        sender: entry.sender ?? null,
        senderKind: "human",
        createdAt: entry.createdAt ?? null,
        text: String(entry.text ?? "").slice(0, 600),
      });
    };
    for (const entry of inheritedProtected ?? []) addProtected(entry);
    addProtected(protectedEntry(agentId, trigger));
    const protectedEntries = [...protectedMap.values()];
    return {
      agentId,
      roomId,
      threadId: threadId || "main",
      laneKey: laneKeyFor({ agentId, roomId, threadId }),
      trigger,
      eventIds: trigger?.id ? [trigger.id] : [],
      protectedEntries,
      protectedEventIds: protectedEntries.map((entry) => entry.id),
      priority: protectedEntries.length ? LANE_PRIORITY.protected : jobPriority(agentId, trigger),
      enqueuedSeq: ++this.enqueueSeq,
    };
  }

  #sortWaiting(lane) {
    lane.waiting.sort(
      (left, right) => left.priority - right.priority || left.enqueuedSeq - right.enqueuedSeq,
    );
  }

  coversTrigger(agentId, eventId) {
    const id = String(eventId ?? "");
    if (!id) return false;
    const covers = (job) =>
      job?.trigger?.id === id || (Array.isArray(job?.eventIds) && job.eventIds.includes(id));
    for (const lane of this.lanes.values()) {
      if (agentId && lane.agentId !== agentId) continue;
      if (covers(this.slots.get(lane.active)?.job)) return true;
      if (lane.waiting.some(covers)) return true;
      if (
        lane.coalesced?.trigger?.id === id ||
        (Array.isArray(lane.coalesced?.eventIds) && lane.coalesced.eventIds.includes(id))
      ) {
        return true;
      }
    }
    return false;
  }

  enqueue({ agentId, roomId, threadId = "main", trigger, protectedEntries = [] } = {}) {
    if (!agentId || !roomId || !trigger?.id) return { status: "ignored", reason: "invalid_job" };
    if (this.coversTrigger(agentId, trigger.id)) {
      return {
        status: "duplicate",
        reason: "trigger_already_scheduled",
        eventId: trigger.id,
        laneKey: laneKeyFor({ agentId, roomId, threadId }),
      };
    }
    if (isSelfCheck(trigger) && this.#agentBusy(agentId)) {
      return { status: "skipped", reason: "all_lanes_not_idle", eventId: trigger.id };
    }
    const lane = this.#lane(agentId, roomId, threadId);
    const priority =
      protectedEntries.length || isHumanProtected(agentId, trigger)
        ? LANE_PRIORITY.protected
        : jobPriority(agentId, trigger);
    const protectedAllowed = priority === LANE_PRIORITY.protected;
    if (!protectedAllowed && this.#queuedCount(agentId) >= this.maxLaneDepth) {
      return {
        status: "overflow",
        reason: "queue_full",
        eventId: trigger.id,
        laneKey: lane.laneKey,
        waiting: lane.waiting.length,
        coalesced: Boolean(lane.coalesced),
      };
    }

    if (lane.active && !isTaskLike(trigger) && !isSelfCheck(trigger)) {
      const protectedMap = new Map();
      const eventIds = new Set();
      const addProtected = (entry) => {
        if (!entry?.id || protectedMap.has(entry.id)) return;
        protectedMap.set(entry.id, { ...entry });
      };
      const activeSlot = this.slots.get(lane.active);
      for (const entry of activeSlot?.job?.protectedEntries ?? []) addProtected(entry);
      if (lane.coalesced) {
        for (const entry of lane.coalesced.eventIds) eventIds.add(entry);
        for (const entry of lane.coalesced.protectedEntries) addProtected(entry);
      }
      for (const entry of protectedEntries) addProtected(entry);
      addProtected(protectedEntry(agentId, trigger));
      eventIds.add(trigger.id);
      const previousTrigger = lane.coalesced?.trigger ?? null;
      const coalesced = {
        trigger,
        eventIds: [...eventIds],
        protectedEntries: [...protectedMap.values()],
        priority: protectedMap.size ? LANE_PRIORITY.protected : priority,
        firstSeq: lane.coalesced?.firstSeq ?? ++this.enqueueSeq,
        lastSeq: ++this.enqueueSeq,
      };
      lane.coalesced = coalesced;
      return {
        status: "coalesced",
        eventId: trigger.id,
        previousEventId: previousTrigger?.id ?? null,
        laneKey: lane.laneKey,
        eventIds: coalesced.eventIds,
        protectedEventIds: coalesced.protectedEntries.map((entry) => entry.id),
        priority: coalesced.priority,
      };
    }

    const job = this.#makeJob(agentId, roomId, threadId, trigger, protectedEntries);
    lane.waiting.push(job);
    this.#sortWaiting(lane);
    return {
      status: "queued",
      eventId: trigger.id,
      laneKey: lane.laneKey,
      queued: lane.waiting.length,
      priority: job.priority,
    };
  }

  #materializeCoalesced(lane) {
    if (lane.active || !lane.coalesced) return;
    const pending = lane.coalesced;
    lane.coalesced = null;
    const protectedEntries = pending.protectedEntries ?? [];
    lane.waiting.push({
      agentId: lane.agentId,
      roomId: lane.roomId,
      threadId: lane.threadId,
      laneKey: lane.laneKey,
      trigger: pending.trigger,
      eventIds: [...new Set(pending.eventIds ?? [])],
      protectedEntries,
      protectedEventIds: protectedEntries.map((entry) => entry.id),
      priority: protectedEntries.length ? LANE_PRIORITY.protected : pending.priority,
      enqueuedSeq: pending.firstSeq,
      coalesced: true,
    });
    this.#sortWaiting(lane);
  }

  #candidate() {
    if (this.nodeActive >= this.nodeParallelism) return null;
    for (const lane of this.lanes.values()) {
      if (this.isRoomPaused(lane.roomId) || !this.canStart(lane.agentId, lane)) continue;
      this.#materializeCoalesced(lane);
    }
    const candidates = [];
    for (const lane of this.lanes.values()) {
      if (lane.active || !lane.waiting.length) continue;
      if (this.isRoomPaused(lane.roomId)) continue;
      if (!this.canStart(lane.agentId, lane)) continue;
      const active = this.agentActive.get(lane.agentId) ?? 0;
      if (active >= this.#capacity(lane.agentId)) continue;
      const job = lane.waiting[0];
      candidates.push({ lane, job });
    }
    candidates.sort(
      (left, right) =>
        left.job.priority - right.job.priority ||
        left.lane.lastStartedSeq - right.lane.lastStartedSeq ||
        left.job.enqueuedSeq - right.job.enqueuedSeq,
    );
    return candidates[0] ?? null;
  }

  next() {
    const candidate = this.#candidate();
    if (!candidate) return null;
    const { lane, job } = candidate;
    lane.waiting.shift();
    const slotId = `lane-slot-${++this.slotSeq}`;
    lane.active = slotId;
    lane.lastStartedSeq = ++this.serveSeq;
    this.agentActive.set(lane.agentId, (this.agentActive.get(lane.agentId) ?? 0) + 1);
    this.nodeActive += 1;
    const slot = {
      slotId,
      laneKey: lane.laneKey,
      agentId: lane.agentId,
      roomId: lane.roomId,
      threadId: lane.threadId,
      job,
      turnId: null,
      startedAt: this.now(),
    };
    this.slots.set(slotId, slot);
    return slot;
  }

  complete(slotId) {
    const slot = this.slots.get(slotId);
    if (!slot) return null;
    this.slots.delete(slotId);
    const lane = this.lanes.get(slot.laneKey);
    if (lane?.active === slotId) lane.active = null;
    const left = (this.agentActive.get(slot.agentId) ?? 1) - 1;
    if (left > 0) this.agentActive.set(slot.agentId, left);
    else this.agentActive.delete(slot.agentId);
    this.nodeActive = Math.max(0, this.nodeActive - 1);
    return slot;
  }

  cancel({ scope = "lane", agentId = null, roomId = null, threadId = null, turnId = null } = {}) {
    const matches = (lane) => {
      if (scope === "agent") return lane.agentId === agentId;
      if (scope === "room") return lane.roomId === roomId;
      return lane.agentId === agentId && lane.roomId === roomId && lane.threadId === (threadId || "main");
    };
    const cancelledSlots = [];
    const cancelledEventIds = [];
    const keptProtectedEventIds = [];
    for (const lane of this.lanes.values()) {
      if (!matches(lane)) continue;
      const protectedMap = new Map();
      const addProtected = (entry) => {
        if (!entry?.id || protectedMap.has(entry.id)) return;
        protectedMap.set(entry.id, { ...entry });
      };
      if (turnId) {
        const slot = lane.active ? this.slots.get(lane.active) : null;
        if (!slot || slot.turnId !== turnId) continue;
        cancelledSlots.push(slot);
        for (const entry of slot.job.protectedEntries ?? []) addProtected(entry);
        cancelledEventIds.push(...(slot.job.eventIds ?? []));
        this.complete(slot.slotId);
        if (protectedMap.size) {
          const entries = [...protectedMap.values()];
          const trigger = {
            ...entries.at(-1),
            roomId: lane.roomId,
            threadId: lane.threadId,
            mentions: [lane.agentId],
          };
          const job = this.#makeJob(lane.agentId, lane.roomId, lane.threadId, trigger, entries);
          job.priority = LANE_PRIORITY.protected;
          job.enqueuedSeq = ++this.enqueueSeq;
          job.replayed = true;
          lane.waiting.push(job);
          this.#sortWaiting(lane);
          keptProtectedEventIds.push(...entries.map((entry) => entry.id));
        }
        continue;
      }
      if (lane.active) {
        const slot = this.slots.get(lane.active);
        if (slot) {
          cancelledSlots.push(slot);
          for (const entry of slot.job.protectedEntries ?? []) addProtected(entry);
          cancelledEventIds.push(...(slot.job.eventIds ?? []));
          this.complete(slot.slotId);
        }
      }
      const remainingWaiting = [];
      for (const job of lane.waiting) {
        if ((job.protectedEntries ?? []).length) {
          for (const entry of job.protectedEntries) addProtected(entry);
        } else {
          cancelledEventIds.push(...(job.eventIds ?? []));
        }
      }
      if (lane.coalesced) {
        for (const entry of lane.coalesced.protectedEntries ?? []) addProtected(entry);
        for (const id of lane.coalesced.eventIds ?? []) {
          if (!protectedMap.has(id)) cancelledEventIds.push(id);
        }
      }
      lane.waiting = remainingWaiting;
      lane.coalesced = null;
      if (protectedMap.size) {
        const entries = [...protectedMap.values()];
        const trigger = {
          ...entries.at(-1),
          roomId: lane.roomId,
          threadId: lane.threadId,
          mentions: [lane.agentId],
        };
        const job = this.#makeJob(lane.agentId, lane.roomId, lane.threadId, trigger, entries);
        job.priority = LANE_PRIORITY.protected;
        job.enqueuedSeq = ++this.enqueueSeq;
        job.replayed = true;
        lane.waiting.push(job);
        this.#sortWaiting(lane);
        keptProtectedEventIds.push(...entries.map((entry) => entry.id));
      }
    }
    const keptSet = new Set(keptProtectedEventIds);
    return {
      scope,
      cancelledSlots,
      cancelledEventIds: [...new Set(cancelledEventIds)].filter((id) => !keptSet.has(id)),
      keptProtectedEventIds: [...keptSet],
    };
  }

  cancelRoom(roomId, options = {}) {
    return this.cancel({ ...options, scope: "room", roomId });
  }

  activeFor(agentId) {
    return [...this.slots.values()].filter((slot) => slot.agentId === agentId);
  }

  /** Drop waiting/coalesced jobs for an agent without touching active slots. */
  clearAgentQueue(agentId) {
    let removed = 0;
    const eventIds = [];
    for (const lane of this.lanes.values()) {
      if (lane.agentId !== agentId) continue;
      for (const job of lane.waiting) {
        removed += 1;
        eventIds.push(...(job.eventIds ?? []));
      }
      if (lane.coalesced) {
        removed += 1;
        eventIds.push(...(lane.coalesced.eventIds ?? []));
      }
      lane.waiting = [];
      lane.coalesced = null;
    }
    return { removed, eventIds: [...new Set(eventIds)] };
  }

  /** Release active slots for a restart/fallback while preserving waiting/coalesced work. */
  resetActivePreservingQueue() {
    const slots = [...this.slots.values()];
    for (const slot of slots) this.complete(slot.slotId);
    return slots;
  }

  /** Permanently remove one agent; used only when the agent itself is deleted. */
  removeAgent(agentId) {
    const slots = [];
    const eventIds = [];
    for (const lane of [...this.lanes.values()]) {
      if (lane.agentId !== agentId) continue;
      if (lane.active) {
        const slot = this.slots.get(lane.active);
        if (slot) {
          slots.push(slot);
          eventIds.push(...(slot.job.eventIds ?? []));
          this.complete(slot.slotId);
        }
      }
      for (const job of lane.waiting) eventIds.push(...(job.eventIds ?? []));
      if (lane.coalesced) eventIds.push(...(lane.coalesced.eventIds ?? []));
      this.lanes.delete(lane.laneKey);
    }
    return { slots, eventIds: [...new Set(eventIds)] };
  }

  snapshot() {
    return {
      nodeActive: this.nodeActive,
      activeSlots: this.slots.size,
      agentActive: Object.fromEntries(this.agentActive),
      lanes: [...this.lanes.values()].map((lane) => ({
        laneKey: lane.laneKey,
        active: lane.active,
        waiting: lane.waiting.length,
        coalesced: lane.coalesced
          ? {
              eventIds: [...lane.coalesced.eventIds],
              protectedEventIds: lane.coalesced.protectedEntries.map((entry) => entry.id),
              priority: lane.coalesced.priority,
            }
          : null,
      })),
    };
  }
}
