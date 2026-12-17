// Tool policy shared by the control plane and the gateway host.
//
// The Claude CLI defaults to auto permission mode when it receives no
// --permission-mode flag. That means toolsMode=off must still pass dontAsk;
// otherwise a "no tools" agent can edit files. Keep the policy in one place.

import { FULL_TOOL_LIST } from "./role-templates.mjs";

const TOOL_FLAGS = new Set(["--permission-mode", "--allowedTools", "--tools"]);

const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch", "TodoWrite"];

/** Claude CLI exposes PowerShell on Windows and Bash elsewhere. */
export function platformShellTool() {
  return process.platform === "win32" ? "PowerShell" : "Bash";
}

export function platformToolName(name) {
  const value = String(name ?? "").trim();
  if (value === "Bash" || value === "PowerShell" || value === "Shell") return platformShellTool();
  return value;
}

/** Force a Claude turn to a read-only tool set for a ro workspace lease. */
export function readOnlyToolArgs(runtime) {
  if (runtime !== "claude") return [];
  const tools = READ_ONLY_TOOLS.join(",");
  return ["--tools", tools, "--permission-mode", "dontAsk", "--allowedTools", tools];
}

export function allowedToolsFor(template, mode, approvedTools = [], fullAccess = false) {
  // fullAccess is the explicit operator override: every tool, including
  // Edit/Write for reviewer roles. Without it, the role remains the boundary.
  if (mode === "off") return [];
  if (fullAccess) return [...new Set(FULL_TOOL_LIST.map(platformToolName))];
  const roleTools = (template?.tools?.allow ?? []).map(platformToolName);
  const approved = (template?.readOnly
    ? approvedTools.filter((tool) => !["Edit", "Write"].includes(tool))
    : approvedTools
  ).map(platformToolName);
  return [...new Set([...roleTools, ...approved])];
}

export function toolArgsFor(template, mode, runtime, approvedTools = [], fullAccess = false) {
  if (runtime !== "claude") return [];
  const allow = allowedToolsFor(template, mode, approvedTools, fullAccess);
  if (!allow.length) return ["--tools", "", "--permission-mode", "dontAsk"];
  return ["--tools", allow.join(","), "--permission-mode", "dontAsk", "--allowedTools", allow.join(",")];
}

export function normalizeApprovedTools(input) {
  if (!Array.isArray(input)) return [];
  return [
    ...new Set(
      input
        .map(platformToolName)
        .filter((tool) => FULL_TOOL_LIST.includes(tool)),
    ),
  ];
}

/** Keep non-tool extra args, but always apply the current tool policy. */
export function mergeToolArgs(base = [], toolArgs = []) {
  const kept = [];
  for (let i = 0; i < base.length; i++) {
    const arg = base[i];
    if (TOOL_FLAGS.has(arg)) {
      const value = base[i + 1];
      if (value && !value.startsWith("--")) i++;
      continue;
    }
    kept.push(arg);
  }
  return [...kept, ...toolArgs];
}
