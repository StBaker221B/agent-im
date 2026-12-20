// In-memory per-agent external driver lease store (S2d).
// Leases are intentionally ephemeral: never persisted to gateway state or disk.
import { randomBytes } from "node:crypto";

export const DEFAULT_LEASE_TTL_MS = 60_000;
export const MIN_LEASE_TTL_MS = 1000;
export const MAX_LEASE_TTL_MS = 300_000;
export const LEASE_CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export class AgentLeaseStore {
  constructor({ now = Date.now, onAcquire = null, onRelease = null } = {}) {
    this.now = now;
    this.onAcquire = onAcquire;
    this.onRelease = onRelease;
    this.leases = new Map();
  }

  #prune(agentId, now) {
    const current = this.leases.get(agentId);
    if (current && current.expiresAt <= now) {
      this.leases.delete(agentId);
      this.onRelease?.({ ...current }, "expired");
      return current;
    }
    return null;
  }

  sweep() {
    const now = this.now();
    for (const agentId of [...this.leases.keys()]) this.#prune(agentId, now);
  }

  /** Public whoami view: no leaseId/clientId leak. */
  snapshot(agentId) {
    const current = this.leases.get(agentId);
    if (!current) return { active: false, expiresAt: null };
    if (current.expiresAt <= this.now()) return { active: false, expiresAt: null };
    return { active: true, expiresAt: current.expiresAt };
  }

  /** Current unexpired lease (used by write gating); prunes+audits expiry. */
  active(agentId) {
    const now = this.now();
    this.#prune(agentId, now);
    const current = this.leases.get(agentId);
    return current ? { ...current } : null;
  }

  matches(agentId, leaseId) {
    if (typeof leaseId !== "string" || !leaseId) return false;
    const current = this.active(agentId);
    return Boolean(current && current.leaseId === leaseId);
  }

  acquire(agentId, { clientId, ttlMs = DEFAULT_LEASE_TTL_MS } = {}) {
    const now = this.now();
    this.#prune(agentId, now);
    const current = this.leases.get(agentId);
    if (current && current.clientId !== clientId) {
      return { ok: false, reason: "held", expiresAt: current.expiresAt };
    }
    if (current) {
      this.leases.delete(agentId);
      this.onRelease?.({ ...current }, "taken_over");
    }
    const leaseId = randomBytes(24).toString("base64url");
    const lease = { agentId, clientId, leaseId, ttlMs, expiresAt: now + ttlMs };
    this.leases.set(agentId, lease);
    this.onAcquire?.({ ...lease });
    return { ok: true, leaseId, clientId, ttlMs, expiresAt: lease.expiresAt };
  }

  renew(agentId, { leaseId } = {}) {
    const now = this.now();
    this.#prune(agentId, now);
    const current = this.leases.get(agentId);
    if (!current || typeof leaseId !== "string" || current.leaseId !== leaseId) {
      return { ok: false, reason: "lost" };
    }
    current.expiresAt = now + current.ttlMs;
    return { ok: true, leaseId: current.leaseId, expiresAt: current.expiresAt };
  }

  release(agentId, { leaseId } = {}) {
    const now = this.now();
    this.#prune(agentId, now);
    const current = this.leases.get(agentId);
    if (!current || typeof leaseId !== "string" || current.leaseId !== leaseId) {
      return { ok: true, released: false };
    }
    this.leases.delete(agentId);
    this.onRelease?.({ ...current }, "release");
    return { ok: true, released: true };
  }

  clear(agentId, reason = "driver_switch") {
    const now = this.now();
    this.#prune(agentId, now);
    const current = this.leases.get(agentId);
    if (!current) return false;
    this.leases.delete(agentId);
    this.onRelease?.({ ...current }, reason);
    return true;
  }
}
