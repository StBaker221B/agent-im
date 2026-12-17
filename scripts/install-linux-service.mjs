#!/usr/bin/env node
// Generate (and optionally install) systemd unit files for a Linux Agent IM
// host with its embedded federated Tuwunel homeserver.
//
//   node scripts/install-linux-service.mjs \
//     --repo-dir /home/ubuntu/agent-im --allowed-origins http://192.168.1.20:8790 \
//     --node-endpoint http://192.168.1.20:8790 --out-dir dist/linux-service
//   sudo node scripts/install-linux-service.mjs ... --install
//
// The units assume the federation bundle created by scripts/federation-setup.mjs
// lives in <dataDir>/federation/{tuwunel.toml,ca-bundle.pem} and that Tuwunel is
// installed at --tuwunel-bin. The app user needs NOPASSWD permission for the
// restart command (printed by this script) so CA bundle updates can restart
// Tuwunel automatically.

import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function renderLinuxUnits({
  repoDir = "/home/ubuntu/agent-im",
  dataDir = null,
  user = "ubuntu",
  nodeBin = "/usr/bin/node",
  tuwunelBin = "/opt/tuwunel/usr/sbin/tuwunel",
  tuwunelConfig = null,
  restartCmd = null,
  allowedOrigins = "",
  nodeEndpoint = "",
  env = {},
} = {}) {
  const posix = (value) => String(value ?? "").replace(/\\/g, "/");
  const posixResolve = (value) =>
    String(value ?? "").startsWith("/") ? posix(value) : posix(resolve(value));
  const base = posixResolve(repoDir);
  const ddir = posixResolve(dataDir ?? `${base}/app/data`);
  const fedDir = `${ddir}/federation`;
  const cfg = tuwunelConfig ? posixResolve(tuwunelConfig) : `${fedDir}/tuwunel.toml`;
  const restart = restartCmd ?? "sudo -n /usr/bin/systemctl restart tuwunel";
  const envLines = [
    `Environment=HOME=/home/${user}`,
    "Environment=AGENT_IM_HOST=0.0.0.0",
    "Environment=AGENT_IM_BUS=1",
    "Environment=AGENT_IM_ORG_NETWORK=1",
    "Environment=AGENT_IM_NODE_DISCOVERY=disabled",
    ...(nodeEndpoint ? [`Environment=AGENT_IM_NODE_ENDPOINTS=${nodeEndpoint}`] : []),
    ...(allowedOrigins ? [`Environment=AGENT_IM_ALLOWED_ORIGINS=${allowedOrigins}`] : []),
    `Environment=AGENT_IM_TUWUNEL_RESTART_CMD=${restart}`,
    ...Object.entries(env).map(([key, val]) => `Environment=${key}=${val}`),
  ];
  const tuwunelUnit = [
    "[Unit]",
    "Description=Tuwunel Matrix homeserver (Agent IM federation)",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `Environment=SSL_CERT_FILE=${fedDir}/ca-bundle.pem`,
    `ExecStart=${tuwunelBin} -c ${cfg}`,
    "Restart=on-failure",
    "RestartSec=2",
    "LimitNOFILE=65536",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
  const agentImUnit = [
    "[Unit]",
    "Description=Agent IM control plane + gateway + web UI",
    "After=network-online.target tuwunel.service",
    "Wants=network-online.target",
    "Requires=tuwunel.service",
    "",
    "[Service]",
    "Type=simple",
    `User=${user}`,
    `Group=${user}`,
    `WorkingDirectory=${base}/app`,
    ...envLines,
    `ExecStart=${nodeBin} server.mjs`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
  return {
    tuwunelUnit,
    agentImUnit,
    paths: { configPath: cfg, caBundle: posix(join(fedDir, "ca-bundle.pem")), dataDir: ddir },
    sudoersLine: `${user} ALL=(root) NOPASSWD: /usr/bin/systemctl restart tuwunel`,
  };
}

function main() {
  const args = process.argv.slice(2);
  const value = (name, fallback = "") => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const install = args.includes("--install");
  const rendered = renderLinuxUnits({
    repoDir: value("repo-dir", "/home/ubuntu/agent-im"),
    dataDir: value("data-dir", "") || null,
    user: value("user", "ubuntu"),
    nodeBin: value("node-bin", "/usr/bin/node"),
    tuwunelBin: value("tuwunel-bin", "/opt/tuwunel/usr/sbin/tuwunel"),
    tuwunelConfig: value("tuwunel-config", "") || null,
    allowedOrigins: value("allowed-origins", ""),
    nodeEndpoint: value("node-endpoint", ""),
  });
  const outDir = resolve(value("out-dir", "dist/linux-service"));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "tuwunel.service"), rendered.tuwunelUnit, "utf8");
  writeFileSync(join(outDir, "agent-im.service"), rendered.agentImUnit, "utf8");
  if (install) {
    if (process.platform !== "linux" || process.getuid?.() !== 0) {
      console.error("--install requires root on Linux");
      process.exit(1);
    }
    copyFileSync(join(outDir, "tuwunel.service"), "/etc/systemd/system/tuwunel.service");
    copyFileSync(join(outDir, "agent-im.service"), "/etc/systemd/system/agent-im.service");
    const reload = spawnSync("systemctl", ["daemon-reload"], { encoding: "utf8" });
    if (reload.status !== 0) {
      console.error(`systemctl daemon-reload failed: ${(reload.stderr || "").trim()}`);
      process.exit(1);
    }
    const enable = spawnSync("systemctl", ["enable", "tuwunel.service", "agent-im.service"], {
      encoding: "utf8",
    });
    if (enable.status !== 0) {
      console.error(`systemctl enable failed: ${(enable.stderr || "").trim()}`);
      process.exit(1);
    }
  }
  console.log(
    JSON.stringify(
      {
        outDir,
        files: ["tuwunel.service", "agent-im.service"],
        installed: install,
        paths: rendered.paths,
        sudoersLine: rendered.sudoersLine,
        next: [
          `ensure ${rendered.paths.configPath} exists (scripts/federation-setup.mjs)`,
          "sudo systemctl start tuwunel && sudo systemctl start agent-im",
        ],
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
