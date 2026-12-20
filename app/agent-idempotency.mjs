// Persistent minimal idempotency results for external agent sends/media uploads.
// Stores only keyHash + agentId + minimal result + expiresAt (+ optional derived
// payload fingerprint for media conflict detection); never request text/bytes.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_MAX_RECORDS = 5000;

export function idempotencyKeyHash(agentId, key) {
  return createHash("sha256").update(`${agentId}\n${key}`).digest("hex");
}

export class AgentIdempotencyStore {
  constructor({
    filePath,
    now = Date.now,
    ttlMs = IDEMPOTENCY_TTL_MS,
    maxRecords = IDEMPOTENCY_MAX_RECORDS,
  } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxRecords = maxRecords;
    this.records = new Map();
    this.inFlight = new Map();
    this.#load();
  }

  #load() {
    if (!this.filePath) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      const rows = Array.isArray(raw?.records) ? raw.records : [];
      const now = this.now();
      for (const row of rows) {
        if (!row || typeof row.keyHash !== "string" || typeof row.agentId !== "string") continue;
        if (!row.result || typeof row.result !== "object") continue;
        if (!Number.isFinite(Number(row.expiresAt)) || Number(row.expiresAt) <= now) continue;
        const record = {
          keyHash: row.keyHash,
          agentId: row.agentId,
          result: row.result,
          expiresAt: Number(row.expiresAt),
          ...(typeof row.fingerprint === "string" ? { fingerprint: row.fingerprint } : {}),
        };
        this.records.set(row.keyHash, record);
      }
      if (this.records.size > this.maxRecords) this.#evict();
    } catch {
      // Missing or corrupt file starts clean; next write recreates it atomically.
      this.records.clear();
    }
  }

  #persist() {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const records = [...this.records.values()].map((record) => ({
      keyHash: record.keyHash,
      agentId: record.agentId,
      result: record.result,
      expiresAt: record.expiresAt,
      ...(record.fingerprint ? { fingerprint: record.fingerprint } : {}),
    }));
    writeFileAtomic(this.filePath, JSON.stringify({ version: 1, records }, null, 2));
  }

  #pruneExpired(now = this.now()) {
    let changed = false;
    for (const [keyHash, record] of this.records) {
      if (record.expiresAt <= now) {
        this.records.delete(keyHash);
        changed = true;
      }
    }
    return changed;
  }

  #evict() {
    while (this.records.size > this.maxRecords) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [keyHash, record] of this.records) {
        if (record.expiresAt < oldestAt) {
          oldestAt = record.expiresAt;
          oldestKey = keyHash;
        }
      }
      if (oldestKey === null) break;
      this.records.delete(oldestKey);
    }
  }

  hash(agentId, key) {
    return idempotencyKeyHash(agentId, key);
  }

  /**
   * Look up a key. Returns:
   * - { state: "in_flight", promise }
   * - { state: "conflict" } when a stored fingerprint differs
   * - { state: "hit", result }
   * - { state: "miss" }
   */
  lookup(agentId, key, { fingerprint = null } = {}) {
    const keyHash = this.hash(agentId, key);
    const pending = this.inFlight.get(keyHash);
    if (pending) {
      if (fingerprint !== null && pending.fingerprint && pending.fingerprint !== fingerprint) {
        return { state: "conflict", keyHash };
      }
      return { state: "in_flight", keyHash, promise: pending.promise };
    }
    const now = this.now();
    let record = this.records.get(keyHash);
    if (record && record.expiresAt <= now) {
      this.records.delete(keyHash);
      this.#persist();
      record = null;
    }
    if (!record) return { state: "miss", keyHash };
    if (fingerprint !== null && record.fingerprint && record.fingerprint !== fingerprint) {
      return { state: "conflict", keyHash };
    }
    return { state: "hit", keyHash, result: record.result };
  }

  /** Register an in-flight promise; resolves {ok, result} or {ok:false,status,error,code}. */
  begin(agentId, key, { fingerprint = null } = {}) {
    const keyHash = this.hash(agentId, key);
    let resolveInflight;
    const promise = new Promise((resolve) => {
      resolveInflight = resolve;
    });
    this.inFlight.set(keyHash, {
      promise,
      fingerprint,
      expiresAt: this.now() + this.ttlMs,
    });
    return {
      keyHash,
      promise,
      resolve: (settled) => resolveInflight(settled),
    };
  }

  complete(agentId, key, result, { fingerprint = null } = {}) {
    const keyHash = this.hash(agentId, key);
    this.inFlight.delete(keyHash);
    const now = this.now();
    this.#pruneExpired(now);
    this.records.set(keyHash, {
      keyHash,
      agentId,
      result,
      expiresAt: now + this.ttlMs,
      ...(fingerprint !== null ? { fingerprint } : {}),
    });
    this.#evict();
    this.#persist();
  }

  fail(agentId, key) {
    this.inFlight.delete(this.hash(agentId, key));
  }
}
