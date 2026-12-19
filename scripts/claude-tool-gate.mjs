#!/usr/bin/env node
// Claude Code PreToolUse hook: ask the control plane before a tool runs.
// Configured per opt-in agent via --settings; fails closed if the gate is
// unreachable. Exit 2 blocks the tool; exit 0 + permissionDecision=allow lets
// the normal CLI permission layer continue.

const url = String(process.env.AGENT_IM_TOOL_GATE_URL ?? "").trim();
const token = String(process.env.AGENT_IM_TOOL_GATE_TOKEN ?? "").trim();
const agentId = String(process.env.AGENT_IM_TOOL_GATE_AGENT ?? "").trim();
const laneKey = String(process.env.AGENT_IM_LANE_KEY ?? "").trim();
const slotId = String(process.env.AGENT_IM_SLOT_ID ?? "").trim();
const failOpen = process.env.AGENT_IM_TOOL_GATE_FAIL_OPEN === "1";
const requestedWaitMs = Number(process.env.AGENT_IM_TOOL_GATE_WAIT_MS);
const waitMs = Number.isFinite(requestedWaitMs) && requestedWaitMs >= 0 ? requestedWaitMs : 600_000;
const requestedPollMs = Number(process.env.AGENT_IM_TOOL_GATE_POLL_MS);
const pollMs = Number.isFinite(requestedPollMs) && requestedPollMs > 0 ? Math.max(10, requestedPollMs) : 250;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function requestGate(approvalId = null, timeoutMs = 8_000) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      agentId,
      ...(laneKey ? { laneKey } : {}),
      ...(slotId ? { slotId } : {}),
      ...(approvalId ? { approvalId } : {}),
      waitForApproval: true,
      tool: event.tool_name,
      input: event.tool_input ?? null,
      toolUseId: event.tool_use_id ?? null,
      sessionId: event.session_id ?? null,
    }),
    signal: AbortSignal.timeout(Math.max(1, Math.min(8_000, timeoutMs))),
  });
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(answer?.error ?? `gate ${res.status}`);
  return answer;
}

let answer;
try {
  answer = await requestGate();
} catch (err) {
  if (failOpen) process.exit(0);
  block(`tool gate unavailable: ${err.message}`);
}

const approvalId = String(answer?.approvalId ?? "").trim();
if (
  !answer?.allow &&
  approvalId &&
  answer?.wait === true &&
  !answer?.final &&
  ["created", "pending"].includes(answer?.reason)
) {
  const expiresAt = Number(answer?.expiresAt);
  const deadline = Math.min(
    Date.now() + waitMs,
    Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt + 1_000 : Number.POSITIVE_INFINITY,
  );
  while (
    !answer?.allow &&
    !answer?.final &&
    answer?.wait === true &&
    ["created", "pending"].includes(answer?.reason)
  ) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      block(`tool gate approval timed out (${approvalId})`);
    }
    await sleep(Math.min(pollMs, remaining));
    const requestRemaining = deadline - Date.now();
    if (requestRemaining <= 0) {
      block(`tool gate approval timed out (${approvalId})`);
    }
    try {
      answer = await requestGate(approvalId, requestRemaining);
    } catch (err) {
      if (failOpen) process.exit(0);
      block(`tool gate unavailable: ${err.message}`);
    }
  }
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
