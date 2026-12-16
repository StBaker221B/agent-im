// Persistent node identity for the LAN node network.
//
// Every installed node gets a stable nodeId and Ed25519 keypair stored in
// <dataDir>/node.json (gitignored, backup together with data). Pairing proofs
// use the keypair; the fingerprint is shown to users for out-of-band checks.

import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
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

export function defaultNodeEndpoint({ port, env = process.env } = {}) {
  const configured = String(env.AGENT_IM_NODE_ENDPOINT ?? "").trim();
  if (configured) return normalizeNodeEndpoint(configured);
  const candidates = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      candidates.push({ name, address: info.address });
    }
  }
  const preferred = candidates.find((entry) => !VIRTUAL_INTERFACE.test(entry.name)) ?? candidates[0];
  return preferred ? `http://${preferred.address}:${port}` : `http://127.0.0.1:${port}`;
}
