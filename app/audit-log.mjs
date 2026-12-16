// Rotate the append-only audit log before it grows without bound.
// The gateway keeps appending to the same path; rotation happens at startup
// when no writer is active.

import { existsSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function rotateAuditLog({ path, maxBytes = 50 * 1024 * 1024, keep = 3, now = Date.now } = {}) {
  if (!path || !existsSync(path)) return null;
  const size = statSync(path).size;
  if (size <= maxBytes) return null;
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  const rotated = `${path}.${stamp}`;
  renameSync(path, rotated);
  const dir = dirname(path);
  const prefix = `${basename(path)}.`;
  const old = readdirSync(dir)
    .filter((name) => name.startsWith(prefix))
    .map((name) => join(dir, name))
    .filter((file) => file !== rotated)
    .sort()
    .reverse();
  for (const file of old.slice(Math.max(0, keep - 1))) {
    try {
      unlinkSync(file);
    } catch {
      // best effort
    }
  }
  return rotated;
}
