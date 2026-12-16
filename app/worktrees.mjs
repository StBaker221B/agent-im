// Minimal git worktree lifecycle for agent workspaces.
//
// This does not merge branches; it only gives an agent an isolated checkout
// and branch so coding agents do not share a working tree.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  }).trim();
}

export function repoRoot(repoPath) {
  const repo = resolve(String(repoPath));
  if (!existsSync(repo)) throw new Error("repo not found");
  const root = git(repo, ["rev-parse", "--show-toplevel"]);
  if (!root) throw new Error("not a git repository");
  return resolve(root);
}

export function createWorktree({ repoPath, agentName, base = "HEAD", rootDir, stamp = Date.now() }) {
  const repo = repoRoot(repoPath);
  const safeName =
    String(agentName)
      .replace(/[^a-zA-Z0-9._-]/g, "-")
      .slice(0, 40) || "agent";
  const branch = `agent/${safeName}/${stamp.toString(36)}`;
  const path = join(resolve(rootDir), `${safeName}-${stamp.toString(36)}`);
  mkdirSync(resolve(rootDir), { recursive: true });
  git(repo, ["worktree", "add", "-b", branch, path, base]);
  return { repo, path, branch };
}

export function removeWorktree({ repo, path }) {
  if (!repo || !path) throw new Error("repo and path required");
  git(repo, ["worktree", "remove", "--force", path]);
  return true;
}

export function listWorktrees(repoPath) {
  const repo = repoRoot(repoPath);
  return git(repo, ["worktree", "list", "--porcelain"]);
}

/** Merge a worktree branch into the repo's current branch. The caller (human)
 * must be explicit; this refuses dirty trees and self-merges. */
export function mergeWorktree({ repo, branch, message = "merge agent worktree" }) {
  const root = repoRoot(repo);
  const status = git(root, ["status", "--porcelain"]);
  if (status) throw new Error("main working tree is dirty; commit/stash before merging");
  const current = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!current || current === "HEAD") throw new Error("repository is in detached HEAD");
  if (current === branch) throw new Error("cannot merge a branch into itself");
  const identity = [];
  for (const key of ["user.name", "user.email"]) {
    try {
      if (!git(root, ["config", "--get", key])) throw new Error("unset");
    } catch {
      identity.push("-c", `${key}=${key === "user.name" ? "Agent IM" : "agent-im@localhost"}`);
    }
  }
  try {
    return git(root, [...identity, "merge", "--no-ff", branch, "-m", message]);
  } catch (err) {
    const mergeHead = join(root, ".git", "MERGE_HEAD");
    if (!existsSync(mergeHead)) throw err;
    let conflicts = [];
    try {
      conflicts = git(root, ["diff", "--name-only", "--diff-filter=U"])
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      // fall through with the original git error
    }
    try {
      git(root, ["merge", "--abort"]);
    } catch {
      // best effort; report the original conflict either way
    }
    const error = new Error(
      conflicts.length ? `merge conflict: ${conflicts.join(", ")}` : "merge conflict; aborted",
    );
    error.conflicts = conflicts;
    throw error;
  }
}
