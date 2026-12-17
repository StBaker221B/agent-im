// Persistent node identity for the LAN node network.
//
// Every installed node gets a stable nodeId and Ed25519 keypair stored in
// <dataDir>/node.json (gitignored, backup together with data). Pairing proofs
// use the keypair; the fingerprint is shown to users for out-of-band checks.

import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export function fingerprintPublicKey(publicKeyPem) {
  return createHash("sha256")
    .update(String(publicKeyPem ?? ""))
    .digest("hex")
    .slice(0, 32);
}

export function loadOrCreateNodeIdentity({ dataDir, name = "", env = process.env, now = Date.now } = {}) {
  if (!dataDir) throw new Error("dataDir is required");
  const path = join(dataDir, "node.json");
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (!raw?.nodeId || !raw?.publicKey || !raw?.privateKey) {
      throw new Error(`invalid node identity: ${path}`);
    }
    return { ...raw, fingerprint: raw.fingerprint ?? fingerprintPublicKey(raw.publicKey) };
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const cleanName =
    String(name || env.AGENT_IM_NODE_NAME || hostname() || "agent-im-node")
      .trim()
      .slice(0, 120) || "agent-im-node";
  const identity = {
    version: 1,
    nodeId: `node_${randomBytes(8).toString("hex")}`,
    name: cleanName,
    publicKey,
    privateKey,
    fingerprint: fingerprintPublicKey(publicKey),
    createdAt: new Date(now()).toISOString(),
  };
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(path, JSON.stringify(identity, null, 2) + "\n");
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows may not support POSIX modes; local ACLs still apply.
  }
  return identity;
}

export function publicNodeInfo(identity, { endpoint = "" } = {}) {
  return {
    nodeId: identity.nodeId,
    name: identity.name,
    publicKey: identity.publicKey,
    fingerprint: identity.fingerprint,
    endpoint: String(endpoint ?? ""),
  };
}

export function pairProofPayload({ node, token }) {
  return [
    "agentim-pair-v1",
    node?.nodeId ?? "",
    node?.name ?? "",
    node?.endpoint ?? "",
    node?.fingerprint ?? "",
    node?.publicKey ?? "",
    String(token ?? ""),
  ].join("\n");
}

export function signPayload(identity, payload) {
  return sign(null, Buffer.from(String(payload)), identity.privateKey).toString("base64url");
}

export function verifyPayload(publicKeyPem, payload, signature) {
  try {
    return verify(
      null,
      Buffer.from(String(payload)),
      publicKeyPem,
      Buffer.from(String(signature ?? ""), "base64url"),
    );
  } catch {
    return false;
  }
}

export function normalizeNodeEndpoint(raw) {
  const text = String(raw ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!text) throw Object.assign(new Error("endpoint required"), { status: 400 });
  let url;
  try {
    url = new URL(text);
  } catch {
    throw Object.assign(new Error("invalid endpoint"), { status: 400 });
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw Object.assign(new Error("endpoint must be http(s)"), { status: 400 });
  }
  if (url.pathname && url.pathname !== "/") {
    throw Object.assign(new Error("endpoint must not include a path"), { status: 400 });
  }
  return url.origin;
}

const VIRTUAL_INTERFACE = /vEthernet|Loopback|Virtual|WSL|Docker|Hyper-V|VMware|VirtualBox/i;
const LINK_LOCAL = /^169\.254\./;

// VirtualBox Host-Only is intentionally NOT treated as virtual here: UDP
// multicast from a VirtualBox guest is only delivered to the Windows host over
// the host-only link, so discovery must join that adapter to see VM peers.
// (Do not use a bare "Virtual" token: it would also match "VirtualBox".)
const WINDOWS_VIRTUAL_DESCRIPTION =
  /Hyper-V|WSL|Loopback|VMware|Docker|Bluetooth|TAP-Windows|VPN/i;

function windowsVirtualAdapterNames() {
  if (process.platform !== "win32") return new Set();
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-NetAdapter | Select-Object Name,InterfaceDescription | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8", timeout: 6000, windowsHide: true },
    );
    const parsed = JSON.parse(out || "[]");
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return new Set(
      list
        .filter((item) => WINDOWS_VIRTUAL_DESCRIPTION.test(String(item?.InterfaceDescription ?? "")))
        .map((item) => String(item?.Name ?? "")),
    );
  } catch {
    return new Set();
  }
}

/** All physical IPv4 addresses that look like LAN interfaces (no virtual/link-local). */
export function lanInterfaces() {
  const out = [];
  const virtualNames = windowsVirtualAdapterNames();
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (VIRTUAL_INTERFACE.test(name) || virtualNames.has(name)) continue;
    for (const info of entries ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (LINK_LOCAL.test(info.address)) continue;
      out.push({ name, address: info.address });
    }
  }
  return out;
}

/**
 * Endpoints this host should advertise on every LAN interface. A host with
 * multiple physical NICs (e.g. 192.168.1.0/24 and 172.19.16.0/24) is reachable
 * from peers on either segment.
 */
export function lanEndpoints({ port, env = process.env } = {}) {
  // A single explicit endpoint wins over the list; tests/child processes often
  // override AGENT_IM_NODE_ENDPOINT while inheriting AGENT_IM_NODE_ENDPOINTS.
  const configured = String(env.AGENT_IM_NODE_ENDPOINT ?? "").trim();
  if (configured) return [normalizeNodeEndpoint(configured)];
  const configuredList = String(env.AGENT_IM_NODE_ENDPOINTS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (configuredList.length) {
    return [...new Set(configuredList.map((item) => normalizeNodeEndpoint(item)))];
  }
  const list = lanInterfaces().map((entry) => `http://${entry.address}:${port}`);
  return list.length ? list : [`http://127.0.0.1:${port}`];
}

export function defaultNodeEndpoint({ port, env = process.env } = {}) {
  return lanEndpoints({ port, env })[0];
}
