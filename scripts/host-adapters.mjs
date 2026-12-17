// Host-side adapter factory. Bundled into the standalone runtime host package;
// intentionally separate from the control-plane app/ bundle.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeAdapter } from "../engine/src/claude-adapter.mjs";
import { CliAdapter } from "../engine/src/cli-adapter.mjs";
import { cliRuntimeProfile } from "../engine/src/cli-runtimes.mjs";
import { ScriptPeer, scripts } from "../engine/src/script-peer.mjs";
import { agentWorkspacePath, taskWorkspacePath } from "../app/node-workspaces.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const TOOL_GATE_HOOK = resolve(here, "..", "scripts", "claude-tool-gate.mjs");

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
  { hostData, workspaceRoot = null, taskId = null, toolGate = null, log = console.log } = {},
) {
  if (!config?.runtime) throw new Error("agentConfig.runtime required");
  const name = safeName(config.name);
  const fallback = join(hostData, "agents", name, "workspace");
  if (!workspaceRoot && !taskId) mkdirSync(fallback, { recursive: true });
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
  const gateEnabled = Boolean(config.toolGate && toolGate?.url && toolGate?.token);

  if (config.runtime === "claude") {
    let gateArgs = [];
    const gateEnv = {};
    if (gateEnabled) {
      const settingsPath = join(hostData, "sessions", `${name}.tool-gate-settings.json`);
      writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: "*",
                  hooks: [
                    {
                      type: "command",
                      command: process.execPath,
                      args: [TOOL_GATE_HOOK],
                      timeout: 10_000,
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      gateArgs = ["--settings", settingsPath];
      gateEnv.AGENT_IM_TOOL_GATE_URL = String(toolGate.url);
      gateEnv.AGENT_IM_TOOL_GATE_TOKEN = String(toolGate.token);
      gateEnv.AGENT_IM_TOOL_GATE_AGENT = String(config.id ?? "");
    }
    return new ClaudeAdapter({
      command: "claude",
      cwd,
      agentId: config.id,
      model: config.model ?? undefined,
      systemPrompt: config.systemPrompt,
      extraArgs: [...(Array.isArray(config.extraArgs) ? config.extraArgs : []), ...gateArgs],
      env: gateEnv,
      bare: gateArgs.length === 0,
      turnTimeoutMs: 300_000,
      sessionScope: config.sessionScope ?? "agent",
      sessionStorePath,
      log: runtimeLog,
    });
  }
  if (["codex", "hermes", "openclaw", "dsh"].includes(config.runtime)) {
    const profile = cliRuntimeProfile(config.runtime);
    const hookMeta = profile.capabilities?.approvalHook;
    const approvalHook =
      gateEnabled && hookMeta?.supported && hookMeta?.autoWire
        ? {
            url: String(toolGate.url),
            token: String(toolGate.token),
            agentId: String(config.id ?? ""),
            bypassHookTrust: Boolean(hookMeta.trust?.bypassFlag),
          }
        : null;
    return new CliAdapter(profile, {
      agentId: config.id,
      agentName: name,
      cwd,
      model: config.model ?? undefined,
      profileName:
        config.runtime === "hermes"
          ? (config.hermesProfile ?? undefined)
          : config.runtime === "dsh"
            ? (config.dshProfile ?? undefined)
            : undefined,
      systemPrompt: config.systemPrompt,
      turnTimeoutMs: 300_000,
      sessionScope: config.sessionScope ?? "agent",
      sessionStorePath,
      promptDir: join(hostData, "sessions"),
      sessionRoot: config.runtime === "dsh" ? join(hostData, "sessions", "dsh-sessions") : undefined,
      approvalHook,
      log: runtimeLog,
    });
  }
  if (config.runtime === "script") {
    return new ScriptPeer({ agentId: config.id, handler: scripts[config.script] ?? scripts.reviewer });
  }
  throw new Error(`unsupported remote runtime: ${config.runtime}`);
}
