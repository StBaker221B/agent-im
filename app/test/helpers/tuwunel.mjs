// Isolated Tuwunel instance helper for T-HUB-3 integration tests.
//
// Prefers a native `tuwunel` binary (AGENT_IM_TUWUNEL_BIN / PATH); on Windows
// falls back to the `agentim` WSL distro when /opt/tuwunel/usr/sbin/tuwunel is
// present. The instance always uses a fresh temp database/config and a random
// loopback port; it never touches production data or existing processes.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WSL_BIN = "/opt/tuwunel/usr/sbin/tuwunel";

function runWsl(distro, args, { input, timeout = 30_000 } = {}) {
  return spawnSync("wsl", ["-d", distro, "-e", ...args], {
    input,
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
}

function wslShell(distro, script, opts = {}) {
  return runWsl(distro, ["sh", "-lc", script], opts);
}

function detectNativeBins() {
  const bins = [];
  const configured = String(process.env.AGENT_IM_TUWUNEL_BIN ?? "").trim();
  if (configured) bins.push(configured);
  const which = process.platform === "win32" ? null : spawnSync("which", ["tuwunel"], { encoding: "utf8" });
  const found = which?.status === 0 ? which.stdout.trim() : "";
  if (found && !bins.includes(found)) bins.push(found);
  return bins.filter((bin) => bin && existsSync(bin));
}

function detectWsl() {
  if (process.platform !== "win32") return null;
  const distro = String(process.env.AGENT_IM_TUWUNEL_WSL_DISTRO || "agentim").trim() || "agentim";
  const probe = runWsl(distro, ["test", "-x", WSL_BIN], { timeout: 10_000 });
  return probe.status === 0 ? { distro } : null;
}

export async function startIsolatedTuwunel({ serverName = "localhost" } = {}) {
  const registrationToken = randomBytes(16).toString("hex");
  const nativeBins = detectNativeBins();
  const wsl = detectWsl();
  if (!nativeBins.length && !wsl) return null;
  const mode = nativeBins.length ? "native" : "wsl";
  let dir = "";
  let localDir = "";
  let port = 0;
  let base = "";
  let bin = nativeBins[0] ?? WSL_BIN;

  const freePort = async () =>
    await new Promise((resolvePort, rejectPort) => {
      import("node:http")
        .then(({ createServer }) => {
          const probe = createServer();
          probe.once("error", rejectPort);
          probe.listen(0, "127.0.0.1", () => {
            const value = probe.address().port;
            probe.close(() => resolvePort(value));
          });
        })
        .catch(rejectPort);
    });

  const configFor = (targetDir, targetPort) =>
    `[global]\nserver_name = "${serverName}"\ndatabase_path = "${targetDir}/db"\n\n[global.http.listen]\naddress = ["127.0.0.1"]\nport = ${targetPort}\n\n[global.registration]\nenable = true\ntoken = "${registrationToken}"\n\n[global.federation]\nenable = false\n`;

  const waitUp = async (timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base}/_matrix/client/versions`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    const log =
      mode === "wsl" ? wslShell(wsl.distro, `tail -20 '${dir}/log' 2>/dev/null || true`).stdout : "";
    throw new Error(`isolated Tuwunel did not become ready on port ${port}${log ? `\n${log}` : ""}`);
  };

  const startProc = async () => {
    if (mode === "native") {
      mkdirSync(join(localDir, "db"), { recursive: true });
      writeFileSync(join(localDir, "tuwunel.toml"), configFor(localDir, port));
      const { spawn } = await import("node:child_process");
      const out = await import("node:fs").then((fs) => fs.openSync(join(localDir, "tuwunel.log"), "a"));
      const child = spawn(bin, ["-c", join(localDir, "tuwunel.toml")], {
        detached: true,
        stdio: ["ignore", out, out],
        windowsHide: true,
      });
      child.unref();
      writeFileSync(join(localDir, "pid"), String(child.pid));
    } else {
      const startScript = `#!/bin/sh\necho $$ > '${dir}/pid'\nexec ${bin} -c '${dir}/tuwunel.toml' >> '${dir}/log' 2>&1 < /dev/null\n`;
      const configB64 = Buffer.from(configFor(dir, port), "utf8").toString("base64");
      const scriptB64 = Buffer.from(startScript, "utf8").toString("base64");
      const prep = wslShell(
        wsl.distro,
        `mkdir -p '${dir}'; printf '%s' '${configB64}' | base64 -d > '${dir}/tuwunel.toml'; printf '%s' '${scriptB64}' | base64 -d > '${dir}/start.sh'; chmod 700 '${dir}/start.sh'; setsid -f sh '${dir}/start.sh'`,
      );
      if (prep.status !== 0) {
        throw new Error(`failed to start isolated Tuwunel: ${prep.stderr || prep.stdout}`);
      }
    }
    await waitUp();
  };

  const stopProc = async () => {
    if (mode === "native") {
      try {
        const pid = Number((await import("node:fs")).readFileSync(join(localDir, "pid"), "utf8").trim());
        if (pid) process.kill(pid, "SIGTERM");
      } catch {
        // already stopped
      }
    } else {
      wslShell(
        wsl.distro,
        `if [ -f '${dir}/pid' ]; then kill "$(cat '${dir}/pid')" 2>/dev/null || true; fi; pkill -f '${dir}/tuwunel[.]toml' 2>/dev/null || true`,
      );
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base}/_matrix/client/versions`, { signal: AbortSignal.timeout(500) });
        if (!res.ok) break;
      } catch {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  if (mode === "native") {
    localDir = mkdtempSync(join(tmpdir(), "agentim-tuwunel-"));
    dir = localDir;
    writeFileSync(join(localDir, "tuwunel.toml"), configFor(localDir, port));
    mkdirSync(join(localDir, "db"), { recursive: true });
  } else {
    const made = wslShell(wsl.distro, "mktemp -d /tmp/agentim-hub-tuwunel-XXXXXX");
    dir =
      String(made.stdout ?? "")
        .trim()
        .split(/\r?\n/)
        .pop() ?? "";
    if (made.status !== 0 || !dir.startsWith("/tmp/agentim-hub-tuwunel-")) {
      throw new Error(`failed to create Tuwunel temp dir: ${made.stderr || made.stdout}`);
    }
    const configB64 = Buffer.from(configFor(dir, port), "utf8").toString("base64");
    const prep = wslShell(wsl.distro, `printf '%s' '${configB64}' | base64 -d > '${dir}/tuwunel.toml'`);
    if (prep.status !== 0) throw new Error(`failed to write Tuwunel config: ${prep.stderr}`);
  }
  await startProc();

  const cleanup = async () => {
    await stopProc().catch(() => {});
    if (mode === "native") {
      rmSync(localDir, { recursive: true, force: true });
    } else if (dir) {
      wslShell(
        wsl.distro,
        `if [ -f '${dir}/pid' ]; then kill "$(cat '${dir}/pid')" 2>/dev/null || true; fi; pkill -f '${dir}/tuwunel[.]toml' 2>/dev/null || true; rm -rf '${dir}'`,
      );
    }
  };

  return {
    mode,
    port,
    base,
    serverName,
    registrationToken,
    async stop() {
      await stopProc();
    },
    async start() {
      await startProc();
    },
    async cleanup() {
      await cleanup();
    },
  };
}
