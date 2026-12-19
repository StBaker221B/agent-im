// Durable turn ledger: one receipt per (agent, trigger event).
// A crash mid-turn leaves `running`; on restart it becomes `unknown` and is
// surfaced to a human instead of being silently replayed or lost.

import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const TURN_STATUSES = [
  "received",
  "granted",
  "running",
  "awaiting_approval",
  "sent",
  "failed",
  "unknown",
];

const STATUS_SET = new Set(TURN_STATUSES);
const TRANSITIONS = {
  received: new Set(["granted", "running", "failed", "unknown"]),
  granted: new Set(["running", "failed", "unknown"]),
  running: new Set(["awaiting_approval", "sent", "failed", "unknown"]),
  awaiting_approval: new Set(["running", "failed", "unknown"]),
  sent: new Set(),
  failed: new Set(),
  unknown: new Set(["failed"]),
};

function fnv1a(value) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

export class TurnStore {
  constructor(path, { now = () => Date.now(), maxTurns = 5000 } = {}) {
    this.path = path;
    this.now = now;
    this.maxTurns = Math.max(0, Number(maxTurns) || 0);
    this.turns = [];
    mkdirSync(dirname(path), { recursive: true });
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      // First run: create an empty ledger. A file that exists but cannot be
      // read or parsed is fatal; never replace it with empty state.
      if (error.code !== "ENOENT") throw new Error(`invalid turn store: ${path}`, { cause: error });
      this.save();
      return;
    }
    if (!raw || !Array.isArray(raw.turns)) throw new Error(`invalid turn store: ${path}`);
    this.turns = raw.turns;
  }

  save() {
    this.#prune();
    writeFileAtomic(this.path, `${JSON.stringify({ version: 1, turns: this.turns }, null, 2)}\n`);
  }

  #prune() {
    if (this.maxTurns <= 0 || this.turns.length <= this.maxTurns) return;
    let remove = this.turns.length - this.maxTurns;
    const active = new Set(["received", "granted", "running", "awaiting_approval"]);
    for (let index = 0; index < this.turns.length && remove > 0;) {
      if (active.has(this.turns[index].status)) {
        index += 1;
        continue;
      }
      this.turns.splice(index, 1);
      remove -= 1;
    }
  }

  create({
    roomId,
    threadId = "main",
    triggerEventId,
    agentId,
    floorVersion = 0,
    laneKey = null,
    slotId = null,
    epoch = null,
    parallelism = 1,
    baseVersion = null,
    origin = null,
  }) {
    const cleanRoom = String(roomId ?? "").trim();
    const cleanTrigger = String(triggerEventId ?? "").trim();
    const cleanAgent = String(agentId ?? "").trim();
    if (!cleanRoom || !cleanTrigger || !cleanAgent) {
      throw new Error("roomId, triggerEventId and agentId are required");
    }
    const id = `turn-${fnv1a(`${cleanRoom}|${threadId}|${cleanTrigger}|${cleanAgent}`)}`;
    const existing = this.get(id);
    if (existing) return existing;
    const ts = nowIso(this.now);
    const turn = {
      id,
      roomId: cleanRoom,
      threadId: String(threadId || "main"),
      triggerEventId: cleanTrigger,
      agentId: cleanAgent,
      laneKey,
      slotId,
      epoch,
      parallelism: Math.max(1, Number(parallelism) || 1),
      baseVersion: Number.isInteger(baseVersion) && baseVersion >= 0 ? baseVersion : null,
      floorVersion: Number(floorVersion) || 0,
      status: "received",
      createdAt: ts,
      updatedAt: ts,
      sessionId: null,
      outboundEventId: null,
      error: null,
      errorCode: null,
      origin: origin ? String(origin) : null,
      usage: null,
      costUsd: null,
    };
    this.turns.push(turn);
    this.save();
    return turn;
  }

  get(id) {
    return this.turns.find((turn) => turn.id === id) ?? null;
  }

  /**
   * Reopen a failed/unknown turn for an explicit manual retry. This bypasses
   * the normal transition table on purpose: normal code must not move a turn
   * back to `received`; a retry is an operator action and is counted.
   */
  reopen(id, reason = "manual retry") {
    const turn = this.get(id);
    if (!turn) return null;
    if (!["unknown", "failed"].includes(turn.status)) return null;
    turn.status = "received";
    turn.error = null;
    turn.errorCode = null;
    turn.attempts = (turn.attempts ?? 0) + 1;
    turn.retriedAt = nowIso(this.now);
    turn.retryReason = String(reason ?? "").slice(0, 500);
    turn.updatedAt = nowIso(this.now);
    this.save();
    return turn;
  }

  findByTrigger({ roomId, threadId = "main", triggerEventId, agentId }) {
    const id = `turn-${fnv1a(`${roomId}|${threadId}|${triggerEventId}|${agentId}`)}`;
    return this.get(id);
  }

  findActive({ roomId, threadId = "main", agentId }) {
    return (
      this.turns.find(
        (turn) =>
          turn.roomId === roomId &&
          turn.threadId === threadId &&
          turn.agentId === agentId &&
          (turn.status === "running" || turn.status === "awaiting_approval"),
      ) ?? null
    );
  }

  update(id, patch = {}) {
    const turn = this.get(id);
    if (!turn) throw new Error(`turn not found: ${id}`);
    if (patch.status !== undefined) {
      if (!STATUS_SET.has(patch.status)) throw new Error(`bad turn status: ${patch.status}`);
      if (patch.status !== turn.status && !TRANSITIONS[turn.status]?.has(patch.status)) {
        throw new Error(`bad turn transition: ${turn.status} -> ${patch.status}`);
      }
      turn.status = patch.status;
    }
    if (patch.sessionId !== undefined) turn.sessionId = patch.sessionId;
    if (patch.laneKey !== undefined) turn.laneKey = patch.laneKey;
    if (patch.slotId !== undefined) turn.slotId = patch.slotId;
    if (patch.epoch !== undefined) turn.epoch = patch.epoch;
    if (patch.parallelism !== undefined) {
      turn.parallelism = Math.max(1, Number(patch.parallelism) || 1);
    }
    if (patch.baseVersion !== undefined) {
      turn.baseVersion =
        Number.isInteger(patch.baseVersion) && patch.baseVersion >= 0 ? patch.baseVersion : null;
    }
    if (patch.outboundEventId !== undefined) turn.outboundEventId = patch.outboundEventId;
    if (patch.error !== undefined) turn.error = patch.error;
    if (patch.errorCode !== undefined) turn.errorCode = patch.errorCode;
    if (patch.usage !== undefined) turn.usage = patch.usage;
    if (patch.costUsd !== undefined) turn.costUsd = patch.costUsd;
    if (patch.origin !== undefined) turn.origin = patch.origin;
    if (patch.trace !== undefined) turn.trace = patch.trace;
    turn.updatedAt = nowIso(this.now);
    this.save();
    return turn;
  }

  markStale({ olderThanMs = 30 * 60_000 } = {}) {
    const current = this.now();
    let changed = 0;
    for (const turn of this.turns) {
      if (!["running", "awaiting_approval"].includes(turn.status)) continue;
      const updated = Date.parse(turn.updatedAt ?? "");
      if (!Number.isFinite(updated) || current - updated <= olderThanMs) continue;
      turn.status = "unknown";
      turn.error = "stale after restart";
      turn.errorCode = "stale";
      turn.updatedAt = new Date(current).toISOString();
      changed += 1;
    }
    if (changed) this.save();
    return changed;
  }

  list({ status = null, roomId = null, agentId = null, limit = 50 } = {}) {
    const max = Math.max(1, Number(limit) || 50);
    return this.turns
      .filter((turn) => (status ? turn.status === status : true))
      .filter((turn) => (roomId ? turn.roomId === roomId : true))
      .filter((turn) => (agentId ? turn.agentId === agentId : true))
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
      .slice(0, max);
  }
}
