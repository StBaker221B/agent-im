// Persistent approval state machine for pre-execution gating.
//
// Runtime adapters are not wired yet: this module owns the durable state,
// timeout behavior (pause by default), room-scoped always-allow grants, and
// multi-choice decisions so Claude/Codex/Hermes/DSH can share one contract.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

const ACTIONS = new Set(["allow", "deny", "pause"]);
const STATUSES = new Set(["pending", "approved", "denied", "paused", "stale", "withdrawn"]);
const DEFAULT_CONSUME_TTL_MS = 10 * 60 * 1000;

export class ApprovalStore {
  constructor({ path, now = Date.now, isBlocked = null }) {
    if (!path) throw new Error("ApprovalStore requires path");
    this.path = path;
    this.now = now;
    this.isBlocked = typeof isBlocked === "function" ? isBlocked : null;
    this.data = this.#read();
    this.tick();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, approvals: [], grants: [], outbox: [] };
    const raw = JSON.parse(readFileSync(this.path, "utf8"));
    if (!raw || !Array.isArray(raw.approvals) || !Array.isArray(raw.grants)) {
      throw new Error(`invalid approval store: ${this.path}`);
    }
    return {
      version: 1,
      approvals: raw.approvals.map((approval) => ({
        ...approval,
        decisionMessageId: approval?.decisionMessageId ?? null,
      })),
      grants: raw.grants,
      outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
    };
  }

  #save() {
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
  }

  #commit(snapshot) {
    try {
      this.#save();
    } catch (error) {
      this.data = snapshot;
      throw error;
    }
  }

  #find(id) {
    return this.data.approvals.find((approval) => approval.id === id) ?? null;
  }

  list({ status = null, agentId = null, roomId = null, limit = 100 } = {}) {
    this.tick();
    return this.data.approvals
      .filter((approval) => !status || approval.status === status)
      .filter((approval) => !agentId || approval.agentId === agentId)
      .filter((approval) => !roomId || approval.roomId === roomId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, Math.max(1, limit));
  }

  get(id) {
    this.tick();
    return this.#find(id);
  }

  create({
    agentId,
    roomId = null,
    threadId = "main",
    turnId = null,
    laneKey = null,
    slotId = null,
    epoch = null,
    tool,
    input = null,
    risk = "medium",
    options = [],
    requestedBy = null,
    timeoutMs = 10 * 60 * 1000,
    timeoutAction = "pause",
    waitForApproval = false,
    decisionMessageId = null,
  }) {
    if (!agentId) throw new Error("agentId is required");
    if (!tool) throw new Error("tool is required");
    if (!["low", "medium", "high"].includes(risk)) throw new Error("risk must be low, medium or high");
    if (!["pause", "deny"].includes(timeoutAction)) throw new Error("timeoutAction must be pause or deny");
    const now = this.now();
    const approval = {
      id: `apr_${randomBytes(8).toString("hex")}`,
      agentId,
      roomId,
      threadId,
      turnId,
      laneKey,
      slotId,
      epoch,
      tool,
      input,
      risk,
      options: Array.isArray(options) ? options : [],
      requestedBy,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: now + Math.max(1_000, Number(timeoutMs) || 10 * 60 * 1000),
      timeoutAction,
      waitForApproval: Boolean(waitForApproval),
      decisionMessageId: decisionMessageId ?? null,
      decidedBy: null,
      decidedAt: null,
      reason: null,
      choice: null,
    };
    const snapshot = structuredClone(this.data);
    this.data.approvals.push(approval);
    this.#commit(snapshot);
    return approval;
  }

  decide(
    id,
    {
      action,
      by = null,
      reason = "",
      choice = null,
      alwaysAllow = false,
      grantTtlMs = 7 * 24 * 60 * 60 * 1000,
      consumeTtlMs = DEFAULT_CONSUME_TTL_MS,
    } = {},
  ) {
    if (!ACTIONS.has(action)) throw new Error("action must be allow, deny or pause");
    const approval = this.#find(id);
    if (!approval) return null;
    if (approval.status !== "pending" && approval.status !== "paused") return approval;
    // A decision invalidation whose outbox apply is still pending (or whose
    // ledger commit already landed) must never let a stale approval decide.
    try {
      if (this.isBlocked?.(approval) === true) return approval;
    } catch {
      // guard is best-effort; terminal state check above still applies
    }
    const snapshot = structuredClone(this.data);
    const now = this.now();
    approval.status = action === "allow" ? "approved" : action === "deny" ? "denied" : "paused";
    approval.decidedBy = by;
    approval.decidedAt = new Date(now).toISOString();
    approval.reason = String(reason || "").trim() || null;
    approval.choice = choice ?? null;
    if (action === "allow") {
      const ttl = Math.max(1_000, Number(consumeTtlMs) || DEFAULT_CONSUME_TTL_MS);
      approval.consumeBy = now + ttl;
    }
    if (action === "allow" && alwaysAllow) {
      this.#grant(approval, grantTtlMs);
    }
    if (approval.status === "approved" || approval.status === "denied") {
      this.data.outbox.push({
        op: "decision_answer",
        approvalId: approval.id,
        at: now,
        by: by ?? null,
        status: approval.status,
      });
    }
    this.#commit(snapshot);
    return approval;
  }

  /** Withdraw pending/paused approvals (decision invalidation). Idempotent. */
  withdraw({ ids = [], by = null, reason = "", at = null } = {}) {
    const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
    if (!wanted.size) return { withdrawn: [], alreadyDecided: [] };
    const now = Number.isFinite(Number(at)) && at !== null ? Number(at) : this.now();
    const withdrawn = [];
    const alreadyDecided = [];
    const snapshot = structuredClone(this.data);
    for (const approval of this.data.approvals) {
      if (!wanted.has(approval.id)) continue;
      if (approval.status === "pending" || approval.status === "paused") {
        approval.status = "withdrawn";
        approval.decidedBy = by;
        approval.decidedAt = new Date(now).toISOString();
        approval.reason = String(reason ?? "").trim() || null;
        withdrawn.push(approval.id);
      } else if (approval.status === "approved" || approval.status === "denied") {
        alreadyDecided.push(approval.id);
      }
    }
    if (withdrawn.length) this.#commit(snapshot);
    return { withdrawn, alreadyDecided };
  }

  linkDecisionMessage(approvalId, messageId) {
    const approval = this.#find(approvalId);
    if (!approval) return null;
    const next = String(messageId ?? "").trim() || null;
    if (approval.decisionMessageId === next) return approval;
    const snapshot = structuredClone(this.data);
    approval.decisionMessageId = next;
    this.#commit(snapshot);
    return approval;
  }

  records() {
    return this.data.approvals;
  }

  outboxEntries() {
    return (this.data.outbox ??= []);
  }

  /** Remove applied decision_answer outbox entries. Identity/keys both accepted. */
  clearOutbox(entries = []) {
    const list = this.outboxEntries();
    const wanted = new Set(Array.isArray(entries) ? entries : []);
    const before = list.length;
    const snapshot = structuredClone(this.data);
    this.data.outbox = list.filter((entry) => {
      if (wanted.has(entry)) return false;
      for (const candidate of wanted) {
        if (
          candidate &&
          entry?.op === candidate.op &&
          entry?.approvalId === candidate.approvalId &&
          entry?.at === candidate.at
        ) {
          return false;
        }
      }
      return true;
    });
    const changed = this.data.outbox.length !== before;
    if (changed) this.#commit(snapshot);
    return changed;
  }

  #grant(approval, grantTtlMs) {
    const now = this.now();
    const ttl = Math.max(0, Number(grantTtlMs) || 0);
    this.data.grants = this.data.grants.filter(
      (grant) =>
        !(
          grant.agentId === approval.agentId &&
          grant.roomId === approval.roomId &&
          grant.tool === approval.tool
        ),
    );
    this.data.grants.push({
      agentId: approval.agentId,
      roomId: approval.roomId,
      tool: approval.tool,
      createdAt: new Date(now).toISOString(),
      expiresAt: ttl > 0 ? now + ttl : null,
    });
  }

  listGrants({ agentId = null, roomId = null } = {}) {
    this.#pruneGrants();
    return this.data.grants
      .filter((grant) => !agentId || grant.agentId === agentId)
      .filter((grant) => !roomId || grant.roomId === roomId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  revokeGrant({ agentId, roomId = null, tool }) {
    const before = this.data.grants.length;
    const next = this.data.grants.filter(
      (grant) => !(grant.agentId === agentId && grant.roomId === roomId && grant.tool === tool),
    );
    if (next.length === before) return false;
    const snapshot = structuredClone(this.data);
    this.data.grants = next;
    this.#commit(snapshot);
    return true;
  }

  consumeApproved({
    approvalId = null,
    agentId,
    roomId = null,
    tool,
    laneKey = null,
    slotId = null,
    turnId = null,
    epoch = null,
  }) {
    this.tick();
    const now = this.now();
    const approval = this.data.approvals
      .filter(
        (item) =>
          (!approvalId || item.id === approvalId) &&
          item.agentId === agentId &&
          item.roomId === roomId &&
          item.tool === tool &&
          (item.laneKey ?? null) === (laneKey ?? null) &&
          (laneKey == null ||
            ((item.slotId ?? null) === (slotId ?? null) &&
              (item.turnId ?? null) === (turnId ?? null) &&
              (item.epoch ?? null) === (epoch ?? null))) &&
          item.status === "approved" &&
          !item.consumedAt &&
          item.consumeBy != null &&
          Number(item.consumeBy) > now,
      )
      .sort((a, b) =>
        String(b.decidedAt ?? b.createdAt).localeCompare(String(a.decidedAt ?? a.createdAt)),
      )[0];
    if (!approval) return null;
    const snapshot = structuredClone(this.data);
    approval.consumedAt = new Date(now).toISOString();
    this.#commit(snapshot);
    return approval;
  }

  /** Invalidate approvals tied to a turn/lane that can no longer execute. */
  markStale({
    agentId = null,
    laneKey = null,
    slotId = null,
    turnId = null,
    epoch = null,
    reason = "turn_ended",
  } = {}) {
    if (!agentId || (!turnId && !laneKey)) return [];
    const now = this.now();
    const stale = [];
    const snapshot = structuredClone(this.data);
    for (const approval of this.data.approvals) {
      if (!["pending", "paused", "approved"].includes(approval.status)) continue;
      if (approval.consumedAt) continue;
      if (approval.agentId !== agentId) continue;
      if (turnId != null && approval.turnId !== turnId) continue;
      if (laneKey != null && approval.laneKey !== laneKey) continue;
      if (slotId != null && approval.slotId !== slotId) continue;
      if (epoch != null && approval.epoch !== epoch) continue;
      approval.status = "stale";
      approval.decidedBy = "system";
      approval.decidedAt = new Date(now).toISOString();
      approval.reason = String(reason || "turn_ended");
      stale.push(approval);
    }
    if (stale.length) this.#commit(snapshot);
    return stale;
  }

  isAlwaysAllowed({ agentId, roomId = null, tool }) {
    this.#pruneGrants();
    return this.data.grants.some(
      (grant) =>
        grant.agentId === agentId &&
        grant.roomId === roomId &&
        grant.tool === tool &&
        (grant.expiresAt == null || Number(grant.expiresAt) > this.now()),
    );
  }

  #pruneGrants() {
    const before = this.data.grants.length;
    const next = this.data.grants.filter(
      (grant) => grant.expiresAt == null || Number(grant.expiresAt) > this.now(),
    );
    if (next.length === before) return;
    const snapshot = structuredClone(this.data);
    this.data.grants = next;
    this.#commit(snapshot);
  }

  /** Expire pending approvals according to their timeoutAction. */
  tick() {
    const now = this.now();
    const snapshot = structuredClone(this.data);
    let changed = 0;
    for (const approval of this.data.approvals) {
      if (approval.status !== "pending") continue;
      if (Number(approval.expiresAt) > now) continue;
      // A decision invalidation may have committed its terminal state while
      // the approval withdraw outbox entry is still pending; never let the
      // timeout rewrite such an approval before the withdraw applies.
      try {
        if (this.isBlocked?.(approval) === true) continue;
      } catch {
        // guard is best-effort; timeout still follows persisted state
      }
      approval.status = approval.timeoutAction === "deny" ? "denied" : "paused";
      approval.decidedBy = "timeout";
      approval.decidedAt = new Date(now).toISOString();
      approval.reason = approval.timeoutAction === "deny" ? "timeout" : "timeout_paused";
      if (approval.status === "denied") {
        this.data.outbox.push({
          op: "decision_answer",
          approvalId: approval.id,
          at: now,
          by: "timeout",
          status: "denied",
        });
      }
      changed += 1;
    }
    if (changed > 0) this.#commit(snapshot);
    return changed;
  }

  statusCounts() {
    this.tick();
    const out = {};
    for (const status of STATUSES) out[status] = 0;
    for (const approval of this.data.approvals) {
      out[approval.status] = (out[approval.status] ?? 0) + 1;
    }
    return out;
  }
}
