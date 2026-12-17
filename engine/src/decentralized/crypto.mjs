// Signed-event primitives for the decentralized host network.
//
// Pure Node crypto only: Ed25519 identities whose ids are derived from the
// public key, canonical JSON hashing, and append-only event envelopes.
// No external dependencies.

import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";

function stripUndefined(value) {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = stripUndefined(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(stripUndefined(value));
}

export function sha256Hex(value) {
  return createHash("sha256")
    .update(typeof value === "string" ? value : canonicalJson(value))
    .digest("hex");
}

export function fingerprintPublicKey(publicKeyPem) {
  return sha256Hex(String(publicKeyPem ?? "")).slice(0, 32);
}

export function idForKey(publicKeyPem, prefix = "key") {
  return `${prefix}_${sha256Hex(String(publicKeyPem ?? "")).slice(0, 24)}`;
}

export function createIdentity(prefix = "key", { name = "" } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const id = idForKey(publicKey, prefix);
  return {
    id,
    kind: prefix,
    name: String(name ?? ""),
    publicKey,
    privateKey,
    fingerprint: fingerprintPublicKey(publicKey),
  };
}

/** Derive a public identity record (no private key) from an identity. */
export function publicIdentity(identity) {
  if (!identity?.id || !identity?.publicKey) throw new Error("identity requires id and publicKey");
  return {
    id: identity.id,
    kind: identity.kind ?? identity.id.split("_")[0],
    name: identity.name ?? "",
    publicKey: identity.publicKey,
    fingerprint: identity.fingerprint ?? fingerprintPublicKey(identity.publicKey),
  };
}

/** Rebuild a signing identity from a persisted public key + private key. */
export function identityFromKeys(privateKey, publicKey, { kind = "key", name = "" } = {}) {
  const derived = createPublicKey(privateKey).export({ type: "spki", format: "pem" });
  const pub = publicKey || derived;
  if (derived !== pub) throw new Error("public/private key mismatch");
  return {
    id: idForKey(pub, kind),
    kind,
    name,
    publicKey: pub,
    privateKey,
    fingerprint: fingerprintPublicKey(pub),
  };
}

export function verifyIdentityKey(identity) {
  try {
    return Boolean(
      identity?.id &&
      identity?.publicKey &&
      identity.id === idForKey(identity.publicKey, identity.kind ?? identity.id.split("_")[0]),
    );
  } catch {
    return false;
  }
}

export function signText(privateKeyPem, text) {
  return sign(null, Buffer.from(String(text)), privateKeyPem).toString("base64url");
}

export function verifyText(publicKeyPem, text, signature) {
  try {
    return verify(
      null,
      Buffer.from(String(text)),
      publicKeyPem,
      Buffer.from(String(signature ?? ""), "base64url"),
    );
  } catch {
    return false;
  }
}

export function eventDigest(event) {
  if (!event || typeof event !== "object") return "";
  const { id: _id, sig: _sig, signatures: _signatures, ...unsigned } = event;
  return sha256Hex(canonicalJson(unsigned));
}

/**
 * Seal an event with `identity`. `fields` must carry at least `type`; the
 * envelope adds `v`, `actor`, `ts`, `parents`, `id` (canonical digest) and
 * `sig` (Ed25519 signature over the digest string).
 */
export function sealEvent(identity, fields, { ts = Date.now() } = {}) {
  if (!identity?.id || !identity?.privateKey || !identity?.publicKey)
    throw new Error("signing identity required");
  if (!fields?.type) throw new Error("event type required");
  const unsigned = {
    v: 1,
    ...fields,
    actor: fields.actor ?? identity.id,
    ts: fields.ts ?? ts,
    parents: Array.isArray(fields.parents) ? [...new Set(fields.parents.map(String).filter(Boolean))] : [],
  };
  const id = sha256Hex(canonicalJson(unsigned));
  const sig = signText(identity.privateKey, id);
  return { ...unsigned, id, sig };
}

/** Seal an admin-quorum event carrying one signature per signer identity. */
export function sealMultisigEvent(signers, fields, { ts = Date.now() } = {}) {
  const list = (Array.isArray(signers) ? signers : []).filter(Boolean);
  if (!list.length) throw new Error("at least one signer required");
  if (!fields?.type) throw new Error("event type required");
  const unsigned = {
    v: 1,
    ...fields,
    actor: fields.actor ?? list[0].id,
    ts: fields.ts ?? ts,
    parents: Array.isArray(fields.parents) ? [...new Set(fields.parents.map(String).filter(Boolean))] : [],
  };
  const id = sha256Hex(canonicalJson(unsigned));
  const signatures = list.map((signer) => ({
    actor: signer.id,
    sig: signText(signer.privateKey, id),
  }));
  return { ...unsigned, id, signatures };
}

export function verifyEventStructure(event) {
  if (!event || typeof event !== "object") return false;
  if (event.v !== 1 || typeof event.type !== "string" || !event.type) return false;
  if (typeof event.id !== "string" || event.id.length !== 64) return false;
  if (event.id !== eventDigest(event)) return false;
  return true;
}

/** Verify a single-signature event against the actor's public key. */
export function verifyEvent(event, publicKeyPem) {
  if (!verifyEventStructure(event)) return false;
  if (typeof event.sig !== "string" || Array.isArray(event.signatures)) return false;
  return verifyText(publicKeyPem, event.id, event.sig);
}

/** Verify every signature in a multi-signature event; returns signer ids. */
export function verifyMultisigEvent(event, keyResolver) {
  if (!verifyEventStructure(event)) return null;
  if (!Array.isArray(event.signatures) || !event.signatures.length) return null;
  const signers = [];
  for (const item of event.signatures) {
    if (!item?.actor || typeof item.sig !== "string") return null;
    const publicKey = typeof keyResolver === "function" ? keyResolver(item.actor) : keyResolver?.[item.actor];
    if (!publicKey || !verifyText(publicKey, event.id, item.sig)) return null;
    if (!signers.includes(item.actor)) signers.push(item.actor);
  }
  return signers;
}

/** Deterministic tie-break ordering for events without a causal relation. */
export function compareEvents(a, b) {
  const la = Number(a?.lamport ?? 0);
  const lb = Number(b?.lamport ?? 0);
  if (la !== lb) return la - lb;
  const ta = Number(a?.ts ?? 0);
  const tb = Number(b?.ts ?? 0);
  if (ta !== tb) return ta - tb;
  return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
}
