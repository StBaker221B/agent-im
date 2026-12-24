// Launcher for the bundled Matrix/Tuwunel package.
//
// It manages a private WSL2 distro containing Tuwunel, initializes a fresh
// Matrix-backed Agent IM instance when needed, then starts the bundled app
// server. Keeps the installation self-contained without touching the user's
// existing WSL distros or default distro selection.

import { spawn, spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const dataDir = resolve(process.env.AGENT_IM_DATA_DIR || join(root, "app", "data"));
const appPort = Number(process.env.PORT || process.env.AGENT_IM_PORT || 8790);
const distro = process.env.AGENT_IM_TUWUNEL_DISTRO || "AgentIM-Tuwunel";
const rootfs = join(root, "runtime", "tuwunel-rootfs.tar.gz");
const federationHelper = join(root, "scripts", "federation-wsl.mjs");
const bundledOpenssl = join(root, "runtime", "openssl", "openssl.exe");
const federationConfig = join(dataDir, "federation", "tuwunel.toml");
const legacyWslDir = join(root, "wsl");
const dataWslDir = join(dataDir, "tuwunel-wsl");
const wslDir =
  existsSync(join(dataWslDir, "ext4.vhdx")) || !existsSync(join(legacyWslDir, "ext4.vhdx"))
    ? dataWslDir
    : legacyWslDir;
const wslExe = join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");
const launcherRuntimePath = join(dataDir, "launcher-runtime.json");

function readLauncherRuntime() {
  try {
    return JSON.parse(readFileSync(launcherRuntimePath, "utf8"));
  } catch {
    return null;
  }
}

function writeLauncherRuntime(patch) {
  const previous = readLauncherRuntime() ?? {};
  writeFileSync(
    launcherRuntimePath,
    `${JSON.stringify({ ...previous, ...patch, updatedAt: new Date().toISOString() }, null, 2)}\n`,
  );
}

function commandLineForPid(pid) {
  try {
    if (process.platform === "win32") {
      const probe = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 5000 },
      );
      return String(probe.stdout ?? "").trim();
    }
    return readFileSync(`/proc/${Number(pid)}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    return "";
  }
}

function pidLooksLikeAgentIm(pid) {
  const cmd = commandLineForPid(pid);
  if (!cmd) return false;
  return /server\.mjs|matrix-launcher\.mjs|agent-im/i.test(cmd);
}

function killPid(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0 || value === process.pid) return false;
  if (!pidLooksLikeAgentIm(value)) return false;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill.exe", ["/PID", String(value), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 8000,
      });
    } else {
      process.kill(value, "SIGTERM");
    }
    return true;
  } catch {
    return false;
  }
}

function appHealthy(port) {
  return new Promise((resolveHealth) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/health", timeout: 1200 }, (res) => {
      res.resume();
      resolveHealth(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on("timeout", () => {
      req.destroy();
      resolveHealth(false);
    });
    req.on("error", () => resolveHealth(false));
  });
}

function stopPrivateWsl() {
  const info = readLauncherRuntime();
  const targetDistro = String(info?.distro || distro);
  if (!targetDistro) return;
  runWsl(["--terminate", targetDistro], { timeout: 30_000 });
}

function stopAll() {
  const info = readLauncherRuntime();
  if (!info) {
    console.log("[agent-im matrix] no running instance recorded");
    return 0;
  }
  if (info.serverPid) killPid(info.serverPid);
  if (info.pid && Number(info.pid) !== process.pid) killPid(info.pid);
  runWsl(["--terminate", String(info.distro || distro)], { timeout: 30_000 });
  try {
    unlinkSync(launcherRuntimePath);
  } catch {
    // ignore
  }
  console.log("[agent-im matrix] stopped Agent IM Matrix (server, Tuwunel WSL, DNS).");
  return 0;
}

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
  // Force UTF-8 from wsl.exe when supported (WSL_UTF8=1); older builds may
  // still emit UTF-16LE, so detect null bytes in the odd positions as fallback.
  const sample = buffer.subarray(0, Math.min(buffer.length, 512));
  let oddNulls = 0;
  for (let i = 1; i < sample.length; i += 2) if (sample[i] === 0) oddNulls += 1;
  const hasBom = sample.length >= 2 && sample[0] === 0xff && sample[1] === 0xfe;
  const utf16 = hasBom || (sample.length >= 4 && oddNulls >= Math.ceil(sample.length / 4));
  return (utf16 ? buffer.toString("utf16le") : buffer.toString("utf8"))
    .replace(/^\uFEFF/, "")
    .replace(/\0/g, "");
}

function runWsl(args, options = {}) {
  return spawnSync(wslExe, args, {
    encoding: "buffer",
    timeout: options.timeout ?? 30_000,
    windowsHide: true,
    input: options.input,
    env: { ...process.env, WSL_UTF8: "1" },
  });
}

function outputOf(result) {
  return `${decodeOutput(result.stdout)}\n${decodeOutput(result.stderr)}`;
}

function wslHelp(reason) {
  const detail = String(reason ?? "").trim();
  const virtualizationUnavailable =
    /HCS_E_SERVICE_NOT_AVAILABLE|HCS_E_HYPERV_NOT_INSTALLED|HCS_E_OPERATION_SYSTEM_SETUP|无法检测嵌套虚拟化|nested virtualization|hypervisor/i.test(
      detail,
    );
  if (virtualizationUnavailable) {
    return [
      "WSL2 virtual machine support is not available on this PC.",
      "",
      "WSL is installed, but the Hyper-V Host Compute Service (HCS) needed by WSL2 is unavailable.",
      "Typical causes: Virtual Machine Platform / Hyper-V is not enabled, BIOS/UEFI virtualization",
      "(Intel VT-x or AMD-V) is disabled, or this Windows is a VM without nested virtualization enabled.",
      "",
      "Please follow these steps:",
      "  1. Run enable-wsl.cmd in the install directory as Administrator (enables WSL + Virtual",
      "     Machine Platform and installs the WSL2 kernel), then reboot Windows;",
      "  2. Enable Intel VT-x / AMD-V (SVM) in BIOS/UEFI;",
      "  3. If this Windows runs inside a VM, enable nested virtualization in the host VM settings;",
      "  4. After reboot check `wsl --status` and `systeminfo` (Hyper-V requirements), then run start.cmd again.",
      "",
      "Details were saved to app\\data\\wsl-error.txt.",
    ].join("\n");
  }
  return [
    "Matrix mode needs WSL2 to run the bundled Tuwunel homeserver. Please follow these steps:",
    "  1. Open PowerShell as Administrator;",
    "  2. Run: wsl --install --no-distribution",
    "  3. Reboot Windows if prompted;",
    "  4. Make sure BIOS virtualization (Intel VT-x / AMD-V) is enabled;",
    "  5. Run start.cmd again.",
    "",
    "You can also double-click enable-wsl.cmd in the install directory (it requests administrator rights).",
    "If WSL is installed but still fails, run `wsl --status` for details.",
    "",
    `WSL output: ${detail}`,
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
  const diskPath = join(wslDir, "ext4.vhdx");
  const listed = distros.includes(distro);
  // A previous run/package move can leave the private distro registered while
  // its ext4.vhdx no longer exists in this install directory. Unregister that
  // stale registration and re-import so start.cmd recovers automatically.
  if (listed && !existsSync(diskPath)) {
    log(`Found stale WSL registration for ${distro} without ${diskPath}; re-importing...`);
    runWsl(["--terminate", distro], { timeout: 30_000 });
    const unreg = runWsl(["--unregister", distro], { timeout: 120_000 });
    if (unreg.status !== 0) {
      const details = outputOf(unreg);
      writeFileSync(join(dataDir, "wsl-error.txt"), details);
      fail(`Failed to remove stale WSL registration for ${distro}`, details);
    }
  } else if (listed) {
    const probe = runWsl(["-d", distro, "-u", "root", "--", "/usr/bin/sh", "-c", "exit 0"], {
      timeout: 20_000,
    });
    if (probe.status === 0) return;
    log(`WSL runtime ${distro} is not usable; re-importing bundled Tuwunel runtime...`);
    runWsl(["--terminate", distro], { timeout: 30_000 });
    const unreg = runWsl(["--unregister", distro], { timeout: 120_000 });
    if (unreg.status !== 0) {
      const details = outputOf(unreg);
      writeFileSync(join(dataDir, "wsl-error.txt"), details);
      fail(`Failed to remove broken WSL registration for ${distro}`, details);
    }
  }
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

function defaultServerName() {
  const envName = String(process.env.AGENT_IM_SERVER_NAME || "")
    .trim()
    .toLowerCase();
  if (/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(envName) && envName.includes(".")) {
    return envName;
  }
  const label =
    String(hostname() || "node")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "node";
  return `${label}.agentim.lan`;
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
  const existingServerName = String(runtime.serverName || "")
    .trim()
    .toLowerCase();
  runtime.serverName = existingServerName || defaultServerName();
  if (runtime.serverName === "localhost") {
    log(
      "Legacy server_name=localhost instance detected: LAN Matrix federation stays disabled; reinitialize app data to create a federated node.",
    );
  }
  runtime.registrationToken = runtime.registrationToken || randomBytes(32).toString("base64");
  writeFileSync(path, `${JSON.stringify(runtime, null, 2)}\n`);
  return runtime;
}

function federationCapable(runtime) {
  const name = String(runtime?.serverName || "")
    .trim()
    .toLowerCase();
  return Boolean(name) && name !== "localhost" && !/^\d+(\.\d+){3}$/.test(name);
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

function startTuwunelInWsl(command) {
  const script = `mkdir -p /var/log /var/lib/tuwunel /run; trap "" HUP; ${command} >/var/log/tuwunel.log 2>&1 </dev/null &`;
  const result = runWsl(["-d", distro, "-u", "root", "--", "/usr/bin/sh", "-c", script], {
    timeout: 20_000,
  });
  if (result.status !== 0) {
    fail("Failed to start bundled Tuwunel in WSL", outputOf(result));
  }
}

async function ensureTuwunel(runtime) {
  if (await healthCheck(runtime.matrixPort)) {
    log(`Tuwunel is already running (127.0.0.1:${runtime.matrixPort})`);
    return;
  }
  if (federationCapable(runtime) && existsSync(federationConfig)) {
    log("Starting bundled Tuwunel with LAN federation configuration...");
    const started = spawnSync(
      process.execPath,
      [
        federationHelper,
        "start",
        "--distro",
        distro,
        "--data-dir",
        dataDir,
        "--matrix-port",
        String(runtime.matrixPort),
        "--dns-port",
        String(process.env.AGENT_IM_FEDERATION_DNS_PORT || 5353),
      ],
      { encoding: "utf8", timeout: 60_000, windowsHide: true },
    );
    if (started.status !== 0) {
      fail(
        "Failed to start federated Tuwunel runtime",
        `${started.stdout || ""}\n${started.stderr || ""}`.trim(),
      );
    }
    if (!(await waitForHealth(runtime.matrixPort, 30_000))) {
      fail("Tuwunel did not start within 30 seconds", tuwunelLog());
    }
    log("Tuwunel federation runtime is ready");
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
  startTuwunelInWsl("/opt/agentim/tuwunel -c /etc/tuwunel/tuwunel.toml");
  if (!(await waitForHealth(runtime.matrixPort, 30_000))) {
    fail("Tuwunel did not start within 30 seconds", tuwunelLog());
  }
  log("Tuwunel is ready");
}

function ensureData() {
  const statePath = join(dataDir, "state.json");
  if (existsSync(statePath)) {
    log(`Using existing data directory: ${dataDir}`);
    return;
  }
  log("First run: web setup will create the host master account in the browser");
}

async function main() {
  if (process.argv[2] === "stop" || process.argv.includes("--stop")) {
    process.exit(stopAll());
  }
  mkdirSync(dataDir, { recursive: true });
  const existing = readLauncherRuntime();
  if (existing && Number(existing.appPort) === appPort && (await appHealthy(appPort))) {
    log(`Agent IM Matrix is already running at http://127.0.0.1:${appPort}`);
    if (process.env.AGENT_IM_OPEN_BROWSER !== "0") {
      spawn("cmd.exe", ["/c", "start", "", `http://127.0.0.1:${appPort}`], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
    }
    return;
  }
  const distros = checkWsl();
  ensureDistro(distros);
  const runtime = loadOrCreateRuntime();
  await ensureTuwunel(runtime);
  ensureData();

  const serverBundle = join(root, "app", "server.mjs");
  if (!existsSync(serverBundle)) fail(`Missing server bundle: ${serverBundle}`);
  const url = `http://127.0.0.1:${appPort}`;
  log(`Agent IM Matrix mode: ${url}`);
  log(`Bundled Tuwunel: http://127.0.0.1:${runtime.matrixPort}`);
  const federationEnv = federationCapable(runtime)
    ? {
        AGENT_IM_FEDERATION: process.env.AGENT_IM_FEDERATION || "1",
        AGENT_IM_FEDERATION_WSL: "1",
        AGENT_IM_FEDERATION_WSL_DISTRO: distro,
        AGENT_IM_FEDERATION_DNS_BIND: process.env.AGENT_IM_FEDERATION_DNS_BIND || "off",
        AGENT_IM_FEDERATION_DNS_PORT: process.env.AGENT_IM_FEDERATION_DNS_PORT || "5353",
        AGENT_IM_FEDERATION_PORT: process.env.AGENT_IM_FEDERATION_PORT || "8448",
        AGENT_IM_OPENSSL_BIN:
          process.env.AGENT_IM_OPENSSL_BIN || (existsSync(bundledOpenssl) ? bundledOpenssl : "openssl"),
        ...(existsSync(join(root, "runtime", "openssl", "openssl.cnf"))
          ? { OPENSSL_CONF: join(root, "runtime", "openssl", "openssl.cnf") }
          : {}),
        AGENT_IM_TUWUNEL_RESTART_CMD: `"${process.execPath}" "${federationHelper}" restart --distro "${distro}" --data-dir "${dataDir}" --matrix-port ${runtime.matrixPort} --dns-port ${process.env.AGENT_IM_FEDERATION_DNS_PORT || 5353}`,
        AGENT_IM_FEDERATION_DNS_RELOAD_CMD: `"${process.execPath}" "${federationHelper}" dns-reload --distro "${distro}" --dns-port ${process.env.AGENT_IM_FEDERATION_DNS_PORT || 5353}`,
      }
    : {};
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
      ...federationEnv,
    },
  });
  writeLauncherRuntime({
    pid: process.pid,
    serverPid: child.pid,
    appPort,
    matrixPort: runtime.matrixPort,
    distro,
    root,
    dataDir,
    startedAt: new Date().toISOString(),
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
    const info = readLauncherRuntime();
    if (info && Number(info.serverPid) === child.pid) {
      try {
        unlinkSync(launcherRuntimePath);
      } catch {
        // ignore
      }
      if (code === 0) stopPrivateWsl();
    }
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
}

main().catch((err) => fail(err?.message || String(err), err?.stack || ""));
