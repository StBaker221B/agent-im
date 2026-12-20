// Persistent edge outbox for Matrix room messages (Mode S / hub outages).
//
// Entries carry a stable txnId so retries (including after an edge restart or a
// lost response) are deduplicated by the homeserver's Matrix transaction
// semantics. Only local payloads are stored; access tokens never touch disk.

import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic-write.mjs";

export function matrixOutboxPath(dataDir, userId, homeserver = "") {
  const key = createHash("sha256")
    .update(`${String(homeserver ?? "")}\n${String(userId ?? "")}`)
    .digest("hex")
    .slice(0, 24);
  return join(dataDir, "hub-outbox", `${key}.json`);
}

export class MatrixSendOutbox {
  constructor({
    path,
    sendEntry,
    log = () => {},
    retryMinMs = 250,
    retryMaxMs = 5000,
    maxEntries = 500,
    now = Date.now,
  }) {
    if (!path) throw new Error("matrix outbox: path required");
    if (typeof sendEntry !== "function") throw new Error("matrix outbox: sendEntry required");
    this.path = path;
    this.sendEntry = sendEntry;
    this.log = log;
    this.retryMinMs = Math.max(10, Number(retryMinMs) || 250);
    this.retryMaxMs = Math.max(this.retryMinMs, Number(retryMaxMs) || 5000);
    this.maxEntries = Math.max(1, Number(maxEntries) || 500);
    this.now = now;
    this.entries = this.#load();
    this.timer = null;
    this.stopped = true;
    this.flushing = false;
  }

  #load() {
    if (!existsSync(this.path)) return [];
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (err) {
      throw Object.assign(new Error(`matrix outbox is unreadable: ${err.message}`), {
        code: "matrix_outbox_invalid",
      });
    }
    if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) {
      throw Object.assign(new Error("matrix outbox has unsupported format"), {
        code: "matrix_outbox_invalid",
      });
    }
    return raw.entries;
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, JSON.stringify({ version: 1, entries: this.entries }, null, 2) + "\n");
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // Windows ACLs may not expose POSIX modes; best effort.
    }
  }

  start() {
    this.stopped = false;
    if (this.entries.length) this.#schedule(0);
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  size() {
    return this.entries.length;
  }

  entriesSnapshot() {
    return this.entries.map((entry) => ({ ...entry }));
  }

  enqueue({ txnId, roomId, content }) {
    if (!txnId || !roomId || !content) throw new Error("matrix outbox: invalid entry");
    const existing = this.entries.find((entry) => entry.txnId === txnId);
    if (existing) return existing;
    if (this.entries.length >= this.maxEntries) {
      throw Object.assign(new Error("matrix outbox is full"), { code: "matrix_outbox_full", status: 507 });
    }
    const at = this.now();
    const entry = {
      txnId,
      roomId,
      content,
      createdAt: at,
      attempts: 0,
      nextAttemptAt: at,
      lastError: null,
    };
    this.entries.push(entry);
    this.save();
    this.#schedule(0);
    return entry;
  }

  #schedule(delay) {
    if (this.stopped || this.timer || !this.entries.length) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        if (this.flushing) {
          this.#schedule(Math.max(25, delay));
          return;
        }
        this.flush().catch((err) => {
          this.log(`outbox flush failed code=${err?.code ?? "error"}`);
        });
      },
      Math.max(0, Number(delay) || 0),
    );
    this.timer.unref?.();
  }

  async flush() {
    if (this.stopped || this.flushing) return;
    this.flushing = true;
    try {
      while (this.entries.length && !this.stopped) {
        const entry = this.entries[0];
        const wait = Number(entry.nextAttemptAt ?? 0) - this.now();
        if (wait > 0) {
          this.#schedule(wait);
          return;
        }
        try {
          await this.sendEntry(entry);
          this.entries.shift();
          this.save();
          this.log(`outbox delivered txn=${entry.txnId}`);
        } catch (err) {
          const status = Number(err?.status);
          if (Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) {
            this.entries.shift();
            this.save();
            this.log(`outbox dropped txn=${entry.txnId} code=${err?.errcode || status}`);
            continue;
          }
          entry.attempts = (Number(entry.attempts) || 0) + 1;
          const delay = Math.min(this.retryMaxMs, this.retryMinMs * 2 ** Math.min(entry.attempts - 1, 10));
          entry.nextAttemptAt = this.now() + delay;
          entry.lastError = err?.errcode || (err?.status ? `http_${err.status}` : "network_error");
          this.save();
          this.#schedule(delay);
          return;
        }
      }
    } finally {
      this.flushing = false;
    }
  }
}
