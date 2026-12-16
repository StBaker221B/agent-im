// Host registry for the future control-plane / runtime-host split.
//
// A host token is shown once at registration and stored only as a SHA-256
// hash. Hosts heartbeat over HTTP today; the WSS turn protocol is Phase B2.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

function hashToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

function sameHash(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

export class HostStore {
  constructor({ path, now = Date.now, offlineAfterMs = 90_000 }) {
    if (!path) throw new Error("HostStore requires path");
    this.path = path;
    this.now = now;
    this.offlineAfterMs = offlineAfterMs;
    this.data = this.#read();
    this.markStale();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, hosts: [] };
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw && Array.isArray(raw.hosts)) return { version: 1, hosts: raw.hosts };
    } catch {
      // invalid file: fail closed with an empty registry
    }
    return { version: 1, hosts: [] };
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
  }

  #find(id) {
    return this.data.hosts.find((host) => host.id === id) ?? null;
  }

  #public(host) {
    if (!host) return null;
    const rest = { ...host };
    delete rest.tokenHash;
    return rest;
  }

  register({ name, tenantId = "default", ownerId = null }) {
    const token = randomBytes(32).toString("base64url");
    const host = {
      id: `host_${randomBytes(8).toString("hex")}`,
      name: String(name ?? "").trim() || "runtime-host",
      tenantId,
      ownerId,
      tokenHash: hashToken(token),
      status: "online",
      agents: [],
      lastSeen: new Date(this.now()).toISOString(),
      createdAt: new Date(this.now()).toISOString(),
    };
    this.data.hosts.push(host);
    this.#save();
    return { host: this.#public(host), token };
  }

  list() {
    this.markStale();
    return this.data.hosts.map((host) => this.#public(host));
  }

  get(id) {
    return this.#public(this.#find(id));
  }

  verifyToken(id, token) {
    const host = this.#find(id);
    if (!host || host.status === "revoked") return null;
    if (!sameHash(hashToken(token), host.tokenHash)) return null;
    return this.#public(host);
  }

  heartbeat(id, token, agents = []) {
    const host = this.#find(id);
    if (!host || host.status === "revoked") return null;
    if (!sameHash(hashToken(token), host.tokenHash)) return null;
    host.status = "online";
    host.lastSeen = new Date(this.now()).toISOString();
    if (Array.isArray(agents)) host.agents = [...new Set(agents.map(String).slice(0, 200))];
    this.#save();
    return this.#public(host);
  }

  markStale() {
    const now = this.now();
    let changed = 0;
    for (const host of this.data.hosts) {
      if (host.status !== "online") continue;
      const seen = Date.parse(host.lastSeen ?? "");
      if (Number.isFinite(seen) && now - seen <= this.offlineAfterMs) continue;
      host.status = "offline";
      changed += 1;
    }
    if (changed) this.#save();
    return changed;
  }

  assign(id, agents = []) {
    const host = this.#find(id);
    if (!host || host.status === "revoked") return null;
    host.agents = [...new Set(agents.map(String).slice(0, 200))];
    this.#save();
    return this.#public(host);
  }

  revoke(id) {
    const host = this.#find(id);
    if (!host) return false;
    host.status = "revoked";
    host.tokenHash = "";
    this.#save();
    return true;
  }
}
