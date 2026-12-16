// Persistent approval state machine for pre-execution gating.
//
// Runtime adapters are not wired yet: this module owns the durable state,
// timeout behavior (pause by default), room-scoped always-allow grants, and
// multi-choice decisions so Claude/Codex/Hermes/DSH can share one contract.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

const ACTIONS = new Set(["allow", "deny", "pause"]);
const STATUSES = new Set(["pending", "approved", "denied", "paused"]);
const DEFAULT_CONSUME_TTL_MS = 10 * 60 * 1000;

export class ApprovalStore {
  constructor({ path, now = Date.now }) {
    if (!path) throw new Error("ApprovalStore requires path");
    this.path = path;
    this.now = now;
    this.data = this.#read();
    this.tick();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, approvals: [], grants: [] };
    const raw = JSON.parse(readFileSync(this.path, "utf8"));
    if (!raw || !Array.isArray(raw.approvals) || !Array.isArray(raw.grants)) {
      throw new Error(`invalid approval store: ${this.path}`);
    }
    return { version: 1, approvals: raw.approvals, grants: raw.grants };
  }

  #save() {
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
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
    tool,
    input = null,
    risk = "medium",
    options = [],
    requestedBy = null,
    timeoutMs = 10 * 60 * 1000,
    timeoutAction = "pause",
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
      tool,
      input,
      risk,
      options: Array.isArray(options) ? options : [],
      requestedBy,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: now + Math.max(1_000, Number(timeoutMs) || 10 * 60 * 1000),
      timeoutAction,
      decidedBy: null,
      decidedAt: null,
      reason: null,
      choice: null,
    };
    this.data.approvals.push(approval);
    this.#save();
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
    this.#save();
    return approval;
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
    this.data.grants = this.data.grants.filter(
      (grant) => !(grant.agentId === agentId && grant.roomId === roomId && grant.tool === tool),
    );
    if (this.data.grants.length === before) return false;
    this.#save();
    return true;
  }

  consumeApproved({ agentId, roomId = null, tool }) {
    this.tick();
    const now = this.now();
    const approval = this.data.approvals
      .filter(
        (item) =>
          item.agentId === agentId &&
          item.roomId === roomId &&
          item.tool === tool &&
          item.status === "approved" &&
          !item.consumedAt &&
          item.consumeBy != null &&
          Number(item.consumeBy) > now,
      )
      .sort((a, b) =>
        String(b.decidedAt ?? b.createdAt).localeCompare(String(a.decidedAt ?? a.createdAt)),
      )[0];
    if (!approval) return null;
    approval.consumedAt = new Date(now).toISOString();
    this.#save();
    return approval;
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
    this.data.grants = this.data.grants.filter(
      (grant) => grant.expiresAt == null || Number(grant.expiresAt) > this.now(),
    );
    if (this.data.grants.length !== before) this.#save();
  }

  /** Expire pending approvals according to their timeoutAction. */
  tick() {
    const now = this.now();
    let changed = 0;
    for (const approval of this.data.approvals) {
      if (approval.status !== "pending") continue;
      if (Number(approval.expiresAt) > now) continue;
      approval.status = approval.timeoutAction === "deny" ? "denied" : "paused";
      approval.decidedBy = "timeout";
      approval.decidedAt = new Date(now).toISOString();
      approval.reason = approval.timeoutAction === "deny" ? "timeout" : "timeout_paused";
      changed += 1;
    }
    if (changed > 0) this.#save();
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
