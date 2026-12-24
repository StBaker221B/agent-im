#!/usr/bin/env node
// Manage resident external-agent bridges: start/stop/status/restart and optional
// login autostart. Registry contains config paths only (never tokens):
//   ~/.agent-im/bridge-manager.json
//   { "bridges": [{ "name": "codex-ext", "runtime": "codex", "config": "C:/Users/me/.agent-im/codex-ext.json" }] }
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridgeScript = join(here, "agent-im-bridge.mjs");
const registryPath = resolve(
  process.env.AGENT_IM_BRIDGE_MANAGER || join(homedir(), ".agent-im", "bridge-manager.json"),
);
const stateDir = join(homedir(), ".agent-im", "bridge-manager");
const statePath = join(stateDir, "state.json");
const SUPERVISE_INTERVAL_MS = Math.max(3000, Number(process.env.AGENT_IM_BRIDGE_SUPERVISE_MS || 15000));

function loadRegistry() {
  if (!existsSync(registryPath)) return [];
  const parsed = JSON.parse(readFileSync(registryPath, "utf8"));
  const rows = Array.isArray(parsed?.bridges) ? parsed.bridges : [];
  return rows
    .map((row) => ({
      name: String(row?.name ?? "").trim(),
      runtime: String(row?.runtime ?? "codex").trim(),
      config: String(row?.config ?? "").trim(),
      cwd: row?.cwd ? String(row.cwd) : undefined,
    }))
    .filter((row) => row.name && row.config);
}

function loadState() {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveState(state) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function startBridge(entry, state) {
  const current = state[entry.name];
  if (current?.pid && alive(current.pid))
    return { name: entry.name, status: "already-running", pid: current.pid };
  if (!existsSync(entry.config)) return { name: entry.name, status: "missing-config" };
  const args = [bridgeScript, "--runtime", entry.runtime, "--config", resolve(entry.config), "--quiet"];
  const child = spawn(process.execPath, args, {
    cwd: entry.cwd || process.cwd(),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  state[entry.name] = {
    pid: child.pid,
    runtime: entry.runtime,
    config: entry.config,
    startedAt: new Date().toISOString(),
  };
  return { name: entry.name, status: "started", pid: child.pid };
}

function stopBridge(entry, state) {
  const current = state[entry.name];
  if (!current?.pid || !alive(current.pid)) {
    delete state[entry.name];
    return { name: entry.name, status: "not-running" };
  }
  try {
    process.kill(current.pid, "SIGTERM");
  } catch {
    /* ignore */
  }
  delete state[entry.name];
  return { name: entry.name, status: "stopped", pid: current.pid };
}

function status(entries, state) {
  return entries.map((entry) => {
    const current = state[entry.name];
    return {
      name: entry.name,
      runtime: entry.runtime,
      configExists: existsSync(entry.config),
      pid: current?.pid ?? null,
      running: Boolean(current?.pid && alive(current.pid)),
      startedAt: current?.startedAt ?? null,
    };
  });
}

function autostartFile() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(
      appData,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
      "AgentIM-Bridge-Manager.vbs",
    );
  }
  return join(homedir(), ".config", "systemd", "user", "agentim-bridge-manager.service");
}

function installAutostart() {
  const target = autostartFile();
  mkdirSync(dirname(target), { recursive: true });
  if (process.platform === "win32") {
    const cmd = `""${process.execPath}" "${join(here, "agent-bridge-manager.mjs")}" supervise"`;
    writeFileSync(
      target,
      `Set WshShell = CreateObject("WScript.Shell")\r\nWScript.Sleep 5000\r\nWshShell.Run "${cmd.replace(/"/g, '""')}", 0, False\r\n`,
    );
  } else {
    writeFileSync(
      target,
      `[Unit]\nDescription=Agent IM external bridge supervisor\n[Service]\nExecStart=${process.execPath} ${join(here, "agent-bridge-manager.mjs")} supervise\nRestart=always\n[Install]\nWantedBy=default.target\n`,
    );
  }
  return target;
}

function removeAutostart() {
  const target = autostartFile();
  if (existsSync(target)) rmSync(target, { force: true });
  return target;
}

async function supervise() {
  process.stdout.write(`[agent-bridge-manager] supervise start interval=${SUPERVISE_INTERVAL_MS}ms\n`);
  for (;;) {
    try {
      const entries = loadRegistry();
      const state = loadState();
      for (const entry of entries) {
        const current = state[entry.name];
        if (!current?.pid || !alive(current.pid)) {
          const res = startBridge(entry, state);
          if (res.status === "started")
            process.stdout.write(`[agent-bridge-manager] restarted ${entry.name} pid=${res.pid}\n`);
        }
      }
      saveState(state);
    } catch (err) {
      process.stderr.write(`[agent-bridge-manager] supervise error: ${err.message}\n`);
    }
    await new Promise((r) => setTimeout(r, SUPERVISE_INTERVAL_MS));
  }
}

const command = process.argv[2] || "status";
if (command === "supervise") {
  await supervise();
} else {
  const entries = loadRegistry();
  const state = loadState();
  let result;
  if (command === "start") result = entries.map((entry) => startBridge(entry, state));
  else if (command === "stop") result = entries.map((entry) => stopBridge(entry, state));
  else if (command === "restart")
    result = entries.map((entry) => {
      stopBridge(entry, state);
      return startBridge(entry, state);
    });
  else if (command === "autostart") {
    const action = process.argv[3] || "status";
    if (action === "install") result = { installed: installAutostart() };
    else if (action === "remove") result = { removed: removeAutostart() };
    else result = { path: autostartFile(), installed: existsSync(autostartFile()) };
  } else if (command === "status") result = status(entries, state);
  else {
    process.stderr.write(
      "usage: agent-bridge-manager.mjs <status|start|stop|restart|supervise|autostart [install|remove|status]>\n",
    );
    process.exitCode = 2;
  }
  if (command !== "supervise") saveState(state);
  if (result !== undefined) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
