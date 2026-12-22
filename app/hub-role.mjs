// P1 hub-role configuration, identity, state and request-signing helpers.
// Hub is a communication-only role: no runtime, gateway, turn, workspace or
// execution data is created or started when AGENT_IM_ROLE=hub.

import { chmodSync, existsSync, readFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import { verifyDirectorySnapshot } from "../engine/src/decentralized/directory.mjs";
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
    parentHubId: envTrim(env, "AGENT_IM_HUB_PARENT_ID") || null,
    parentPublicKey: envTrim(env, "AGENT_IM_HUB_PARENT_PUBLIC_KEY") || null,
    parentInviteId: envTrim(env, "AGENT_IM_HUB_ATTACH_INVITE_ID") || null,
    parentInviteCode: envTrim(env, "AGENT_IM_HUB_ATTACH_INVITE_CODE") || null,
    attachInviteId: envTrim(env, "AGENT_IM_HUB_ATTACH_INVITE_ID") || null,
    attachInviteCode: envTrim(env, "AGENT_IM_HUB_ATTACH_INVITE_CODE") || null,
    anchorMode: ["checkpoint", "mesh", "both", "none"].includes(envTrim(env, "AGENT_IM_HUB_ANCHOR_MODE"))
      ? envTrim(env, "AGENT_IM_HUB_ANCHOR_MODE")
      : "both",
    checkpointMaxAgeMs: Math.max(1000, Number(env.AGENT_IM_HUB_CHECKPOINT_MAX_AGE_MS) || 24 * 60 * 60 * 1000),
    headGossipMaxAgeMs: Math.max(1000, Number(env.AGENT_IM_HUB_HEAD_GOSSIP_MAX_AGE_MS) || 5 * 60 * 1000),
    anchorStaleAfterMs: Math.max(1000, Number(env.AGENT_IM_HUB_ANCHOR_STALE_AFTER_MS) || 24 * 60 * 60 * 1000),
    anchorDegradeAfterMs: Math.max(
      1000,
      Number(env.AGENT_IM_HUB_ANCHOR_DEGRADE_AFTER_MS) || 72 * 60 * 60 * 1000,
    ),
    presenceTtlMs: Math.max(1000, Number(env.AGENT_IM_HUB_PRESENCE_TTL_MS) || 30_000),
    relayPort: env.AGENT_IM_HUB_RELAY_PORT ? Number(env.AGENT_IM_HUB_RELAY_PORT) : null,
    fedGatewayPort: env.AGENT_IM_FED_GATEWAY_PORT ? Number(env.AGENT_IM_FED_GATEWAY_PORT) : null,
    maxQueueEvents: Math.max(1, Number(env.AGENT_IM_HUB_MAX_EVENTS) || HUB_MAX_EVENTS),
    rateLimitPerMinute: Math.max(1, Number(env.AGENT_IM_HUB_RATE_PER_MINUTE) || 600),
    directoryStaleAfterMs: Math.max(1000, Number(env.AGENT_IM_HUB_DIRECTORY_STALE_MS) || 30 * 60_000),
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
  constructor({
    filePath,
    hubId,
    orgId,
    epoch,
    now = Date.now,
    maxEvents = HUB_MAX_EVENTS,
    presenceTtlMs = 30_000,
  }) {
    this.filePath = filePath;
    this.now = now;
    this.maxEvents = maxEvents;
    this.presenceTtlMs = presenceTtlMs;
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
        attachRequests: {},
        directories: {},
        taskMeta: {},
        anchors: {},
        parentQueue: [],
        parentCursor: 0,
        parentInbox: [],
        orgLedger: {},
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
      attachRequests: { ...(raw.attachRequests ?? {}) },
      directories: { ...(raw.directories ?? {}) },
      taskMeta: { ...(raw.taskMeta ?? {}) },
      anchors: { ...(raw.anchors ?? {}) },
      parentQueue: Array.isArray(raw.parentQueue) ? [...raw.parentQueue] : [],
      parentCursor: Number(raw.parentCursor) || 0,
      parentInbox: Array.isArray(raw.parentInbox) ? [...raw.parentInbox] : [],
      orgLedger: { ...(raw.orgLedger ?? {}) },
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
    inviteePublicKey = null,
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
      inviteePublicKey: inviteePublicKey ?? null,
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

  attachHost({ invite, host, attachId = null, paramsDigest = null }) {
    const inviteRow = invite ? this.state.invites[invite.inviteId] : null;
    if (inviteRow) {
      inviteRow.usedAt = this.now();
      inviteRow.usedByHostId = host.hostId;
    }
    const now = this.now();
    const record = {
      ackedHubSeq: 0,
      kind: "edge",
      ...host,
      status: host.status ?? "active",
      attachedAt: host.attachedAt ?? now,
      updatedAt: now,
      lastSeenAt: host.lastSeenAt ?? null,
    };
    this.state.hosts[record.hostId] = record;
    if (attachId) {
      this.state.attachRequests[attachId] = {
        attachId,
        paramsDigest,
        hostId: record.hostId,
        createdAt: now,
        status: record.status,
        mode: record.mode ?? "S",
      };
    }
    this.save();
    return record;
  }

  findAttach(attachId) {
    return attachId ? (this.state.attachRequests?.[attachId] ?? null) : null;
  }

  recordAttachRequest(attachId, record) {
    if (!attachId) return null;
    this.state.attachRequests[attachId] = { ...record, attachId };
    this.save();
    return this.state.attachRequests[attachId];
  }

  revokeHost(hostId, reason = "removed") {
    const host = this.state.hosts[hostId];
    if (!host) return null;
    host.status = "removed";
    host.revokedAt = this.now();
    host.revokedReason = String(reason ?? "removed").slice(0, 120);
    delete this.state.anchors?.[hostId];
    for (const key of Object.keys(this.state.directories ?? {})) {
      const entry = this.state.directories[key];
      if (entry?.hostId === hostId) delete this.state.directories[key];
    }
    this.save();
    return host;
  }

  updateHostAck(hostId, hubSeq) {
    const host = this.state.hosts[hostId];
    if (!host) return null;
    const seq = Number(hubSeq);
    if (!Number.isInteger(seq) || seq < 0) return null;
    host.ackedHubSeq = Math.max(Number(host.ackedHubSeq ?? 0), Math.min(seq, this.state.hubSeq));
    host.ackedAt = this.now();
    this.save();
    return host;
  }

  queueDepth(hostId) {
    const host = this.state.hosts[hostId];
    const ack = Number(host?.ackedHubSeq ?? 0);
    const rows = (this.state.events[this.state.orgId] ?? []).filter(
      (row) => row.seq > ack && row.originHostId !== hostId,
    );
    const bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row.payload ?? {})), 0);
    return { ackedHubSeq: ack, pending: rows.length, bytes };
  }

  touchHost(hostId) {
    const host = this.state.hosts[hostId];
    if (!host) return null;
    host.lastSeenAt = this.now();
    this.save();
    return host;
  }

  #applyTaskMeta(event, hostId) {
    if (!event || typeof event.type !== "string" || !event.type.startsWith("task.")) return { ok: true };
    const type = event.type;
    const data = event.data ?? {};
    const taskId =
      type === "task.created"
        ? String(data.taskId ?? event.id)
        : String(data.taskId ?? data.parentId ?? event.id);
    const authorityHost = String(event.authorityHost ?? event.actor ?? hostId);
    const epoch = Number(event.authorityEpoch ?? 0) || 0;
    const seq = Number(event.seq ?? event.lamport ?? 0) || 0;
    const meta = this.state.taskMeta[taskId] ?? {
      authorityHost,
      authorityEpoch: epoch,
      maxSeq: 0,
      seqs: {},
      eventIds: [],
      pending: [],
    };
    if (meta.authorityHost !== authorityHost) {
      if (epoch <= Number(meta.authorityEpoch ?? 0)) return { ok: false, code: "stale_authority" };
      meta.authorityHost = authorityHost;
      meta.authorityEpoch = epoch;
      meta.maxSeq = 0;
      meta.seqs = {};
      meta.pending = [];
    }
    if (epoch < Number(meta.authorityEpoch ?? 0)) return { ok: false, code: "stale_authority" };
    if (seq > 0) {
      const existingId = meta.seqs?.[String(seq)];
      if (existingId && existingId !== event.id) {
        return { ok: false, code: "authority_conflict" };
      }
      meta.seqs = meta.seqs ?? {};
      meta.seqs[String(seq)] = event.id;
      if (seq > Number(meta.maxSeq ?? 0)) meta.maxSeq = seq;
      if (seq < Number(meta.maxSeq ?? 0)) {
        if (!meta.pending.some((item) => item.id === event.id)) meta.pending.push({ id: event.id, seq });
        meta.pending.sort((a, b) => a.seq - b.seq);
      } else {
        meta.pending = (meta.pending ?? []).filter((item) => !meta.seqs[String(item.seq)]);
      }
    }
    meta.authorityEpoch = Math.max(Number(meta.authorityEpoch ?? 0), epoch);
    meta.eventIds = [...new Set([...(meta.eventIds ?? []), event.id])].slice(-500);
    this.state.taskMeta[taskId] = meta;
    return { ok: true };
  }

  pushEvents({ hostId, stream, events, forwarded = false }) {
    const accepted = [];
    const duplicates = [];
    const rejected = [];
    const quotaDropped = [];
    const orgId = this.state.orgId;
    const seen = (this.state.seen[orgId] ??= {});
    const rows = (this.state.events[orgId] ??= []);
    const priority = { ledger: 0, task: 1, room_intent: 2, directory: 3, presence: 4 };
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
      const eventPath = Array.isArray(event?.rotaryPath)
        ? event.rotaryPath
        : Array.isArray(event?.relayPath)
          ? event.relayPath
          : Array.isArray(event?.path)
            ? event.path
            : [];
      if (eventPath.includes(this.state.hubId)) {
        rejected.push({ id, code: "hub_loop_rejected" });
        continue;
      }
      if (eventPath.length > 3) {
        rejected.push({ id, code: "hop_limit_exceeded" });
        continue;
      }
      if (rows.length >= this.maxEvents) {
        const prio = priority[stream] ?? 2;
        if (prio >= 3) {
          rejected.push({ id, code: "queue_full_low_priority" });
          quotaDropped.push({ id, stream, code: "queue_full_low_priority" });
        } else {
          rejected.push({ id, code: "queue_full" });
        }
        continue;
      }
      if (stream === "task") {
        const taskResult = this.#applyTaskMeta(event, hostId);
        if (!taskResult.ok) {
          rejected.push({ id, code: taskResult.code });
          continue;
        }
      }
      this.state.hubSeq += 1;
      const seq = this.state.hubSeq;
      const record = {
        id,
        stream,
        hostId,
        originHostId: event?.originHostId ?? hostId,
        seq,
        receivedAt: this.now(),
        receivedByHubId: this.state.hubId,
        path: [...eventPath, this.state.hubId],
        ...(forwarded ? { viaParent: true } : {}),
        payload: event,
      };
      rows.push(record);
      seen[id] = seq;
      accepted.push(id);
      this.state.headHash = sha256Hex(canonicalJson({ prev: this.state.headHash, hubSeq: seq, eventId: id }));
      this.state.heads[seq] = this.state.headHash;
      if (!forwarded && !event?.viaParent) {
        this.state.parentQueue.push({
          id,
          stream,
          seq,
          event: { ...event, relayPath: [...eventPath, this.state.hubId] },
        });
        this.state.parentQueue = this.state.parentQueue.slice(-20_000);
      }
    }
    if (accepted.length || quotaDropped.length) this.save();
    return { accepted, duplicates, rejected, quotaDropped };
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

  pullEvents({
    sinceHubSeq = null,
    knownHead = null,
    streams = null,
    limit = null,
    limitBytes = null,
    includeSnapshot = false,
  } = {}) {
    const known = this.validateKnownHead(knownHead);
    if (!known.ok) return known;
    let start = Number.isInteger(sinceHubSeq) ? sinceHubSeq : 0;
    if (known.hubSeq !== undefined) start = Math.max(start, known.hubSeq);
    if (!Number.isInteger(start) || start < 0) {
      return { ok: false, code: "invalid_cursor" };
    }
    if (start > this.state.hubSeq) return { ok: false, code: "hub_head_mismatch" };
    const rows = this.state.events[this.state.orgId] ?? [];
    const streamSet = Array.isArray(streams) && streams.length ? new Set(streams) : null;
    let filtered = rows.filter((row) => row.seq > start && (!streamSet || streamSet.has(row.stream)));
    if (includeSnapshot) {
      filtered = rows.filter((row) => !streamSet || streamSet.has(row.stream));
    }
    const maxLimit =
      limit === null || limit === undefined
        ? null
        : Math.max(1, Math.min(5000, Math.trunc(Number(limit) || 0)));
    const byteLimit =
      limitBytes === null || limitBytes === undefined
        ? null
        : Math.max(256, Math.trunc(Number(limitBytes) || 0));
    let selected = [];
    let usedBytes = 0;
    let truncated = false;
    for (const row of filtered) {
      if (maxLimit !== null && selected.length >= maxLimit) {
        truncated = true;
        break;
      }
      const size = Buffer.byteLength(JSON.stringify(row));
      if (byteLimit !== null && selected.length > 0 && usedBytes + size > byteLimit) {
        truncated = true;
        break;
      }
      selected.push(row);
      usedBytes += size;
    }
    const cursor = selected.length ? selected[selected.length - 1].seq : start;
    const more =
      truncated || (rows.length > 0 && cursor < this.state.hubSeq && selected.length < filtered.length);
    return {
      ok: true,
      events: selected,
      cursor,
      more,
      total: filtered.length,
      hubSeq: this.state.hubSeq,
    };
  }

  applyDirectorySnapshot({ hostId, snapshot, orgState }) {
    if (!snapshot || typeof snapshot !== "object") return { ok: false, error: "invalid snapshot" };
    if (snapshot.orgId && snapshot.orgId !== this.state.orgId) return { ok: false, error: "org mismatch" };
    if (snapshot.hostId !== hostId) return { ok: false, error: "host mismatch" };
    const host = this.state.hosts[hostId];
    const orgHost = orgState?.hosts?.[hostId] ?? null;
    const active = (host && host.status === "active") || orgHost?.status === "active";
    if (!active) return { ok: false, error: "host not active" };
    const publicKey = orgHost?.publicKey ?? host?.publicKey;
    if (!verifyDirectorySnapshot(snapshot, publicKey)) return { ok: false, error: "invalid signature" };
    if ((snapshot.agents ?? []).some((card) => card?.visibility === "private")) {
      return { ok: false, error: "private agent card rejected" };
    }
    const key = `${this.state.orgId}|${hostId}`;
    const existing = this.state.directories[key];
    if (
      existing &&
      (Number(snapshot.seq) < Number(existing.seq) ||
        (Number(snapshot.seq) === Number(existing.seq) &&
          Number(snapshot.updatedAt) < Number(existing.updatedAt)))
    ) {
      return { ok: false, error: "stale snapshot" };
    }
    this.state.directories[key] = {
      orgId: this.state.orgId,
      hostId,
      seq: Number(snapshot.seq) || 1,
      updatedAt: Number(snapshot.updatedAt) || 0,
      snapshot: {
        ...snapshot,
        agents: (snapshot.agents ?? []).filter((card) => card?.visibility !== "private"),
      },
    };
    this.save();
    return { ok: true };
  }

  directorySnapshots({ staleAfterMs = 30 * 60_000, orgState = null } = {}) {
    const now = this.now();
    const out = [];
    for (const entry of Object.values(this.state.directories ?? {})) {
      const host = this.state.hosts[entry.hostId];
      const active =
        (host && host.status === "active") || orgState?.hosts?.[entry.hostId]?.status === "active";
      if (!active) continue;
      out.push({
        ...entry.snapshot,
        stale: now - Number(entry.updatedAt ?? 0) > staleAfterMs,
        cachedAt: entry.updatedAt,
      });
    }
    return out;
  }

  recordAnchorObservation({ observerHostId, hubId, epoch, hubSeq, headHash, ts = null }) {
    if (hubId !== this.state.hubId) return { ok: false, code: "hub_mismatch" };
    if (Number(epoch) !== Number(this.state.epoch)) return { ok: false, code: "hub_epoch_stale" };
    const seq = Number(hubSeq);
    if (!Number.isInteger(seq) || seq < 0) return { ok: false, code: "invalid_hub_seq" };
    const normalizedHash = String(headHash ?? "")
      .trim()
      .toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalizedHash)) return { ok: false, code: "invalid_head_hash" };
    if (seq <= this.state.hubSeq) {
      const expected = this.state.heads[String(seq)];
      if (!expected || expected !== normalizedHash) {
        return { ok: false, code: "hub_equivocation_detected" };
      }
    }
    this.state.anchors[observerHostId] = {
      observerHostId,
      hubId,
      epoch: Number(epoch),
      hubSeq: seq,
      headHash: normalizedHash,
      reportedAt: ts ?? this.now(),
    };
    this.save();
    return { ok: true };
  }

  anchorObservations() {
    return Object.values(this.state.anchors ?? {});
  }

  nextParentQueueBatch(limit = 200) {
    return (this.state.parentQueue ?? []).slice(0, Math.max(1, limit));
  }

  ackParentQueue(ids = []) {
    const drop = new Set(ids);
    if (!drop.size) return 0;
    const before = this.state.parentQueue.length;
    this.state.parentQueue = this.state.parentQueue.filter((item) => !drop.has(item.id));
    this.save();
    return before - this.state.parentQueue.length;
  }

  ingestParentEvents(events = []) {
    // Append events pulled from the parent hub into this hub's log without
    // re-queuing them upward. Dedupe preserves event ids and signatures.
    const accepted = [];
    const duplicates = [];
    const rejected = [];
    const orgId = this.state.orgId;
    const seen = (this.state.seen[orgId] ??= {});
    const rows = (this.state.events[orgId] ??= []);
    for (const item of Array.isArray(events) ? events : []) {
      const id = String(item?.id ?? "").trim();
      if (!id) continue;
      if (seen[id]) {
        duplicates.push(id);
        continue;
      }
      const incomingPath = Array.isArray(item?.path)
        ? item.path
        : Array.isArray(item?.payload?.relayPath)
          ? item.payload.relayPath
          : [];
      if (incomingPath.includes(this.state.hubId)) {
        rejected.push({ id, code: "hub_loop_rejected" });
        continue;
      }
      if (incomingPath.length > 3) {
        rejected.push({ id, code: "hop_limit_exceeded" });
        continue;
      }
      if (rows.length >= this.maxEvents) {
        rejected.push({ id, code: "queue_full" });
        continue;
      }
      this.state.hubSeq += 1;
      const seq = this.state.hubSeq;
      const payload = item.payload ?? item;
      rows.push({
        id,
        stream: item.stream ?? "ledger",
        hostId: item.hostId ?? item.originHostId ?? "parent",
        originHostId: item.originHostId ?? item.hostId ?? "parent",
        seq,
        receivedAt: this.now(),
        receivedByHubId: this.state.hubId,
        viaParent: true,
        path: Array.isArray(item.path) ? item.path : [],
        payload,
      });
      seen[id] = seq;
      accepted.push(id);
      this.state.headHash = sha256Hex(canonicalJson({ prev: this.state.headHash, hubSeq: seq, eventId: id }));
      this.state.heads[seq] = this.state.headHash;
    }
    if (accepted.length) this.save();
    return { accepted, duplicates, rejected };
  }

  presence() {
    const now = this.now();
    return Object.values(this.state.hosts)
      .filter((host) => host.status === "active")
      .map((host) => ({
        hostId: host.hostId,
        orgId: host.orgId,
        serverName: host.serverName,
        mode: host.mode ?? null,
        kind: host.kind ?? "edge",
        online: Boolean(host.lastSeenAt && now - Number(host.lastSeenAt) <= this.presenceTtlMs),
        lastSeenAt: host.lastSeenAt ?? null,
      }));
  }
}
