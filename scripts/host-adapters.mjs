// Host-side adapter factory. Bundled into the standalone runtime host package;
// intentionally separate from the control-plane app/ bundle.

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ClaudeAdapter } from "../engine/src/claude-adapter.mjs";
import { CliAdapter } from "../engine/src/cli-adapter.mjs";
import { cliRuntimeProfile } from "../engine/src/cli-runtimes.mjs";
import { ScriptPeer, scripts } from "../engine/src/script-peer.mjs";
import { agentWorkspacePath, taskWorkspacePath } from "../app/node-workspaces.mjs";

function safeName(name) {
  return (
    String(name || "agent")
      .replace(/[^a-zA-Z0-9._-]/g, "-")
      .slice(0, 60) || "agent"
  );
}

export function resolveHostAgentCwd({
  agentName,
  workspaceRoot = null,
  hostData,
  cwd = null,
  taskId = null,
} = {}) {
  if (taskId) {
    return workspaceRoot
      ? taskWorkspacePath(workspaceRoot, taskId)
      : join(hostData, "tasks", safeName(taskId));
  }
  if (workspaceRoot) return agentWorkspacePath(workspaceRoot, agentName ?? "agent");
  if (cwd) return resolve(cwd);
  return join(hostData, "agents", safeName(agentName ?? "agent"), "workspace");
}

export async function createLocalRuntime(
  config,
  { hostData, workspaceRoot = null, taskId = null, log = console.log } = {},
) {
  if (!config?.runtime) throw new Error("agentConfig.runtime required");
  const name = safeName(config.name);
  const fallback = join(hostData, "agents", name, "workspace");
  mkdirSync(fallback, { recursive: true });
  const cwd = resolveHostAgentCwd({
    agentName: name,
    workspaceRoot,
    hostData,
    cwd: config.cwd ?? null,
    taskId,
  });
  if (workspaceRoot || taskId) mkdirSync(cwd, { recursive: true });
  mkdirSync(join(hostData, "sessions"), { recursive: true });
  const sessionStorePath = join(hostData, "sessions", `${name}.json`);
  const runtimeLog = (message) => log(`[${config.runtime}:${name}] ${message}`);

  if (config.runtime === "claude") {
    return new ClaudeAdapter({
      command: "claude",
      cwd,
      agentId: config.id,
      model: config.model ?? undefined,
      systemPrompt: config.systemPrompt,
      extraArgs: Array.isArray(config.extraArgs) ? config.extraArgs : [],
      turnTimeoutMs: 300_000,
      sessionScope: config.sessionScope ?? "agent",
      sessionStorePath,
      log: runtimeLog,
    });
  }
  if (["codex", "hermes", "openclaw", "dsh"].includes(config.runtime)) {
    return new CliAdapter(cliRuntimeProfile(config.runtime), {
      agentId: config.id,
      agentName: name,
      cwd,
      model: config.model ?? undefined,
      systemPrompt: config.systemPrompt,
      turnTimeoutMs: 300_000,
      sessionScope: config.sessionScope ?? "agent",
      sessionStorePath,
      promptDir: join(hostData, "sessions"),
      sessionRoot: config.runtime === "dsh" ? join(hostData, "sessions", "dsh-sessions") : undefined,
      log: runtimeLog,
    });
  }
  if (config.runtime === "script") {
    return new ScriptPeer({ agentId: config.id, handler: scripts[config.script] ?? scripts.reviewer });
  }
  throw new Error(`unsupported remote runtime: ${config.runtime}`);
}
