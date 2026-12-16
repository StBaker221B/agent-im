// Node-managed workspace layout.
//
// A node can configure AGENT_IM_WORKSPACE_ROOT (config paths.workspaceRoot).
// Agents and task workspaces handled by that node create subspaces under it:
//   <root>/agents/<agent-name>/
//   <root>/tasks/<task-id>/
// Explicit agent cwd / task workspace settings still take precedence.
// fullAccess is unchanged: it can still reach outside this root when enabled.

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export function workspaceRootFromEnv(env = process.env) {
  const raw = String(env.AGENT_IM_WORKSPACE_ROOT ?? "").trim();
  return raw ? resolve(raw) : null;
}

export function safeWorkspaceName(value) {
  const cleaned = String(value ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/[.-]+$/, "")
    .slice(0, 120);
  return cleaned || "workspace";
}

export function agentWorkspacePath(root, agentName) {
  return join(resolve(String(root)), "agents", safeWorkspaceName(agentName));
}

export function taskWorkspacePath(root, taskId) {
  return join(resolve(String(root)), "tasks", safeWorkspaceName(taskId));
}

export function ensureNodeWorkspaceDir(path) {
  const resolved = resolve(String(path));
  mkdirSync(resolved, { recursive: true });
  return resolved;
}
