// Per-user avatar storage. Files stay under data/avatars while a small JSON
// index stores aliases and cache-busting hashes used by API responses.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const AVATAR_MAX_BYTES = 1024 * 1024;
const MIME_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizedAliases(userId, matrixId = null) {
  return [...new Set([userId, matrixId].map((item) => String(item ?? "").trim()).filter(Boolean))];
}

export function normalizeAvatarContentType(value) {
  const type = String(value ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (type === "image/jpg") return "image/jpeg";
  return MIME_EXT[type] ? type : null;
}

export function detectAvatarContentType(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export class AvatarStore {
  constructor({ dataDir, now = Date.now }) {
    if (!dataDir) throw new Error("AvatarStore requires dataDir");
    this.dataDir = dataDir;
    this.dir = join(dataDir, "avatars");
    this.path = join(dataDir, "avatars.json");
    this.now = now;
    mkdirSync(this.dir, { recursive: true });
    this.records = this.#load();
  }

  #load() {
    if (!existsSync(this.path)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Array.isArray(raw?.records)) fail("invalid avatar index", 500);
      return raw.records.filter((record) => record?.userId && record?.fileName);
    } catch (err) {
      if (err.status === 500) throw err;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const corrupt = `${this.path}.corrupt-${stamp}`;
      try {
        renameSync(this.path, corrupt);
      } catch {
        // Keep fail-closed empty state; the next save must not hide the parse failure.
        fail("avatar index is corrupt", 500);
      }
      return [];
    }
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, `${JSON.stringify({ version: 1, records: this.records }, null, 2)}\n`, "utf8");
  }

  find(identity) {
    const clean = String(identity ?? "").trim();
    if (!clean) return null;
    return (
      this.records.find(
        (record) =>
          record.userId === clean || (Array.isArray(record.aliases) && record.aliases.includes(clean)),
      ) ?? null
    );
  }

  urlFor(identity) {
    const record = this.find(identity);
    if (!record) return null;
    return `/api/avatars/${encodeURIComponent(record.userId)}?v=${encodeURIComponent(record.version)}`;
  }

  put({ userId, matrixId = null, contentType, bytes }) {
    const cleanUserId = String(userId ?? "").trim();
    if (!cleanUserId) fail("userId is required");
    const type = normalizeAvatarContentType(contentType);
    if (!type) fail("avatar must be image/png, image/jpeg or image/webp", 415);
    if (!Buffer.isBuffer(bytes) || !bytes.length) fail("avatar image is required");
    if (bytes.length > AVATAR_MAX_BYTES) fail("avatar must be at most 1MB", 413);
    const detected = detectAvatarContentType(bytes);
    if (!detected || detected !== type) {
      fail("avatar content does not match image/png, image/jpeg or image/webp", 415);
    }
    const sha256 = digest(bytes);
    const version = sha256.slice(0, 16);
    const fileName = `${digest(cleanUserId).slice(0, 32)}-${version}.${MIME_EXT[type]}`;
    const filePath = join(this.dir, fileName);
    writeFileAtomic(filePath, bytes);
    const previous = this.records.find((record) => record.userId === cleanUserId) ?? null;
    const record = {
      userId: cleanUserId,
      aliases: normalizedAliases(cleanUserId, matrixId),
      fileName,
      contentType: type,
      size: bytes.length,
      sha256,
      version,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.records = [...this.records.filter((item) => item.userId !== cleanUserId), record];
    this.#save();
    if (previous?.fileName && previous.fileName !== fileName) {
      try {
        unlinkSync(join(this.dir, previous.fileName));
      } catch {
        // Best effort: the old file is no longer referenced by the index.
      }
    }
    return { ...record, aliases: [...record.aliases], avatarUrl: this.urlFor(cleanUserId) };
  }

  remove(userId) {
    const clean = String(userId ?? "").trim();
    const previous = this.records.find((record) => record.userId === clean) ?? null;
    if (!previous) return false;
    this.records = this.records.filter((record) => record.userId !== clean);
    this.#save();
    try {
      unlinkSync(join(this.dir, previous.fileName));
    } catch {
      // Index removal is authoritative; stale files can be swept manually.
    }
    return true;
  }

  read(identity) {
    const record = this.find(identity);
    if (!record) return null;
    const filePath = join(this.dir, record.fileName);
    try {
      const info = statSync(filePath);
      if (!info.isFile() || info.size !== record.size || info.size > AVATAR_MAX_BYTES) return null;
      const bytes = readFileSync(filePath);
      if (digest(bytes) !== record.sha256) return null;
      return { record: { ...record, aliases: [...(record.aliases ?? [])] }, bytes };
    } catch {
      return null;
    }
  }
}
