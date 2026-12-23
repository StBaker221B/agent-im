// Local snapshot backups for the control-plane data files.
//
// Backups include auth.json/secrets.json because a restore must keep logins
// and Matrix tokens. They live under app/data (gitignored) and should be
// protected like the originals. Audit JSONL is not copied here (it can grow);
// use /api/audit/export for audit retention.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const DEFAULT_FILES = [
  "state.json",
  "tasks.json",
  "goals.json",
  "automations.json",
  "automation-runs.json",
  "turns.json",
  "approvals.json",
  "host-approvals.json",
  "auth.json",
  "secrets.json",
  "gateway-state.json",
  "hosts.json",
  "node.json",
  "peers.json",
  "peer-outbox.json",
  "peer-inbox.json",
  "issues.json",
  "artifacts.json",
  "media-index.json",
  "hub-link.json",
  "hub-outbox.json",
  "hub-cursors.json",
  "hub-known-head.json",
  "hub-shadow-report.json",
  "hub-shadow-state.json",
  "hub-settings.json",
];

function stamp(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

export class BackupManager {
  constructor({ dataDir, now = Date.now, keep = 7, key = null }) {
    this.dataDir = dataDir;
    this.root = join(dataDir, "backups");
    this.now = now;
    this.keep = Math.max(1, Number(keep) || 7);
    this.key = typeof key === "string" && /^[0-9a-f]{64}$/i.test(key) ? Buffer.from(key, "hex") : null;
  }

  list() {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root)
      .filter((name) => name.startsWith("agentim-"))
      .map((name) => {
        const path = join(this.root, name);
        let info;
        try {
          info = statSync(path);
        } catch {
          return null;
        }
        let manifest = null;
        try {
          manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
        } catch {
          // older/manual backup without manifest
        }
        return {
          name,
          path,
          createdAt: manifest?.createdAt ?? info.birthtime?.toISOString?.() ?? null,
          files: manifest?.files ?? this.#files(path),
        };
      })
      .filter(Boolean)
      .sort((a, b) => String(b.name).localeCompare(String(a.name)));
  }

  latest() {
    return this.list()[0] ?? null;
  }

  #files(dir) {
    try {
      return readdirSync(dir).filter((name) => name !== "manifest.json");
    } catch {
      return [];
    }
  }

  create({ files = DEFAULT_FILES } = {}) {
    mkdirSync(this.root, { recursive: true });
    const dir = join(this.root, `agentim-${stamp(new Date(this.now()))}`);
    mkdirSync(dir, { recursive: true });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Windows may not support POSIX modes
    }
    const copied = [];
    for (const name of files) {
      const source = join(this.dataDir, name);
      if (!existsSync(source)) continue;
      const target = join(dir, name);
      if (this.key) {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", this.key, iv);
        const plain = readFileSync(source);
        const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
        const payload = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
        writeFileSync(`${target}.enc`, payload);
        copied.push(`${name}.enc`);
      } else {
        copyFileSync(source, target);
        try {
          chmodSync(target, 0o600);
        } catch {
          // Windows may not support POSIX modes
        }
        copied.push(name);
      }
    }
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify(
        {
          version: 1,
          createdAt: new Date(this.now()).toISOString(),
          encrypted: Boolean(this.key),
          files: copied,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    this.prune();
    return { dir, files: copied, encrypted: Boolean(this.key) };
  }

  prune() {
    const dirs = this.list();
    for (const item of dirs.slice(this.keep)) {
      rmSync(item.path, { recursive: true, force: true });
    }
    return dirs.length - Math.min(dirs.length, this.keep);
  }

  maybeCreate({ maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
    const latest = this.latest();
    if (!latest) return this.create();
    const created = latest.createdAt ? Date.parse(latest.createdAt) : 0;
    if (Number.isFinite(created) && this.now() - created < maxAgeMs) return null;
    return this.create();
  }
}

export function decryptBackupFile(payload, keyHex) {
  if (!/^[0-9a-f]{64}$/i.test(String(keyHex ?? ""))) throw new Error("backup key must be 32-byte hex");
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (data.length < 12 + 16 + 1) throw new Error("backup payload too short");
  const key = Buffer.from(keyHex, "hex");
  const iv = data.subarray(0, 12);
  const tag = data.subarray(12, 28);
  const ciphertext = data.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
