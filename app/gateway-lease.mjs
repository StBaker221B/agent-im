// Single-writer gateway lease.
//
// A gateway must hold the lease before syncing Matrix with the human/agent
// tokens. Same-host live PIDs are treated as active even if the heartbeat is
// stale; cross-host entries expire after leaseMs.

import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export class GatewayLease {
  constructor({ path, leaseMs = 15_000, now = Date.now, pid = process.pid, hostname = osHostname() }) {
    if (!path) throw new Error("GatewayLease requires path");
    this.path = path;
    this.leaseMs = Math.max(1_000, Number(leaseMs) || 15_000);
    this.now = now;
    this.pid = pid;
    this.hostname = hostname;
    this.token = randomBytes(12).toString("hex");
  }

  #read() {
    try {
      return JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return null;
    }
  }

  #active(holder) {
    if (!holder) return false;
    if (holder.hostname === this.hostname && holder.pid) {
      if (holder.pid === this.pid) return true;
      try {
        process.kill(holder.pid, 0);
        return true;
      } catch {
        return false;
      }
    }
    const lastSeen = Number(holder.lastSeen) || 0;
    return this.now() - lastSeen <= this.leaseMs;
  }

  acquire() {
    const current = this.#read();
    if (this.#active(current)) {
      return { ok: false, holder: current };
    }
    mkdirSync(dirname(this.path), { recursive: true });
    this.#write();
    return { ok: true, holder: this.#read() };
  }

  #write() {
    writeFileAtomic(
      this.path,
      JSON.stringify(
        {
          pid: this.pid,
          hostname: this.hostname,
          token: this.token,
          lastSeen: this.now(),
          startedAt: this.#read()?.startedAt ?? new Date(this.now()).toISOString(),
        },
        null,
        2,
      ) + "\n",
    );
  }

  heartbeat() {
    const current = this.#read();
    if (!current || current.token !== this.token) return false;
    this.#write();
    return true;
  }

  release() {
    const current = this.#read();
    if (!current || current.token !== this.token) return false;
    try {
      unlinkSync(this.path);
    } catch {
      return false;
    }
    return true;
  }

  get held() {
    return existsSync(this.path) && this.#read()?.token === this.token;
  }
}
