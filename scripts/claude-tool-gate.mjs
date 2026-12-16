#!/usr/bin/env node
// Claude Code PreToolUse hook: ask the control plane before a tool runs.
// Configured per opt-in agent via --settings; fails closed if the gate is
// unreachable. Exit 2 blocks the tool; exit 0 + permissionDecision=allow lets
// the normal CLI permission layer continue.

const url = String(process.env.AGENT_IM_TOOL_GATE_URL ?? "").trim();
const token = String(process.env.AGENT_IM_TOOL_GATE_TOKEN ?? "").trim();
const agentId = String(process.env.AGENT_IM_TOOL_GATE_AGENT ?? "").trim();
const failOpen = process.env.AGENT_IM_TOOL_GATE_FAIL_OPEN === "1";

function block(message) {
  // JSON deny is the reliable cross-version path. Exit 2 is documented but
  // was observed to be fail-open in some 2.1.x builds.
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: message,
      },
    }),
  );
  process.exit(0);
}

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let event;
try {
  event = JSON.parse(raw || "{}");
} catch {
  block("tool gate: invalid hook JSON");
}
if (!url || !token || !agentId) block("tool gate: missing hook configuration");

let answer;
try {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      agentId,
      tool: event.tool_name,
      input: event.tool_input ?? null,
      toolUseId: event.tool_use_id ?? null,
      sessionId: event.session_id ?? null,
    }),
    signal: AbortSignal.timeout(8_000),
  });
  answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(answer?.error ?? `gate ${res.status}`);
} catch (err) {
  if (failOpen) process.exit(0);
  block(`tool gate unavailable: ${err.message}`);
}

if (answer?.allow) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: answer.reason ?? "agent-im approved",
      },
    }),
  );
  process.exit(0);
}
block(answer?.message ?? `tool gate denied ${event.tool_name ?? "tool"}`);
