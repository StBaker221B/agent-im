// Self-hosted LAN Matrix federation helpers for org-network hosts.
//
// Each host runs its own Tuwunel homeserver with a unique, stable server_name
// and a locally generated private CA + leaf certificate. The org ledger
// distributes each host's server_name and CA certificate; peers resolve those
// names through the small in-app DNS responder (federation-dns.mjs) and trust
// every active org host's CA through a generated CA bundle.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildTuwunelFederationConfig,
  federationDenylist,
  federationDnsRecords,
} from "./node-federation.mjs";

const SERVER_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** Validate and normalize a Matrix server_name hostname. */
export function normalizeServerName(raw) {
  const name = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!SERVER_NAME_RE.test(name) || name.includes("..") || name.startsWith("-") || name.endsWith("-")) {
    throw new Error("serverName must be a hostname");
  }
  return name;
}

/** Federation needs a per-host name; the legacy single-host "localhost" cannot federate. */
export function isFederationServerName(serverName) {
  try {
    const name = normalizeServerName(serverName);
    return name !== "localhost" && !/^\d+(\.\d+){3}$/.test(name);
  } catch {
    return false;
  }
}

/** Derive a stable, DNS-safe server_name from the machine hostname, e.g. "node-a.agentim.lan". */
export function serverNameForHost(hostname, { domain = "agentim.lan" } = {}) {
  const label = String(hostname ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return normalizeServerName(`${label || "node"}.${String(domain ?? "agentim.lan").replace(/^\.+/, "")}`);
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Translate a Windows path to its /mnt/<drive>/... form for a WSL-hosted Tuwunel. */
export function toWslPath(path) {
  const normalized = String(path ?? "").replace(/\\/g, "/");
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (match) return `/mnt/${match[1].toLowerCase()}/${match[2]}`;
  return normalized;
}

export function pathForTuwunel(path, { wsl = false } = {}) {
  return wsl ? toWslPath(path) : String(path ?? "");
}

/** Hosts-format lines ("<ip> <name>") for a dnsmasq hostsdir on a WSL host. */
export function formatDnsHosts(records = {}) {
  return (
    Object.entries(records ?? {})
      .filter(([name, address]) => name && address)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, address]) => `${address} ${name}`)
      .join("\n") + (Object.keys(records ?? {}).length ? "\n" : "")
  );
}

/** Write the hosts file only when its content changes; returns true when rewritten. */
export function writeDnsHosts(path, records = {}) {
  return writeCaBundle(path, formatDnsHosts(records));
}

export function createOpenSslRunner(bin = process.env.AGENT_IM_OPENSSL_BIN || "openssl") {
  return (args) => {
    const result = spawnSync(bin, args, { encoding: "utf8", windowsHide: true });
    if (result.error) throw new Error(`openssl not found (${bin}): ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`openssl ${args[0]} failed: ${(result.stderr || result.stdout || "").trim()}`);
    }
    return result;
  };
}

/**
 * Ensure `<dir>` contains a private CA and a leaf certificate for `serverName`.
 * Reuses existing files; returns absolute paths plus the CA PEM and fingerprint.
 */
export function ensureFederationAssets({
  dir,
  serverName,
  openssl = createOpenSslRunner(),
  now = Date.now,
} = {}) {
  if (!dir) throw new Error("dir is required");
  const name = normalizeServerName(serverName);
  mkdirSync(dir, { recursive: true });
  const caKey = join(dir, "ca.key");
  const caCert = join(dir, "ca.crt");
  const nodeKey = join(dir, "key.pem");
  const nodeCert = join(dir, "cert.pem");
  const fullchain = join(dir, "fullchain.pem");
  const metaPath = join(dir, "federation.json");
  const caBundlePath = join(dir, "ca-bundle.pem");
  if (!existsSync(caKey) || !existsSync(caCert)) {
    openssl([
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
  if (!existsSync(nodeKey) || !existsSync(nodeCert)) {
    const csr = join(dir, "req.csr");
    const san = join(dir, "san.cnf");
    writeFileSync(san, `subjectAltName=DNS:${name}\n`, "utf8");
    openssl([
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      nodeKey,
      "-out",
      csr,
      "-subj",
      `/CN=${name}`,
    ]);
    openssl([
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      caCert,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-out",
      nodeCert,
      "-days",
      "825",
      "-extfile",
      san,
    ]);
  }
  const certPem = readFileSync(nodeCert, "utf8").trim();
  const caPem = readFileSync(caCert, "utf8").trim();
  writeFileSync(fullchain, `${certPem}\n${caPem}\n`, "utf8");
  try {
    chmodSync(nodeKey, 0o600);
    chmodSync(caKey, 0o600);
  } catch {
    // Windows may not support POSIX modes
  }
  const caFingerprint = sha256Hex(readFileSync(caCert));
  const previous = existsSync(metaPath)
    ? (() => {
        try {
          return JSON.parse(readFileSync(metaPath, "utf8"));
        } catch {
          return null;
        }
      })()
    : null;
  const meta = {
    version: 1,
    serverName: name,
    caFingerprint,
    createdAt:
      previous?.serverName === name && previous?.createdAt
        ? previous.createdAt
        : new Date(now()).toISOString(),
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  return {
    dir,
    serverName: name,
    caKey,
    caCert,
    nodeKey,
    nodeCert,
    fullchain,
    metaPath,
    caBundlePath,
    caCertPem: caPem + "\n",
    caFingerprint,
  };
}

export function caPemBlocks(pems = []) {
  const out = [];
  const seen = new Set();
  for (const text of Array.isArray(pems) ? pems : [pems]) {
    for (const block of String(text ?? "").match(PEM_CERT_RE) ?? []) {
      const normalized = block.trim() + "\n";
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/** Combined trust bundle: this host's CA plus every active org host's CA. */
export function buildCaBundle({ ownCaCertPem = "", peerCaCerts = [] } = {}) {
  return caPemBlocks([ownCaCertPem, ...peerCaCerts]).join("\n");
}

/** Write the bundle only when its content changes; returns true when rewritten. */
export function writeCaBundle(path, contents) {
  const next = String(contents ?? "");
  const current = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (current === next) return false;
  writeFileSync(path, next, "utf8");
  return true;
}

function endpointHost(endpoint) {
  try {
    const url = new URL(String(endpoint ?? ""));
    if (!["http:", "https:"].includes(url.protocol)) return "";
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      host === "metadata.google.internal" ||
      host === "169.254.169.254" ||
      host.startsWith("169.254.") ||
      host === "100.100.100.200" ||
      host === "fd00:ec2::254" ||
      host.startsWith("fe80:")
    ) {
      return "";
    }
    return /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : "";
  } catch {
    return "";
  }
}

/**
 * Build the DNS name -> IPv4 map for org peers from active org host records.
 * Each host record carries `matrixServerName`, `matrixPort` and `endpoint(s)`.
 */
export function dnsRecordsFromHosts(hosts = []) {
  const records = {};
  for (const host of Array.isArray(hosts) ? hosts : []) {
    if (!host || host.status === "removed") continue;
    const name = String(host.matrixServerName ?? "")
      .trim()
      .toLowerCase();
    if (!name) continue;
    let serverName;
    try {
      serverName = normalizeServerName(name);
    } catch {
      continue;
    }
    const candidates = [host.endpoint, ...(Array.isArray(host.endpoints) ? host.endpoints : [])];
    const address = candidates.map(endpointHost).find(Boolean);
    if (!address) continue;
    // Refuse server_name hijacking: two hosts claiming the same name conflict.
    if (records[serverName] && records[serverName] !== address) continue;
    records[serverName] = address;
  }
  return records;
}

/** Collect active org host records from org states, deduped by hostId. */
export function activeOrgHosts(orgStates = []) {
  const out = new Map();
  for (const state of Array.isArray(orgStates) ? orgStates : []) {
    if (!state || state.dissolved) continue;
    for (const host of Object.values(state.hosts ?? {})) {
      if (host?.status !== "active" || !host.hostId) continue;
      out.set(host.hostId, host);
    }
  }
  return [...out.values()];
}

/** Peer CA certificates published by active org hosts (excluding our own fingerprint). */
export function peerCaCertsFromHosts(hosts = [], { ownHostId = "" } = {}) {
  const pems = [];
  for (const host of Array.isArray(hosts) ? hosts : []) {
    if (!host || host.hostId === ownHostId) continue;
    if (host.matrixCaCert) pems.push(host.matrixCaCert);
  }
  return pems;
}

/** DNS records shown in the setup plan (kept compatible with the older helper). */
export function federationPlanRecords({ serverName, host }) {
  return federationDnsRecords({ serverName, host });
}

/** Ready-to-write Tuwunel config for a federated org-network host. */
export function buildHostFederationConfig({
  serverName,
  databasePath,
  listenHost = "0.0.0.0",
  httpPort = 8008,
  federationPort = 8448,
  certPath,
  keyPath,
  registrationToken = "",
  dnsServers = ["127.0.0.1:5353"],
  allowLoopback = false,
  extraDeny = [],
} = {}) {
  return buildTuwunelFederationConfig({
    serverName,
    databasePath,
    host: listenHost,
    httpPort,
    federationPort,
    certPath,
    keyPath,
    registrationToken,
    dnsServers,
    allowLoopback,
    extraDeny,
    enableFederation: true,
    dualProtocol: true,
    trustedServers: [],
  });
}

export { federationDenylist };
