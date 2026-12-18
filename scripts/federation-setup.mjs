#!/usr/bin/env node
// Prepare a LAN Matrix federation node for an org-network host.
//
// Generates (or reuses) the host's private CA + leaf certificate, writes the
// Tuwunel config with federation/TLS/custom-DNS enabled, and initializes the
// CA bundle + dnsmasq hosts directory. Run this once before first start, then
// start Tuwunel with `SSL_CERT_FILE=<ca-bundle.pem>` and `-c <tuwunel.toml>`.
//
//   node scripts/federation-setup.mjs --data-dir app/data \
//     --server-name node-a.agentim.lan --http-port 8008 \
//     --federation-port 8448 --dns-port 5353 --wsl
//
// The running app reuses the same files and keeps the CA bundle + DNS hosts
// updated as organization members join or leave.

import "../engine/src/config.mjs";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FileSecretStore } from "../app/secrets.mjs";
import {
  buildHostFederationConfig,
  ensureFederationAssets,
  pathForTuwunel,
  normalizeServerName,
} from "../app/federation.mjs";

const args = process.argv.slice(2);
const value = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  if (index >= 0) return args[index + 1];
  const envKey = `AGENT_IM_${name.toUpperCase().replaceAll("-", "_")}`;
  return process.env[envKey] ?? fallback;
};
const flag = (name) => args.includes(`--${name}`);

const dataDir = resolve(value("data-dir", process.env.AGENT_IM_DATA_DIR || "app/data"));
const serverName = normalizeServerName(value("server-name", ""));
const wsl = flag("wsl") || /^(1|true|yes)$/i.test(String(value("wsl", "")).trim());
const dir = join(dataDir, "federation");
const assets = ensureFederationAssets({ dir, serverName });
const databasePath = value("database-path", process.env.AGENT_IM_TUWUNEL_DATABASE_PATH || "/var/lib/tuwunel");
const httpPort = Number(value("http-port", "8008"));
const federationPort = Number(value("federation-port", "8448"));
const dnsPort = Number(value("dns-port", "5353"));
const listenHost = value("listen-host", "0.0.0.0");
let registrationToken = String(value("registration-token", "")).trim();
if (!registrationToken) {
  try {
    const state = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
    registrationToken = String(state.registrationToken ?? "").trim();
    if (!registrationToken && state.registrationTokenRef && existsSync(join(dataDir, "secrets.json"))) {
      const secrets = new FileSecretStore({ path: join(dataDir, "secrets.json") });
      registrationToken = String(secrets.get(state.registrationTokenRef) ?? "").trim();
    }
  } catch {
    // fresh deployment: token is provided by flag/env
  }
}
if (!registrationToken) {
  console.error(
    "[federation-setup] warning: no registration token found (--registration-token or data/secrets.json); " +
      "Tuwunel config will disable registration. Run init-instance.mjs with --registration-token or pass the token explicitly.",
  );
}
const config = buildHostFederationConfig({
  serverName: assets.serverName,
  databasePath,
  listenHost,
  httpPort,
  federationPort,
  certPath: pathForTuwunel(assets.fullchain, { wsl }),
  keyPath: pathForTuwunel(assets.nodeKey, { wsl }),
  registrationToken,
  dnsServers: [`127.0.0.1:${dnsPort}`],
  allowLoopback: flag("allow-loopback"),
});
const configPath = join(dir, "tuwunel.toml");
writeFileSync(configPath, config, "utf8");
try {
  chmodSync(configPath, 0o600);
  chmodSync(assets.nodeKey, 0o600);
  chmodSync(assets.caKey, 0o600);
} catch {
  // Windows may not support POSIX modes
}
if (!existsSync(assets.caBundlePath)) writeFileSync(assets.caBundlePath, assets.caCertPem, "utf8");
const dnsHostsDir = join(dir, "dns-hosts");
mkdirSync(dnsHostsDir, { recursive: true });
const dnsHostsFile = join(dnsHostsDir, "agentim.hosts");
if (!existsSync(dnsHostsFile)) writeFileSync(dnsHostsFile, "", "utf8");

const summary = {
  serverName: assets.serverName,
  dataDir,
  federationDir: dir,
  tuwunelConfig: configPath,
  cert: pathForTuwunel(assets.fullchain, { wsl }),
  key: pathForTuwunel(assets.nodeKey, { wsl }),
  caBundle: pathForTuwunel(assets.caBundlePath, { wsl }),
  caBundleHostPath: assets.caBundlePath,
  caFingerprint: assets.caFingerprint,
  dnsHostsDir: pathForTuwunel(dnsHostsDir, { wsl }),
  wsl,
  httpPort,
  federationPort,
  dnsPort,
  registrationTokenSet: Boolean(registrationToken),
};
console.log(JSON.stringify(summary, null, 2));
console.log(
  [
    "",
    "Next steps:",
    `  export SSL_CERT_FILE=${summary.caBundle}`,
    `  tuwunel -c ${summary.tuwunelConfig}`,
    `  node scripts/init-instance.mjs --server-name ${assets.serverName} ... --out ${dataDir}`,
    wsl
      ? `  WSL: run dnsmasq with --addn-hosts=${summary.dnsHostsDir} or hostsdir=${summary.dnsHostsDir} on 127.0.0.1:${dnsPort}`
      : `  DNS: the app serves ${assets.serverName} -> <lan-ip> on 127.0.0.1:${dnsPort} while running`,
    "",
  ].join("\n"),
);
