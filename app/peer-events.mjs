// Durable peer event stream for cross-node task/approval notifications.
//
// Outbound events are queued in peer-outbox.json until the peer acknowledges
// them, so a temporarily offline node catches up when connectivity returns.
// Inbound events are stored idempotently by event id in peer-inbox.json.

import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

const MAX_PENDING = 5000;
const MAX_INBOX = 1000;

function newEventId(now) {
  return `pe_${now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function saveJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify(data, null, 2) + "\n");
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows may not support POSIX modes; local ACLs still apply.
  }
}

export class PeerOutbox {
  constructor({ path, now = Date.now, max = MAX_PENDING } = {}) {
    if (!path) throw new Error("PeerOutbox requires path");
    this.path = path;
    this.now = now;
    this.max = Math.max(100, Number(max) || MAX_PENDING);
    this.data = this.#read();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, events: [] };
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw && Array.isArray(raw.events)) return { version: 1, events: raw.events };
    } catch {
      // invalid file: fail closed with an empty outbox
    }
    return { version: 1, events: [] };
  }

  #save() {
    saveJson(this.path, this.data);
  }

  enqueue({ peerNodeId, kind, payload = null, eventId = null, createdAt = null } = {}) {
    if (!peerNodeId) throw new Error("peerNodeId is required");
    if (!kind) throw new Error("event kind is required");
    const event = {
      id: eventId ? String(eventId) : newEventId(this.now),
      peerNodeId: String(peerNodeId),
      kind: String(kind),
      payload,
      createdAt: createdAt ?? new Date(this.now()).toISOString(),
      deliveredAt: null,
    };
    this.data.events.push(event);
    if (this.data.events.length > this.max) {
      this.data.events = this.data.events.slice(-this.max);
    }
    this.#save();
    return event;
  }

  pending(peerNodeId, limit = 100) {
    const max = Math.max(1, Math.min(500, Number(limit) || 100));
    return this.data.events
      .filter((event) => event.peerNodeId === peerNodeId && !event.deliveredAt)
      .slice(0, max);
  }

  ack(peerNodeId, ids = []) {
    const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
    const timestamp = new Date(this.now()).toISOString();
    let count = 0;
    for (const event of this.data.events) {
      if (event.peerNodeId !== peerNodeId || event.deliveredAt || !wanted.has(event.id)) continue;
      event.deliveredAt = timestamp;
      count += 1;
    }
    if (count) this.#save();
    return count;
  }

  peersWithPending() {
    return [
      ...new Set(this.data.events.filter((event) => !event.deliveredAt).map((event) => event.peerNodeId)),
    ];
  }

  stats() {
    const pending = this.data.events.filter((event) => !event.deliveredAt).length;
    return { total: this.data.events.length, pending };
  }
}

export class PeerInbox {
  constructor({ path, now = Date.now, max = MAX_INBOX } = {}) {
    if (!path) throw new Error("PeerInbox requires path");
    this.path = path;
    this.now = now;
    this.max = Math.max(100, Number(max) || MAX_INBOX);
    this.data = this.#read();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, events: [] };
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw && Array.isArray(raw.events)) return { version: 1, events: raw.events };
    } catch {
      // invalid file: fail closed with an empty inbox
    }
    return { version: 1, events: [] };
  }

  #save() {
    saveJson(this.path, this.data);
  }

  ingest(fromNode, events = []) {
    if (!Array.isArray(events)) return { accepted: 0, acceptedIds: [], duplicates: 0 };
    const seen = new Set(this.data.events.map((event) => event.id));
    const acceptedIds = [];
    let duplicates = 0;
    const nowIso = new Date(this.now()).toISOString();
    for (const raw of events.slice(0, 200)) {
      if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.kind !== "string" || !raw.kind) {
        continue;
      }
      if (seen.has(raw.id)) {
        duplicates += 1;
        continue;
      }
      seen.add(raw.id);
      this.data.events.push({
        id: raw.id,
        kind: raw.kind,
        payload: raw.payload ?? null,
        fromNode: String(fromNode),
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
        receivedAt: nowIso,
      });
      acceptedIds.push(raw.id);
    }
    if (acceptedIds.length) {
      if (this.data.events.length > this.max) {
        this.data.events = this.data.events.slice(-this.max);
      }
      this.#save();
    }
    return { accepted: acceptedIds.length, acceptedIds, duplicates };
  }

  list({ limit = 100 } = {}) {
    const count = Math.max(1, Math.min(1000, Number(limit) || 100));
    return this.data.events.slice(-count).map((event) => ({ ...event }));
  }
}
