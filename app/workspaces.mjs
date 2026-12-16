// Workspace providers: validate a directory, create a folder workspace, or
// create a git worktree. The durable record lives in store.workspaces; this
// module only owns filesystem/git side effects and their validation.

import { mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { createWorktree, removeWorktree, repoRoot } from "./worktrees.mjs";

function comparisonPath(value) {
  const text = String(value ?? "");
  return process.platform === "win32" ? text.toLowerCase() : text;
}

function isSameOrInside(root, target) {
  const rel = relative(comparisonPath(root), comparisonPath(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Validate a workspace path before it is recorded.
 * - absolute and an existing directory
 * - never a filesystem root
 * - never the app data directory or an agent home; only dataDir/worktrees and
 *   dataDir/workspaces are allowed inside it
 * - symlinks are resolved and re-checked so a link cannot smuggle the app data
 *   directory into a workspace
 */
export function validateWorkspacePath({ path, dataDir } = {}) {
  const raw = String(path ?? "").trim();
  if (!raw) return { error: "workspace path is required" };
  if (!isAbsolute(raw)) return { error: "workspace path must be absolute" };
  const resolved = resolve(raw);
  if (!isDirectory(resolved)) return { error: "workspace path is not an existing directory" };
  if (parse(resolved).root === resolved) return { error: "workspace path cannot be a filesystem root" };

  const dataRoot = resolve(String(dataDir ?? ""));
  const allowedRoots = [resolve(dataRoot, "worktrees"), resolve(dataRoot, "workspaces")];
  const restricted = (candidate) => {
    if (!isSameOrInside(dataRoot, candidate)) return null;
    if (allowedRoots.some((root) => isSameOrInside(root, candidate))) return null;
    return { error: "workspace path cannot be inside the data directory" };
  };

  const direct = restricted(resolved);
  if (direct) return direct;
  try {
    const real = realpathSync(resolved);
    const viaReal = restricted(real);
    if (viaReal) return viaReal;
  } catch {
    // The path was already stat'ed; a realpath failure is not a reason to
    // accept a possibly-restricted path. Fail closed.
    return { error: "workspace path could not be resolved" };
  }
  return { ok: true };
}

export function workspaceState(workspace) {
  if (!workspace?.path) return "missing";
  return isDirectory(workspace.path) ? "ready" : "missing";
}

export function createFolderWorkspace({ store, path, name, taskId = null, ownerId, tenantId } = {}) {
  if (!store) return { error: "store required" };
  const check = validateWorkspacePath({ path, dataDir: store.dataDir });
  if (check.error) return { error: check.error };
  const resolved = resolve(String(path));
  const label = String(name ?? basename(resolved)).trim() || basename(resolved);
  const workspace = store.addWorkspace({
    kind: "task",
    name: label.slice(0, 200),
    path: resolved,
    provider: "folder",
    taskId,
    ownerId,
    tenantId,
  });
  if (!workspace) return { error: "workspace could not be recorded" };
  if (workspace.kind !== "task" || workspace.provider !== "folder") {
    return { error: `workspace path is already registered as a ${workspace.kind} workspace` };
  }
  return { workspace };
}

export function createGitWorkspace({
  store,
  repoPath,
  base = "HEAD",
  taskId,
  label,
  rootDir,
  ownerId,
  tenantId,
  now = Date.now(),
} = {}) {
  if (!store) return { error: "store required" };
  if (!repoPath) return { error: "repoPath required" };
  if (!taskId) return { error: "taskId required" };
  if (!rootDir) return { error: "rootDir required" };

  let repo;
  try {
    repo = repoRoot(repoPath);
  } catch (err) {
    return { error: `repo: ${err.message}` };
  }

  try {
    mkdirSync(resolve(String(rootDir)), { recursive: true });
  } catch (err) {
    return { error: `rootDir: ${err.message}` };
  }
  const check = validateWorkspacePath({ path: rootDir, dataDir: store.dataDir });
  if (check.error) return { error: `rootDir: ${check.error}` };

  let worktree;
  try {
    worktree = createWorktree({
      repoPath: repo,
      agentName: label ?? taskId,
      base,
      rootDir,
      stamp: now,
    });
  } catch (err) {
    return { error: `worktree: ${err.message}` };
  }

  try {
    const workspace = store.addWorkspace({
      kind: "task",
      name: String(label ?? taskId).slice(0, 200),
      path: worktree.path,
      provider: "git",
      repo: worktree.repo,
      branch: worktree.branch,
      base,
      taskId,
      ownerId,
      tenantId,
    });
    if (!workspace) throw new Error("workspace could not be recorded");
    return { workspace, worktree };
  } catch (err) {
    try {
      removeWorktree({ repo: worktree.repo, path: worktree.path });
    } catch {
      // best effort cleanup; the original error is what matters
    }
    return { error: `workspace: ${err.message}` };
  }
}

/** Shared gate before a task may bind/execute a workspace record. */
export function workspaceBindBlocker({ workspace, dataDir, tenantId = null } = {}) {
  if (!workspace) return "workspace not found";
  if (tenantId && workspace.tenantId && workspace.tenantId !== tenantId) {
    return "workspace not found";
  }
  const check = validateWorkspacePath({ path: workspace.path, dataDir });
  return check.error ?? null;
}
