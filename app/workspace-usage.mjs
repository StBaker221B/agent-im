// Bounded recursive workspace usage scan. Files are written directly by agent
// tools, so this is observability/quota reporting, not a filesystem sandbox.

import { readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";

export async function scanWorkspace(path, { maxFiles = 20_000, maxMs = 3_000 } = {}) {
  const root = resolve(String(path ?? ""));
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(10, Number(maxMs) || 3_000);
  const limit = Math.max(1, Number(maxFiles) || 20_000);
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  let truncated = false;

  async function walk(dir) {
    if (files >= limit || Date.now() > deadline) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files >= limit || Date.now() > deadline) {
        truncated = true;
        return;
      }
      const child = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        dirs += 1;
        await walk(child);
      } else if (entry.isFile()) {
        files += 1;
        try {
          const info = await stat(child);
          bytes += info.size;
        } catch {
          // vanished or unreadable
        }
      }
    }
  }

  await walk(root);
  return {
    path: root,
    bytes,
    files,
    dirs,
    truncated,
    scannedAt: new Date().toISOString(),
    ms: Date.now() - startedAt,
  };
}

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
