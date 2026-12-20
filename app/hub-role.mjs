// P1 hub-role configuration, identity, state and request-signing helpers.
// Hub is a communication-only role: no runtime, gateway, turn, workspace or
// execution data is created or started when AGENT_IM_ROLE=hub.

import { chmodSync, existsSync, readFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import {
  canonicalJson,
  createIdentity,
  identityFromKeys,
  idForKey,
  sha256Hex,
  signText,
  verifyText,
} from "../engine/src/decentralized/crypto.mjs";

export const AGENT_IM_ROLES = ["mesh", "edge", "hub"];
export const HUB_REQUEST_WINDOW_MS = 10 * 60 * 1000;
export const HUB_DEFAULT_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
export const HUB_MAX_INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const HUB_MAX_EVENTS = 1000;
export const HUB_HEADER_NAMES = {
  host: "x-agentim-host",
  ts: "x-agentim-ts",
  nonce: "x-agentim-nonce",
  sig: "x-agentim-sig",
};

export function parseAgentImRole(raw = process.env.AGENT_IM_ROLE) {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value) return "mesh";
  if (!AGENT_IM_ROLES.includes(value)) {
    throw Object.assign(new Error(`invalid AGENT_IM_ROLE (expected mesh|edge|hub): ${raw}`), {
      code: "invalid_agent_im_role",
      status: 400,
    });
  }
  return value;
}

export function isAuthDisabled(env = process.env) {
  return /^(0|false|off|disabled)$/i.test(String(env.AGENT_IM_AUTH ?? "").trim());
}

function envTrim(env, name) {
  return String(env?.[name] ?? "").trim();
}

export function hubConfigFromEnv(env = process.env, { port = 8790, hostName = "127.0.0.1" } = {}) {
  const role = parseAgentImRole(env.AGENT_IM_ROLE);
  const hubIdRaw = envTrim(env, "AGENT_IM_HUB_ID");
  const orgId = envTrim(env, "AGENT_IM_ORG_ID") || "default";
  const epochRaw = envTrim(env, "AGENT_IM_HUB_EPOCH");
  const epoch = epochRaw ? Number(epochRaw) : 1;
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw Object.assign(new Error(`invalid AGENT_IM_HUB_EPOCH: ${epochRaw}`), {
      code: "invalid_hub_epoch",
      status: 400,
    });
  }
  const serverName = validateServerName(envTrim(env, "AGENT_IM_HUB_SERVER_NAME") || "hub.local");
  if (!serverName) {
    throw Object.assign(new Error("invalid AGENT_IM_HUB_SERVER_NAME"), {
      code: "invalid_hub_server_name",
      status: 400,
    });
  }
  const listen = envTrim(env, "AGENT_IM_HUB_LISTEN") || `${hostName}:${port}`;
  const endpoint = envTrim(env, "AGENT_IM_HUB_ENDPOINT") || `http://${hostName}:${port}`;
  return {
    role,
    hubId: hubIdRaw || null,
    orgId,
    epoch,
    parent: envTrim(env, "AGENT_IM_HUB_PARENT") || null,
    serverName,
    listen,
    endpoint,
    homeserver: envTrim(env, "AGENT_IM_HUB_HOMESERVER") || null,
    certFingerprint: normalizeCertFingerprint(envTrim(env, "AGENT_IM_HUB_CERT_FINGERPRINT")),
    adminToken: envTrim(env, "AGENT_IM_HUB_ADMIN_TOKEN") || null,
  };
}

export function normalizeCertFingerprint(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 200) return null;
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return null;
  }
  return raw.replace(/:/g, "").toLowerCase();
}

export function validateServerName(value) {
  let raw = String(value ?? "")
    .trim()
    .toLowerCase();
  if (raw.endsWith(".")) raw = raw.slice(0, -1);
  if (!/^[a-z0-9.-]{1,253}$/.test(raw)) return null;
  if (raw.startsWith(".") || raw.endsWith(".") || raw.includes("..")) return null;
  return raw;
}

export function validateHostId(value) {
  const raw = String(value ?? "").trim();
  return /^[A-Za-z0-9._:-]{1,128}$/.test(raw) ? raw : null;
}

export function validateInviteId(value) {
  const raw = String(value ?? "").trim();
  return /^[A-Za-z0-9._:-]{1,128}$/.test(raw) ? raw : null;
}

export function validateInviteCode(value) {
  const raw = String(value ?? "").trim();
  return /^[A-Za-z0-9._~-]{8,256}$/.test(raw) ? raw : null;
}

export function hubInviteCodeHash({ orgId, inviteId, code }) {
  return sha256Hex(canonicalJson([String(orgId), String(inviteId), String(code)]));
}

export function inviteCodeMatches(expectedHash, { orgId, inviteId, code }) {
  const actual = hubInviteCodeHash({ orgId, inviteId, code });
  const a = Buffer.from(String(expectedHash ?? ""), "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function hubRequestSignature(method, path, ts, nonce, bodyText, hostId = "") {
  return `${String(method).toUpperCase()}\n${String(hostId)}\n${String(path)}\n${String(ts)}\n${String(nonce)}\n${sha256Hex(String(bodyText ?? ""))}`;
}

export function hubSignedHeaders({
  identity,
  method,
  path,
  bodyText = "",
  now = Date.now(),
  nonce = randomBytes(12).toString("hex"),
}) {
  if (!identity?.id || !identity?.privateKey) throw new Error("host identity required");
  const ts = String(now);
  const sig = signText(
    identity.privateKey,
    hubRequestSignature(method, path, ts, nonce, bodyText, identity.id),
  );
  return {
    "X-AgentIM-Host": identity.id,
    "X-AgentIM-Ts": ts,
    "X-AgentIM-Nonce": nonce,
    "X-AgentIM-Sig": sig,
  };
}

export function verifyHubSignature({ publicKey, hostId, method, path, ts, nonce, sig, bodyText }) {
  try {
    return verifyText(publicKey, hubRequestSignature(method, path, ts, nonce, bodyText, hostId), sig);
  } catch {
    return false;
  }
}

export function hostIdForPublicKey(publicKey) {
  try {
    return idForKey(String(publicKey ?? ""), "host");
  } catch {
    return null;
  }
}

export function hubHeadPayload(head) {
  return canonicalJson({
    hubId: head.hubId,
    epoch: head.epoch,
    hubSeq: head.hubSeq,
    headHash: head.headHash,
  });
}

export function hubHeadView(state, identity) {
  const core = {
    hubId: state.hubId,
    epoch: state.epoch,
    hubSeq: state.hubSeq,
    headHash: state.headHash,
  };
  return {
    ...core,
    frontSig: signText(identity.privateKey, hubHeadPayload(core)),
  };
}

export function verifyHubHead(publicKey, head) {
  if (!head?.frontSig) return false;
  return verifyText(publicKey, hubHeadPayload(head), head.frontSig);
}

export function loadOrCreateHubIdentity({ dataDir, name = "" }) {
  const path = join(dataDir, "hub-identity.json");
  if (existsSync(path)) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      throw Object.assign(new Error(`hub identity file is unreadable: ${err.message}`), {
        code: "hub_identity_invalid",
        status: 500,
      });
    }
    try {
      return identityFromKeys(raw.privateKey, raw.publicKey, {
        kind: raw.kind ?? "hub",
        name: raw.name ?? name,
      });
    } catch (err) {
      throw Object.assign(new Error(`hub identity file is invalid: ${err.message}`), {
        code: "hub_identity_invalid",
        status: 500,
      });
    }
  }
  const identity = createIdentity("hub", { name });
  writeFileAtomic(
    path,
    JSON.stringify(
      {
        version: 1,
        id: identity.id,
        kind: identity.kind,
        name: identity.name,
        publicKey: identity.publicKey,
        privateKey: identity.privateKey,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows ACLs may not expose POSIX modes; best effort.
  }
  return identity;
}

export class HubStateStore {
  constructor({ filePath, hubId, orgId, epoch, now = Date.now, maxEvents = HUB_MAX_EVENTS }) {
    this.filePath = filePath;
    this.now = now;
    this.maxEvents = maxEvents;
    this.state = this.#load({ hubId, orgId, epoch });
  }

  get hubId() {
    return this.state.hubId;
  }

  get orgId() {
    return this.state.orgId;
  }

  get epoch() {
    return this.state.epoch;
  }

  get hubSeq() {
    return this.state.hubSeq;
  }

  get headHash() {
    return this.state.headHash;
  }

  get createdAt() {
    return this.state.createdAt;
  }

  #genesisHead({ hubId, orgId, epoch }) {
    return sha256Hex(canonicalJson({ genesis: true, hubId, orgId, epoch }));
  }

  #load({ hubId, orgId, epoch }) {
    let raw = null;
    if (existsSync(this.filePath)) {
      try {
        raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      } catch (err) {
        throw Object.assign(new Error(`hub state file is unreadable: ${err.message}`), {
          code: "hub_state_invalid",
          status: 500,
        });
      }
    }
    if (!raw) {
      const headHash = this.#genesisHead({ hubId, orgId, epoch });
      return {
        version: 1,
        hubId,
        orgId,
        epoch,
        hubSeq: 0,
        headHash,
        heads: { 0: headHash },
        invites: {},
        hosts: {},
        events: {},
        seen: {},
        nonces: {},
        createdAt: new Date(this.now()).toISOString(),
      };
    }
    if (raw.version !== 1) {
      throw Object.assign(new Error(`unsupported hub state version: ${raw.version}`), {
        code: "hub_state_invalid",
        status: 500,
      });
    }
    if (raw.hubId !== hubId) {
      throw Object.assign(new Error("hub state hubId does not match AGENT_IM_HUB_ID"), {
        code: "hub_state_mismatch",
        status: 500,
      });
    }
    if (raw.orgId !== orgId) {
      throw Object.assign(new Error("hub state orgId does not match AGENT_IM_ORG_ID"), {
        code: "hub_state_mismatch",
        status: 500,
      });
    }
    const state = {
      version: 1,
      hubId: raw.hubId,
      orgId: raw.orgId,
      epoch: Math.max(Number(raw.epoch) || 1, epoch),
      hubSeq: Number(raw.hubSeq) || 0,
      headHash: String(raw.headHash ?? ""),
      heads: { ...(raw.heads ?? {}) },
      invites: { ...(raw.invites ?? {}) },
      hosts: { ...(raw.hosts ?? {}) },
      events: { ...(raw.events ?? {}) },
      seen: { ...(raw.seen ?? {}) },
      nonces: { ...(raw.nonces ?? {}) },
      createdAt: raw.createdAt ?? new Date(this.now()).toISOString(),
    };
    if (!state.headHash) state.headHash = this.#genesisHead(state);
    if (state.heads[0] === undefined) state.heads[0] = state.headHash;
    return state;
  }

  save() {
    writeFileAtomic(this.filePath, JSON.stringify(this.state, null, 2) + "\n");
  }

  pruneNonces() {
    const now = this.now();
    let changed = false;
    for (const [key, expiresAt] of Object.entries(this.state.nonces ?? {})) {
      if (Number(expiresAt) <= now) {
        delete this.state.nonces[key];
        changed = true;
      }
    }
    return changed;
  }

  consumeNonce(key) {
    this.pruneNonces();
    if (this.state.nonces[key]) return false;
    this.state.nonces[key] = this.now() + 11 * 60 * 1000;
    this.save();
    return true;
  }

  createInvite({
    inviteId,
    orgId,
    codeHash,
    expiresAt,
    createdBy = "admin",
    certFingerprint = null,
    serverName = null,
  }) {
    if (this.state.invites[inviteId]) return null;
    const invite = {
      inviteId,
      orgId,
      hubId: this.state.hubId,
      codeHash,
      expiresAt,
      createdAt: this.now(),
      createdBy,
      usedAt: null,
      usedByHostId: null,
      certFingerprint,
      serverName,
    };
    this.state.invites[inviteId] = invite;
    this.save();
    return invite;
  }

  hostById(hostId) {
    return this.state.hosts[hostId] ?? null;
  }

  serverNameOwner(serverName, exceptHostId = null) {
    for (const host of Object.values(this.state.hosts)) {
      if (host.serverName === serverName && host.hostId !== exceptHostId) return host;
    }
    return null;
  }

  attachHost({ invite, host }) {
    const inviteRow = this.state.invites[invite.inviteId];
    inviteRow.usedAt = this.now();
    inviteRow.usedByHostId = host.hostId;
    this.state.hosts[host.hostId] = host;
    this.save();
  }

  touchHost(hostId) {
    const host = this.state.hosts[hostId];
    if (!host) return null;
    host.lastSeenAt = this.now();
    this.save();
    return host;
  }

  pushEvents({ hostId, stream, events }) {
    const accepted = [];
    const duplicates = [];
    const rejected = [];
    const orgId = this.state.orgId;
    const seen = (this.state.seen[orgId] ??= {});
    const rows = (this.state.events[orgId] ??= []);
    for (const event of events) {
      const id = String(event?.id ?? "").trim();
      if (!id || id.length > 200) {
        rejected.push({ id: id || null, code: "invalid_event" });
        continue;
      }
      if (seen[id]) {
        duplicates.push(id);
        continue;
      }
      if (rows.length >= this.maxEvents) {
        rejected.push({ id, code: "queue_full" });
        continue;
      }
      this.state.hubSeq += 1;
      const seq = this.state.hubSeq;
      const record = {
        id,
        stream,
        hostId,
        seq,
        receivedAt: this.now(),
        payload: event,
      };
      rows.push(record);
      seen[id] = seq;
      accepted.push(id);
      this.state.headHash = sha256Hex(canonicalJson({ prev: this.state.headHash, hubSeq: seq, eventId: id }));
      this.state.heads[seq] = this.state.headHash;
    }
    if (accepted.length) this.save();
    return { accepted, duplicates, rejected };
  }

  validateKnownHead(knownHead) {
    if (!knownHead || typeof knownHead !== "object") return { ok: true };
    if (knownHead.hubId !== this.state.hubId) {
      return { ok: false, code: "hub_head_mismatch" };
    }
    if (Number(knownHead.epoch) !== Number(this.state.epoch)) {
      return { ok: false, code: "hub_head_mismatch" };
    }
    const knownSeq = Number(knownHead.hubSeq);
    if (!Number.isInteger(knownSeq) || knownSeq < 0 || knownSeq > this.state.hubSeq) {
      return { ok: false, code: "hub_head_mismatch" };
    }
    const expected = this.state.heads[String(knownSeq)];
    if (!expected || expected !== knownHead.headHash) {
      return { ok: false, code: "hub_head_mismatch" };
    }
    return { ok: true, hubSeq: knownSeq };
  }

  pullEvents({ sinceHubSeq = null, knownHead = null } = {}) {
    const known = this.validateKnownHead(knownHead);
    if (!known.ok) return known;
    let start = Number.isInteger(sinceHubSeq) ? sinceHubSeq : 0;
    if (known.hubSeq !== undefined) start = Math.max(start, known.hubSeq);
    if (!Number.isInteger(start) || start < 0) {
      return { ok: false, code: "invalid_cursor" };
    }
    if (start > this.state.hubSeq) return { ok: false, code: "hub_head_mismatch" };
    const rows = this.state.events[this.state.orgId] ?? [];
    const events = rows.filter((row) => row.seq > start);
    return { ok: true, events, cursor: this.state.hubSeq };
  }

  presence() {
    const now = this.now();
    return Object.values(this.state.hosts)
      .filter((host) => host.status !== "revoked")
      .map((host) => ({
        hostId: host.hostId,
        orgId: host.orgId,
        serverName: host.serverName,
        mode: host.mode ?? null,
        online: Boolean(host.lastSeenAt && now - Number(host.lastSeenAt) <= 120_000),
        lastSeenAt: host.lastSeenAt ?? null,
      }));
  }
}
