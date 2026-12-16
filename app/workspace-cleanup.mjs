// Safe, dry-run-first workspace cleanup. Cleanup only ever considers paths the
// caller lists in `include`; there is no implicit scan of workspace contents.
// `.git`, `node_modules`, symlinks, and the app snapshot store are never
// previewed or removed. applyCleanup only accepts in-memory candidates produced
// by previewCleanup and re-checks the root after preview.

import { lstat, readdir, realpath, rm, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const PREVIEWED = Symbol("workspaceCleanupPreviewed");
const SNAPSHOT_STORE = ["data", "workspace-snapshots"];
const PROTECTED_NAMES = new Set([".git", "node_modules"]);

function pathSegments(value) {
  return String(value)
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

function protectedReason(relativePath, root) {
  const parts = pathSegments(relativePath);
  for (const part of parts) {
    if (PROTECTED_NAMES.has(part)) return `protected:${part}`;
  }
  // Also catch a workspace rooted at `.../data` whose relative include is just
  // `workspace-snapshots/...`, and a root that is the snapshot store itself.
  const absoluteParts = pathSegments(resolve(root, relativePath));
  for (let i = 0; i <= absoluteParts.length - SNAPSHOT_STORE.length; i += 1) {
    if (SNAPSHOT_STORE.every((name, offset) => absoluteParts[i + offset] === name)) {
      return "protected:data/workspace-snapshots";
    }
  }
  return null;
}

function isInside(root, target) {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isInsideOrEqual(root, target) {
  return resolve(root) === resolve(target) || isInside(root, target);
}

function normalizeDuration(value, name) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

function normalizeBytes(value) {
  if (value === undefined || value === null) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error("maxBytes must be a non-negative number");
  return Math.floor(n);
}

function candidate({ root, path: absolute, type, bytes, mtimeMs }) {
  return {
    root,
    path: absolute,
    relative: relative(root, absolute),
    type,
    bytes,
    mtimeMs,
    ageMs: Math.max(0, Date.now() - mtimeMs),
  };
}

async function scanDirectory(absolute, root, cutoff, skipped) {
  const rel = relative(root, absolute);
  let info;
  try {
    info = await lstat(absolute);
  } catch (err) {
    skipped.push({ path: absolute, relative: rel, reason: err.code === "ENOENT" ? "missing" : "unreadable" });
    return { removable: false, candidates: [], bytes: 0, newestMtimeMs: 0 };
  }
  let names;
  try {
    names = await readdir(absolute);
  } catch {
    skipped.push({ path: absolute, relative: rel, reason: "unreadable" });
    return { removable: false, candidates: [], bytes: 0, newestMtimeMs: 0 };
  }
  const candidates = [];
  let bytes = 0;
  let newestMtimeMs = names.length === 0 ? info.mtimeMs : 0;
  let removable = true;

  for (const name of names) {
    const child = join(absolute, name);
    const childRel = relative(root, child);
    const guard = protectedReason(childRel, root);
    if (guard) {
      skipped.push({ path: child, relative: childRel, reason: guard });
      removable = false;
      continue;
    }
    let childInfo;
    try {
      childInfo = await lstat(child);
    } catch (err) {
      skipped.push({
        path: child,
        relative: childRel,
        reason: err.code === "ENOENT" ? "missing" : "unreadable",
      });
      removable = false;
      continue;
    }
    if (childInfo.isSymbolicLink()) {
      skipped.push({ path: child, relative: childRel, reason: "symlink" });
      removable = false;
      continue;
    }
    if (childInfo.isDirectory()) {
      const nested = await scanDirectory(child, root, cutoff, skipped);
      candidates.push(...(nested.removable ? [nested.candidate] : nested.candidates));
      bytes += nested.bytes;
      newestMtimeMs = Math.max(newestMtimeMs, nested.newestMtimeMs);
      if (!nested.removable) removable = false;
      continue;
    }
    if (!childInfo.isFile()) {
      skipped.push({ path: child, relative: childRel, reason: "not-a-file" });
      removable = false;
      continue;
    }
    if (cutoff !== null && childInfo.mtimeMs > cutoff) {
      skipped.push({ path: child, relative: childRel, reason: "too-new" });
      removable = false;
      continue;
    }
    candidates.push(
      candidate({ root, path: child, type: "file", bytes: childInfo.size, mtimeMs: childInfo.mtimeMs }),
    );
    bytes += childInfo.size;
    newestMtimeMs = Math.max(newestMtimeMs, childInfo.mtimeMs);
  }

  if (!removable || (cutoff !== null && newestMtimeMs > cutoff)) {
    return { removable: false, candidates, bytes, newestMtimeMs };
  }
  return {
    removable: true,
    candidate: candidate({ root, path: absolute, type: "directory", bytes, mtimeMs: newestMtimeMs }),
    candidates,
    bytes,
    newestMtimeMs,
  };
}

export async function previewCleanup({ root, olderThanMs, maxBytes, include } = {}) {
  const anchor = resolve(String(root ?? ""));
  if (!root) throw new Error("root is required");
  let rootInfo;
  try {
    rootInfo = await lstat(anchor);
  } catch {
    throw new Error("cleanup root not found");
  }
  if (!rootInfo.isDirectory()) throw new Error("cleanup root is not a directory");
  const realRoot = await realpath(anchor);

  const ageMs = normalizeDuration(olderThanMs, "olderThanMs");
  const byteCap = normalizeBytes(maxBytes);
  if (include !== undefined && !Array.isArray(include)) throw new Error("include must be an array of paths");
  const includes = include ?? [];
  const cutoff = ageMs === null ? null : Date.now() - ageMs;
  const skipped = [];
  const collected = [];
  const seen = new Set();

  for (const entry of includes) {
    if (typeof entry !== "string" || !entry.trim())
      throw new Error("include entries must be non-empty paths");
    if (isAbsolute(entry)) throw new Error(`include path must be relative to root: ${entry}`);
    const absolute = resolve(anchor, entry);
    if (!isInsideOrEqual(anchor, absolute)) throw new Error(`include path escapes root: ${entry}`);
    if (seen.has(absolute)) continue;
    seen.add(absolute);

    const rel = relative(anchor, absolute);
    const guard = protectedReason(rel, anchor);
    if (guard) {
      skipped.push({ path: absolute, relative: rel, reason: guard });
      continue;
    }
    let info;
    try {
      info = await lstat(absolute);
    } catch (err) {
      skipped.push({
        path: absolute,
        relative: rel,
        reason: err.code === "ENOENT" ? "missing" : "unreadable",
      });
      continue;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path: absolute, relative: rel, reason: "symlink" });
      continue;
    }
    let realEntry;
    try {
      realEntry = await realpath(absolute);
    } catch {
      skipped.push({ path: absolute, relative: rel, reason: "unreadable" });
      continue;
    }
    if (!isInsideOrEqual(realRoot, realEntry)) {
      skipped.push({ path: absolute, relative: rel, reason: "outside-root" });
      continue;
    }
    if (info.isDirectory()) {
      const scanned = await scanDirectory(absolute, anchor, cutoff, skipped);
      // Never preview the workspace root itself as a removable directory.
      if (scanned.removable && absolute !== anchor) collected.push(scanned.candidate);
      else collected.push(...scanned.candidates);
      continue;
    }
    if (!info.isFile()) {
      skipped.push({ path: absolute, relative: rel, reason: "not-a-file" });
      continue;
    }
    if (cutoff !== null && info.mtimeMs > cutoff) {
      skipped.push({ path: absolute, relative: rel, reason: "too-new" });
      continue;
    }
    collected.push(
      candidate({ root: anchor, path: absolute, type: "file", bytes: info.size, mtimeMs: info.mtimeMs }),
    );
  }

  const unique = [];
  const seenCandidates = new Set();
  for (const item of collected) {
    if (seenCandidates.has(item.path)) continue;
    seenCandidates.add(item.path);
    unique.push(item);
  }
  unique.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));

  const selected = [];
  let bytes = 0;
  let truncated = false;
  for (const item of unique) {
    if (byteCap > 0 && bytes + item.bytes > byteCap) {
      skipped.push({ path: item.path, relative: item.relative, reason: "max-bytes" });
      truncated = true;
      continue;
    }
    selected.push(item);
    bytes += item.bytes;
  }
  for (const item of selected) {
    Object.defineProperty(item, PREVIEWED, { value: true, enumerable: false });
  }

  return {
    root: anchor,
    candidates: selected,
    count: selected.length,
    bytes,
    skipped,
    truncated,
    olderThanMs: ageMs,
    maxBytes: byteCap,
    scannedAt: new Date().toISOString(),
  };
}

function assertPreviewed(item) {
  if (!item || typeof item !== "object" || item[PREVIEWED] !== true) {
    throw new Error("refusing cleanup candidate not produced by previewCleanup");
  }
}

async function findUnsafeEntry(absolute, root) {
  let info;
  try {
    info = await lstat(absolute);
  } catch {
    return "unreadable";
  }
  if (info.isSymbolicLink()) return "symlink";
  if (!info.isDirectory()) return null;
  const names = await readdir(absolute);
  for (const name of names) {
    const child = join(absolute, name);
    const guard = protectedReason(relative(root, child), root);
    if (guard) return guard;
    const unsafe = await findUnsafeEntry(child, root);
    if (unsafe) return unsafe;
  }
  return null;
}

export async function applyCleanup(input, { root } = {}) {
  const candidates = Array.isArray(input) ? input : input?.candidates;
  if (!Array.isArray(candidates)) {
    throw new Error("applyCleanup expects a previewCleanup result or candidate array");
  }
  const requestedRoot = Array.isArray(input) ? (root ?? candidates[0]?.root) : input.root;
  if (requestedRoot === undefined || requestedRoot === null || requestedRoot === "") {
    if (candidates.length === 0) return { root: null, removed: [], skipped: [], bytes: 0 };
    throw new Error("cleanup root is required");
  }
  const anchor = resolve(String(requestedRoot));
  let rootInfo;
  try {
    rootInfo = await lstat(anchor);
  } catch {
    throw new Error("cleanup root not found");
  }
  if (!rootInfo.isDirectory()) throw new Error("cleanup root is not a directory");
  const realRoot = await realpath(anchor);

  // Validate every candidate before deleting anything so a forged or escaped
  // entry cannot cause a partial cleanup.
  for (const item of candidates) {
    assertPreviewed(item);
    if (typeof item.path !== "string" || !item.path) throw new Error("cleanup candidate path is required");
    if (item.root === undefined || resolve(String(item.root)) !== anchor) {
      throw new Error("cleanup candidate root mismatch");
    }
    if (!["file", "directory"].includes(item.type)) throw new Error("cleanup candidate type is invalid");
    const absolute = resolve(item.path);
    if (!isInside(anchor, absolute)) {
      throw new Error(`refusing candidate outside cleanup root: ${item.relative ?? item.path}`);
    }
    const guard = protectedReason(relative(anchor, absolute), anchor);
    if (guard)
      throw new Error(`refusing protected cleanup candidate: ${item.relative ?? item.path} (${guard})`);
  }

  const removed = [];
  const skipped = [];
  let bytes = 0;
  for (const item of candidates) {
    const absolute = resolve(item.path);
    const rel = relative(anchor, absolute);
    let info;
    try {
      info = await lstat(absolute);
    } catch (err) {
      skipped.push({
        path: absolute,
        relative: rel,
        reason: err.code === "ENOENT" ? "missing" : "unreadable",
      });
      continue;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path: absolute, relative: rel, reason: "symlink" });
      continue;
    }
    if (item.type === "file" && !info.isFile()) {
      skipped.push({ path: absolute, relative: rel, reason: "type-changed" });
      continue;
    }
    if (item.type === "directory" && !info.isDirectory()) {
      skipped.push({ path: absolute, relative: rel, reason: "type-changed" });
      continue;
    }
    try {
      const parentReal = await realpath(dirname(absolute));
      if (!isInsideOrEqual(realRoot, parentReal)) {
        skipped.push({ path: absolute, relative: rel, reason: "outside-root" });
        continue;
      }
      if (item.type === "directory") {
        const unsafe = await findUnsafeEntry(absolute, anchor);
        if (unsafe) {
          skipped.push({ path: absolute, relative: rel, reason: unsafe });
          continue;
        }
        await rm(absolute, { recursive: true, force: false });
      } else {
        await unlink(absolute);
      }
      removed.push({ path: absolute, relative: rel, type: item.type, bytes: item.bytes });
      bytes += Number(item.bytes) || 0;
    } catch (err) {
      skipped.push({ path: absolute, relative: rel, reason: `error:${err.code ?? err.message}` });
    }
  }

  return { root: anchor, removed, skipped, bytes, refused: skipped.length };
}
