// Launcher for the bundled Matrix/Tuwunel package.
//
// It manages a private WSL2 distro containing Tuwunel, initializes a fresh
// Matrix-backed Agent IM instance when needed, then starts the bundled app
// server. Keeps the installation self-contained without touching the user's
// existing WSL distros or default distro selection.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const dataDir = resolve(process.env.AGENT_IM_DATA_DIR || join(root, "app", "data"));
const appPort = Number(process.env.PORT || process.env.AGENT_IM_PORT || 8790);
const distro = process.env.AGENT_IM_TUWUNEL_DISTRO || "AgentIM-Tuwunel";
const rootfs = join(root, "runtime", "tuwunel-rootfs.tar.gz");
const wslDir = join(root, "wsl");
const wslExe = join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");

function log(message) {
  console.log(`[agent-im matrix] ${message}`);
}

function fail(message, details = "") {
  console.error(`\n[agent-im matrix] ERROR: ${message}`);
  if (details) console.error(details.trim());
  console.error("");
  process.exit(1);
}

function decodeOutput(buffer) {
  if (!buffer || !buffer.length) return "";
  // wsl.exe --list emits UTF-16LE; commands emit UTF-8.
  const utf16 = buffer.length > 1 && buffer[1] === 0;
  return (utf16 ? buffer.toString("utf16le") : buffer.toString("utf8")).replace(/\0/g, "");
}

function runWsl(args, options = {}) {
  return spawnSync(wslExe, args, {
    encoding: "buffer",
    timeout: options.timeout ?? 30_000,
    windowsHide: true,
    input: options.input,
  });
}

function outputOf(result) {
  return `${decodeOutput(result.stdout)}\n${decodeOutput(result.stderr)}`;
}

function wslHelp(reason) {
  return [
    `Cannot use WSL2: ${reason}`,
    "",
    "Matrix mode needs WSL2 to run the bundled Tuwunel homeserver. Please follow these steps:",
    "  1. Open PowerShell as Administrator;",
    "  2. Run: wsl --install --no-distribution",
    "  3. Reboot Windows if prompted;",
    "  4. Make sure BIOS virtualization (Intel VT-x / AMD-V) is enabled;",
    "  5. Run start.cmd again.",
    "",
    "You can also double-click enable-wsl.cmd in the install directory (it requests administrator rights).",
    "If WSL is installed but still fails, run `wsl --status` for details.",
  ].join("\n");
}

function checkWsl() {
  if (!existsSync(wslExe)) {
    writeFileSync(join(dataDir, "wsl-error.txt"), wslHelp("wsl.exe not found"));
    fail("wsl.exe not found (WSL is not installed)", wslHelp("wsl.exe not found"));
  }
  const list = runWsl(["-l", "-q"]);
  if (list.status !== 0) {
    const details = outputOf(list);
    writeFileSync(join(dataDir, "wsl-error.txt"), wslHelp(details));
    fail("WSL is unavailable or not initialized", wslHelp(details));
  }
  return decodeOutput(list.stdout)
    .split(/\r?\n/)
    .map((line) => line.replace(/^\uFEFF/, "").trim())
    .filter(Boolean);
}

function ensureDistro(distros) {
  if (distros.includes(distro)) return;
  if (!existsSync(rootfs)) fail(`Missing bundled Tuwunel image: ${rootfs}`);
  mkdirSync(wslDir, { recursive: true });
  log(`First run: importing bundled Tuwunel runtime (${distro})...`);
  const result = runWsl(["--import", distro, wslDir, rootfs, "--version", "2"], { timeout: 300_000 });
  if (result.status !== 0) {
    const details = outputOf(result);
    writeFileSync(join(dataDir, "wsl-error.txt"), `${wslHelp(details)}\n${details}`);
    fail(
      "Failed to import the WSL2 Tuwunel runtime (WSL2 and virtualization are required)",
      wslHelp(details),
    );
  }
}

function healthCheck(port) {
  return new Promise((resolveHealth) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/_matrix/client/versions", timeout: 1500 },
      (res) => {
        res.resume();
        resolveHealth(res.statusCode === 200);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolveHealth(false);
    });
    req.on("error", () => resolveHealth(false));
  });
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await healthCheck(port)) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 700));
  }
  return false;
}

function loadOrCreateRuntime() {
  const path = join(dataDir, "matrix-runtime.json");
  let runtime = {};
  if (existsSync(path)) {
    try {
      runtime = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      runtime = {};
    }
  }
  runtime.matrixPort = Number(runtime.matrixPort || process.env.AGENT_IM_MATRIX_PORT || 18008);
  runtime.serverName = String(runtime.serverName || "localhost");
  runtime.registrationToken = runtime.registrationToken || randomBytes(32).toString("base64");
  writeFileSync(path, `${JSON.stringify(runtime, null, 2)}\n`);
  return runtime;
}

function writeTuwunelConfig(runtime) {
  const config = [
    "[global]",
    `server_name = ${JSON.stringify(runtime.serverName)}`,
    `database_path = "/var/lib/tuwunel"`,
    "",
    "[global.http.listen]",
    `address = ["127.0.0.1"]`,
    `port = ${runtime.matrixPort}`,
    "",
    "[global.registration]",
    "enable = true",
    `token = ${JSON.stringify(runtime.registrationToken)}`,
    "",
    "[global.federation]",
    "enable = true",
    "",
  ].join("\n");
  const b64 = Buffer.from(config, "utf8").toString("base64");
  const result = runWsl([
    "-d",
    distro,
    "-u",
    "root",
    "--",
    "/bin/sh",
    "-c",
    `printf '%s' '${b64}' | /usr/bin/base64 -d > /etc/tuwunel/tuwunel.toml`,
  ]);
  if (result.status !== 0) {
    fail("Failed to write Tuwunel config", outputOf(result));
  }
}

function tuwunelLog() {
  const result = runWsl([
    "-d",
    distro,
    "-u",
    "root",
    "--",
    "/bin/sh",
    "-c",
    "while IFS= read -r line; do printf '%s\\n' \"$line\"; done < /var/log/tuwunel.log",
  ]);
  return decodeOutput(result.stdout).trim();
}

async function ensureTuwunel(runtime) {
  if (await healthCheck(runtime.matrixPort)) {
    log(`Tuwunel is already running (127.0.0.1:${runtime.matrixPort})`);
    return;
  }
  // Reset any stale log so startup failures are visible.
  runWsl([
    "-d",
    distro,
    "-u",
    "root",
    "--",
    "/bin/sh",
    "-c",
    ": > /var/log/tuwunel.log; mkdir -p /var/lib/tuwunel",
  ]);
  writeTuwunelConfig(runtime);
  log(`Starting bundled Tuwunel (127.0.0.1:${runtime.matrixPort})...`);
  const child = spawn(
    wslExe,
    [
      "-d",
      distro,
      "-u",
      "root",
      "--",
      "/bin/sh",
      "-c",
      "exec /opt/agentim/tuwunel -c /etc/tuwunel/tuwunel.toml >> /var/log/tuwunel.log 2>&1",
    ],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
  if (!(await waitForHealth(runtime.matrixPort, 30_000))) {
    fail("Tuwunel did not start within 30 seconds", tuwunelLog());
  }
  log("Tuwunel is ready");
}

function ensureData(runtime) {
  const homeserver = `http://127.0.0.1:${runtime.matrixPort}`;
  const statePath = join(dataDir, "state.json");
  if (existsSync(statePath)) {
    log(`Using existing data directory: ${dataDir}`);
    return;
  }
  const username = String(process.env.AGENT_IM_ADMIN_USER || "admin").trim() || "admin";
  const password = String(process.env.AGENT_IM_ADMIN_PASSWORD || "") || randomBytes(12).toString("base64url");
  const initScript = join(root, "app", "init-instance.mjs");
  if (!existsSync(initScript)) fail(`Missing init script: ${initScript}`);
  log("First run: creating Matrix admin and initial data...");
  const result = spawnSync(
    process.execPath,
    [
      initScript,
      "--homeserver",
      homeserver,
      "--server-name",
      runtime.serverName,
      "--username",
      username,
      "--password",
      password,
      "--registration-token",
      runtime.registrationToken,
      "--out",
      dataDir,
      "--force",
    ],
    {
      stdio: "inherit",
      env: { ...process.env, AGENT_IM_DATA_DIR: dataDir, AGENT_IM_SECRETS: "disabled" },
      windowsHide: true,
    },
  );
  if (result.status !== 0)
    fail("Failed to initialize the Matrix instance (Tuwunel registration or data write failed)");
  const credentialsPath = join(dataDir, "admin-password.txt");
  writeFileSync(
    credentialsPath,
    [
      `URL: http://127.0.0.1:${appPort}`,
      `Username: ${username}`,
      `Password: ${password}`,
      `Homeserver: ${homeserver}`,
      "",
    ].join("\r\n"),
  );
  log(`Admin account: ${username}`);
  log(`Initial password written to: ${credentialsPath}`);
}

async function main() {
  mkdirSync(dataDir, { recursive: true });
  const distros = checkWsl();
  ensureDistro(distros);
  const runtime = loadOrCreateRuntime();
  await ensureTuwunel(runtime);
  ensureData(runtime);

  const serverBundle = join(root, "app", "server.mjs");
  if (!existsSync(serverBundle)) fail(`Missing server bundle: ${serverBundle}`);
  const url = `http://127.0.0.1:${appPort}`;
  log(`Agent IM Matrix mode: ${url}`);
  log(`Bundled Tuwunel: http://127.0.0.1:${runtime.matrixPort}`);
  const child = spawn(process.execPath, [serverBundle], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      PORT: String(appPort),
      AGENT_IM_HOST: process.env.AGENT_IM_HOST || "0.0.0.0",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: "enabled",
      AGENT_IM_GATEWAY: "inprocess",
      AGENT_IM_BUS: process.env.AGENT_IM_BUS || "1",
      AGENT_IM_ORG_NETWORK: process.env.AGENT_IM_ORG_NETWORK || "1",
      AGENT_IM_WEB_DIST: join(root, "web", "dist"),
    },
  });
  if (process.env.AGENT_IM_OPEN_BROWSER !== "0") {
    setTimeout(() => {
      try {
        spawn("cmd.exe", ["/c", "start", "", url], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }).unref();
      } catch {
        // Browser launch is best-effort.
      }
    }, 1200);
  }
  const forward = (signal) => {
    try {
      child.kill(signal);
    } catch {
      // ignore
    }
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
}

main().catch((err) => fail(err?.message || String(err), err?.stack || ""));
