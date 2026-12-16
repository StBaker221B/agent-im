// Bounded workspace snapshot: collect first, abort before copying if over
// limits, then copy. Skips .git/node_modules and symlinks.

import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const DEFAULT_SKIP = new Set([".git", "node_modules", ".venv", "__pycache__"]);

export async function snapshotWorkspace({
  source,
  destination,
  maxFiles = 5_000,
  maxBytes = 100 * 1024 * 1024,
  skip = DEFAULT_SKIP,
} = {}) {
  const root = resolve(String(source ?? ""));
  const out = resolve(String(destination ?? ""));
  if (!source || !destination) throw new Error("source and destination required");
  if (!existsSync(root)) throw new Error("workspace not found");
  if (existsSync(out)) throw new Error("snapshot destination already exists");
  const files = [];
  let bytes = 0;
  let skipped = 0;

  async function collect(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (skip.has(entry.name)) {
        skipped += 1;
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        skipped += 1;
        continue;
      }
      if (entry.isDirectory()) {
        await collect(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(full);
      files.push({ full, relative: relative(root, full), size: info.size });
      bytes += info.size;
      if (files.length > maxFiles) throw new Error(`snapshot exceeds ${maxFiles} files`);
      if (bytes > maxBytes) throw new Error(`snapshot exceeds ${maxBytes} bytes`);
    }
  }

  await collect(root);
  await mkdir(out, { recursive: false });
  for (const file of files) {
    const target = join(out, file.relative);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(file.full, target);
  }
  return { path: out, files: files.length, bytes, skipped };
}
