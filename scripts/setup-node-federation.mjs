#!/usr/bin/env node
// Prepare a LAN Matrix federation node's Tuwunel configuration and TLS bundle.
//
// Generates (or reuses) a local CA, issues a server certificate with SANs for
// the node's server_name, writes a ready-to-use tuwunel.toml, and emits the
// DNS record + CA certificate to distribute to peer nodes.
//
//   node scripts/setup-node-federation.mjs \
//     --server-name node-a.agentim.test --host 192.168.1.12 \
//     --dns-server 192.168.1.53:53 --out dist/federation-node-a
//
// Optional: --install-ca (Linux: copy CA to system trust store and run
// update-ca-certificates), --allow-loopback (single-host testing).

import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildTuwunelFederationConfig,
  federationDenylist,
  federationDnsRecords,
} from "../app/node-federation.mjs";

const args = process.argv.slice(2);
const value = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);
if (flag("help") || args.includes("-h")) {
  console.log(`Usage: node scripts/setup-node-federation.mjs --server-name <name> --host <ip> --out <dir>
  --http-port <8008> --federation-port <8448> --dns-server <ip[:port],...>
  --ca-dir <dir> --registration-token <token> --database-path <dir>
  --allow-loopback --install-ca`);
  process.exit(0);
}

const serverName = String(value("server-name")).trim();
if (!serverName) {
  console.error("--server-name is required");
  process.exit(1);
}
const host = String(value("host", "0.0.0.0")).trim();
const httpPort = Number(value("http-port", "8008"));
const federationPort = Number(value("federation-port", "8448"));
const out = resolve(value("out", `dist/federation-${serverName}`));
const caDir = resolve(value("ca-dir", join(out, "ca")));
const databasePath = resolve(value("database-path", join(out, "db")));
const dnsServers = String(value("dns-server"))
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const allowLoopback = flag("allow-loopback");
const installCa = flag("install-ca");
const openssl = String(process.env.AGENT_IM_OPENSSL_BIN || "openssl").trim();

function runOpenSsl(opensslArgs) {
  const result = spawnSync(openssl, opensslArgs, { encoding: "utf8" });
  if (result.error) {
    throw new Error(`openssl not found (${openssl}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`openssl ${opensslArgs[0]} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

function writePrivate(path, text) {
  writeFileSync(path, text, "utf8");
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows may not support POSIX modes; local ACLs still apply.
  }
}

try {
  ensureDir(out);
  ensureDir(caDir);
  ensureDir(databasePath);
  const caKey = join(caDir, "ca.key");
  const caCert = join(caDir, "ca.crt");
  if (!existsSync(caKey) || !existsSync(caCert)) {
    runOpenSsl([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKey,
      "-out",
      caCert,
      "-days",
      "3650",
      "-subj",
      "/CN=AgentIM LAN CA",
    ]);
  }
  const keyPath = join(out, "key.pem");
  const certPath = join(out, "cert.pem");
  const fullchainPath = join(out, "fullchain.pem");
  const csrPath = join(out, "req.csr");
  const sanPath = join(out, "san.cnf");
  writeFileSync(sanPath, `subjectAltName=DNS:${serverName}\n`, "utf8");
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    runOpenSsl([
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      csrPath,
      "-subj",
      `/CN=${serverName}`,
    ]);
    runOpenSsl([
      "x509",
      "-req",
      "-in",
      csrPath,
      "-CA",
      caCert,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-out",
      certPath,
      "-days",
      "825",
      "-extfile",
      sanPath,
    ]);
  }
  writeFileSync(
    fullchainPath,
    readFileSync(certPath, "utf8").trimEnd() + "\n" + readFileSync(caCert, "utf8"),
    "utf8",
  );
  const distributedCa = join(out, "ca.crt");
  cpSync(caCert, distributedCa);
  try {
    chmodSync(keyPath, 0o600);
    chmodSync(caKey, 0o600);
  } catch {
    // Windows may not support POSIX modes
  }

  let registrationToken = String(value("registration-token")).trim();
  if (!registrationToken) {
    const tokenPath = join(out, "registration-token.txt");
    if (existsSync(tokenPath)) {
      registrationToken = readFileSync(tokenPath, "utf8").trim();
    } else {
      registrationToken = (await import("node:crypto")).randomBytes(24).toString("base64url");
      writePrivate(tokenPath, `${registrationToken}\n`);
    }
  }
  const tuwunelConfig = buildTuwunelFederationConfig({
    serverName,
    databasePath,
    host,
    httpPort,
    federationPort,
    certPath: fullchainPath,
    keyPath,
    registrationToken,
    dnsServers,
    allowLoopback,
  });
  const configPath = join(out, "tuwunel.toml");
  writePrivate(configPath, tuwunelConfig);
  const plan = {
    version: 1,
    serverName,
    host,
    httpPort,
    federationPort,
    databasePath,
    certPath: fullchainPath,
    keyPath,
    caCert: distributedCa,
    caFingerprint: sha256File(caCert),
    dnsRecords: federationDnsRecords({ serverName, host }),
    dnsServers,
    allowLoopback,
    ipRangeDenylist: federationDenylist({ allowLoopback }),
    tuwunelConfig: configPath,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(join(out, "federation-plan.json"), JSON.stringify(plan, null, 2) + "\n", "utf8");
  writeFileSync(
    join(out, "README.txt"),
    [
      `Agent IM federation node: ${serverName}`,
      "",
      `1. Run Tuwunel with: tuwunel -c ${configPath}`,
      `2. Add DNS record: ${serverName} A ${host} (or serve via your LAN DNS/mDNS).`,
      `3. Ensure TLS port ${federationPort} is reachable from peer nodes; client port ${httpPort} is for local clients.`,
      `4. Distribute ${distributedCa} to every peer node's trusted CA store (or run this script with --install-ca on each Linux node).`,
      "5. Registration token is in registration-token.txt (0600) when not provided via --registration-token.",
      "",
      "TLS SPKI/CA fingerprint: " + plan.caFingerprint,
    ].join("\n") + "\n",
    "utf8",
  );

  if (installCa) {
    if (process.platform !== "linux") {
      console.warn("--install-ca is supported on Linux only; distribute ca.crt manually on this platform");
    } else {
      const target = `/usr/local/share/ca-certificates/agentim-${serverName.replace(/[^A-Za-z0-9.-]/g, "-")}-ca.crt`;
      cpSync(distributedCa, target);
      const update = spawnSync("update-ca-certificates", [], { encoding: "utf8" });
      if (update.status !== 0) {
        throw new Error(`update-ca-certificates failed: ${(update.stderr || update.stdout || "").trim()}`);
      }
    }
  }

  console.log(`federation bundle: ${out}`);
  console.log(`server_name:       ${serverName}`);
  console.log(`tuwunel config:    ${configPath}`);
  console.log(`DNS record:        ${serverName} A ${host}`);
  console.log(`CA certificate:    ${distributedCa}`);
  console.log(`CA fingerprint:    ${plan.caFingerprint}`);
  if (!statSync(distributedCa).isFile()) throw new Error("ca.crt missing");
} catch (err) {
  console.error(`setup-node-federation: ${err.message}`);
  process.exit(1);
}
