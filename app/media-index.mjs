// Map Matrix media URIs to rooms so members can read media only from rooms
// they belong to. The index is populated on upload and when room history is
// read; it is not an authorization source by itself.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export class MediaIndex {
  constructor({ path, now = Date.now, maxEntries = 10_000 }) {
    if (!path) throw new Error("MediaIndex requires path");
    this.path = path;
    this.now = now;
    this.maxEntries = Math.max(100, Number(maxEntries) || 10_000);
    this.data = this.#read();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, items: {} };
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw && typeof raw.items === "object" && !Array.isArray(raw.items)) {
        return { version: 1, items: raw.items };
      }
    } catch {
      // fail closed: no media access until re-indexed
    }
    return { version: 1, items: {} };
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
  }

  add(uri, roomId) {
    if (!uri || !roomId || !String(uri).startsWith("mxc://")) return false;
    const key = String(uri);
    const current = this.data.items[key] ?? { rooms: [], lastSeen: 0 };
    if (!current.rooms.includes(roomId)) current.rooms = [...current.rooms, roomId];
    current.lastSeen = this.now();
    this.data.items[key] = current;
    const entries = Object.entries(this.data.items);
    if (entries.length > this.maxEntries) {
      entries.sort((a, b) => (b[1].lastSeen ?? 0) - (a[1].lastSeen ?? 0));
      this.data.items = Object.fromEntries(entries.slice(0, this.maxEntries));
    }
    this.#save();
    return true;
  }

  roomsFor(uri) {
    const item = this.data.items[String(uri)];
    return Array.isArray(item?.rooms) ? item.rooms : [];
  }
}
