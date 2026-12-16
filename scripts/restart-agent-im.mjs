#!/usr/bin/env node
// Graceful restart for a local Agent IM app.
//
// 1. pause all agents (current turns finish; new wakes are skipped)
// 2. wait for running/awaiting turns to drain
// 3. stop the app + gateway process
// 4. start it again and resume the agents that were active before
//
// Env:
//   AGENT_IM_URL=http://127.0.0.1:8790
//   AGENT_IM_ADMIN_USER=...      admin username (required when auth is enabled)
//   AGENT_IM_ADMIN_PASSWORD=...  admin password (required when auth is enabled)
//   AGENT_IM_RESTART_WAIT_MS=300000

import "../engine/src/config.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const base = (process.env.AGENT_IM_URL ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
const adminUser = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
const waitMs = Math.max(10_000, Number(process.env.AGENT_IM_RESTART_WAIT_MS) || 300_000);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const appRoot = dirname(scriptDir);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path, { method = "GET", body, token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const error = new Error(data?.error ?? `${res.status} ${res.statusText}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

async function login() {
  const me = await api("/api/auth/me").catch(() => null);
  if (me && me.enabled === false) return null;
  if (!adminUser || !adminPassword) {
    throw new Error("AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD are required when auth is enabled");
  }
  const res = await api("/api/auth/login", {
    method: "POST",
    body: { username: adminUser, password: adminPassword },
  });
  return res.token;
}

async function runningTurns(token) {
  const res = await api("/api/turns?limit=200", { token });
  return (res.turns ?? []).filter((turn) => ["running", "awaiting_approval"].includes(turn.status));
}

function appProcessIds() {
  const ps = [
    "Get-CimInstance Win32_Process -Filter \"name='node.exe'\"",
    "| Where-Object {",
    "  ($_.CommandLine -like '*server.mjs*' -or $_.CommandLine -like '*gateway-process.mjs*')",
    "}",
    "| Select-Object -ExpandProperty ProcessId",
  ].join(" ");
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
    });
    return out
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function stopProcesses(pids) {
  if (!pids.length) return;
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `Stop-Process -Id ${pids.join(",")} -Force`]);
}

async function waitHealthy(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await sleep(1_000);
  }
  return false;
}

async function main() {
  const pids = appProcessIds();
  let token = null;
  let activeAgents = [];

  if (pids.length) {
    console.log(`[restart] app pid(s): ${pids.join(", ")}`);
    token = await login();
    const boot = await api("/api/bootstrap", { token });
    activeAgents = (boot.agents ?? [])
      .filter((agent) => !agent.paused && agent.status !== "paused")
      .map((agent) => agent.id);
    console.log(`[restart] pausing agents (${activeAgents.length} were active)`);
    await api("/api/admin/pause-all", { method: "POST", body: { paused: true }, token });

    const deadline = Date.now() + waitMs;
    let running = await runningTurns(token);
    while (running.length && Date.now() < deadline) {
      console.log(`[restart] waiting for ${running.length} running turn(s)…`);
      await sleep(2_000);
      running = await runningTurns(token);
    }
    if (running.length) {
      console.warn(`[restart] ${running.length} turn(s) still running; forcing stop`);
    }
    stopProcesses(pids);
    // The gateway lease is 15s; let the old process fully release it.
    await sleep(18_000);
  } else {
    console.log("[restart] no running app found; starting");
  }

  const startScript = join(appRoot, "scripts", "start-agent-im.ps1");
  const started = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", startScript],
    { encoding: "utf8" },
  );
  if (started.stdout) process.stdout.write(started.stdout);
  if (started.stderr) process.stderr.write(started.stderr);
  if (!(await waitHealthy(60_000))) {
    throw new Error("app did not become healthy after restart");
  }

  token = await login();
  for (const agentId of activeAgents) {
    await api(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      body: { status: "active" },
      token,
    }).catch((err) => console.warn(`[restart] resume ${agentId} failed: ${err.message}`));
  }
  console.log(`[restart] done; resumed ${activeAgents.length} agent(s)`);
}

main().catch((err) => {
  console.error(`[restart] failed: ${err.message}`);
  process.exit(1);
});
