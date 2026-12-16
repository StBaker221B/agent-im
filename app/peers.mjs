// Peer registry and pairing handshake for the LAN node network.
//
// Pairing uses a one-time code created by the accepting node plus Ed25519
// proofs. After pairing each side stores one directional token for the peer it
// calls (plaintext, needed to authenticate outbound calls) and the hash of the
// token the peer will use to call it (inbound verification).

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import {
  fingerprintPublicKey,
  normalizeNodeEndpoint,
  pairProofPayload,
  publicNodeInfo,
  signPayload,
  verifyPayload,
} from "./node-identity.mjs";

export function hashToken(token) {
  return createHash("sha256")
    .update(String(token ?? ""))
    .digest("hex");
}

function sameToken(token, expectedHash) {
  const left = Buffer.from(hashToken(token), "utf8");
  const right = Buffer.from(String(expectedHash ?? ""), "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function publicPeer(peer) {
  if (!peer) return null;
  return {
    nodeId: peer.nodeId,
    name: peer.name,
    endpoint: peer.endpoint,
    publicKey: peer.publicKey,
    fingerprint: peer.fingerprint,
    status: peer.status,
    pairedAt: peer.pairedAt,
    lastSeen: peer.lastSeen,
  };
}

export class PairingCodeStore {
  constructor({ now = Date.now, ttlMs = 120_000, codeFactory = null } = {}) {
    this.now = now;
    this.ttlMs = Math.max(1_000, Number(ttlMs) || 120_000);
    this.codeFactory =
      typeof codeFactory === "function"
        ? codeFactory
        : () => String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.codes = new Map();
  }

  prune() {
    const now = this.now();
    for (const [code, entry] of this.codes) {
      if (now > entry.expiresAt) this.codes.delete(code);
    }
  }

  create() {
    this.prune();
    let code = this.codeFactory();
    for (let attempts = 0; this.codes.has(code) && attempts < 20; attempts += 1) {
      code = this.codeFactory();
    }
    const expiresAt = this.now() + this.ttlMs;
    this.codes.set(code, { expiresAt });
    return { code, expiresAt: new Date(expiresAt).toISOString(), ttlMs: this.ttlMs };
  }

  consume(code) {
    this.prune();
    const key = String(code ?? "").trim();
    const entry = this.codes.get(key);
    if (!entry) return false;
    this.codes.delete(key);
    return true;
  }
}

export class PeerStore {
  constructor({ path, now = Date.now } = {}) {
    if (!path) throw new Error("PeerStore requires path");
    this.path = path;
    this.now = now;
    this.data = this.#read();
  }

  #read() {
    if (!existsSync(this.path)) return { version: 1, peers: [] };
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw && Array.isArray(raw.peers)) return { version: 1, peers: raw.peers };
    } catch {
      // invalid file: fail closed with an empty registry
    }
    return { version: 1, peers: [] };
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // Windows may not support POSIX modes; local ACLs still apply.
    }
  }

  list() {
    return this.data.peers
      .map(publicPeer)
      .sort((a, b) => String(a.name || a.nodeId).localeCompare(String(b.name || b.nodeId)));
  }

  get(nodeId) {
    return this.data.peers.find((peer) => peer.nodeId === nodeId) ?? null;
  }

  all() {
    return this.data.peers.map((peer) => ({ ...peer }));
  }

  upsert(peer) {
    if (!peer?.nodeId) throw new Error("peer nodeId is required");
    const record = {
      nodeId: String(peer.nodeId),
      name: String(peer.name ?? "").slice(0, 120),
      endpoint: normalizeNodeEndpoint(peer.endpoint),
      publicKey: String(peer.publicKey ?? ""),
      fingerprint: String(peer.fingerprint ?? ""),
      outboundToken: String(peer.outboundToken ?? ""),
      inboundTokenHash: String(peer.inboundTokenHash ?? ""),
      status: ["disabled", "offline"].includes(peer.status) ? peer.status : "active",
      pairedAt: peer.pairedAt ?? new Date(this.now()).toISOString(),
      lastSeen: peer.lastSeen ?? new Date(this.now()).toISOString(),
    };
    const index = this.data.peers.findIndex((item) => item.nodeId === record.nodeId);
    if (index >= 0) this.data.peers[index] = record;
    else this.data.peers.push(record);
    this.#save();
    return publicPeer(record);
  }

  remove(nodeId) {
    const before = this.data.peers.length;
    this.data.peers = this.data.peers.filter((peer) => peer.nodeId !== nodeId);
    if (this.data.peers.length === before) return false;
    this.#save();
    return true;
  }

  verifyInbound(nodeId, token) {
    const peer = this.get(nodeId);
    if (!peer || peer.status === "disabled" || !peer.inboundTokenHash) return false;
    if (!sameToken(token, peer.inboundTokenHash)) return false;
    peer.status = "active";
    peer.lastSeen = new Date(this.now()).toISOString();
    this.#save();
    return true;
  }

  markSeen(nodeId) {
    const peer = this.get(nodeId);
    if (!peer || peer.status === "disabled") return null;
    peer.status = "active";
    peer.lastSeen = new Date(this.now()).toISOString();
    this.#save();
    return publicPeer(peer);
  }

  markOffline(nodeId) {
    const peer = this.get(nodeId);
    if (!peer || peer.status === "disabled") return null;
    if (peer.status !== "offline") {
      peer.status = "offline";
      this.#save();
    }
    return publicPeer(peer);
  }
}

export function sanitizeNodeInfo(raw, { requireEndpoint = true } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const nodeId = String(raw.nodeId ?? "").trim();
  if (!/^node_[a-zA-Z0-9_-]{4,64}$/.test(nodeId)) return null;
  const publicKey = String(raw.publicKey ?? "");
  if (!publicKey.includes("BEGIN PUBLIC KEY")) return null;
  let endpoint = "";
  if (raw.endpoint || requireEndpoint) {
    try {
      endpoint = normalizeNodeEndpoint(raw.endpoint);
    } catch {
      return null;
    }
  }
  const fingerprint = String(raw.fingerprint ?? fingerprintPublicKey(publicKey));
  if (fingerprint !== fingerprintPublicKey(publicKey)) return null;
  return {
    nodeId,
    name:
      String(raw.name ?? "")
        .trim()
        .slice(0, 120) || nodeId,
    publicKey,
    fingerprint,
    endpoint,
  };
}

export function acceptPairingRequest({
  pairingCodes,
  peerStore,
  identity,
  localEndpoint,
  body,
  now = Date.now,
} = {}) {
  const node = sanitizeNodeInfo(body?.node);
  if (!node) throw Object.assign(new Error("invalid node info"), { status: 400 });
  const tokenForCaller = String(body?.token ?? "");
  if (tokenForCaller.length < 16) {
    throw Object.assign(new Error("invalid peer token"), { status: 400 });
  }
  const proof = String(body?.proof ?? "");
  if (!verifyPayload(node.publicKey, pairProofPayload({ node, token: tokenForCaller }), proof)) {
    throw Object.assign(new Error("invalid pairing proof"), { status: 403 });
  }
  if (!pairingCodes.consume(body?.code)) {
    throw Object.assign(new Error("invalid or expired pairing code"), { status: 403 });
  }
  const localNode = publicNodeInfo(identity, { endpoint: localEndpoint });
  const tokenForLocal = randomBytes(24).toString("base64url");
  const timestamp = new Date(now()).toISOString();
  peerStore.upsert({
    nodeId: node.nodeId,
    name: node.name,
    endpoint: node.endpoint,
    publicKey: node.publicKey,
    fingerprint: node.fingerprint,
    outboundToken: tokenForLocal,
    inboundTokenHash: hashToken(tokenForCaller),
    status: "active",
    pairedAt: timestamp,
    lastSeen: timestamp,
  });
  return {
    peerNodeId: node.nodeId,
    peerName: node.name,
    response: {
      ok: true,
      node: localNode,
      token: tokenForLocal,
      proof: signPayload(identity, pairProofPayload({ node: localNode, token: tokenForLocal })),
    },
  };
}

export async function pairWithPeer({
  identity,
  localEndpoint,
  endpoint,
  code,
  fetchImpl = fetch,
  timeoutMs = 8_000,
} = {}) {
  const target = normalizeNodeEndpoint(endpoint);
  const tokenForTarget = randomBytes(24).toString("base64url");
  const localNode = publicNodeInfo(identity, { endpoint: localEndpoint });
  const proof = signPayload(identity, pairProofPayload({ node: localNode, token: tokenForTarget }));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 8000));
  let res;
  let data;
  try {
    res = await fetchImpl(`${target}/api/node/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: String(code ?? "").trim(),
        node: localNode,
        token: tokenForTarget,
        proof,
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
  } catch (err) {
    throw Object.assign(new Error(`pair request failed: ${err.message}`), { status: 502 });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw Object.assign(new Error(data?.error ?? `pair failed: ${res.status}`), {
      status: res.status || 502,
    });
  }
  const peerNode = sanitizeNodeInfo(data?.node);
  if (!peerNode) throw Object.assign(new Error("pair response missing node info"), { status: 502 });
  const tokenForLocal = String(data?.token ?? "");
  const responseProof = String(data?.proof ?? "");
  if (
    !tokenForLocal ||
    !verifyPayload(
      peerNode.publicKey,
      pairProofPayload({ node: peerNode, token: tokenForLocal }),
      responseProof,
    )
  ) {
    throw Object.assign(new Error("pair response proof invalid"), { status: 502 });
  }
  return {
    peer: peerNode,
    endpoint: peerNode.endpoint || target,
    outboundToken: tokenForTarget,
    inboundTokenHash: hashToken(tokenForLocal),
  };
}
