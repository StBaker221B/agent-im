// WSL federation runtime helper bundled with the Windows Matrix package.
//
// Commands:
//   node federation-wsl.mjs start --distro <name> --data-dir <dir> --matrix-port 18008
//   node federation-wsl.mjs restart --distro <name> --data-dir <dir> --matrix-port 18008
//   node federation-wsl.mjs dns-reload --distro <name>
//
// `start` launches Tuwunel with <dataDir>/federation/tuwunel.toml and dnsmasq
// (127.0.0.1:5353) for LAN federation DNS; `restart` terminates the private
// WSL distro first (safe for AgentIM-Tuwunel) then starts both.

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const wslExe = join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : fallback;
}

function shQuote(value) {
  return `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;
}

function toWslPath(winPath) {
  const normalized = resolve(String(winPath ?? "")).replace(/\\/g, "/");
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  return match ? `/mnt/${match[1].toLowerCase()}/${match[2]}` : normalized;
}

function wsl(args, options = {}) {
  return spawnSync(wslExe, args, {
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    windowsHide: true,
    env: { ...process.env, WSL_UTF8: "1" },
  });
}

function health(port) {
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

async function waitHealth(port, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await health(port)) return true;
    await new Promise((r) => setTimeout(r, 600));
  }
  return false;
}

function startTuwunel({ distro, dataDir, matrixPort }) {
  const fedDirWin = join(resolve(dataDir), "federation");
  const configWin = join(fedDirWin, "tuwunel.toml");
  const caWin = join(fedDirWin, "ca-bundle.pem");
  const hostsWin = join(fedDirWin, "dns-hosts");
  if (!existsSync(configWin)) {
    console.error(`federation config not found: ${configWin}`);
    return 1;
  }
  const config = toWslPath(configWin);
  const ca = toWslPath(caWin);
  const hosts = toWslPath(hostsWin);
  const tuwunelCmd = `export SSL_CERT_FILE=${shQuote(ca)}; exec /opt/agentim/tuwunel -c ${shQuote(config)} >> /var/log/tuwunel.log 2>&1`;
  const background = `mkdir -p /var/log /var/lib/tuwunel /run; trap "" HUP; /usr/bin/sh -c ${shQuote(tuwunelCmd)} >/dev/null 2>&1 </dev/null &`;
  const started = wsl(["-d", distro, "-u", "root", "--", "/usr/bin/sh", "-c", background], {
    timeout: 20_000,
  });
  if (started.status !== 0) {
    console.error(
      `failed to launch Tuwunel in WSL: ${String(started.stderr || started.stdout || "").trim()}`,
    );
    return 1;
  }
  return { matrixPort: Number(matrixPort) || 18008 };
}

async function startDnsmasq({ distro, dataDir, dnsPort }) {
  const hosts = toWslPath(join(resolve(dataDir), "federation", "dns-hosts"));
  const dnsmasqCmd = [
    "/usr/sbin/dnsmasq",
    "--conf-file=/dev/null",
    "--no-resolv",
    "--no-hosts",
    `--port=${dnsPort}`,
    "--listen-address=127.0.0.1",
    "--bind-interfaces",
    `--hostsdir=${shQuote(hosts)}`,
    `--pid-file=/run/agentim-dnsmasq-${dnsPort}.pid`,
    "--user=root",
    "--log-facility=/var/log/agentim-dnsmasq.log",
  ].join(" ");
  const pidCheck = `if [ -r /run/agentim-dnsmasq-${dnsPort}.pid ]; then echo UP; else echo DOWN; fi`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const started = wsl(["-d", distro, "-u", "root", "--", "/usr/bin/sh", "-c", dnsmasqCmd], {
      timeout: 10_000,
    });
    await new Promise((r) => setTimeout(r, 400));
    const check = wsl(["-d", distro, "-u", "root", "--", "/usr/bin/sh", "-c", pidCheck], {
      timeout: 5_000,
    });
    if (String(check.stdout || "").includes("UP")) return true;
    try {
      writeFileSync(
        join(resolve(dataDir), "federation", "dnsmasq-start.log"),
        JSON.stringify(
          {
            attempt,
            status: started.status,
            error: String(started.error ?? ""),
            stdout: String(started.stdout ?? "").slice(-2000),
            stderr: String(started.stderr ?? "").slice(-2000),
            pidCheck: String(check.stdout ?? "").trim(),
          },
          null,
          2,
        ),
        "utf8",
      );
    } catch {
      // best effort
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

const command = process.argv[2];
const distro = arg("distro", process.env.AGENT_IM_FEDERATION_WSL_DISTRO || "AgentIM-Tuwunel");
const dataDir = arg("data-dir", process.env.AGENT_IM_DATA_DIR || "");
const matrixPort = Number(arg("matrix-port", process.env.AGENT_IM_MATRIX_PORT || 18008));
const dnsPort = Number(arg("dns-port", process.env.AGENT_IM_FEDERATION_DNS_PORT || 5353));

if (command === "dns-reload") {
  const pidPath = `/run/agentim-dnsmasq-${dnsPort}.pid`;
  const script = `if [ -r ${pidPath} ]; then read pid < ${pidPath}; kill -HUP "$pid" 2>/dev/null || true; fi`;
  wsl(["-d", distro, "-u", "root", "--", "/usr/bin/sh", "-c", script], { timeout: 8000 });
  process.exit(0);
}
if (command === "start" || command === "restart") {
  if (!dataDir) {
    console.error("--data-dir required");
    process.exit(2);
  }
  if (command === "restart") {
    wsl(["--terminate", distro], { timeout: 30_000 });
  }
  const started = startTuwunel({ distro, dataDir, matrixPort });
  if (typeof started === "number") process.exit(started);
  const ok = await waitHealth(started.matrixPort, 25_000);
  if (!ok) {
    console.error("Tuwunel did not become healthy after federation restart");
    process.exit(1);
  }
  const dnsOk = await startDnsmasq({ distro, dataDir, dnsPort });
  if (!dnsOk) {
    console.error("dnsmasq did not start for LAN federation DNS");
    process.exit(1);
  }
  process.exit(0);
}
console.error(
  "usage: federation-wsl.mjs <start|restart|dns-reload> --distro <name> --data-dir <dir> [--matrix-port 18008]",
);
process.exit(2);
