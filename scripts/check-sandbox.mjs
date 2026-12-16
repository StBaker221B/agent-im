#!/usr/bin/env node
// Read-only sandbox readiness probe. No containers are started.
//
//   npm run check:sandbox
//   npm run check:sandbox -- --json
//
// Exit 0 when at least one backend can host an agent runtime; exit 1 otherwise.

import { spawnSync } from "node:child_process";

const json = process.argv.includes("--json");

function probe(command, args = ["--version"]) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  return {
    command,
    available: result.status === 0,
    detail:
      String(result.stdout ?? result.stderr ?? "")
        .trim()
        .split("\n")[0] || null,
  };
}

function wslProbe() {
  const result = spawnSync("wsl", ["-d", "agentim", "-u", "root", "--", "bash", "-lc", "command -v bwrap"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
  });
  const path = String(result.stdout ?? "").trim();
  return {
    command: "wsl bwrap",
    available: result.status === 0 && Boolean(path),
    detail: path || "bwrap not found in WSL distro agentim",
  };
}

const backends = {
  docker: probe("docker"),
  podman: probe("podman"),
  wslBwrap: process.platform === "win32" ? wslProbe() : { command: "bwrap", available: false, detail: null },
};

const available = Object.values(backends)
  .filter((item) => item.available)
  .map((item) => item.command);
const report = {
  platform: process.platform,
  available,
  ready: available.length > 0,
  backends,
  next: available.length
    ? "Wire the container runner to this backend, then run the sandbox E2E."
    : "Install Docker/Podman, or install bubblewrap in WSL, then rerun this probe.",
};

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`platform: ${report.platform}`);
  for (const [name, item] of Object.entries(backends)) {
    console.log(`${item.available ? "PASS" : "FAIL"} ${name}: ${item.detail ?? "unavailable"}`);
  }
  console.log(report.ready ? `READY: ${available.join(", ")}` : "NOT READY: no container sandbox backend");
  console.log(report.next);
}

process.exit(report.ready ? 0 : 1);
