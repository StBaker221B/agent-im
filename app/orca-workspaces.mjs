// Orca-backed workspace provider.
//
// A task can ask Orca for a managed worktree. The control plane records the
// returned path as the execution root; lease/claim/execution layers remain
// provider-agnostic. The Orca app must be running for create to succeed.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { validateWorkspacePath } from "./workspaces.mjs";

export function resolveOrcaCli(env = process.env) {
  const explicit = String(env.AGENT_IM_ORCA_CLI ?? "").trim();
  if (explicit) return explicit;
  const fromOrca = String(env.ORCA_CLI_COMMAND ?? "").trim();
  if (fromOrca) return fromOrca;
  return "orca";
}

function parseJson(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const start = raw.indexOf("{");
  if (start < 0) return null;
  try {
    return JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
}

/** Run one `orca ... --json` command and return its payload. Throws on failure. */
export function runOrca(args, { cwd = null, cli = null, timeoutMs = 60_000, env = process.env } = {}) {
  const command = cli || resolveOrcaCli(env);
  let stdout;
  try {
    stdout = execFileSync(command, [...args, "--json"], {
      cwd: cwd ? resolve(cwd) : undefined,
      encoding: "utf8",
      windowsHide: true,
      timeout: Math.max(1_000, Number(timeoutMs) || 60_000),
    });
  } catch (err) {
    const raw = String(err?.stdout ?? err?.stderr ?? err?.message ?? err);
    const payload = parseJson(raw);
    throw new Error(`orca: ${payload?.error?.message ?? raw.slice(0, 500)}`, { cause: err });
  }
  const payload = parseJson(stdout);
  if (!payload) throw new Error("orca: invalid JSON output");
  if (payload.ok === false) throw new Error(`orca: ${payload.error?.message ?? "request failed"}`);
  return payload;
}

function samePath(a, b) {
  const left = resolve(String(a ?? ""));
  const right = resolve(String(b ?? ""));
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function repoIdFrom(payload) {
  const result = payload?.result ?? payload;
  const repo =
    result?.repo ??
    (Array.isArray(result?.repos) ? result.repos[0] : null) ??
    (Array.isArray(result) ? result[0] : null);
  return repo?.id ?? result?.repoId ?? null;
}

function repoListFrom(payload) {
  const result = payload?.result ?? payload;
  return Array.isArray(result?.repos) ? result.repos : Array.isArray(result) ? result : [];
}

function worktreeFrom(payload) {
  const result = payload?.result ?? payload;
  const worktree =
    result?.worktree ?? (Array.isArray(result?.worktrees) ? result.worktrees[0] : null) ?? result;
  return {
    id: worktree?.id ?? null,
    path: worktree?.path ?? worktree?.worktreePath ?? null,
    branch: worktree?.branch ?? worktree?.branchName ?? null,
  };
}

export function createOrcaWorkspace({
  store,
  repoPath,
  base = "HEAD",
  taskId,
  label,
  ownerId,
  tenantId,
  run = runOrca,
} = {}) {
  if (!store) return { error: "store required" };
  const source = String(repoPath ?? "").trim();
  if (!source) return { error: "repoPath required" };
  if (!taskId) return { error: "taskId required" };
  const repo = resolve(source);
  if (!existsSync(repo)) return { error: "repo: path not found" };

  let repoId;
  try {
    const listed = run(["repo", "list"], { cwd: repo });
    const match = repoListFrom(listed).find((item) => samePath(item?.path, repo));
    repoId = match?.id ?? null;
  } catch (err) {
    return { error: String(err.message ?? err) };
  }
  if (!repoId) {
    let added;
    try {
      added = run(["repo", "add", "--path", repo], { cwd: repo });
    } catch (err) {
      return { error: String(err.message ?? err) };
    }
    repoId = repoIdFrom(added);
  }
  if (!repoId) return { error: "repo: no Orca repo id" };

  const name = String(label ?? taskId)
    .trim()
    .slice(0, 80);
  const args = ["worktree", "create", "--repo", `id:${repoId}`, "--name", name || "task", "--no-parent"];
  const baseRef = String(base ?? "").trim();
  if (baseRef && baseRef.toUpperCase() !== "HEAD") args.push("--base-branch", baseRef);

  let created;
  try {
    created = run(args, { cwd: repo });
  } catch (err) {
    return { error: String(err.message ?? err) };
  }
  const worktree = worktreeFrom(created);
  if (!worktree.path) return { error: "worktree: Orca returned no path" };
  const check = validateWorkspacePath({ path: worktree.path, dataDir: store.dataDir });
  if (check.error) return { error: `workspace: ${check.error}` };

  const workspace = store.addWorkspace({
    kind: "task",
    name: (name || taskId).slice(0, 200),
    path: worktree.path,
    provider: "orca",
    repo,
    branch: worktree.branch,
    base: baseRef || null,
    taskId,
    ownerId,
    tenantId,
  });
  if (!workspace) return { error: "workspace could not be recorded" };
  return { workspace, worktree };
}
