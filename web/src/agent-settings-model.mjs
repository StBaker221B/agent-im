// Pure view-model helpers for AgentSettings. Kept separate so node:test can
// cover the "don't silently rewrite stored policy" and runtime-parity rules.

export const TOOLS_MODES = ["template", "full", "off"];

// Must stay aligned with app/server.mjs TOOL_GATE_RUNTIMES and
// app/runtime-security.mjs toolGateSupported().
const TOOL_GATE_RUNTIMES = new Set(["claude", "codex"]);

// Runtimes whose prompts/adapters accept a toolsMode (all real CLI runtimes;
// script peers have no tools). Mirrors app/server.mjs createAgent toolsRuntime
// and NewAgentModal's toolsMode selector.
const TOOLS_MODE_RUNTIMES = new Set(["claude", "codex", "hermes", "openclaw", "dsh"]);

/**
 * Read the stored toolsMode without collapsing legacy "full" into "template":
 * saving an unrelated AgentSettings field must not silently change tool policy.
 */
export function initialToolsMode(agent = {}) {
  if (TOOLS_MODES.includes(agent?.toolsMode)) return agent.toolsMode;
  return agent?.toolsEnabled === false ? "off" : "template";
}

/** Whether this runtime has a wired PreToolUse hook the UI can enable. */
export function toolGateRuntimeSupported(runtime) {
  return TOOL_GATE_RUNTIMES.has(String(runtime ?? ""));
}

/** Whether this runtime accepts a toolsMode setting in AgentSettings. */
export function toolsModeRuntimeSupported(runtime) {
  return TOOLS_MODE_RUNTIMES.has(String(runtime ?? ""));
}
