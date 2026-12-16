// Outbound runtime host: heartbeat + HTTP turn polling + optional local runtimes.
//
// Modes:
//   AGENT_IM_HOST_MODE=echo     (default) prove the protocol without a model
//   AGENT_IM_HOST_MODE=runtime  execute the agentConfig sent by the control plane
//
// Runtime mode imports ../../engine adapters in a source checkout. It is not yet
// shipped in the server bundle; keep echo for packaged installs.
//
//   $env:AGENT_IM_SERVER="http://127.0.0.1:8790"
//   $env:AGENT_IM_HOST_ID="host_..."
//   $env:AGENT_IM_HOST_TOKEN="<token shown once at registration>"
//   $env:AGENT_IM_HOST_AGENTS="@a:localhost,@b:localhost"
//   $env:AGENT_IM_HOST_MODE="echo|runtime"
//   $env:AGENT_IM_WORKSPACE_ROOT="D:\agent-im-workspaces"   # optional node workspace root
//   node scripts/runtime-host.mjs

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLocalRuntime } from "./host-adapters.mjs";

const server = String(process.env.AGENT_IM_SERVER ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
const hostId = String(process.env.AGENT_IM_HOST_ID ?? "").trim();
const token = String(process.env.AGENT_IM_HOST_TOKEN ?? "").trim();
const agents = String(process.env.AGENT_IM_HOST_AGENTS ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const intervalMs = Math.max(5_000, Number(process.env.AGENT_IM_HOST_INTERVAL_MS) || 10_000);
const pollMs = Math.max(250, Number(process.env.AGENT_IM_HOST_POLL_MS) || 1_000);
const echo = String(process.env.AGENT_IM_HOST_ECHO ?? "1") !== "0";
const approvalDemo = String(process.env.AGENT_IM_HOST_APPROVAL_DEMO ?? "") === "1";
const mode = String(process.env.AGENT_IM_HOST_MODE ?? (echo ? "echo" : "runtime"))
  .trim()
  .toLowerCase();
const hostData = resolve(
  process.env.AGENT_IM_HOST_DATA ?? join(process.cwd(), "app", "data", "hosts", hostId),
);
const workspaceRoot = String(process.env.AGENT_IM_WORKSPACE_ROOT ?? "").trim();
const runtimes = new Map();

if (!hostId || !token) {
  console.error("AGENT_IM_HOST_ID and AGENT_IM_HOST_TOKEN are required");
  process.exit(1);
}
if (!["echo", "runtime"].includes(mode)) {
  console.error(`bad AGENT_IM_HOST_MODE: ${mode}`);
  process.exit(1);
}
mkdirSync(hostData, { recursive: true });

async function heartbeat() {
  try {
    const res = await fetch(`${server}/api/hosts/${encodeURIComponent(hostId)}/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ agents }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`heartbeat ${res.status}: ${data?.error ?? "failed"}`);
      return;
    }
    console.log(
      `heartbeat ok ${new Date().toISOString()} agents=${data.host?.agents?.length ?? 0} status=${data.host?.status}`,
    );
  } catch (err) {
    console.error(`heartbeat error: ${err.message}`);
  }
}

function authHeaders() {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

async function postEvent(turnId, event) {
  const res = await fetch(
    `${server}/api/hosts/${encodeURIComponent(hostId)}/turns/${encodeURIComponent(turnId)}/events`,
    { method: "POST", headers: authHeaders(), body: JSON.stringify(event) },
  );
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`event ${res.status}: ${data?.error ?? "failed"}`);
}

function handleControlEvent(event) {
  if (event?.type === "approval_response") {
    const choice = event.choice ? ` choice=${event.choice}` : "";
    const reason = event.reason ? ` reason=${event.reason}` : "";
    // A real host resolves its pending tool approval here. The echo/runtime
    // host has no blocking tool loop, so this only records the decision; tool
    // execution remains host-side and is not gated by this script.
    console.log(
      `APPROVAL RESPONSE ${event.turnId}: ${event.approvalId} action=${event.action}${choice}${reason} (control-plane decision; host applies it; no hard blocking)`,
    );
    return;
  }
  console.log(`CONTROL EVENT ${event?.type ?? "unknown"}: ${JSON.stringify(event).slice(0, 400)}`);
}

let controlPolling = false;
async function pollControlEvents() {
  if (controlPolling) return;
  controlPolling = true;
  try {
    const res = await fetch(`${server}/api/hosts/${encodeURIComponent(hostId)}/control-events`, {
      headers: authHeaders(),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`control poll ${res.status}: ${data?.error ?? "failed"}`);
      return;
    }
    if (data?.event) handleControlEvent(data.event);
  } catch (err) {
    console.error(`control poll error: ${err.message}`);
  } finally {
    controlPolling = false;
  }
}

async function runtimeFor(config) {
  const current = runtimes.get(config.id);
  if (current?.type === config.runtime) return current.runtime;
  try {
    await current?.runtime?.close?.();
  } catch {
    // best effort
  }
  const runtime = await createLocalRuntime(config, { hostData, workspaceRoot });
  runtimes.set(config.id, { type: config.runtime, runtime });
  return runtime;
}

async function runRuntimeTurn(turn) {
  const config = turn.agentConfig;
  if (!config) throw new Error("turn has no agentConfig (host assigned an older control plane?)");
  if (config.runtime === "claude" && config.toolGate) {
    throw new Error("remote tool gate is not supported; disable toolGate before host assignment");
  }
  const runtime = await runtimeFor(config);
  const session = await runtime.ensureSession({
    roomId: turn.roomId ?? turn.envelope?.message?.roomId,
    threadId: turn.threadId ?? turn.envelope?.message?.threadId ?? "main",
  });
  let ended = false;
  for await (const event of runtime.send(session, turn.envelope)) {
    if (event.type === "turn_end") ended = true;
    await postEvent(turn.turnId, event);
  }
  if (!ended) throw new Error("runtime ended without turn_end");
}

async function runTurn(turn) {
  const text = String(turn.envelope?.message?.text ?? "").trim();
  if (mode === "echo") {
    if (approvalDemo) {
      const approvalId = `demo_${String(turn.turnId)
        .replace(/[^a-zA-Z0-9._-]/g, "-")
        .slice(0, 120)}`;
      await postEvent(turn.turnId, {
        type: "approval_request",
        turnId: turn.turnId,
        approvalId,
        tool: "demo.echo",
        input: { text: text.slice(0, 200) },
        risk: "low",
        options: ["allow", "deny"],
        demo: true,
      });
      console.log(
        `APPROVAL DEMO ${turn.turnId}: request ${approvalId} tool=demo.echo (demo only, not a real model approval; no tool runs; no pending approval is created)`,
      );
      await postEvent(turn.turnId, {
        type: "approval_response",
        turnId: turn.turnId,
        approvalId,
        action: "deny",
        choice: "deny",
        reason: "demo wire shape only; not a real approval",
        demo: true,
      });
      console.log(
        `APPROVAL DEMO ${turn.turnId}: response ${approvalId} action=deny (inert wire sample; real decisions arrive via control-events)`,
      );
    }
    const reply = `REMOTE-ECHO[${hostId}] ${text.slice(0, 800) || "(empty)"}`;
    await postEvent(turn.turnId, { type: "message", text: reply });
    await postEvent(turn.turnId, {
      type: "usage",
      usage: { input_tokens: Math.max(1, text.length), output_tokens: 1 },
      costUsd: 0,
    });
    await postEvent(turn.turnId, { type: "turn_end", text: reply });
    console.log(`echo turn done ${turn.turnId} agent=${turn.agentId}`);
    return;
  }
  try {
    await runRuntimeTurn(turn);
    console.log(`runtime turn done ${turn.turnId} agent=${turn.agentId}`);
  } catch (err) {
    console.error(`runtime turn failed ${turn.turnId}: ${err.message}`);
    await postEvent(turn.turnId, { type: "error", error: err.message }).catch(() => {});
  }
}

let polling = false;
async function pollTurns() {
  if (polling) return;
  polling = true;
  try {
    const res = await fetch(`${server}/api/hosts/${encodeURIComponent(hostId)}/turns/next`, {
      headers: authHeaders(),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      console.error(`turn poll ${res.status}: ${data?.error ?? "failed"}`);
      return;
    }
    if (data?.turn) await runTurn(data.turn);
  } catch (err) {
    console.error(`turn poll error: ${err.message}`);
  } finally {
    polling = false;
  }
}

await heartbeat();
console.log(`runtime host mode=${mode} data=${hostData}`);
const timer = setInterval(heartbeat, intervalMs);
const pollTimer = setInterval(pollTurns, pollMs);
const controlTimer = setInterval(pollControlEvents, pollMs);
void pollControlEvents();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    clearInterval(timer);
    clearInterval(pollTimer);
    clearInterval(controlTimer);
    for (const item of runtimes.values()) {
      Promise.resolve(item.runtime?.close?.()).catch(() => {});
    }
    process.exit(0);
  });
}
