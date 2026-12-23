// Decentralized host runtime (V1 foundation).
//
// One installation = one host with its own host key, optional master identity,
// per-org signed ledgers, per-room event DAGs, task DAGs, signed directory
// snapshots and LAN peer sync over HTTP. All state is derived locally from
// signed events; no central server is required.

import http from "node:http";
import https from "node:https";
import { EventEmitter } from "node:events";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "../../engine/src/atomic-write.mjs";
import {
  canonicalJson,
  createIdentity,
  idForKey,
  publicIdentity,
  sha256Hex,
  signText,
  verifyIdentityKey,
  verifyText,
} from "../../engine/src/decentralized/crypto.mjs";
import {
  createAdminSetEvent,
  createBindHostEvent,
  createHostUpdateEvent,
  createDissolveEvent,
  createHostCert,
  createInviteEvent,
  createJoinEvent,
  createLeaveEvent,
  createMemberUpdateEvent,
  createOrgEvent,
  createOrgGenesis,
  createPolicyEvent,
  createRemoveHostEvent,
  createRemoveMemberEvent,
  inviteCodeHash,
  orgAdminThreshold,
  publicOrgState,
  reduceOrg,
} from "../../engine/src/decentralized/org-ledger.mjs";
import {
  createRoomDissolveEvent,
  createRoomGenesis,
  createRoomInviteEvent,
  createRoomJoinEvent,
  createRoomLeaveEvent,
  createRoomMessageEditEvent,
  createRoomMessageEvent,
  createRoomMessageRedactEvent,
  createRoomOwnerTransferEvent,
  createRoomReactionEvent,
  createRoomReceiptEvent,
  createRoomRemoveEvent,
  createRoomSettingsEvent,
  publicRoomState,
  reduceRoom,
} from "../../engine/src/decentralized/room-log.mjs";
import {
  createTaskAssignEvent,
  createTaskAuthorityTransferEvent,
  createTaskCancelEvent,
  createTaskClaimEvent,
  createTaskCompleteEvent,
  createTaskCreatedEvent,
  createTaskDecomposeEvent,
  createTaskReleaseEvent,
  createTaskRenewEvent,
  createTaskStatusEvent,
  createTaskUpdateEvent,
  createTaskVerifiedEvent,
  publicTaskState,
  reduceTasks,
} from "../../engine/src/decentralized/task-ledger.mjs";
import {
  DirectoryStore,
  signDirectorySnapshot,
  verifyDirectorySnapshot,
} from "../../engine/src/decentralized/directory.mjs";
import { NodeDiscovery } from "../../engine/src/node-discovery.mjs";
import { parseReplyAllDetailed } from "../../engine/src/reply.mjs";
import { createLocalRuntime } from "../../scripts/host-adapters.mjs";
import { lanInterfaces } from "../node-identity.mjs";
import { handleProductApi } from "./product-api.mjs";
import { handleLegacyApi } from "./legacy-api.mjs";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

function unsafePeerEndpoint(raw) {
  try {
    const url = new URL(String(raw ?? ""));
    if (!["http:", "https:"].includes(url.protocol)) return true;
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      host === "metadata.google.internal" ||
      host === "169.254.169.254" ||
      host.startsWith("169.254.") ||
      host === "100.100.100.200" ||
      host === "fd00:ec2::254" ||
      host.startsWith("fe80:")
    );
  } catch {
    return true;
  }
}
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function readJsonFile(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

// Corrupted state must fail closed instead of silently booting an empty host
// and overwriting the damaged file. The bad file is preserved for recovery.
function readStateFile(path) {
  if (!existsSync(path)) return null;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`failed to read state file ${path}: ${err.message}`, { cause: err });
  }
  let parsed;
  try {
    if (!text.trim()) throw new Error("empty state file");
    parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("state root must be an object");
    }
  } catch (err) {
    const backup = `${path}.corrupt-${Date.now()}`;
    try {
      renameSync(path, backup);
    } catch {
      // Keep the original path in the error message even if preservation fails.
    }
    throw new Error(`corrupted state file ${path} (${err.message}); preserved at ${backup}`, {
      cause: err,
    });
  }
  return parsed;
}

function encryptPrivateKey(privateKey, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(String(passphrase), salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(String(privateKey), "utf8"), cipher.final()]);
  return {
    v: 1,
    alg: "aes-256-gcm+scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

function decryptPrivateKey(enc, passphrase) {
  if (!passphrase) {
    throw new Error("encrypted identity key requires AGENT_IM_KEY_PASSPHRASE");
  }
  const salt = Buffer.from(enc.salt, "base64");
  const iv = Buffer.from(enc.iv, "base64");
  const key = scryptSync(String(passphrase), salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(Buffer.from(enc.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(enc.data, "base64")), decipher.final()]).toString("utf8");
}

function protectIdentity(identity, passphrase) {
  if (!passphrase || !identity?.privateKey) return identity;
  const { privateKey, ...rest } = identity;
  return { ...rest, privateKeyEncrypted: encryptPrivateKey(privateKey, passphrase) };
}

function unprotectIdentity(identity, passphrase) {
  if (!identity) return identity;
  if (!identity.privateKeyEncrypted) return identity;
  const { privateKeyEncrypted, ...rest } = identity;
  return { ...rest, privateKey: decryptPrivateKey(privateKeyEncrypted, passphrase) };
}

function writeIdentityFile(path, identity, passphrase = null) {
  writeFileAtomic(path, JSON.stringify(protectIdentity(identity, passphrase), null, 2) + "\n");
}

function readIdentityFile(path, passphrase = null) {
  if (!existsSync(path)) return null;
  const raw = readJsonFile(path);
  if (!raw) return null;
  return unprotectIdentity(raw, passphrase);
}

function errorResponse(res, status, message) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify({ error: String(message ?? "error") }));
}

function directorySnapshotId(snapshot) {
  return `dir:${snapshot?.orgId ?? ""}:${snapshot?.hostId ?? ""}:${sha256Hex(canonicalJson(snapshot ?? null))}`;
}

async function readRawBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error(`request body too large (max ${MAX_BODY_BYTES} bytes)`), { status: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req) {
  const text = (await readRawBody(req)).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}

function roomTenantId(events) {
  const genesis = events.find((event) => event.type === "room.genesis");
  if (!genesis) return null;
  return genesis.data?.tenantId ?? null;
}

function eventsArray(map) {
  return [...(map?.values?.() ?? [])];
}

const DISCOVERED_HOST_TTL_MS = 15_000;

function isLoopbackEndpoint(endpoint) {
  const raw = String(endpoint ?? "").trim();
  if (!raw) return true;
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host) return true;
    if (host === "localhost" || host.endsWith(".localhost")) return true;
    if (host === "::1" || host === "0.0.0.0" || host === "::") return true;
    if (host.startsWith("127.")) return true;
    return false;
  } catch {
    return true;
  }
}

function isDiscoverableHostPeer(peer, selfHostId = null) {
  if (!peer || typeof peer !== "object") return false;
  const nodeId = String(peer.nodeId ?? "").trim();
  if (!nodeId.startsWith("host_")) return false;
  if (selfHostId && nodeId === selfHostId) return false;
  const endpoints = [...new Set([...(Array.isArray(peer.endpoints) ? peer.endpoints : []), peer.endpoint])]
    .map((item) => String(item ?? "").trim())
    .filter(Boolean);
  return endpoints.some((endpoint) => !isLoopbackEndpoint(endpoint));
}

export class DecentralizedHost {
  constructor({
    dataDir = null,
    master = null,
    host = null,
    name = "",
    endpoint = "",
    endpoints = null,
    workspaceRoot = null,
    webDir = null,
    identityPassphrase = process.env.AGENT_IM_KEY_PASSPHRASE || null,
    tls = null,
    matrix = null,
    netExecHandler = null,
    apiToken = null,
    now = Date.now,
    fetchImpl = globalThis.fetch,
    syncChunkBytes = null,
  } = {}) {
    this.dataDir = dataDir;
    this.dir = dataDir ? join(dataDir, "decentralized") : null;
    this.name = String(name || host?.name || "agent-im-host");
    const matrixInput = matrix && typeof matrix === "object" ? matrix : {};
    this.matrix = {
      serverName: String(matrixInput.serverName ?? "")
        .trim()
        .toLowerCase(),
      port: Number(matrixInput.port) || 0,
      caCert: String(matrixInput.caCert ?? "").trim(),
      masterMatrixId: String(matrixInput.masterMatrixId ?? "").trim(),
      systemMatrixId: String(matrixInput.systemMatrixId ?? "").trim(),
    };
    this.endpoint = String(endpoint ?? "").replace(/\/+$/, "");
    this.endpoints =
      Array.isArray(endpoints) && endpoints.length
        ? [...new Set(endpoints.map((item) => String(item).replace(/\/+$/, "")).filter(Boolean))]
        : this.endpoint
          ? [this.endpoint]
          : [];
    this.workspaceRootDefault = workspaceRoot ?? (process.env.AGENT_IM_WORKSPACE_ROOT || null);
    this.workspaceRootSetting = null;
    this.workspaceRoot = this.workspaceRootDefault;
    this.webDir = webDir;
    this.identityPassphrase = identityPassphrase || null;
    this.tls = tls || null;
    this.httpRateBuckets = new Map();
    this.netExecHandler = typeof netExecHandler === "function" ? netExecHandler : null;
    this.netLiveHandler = null;
    this.apiToken = String(apiToken ?? "").trim() || null;
    this.now = now;
    this.fetchImpl = fetchImpl;
    // Incremental peer sync: per-peer acknowledged event IDs (own events the
    // peer has) and peer events received but not yet acknowledged to the peer.
    const configuredChunk = Number(syncChunkBytes ?? process.env.AGENT_IM_SYNC_CHUNK_BYTES);
    this.syncChunkBytes = Math.max(
      1024,
      Math.min(
        Number.isFinite(configuredChunk) && configuredChunk > 0 ? configuredChunk : 3 * 1024 * 1024,
        MAX_BODY_BYTES - 64 * 1024,
      ),
    );
    this.syncAcks = new Map();
    this.syncPendingAck = new Map();
    this.server = null;
    this.discovery = null;
    this.syncTimer = null;
    this.syncInFlight = false;
    this.meshSyncPaused = false;
    this.meshSyncPauseReason = null;
    this.closed = false;
    this.lastSync = null;
    this.discoveredPeers = new Map();
    this.agents = new Map();
    this.handledMessages = new Set();
    this.taskRetries = new Map();
    this.runtimes = new Map();
    this.events = new EventEmitter();
    this.events.setMaxListeners?.(200);
    this.activeTurns = new Map();
    this.approvals = new Map();
    this.guestGrants = new Map();
    this.guestSessions = new Map();
    this.guestChallenges = new Map();
    this.incomingInvitations = new Map();
    this.pendingAdminChanges = new Map();
    this.rateEvents = new Map();
    this.requestNonces = new Map();
    this.#loadRequestNonces();
    this.blobs = new Map();
    this.auditLog = [];

    this.orgEvents = new Map(); // orgId -> Map<eventId, event>
    this.roomEvents = new Map(); // roomId -> Map<eventId, event>
    this.taskEvents = new Map(); // roomId -> Map<eventId, event>
    this.directories = new Map(); // orgId -> DirectoryStore
    this.directorySnapshots = new Map(); // `${orgId}|${hostId}` -> snapshot
    this.peerEndpoints = new Set();
    this.directorySeq = 0;

    let persisted = null;
    let persistedMaster = null;
    let persistedHost = null;
    if (this.dir) {
      mkdirSync(this.dir, { recursive: true });
      persistedMaster = readIdentityFile(join(this.dir, "master.json"), this.identityPassphrase);
      persistedHost = readIdentityFile(join(this.dir, "host.json"), this.identityPassphrase);
      persisted = readStateFile(join(this.dir, "state.json"));
    }
    this.master = persistedMaster ?? master ?? createIdentity("user", { name: this.name || "master" });
    this.host = persistedHost ?? host ?? createIdentity("host", { name: this.name });
    if (!this.master.publicKey || !this.master.privateKey) throw new Error("master identity required");
    if (!this.host.publicKey || !this.host.privateKey) throw new Error("host identity required");
    if (!this.master.id?.startsWith("user_")) throw new Error("master must be a user identity");
    if (!this.host.id?.startsWith("host_")) throw new Error("host must be a host identity");
    if (!verifyIdentityKey(this.master) || !verifyIdentityKey(this.host))
      throw new Error("invalid identity keys");
    if (this.dir) {
      writeIdentityFile(join(this.dir, "master.json"), this.master, this.identityPassphrase);
      writeIdentityFile(join(this.dir, "host.json"), this.host, this.identityPassphrase);
    }
    this.hostCert = createHostCert(this.master, this.host, {
      endpoint: this.endpoint,
      name: this.name,
      issuedAt: Number(persisted?.hostCertIssuedAt) || this.now(),
    });

    this.profile = {
      username:
        String(persisted?.profile?.username || "master")
          .toLowerCase()
          .replace(/[^a-z0-9._-]/g, "-")
          .slice(0, 32) || "master",
      displayName: String(persisted?.profile?.displayName || this.name || "本机主人").slice(0, 64),
      avatar: persisted?.profile?.avatar ?? null,
    };
    if (persisted?.workspaceRoot) {
      this.workspaceRootSetting = String(persisted.workspaceRoot);
      this.workspaceRoot = this.workspaceRootSetting;
    }
    if (persisted) this.#loadState(persisted);
    this.#pruneDirectories();
    this.publishHostMatrixToOrgs();
    this.#save();
  }

  publicProfile() {
    return {
      id: this.masterId,
      kind: "human",
      username: this.profile.username,
      name: this.profile.username,
      displayName: this.profile.displayName,
      role: "admin",
      tenantId: this.orgEvents?.size ? [...this.orgEvents.keys()][0] : null,
      status: "active",
      createdAt: this.host.createdAt ?? null,
    };
  }

  updateMasterProfile({ displayName, username } = {}) {
    const next = { ...this.profile };
    if (displayName !== undefined) {
      const clean = String(displayName ?? "")
        .trim()
        .slice(0, 64);
      if (!clean) throw Object.assign(new Error("显示名不能为空"), { status: 400 });
      next.displayName = clean;
    }
    if (username !== undefined) {
      const clean = String(username ?? "")
        .trim()
        .replace(/^@/, "")
        .toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(clean)) {
        throw Object.assign(new Error("用户名只能是小写字母、数字和 . _ -，长度 1–32"), { status: 400 });
      }
      next.username = clean;
    }
    this.profile = next;
    if (this.profile.username && this.master.name !== this.profile.username) {
      this.master = { ...this.master, name: this.profile.username };
      if (this.dir) writeIdentityFile(join(this.dir, "master.json"), this.master, this.identityPassphrase);
    }
    this.#save();
    this.publishProfileToOrgs();
    return this.publicProfile();
  }

  publicSettings() {
    const root = this.workspaceRoot;
    return {
      workspaceRoot: root,
      workspaceRootSetting: this.workspaceRootSetting,
      workspaceRootDefault: this.workspaceRootDefault,
      dataDir: this.dir,
      agentsBase: root ? join(root, "agents") : this.dir ? join(this.dir, "agents") : null,
      tasksBase: root ? join(root, "tasks") : this.dir ? join(this.dir, "tasks") : null,
    };
  }

  updateWorkspaceRoot(raw) {
    if (this.activeTurns.size > 0) {
      throw Object.assign(new Error("有 Agent 正在执行，请等当前 turn 结束后再修改工作空间根目录"), {
        status: 409,
      });
    }
    let next = null;
    if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      const candidate = resolve(String(raw).trim());
      try {
        mkdirSync(candidate, { recursive: true });
      } catch (err) {
        throw Object.assign(new Error(`无法创建/访问工作空间根目录：${err.message}`), { status: 400 });
      }
      next = candidate;
    }
    this.workspaceRootSetting = next;
    this.workspaceRoot = next || this.workspaceRootDefault || null;
    // Drop cached runtimes so the next turn starts in the new workspace root.
    for (const runtime of this.runtimes.values()) {
      void runtime.close?.().catch(() => {});
    }
    this.runtimes.clear();
    this.#audit("workspace_root_updated", { workspaceRoot: this.workspaceRoot });
    this.#save();
    return this.publicSettings();
  }

  get hostId() {
    return this.host.id;
  }

  get masterId() {
    return this.master.id;
  }

  publicInfo() {
    return {
      hostId: this.host.id,
      name: this.name,
      publicKey: this.host.publicKey,
      fingerprint: this.host.fingerprint,
      masterId: this.master.id,
      endpoint: this.endpoint,
      endpoints: [...this.endpoints],
      ...this.#matrixFields(),
      master: {
        id: this.masterId,
        username: this.profile.username,
        displayName: this.profile.displayName,
        publicKey: this.master.publicKey,
      },
      hostCert: this.hostCert,
      orgs: this.listOrgs(),
      execution: { remoteAgents: Boolean(this.netExecHandler) },
    };
  }

  setNetExecHandler(handler) {
    this.netExecHandler = typeof handler === "function" ? handler : null;
    return Boolean(this.netExecHandler);
  }

  setNetLiveHandler(handler) {
    this.netLiveHandler = typeof handler === "function" ? handler : null;
    return Boolean(this.netLiveHandler);
  }

  #matrixFields() {
    const m = this.matrix ?? {};
    return {
      ...(m.serverName ? { matrixServerName: m.serverName } : {}),
      ...(Number(m.port) > 0 ? { matrixPort: Number(m.port) } : {}),
      ...(m.caCert ? { matrixCaCert: m.caCert } : {}),
      ...(m.masterMatrixId ? { masterMatrixId: m.masterMatrixId } : {}),
      ...(m.systemMatrixId ? { systemMatrixId: m.systemMatrixId } : {}),
    };
  }

  /** Update the Matrix federation details advertised in public info and org events. */
  setMatrixInfo(matrix = {}) {
    const prev = this.matrix;
    const before = JSON.stringify(this.#matrixFields());
    this.matrix = {
      serverName: String(matrix.serverName ?? prev.serverName ?? "")
        .trim()
        .toLowerCase(),
      port: Number(matrix.port ?? prev.port) || 0,
      caCert: String(matrix.caCert ?? prev.caCert ?? "").trim(),
      masterMatrixId: String(matrix.masterMatrixId ?? prev.masterMatrixId ?? "").trim(),
      systemMatrixId: String(matrix.systemMatrixId ?? prev.systemMatrixId ?? "").trim(),
    };
    if (JSON.stringify(this.#matrixFields()) !== before && this.orgEvents) {
      this.publishHostMatrixToOrgs();
    }
    return { ...this.matrix };
  }

  /** Publish changed Matrix metadata (incl. systemMatrixId) to existing active orgs. */
  publishHostMatrixToOrgs() {
    if (!this.orgEvents) return 0;
    const matrix = this.#matrixFields();
    let published = 0;
    for (const orgId of [...this.orgEvents.keys()]) {
      const state = this.#orgState(orgId);
      if (!state || state.dissolved) continue;
      const existing = state.hosts?.[this.host.id];
      if (!existing || existing.status !== "active") continue;
      const changed = [
        "matrixServerName",
        "matrixPort",
        "matrixCaCert",
        "masterMatrixId",
        "systemMatrixId",
      ].some((key) => (existing[key] ?? null) !== (matrix[key] ?? null));
      if (!changed) continue;
      try {
        const event = createHostUpdateEvent(this.master, state, this.host, {
          endpoint: this.endpoint,
          endpoints: this.endpoints,
          hostName: this.name,
          ts: this.now(),
          ...matrix,
        });
        const result = this.#mergeOrgEvent([], event);
        if (!result.rejected?.length) published += 1;
      } catch {
        // Never block local startup/profile updates on a single org ledger.
      }
    }
    if (published) {
      this.#audit("org_host_updated", { orgs: published });
      if (this.dir) this.#save();
    }
    return published;
  }

  /** Push local master profile changes into every joined org ledger. */
  publishProfileToOrgs() {
    let published = 0;
    for (const orgId of [...this.orgEvents.keys()]) {
      const state = this.#orgState(orgId);
      if (!state || state.dissolved) continue;
      const member = state.members?.[this.master.id];
      if (!member || member.status !== "active") continue;
      if (member.displayName === this.profile.displayName && member.name === this.profile.username) continue;
      try {
        const event = createMemberUpdateEvent(this.master, state, {
          displayName: this.profile.displayName,
          name: this.profile.username,
          ts: this.now(),
        });
        const result = this.#mergeOrgEvent([], event);
        if (!result.rejected?.length) published += 1;
      } catch {
        // A profile update must never block the local profile change.
      }
    }
    if (published) {
      this.#audit("org_profile_updated", { displayName: this.profile.displayName, orgs: published });
      this.#save();
    }
    return published;
  }

  #loadState(data) {
    for (const [orgId, list] of Object.entries(data.orgs ?? {})) {
      this.orgEvents.set(orgId, new Map((list ?? []).map((event) => [event.id, event])));
    }
    for (const [roomId, list] of Object.entries(data.rooms ?? {})) {
      this.roomEvents.set(roomId, new Map((list ?? []).map((event) => [event.id, event])));
    }
    for (const [roomId, list] of Object.entries(data.tasks ?? {})) {
      this.taskEvents.set(roomId, new Map((list ?? []).map((event) => [event.id, event])));
    }
    for (const snapshot of data.directory ?? []) {
      if (!snapshot?.orgId || !snapshot?.hostId) continue;
      this.directorySnapshots.set(`${snapshot.orgId}|${snapshot.hostId}`, snapshot);
      this.#directoryFor(snapshot.orgId).applySnapshot(snapshot, {
        hostPublicKey:
          this.#orgState(snapshot.orgId)?.hosts?.[snapshot.hostId]?.publicKey ?? snapshot.publicKey,
        orgState: this.#orgState(snapshot.orgId),
      });
    }
    for (const endpoint of data.peers ?? []) {
      if (endpoint) this.peerEndpoints.add(endpoint);
    }
    this.directorySeq = Number(data.directorySeq) || 0;
    for (const agent of data.agents ?? []) {
      try {
        const identity = unprotectIdentity(agent?.identity, this.identityPassphrase);
        if (identity?.id && verifyIdentityKey(identity)) {
          this.agents.set(identity.id, { ...agent, identity });
        }
      } catch {
        // Encrypted agent identity without the passphrase cannot be loaded.
      }
    }
    for (const messageId of data.handledMessages ?? []) this.handledMessages.add(String(messageId));
    for (const approval of data.approvals ?? []) {
      if (approval?.id) this.approvals.set(approval.id, approval);
    }
    for (const grant of data.guestGrants ?? []) {
      if (!grant?.userId) continue;
      // Guest scope is not enforced by any API; drop legacy fields so nothing
      // reads them as an access boundary.
      delete grant.scope;
      this.guestGrants.set(grant.userId, grant);
    }
    for (const invitation of data.invitations ?? []) {
      if (invitation?.id) this.incomingInvitations.set(invitation.id, invitation);
    }
    for (const pending of data.pendingAdminChanges ?? []) {
      if (pending?.requestId) this.pendingAdminChanges.set(pending.requestId, pending);
    }
    for (const [hostId, ids] of Object.entries(data.peerSync?.acks ?? {})) {
      if (Array.isArray(ids) && ids.length) this.syncAcks.set(hostId, new Set(ids.map(String)));
    }
    for (const [hostId, ids] of Object.entries(data.peerSync?.pendingAck ?? {})) {
      if (Array.isArray(ids) && ids.length) this.syncPendingAck.set(hostId, new Set(ids.map(String)));
    }
    this.auditLog = Array.isArray(data.auditLog) ? data.auditLog.slice(-2000) : [];
  }

  #save() {
    if (!this.dir || this.closed) return;
    if (this.handledMessages.size > 10000) {
      const recent = [...this.handledMessages].slice(-5000);
      this.handledMessages.clear();
      for (const key of recent) this.handledMessages.add(key);
    }
    const payload = {
      version: 1,
      savedAt: new Date(this.now()).toISOString(),
      hostCertIssuedAt: this.hostCert?.issuedAt ?? null,
      orgs: Object.fromEntries([...this.orgEvents.entries()].map(([id, map]) => [id, eventsArray(map)])),
      rooms: Object.fromEntries([...this.roomEvents.entries()].map(([id, map]) => [id, eventsArray(map)])),
      tasks: Object.fromEntries([...this.taskEvents.entries()].map(([id, map]) => [id, eventsArray(map)])),
      directory: [...this.directorySnapshots.values()],
      peers: [...this.peerEndpoints],
      directorySeq: this.directorySeq,
      agents: [...this.agents.values()].map((record) => ({
        ...record,
        identity: protectIdentity(record.identity, this.identityPassphrase),
      })),
      handledMessages: [...this.handledMessages],
      approvals: [...this.approvals.values()],
      guestGrants: [...this.guestGrants.values()],
      invitations: [...this.incomingInvitations.values()],
      pendingAdminChanges: [...this.pendingAdminChanges.values()],
      peerSync: {
        acks: Object.fromEntries([...this.syncAcks.entries()].map(([id, set]) => [id, [...set]])),
        pendingAck: Object.fromEntries([...this.syncPendingAck.entries()].map(([id, set]) => [id, [...set]])),
      },
      auditLog: this.auditLog.slice(-2000),
      profile: this.profile,
      workspaceRoot: this.workspaceRootSetting,
    };
    writeFileAtomic(join(this.dir, "state.json"), JSON.stringify(payload, null, 2) + "\n");
  }

  #directoryFor(orgId) {
    if (!this.directories.has(orgId)) this.directories.set(orgId, new DirectoryStore({ orgId }));
    return this.directories.get(orgId);
  }

  // ---------------------------------------------------------------- org ledger

  #orgState(orgId) {
    const events = eventsArray(this.orgEvents.get(orgId));
    if (!events.length) return null;
    try {
      return reduceOrg(events);
    } catch {
      return null;
    }
  }

  orgState(orgId) {
    return this.#orgState(orgId);
  }

  listOrgs() {
    return [...this.orgEvents.keys()]
      .map((orgId) => {
        const state = this.#orgState(orgId);
        if (!state) return null;
        return {
          orgId: state.orgId,
          name: state.name,
          epoch: state.epoch,
          role: state.admins[this.master.id]
            ? "admin"
            : state.members[this.master.id]
              ? "member"
              : "observer",
          member: Boolean(state.members[this.master.id] && state.members[this.master.id].status === "active"),
          hostJoined: Boolean(state.hosts[this.host.id] && state.hosts[this.host.id].status === "active"),
        };
      })
      .filter(Boolean);
  }

  orgEventsFor(orgId) {
    return eventsArray(this.orgEvents.get(orgId));
  }

  #mergeOrgEvent(events, incoming) {
    const list = (Array.isArray(incoming) ? incoming : [incoming]).filter(Boolean);
    const accepted = [];
    const rejected = [];
    for (const event of list) {
      let orgId = event.orgId;
      if (!orgId && event.type === "org.genesis") orgId = event.id;
      if (!orgId) {
        rejected.push({ id: event.id ?? null, error: "missing orgId" });
        continue;
      }
      const map = this.orgEvents.get(orgId) ?? new Map();
      if (map.has(event.id)) continue;
      const candidate = new Map(map);
      candidate.set(event.id, event);
      let result;
      try {
        result = reduceOrg(eventsArray(candidate));
      } catch (err) {
        rejected.push({ id: event.id, error: String(err?.message ?? err) });
        continue;
      }
      const rejection = result.rejected.find((item) => item.id === event.id);
      if (rejection) {
        rejected.push(rejection);
        continue;
      }
      this.orgEvents.set(orgId, candidate);
      accepted.push(event.id);
      events.push(event.id);
    }
    if (accepted.length) this.#pruneDirectories();
    return { accepted, rejected };
  }

  #pruneDirectories() {
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      if (!state) continue;
      const directory = this.#directoryFor(orgId);
      for (const hostId of [...directory.snapshots.keys()]) {
        if (state.hosts?.[hostId]?.status === "active") continue;
        directory.remove(hostId);
        this.directorySnapshots.delete(`${orgId}|${hostId}`);
      }
    }
  }

  receiveOrgEvents(events) {
    const result = this.#mergeOrgEvent([], events);
    this.#pruneDirectories();
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      if (!state) continue;
      // Refresh directory snapshots for hosts that are active.
      for (const snapshot of this.directorySnapshots.values()) {
        if (snapshot.orgId !== orgId) continue;
        const host = state.hosts[snapshot.hostId];
        if (host?.status === "active") {
          this.#directoryFor(orgId).applySnapshot(snapshot, {
            hostPublicKey: host.publicKey,
            orgState: state,
          });
        }
      }
    }
    this.#save();
    return result;
  }

  createOrganization(name, { policy = {} } = {}) {
    const genesis = createOrgGenesis(this.master, { name, policy, ts: this.now() });
    this.#mergeOrgEvent([], genesis);
    const state = this.#orgState(genesis.id);
    const bind = createBindHostEvent(this.master, state, this.host, {
      endpoint: this.endpoint,
      endpoints: this.endpoints,
      hostName: this.name,
      ts: this.now(),
      ...this.#matrixFields(),
    });
    const result = this.#mergeOrgEvent([], bind);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("org_created", { orgId: genesis.id, name: String(name ?? "") });
    this.#save();
    return genesis.id;
  }

  createInvite(orgId, invitee, { code = null, expiresAt = this.now() + 24 * 60 * 60 * 1000, name } = {}) {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    const invite = createInviteEvent(this.master, state, invitee, { code, expiresAt, name, ts: this.now() });
    const result = this.#mergeOrgEvent([], invite);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("org_invited", { orgId, inviteId: invite.id });
    this.#save();
    return {
      orgId,
      inviteId: invite.id,
      code,
      endpoint: this.endpoint,
      orgName: state.name,
      invitee: publicIdentity(invitee),
      expiresAt,
    };
  }

  acceptInviteRequest(body = {}) {
    const orgId = String(body.orgId ?? "");
    const state = this.#orgState(orgId);
    if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
    const invite = state.invites?.[String(body.inviteId ?? "")];
    if (!invite) throw Object.assign(new Error("invite not found"), { status: 404 });
    if (invite.used) throw Object.assign(new Error("invite already used"), { status: 409 });
    const invitee = body.invitee;
    if (!invitee || invitee.id !== invite.inviteeId || invitee.publicKey !== invite.inviteePublicKey) {
      throw Object.assign(new Error("invite is for another master"), { status: 403 });
    }
    if (invite.expiresAt && this.now() > invite.expiresAt) {
      throw Object.assign(new Error("invite expired"), { status: 410 });
    }
    if (invite.codeHash) {
      const hash = inviteCodeHash(orgId, invite.inviteeId, body.code);
      if (hash !== invite.codeHash) throw Object.assign(new Error("invalid invite code"), { status: 403 });
    }
    return { orgId, orgName: state.name, orgEvents: this.orgEventsFor(orgId) };
  }

  async joinOrganization({ orgId, inviteId, code = null, endpoint }) {
    const peer = String(endpoint ?? "").replace(/\/+$/, "");
    if (!peer) throw new Error("inviter endpoint required");
    const res = await this.fetchImpl(`${peer}/api/net/join`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        orgId,
        inviteId,
        code,
        invitee: publicIdentity(this.master),
        host: {
          ...publicIdentity(this.host),
          endpoint: this.endpoint,
          name: this.name,
          ...this.#matrixFields(),
        },
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `join request failed: ${res.status}`);
    this.#mergeOrgEvent([], data.orgEvents);
    let state = this.#orgState(orgId);
    if (!state) throw new Error("org snapshot missing after join response");
    const join = createJoinEvent(this.master, state, {
      inviteId,
      host: this.host,
      endpoint: this.endpoint,
      endpoints: this.endpoints,
      hostName: this.name,
      code,
      ts: this.now(),
      ...this.#matrixFields(),
    });
    const posted = await this.postOrgEvents(peer, orgId, [join]);
    if (posted.rejected?.length) throw new Error(`join rejected: ${posted.rejected[0].error}`);
    this.#mergeOrgEvent([], [join]);
    state = this.#orgState(orgId);
    this.peerEndpoints.add(peer);
    this.#audit("org_joined", { orgId });
    this.#save();
    return {
      orgId,
      orgState: state,
      publicState: publicOrgState(state),
    };
  }

  addHostToOrg(orgId, endpoint = this.endpoint) {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    const event = createBindHostEvent(this.master, state, this.host, {
      endpoint,
      endpoints: this.endpoints,
      hostName: this.name,
      ts: this.now(),
      ...this.#matrixFields(),
    });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  adminSet(orgId, signerIdentities, admins, reason = "") {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    const event = createAdminSetEvent(signerIdentities, state, admins, { reason, ts: this.now() });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  #prunePendingAdminChanges() {
    const cutoff = this.now() - 15 * 60 * 1000;
    for (const [requestId, request] of this.pendingAdminChanges) {
      const state = this.#orgState(request.orgId);
      const stale =
        Number(request.createdAt ?? 0) < cutoff ||
        !state ||
        state.dissolved ||
        Number(state.epoch ?? 0) !== Number(request.unsigned?.epoch ?? 0) - 1;
      if (stale) this.pendingAdminChanges.delete(requestId);
    }
  }

  #normalizeAdminList(state, admins) {
    const next = [];
    for (const item of admins ?? []) {
      const id =
        String(item?.id ?? "").trim() || (item?.publicKey ? idForKey(String(item.publicKey), "user") : "");
      const member = state.members?.[id];
      if (!id || !member || member.status !== "active") {
        throw new Error(`admin must be an active member: ${id || "(missing id)"}`);
      }
      const identity = {
        id,
        kind: "user",
        publicKey: String(item?.publicKey ?? member.publicKey ?? ""),
        name: String(item?.name ?? item?.displayName ?? member.displayName ?? member.name ?? ""),
      };
      if (!verifyIdentityKey(identity)) throw new Error("invalid admin identity key");
      if (!next.some((admin) => admin.id === identity.id)) next.push(identity);
    }
    if (!next.length) throw new Error("at least one admin required");
    return next;
  }

  #prepareAdminChange(orgId, admins, reason = "") {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    if (state.dissolved) throw Object.assign(new Error("org is dissolved"), { status: 409 });
    if (!state.admins?.[this.master.id]) {
      throw Object.assign(new Error("local master is not an org admin"), { status: 403 });
    }
    const nextAdmins = this.#normalizeAdminList(state, admins);
    const required = orgAdminThreshold(Object.keys(state.admins ?? {}).length);
    const unsigned = {
      v: 1,
      orgId,
      type: "org.admin.set",
      epoch: Number(state.epoch ?? 0) + 1,
      lamport: Number(state.lamport ?? 0) + 1,
      parents: [...(state.heads ?? [])],
      data: { admins: nextAdmins, reason: String(reason ?? "").slice(0, 500) },
      actor: this.master.id,
      ts: this.now(),
    };
    const requestId = sha256Hex(canonicalJson(unsigned));
    return { state, nextAdmins, required, unsigned, requestId };
  }

  #wireAdminChange(request) {
    return {
      requestId: request.requestId,
      orgId: request.orgId,
      unsigned: request.unsigned,
      required: request.required,
      signatures: request.signatures ?? [],
      reason: request.reason ?? "",
      requestedBy: request.requestedBy,
      fromHostId: request.fromHostId,
      createdAt: request.createdAt,
    };
  }

  publicAdminChange(request) {
    const state = this.#orgState(request.orgId);
    const signatures = request.signatures ?? [];
    return {
      requestId: request.requestId,
      orgId: request.orgId,
      reason: request.reason ?? "",
      requestedBy: request.requestedBy,
      fromHostId: request.fromHostId,
      createdAt: request.createdAt,
      required: request.required,
      signatures: signatures.map((item) => item.actor),
      admins: (request.unsigned?.data?.admins ?? []).map((admin) => ({
        id: admin.id,
        name: admin.name ?? "",
      })),
      canApprove:
        Boolean(state?.admins?.[this.master.id]) &&
        !signatures.some((item) => item.actor === this.master.id) &&
        !state?.dissolved,
    };
  }

  listPendingAdminChanges(orgId = null) {
    this.#prunePendingAdminChanges();
    return [...this.pendingAdminChanges.values()]
      .filter((request) => !orgId || request.orgId === orgId)
      .map((request) => this.publicAdminChange(request));
  }

  async initiateAdminChange(orgId, admins, reason = "") {
    this.#prunePendingAdminChanges();
    const prep = this.#prepareAdminChange(orgId, admins, reason);
    if (prep.required <= 1) {
      const event = this.adminSet(orgId, [this.master], admins, reason);
      return {
        pending: false,
        event,
        state: publicOrgState(this.#orgState(orgId)),
        threshold: prep.required,
      };
    }
    const existing = this.pendingAdminChanges.get(prep.requestId);
    const request = existing ?? {
      requestId: prep.requestId,
      orgId,
      unsigned: prep.unsigned,
      required: prep.required,
      signatures: [{ actor: this.master.id, sig: signText(this.master.privateKey, prep.requestId) }],
      reason: String(reason ?? ""),
      requestedBy: this.master.id,
      fromHostId: this.host.id,
      createdAt: this.now(),
    };
    this.pendingAdminChanges.set(request.requestId, request);
    this.#save();
    // Send the proposal to the other current admins' hosts for approval.
    for (const host of Object.values(prep.state.hosts ?? {})) {
      if (host.status !== "active" || host.id === this.host.id || !host.endpoint) continue;
      if (!prep.state.admins?.[host.masterId]) continue;
      try {
        await this.#signedFetch(
          String(host.endpoint).replace(/\/+$/, ""),
          `/api/net/orgs/${encodeURIComponent(orgId)}/admin-change/request`,
          { method: "POST", body: { request: this.#wireAdminChange(request) } },
        );
      } catch {
        // The peer can also receive the proposal through later sync/retries.
      }
    }
    return { pending: true, request: this.publicAdminChange(request), threshold: prep.required };
  }

  acceptAdminChangeRequest(orgId, incoming, fromHostId) {
    this.#prunePendingAdminChanges();
    const state = this.#orgState(orgId);
    if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
    const senderHost = state.hosts?.[fromHostId];
    if (!senderHost || senderHost.status !== "active") {
      throw Object.assign(new Error("sender host is not active in this org"), { status: 403 });
    }
    if (!state.admins?.[senderHost.masterId]) {
      throw Object.assign(new Error("requester host master is not an org admin"), { status: 403 });
    }
    const request = incoming ?? {};
    if (!request.unsigned || request.unsigned.type !== "org.admin.set" || request.unsigned.orgId !== orgId) {
      throw Object.assign(new Error("invalid admin change request"), { status: 400 });
    }
    const requestId = sha256Hex(canonicalJson(request.unsigned));
    if (requestId !== request.requestId || request.unsigned.id) {
      throw Object.assign(new Error("admin change request id mismatch"), { status: 400 });
    }
    this.#normalizeAdminList(state, request.unsigned.data?.admins ?? []);
    const signatures = [];
    for (const item of request.signatures ?? []) {
      const admin = state.admins?.[item?.actor];
      if (!admin || typeof item?.sig !== "string") continue;
      if (!verifyText(admin.publicKey, requestId, item.sig)) continue;
      if (!signatures.some((entry) => entry.actor === item.actor)) {
        signatures.push({ actor: item.actor, sig: item.sig });
      }
    }
    if (!signatures.some((entry) => entry.actor === senderHost.masterId)) {
      throw Object.assign(new Error("request lacks the requester admin signature"), { status: 401 });
    }
    const required = orgAdminThreshold(Object.keys(state.admins ?? {}).length);
    const stored = {
      requestId,
      orgId,
      unsigned: request.unsigned,
      required,
      signatures,
      reason: String(request.reason ?? request.unsigned.data?.reason ?? ""),
      requestedBy: String(request.requestedBy ?? senderHost.masterId),
      fromHostId,
      createdAt: Number(request.createdAt) || this.now(),
    };
    const existing = this.pendingAdminChanges.get(requestId) ?? {};
    if ((existing.signatures ?? []).length > signatures.length) stored.signatures = existing.signatures;
    this.pendingAdminChanges.set(requestId, stored);
    this.#save();
    return this.publicAdminChange(stored);
  }

  async approveAdminChange(orgId, requestId) {
    this.#prunePendingAdminChanges();
    const request = this.pendingAdminChanges.get(requestId);
    if (!request || request.orgId !== orgId) {
      throw Object.assign(new Error("pending admin change not found"), { status: 404 });
    }
    const state = this.#orgState(orgId);
    if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
    if (!state.admins?.[this.master.id]) {
      throw Object.assign(new Error("local master is not an org admin"), { status: 403 });
    }
    if (!verifyIdentityKey(this.master)) throw new Error("invalid master identity");
    let signature = request.signatures.find((item) => item.actor === this.master.id);
    if (!signature) {
      signature = { actor: this.master.id, sig: signText(this.master.privateKey, requestId) };
      request.signatures.push(signature);
    }
    request.required = orgAdminThreshold(Object.keys(state.admins ?? {}).length);
    let finalized = false;
    if (request.signatures.length >= request.required) {
      const event = { ...request.unsigned, id: requestId, signatures: [...request.signatures] };
      const result = this.#mergeOrgEvent([], event);
      if (result.rejected.length) throw new Error(result.rejected[0].error);
      finalized = true;
      this.pendingAdminChanges.delete(requestId);
    } else {
      this.pendingAdminChanges.set(requestId, request);
    }
    this.#save();
    const requesterHost = state.hosts?.[request.fromHostId];
    const endpoint = requesterHost?.endpoint ? String(requesterHost.endpoint).replace(/\/+$/, "") : "";
    if (endpoint && request.fromHostId !== this.host.id) {
      const res = await this.#signedFetch(
        endpoint,
        `/api/net/orgs/${encodeURIComponent(orgId)}/admin-change/cosign`,
        { method: "POST", body: { requestId, signerId: this.master.id, signature: signature.sig } },
      );
      if (!res.ok) {
        throw Object.assign(new Error(`cosign delivery failed: peer returned ${res.status}`), {
          status: 502,
        });
      }
    }
    this.#audit("org_admin_change_approved", { orgId, requestId, finalized });
    return {
      ok: true,
      finalized,
      request: this.publicAdminChange(request),
      state: publicOrgState(this.#orgState(orgId)),
    };
  }

  receiveAdminChangeCosign(orgId, body, fromHostId) {
    this.#prunePendingAdminChanges();
    const request = this.pendingAdminChanges.get(String(body?.requestId ?? ""));
    if (!request || request.orgId !== orgId) {
      throw Object.assign(new Error("pending admin change not found"), { status: 404 });
    }
    const state = this.#orgState(orgId);
    const senderHost = state?.hosts?.[fromHostId];
    if (!senderHost || senderHost.status !== "active") {
      throw Object.assign(new Error("sender host is not active in this org"), { status: 403 });
    }
    const signerId = String(body?.signerId ?? "");
    if (signerId !== senderHost.masterId) {
      throw Object.assign(new Error("signer does not match sender host master"), { status: 403 });
    }
    const admin = state.admins?.[signerId];
    if (!admin) throw Object.assign(new Error("signer is not an org admin"), { status: 403 });
    const signature = String(body?.signature ?? "");
    if (!verifyText(admin.publicKey, request.requestId, signature)) {
      throw Object.assign(new Error("invalid admin signature"), { status: 401 });
    }
    if (!request.signatures.some((item) => item.actor === signerId)) {
      request.signatures.push({ actor: signerId, sig: signature });
    }
    request.required = orgAdminThreshold(Object.keys(state.admins ?? {}).length);
    let finalized = false;
    if (request.signatures.length >= request.required) {
      const event = { ...request.unsigned, id: request.requestId, signatures: [...request.signatures] };
      const result = this.#mergeOrgEvent([], event);
      if (result.rejected.length) throw new Error(result.rejected[0].error);
      this.pendingAdminChanges.delete(request.requestId);
      finalized = true;
      this.#audit("org_admin_change_finalized", { orgId, requestId: request.requestId });
    } else {
      this.pendingAdminChanges.set(request.requestId, request);
    }
    this.#save();
    return { ok: true, finalized, received: request.signatures.length, required: request.required };
  }

  async rejectAdminChange(orgId, requestId) {
    const request = this.pendingAdminChanges.get(requestId);
    if (!request || request.orgId !== orgId) {
      throw Object.assign(new Error("pending admin change not found"), { status: 404 });
    }
    const state = this.#orgState(orgId);
    this.pendingAdminChanges.delete(requestId);
    this.#save();
    const requesterHost = state?.hosts?.[request.fromHostId];
    const endpoint = requesterHost?.endpoint ? String(requesterHost.endpoint).replace(/\/+$/, "") : "";
    if (endpoint && request.fromHostId !== this.host.id) {
      try {
        await this.#signedFetch(endpoint, `/api/net/orgs/${encodeURIComponent(orgId)}/admin-change/reject`, {
          method: "POST",
          body: { requestId },
        });
      } catch {
        // Best effort notification; the requester prunes stale requests anyway.
      }
    }
    return { ok: true };
  }

  receiveAdminChangeReject(orgId, body, fromHostId) {
    const request = this.pendingAdminChanges.get(String(body?.requestId ?? ""));
    if (!request || request.orgId !== orgId) return { ok: true };
    const state = this.#orgState(orgId);
    const senderHost = state?.hosts?.[fromHostId];
    if (!senderHost || senderHost.status !== "active" || !state.admins?.[senderHost.masterId]) {
      throw Object.assign(new Error("sender is not an active org admin host"), { status: 403 });
    }
    this.pendingAdminChanges.delete(request.requestId);
    this.#save();
    return { ok: true };
  }

  orgAction(orgId, type, data) {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    const event = createOrgEvent(this.master, state, type, data, { ts: this.now() });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  createTeam(orgId, teamId, name) {
    return this.orgAction(orgId, "org.team.create", { teamId, name: name ?? teamId });
  }

  addTeamMember(orgId, teamId, memberId) {
    return this.orgAction(orgId, "org.team.member.add", { teamId, memberId });
  }

  updatePolicy(orgId, policy) {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    const event = createPolicyEvent(this.master, state, policy, { ts: this.now() });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  removeMember(orgId, memberId) {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    const event = createRemoveMemberEvent(this.master, state, memberId, { ts: this.now() });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  removeHost(orgId, hostId) {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    const event = createRemoveHostEvent(this.master, state, hostId, { ts: this.now() });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  dissolveOrganization(orgId, { reason = "" } = {}) {
    const state = this.#orgState(orgId);
    if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
    const event = createDissolveEvent(this.master, state, { reason, ts: this.now() });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("org_dissolved", { orgId, reason: String(reason ?? "") });
    this.#save();
    return publicOrgState(this.#orgState(orgId));
  }

  leaveOrganization(orgId) {
    const state = this.#orgState(orgId);
    if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
    if (state.admins[this.masterId]) {
      throw Object.assign(new Error("组织管理员不能直接退出：请先解散组织，或由其他管理员调整管理员设置"), {
        status: 400,
      });
    }
    const event = createLeaveEvent(this.master, state, { ts: this.now() });
    const result = this.#mergeOrgEvent([], event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("org_left", { orgId });
    this.#save();
    return publicOrgState(this.#orgState(orgId));
  }

  removeLocalOrg(orgId) {
    const state = this.#orgState(orgId);
    if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
    if (!state.dissolved && state.members?.[this.masterId]?.status === "active") {
      throw Object.assign(new Error("请先退出组织（或由管理员解散组织），再从本机移除"), { status: 409 });
    }
    this.orgEvents.delete(orgId);
    this.directories.delete(orgId);
    for (const key of [...this.directorySnapshots.keys()]) {
      if (key.startsWith(`${orgId}|`)) this.directorySnapshots.delete(key);
    }
    for (const roomId of [...this.roomEvents.keys()]) {
      const room = this.#roomState(roomId);
      if (room?.tenantId === orgId) {
        this.roomEvents.delete(roomId);
        this.taskEvents.delete(roomId);
      }
    }
    for (const record of this.agents?.values?.() ?? []) {
      if (record.config.orgId === orgId) record.config.orgId = null;
    }
    this.#audit("org_removed_locally", { orgId });
    this.#save();
    return { ok: true };
  }

  // --------------------------------------------------------------------- rooms

  #roomState(roomId) {
    const events = eventsArray(this.roomEvents.get(roomId));
    if (!events.length) return null;
    try {
      return reduceRoom(events);
    } catch {
      return null;
    }
  }

  roomState(roomId) {
    return this.#roomState(roomId);
  }

  listRooms() {
    return [...this.roomEvents.keys()]
      .map((roomId) => {
        const state = this.#roomState(roomId);
        if (!state) return null;
        return {
          roomId,
          name: state.name,
          kind: state.kind,
          tenantId: state.tenantId,
          dissolved: state.dissolved,
        };
      })
      .filter(Boolean);
  }

  #localMemberDescriptor(member) {
    return Boolean(
      member &&
      (member.id === this.master.id || member.homeHost === this.host.id || member.id === this.host.id),
    );
  }

  #roomIncludesLocal(events) {
    const genesis = events.find((event) => event.type === "room.genesis");
    if (!genesis) return false;
    if (genesis.data?.ownerId === this.master.id) return true;
    if ((genesis.data?.members ?? []).some((member) => this.#localMemberDescriptor(member))) return true;
    // An invited member host may receive the room event log so it can accept
    // the invite and backfill history; non-members still never receive it.
    return events.some(
      (event) =>
        ["room.member.invite", "room.member.join"].includes(event.type) &&
        this.#localMemberDescriptor(event.data?.member),
    );
  }

  #roomAllowsLocal(state) {
    if (!state) return false;
    if (state.ownerId === this.master.id) return true;
    return Object.values(state.members ?? {}).some(
      (member) =>
        member &&
        ["active", "invited"].includes(member.status) &&
        (member.id === this.master.id || member.homeHost === this.host.id || member.id === this.host.id),
    );
  }

  #mergeRoomEvent(incoming) {
    const list = (Array.isArray(incoming) ? incoming : [incoming]).filter(Boolean);
    const accepted = [];
    const rejected = [];
    // Group the batch by room so a genesis + invite arriving together can be
    // authorized for an invited host before the genesis is persisted.
    const batchByRoom = new Map();
    for (const event of list) {
      const roomId = event.type === "room.genesis" ? event.id : event.roomId;
      if (!roomId) {
        rejected.push({ id: event.id ?? null, error: "missing roomId" });
        continue;
      }
      if (!batchByRoom.has(roomId)) batchByRoom.set(roomId, []);
      batchByRoom.get(roomId).push(event);
    }
    for (const [roomId, batch] of batchByRoom) {
      const existing = this.roomEvents.get(roomId) ?? new Map();
      if (existing.size === 0) {
        const prospective = [...batch];
        if (!this.#roomIncludesLocal(prospective)) {
          for (const event of batch)
            rejected.push({ id: event.id, error: "local host is not a room member" });
          continue;
        }
      } else {
        const currentState = this.#roomState(roomId);
        if (!this.#roomAllowsLocal(currentState)) {
          for (const event of batch) {
            rejected.push({ id: event.id, error: "local host is no longer a room member" });
          }
          continue;
        }
      }
      const ordered = [...batch].sort((a, b) =>
        a.type === "room.genesis" ? -1 : b.type === "room.genesis" ? 1 : 0,
      );
      for (const event of ordered) {
        const current = this.roomEvents.get(roomId) ?? new Map();
        if (current.has(event.id)) continue;
        const candidate = new Map(current);
        candidate.set(event.id, event);
        let result;
        try {
          result = reduceRoom(eventsArray(candidate));
        } catch (err) {
          rejected.push({ id: event.id, error: String(err?.message ?? err) });
          continue;
        }
        const rejection = result.rejected.find((item) => item.id === event.id);
        if (rejection) {
          rejected.push(rejection);
          continue;
        }
        this.roomEvents.set(roomId, candidate);
        accepted.push(event.id);
      }
    }
    return { accepted, rejected };
  }

  receiveRoomEvents(events) {
    const result = this.#mergeRoomEvent(events);
    this.#save();
    return result;
  }

  createRoom({ name, kind = "group", tenantId = null, members = [], settings = {} } = {}) {
    const genesis = createRoomGenesis(this.master, {
      name,
      kind,
      tenantId,
      members,
      settings,
      ts: this.now(),
      homeHost: this.host.id,
    });
    const result = this.#mergeRoomEvent(genesis);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("room_created", { roomId: genesis.id, name: String(name ?? ""), kind });
    this.#save();
    return { roomId: genesis.id, genesis };
  }

  createRoomAs(identity, { name = "", kind = "group", tenantId = null, members = [], settings = {} } = {}) {
    const genesis = createRoomGenesis(identity, {
      name,
      kind,
      tenantId,
      members,
      settings,
      ts: this.now(),
      homeHost: this.hostId,
      displayName: this.identityLabel(identity.id),
    });
    const result = this.#mergeRoomEvent(genesis);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("room_created", { roomId: genesis.id, name: String(name ?? ""), kind });
    this.#save();
    return { roomId: genesis.id, genesis };
  }

  inviteToRoom(roomId, member, { actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomInviteEvent(actor, state, member, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("room_member_invited", { roomId, agentId: member?.id ?? null });
    this.#save();
    return event;
  }

  joinRoom(roomId, identity = this.master) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomJoinEvent(identity, state, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("room_member_joined", { roomId, agentId: identity?.id ?? null });
    this.#save();
    return event;
  }

  leaveRoom(roomId, identity = this.master) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomLeaveEvent(identity, state, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("room_member_left", { roomId, agentId: identity?.id ?? null });
    this.#save();
    return event;
  }

  removeFromRoom(roomId, memberId, { actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomRemoveEvent(actor, state, memberId, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("room_member_removed", { roomId, agentId: String(memberId) });
    this.#save();
    return event;
  }

  updateRoomSettings(roomId, patch, { actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomSettingsEvent(actor, state, patch, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  transferRoomOwner(roomId, newOwnerId, { actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomOwnerTransferEvent(actor, state, newOwnerId, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  sendRoomMessage(roomId, text, data = {}, { actor = this.master, ts = this.now(), parents } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomMessageEvent(actor, state, { text, ...data }, { ts, parents });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("message_sent", {
      roomId,
      agentId: actor?.id ?? null,
      eventId: event.id,
      text: String(text ?? "").slice(0, 160),
    });
    this.#save();
    this.#kickSync();
    return event;
  }

  editRoomMessage(roomId, messageId, text, { actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomMessageEditEvent(actor, state, messageId, text, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("message_edited", { roomId, agentId: actor?.id ?? null, eventId: messageId });
    this.#save();
    this.#kickSync();
    return event;
  }

  redactRoomMessage(roomId, messageId, { actor = this.master, reason = "" } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomMessageRedactEvent(actor, state, messageId, { reason, ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("message_redacted", { roomId, agentId: actor?.id ?? null, eventId: messageId });
    this.#save();
    this.#kickSync();
    return event;
  }

  reactToRoomMessage(roomId, messageId, key = "👍", { actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomReactionEvent(actor, state, messageId, key, { ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    this.#kickSync();
    return event;
  }

  markRoomReceipt(roomId, { kind = "read", upToEventId, actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomReceiptEvent(actor, state, { kind, upToEventId, ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  dissolveRoom(roomId, { reason = "", actor = this.master } = {}) {
    const state = this.#roomState(roomId);
    if (!state) throw new Error("room not found");
    const event = createRoomDissolveEvent(actor, state, { reason, ts: this.now() });
    const result = this.#mergeRoomEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("room_dissolved", { roomId, agentId: actor?.id ?? null });
    this.#save();
    this.#kickSync();
    return event;
  }

  roomEventsFor(roomId) {
    return eventsArray(this.roomEvents.get(roomId));
  }

  // --------------------------------------------------------------------- tasks

  hostKeys() {
    const keys = { [this.hostId]: this.host.publicKey };
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      if (!state) continue;
      for (const [hostId, host] of Object.entries(state.hosts ?? {})) {
        // Historical task events stay verifiable after a host is removed; new
        // events from removed hosts are rejected in #mergeTaskEvent.
        if (host.publicKey) keys[hostId] = host.publicKey;
      }
    }
    return keys;
  }

  #activeAuthorityHosts() {
    const active = new Set([this.hostId]);
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      for (const [hostId, host] of Object.entries(state?.hosts ?? {})) {
        if (host.status === "active") active.add(hostId);
      }
    }
    return active;
  }

  taskState(roomId) {
    const events = eventsArray(this.taskEvents.get(roomId));
    return reduceTasks(roomId, events, { hostKeys: this.hostKeys() });
  }

  taskEventsFor(roomId) {
    return eventsArray(this.taskEvents.get(roomId));
  }

  #mergeTaskEvent(incoming) {
    const list = (Array.isArray(incoming) ? incoming : [incoming]).filter(Boolean);
    const accepted = [];
    const rejected = [];
    for (const event of list) {
      const roomId = event?.roomId;
      if (!roomId || !String(event.type ?? "").startsWith("task.")) {
        rejected.push({ id: event?.id ?? null, error: "not a task event" });
        continue;
      }
      if (!this.roomEvents.has(roomId)) {
        rejected.push({ id: event.id, error: "room not known on this host" });
        continue;
      }
      if (event.authorityHost && !this.#activeAuthorityHosts().has(event.authorityHost)) {
        rejected.push({ id: event.id, error: "authority host is not active" });
        continue;
      }
      const existing = this.taskEvents.get(roomId) ?? new Map();
      if (existing.has(event.id)) continue;
      const candidate = new Map(existing);
      candidate.set(event.id, event);
      const result = reduceTasks(roomId, eventsArray(candidate), { hostKeys: this.hostKeys() });
      const rejection = result.rejected.find((item) => item.id === event.id);
      if (rejection) {
        rejected.push(rejection);
        continue;
      }
      this.taskEvents.set(roomId, candidate);
      accepted.push(event.id);
    }
    return { accepted, rejected };
  }

  receiveTaskEvents(events) {
    const result = this.#mergeTaskEvent(events);
    this.#save();
    return result;
  }

  createTask(roomId, input = {}) {
    const state = this.taskState(roomId);
    const normalized = {
      ...input,
      createdBy: input.createdBy ?? this.master.id,
    };
    const event = createTaskCreatedEvent(this.host, roomId, normalized, { state, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("task_created", {
      roomId,
      agentId: this.hostId,
      taskId: event.id,
      text: String(input?.title ?? ""),
    });
    this.#save();
    return event;
  }

  decomposeTask(roomId, parentId, children) {
    const state = this.taskState(roomId);
    const event = createTaskDecomposeEvent(this.host, state, parentId, children, { ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("task_decomposed", { roomId, agentId: this.hostId, taskId: parentId });
    this.#save();
    return event;
  }

  updateTask(roomId, taskId, patch) {
    const state = this.taskState(roomId);
    const event = createTaskUpdateEvent(this.host, state, taskId, patch, { ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  assignTask(roomId, taskId, { agentId, homeHost }) {
    const state = this.taskState(roomId);
    const event = createTaskAssignEvent(this.host, state, taskId, { agentId, homeHost, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("task_assigned", { roomId, taskId, agentId: String(agentId) });
    this.#save();
    return event;
  }

  transferTaskAuthority(roomId, taskId, newAuthorityHost) {
    const state = this.taskState(roomId);
    const event = createTaskAuthorityTransferEvent(this.host, state, taskId, newAuthorityHost, {
      ts: this.now(),
    });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  claimTask(roomId, taskId, { agentId, leaseUntil }) {
    const state = this.taskState(roomId);
    const event = createTaskClaimEvent(this.host, state, taskId, { agentId, leaseUntil, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("task_claimed", { roomId, taskId, agentId: String(agentId) });
    this.#save();
    return event;
  }

  renewTask(roomId, taskId, { agentId, leaseUntil }) {
    const state = this.taskState(roomId);
    const event = createTaskRenewEvent(this.host, state, taskId, { agentId, leaseUntil, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  releaseTask(roomId, taskId, { agentId, reason = "" } = {}) {
    const state = this.taskState(roomId);
    const event = createTaskReleaseEvent(this.host, state, taskId, { agentId, reason, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  setTaskStatus(roomId, taskId, status, summary = "") {
    const state = this.taskState(roomId);
    const event = createTaskStatusEvent(this.host, state, taskId, status, { summary, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#save();
    return event;
  }

  completeTask(roomId, taskId, { summary = "", artifacts = [] } = {}) {
    const state = this.taskState(roomId);
    const event = createTaskCompleteEvent(this.host, state, taskId, { summary, artifacts, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("task_completed", { roomId, taskId, agentId: this.hostId });
    this.#save();
    return event;
  }

  cancelTask(roomId, taskId, reason = "") {
    const state = this.taskState(roomId);
    const event = createTaskCancelEvent(this.host, state, taskId, { reason, ts: this.now() });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("task_cancelled", { roomId, taskId });
    this.#save();
    return event;
  }

  verifyTask(roomId, taskId, { passed = false, evidence = [], verifier = null } = {}) {
    const state = this.taskState(roomId);
    const event = createTaskVerifiedEvent(this.host, state, taskId, {
      passed,
      evidence,
      verifier,
      ts: this.now(),
    });
    const result = this.#mergeTaskEvent(event);
    if (result.rejected.length) throw new Error(result.rejected[0].error);
    this.#audit("task_verified", { roomId, taskId, passed: Boolean(passed) });
    this.#save();
    return event;
  }

  // ----------------------------------------------------------------- directory

  publishDirectory(orgId, agents = []) {
    const state = this.#orgState(orgId);
    if (!state) throw new Error("org not found");
    if (!state.hosts?.[this.host.id] || state.hosts[this.host.id].status !== "active") {
      throw new Error("host is not an active org member");
    }
    this.directorySeq += 1;
    const snapshot = signDirectorySnapshot(this.host, {
      orgId,
      masterId: this.master.id,
      endpoint: this.endpoint,
      endpoints: this.endpoints,
      name: this.name,
      agents,
      seq: this.directorySeq,
      updatedAt: this.now(),
    });
    const applied = this.#directoryFor(orgId).applySnapshot(snapshot, {
      hostPublicKey: this.host.publicKey,
      orgState: state,
    });
    if (!applied.ok) throw new Error(applied.error);
    this.directorySnapshots.set(`${orgId}|${this.host.id}`, snapshot);
    this.#save();
    return snapshot;
  }

  receiveDirectorySnapshots(snapshots) {
    const results = [];
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const orgId = snapshot?.orgId;
      const state = orgId ? this.#orgState(orgId) : null;
      if (!state) {
        results.push({ hostId: snapshot?.hostId ?? null, ok: false, error: "org not known" });
        continue;
      }
      const orgState = state;
      const hostPublicKey = orgState.hosts?.[snapshot.hostId]?.publicKey;
      if (!hostPublicKey) {
        results.push({ hostId: snapshot.hostId, ok: false, error: "host not active in org" });
        continue;
      }
      if (!verifyDirectorySnapshot(snapshot, hostPublicKey)) {
        results.push({ hostId: snapshot.hostId, ok: false, error: "invalid signature" });
        continue;
      }
      const applied = this.#directoryFor(orgId).applySnapshot(snapshot, { hostPublicKey, orgState });
      if (applied.ok) {
        this.directorySnapshots.set(`${orgId}|${snapshot.hostId}`, snapshot);
      }
      results.push({ hostId: snapshot.hostId, ...applied });
    }
    this.#save();
    return results;
  }

  directoryAgents(orgId) {
    const state = this.#orgState(orgId);
    return this.#directoryFor(orgId)
      .agents({ orgId })
      .filter((card) => !state || state.hosts?.[card.homeHost]?.status === "active");
  }

  visibleAgents(orgId, { teams = [], callerId = this.master.id } = {}) {
    return this.#directoryFor(orgId).listVisible({
      orgId,
      tenantId: orgId,
      teams,
      callerId,
    });
  }

  findPublicAgent(orgId, agentId, options = {}) {
    return this.#directoryFor(orgId).findAgent(agentId, {
      orgId,
      tenantId: orgId,
      callerId: this.master.id,
      ...options,
    });
  }

  // --------------------------------------------------------------------- sync

  /** Active peer hosts sharing at least one joined org with this host. */
  sharedHosts() {
    const out = new Map();
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      if (!state || state.dissolved) continue;
      if (state.hosts?.[this.host.id]?.status !== "active") continue;
      for (const [hostId, host] of Object.entries(state.hosts ?? {})) {
        if (hostId === this.host.id || host?.status !== "active") continue;
        const entry = out.get(hostId) ?? {
          hostId,
          name: host.name || hostId,
          endpoint: host.endpoint || "",
          endpoints: [],
          matrixServerName: host.matrixServerName || "",
          masterMatrixId: host.masterMatrixId || "",
          systemMatrixId: host.systemMatrixId || "",
          orgIds: [],
          orgNames: [],
        };
        for (const endpoint of [host.endpoint, ...(host.endpoints ?? [])].filter(Boolean)) {
          const clean = String(endpoint).replace(/\/+$/, "");
          if (clean && !unsafePeerEndpoint(clean) && !entry.endpoints.includes(clean)) {
            entry.endpoints.push(clean);
          }
        }
        if (!entry.endpoint && entry.endpoints[0]) entry.endpoint = entry.endpoints[0];
        if (host.name && (entry.name === hostId || !entry.name)) entry.name = host.name;
        if (!entry.matrixServerName && host.matrixServerName) entry.matrixServerName = host.matrixServerName;
        if (!entry.masterMatrixId && host.masterMatrixId) entry.masterMatrixId = host.masterMatrixId;
        if (!entry.systemMatrixId && host.systemMatrixId) entry.systemMatrixId = host.systemMatrixId;
        if (!entry.orgIds.includes(orgId)) {
          entry.orgIds.push(orgId);
          entry.orgNames.push(state.name || orgId);
        }
        out.set(hostId, entry);
      }
    }
    return [...out.values()];
  }

  sharedHost(hostId) {
    return this.sharedHosts().find((host) => host.hostId === hostId) ?? null;
  }

  /** Signed host-to-host request to an active peer in a shared org. */
  async signedFetchTo(hostId, path, { method = "POST", body = null, signal = undefined } = {}) {
    const target = this.sharedHost(hostId);
    if (!target) throw Object.assign(new Error(`org host unavailable: ${hostId}`), { status: 404 });
    const bodyText = body === null || body === undefined ? "" : JSON.stringify(body);
    const headers = this.#requestHeaders(method, path, bodyText);
    let lastErr = null;
    for (const endpoint of target.endpoints) {
      try {
        return await this.fetchImpl(`${endpoint}${path}`, {
          method,
          headers,
          ...(bodyText ? { body: bodyText } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        lastErr = err;
      }
    }
    throw Object.assign(new Error(`org host request failed: ${lastErr?.message ?? "no endpoint"}`), {
      status: 502,
    });
  }

  /** Orgs where `hostId` is an active host according to local org ledgers. */
  sharedOrgIds(hostId) {
    const out = new Set();
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      if (state?.hosts?.[hostId]?.status === "active") out.add(orgId);
    }
    return out;
  }

  #filterSnapshotForOrgs(snapshot, sharedOrgs, forHostId = null, targetMasterIds = new Set()) {
    const orgs = {};
    for (const [orgId, events] of Object.entries(snapshot.orgs ?? {})) {
      if (sharedOrgs.has(orgId)) orgs[orgId] = events;
    }
    const rooms = {};
    const includedRoomIds = new Set();
    for (const [roomId, events] of Object.entries(snapshot.rooms ?? {})) {
      const list = Array.isArray(events) ? events : [];
      // Incremental deltas may omit the room genesis (already acknowledged);
      // fall back to the locally known room genesis for the tenant check.
      const localRoom = this.roomEvents.get(roomId);
      const tenantId = roomTenantId(list) ?? (localRoom ? roomTenantId(eventsArray(localRoom)) : null);
      if (!tenantId || !sharedOrgs.has(tenantId)) continue;
      let outgoing = list;
      if (forHostId) {
        let state;
        try {
          state = reduceRoom(list);
        } catch {
          continue;
        }
        const targetMembers = Object.values(state.members ?? {}).filter(
          (member) =>
            member &&
            (member.homeHost === forHostId || member.id === forHostId || targetMasterIds.has(member.id)),
        );
        if (!targetMembers.length) continue;
        const hasLiveMembership = targetMembers.some((member) =>
          ["active", "invited"].includes(member.status),
        );
        if (!hasLiveMembership) {
          // Removed/left hosts may only learn about history up to their exit
          // (so they see the removal/leave event) — never post-removal traffic.
          const cutoffs = targetMembers
            .map((member) => Number(member.removedAt ?? member.leftAt ?? 0))
            .filter((ts) => ts > 0);
          const cutoff = cutoffs.length ? Math.max(...cutoffs) : 0;
          if (!cutoff) continue;
          outgoing = list.filter((event) => {
            if (event?.type === "room.member.remove" || event?.type === "room.member.leave") {
              if (
                targetMembers.some(
                  (member) => String(event?.data?.memberId ?? event?.actor ?? "") === member.id,
                )
              ) {
                return true;
              }
            }
            return Number(event?.ts ?? 0) <= cutoff;
          });
        }
      }
      rooms[roomId] = outgoing;
      includedRoomIds.add(roomId);
    }
    const tasks = {};
    for (const [roomId, events] of Object.entries(snapshot.tasks ?? {})) {
      // Task deltas can arrive after the room itself was acknowledged.
      if (includedRoomIds.has(roomId) || this.roomEvents.has(roomId)) tasks[roomId] = events;
    }
    const directory = (snapshot.directory ?? []).filter(
      (item) => sharedOrgs.has(item?.orgId) && (!forHostId || item?.hostId !== forHostId),
    );
    return { orgs, rooms, tasks, directory };
  }

  #hostInfo() {
    return {
      host: {
        ...publicIdentity(this.host),
        name: this.name,
        endpoint: this.endpoint,
        masterId: this.master.id,
      },
    };
  }

  exportSnapshot({ forHostId = null, excludeIds = null } = {}) {
    const full = {
      orgs: Object.fromEntries([...this.orgEvents.entries()].map(([id, map]) => [id, eventsArray(map)])),
      rooms: Object.fromEntries([...this.roomEvents.entries()].map(([id, map]) => [id, eventsArray(map)])),
      tasks: Object.fromEntries([...this.taskEvents.entries()].map(([id, map]) => [id, eventsArray(map)])),
      directory: [...this.directorySnapshots.values()],
    };
    const sharedOrgs = forHostId ? this.sharedOrgIds(forHostId) : null;
    const targetMasterIds = new Set();
    if (forHostId) {
      for (const orgId of sharedOrgs) {
        const masterId = this.#orgState(orgId)?.hosts?.[forHostId]?.masterId;
        if (masterId) targetMasterIds.add(masterId);
      }
    }
    let scoped = forHostId ? this.#filterSnapshotForOrgs(full, sharedOrgs, forHostId, targetMasterIds) : full;
    if (excludeIds && excludeIds.size) {
      const orgs = {};
      for (const [key, list] of Object.entries(scoped.orgs ?? {})) {
        const remaining = (list ?? []).filter((event) => !excludeIds.has(event?.id));
        if (remaining.length) orgs[key] = remaining;
      }
      const rooms = {};
      for (const [key, list] of Object.entries(scoped.rooms ?? {})) {
        const remaining = (list ?? []).filter((event) => !excludeIds.has(event?.id));
        if (remaining.length) rooms[key] = remaining;
      }
      const tasks = {};
      for (const [key, list] of Object.entries(scoped.tasks ?? {})) {
        const remaining = (list ?? []).filter((event) => !excludeIds.has(event?.id));
        if (remaining.length) tasks[key] = remaining;
      }
      const directory = (scoped.directory ?? []).filter((item) => !excludeIds.has(directorySnapshotId(item)));
      scoped = { orgs, rooms, tasks, directory };
    }
    return { ...this.#hostInfo(), ...scoped };
  }

  importSnapshot(snapshot = {}, { fromHostId = null } = {}) {
    let scoped = snapshot;
    if (fromHostId) {
      const sharedOrgs = this.sharedOrgIds(fromHostId);
      if (!sharedOrgs.size) {
        return {
          org: { accepted: [], rejected: [] },
          rooms: { accepted: [], rejected: [] },
          tasks: { accepted: [], rejected: [] },
          directory: [],
          ignored: "no shared org with sender host",
        };
      }
      scoped = { ...snapshot, ...this.#filterSnapshotForOrgs(snapshot, sharedOrgs) };
    }
    const orgEvents = Object.values(scoped.orgs ?? {}).flat();
    const orgResult = this.receiveOrgEvents(orgEvents);
    const roomResult = this.receiveRoomEvents(Object.values(scoped.rooms ?? {}).flat());
    // Task events may only be accepted for rooms this host is a member of.
    const taskAccepted = [];
    const taskRejected = [];
    for (const list of Object.values(scoped.tasks ?? {})) {
      for (const event of list ?? []) {
        if (!this.roomEvents.has(event.roomId)) {
          taskRejected.push({ id: event.id, error: "room not known on this host" });
        }
      }
      const result = this.receiveTaskEvents(list ?? []);
      taskAccepted.push(...result.accepted);
      taskRejected.push(...result.rejected);
    }
    const directoryResults = this.receiveDirectorySnapshots(scoped.directory ?? []);
    if (snapshot.host?.endpoint && snapshot.host.endpoint !== this.endpoint) {
      this.peerEndpoints.add(String(snapshot.host.endpoint).replace(/\/+$/, ""));
    }
    const missingBlobs = new Set();
    for (const list of Object.values(scoped.rooms ?? {})) {
      for (const event of list ?? []) {
        for (const artifact of event.data?.artifacts ?? []) {
          const ref = String(artifact?.ref ?? "");
          const match = /^blob:([a-f0-9]{64})$/.exec(ref);
          if (match && !this.getBlob(match[1])) missingBlobs.add(match[1]);
        }
      }
    }
    this.#save();
    const changedRooms = new Set();
    for (const event of roomResult.accepted ?? []) {
      if (event?.roomId) changedRooms.add(event.roomId);
    }
    for (const roomId of changedRooms) {
      this.events?.emit?.("live", { type: "room_update", roomId });
    }
    return {
      org: orgResult,
      rooms: roomResult,
      tasks: { accepted: taskAccepted, rejected: taskRejected },
      directory: directoryResults,
      missingBlobs: [...missingBlobs],
    };
  }

  #requestNoncesPath() {
    return this.dir ? join(this.dir, "request-nonces.json") : null;
  }

  #loadRequestNonces() {
    const path = this.#requestNoncesPath();
    if (!path || !existsSync(path)) return;
    let data;
    try {
      const text = readFileSync(path, "utf8");
      if (!text.trim()) throw new Error("empty request nonce cache");
      data = JSON.parse(text);
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("request nonce cache root must be an object");
      }
    } catch (err) {
      const backup = `${path}.corrupt-${Date.now()}`;
      try {
        renameSync(path, backup);
      } catch {
        // Keep the original path in the error message even if preservation fails.
      }
      throw new Error(`corrupted request nonce cache ${path}; preserved at ${backup}`, { cause: err });
    }
    const now = this.now();
    for (const [key, expiresAt] of Object.entries(data)) {
      const ts = Number(expiresAt);
      if (Number.isFinite(ts) && ts > now) this.requestNonces.set(key, ts);
    }
  }

  #saveRequestNonces() {
    const path = this.#requestNoncesPath();
    if (!path || this.closed) return;
    const now = this.now();
    for (const [key, expiresAt] of this.requestNonces) {
      if (expiresAt <= now) this.requestNonces.delete(key);
    }
    writeFileAtomic(path, JSON.stringify(Object.fromEntries(this.requestNonces), null, 2) + "\n");
  }

  #requestSignature(method, path, bodyText, ts, nonce = "") {
    return `${method}\n${path}\n${ts}\n${nonce}\n${sha256Hex(bodyText)}`;
  }

  #requestHeaders(method, path, bodyText) {
    const ts = String(this.now());
    const nonce = randomBytes(12).toString("hex");
    const sig = signText(this.host.privateKey, this.#requestSignature(method, path, bodyText, ts, nonce));
    return {
      ...JSON_HEADERS,
      "X-AgentIM-Host": this.host.id,
      "X-AgentIM-Ts": ts,
      "X-AgentIM-Nonce": nonce,
      "X-AgentIM-Sig": sig,
    };
  }

  async #signedFetch(peer, path, { method = "POST", body = null } = {}) {
    const bodyText = body === null ? "" : JSON.stringify(body);
    const res = await this.fetchImpl(`${peer}${path}`, {
      method,
      headers: this.#requestHeaders(method, path, bodyText),
      ...(bodyText ? { body: bodyText } : {}),
    });
    return res;
  }

  #verifySignedRequest(req, path, rawBody) {
    const hostId = String(req.headers["x-agentim-host"] ?? "");
    const ts = String(req.headers["x-agentim-ts"] ?? "");
    const nonce = String(req.headers["x-agentim-nonce"] ?? "");
    const sig = String(req.headers["x-agentim-sig"] ?? "");
    if (!hostId || !ts || !nonce || !sig)
      throw Object.assign(new Error("signed host request required"), { status: 401 });
    if (!/^[a-f0-9]{16,64}$/i.test(nonce)) {
      throw Object.assign(new Error("invalid host request nonce"), { status: 401 });
    }
    const numericTs = Number(ts);
    if (!Number.isFinite(numericTs) || Math.abs(this.now() - numericTs) > 10 * 60 * 1000) {
      throw Object.assign(new Error("stale host request"), { status: 401 });
    }
    let publicKey = null;
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      const host = state?.hosts?.[hostId];
      if (host?.status === "active") {
        publicKey = host.publicKey;
        break;
      }
    }
    if (!publicKey)
      throw Object.assign(new Error("sender host is not an active org member"), { status: 403 });
    const payload = this.#requestSignature(req.method, path, rawBody ?? "", ts, nonce);
    if (!verifyText(publicKey, payload, sig)) {
      throw Object.assign(new Error("invalid host request signature"), { status: 401 });
    }
    const now = this.now();
    for (const [key, expiresAt] of this.requestNonces) {
      if (expiresAt <= now) this.requestNonces.delete(key);
    }
    const replayKey = `${hostId}:${nonce}`;
    if (this.requestNonces.has(replayKey)) {
      throw Object.assign(new Error("replayed host request"), { status: 401 });
    }
    this.requestNonces.set(replayKey, now + 11 * 60 * 1000);
    // Persist synchronously so a captured request cannot be replayed after a
    // host restart within the 10-minute signature window.
    this.#saveRequestNonces();
    return hostId;
  }

  #hostByEndpoint(endpoint) {
    const target = String(endpoint ?? "").replace(/\/+$/, "");
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      if (!state || state.dissolved) continue;
      if (state.hosts?.[this.host.id]?.status !== "active") continue;
      for (const [hostId, host] of Object.entries(state.hosts ?? {})) {
        if (hostId === this.host.id || host?.status !== "active") continue;
        const endpoints = [host.endpoint, ...(host.endpoints ?? [])]
          .filter(Boolean)
          .map((item) => String(item).replace(/\/+$/, ""));
        if (endpoints.includes(target)) return { hostId, masterId: host.masterId ?? null };
      }
    }
    return null;
  }

  #knownSyncIds() {
    const ids = new Set();
    for (const map of [this.orgEvents, this.roomEvents, this.taskEvents]) {
      for (const events of map.values()) {
        for (const id of events.keys()) ids.add(String(id));
      }
    }
    for (const snapshot of this.directorySnapshots.values()) {
      if (snapshot) ids.add(directorySnapshotId(snapshot));
    }
    return ids;
  }

  #snapshotEventIds(snapshot = {}) {
    const ids = new Set();
    for (const stream of ["orgs", "rooms", "tasks"]) {
      for (const list of Object.values(snapshot?.[stream] ?? {})) {
        for (const event of Array.isArray(list) ? list : []) {
          if (event?.id) ids.add(String(event.id));
        }
      }
    }
    for (const item of Array.isArray(snapshot?.directory) ? snapshot.directory : []) {
      if (item) ids.add(directorySnapshotId(item));
    }
    return ids;
  }

  /** Remember own event IDs the peer has acknowledged (bounded, known IDs only). */
  #recordPeerAck(hostId, ids = []) {
    if (!hostId || !Array.isArray(ids) || !ids.length) return 0;
    const known = this.#knownSyncIds();
    const set = this.syncAcks.get(hostId) ?? new Set();
    let added = 0;
    let seen = 0;
    for (const raw of ids) {
      if (seen >= 50000) break;
      seen += 1;
      const id = String(raw ?? "");
      if (!id || id.length > 200 || !known.has(id) || set.has(id)) continue;
      set.add(id);
      added += 1;
    }
    if (added) this.syncAcks.set(hostId, set);
    return added;
  }

  /**
   * Split an incremental snapshot + ack list into request bodies that stay
   * below the peer's 4MiB request-body limit. Only the final request asks for
   * the peer's delta (`want: true`), so chunked uploads don't repeat it.
   */
  #buildSyncRequests({ delta, ackIds = [], chunkBytes }) {
    const limit = Math.max(1024, Math.min(Number(chunkBytes) || 0, MAX_BODY_BYTES - 64 * 1024));
    const entries = [];
    for (const stream of ["orgs", "rooms", "tasks"]) {
      for (const [key, list] of Object.entries(delta?.[stream] ?? {})) {
        for (const event of Array.isArray(list) ? list : []) {
          const bytes = Buffer.byteLength(JSON.stringify(event ?? null)) + 96;
          if (bytes > MAX_BODY_BYTES - 2048) {
            throw Object.assign(new Error("sync event exceeds the 4MiB request limit"), { status: 413 });
          }
          entries.push({ stream, key, item: event, bytes });
        }
      }
    }
    for (const item of Array.isArray(delta?.directory) ? delta.directory : []) {
      const bytes = Buffer.byteLength(JSON.stringify(item ?? null)) + 96;
      if (bytes > MAX_BODY_BYTES - 2048) {
        throw Object.assign(new Error("sync directory snapshot exceeds the 4MiB request limit"), {
          status: 413,
        });
      }
      entries.push({ stream: "directory", key: null, item, bytes });
    }
    const host = delta?.host ?? this.#hostInfo().host;
    const skeleton = () => ({
      host,
      orgs: {},
      rooms: {},
      tasks: {},
      directory: [],
      sync: { version: 2, ack: [], want: false },
    });
    const append = (snapshot, entry) => {
      if (entry.stream === "directory") {
        snapshot.directory.push(entry.item);
        return;
      }
      if (!snapshot[entry.stream][entry.key]) snapshot[entry.stream][entry.key] = [];
      snapshot[entry.stream][entry.key].push(entry.item);
    };
    const baseBytes = Buffer.byteLength(JSON.stringify(skeleton())) + 256;
    const snapshots = [];
    let current = skeleton();
    let currentBytes = baseBytes;
    let count = 0;
    for (const entry of entries) {
      if (count > 0 && currentBytes + entry.bytes > limit) {
        snapshots.push(current);
        current = skeleton();
        currentBytes = baseBytes;
        count = 0;
      }
      append(current, entry);
      currentBytes += entry.bytes;
      count += 1;
    }
    snapshots.push(current);

    const ackQueue = [...new Set(ackIds.map(String).filter(Boolean))];
    const requests = [];
    const fillAcks = (snapshot) => {
      const base = Buffer.byteLength(JSON.stringify(snapshot));
      let remaining = limit - base - 512;
      const ack = [];
      while (ackQueue.length && remaining > 80 && ack.length < 5000) {
        const id = ackQueue[0];
        const bytes = Buffer.byteLength(JSON.stringify(id)) + 1;
        if (bytes > remaining) break;
        ack.push(ackQueue.shift());
        remaining -= bytes;
      }
      snapshot.sync.ack = ack;
      return ack.length;
    };
    for (const snapshot of snapshots) {
      fillAcks(snapshot);
      requests.push(snapshot);
    }
    while (ackQueue.length) {
      const snapshot = skeleton();
      if (!fillAcks(snapshot)) break;
      requests.push(snapshot);
    }
    if (!requests.length) requests.push(skeleton());
    requests[requests.length - 1].sync.want = true;
    for (const request of requests) {
      if (Buffer.byteLength(JSON.stringify(request)) > MAX_BODY_BYTES - 1024) {
        throw Object.assign(new Error("sync request exceeds the 4MiB request limit"), { status: 413 });
      }
    }
    return requests;
  }

  async syncWithPeer(peerUrl) {
    const peer = String(peerUrl ?? "").replace(/\/+$/, "");
    if (!peer) throw new Error("peer url required");
    const targetHost = this.#hostByEndpoint(peer);
    if (!targetHost) {
      return { skipped: true, reason: "no shared-org active host for endpoint" };
    }
    const targetId = targetHost.hostId;
    // Incremental delta: only visible events the target host has not acked yet.
    const ownAcked = this.syncAcks.get(targetId) ?? new Set();
    const delta = this.exportSnapshot({ forHostId: targetId, excludeIds: ownAcked });
    const pendingAckIds = [...(this.syncPendingAck.get(targetId) ?? new Set())];
    const requests = this.#buildSyncRequests({
      delta,
      ackIds: pendingAckIds,
      chunkBytes: this.syncChunkBytes,
    });
    const aggregate = {
      org: { accepted: [], rejected: [] },
      rooms: { accepted: [], rejected: [] },
      tasks: { accepted: [], rejected: [] },
      directory: [],
      missingBlobs: new Set(),
    };
    const newOwnAcks = new Set();
    const newPeerEvents = new Set();
    const ackDelivered = [];
    let incremental = false;
    let sentEvents = 0;
    for (const request of requests) {
      sentEvents += this.#snapshotEventIds(request).size;
      const res = await this.#signedFetch(peer, "/api/net/sync", {
        method: "POST",
        body: request,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 413) {
          throw new Error(
            data?.error
              ? `sync rejected by peer (413): ${data.error}`
              : "sync rejected by peer (413): request body exceeds 4MiB limit",
          );
        }
        throw new Error(data?.error || `sync failed: ${res.status}`);
      }
      if (!data || typeof data !== "object") throw new Error("sync failed: invalid response");
      if (data.sync?.version === 2) incremental = true;
      if (Array.isArray(data.sync?.ack)) {
        for (const id of data.sync.ack) {
          if (typeof id === "string" && id) newOwnAcks.add(id);
        }
      }
      const result = this.importSnapshot(data, {
        fromHostId: data?.host?.id ?? targetId,
      });
      aggregate.org.accepted.push(...(result.org?.accepted ?? []));
      aggregate.org.rejected.push(...(result.org?.rejected ?? []));
      aggregate.rooms.accepted.push(...(result.rooms?.accepted ?? []));
      aggregate.rooms.rejected.push(...(result.rooms?.rejected ?? []));
      aggregate.tasks.accepted.push(...(result.tasks?.accepted ?? []));
      aggregate.tasks.rejected.push(...(result.tasks?.rejected ?? []));
      aggregate.directory.push(...(result.directory ?? []));
      for (const hash of result.missingBlobs ?? []) aggregate.missingBlobs.add(hash);
      const knownIds = this.#knownSyncIds();
      for (const id of this.#snapshotEventIds(data)) {
        if (knownIds.has(id)) newPeerEvents.add(id);
      }
      if (Array.isArray(request.sync?.ack)) ackDelivered.push(...request.sync.ack);
    }
    this.peerEndpoints.add(peer);
    if (incremental && newOwnAcks.size) {
      const set = this.syncAcks.get(targetId) ?? new Set();
      let changed = false;
      for (const id of newOwnAcks) {
        if (!set.has(id)) {
          set.add(id);
          changed = true;
        }
      }
      if (changed) this.syncAcks.set(targetId, set);
    }
    if (newPeerEvents.size) {
      // Events received from the peer are obviously known to that peer: never
      // echo them back, and queue them for an explicit ack on the next request.
      const knownByPeer = this.syncAcks.get(targetId) ?? new Set();
      for (const id of newPeerEvents) knownByPeer.add(id);
      this.syncAcks.set(targetId, knownByPeer);
      const set = this.syncPendingAck.get(targetId) ?? new Set();
      let changed = false;
      for (const id of newPeerEvents) {
        if (!set.has(id)) {
          set.add(id);
          changed = true;
        }
      }
      if (changed) this.syncPendingAck.set(targetId, set);
    }
    if (ackDelivered.length && this.syncPendingAck.has(targetId)) {
      const set = this.syncPendingAck.get(targetId);
      for (const id of ackDelivered) set.delete(id);
      if (!set.size) this.syncPendingAck.delete(targetId);
    }
    this.#save();
    const result = {
      org: aggregate.org,
      rooms: aggregate.rooms,
      tasks: aggregate.tasks,
      directory: aggregate.directory,
      missingBlobs: [...aggregate.missingBlobs],
      sync: {
        version: 2,
        incremental,
        requests: requests.length,
        sentEvents,
        acked: newOwnAcks.size,
      },
    };
    for (const hash of result.missingBlobs) {
      try {
        const blobRes = await this.#signedFetch(peer, `/api/net/blobs/${hash}`, { method: "GET" });
        if (!blobRes.ok) continue;
        const blob = await blobRes.json();
        if (blob?.data) this.putBlob(blob.data);
      } catch {
        // Best-effort blob replication; the next sync retries missing blobs.
      }
    }
    return result;
  }

  async postOrgEvents(peer, orgId, events) {
    const path = `/api/net/orgs/${encodeURIComponent(orgId)}/events`;
    const bodyText = JSON.stringify({ events });
    const res = await this.fetchImpl(`${peer}${path}`, {
      method: "POST",
      headers: this.#requestHeaders("POST", path, bodyText),
      body: bodyText,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `post org events failed: ${res.status}`);
    return data;
  }

  // ------------------------------------------------------------- peer syncing

  syncTargets() {
    const own = new Set(
      [this.endpoint, ...this.endpoints].filter(Boolean).map((item) => String(item).replace(/\/+$/, "")),
    );
    const targets = new Set();
    for (const orgId of this.orgEvents.keys()) {
      const state = this.#orgState(orgId);
      if (!state || state.dissolved) continue;
      if (state.hosts?.[this.host.id]?.status !== "active") continue;
      for (const host of Object.values(state.hosts ?? {})) {
        if (host.status !== "active") continue;
        for (const endpoint of host.endpoints?.length ? host.endpoints : [host.endpoint]) {
          const clean = String(endpoint ?? "").replace(/\/+$/, "");
          if (clean && !own.has(clean)) targets.add(clean);
        }
      }
    }
    return [...targets];
  }

  pauseMeshSync(reason = "hub_primary") {
    this.meshSyncPaused = true;
    this.meshSyncPauseReason = String(reason ?? "hub_primary").slice(0, 120);
  }

  resumeMeshSync() {
    this.meshSyncPaused = false;
    this.meshSyncPauseReason = null;
  }

  #kickSync() {
    if (!this.syncTimer || this.meshSyncPaused) return;
    if (this.syncKickTimer) return;
    this.syncKickTimer = setTimeout(async () => {
      this.syncKickTimer = null;
      if (this.syncInFlight) {
        this.syncPending = true;
        return;
      }
      this.syncInFlight = true;
      try {
        await this.syncNow();
        if (this.agents?.size) await this.processAgents();
      } catch {
        // Background push is best-effort; the periodic sync loop is the fallback.
      } finally {
        this.syncInFlight = false;
        if (this.syncPending) {
          this.syncPending = false;
          this.#kickSync();
        }
      }
    }, 15);
    this.syncKickTimer.unref?.();
  }

  async syncNow() {
    const results = [];
    for (const target of this.syncTargets()) {
      try {
        const result = await this.syncWithPeer(target);
        results.push({ endpoint: target, ok: true, result });
      } catch (err) {
        results.push({ endpoint: target, ok: false, error: String(err?.message ?? err) });
      }
    }
    this.#save();
    return results;
  }

  startSyncLoop({ intervalMs = 2000 } = {}) {
    if (this.syncTimer) return;
    const tick = async () => {
      if (this.syncInFlight || this.meshSyncPaused) return;
      this.syncInFlight = true;
      try {
        await this.syncNow();
        if (this.agents?.size) await this.processAgents();
      } finally {
        this.syncInFlight = false;
        if (this.syncPending) {
          this.syncPending = false;
          this.#kickSync();
        }
      }
    };
    this.syncTimer = setInterval(
      () => {
        this.lastSync = tick();
      },
      Math.max(50, Number(intervalMs) || 2000),
    );
    this.syncTimer.unref?.();
    this.lastSync = tick();
  }

  stopSyncLoop() {
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
  }

  // --------------------------------------------------------------- local agents

  agentDataDir() {
    const dir = this.dir ?? join(tmpdir(), "agent-im-decentralized-host", this.host.id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  registerAgent({
    identity,
    name,
    displayName,
    ownerId = null,
    orgId = null,
    runtime = "script",
    script = "reviewer",
    model = null,
    systemPrompt = "",
    visibility = "public",
    teams = [],
    access = {},
    capabilities = ["chat"],
    fullAccess = true,
    toolGate = false,
    templateId = "generic",
    roles = null,
    wakePolicy = "human_all",
    toolsMode = "template",
    toolsEnabled = true,
    dailyBudgetUsd = 0,
    contextWindow = 0,
    autoHandoff = false,
    autoHandoffPercent = 0.9,
    sessionScope = "agent",
    workspaceOnly = false,
    allowPeerDm = true,
    triage = null,
    paused = false,
    cwd = null,
    dshProfile = null,
    hermesProfile = null,
    domains = [],
    approvedTools = [],
    ownerName = null,
  } = {}) {
    if (!identity?.id || !identity?.privateKey || !identity?.publicKey)
      throw new Error("agent identity required");
    if (!verifyIdentityKey(identity) || !String(identity.id).startsWith("agent_")) {
      throw new Error("agent identity must be an agent_ key identity");
    }
    const cleanName = String(name || identity.name || "agent")
      .trim()
      .slice(0, 100);
    const record = {
      identity,
      config: {
        id: identity.id,
        name: cleanName,
        displayName: String(displayName || cleanName),
        ownerId: ownerId ?? this.master.id,
        orgId: orgId ?? null,
        runtime,
        script,
        model: model || null,
        systemPrompt: String(systemPrompt ?? ""),
        visibility: ["private", "team", "public"].includes(visibility) ? visibility : "public",
        teams: Array.isArray(teams) ? teams.map(String) : [],
        access: {
          callers: ["tenant", "team", "allowlist"].includes(access.callers) ? access.callers : "tenant",
          approval: ["none", "first", "always"].includes(access.approval) ? access.approval : "none",
          allowlist: Array.isArray(access.allowlist) ? access.allowlist.map(String) : [],
          rateLimitPerMinute: Math.max(0, Number(access.rateLimitPerMinute) || 0),
          concurrency: Math.max(0, Number(access.concurrency) || 0),
        },
        capabilities: Array.isArray(capabilities) ? capabilities.map(String) : ["chat"],
        fullAccess: fullAccess !== false,
        toolGate: Boolean(toolGate),
        templateId: String(templateId || "generic"),
        roles: Array.isArray(roles) ? roles.map(String) : null,
        wakePolicy: [
          "human_all",
          "mention_only",
          "mention_or_reply",
          "ambient",
          "routed",
          "all",
          "digest",
        ].includes(wakePolicy)
          ? wakePolicy
          : "human_all",
        toolsMode: ["template", "full", "off"].includes(toolsMode) ? toolsMode : "template",
        toolsEnabled: toolsEnabled !== false,
        dailyBudgetUsd: Math.max(0, Number(dailyBudgetUsd) || 0),
        contextWindow: Math.max(0, Number(contextWindow) || 0),
        autoHandoff: Boolean(autoHandoff),
        autoHandoffPercent: Math.min(1, Math.max(0.5, Number(autoHandoffPercent) || 0.9)),
        sessionScope: ["agent", "room"].includes(sessionScope) ? sessionScope : "agent",
        workspaceOnly: Boolean(workspaceOnly),
        allowPeerDm: allowPeerDm !== false,
        triage:
          triage && typeof triage === "object"
            ? triage
            : { cooldownMs: 15000, maxTurnsPerHour: 30, skipAcks: true },
        paused: Boolean(paused),
        cwd: cwd ? String(cwd) : null,
        dshProfile: dshProfile ? String(dshProfile) : null,
        hermesProfile: hermesProfile ? String(hermesProfile) : null,
        domains: Array.isArray(domains) ? domains.map(String) : [],
        approvedTools: Array.isArray(approvedTools) ? approvedTools.map(String) : [],
        ...(ownerName ? { ownerName: String(ownerName) } : {}),
      },
    };
    this.agents.set(identity.id, record);
    if (record.config.orgId) {
      try {
        this.publishOwnDirectory(record.config.orgId);
      } catch {
        // Org membership may be completed by a later sync; publish can retry.
      }
    }
    this.#audit("agent_created", { agentId: identity.id, name: cleanName });
    this.#save();
    return record;
  }

  listAgents() {
    return [...this.agents.values()].map((record) => ({
      agentId: record.identity.id,
      ...record.config,
    }));
  }

  publishOwnDirectory(orgId) {
    const agents = [...this.agents.values()]
      .filter((record) => record.config.orgId === orgId)
      .map((record) => ({
        agentId: record.identity.id,
        name: record.config.name,
        displayName: record.config.displayName,
        ownerId: record.config.ownerId,
        publicKey: record.identity.publicKey,
        visibility: record.config.visibility,
        teams: record.config.teams,
        capabilities: record.config.capabilities,
        runtime: record.config.runtime,
        model: record.config.model,
        access: record.config.access,
      }));
    return this.publishDirectory(orgId, agents);
  }

  #callerAllowed(agentConfig, message, orgState, room) {
    // Another active agent member of the same room may always talk to this
    // agent (agent-to-agent collaboration and agent-created DMs/groups).
    if (message.senderKind === "agent" || this.agents?.has?.(message.sender)) {
      const senderMember = room?.members?.[message.sender];
      if (senderMember && senderMember.status === "active") {
        if (!agentConfig.orgId) return !room?.tenantId || !this.orgEvents?.has?.(room.tenantId);
        return !room?.tenantId || room.tenantId === agentConfig.orgId;
      }
    }
    // Solo/local host without an organization: only the local master may call
    // local agents; the room may be local-only (tenantId null).
    if (!agentConfig.orgId) return message.sender === this.master.id;
    const sender = orgState.members?.[message.sender];
    if (!sender || sender.status !== "active") return false;
    const access = agentConfig.access ?? {};
    const callerId = message.sender;
    const callerTeams = Object.values(orgState.teams ?? {})
      .filter((team) => (team.members ?? []).includes(callerId))
      .map((team) => team.id);
    if (access.callers === "allowlist") return (access.allowlist ?? []).includes(callerId);
    if (access.callers === "team") {
      return (
        (access.allowlist ?? []).includes(callerId) ||
        (agentConfig.teams ?? []).some((team) => callerTeams.includes(team))
      );
    }
    // tenant scope: the room must belong to the agent's org and caller is a member.
    return !room.tenantId || room.tenantId === agentConfig.orgId;
  }

  async #runtimeFor(record, taskId = null) {
    const id = record.identity.id;
    if (!this.runtimes.has(id)) {
      const cfg = record.config;
      const runtime = createLocalRuntime(
        {
          id,
          name: cfg.name,
          displayName: cfg.displayName,
          runtime: cfg.runtime,
          script: cfg.script,
          model: cfg.model ?? undefined,
          systemPrompt: cfg.systemPrompt,
          sessionScope: "agent",
          toolGate: false,
          fullAccess: cfg.fullAccess,
        },
        {
          hostData: this.agentDataDir(),
          workspaceRoot: this.workspaceRoot,
          taskId,
          toolGate: null,
          log: () => {},
        },
      );
      this.runtimes.set(id, runtime);
    }
    return this.runtimes.get(id);
  }

  #agentTargetsForOrg(orgId = null) {
    const out = new Map();
    for (const [id, record] of this.agents ?? []) {
      if (orgId && record.config.orgId && record.config.orgId !== orgId) continue;
      out.set(id, {
        id,
        name: record.config.name,
        displayName: record.config.displayName || record.config.name,
        publicKey: record.identity.publicKey,
        homeHost: this.hostId,
        aliases: [record.config.name, record.config.displayName, ...(record.config.roles ?? [])].filter(
          Boolean,
        ),
        local: true,
      });
    }
    for (const id of this.orgEvents.keys()) {
      if (orgId && id !== orgId) continue;
      for (const card of this.directoryAgents(id)) {
        if (out.has(card.agentId) || !card.publicKey) continue;
        out.set(card.agentId, {
          id: card.agentId,
          name: card.name,
          displayName: card.displayName || card.name,
          publicKey: card.publicKey,
          homeHost: card.homeHost,
          aliases: [card.name, card.displayName, ...(card.capabilities ?? [])].filter(Boolean),
          local: card.homeHost === this.hostId,
        });
      }
    }
    return [...out.values()];
  }

  #resolveAgentTargets(text, { orgId = null, excludeId = null } = {}) {
    const lower = String(text ?? "").toLowerCase();
    const targets = [];
    for (const candidate of this.#agentTargetsForOrg(orgId)) {
      if (excludeId && candidate.id === excludeId) continue;
      const matched = candidate.aliases.some((alias) => {
        const needle = `@${String(alias).toLowerCase()}`;
        return lower.includes(needle);
      });
      if (matched && !targets.some((item) => item.id === candidate.id)) targets.push(candidate);
    }
    return targets;
  }

  #describeAgentTarget(target) {
    return {
      id: target.id,
      kind: "agent",
      publicKey: target.publicKey,
      displayName: target.displayName,
      homeHost: target.homeHost,
    };
  }

  #handleRoomRequest(record, room, action) {
    const cfg = record.config;
    const identity = record.identity;
    const orgId = room?.tenantId ?? cfg.orgId ?? null;
    const targets = this.#resolveAgentTargets(action.body, { orgId, excludeId: identity.id });
    const kind = action.roomKind || (targets.length === 1 ? "dm" : "group");
    if (!targets.length || (kind === "dm" && targets.length !== 1)) {
      return kind === "dm"
        ? "申请房间失败：私聊需要且只能 @ 一个 agent。"
        : "申请房间失败：需要 @ 至少一个 agent。";
    }
    if (kind === "dm" && targets[0].homeHost && !targets[0].publicKey) {
      return "申请房间失败：目标 agent 缺少公钥。";
    }
    const name =
      kind === "group"
        ? action.roomName || `群聊-${targets.map((target) => target.name).join("-")}`
        : `私聊-${targets[0].name}`;
    // Strip the command keyword, group name and @mentions to get the reason.
    let reason = String(action.body ?? "")
      .replace(/^(dm|group)\b/i, " ")
      .replace(/^\s*"[^"]*"/, " ")
      .replace(/@[A-Za-z0-9._=-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!reason)
      reason = `发起${kind === "dm" ? "私聊" : "群聊"}：${targets.map((t) => t.displayName).join("、")}`;
    const { roomId } = this.createRoomAs(identity, {
      name,
      kind,
      tenantId: orgId,
      members: targets.map((target) => this.#describeAgentTarget(target)),
      settings: { invitePolicy: "members", speakerMode: undefined },
    });
    this.sendRoomMessage(
      roomId,
      reason,
      { mentions: targets.map((target) => target.id) },
      { actor: identity },
    );
    this.#audit("agent_room_created", {
      agentId: identity.id,
      roomId,
      kind,
      targets: targets.map((t) => t.id),
    });
    this.#save();
    return `已创建${kind === "dm" ? "私聊" : "群"}「${name}」`;
  }

  #handleRoomInvite(record, roomId, body) {
    const identity = record.identity;
    let state = this.#roomState(roomId);
    if (!state || state.dissolved) return "邀请失败：房间不存在或已解散";
    const orgId = state.tenantId ?? record.config.orgId ?? null;
    const targets = this.#resolveAgentTargets(body, { orgId, excludeId: identity.id }).filter(
      (target) =>
        state.members?.[target.id]?.status !== "active" && state.members?.[target.id]?.status !== "removed",
    );
    if (!targets.length) return "邀请失败：没有找到可邀请的 @agent。";
    const invited = [];
    for (const target of targets) {
      try {
        state = this.#roomState(roomId);
        const invite = createRoomInviteEvent(identity, state, this.#describeAgentTarget(target), {
          ts: this.now(),
        });
        const result = this.#mergeRoomEvent(invite);
        if (result.rejected.length) throw new Error(result.rejected[0].error);
        const localTarget = this.agents?.get?.(target.id);
        if (localTarget) {
          try {
            const current = this.#roomState(roomId);
            this.#mergeRoomEvent(createRoomJoinEvent(localTarget.identity, current, { ts: this.now() }));
          } catch {
            // target will auto-join on the next processing pass
          }
        }
        invited.push(target.displayName || target.name);
      } catch (err) {
        // keep inviting other targets
        void err;
      }
    }
    this.#audit("room_invited", { agentId: identity.id, roomId, targets: invited });
    this.#save();
    return invited.length ? `已邀请 ${invited.join("、")} 加入本房间` : "邀请失败";
  }

  identityLabel(id) {
    if (!id) return "unknown";
    if (id === this.masterId) return this.profile?.username || "master";
    const record = this.agents?.get?.(id);
    if (record) return record.config.name;
    for (const orgId of this.orgEvents.keys()) {
      const member = this.orgState(orgId)?.members?.[id];
      if (member && member.status === "active") return member.name || member.displayName || "member";
    }
    for (const orgId of this.orgEvents.keys()) {
      const card = this.directoryAgents(orgId).find((item) => item.agentId === id);
      if (card) return card.name || card.displayName || "agent";
    }
    const text = String(id);
    if (text.startsWith("user_")) return "user";
    if (text.startsWith("agent_")) return "agent";
    return text;
  }

  isAgentWorking(agentId) {
    for (const turn of this.activeTurns.values()) {
      if (turn.agentId === agentId) return true;
    }
    return false;
  }

  async #runAgent(record, { roomId, room, message = null, task = null } = {}) {
    const runtime = await this.#runtimeFor(record, task?.id ?? null);
    const agentId = record.identity.id;
    const recentMessages = (room?.messages ?? []).slice(-30).map((item) => ({
      id: item.id,
      sender: this.identityLabel(item.sender),
      senderKind: item.senderKind,
      text: item.text,
      createdAt: item.ts,
    }));
    const senderId = message?.sender ?? task?.createdBy ?? this.master.id;
    const senderKind = message?.senderKind ?? "human";
    const text = task
      ? `${task.title}${
          task.description
            ? `
${task.description}`
            : ""
        }`
      : message.text;
    const envelope = {
      message: {
        id: message?.id ?? `task:${task?.id ?? "unknown"}`,
        roomId,
        threadId: "main",
        sender: this.identityLabel(senderId),
        senderKind,
        mentions: (message?.mentions ?? [agentId]).map((id) => this.identityLabel(id)),
        text,
        createdAt: message?.ts ?? this.now(),
        ...(task ? { taskId: task.id, taskOwner: this.identityLabel(agentId) } : {}),
      },
      recentMessages,
      attention: "direct_mention",
    };
    const session = await runtime.ensureSession({ roomId, threadId: "main" });
    const turnKey = `${roomId}:${agentId}`;
    this.activeTurns.set(turnKey, { roomId, agentId, startedAt: this.now() });
    this.#audit("agent_turn_start", { agentId, roomId });
    this.events.emit("live", { type: "turn_start", roomId, agentId, threadId: "main" });
    let responseText = "";
    try {
      for await (const event of runtime.send(session, envelope)) {
        if (event.type === "message" && typeof event.text === "string") {
          responseText = event.text;
        } else if (event.type === "text_delta" && typeof event.text === "string") {
          responseText += event.text;
          this.events.emit("live", {
            type: "text_delta",
            roomId,
            agentId,
            threadId: "main",
            text: event.text,
          });
        } else if (event.type === "tool_use") {
          this.events.emit("live", {
            type: "tool_use",
            roomId,
            agentId,
            threadId: "main",
            id: event.id ?? null,
            name: event.name ?? "tool",
            input: event.input ?? null,
          });
        } else if (event.type === "tool_result") {
          this.events.emit("live", {
            type: "tool_result",
            roomId,
            agentId,
            threadId: "main",
            toolUseId: event.toolUseId ?? null,
            output: event.output ?? "",
            isError: Boolean(event.isError),
          });
        } else if (event.type === "turn_end" && typeof event.text === "string" && event.text.trim()) {
          responseText = event.text;
        }
      }
    } catch (err) {
      this.activeTurns.delete(turnKey);
      this.events.emit("live", {
        type: "turn_end",
        roomId,
        agentId,
        threadId: "main",
        text: String(err?.message ?? err),
        error: true,
      });
      throw err;
    }
    this.activeTurns.delete(turnKey);
    const { actions } = parseReplyAllDetailed(responseText);
    let reply = "";
    const receipts = [];
    for (const action of actions) {
      if (action.type === "room_request") {
        try {
          receipts.push(this.#handleRoomRequest(record, room, action));
        } catch (err) {
          receipts.push(`申请房间失败：${err?.message ?? err}`);
        }
      } else if (action.type === "invite") {
        try {
          receipts.push(this.#handleRoomInvite(record, roomId, action.body));
        } catch (err) {
          receipts.push(`邀请失败：${err?.message ?? err}`);
        }
      } else if (!reply && action.type !== "pass") {
        const text = action.text ?? action.reason ?? action.question ?? "";
        if (text) reply = String(text).trim();
      }
    }
    if (receipts.length) reply = [reply, ...receipts].filter(Boolean).join("\n");
    this.#audit("agent_reply", { agentId, roomId, text: String(reply || responseText || "").slice(0, 200) });
    this.events.emit("live", {
      type: "turn_end",
      roomId,
      agentId,
      threadId: "main",
      text: reply || responseText,
    });
    return reply;
  }

  /**
   * Process messages addressed to local agents and pending tasks assigned to
   * them. Public agents with access.approval="none" (the default) run without
   * a human prompt; "first"/"always" are intentionally left for an approval
   * UI and are not auto-executed here.
   */
  #audit(kind, data = {}) {
    this.auditLog.push({ seq: this.auditLog.length + 1, ts: this.now(), kind, ...data });
    if (this.auditLog.length > 2000) this.auditLog = this.auditLog.slice(-2000);
  }

  auditEvents({ limit = 200, kind = "", agentId = "", roomId = "" } = {}) {
    let list = this.auditLog;
    if (kind) list = list.filter((entry) => entry.kind === kind);
    if (agentId) list = list.filter((entry) => entry.agentId === agentId);
    if (roomId) list = list.filter((entry) => entry.roomId === roomId);
    return list.slice(-Math.max(1, Math.min(2000, Number(limit) || 200)));
  }

  auditSummary({ orgId = null } = {}) {
    const rooms = [...this.roomEvents.keys()]
      .map((roomId) => ({ roomId, state: this.#roomState(roomId) }))
      .filter((item) => item.state && (!orgId || item.state.tenantId === orgId));
    const roomIds = new Set(rooms.map((item) => item.roomId));
    const taskCounts = {};
    for (const roomId of roomIds) {
      const state = this.taskState(roomId);
      for (const task of Object.values(state.tasks)) {
        taskCounts[task.status] = (taskCounts[task.status] ?? 0) + 1;
      }
    }
    const approvals = [...this.approvals.values()].filter((item) => !orgId || item.orgId === orgId);
    const orgs = [...this.orgEvents.keys()].filter((id) => !orgId || id === orgId);
    return {
      orgId,
      generatedAt: this.now(),
      orgs: orgs.length,
      members: orgs.reduce((sum, id) => {
        const state = this.#orgState(id);
        return sum + Object.values(state?.members ?? {}).filter((m) => m.status === "active").length;
      }, 0),
      hosts: orgs.reduce(
        (sum, id) =>
          sum + Object.values(this.#orgState(id)?.hosts ?? {}).filter((h) => h.status === "active").length,
        0,
      ),
      rooms: rooms.length,
      messages: rooms.reduce((sum, item) => sum + item.state.messages.length, 0),
      tasks: taskCounts,
      localAgents: [...this.agents.values()].filter((record) => !orgId || record.config.orgId === orgId)
        .length,
      publicAgents: [...this.agents.values()].filter(
        (record) => record.config.visibility !== "private" && (!orgId || record.config.orgId === orgId),
      ).length,
      approvals: {
        pending: approvals.filter((item) => item.status === "pending").length,
        approved: approvals.filter((item) => item.status === "approved").length,
        denied: approvals.filter((item) => item.status === "denied").length,
      },
      localAudit: this.auditLog.reduce((counts, entry) => {
        if (orgId && entry.orgId && entry.orgId !== orgId) return counts;
        counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
        return counts;
      }, {}),
    };
  }

  signedAuditSummary(orgId = null) {
    const summary = this.auditSummary({ orgId });
    const digest = sha256Hex(canonicalJson(summary));
    return {
      summary,
      signer: this.host.id,
      digest,
      sig: signText(this.host.privateKey, `agentim-audit-summary-v1\n${digest}`),
    };
  }

  updateAgentConfig(agentId, patch = {}) {
    const record = this.agents.get(agentId);
    if (!record) throw Object.assign(new Error("agent not found"), { status: 404 });
    const cfg = record.config;
    const allowed = [
      "name",
      "displayName",
      "ownerId",
      "runtime",
      "script",
      "model",
      "systemPrompt",
      "visibility",
      "teams",
      "capabilities",
      "fullAccess",
      "toolGate",
      "templateId",
      "roles",
      "wakePolicy",
      "toolsMode",
      "toolsEnabled",
      "dailyBudgetUsd",
      "contextWindow",
      "autoHandoff",
      "autoHandoffPercent",
      "sessionScope",
      "workspaceOnly",
      "allowPeerDm",
      "paused",
      "cwd",
      "dshProfile",
      "hermesProfile",
      "domains",
      "approvedTools",
      "triage",
      "ownerName",
    ];
    const boolKeys = new Set([
      "fullAccess",
      "toolGate",
      "toolsEnabled",
      "autoHandoff",
      "workspaceOnly",
      "allowPeerDm",
      "paused",
    ]);
    const numberKeys = new Set(["dailyBudgetUsd", "contextWindow", "autoHandoffPercent"]);
    for (const key of allowed) {
      if (patch[key] === undefined) continue;
      if (key === "visibility" && !["private", "team", "public"].includes(patch[key])) {
        throw Object.assign(new Error("bad visibility"), { status: 400 });
      }
      if (key === "teams" || key === "capabilities" || key === "domains" || key === "approvedTools") {
        if (!Array.isArray(patch[key]))
          throw Object.assign(new Error(`${key} must be an array`), { status: 400 });
        cfg[key] = patch[key].map(String);
      } else if (key === "roles") {
        cfg[key] = Array.isArray(patch[key])
          ? patch[key].map(String)
          : String(patch[key] ?? "")
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean);
      } else if (key === "triage") {
        if (patch[key] && typeof patch[key] === "object") cfg[key] = { ...(cfg[key] ?? {}), ...patch[key] };
      } else if (boolKeys.has(key)) {
        cfg[key] = Boolean(patch[key]);
      } else if (numberKeys.has(key)) {
        cfg[key] = Number(patch[key]) || 0;
      } else {
        cfg[key] = patch[key] === null ? null : String(patch[key]);
      }
    }
    if (patch.access !== undefined) {
      if (!patch.access || typeof patch.access !== "object") {
        throw Object.assign(new Error("access must be an object"), { status: 400 });
      }
      cfg.access = {
        ...cfg.access,
        ...(patch.access.callers !== undefined
          ? {
              callers: ["tenant", "team", "allowlist"].includes(patch.access.callers)
                ? patch.access.callers
                : "tenant",
            }
          : {}),
        ...(patch.access.approval !== undefined
          ? {
              approval: ["none", "first", "always"].includes(patch.access.approval)
                ? patch.access.approval
                : "none",
            }
          : {}),
        ...(patch.access.allowlist !== undefined
          ? { allowlist: Array.isArray(patch.access.allowlist) ? patch.access.allowlist.map(String) : [] }
          : {}),
        ...(patch.access.rateLimitPerMinute !== undefined
          ? { rateLimitPerMinute: Math.max(0, Number(patch.access.rateLimitPerMinute) || 0) }
          : {}),
        ...(patch.access.concurrency !== undefined
          ? { concurrency: Math.max(0, Number(patch.access.concurrency) || 0) }
          : {}),
      };
    }
    // Close a cached runtime so the next turn picks up changed runtime/model.
    const runtime = this.runtimes.get(agentId);
    if (runtime) {
      void runtime.close?.().catch(() => {});
      this.runtimes.delete(agentId);
    }
    if (cfg.orgId) {
      try {
        this.publishOwnDirectory(cfg.orgId);
      } catch {
        // org membership may not be ready yet
      }
    }
    this.#audit("agent_updated", { agentId });
    this.#save();
    return this.listAgents().find((item) => item.agentId === agentId);
  }

  removeAgent(agentId) {
    const record = this.agents.get(agentId);
    if (!record) return false;
    this.agents.delete(agentId);
    const runtime = this.runtimes.get(agentId);
    if (runtime) {
      void runtime.close?.().catch(() => {});
      this.runtimes.delete(agentId);
    }
    if (record.config.orgId) {
      try {
        this.publishOwnDirectory(record.config.orgId);
      } catch {
        // ignore
      }
    }
    this.#audit("agent_removed", { agentId });
    this.#save();
    return true;
  }

  // ---------------------------------------------------------------- approvals

  listApprovals({ status = "" } = {}) {
    const list = [...this.approvals.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    return status ? list.filter((item) => item.status === status) : list;
  }

  #approvalGate(cfg, requestId, callerId, meta = {}) {
    const mode = cfg.access?.approval ?? "none";
    if (mode === "none") return "approved";
    const effectiveRequestId = mode === "first" ? `first:${callerId}` : requestId;
    const existing = [...this.approvals.values()].find(
      (item) => item.agentId === cfg.id && item.requestId === effectiveRequestId,
    );
    if (existing) {
      if (existing.status === "pending") return "pending";
      return existing.status === "approved" ? "approved" : "denied";
    }
    const id = `appr_${randomBytes(6).toString("hex")}`;
    const approval = {
      id,
      agentId: cfg.id,
      orgId: cfg.orgId,
      roomId: meta.roomId ?? null,
      requester: callerId,
      requestId: effectiveRequestId,
      kind: meta.kind ?? "message",
      summary: String(meta.summary ?? "").slice(0, 1000),
      status: "pending",
      createdAt: this.now(),
    };
    this.approvals.set(id, approval);
    this.#audit("approval_requested", {
      approvalId: id,
      agentId: cfg.id,
      orgId: cfg.orgId,
      requester: callerId,
      kind: approval.kind,
      roomId: approval.roomId,
    });
    this.#save();
    return "pending";
  }

  decideApproval(approvalId, { approve = false, reason = "", decidedBy = this.master.id } = {}) {
    const approval = this.approvals.get(approvalId);
    if (!approval) throw Object.assign(new Error("approval not found"), { status: 404 });
    if (approval.status !== "pending")
      throw Object.assign(new Error("approval already decided"), { status: 409 });
    approval.status = approve ? "approved" : "denied";
    approval.reason = String(reason ?? "").slice(0, 1000);
    approval.decidedBy = decidedBy;
    approval.decidedAt = this.now();
    this.#audit(approve ? "approval_approved" : "approval_denied", {
      approvalId,
      agentId: approval.agentId,
      orgId: approval.orgId,
      decidedBy,
    });
    this.#save();
    return approval;
  }

  #rateLimitOk(cfg, callerId) {
    const limit = Number(cfg.access?.rateLimitPerMinute) || 0;
    if (!limit) return true;
    const key = `${cfg.id}:${callerId}`;
    const now = this.now();
    const recent = (this.rateEvents.get(key) ?? []).filter((ts) => now - ts < 60_000);
    if (recent.length >= limit) {
      this.rateEvents.set(key, recent);
      return false;
    }
    recent.push(now);
    this.rateEvents.set(key, recent);
    return true;
  }

  // -------------------------------------------------------------------- blobs

  putBlob(input) {
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ""), "base64");
    if (!buffer.length) throw Object.assign(new Error("empty blob"), { status: 400 });
    if (buffer.length > 4 * 1024 * 1024) throw Object.assign(new Error("blob too large"), { status: 413 });
    const hash = sha256Hex(buffer);
    this.blobs.set(hash, buffer);
    if (this.dir) {
      const dir = join(this.dir, "blobs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, hash), buffer);
    }
    this.#audit("blob_put", { hash, size: buffer.length });
    return { hash, size: buffer.length };
  }

  getBlob(hash) {
    if (!/^[a-f0-9]{64}$/.test(String(hash ?? ""))) return null;
    if (this.blobs.has(hash)) return this.blobs.get(hash);
    if (!this.dir) return null;
    try {
      const buffer = readFileSync(join(this.dir, "blobs", hash));
      this.blobs.set(hash, buffer);
      return buffer;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------- guests

  grantGuest({ userId, publicKey, displayName = "", expiresAt = null, scope = null } = {}) {
    if (!userId && publicKey) {
      try {
        userId = idForKey(String(publicKey), "user");
      } catch {
        userId = null;
      }
    }
    if (!userId || !String(userId).startsWith("user_"))
      throw Object.assign(new Error("guest must be a user identity"), { status: 400 });
    if (!verifyIdentityKey({ id: String(userId), publicKey, kind: "user" })) {
      throw Object.assign(new Error("invalid guest identity key"), { status: 400 });
    }
    // Guest scope is not enforced by any business API, so it is not accepted:
    // a grant that looks scoped would imply a restriction that does not exist.
    const scoped = scope && typeof scope === "object" ? scope : {};
    const requested = ["orgIds", "rooms", "agents"].flatMap((key) =>
      Array.isArray(scoped[key]) ? scoped[key].map(String).filter(Boolean) : [],
    );
    if (requested.length) {
      throw Object.assign(
        new Error("guest scope is not supported: it is not enforced; grant without scope"),
        { status: 400 },
      );
    }
    const grant = {
      userId: String(userId),
      publicKey,
      displayName: String(displayName ?? ""),
      expiresAt: expiresAt ? Number(expiresAt) : null,
      grantedAt: this.now(),
      grantedBy: this.master.id,
    };
    this.guestGrants.set(grant.userId, grant);
    this.#audit("guest_granted", { guestId: grant.userId });
    this.#save();
    return grant;
  }

  listGuests() {
    return [...this.guestGrants.values()].map((grant) => ({ ...grant }));
  }

  revokeGuest(userId) {
    if (!this.guestGrants.delete(String(userId))) return false;
    for (const [token, session] of this.guestSessions) {
      if (session.userId === String(userId)) this.guestSessions.delete(token);
    }
    this.#audit("guest_revoked", { guestId: String(userId) });
    this.#save();
    return true;
  }

  createGuestChallenge() {
    const now = this.now();
    for (const [nonce, item] of this.guestChallenges) {
      if (item.expiresAt <= now) this.guestChallenges.delete(nonce);
    }
    const nonce = randomBytes(16).toString("hex");
    const expiresAt = now + 2 * 60 * 1000;
    this.guestChallenges.set(nonce, { nonce, expiresAt });
    return { nonce, expiresAt };
  }

  guestLogin({ userId, nonce, signature } = {}) {
    const grant = this.guestGrants.get(String(userId ?? ""));
    if (!grant) throw Object.assign(new Error("guest is not authorized on this host"), { status: 403 });
    if (grant.expiresAt && this.now() > grant.expiresAt) {
      throw Object.assign(new Error("guest grant expired"), { status: 403 });
    }
    const challenge = this.guestChallenges.get(String(nonce ?? ""));
    if (!challenge || challenge.expiresAt <= this.now()) {
      throw Object.assign(new Error("invalid or expired guest challenge"), { status: 401 });
    }
    this.guestChallenges.delete(challenge.nonce);
    const payload = `agentim-guest-login-v1\n${challenge.nonce}\n${grant.userId}`;
    if (!verifyText(grant.publicKey, payload, signature)) {
      throw Object.assign(new Error("invalid guest signature"), { status: 401 });
    }
    const token = randomBytes(24).toString("base64url");
    const session = {
      token,
      userId: grant.userId,
      displayName: grant.displayName,
      createdAt: this.now(),
      expiresAt: this.now() + 8 * 60 * 60 * 1000,
    };
    this.guestSessions.set(token, session);
    this.#audit("guest_login", { guestId: grant.userId });
    return session;
  }

  guestSession(token) {
    const session = this.guestSessions.get(String(token ?? ""));
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.guestSessions.delete(session.token);
      return null;
    }
    return session;
  }

  // ------------------------------------------------------------------- backup

  exportBackup({ includeIdentities = false } = {}) {
    const redactRecord = (record) => {
      if (!record?.identity) return record;
      const publicPart = { ...record.identity };
      delete publicPart.privateKey;
      delete publicPart.privateKeyEncrypted;
      return { ...record, identity: publicPart };
    };
    return {
      version: 1,
      exportedAt: new Date(this.now()).toISOString(),
      snapshot: this.exportSnapshot(),
      agents: [...this.agents.values()].map((record) => (includeIdentities ? record : redactRecord(record))),
      approvals: [...this.approvals.values()],
      guestGrants: [...this.guestGrants.values()],
      invitations: [...this.incomingInvitations.values()],
      pendingAdminChanges: [...this.pendingAdminChanges.values()],
      auditLog: this.auditLog.slice(-2000),
      ...(includeIdentities ? { identities: { master: this.master, host: this.host } } : {}),
    };
  }

  importBackup(backup = {}) {
    if (!backup || typeof backup !== "object" || Array.isArray(backup)) {
      throw Object.assign(new Error("invalid backup object"), { status: 400 });
    }
    const summary = {
      org: { accepted: [], rejected: [] },
      rooms: { accepted: [], rejected: [] },
      tasks: { accepted: [], rejected: [] },
      directory: [],
      agents: 0,
      identities: false,
      approvals: 0,
      guestGrants: 0,
      invitations: 0,
      pendingAdminChanges: 0,
      auditLog: 0,
    };
    if (backup.identities?.master || backup.identities?.host) {
      const nextMaster = backup.identities?.master;
      const nextHost = backup.identities?.host;
      if (
        !nextMaster?.id?.startsWith("user_") ||
        !nextHost?.id?.startsWith("host_") ||
        !verifyIdentityKey(nextMaster) ||
        !verifyIdentityKey(nextHost)
      ) {
        throw Object.assign(new Error("invalid backup identities"), { status: 400 });
      }
      this.master = nextMaster;
      this.host = nextHost;
      this.masterId = nextMaster.id;
      this.hostId = nextHost.id;
      this.hostCert = createHostCert(this.master, this.host, {
        endpoint: this.endpoint,
        name: this.name,
        issuedAt: this.now(),
      });
      if (this.dir) {
        writeIdentityFile(join(this.dir, "master.json"), this.master, this.identityPassphrase);
        writeIdentityFile(join(this.dir, "host.json"), this.host, this.identityPassphrase);
      }
      summary.identities = true;
    }
    if (backup.snapshot) {
      const result = this.importSnapshot(backup.snapshot);
      Object.assign(summary, result);
    }
    for (const record of backup.agents ?? []) {
      if (!record?.identity?.id || this.agents.has(record.identity.id)) continue;
      if (!record.identity.privateKey) continue;
      try {
        this.registerAgent({ ...record.config, identity: record.identity, orgId: record.config?.orgId });
        summary.agents += 1;
      } catch {
        // skip invalid agent records
      }
    }
    for (const approval of backup.approvals ?? []) {
      if (approval?.id && !this.approvals.has(approval.id)) {
        this.approvals.set(approval.id, approval);
        summary.approvals += 1;
      }
    }
    for (const grant of backup.guestGrants ?? []) {
      if (grant?.userId && !this.guestGrants.has(grant.userId)) {
        const record = { ...grant };
        delete record.scope;
        this.guestGrants.set(record.userId, record);
        summary.guestGrants += 1;
      }
    }
    for (const invitation of backup.invitations ?? []) {
      if (invitation?.id && !this.incomingInvitations.has(invitation.id)) {
        this.incomingInvitations.set(invitation.id, invitation);
        summary.invitations += 1;
      }
    }
    for (const pending of backup.pendingAdminChanges ?? []) {
      if (pending?.requestId && !this.pendingAdminChanges.has(pending.requestId)) {
        this.pendingAdminChanges.set(pending.requestId, pending);
        summary.pendingAdminChanges += 1;
      }
    }
    if (Array.isArray(backup.auditLog) && backup.auditLog.length) {
      const existing = new Set(this.auditLog.map((entry) => JSON.stringify(entry)));
      for (const entry of backup.auditLog.slice(-2000)) {
        const key = JSON.stringify(entry);
        if (!existing.has(key)) {
          this.auditLog.push(entry);
          existing.add(key);
          summary.auditLog += 1;
        }
      }
      this.auditLog = this.auditLog.slice(-2000);
    }
    this.#audit("backup_imported", { orgs: Object.keys(backup.snapshot?.orgs ?? {}).length });
    this.#save();
    return summary;
  }

  async processAgents() {
    const results = [];
    // Invited local agents accept their room invite automatically.
    for (const [agentId, record] of this.agents) {
      for (const roomId of [...this.roomEvents.keys()]) {
        const state = this.#roomState(roomId);
        const member = state?.members?.[agentId];
        if (!state || state.dissolved || member?.status !== "invited") continue;
        try {
          const result = this.#mergeRoomEvent(
            createRoomJoinEvent(record.identity, state, { ts: this.now() }),
          );
          if (!result.rejected.length) this.#save();
        } catch {
          // keep going; the next sync/processing pass retries
        }
      }
    }
    for (const [agentId, record] of this.agents) {
      const cfg = record.config;
      if (cfg.paused) continue;
      const orgState = cfg.orgId
        ? this.#orgState(cfg.orgId)
        : {
            members: { [this.master.id]: { id: this.master.id, status: "active" } },
            teams: {},
            hosts: {},
          };
      if (
        !orgState ||
        !orgState.members?.[this.master.id] ||
        orgState.members[this.master.id].status !== "active"
      ) {
        continue;
      }

      for (const roomId of [...this.roomEvents.keys()]) {
        const room = this.#roomState(roomId);
        if (!room || room.dissolved) continue;
        const member = room.members?.[agentId];
        if (!member || member.status !== "active") continue;
        if (room.tenantId && room.tenantId !== cfg.orgId) continue;

        for (const message of [...room.messages]) {
          const handleKey = `${agentId}:${message.id}`;
          if (this.handledMessages.has(handleKey)) continue;
          if (message.sender === agentId) continue;
          const textLower = String(message.text ?? "").toLowerCase();
          const aliases = [cfg.name, cfg.displayName, ...(cfg.roles ?? [])]
            .filter(Boolean)
            .map((alias) => `@${String(alias).toLowerCase()}`);
          const mentioned =
            (message.mentions ?? []).includes(agentId) ||
            aliases.some((alias) => textLower.includes(alias)) ||
            room.kind === "dm";
          if (!mentioned) continue;
          if (!this.#callerAllowed(cfg, message, orgState, room)) {
            this.handledMessages.add(handleKey);
            continue;
          }
          const approval = this.#approvalGate(cfg, `msg:${message.id}`, message.sender, {
            roomId,
            kind: "message",
            summary: message.text,
          });
          if (approval === "pending") continue;
          if (approval === "denied") {
            this.handledMessages.add(handleKey);
            continue;
          }
          if (!this.#rateLimitOk(cfg, message.sender)) {
            this.handledMessages.add(handleKey);
            this.#audit("agent_rate_limited", {
              agentId,
              orgId: cfg.orgId,
              roomId,
              callerId: message.sender,
            });
            this.#save();
            continue;
          }
          this.handledMessages.add(handleKey);
          try {
            const reply = await this.#runAgent(record, { roomId, room, message });
            if (reply) {
              const event = this.sendRoomMessage(
                roomId,
                reply,
                { mentions: [message.sender] },
                { actor: record.identity },
              );
              results.push({ kind: "reply", agentId, roomId, eventId: event.id });
            }
          } catch (err) {
            results.push({ kind: "error", agentId, roomId, error: String(err?.message ?? err) });
          }
          this.#save();
        }
      }

      // Tasks whose owner is this local agent and whose authority is this host.
      for (const roomId of [...this.roomEvents.keys()]) {
        const room = this.#roomState(roomId);
        if (!room || room.dissolved) continue;
        const member = room.members?.[agentId];
        if (!member || member.status !== "active") continue;
        let taskState = this.taskState(roomId);
        // Reclaim expired leases held by this authority host so crashed or
        // offline claimants do not leave tasks active forever.
        for (const task of Object.values(taskState.tasks)) {
          if (task.status !== "active" || !task.claim) continue;
          if (task.authorityHost !== this.hostId) continue;
          if (Number(task.claim.leaseUntil) > this.now()) continue;
          try {
            this.releaseTask(roomId, task.id, {
              agentId: task.claim.agentId,
              reason: "lease expired",
            });
            this.#audit("task_lease_expired", {
              roomId,
              taskId: task.id,
              agentId: task.claim.agentId ?? null,
            });
          } catch {
            // Best effort; the task will be retried on the next pass.
          }
        }
        if (
          Object.values(taskState.tasks).some(
            (task) => task.status === "active" && task.claim && Number(task.claim.leaseUntil) <= this.now(),
          )
        ) {
          taskState = this.taskState(roomId);
        }
        for (const task of Object.values(taskState.tasks)) {
          if (task.owner !== agentId) continue;
          if (task.status !== "pending") continue;
          if (task.authorityHost !== this.hostId) continue;
          if (task.kind === "group" || task.kind === "verify") continue;
          const rawCaller = task.createdBy ?? this.master.id;
          const callerId = rawCaller === this.hostId ? this.master.id : rawCaller;
          if (!orgState.members?.[callerId] || orgState.members[callerId].status !== "active") continue;
          const retryKey = `${roomId}:${task.id}`;
          const retry = this.taskRetries.get(retryKey);
          if (retry && this.now() < retry.nextAt) continue;
          const approval = this.#approvalGate(cfg, `task:${task.id}`, callerId, {
            roomId,
            kind: "task",
            summary: `${task.title}${task.description ? `: ${task.description}` : ""}`,
          });
          if (approval === "pending" || approval === "denied") continue;
          if (!this.#rateLimitOk(cfg, callerId)) {
            this.#audit("agent_rate_limited", { agentId, orgId: cfg.orgId, roomId, callerId });
            this.#save();
            continue;
          }
          try {
            this.claimTask(roomId, task.id, { agentId, leaseUntil: this.now() + 600_000 });
            const refreshed = this.taskState(roomId).tasks[task.id];
            const summary = await this.#runAgent(record, { roomId, room, task: refreshed });
            this.completeTask(roomId, task.id, {
              summary: summary || "completed",
              artifacts: [],
            });
            this.taskRetries.delete(retryKey);
            results.push({ kind: "task_done", agentId, roomId, taskId: task.id });
          } catch (err) {
            const message = String(err?.message ?? err);
            try {
              this.releaseTask(roomId, task.id, { agentId, reason: `task_error: ${message}` });
            } catch {
              // Claim may have failed before release; never leave a silent lock.
            }
            const count = (retry?.count ?? 0) + 1;
            // Release first so the task returns to pending and can be retried;
            // after bounded attempts mark it failed for operator attention.
            if (count >= 3) {
              try {
                this.setTaskStatus(roomId, task.id, "failed", `task_error: ${message}`);
              } catch {
                // Best effort; the released task remains pending/recoverable.
              }
              this.taskRetries.delete(retryKey);
            } else {
              this.taskRetries.set(retryKey, {
                count,
                nextAt: this.now() + 5000 * count,
              });
            }
            results.push({
              kind: "task_error",
              agentId,
              roomId,
              taskId: task.id,
              error: message,
            });
          }
          this.#save();
        }
      }
    }
    return results;
  }

  // --------------------------------------------------------- LAN invitations

  #pruneDiscoveredPeers(now = this.now()) {
    for (const [key, peer] of [...this.discoveredPeers.entries()]) {
      const lastSeen = Number(peer?.lastSeen ?? 0);
      if (!isDiscoverableHostPeer(peer, this.hostId) || !(now - lastSeen < DISCOVERED_HOST_TTL_MS)) {
        this.discoveredPeers.delete(key);
      }
    }
  }

  discoveredHosts() {
    this.#pruneDiscoveredPeers();
    return [...this.discoveredPeers.values()].map((peer) => {
      const endpoints = [...new Set([...(peer.endpoints ?? []), peer.endpoint])]
        .map((item) => String(item ?? "").trim())
        .filter((item) => item && !isLoopbackEndpoint(item));
      return {
        hostId: peer.nodeId,
        name: peer.name || peer.nodeId,
        endpoint: endpoints[0] ?? null,
        endpoints,
        address: peer.address ?? null,
        fingerprint: peer.fingerprint ?? null,
        lastSeen: peer.lastSeen ?? 0,
      };
    });
  }

  #orderedPeerEndpoints(peer) {
    const list = [...new Set([...(peer?.endpoints ?? []), peer?.endpoint].filter(Boolean))];
    const address = String(peer?.address ?? "");
    const prefix = address.split(".").slice(0, 3).join(".");
    const score = (endpoint) => {
      try {
        const host = new URL(endpoint).hostname;
        if (address && host === address) return 0;
        if (prefix && host.startsWith(`${prefix}.`)) return 1;
        return 2;
      } catch {
        return 3;
      }
    };
    return list.sort((a, b) => score(a) - score(b));
  }

  #localEndpointsForPeer(address) {
    const prefix = String(address ?? "")
      .split(".")
      .slice(0, 3)
      .join(".");
    const score = (endpoint) => {
      try {
        const host = new URL(endpoint).hostname;
        if (address && host === address) return 0;
        if (prefix && host.startsWith(`${prefix}.`)) return 1;
        return 2;
      } catch {
        return 3;
      }
    };
    return [...new Set([...this.endpoints, this.endpoint].filter(Boolean))].sort(
      (a, b) => score(a) - score(b),
    );
  }

  async inviteDiscoveredHost(orgId, hostId) {
    const state = this.#orgState(orgId);
    if (!state) throw Object.assign(new Error("org not found"), { status: 404 });
    const peer = this.discoveredHosts().find((item) => item.hostId === hostId);
    if (!peer) throw Object.assign(new Error("该主机当前不在局域网发现列表中"), { status: 404 });
    const candidates = this.#orderedPeerEndpoints(peer);
    let info = null;
    let reachableEndpoint = null;
    let lastError = null;
    for (const endpoint of candidates) {
      try {
        const res = await fetch(`${endpoint}/api/net/info`, { signal: AbortSignal.timeout(4000) });
        if (!res.ok) {
          const problem = await res.json().catch(() => null);
          lastError = new Error(`remote ${res.status}${problem?.error ? `: ${problem.error}` : ""}`);
          continue;
        }
        info = await res.json();
        reachableEndpoint = endpoint;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!info?.master?.publicKey) {
      throw Object.assign(
        new Error(`无法连接发现的主机 ${peer.name}: ${lastError?.message ?? "no response"}`),
        {
          status: 502,
        },
      );
    }
    const master = info.master;
    const invitee = {
      id: master.id || idForKey(master.publicKey, "user"),
      kind: "user",
      publicKey: master.publicKey,
      name: master.username || master.displayName || "",
    };
    if (state.members?.[invitee.id]?.status === "active") {
      throw Object.assign(new Error("该主机机主已经是组织成员"), { status: 409 });
    }
    if (state.hosts?.[hostId]?.status === "active") {
      throw Object.assign(new Error("该主机已经是组织成员"), { status: 409 });
    }
    // Reuse an unused invite for the same invitee when available.
    let inviteId = null;
    for (const invite of Object.values(state.invites ?? {})) {
      if (!invite.used && invite.inviteeId === invitee.id && !invite.codeHash) {
        inviteId = invite.id;
        break;
      }
    }
    if (!inviteId) {
      const invite = this.createInvite(orgId, invitee, {
        code: null,
        name: master.displayName || master.username || "",
      });
      inviteId = invite.inviteId;
    }
    const localEndpoints = this.#localEndpointsForPeer(peer.address);
    const invitationUnsigned = {
      id: `inv_${randomBytes(6).toString("hex")}`,
      orgId,
      orgName: state.name,
      inviteId,
      inviteeId: invitee.id,
      endpoint: localEndpoints[0] || this.endpoint,
      endpoints: localEndpoints,
      inviter: {
        hostId: this.hostId,
        hostName: this.name,
        masterId: this.masterId,
        username: this.profile.username,
        displayName: this.profile.displayName,
        publicKey: this.host.publicKey,
      },
      createdAt: this.now(),
      expiresAt: this.now() + 24 * 60 * 60 * 1000,
    };
    const invitation = {
      ...invitationUnsigned,
      sig: signText(this.host.privateKey, canonicalJson(invitationUnsigned)),
    };
    let delivered = false;
    lastError = null;
    for (const endpoint of candidates) {
      try {
        const res = await fetch(`${endpoint}/api/net/invitations`, {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify(invitation),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          delivered = true;
          break;
        }
        lastError = new Error(`remote ${res.status}`);
      } catch (err) {
        lastError = err;
      }
    }
    if (!delivered) {
      throw Object.assign(
        new Error(
          `已生成邀请，但通知未送达 ${peer.name}（${lastError?.message ?? "offline"}）；请确认对方在线后重试`,
        ),
        { status: 502 },
      );
    }
    this.#audit("org_invite_sent", { orgId, targetHostId: hostId, inviteId, endpoint: reachableEndpoint });
    this.#save();
    return { invitation, delivered: true, endpoint: reachableEndpoint };
  }

  receiveInvitation(payload = {}) {
    const orgId = String(payload.orgId ?? "").trim();
    const inviteId = String(payload.inviteId ?? "").trim();
    if (!orgId || !inviteId) throw Object.assign(new Error("orgId and inviteId required"), { status: 400 });
    const inviter = payload.inviter && typeof payload.inviter === "object" ? payload.inviter : null;
    const inviterKey = inviter?.publicKey;
    const signature = String(payload.sig ?? "");
    if (!inviter?.hostId || !inviterKey || !signature) {
      throw Object.assign(new Error("signed invitation required"), { status: 401 });
    }
    if (idForKey(inviterKey, "host") !== inviter.hostId) {
      throw Object.assign(new Error("invitation host key mismatch"), { status: 401 });
    }
    const unsigned = { ...payload };
    delete unsigned.sig;
    if (!verifyText(inviterKey, canonicalJson(unsigned), signature)) {
      throw Object.assign(new Error("invalid invitation signature"), { status: 401 });
    }
    const id = String(payload.id || `inv_${inviteId.slice(0, 12)}`).slice(0, 80);
    const existing = this.incomingInvitations.get(id);
    if (existing) return existing;
    const pending = [...this.incomingInvitations.values()].filter((item) => item.status === "pending");
    if (pending.length >= 200) {
      throw Object.assign(new Error("too many pending invitations"), { status: 429 });
    }
    const invitation = {
      id,
      orgId,
      orgName: String(payload.orgName ?? "organization").slice(0, 200),
      inviteId,
      inviteeId: payload.inviteeId ?? null,
      endpoint: String(payload.endpoint ?? "").slice(0, 500),
      endpoints: Array.isArray(payload.endpoints) ? payload.endpoints.map(String).slice(0, 16) : [],
      inviter,
      createdAt: Number(payload.createdAt) || this.now(),
      expiresAt: Number(payload.expiresAt) || 0,
      sig: signature,
      status: "pending",
    };
    this.incomingInvitations.set(id, invitation);
    this.#audit("org_invitation_received", { orgId, inviteId, from: invitation.inviter?.hostName ?? null });
    this.#save();
    this.events.emit("live", { type: "org_invitation", invitation });
    return invitation;
  }

  listInvitations({ status = "pending" } = {}) {
    return [...this.incomingInvitations.values()]
      .filter((item) => !status || item.status === status)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  async acceptInvitation(id) {
    const invitation = this.incomingInvitations.get(id);
    if (!invitation) throw Object.assign(new Error("invitation not found"), { status: 404 });
    if (invitation.status !== "pending")
      throw Object.assign(new Error("invitation already handled"), { status: 409 });
    if (this.#orgState(invitation.orgId)?.members?.[this.masterId]?.status === "active") {
      invitation.status = "accepted";
      invitation.acceptedAt = this.now();
      this.#save();
      return { orgId: invitation.orgId, state: this.#orgState(invitation.orgId), alreadyMember: true };
    }
    const endpoints = [...new Set([...(invitation.endpoints ?? []), invitation.endpoint].filter(Boolean))];
    let lastError = null;
    for (const endpoint of endpoints) {
      try {
        const result = await this.joinOrganization({
          orgId: invitation.orgId,
          inviteId: invitation.inviteId,
          code: null,
          endpoint,
        });
        invitation.status = "accepted";
        invitation.acceptedAt = this.now();
        invitation.acceptedVia = endpoint;
        this.#audit("org_invitation_accepted", { orgId: invitation.orgId, inviteId: invitation.inviteId });
        this.#save();
        void this.syncNow().catch(() => {});
        return result;
      } catch (err) {
        lastError = err;
      }
    }
    throw Object.assign(new Error(`无法连接邀请方主机：${lastError?.message ?? "offline"}`), { status: 502 });
  }

  declineInvitation(id) {
    const invitation = this.incomingInvitations.get(id);
    if (!invitation) throw Object.assign(new Error("invitation not found"), { status: 404 });
    invitation.status = "declined";
    invitation.declinedAt = this.now();
    this.#audit("org_invitation_declined", { orgId: invitation.orgId, inviteId: invitation.inviteId });
    this.#save();
    return invitation;
  }

  // -------------------------------------------------------------------- server

  async listen({
    port = 0,
    bind = "127.0.0.1",
    advertisedEndpoint = null,
    advertisedEndpoints = null,
    tls = this.tls,
  } = {}) {
    if (this.server) return this.endpoint;
    const handler = async (req, res) => {
      try {
        await this.#handleHttp(req, res);
      } catch (err) {
        errorResponse(res, err?.status ?? 500, err?.message ?? "internal error");
      }
    };
    this.server = tls ? https.createServer(tls, handler) : http.createServer(handler);
    this.tlsEnabled = Boolean(tls);
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, bind, resolve);
    });
    const address = this.server.address();
    const hostPart = bind === "0.0.0.0" ? "127.0.0.1" : bind;
    const scheme = this.tlsEnabled ? "https" : "http";
    this.endpoint = String(advertisedEndpoint || `${scheme}://${hostPart}:${address.port}`).replace(
      /\/+$/,
      "",
    );
    const resolvedEndpoints =
      Array.isArray(advertisedEndpoints) && advertisedEndpoints.length
        ? advertisedEndpoints
        : this.endpoints.length
          ? this.endpoints
          : [this.endpoint];
    this.endpoints = [
      ...new Set(
        [this.endpoint, ...resolvedEndpoints].map((item) => String(item).replace(/\/+$/, "")).filter(Boolean),
      ),
    ];
    this.hostCert = createHostCert(this.master, this.host, {
      endpoint: this.endpoint,
      name: this.name,
      issuedAt: this.now(),
    });
    this.#save();
    return this.endpoint;
  }

  async close() {
    this.stopSyncLoop();
    this.closed = true;
    if (this.lastSync) await this.lastSync.catch(() => {});
    this.stopDiscovery();
    for (const runtime of this.runtimes.values()) {
      await runtime.close?.().catch(() => {});
    }
    this.runtimes.clear();
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => server.close(resolve));
  }

  enableDiscovery({ port, address, intervalMs = 500, ttlMs = 5000 } = {}) {
    if (this.discovery) return this.discovery;
    const lanAddresses = lanInterfaces().map((item) => item.address);
    this.discovery = new NodeDiscovery({
      nodeId: this.host.id,
      name: this.name,
      endpoint: this.endpoint,
      endpoints: this.endpoints,
      port,
      address,
      intervalMs,
      ttlMs,
      ...(lanAddresses.length ? { interfaces: lanAddresses } : {}),
    });
    this.discovery.on("peer", (peer) => {
      const lastSeen = Number(peer?.lastSeen ?? 0) || this.now();
      const candidate = { ...peer, lastSeen };
      if (!isDiscoverableHostPeer(candidate, this.hostId)) return;
      this.discoveredPeers.set(peer.nodeId, candidate);
      this.#pruneDiscoveredPeers();
      if (peer.endpoint) this.peerEndpoints.add(String(peer.endpoint).replace(/\/+$/, ""));
    });
    this.discovery.start().catch(() => {});
    return this.discovery;
  }

  stopDiscovery() {
    if (this.discovery) {
      this.discovery.stop();
      this.discovery = null;
    }
  }

  #apiAuthorized(req) {
    if (!this.apiToken) return true;
    const header = String(req.headers.authorization ?? "");
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const alternate = String(req.headers["x-agentim-token"] ?? "").trim();
    for (const candidate of [bearer, alternate]) {
      if (!candidate) continue;
      const left = Buffer.from(candidate, "utf8");
      const right = Buffer.from(this.apiToken, "utf8");
      if (left.length === right.length && timingSafeEqual(left, right)) return true;
    }
    return false;
  }

  async #handleHttp(req, res) {
    const peerHeader = String(req.headers["x-agentim-host"] ?? "").trim();
    const remote = peerHeader || req.socket?.remoteAddress || "local";
    const now = this.now();
    const bucket = (this.httpRateBuckets.get(remote) ?? []).filter((ts) => now - ts < 60_000);
    if (bucket.length >= 1200) {
      errorResponse(res, 429, "too many requests");
      return;
    }
    bucket.push(now);
    this.httpRateBuckets.set(remote, bucket);
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    const guestPublic =
      url.pathname === "/api/dec/guest/challenge" ||
      url.pathname === "/api/dec/guest/login" ||
      url.pathname === "/api/dec/guest/me";
    if (
      url.pathname.startsWith("/api/") &&
      !url.pathname.startsWith("/api/net/") &&
      !guestPublic &&
      !this.#apiAuthorized(req)
    ) {
      errorResponse(res, 401, "unauthorized: API token required");
      return;
    }
    if (url.pathname.startsWith("/api/dec/")) {
      await handleProductApi(this, req, res, url);
      return;
    }
    if (url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/net/")) {
      await handleLegacyApi(this, req, res, url);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/net/live") {
      try {
        const raw = await readRawBody(req);
        const sender = this.#verifySignedRequest(req, url.pathname + url.search, raw);
        if (!this.sharedOrgIds(sender).size) {
          errorResponse(res, 403, "sender has no shared org");
          return;
        }
        if (this.netLiveHandler) await this.netLiveHandler({ rawBody: raw, senderHostId: sender });
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        errorResponse(res, err?.status ?? 400, err?.message ?? "bad live activity request");
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/net/info") {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(this.publicInfo()));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/net/invitations") {
      const body = await readJsonBody(req);
      const invitation = this.receiveInvitation(body);
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, invitation }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/net/join") {
      const body = await readJsonBody(req);
      const result = this.acceptInviteRequest(body);
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(result));
      return;
    }
    if (
      parts[0] === "api" &&
      parts[1] === "net" &&
      parts[2] === "orgs" &&
      parts[4] === "events" &&
      parts.length === 5
    ) {
      const orgId = decodeURIComponent(parts[3]);
      if (req.method === "GET") {
        const sender = this.#verifySignedRequest(req, url.pathname + url.search, "");
        const state = this.#orgState(orgId);
        if (!state?.hosts?.[sender] || state.hosts[sender].status !== "active") {
          throw Object.assign(new Error("sender host is not active in this org"), { status: 403 });
        }
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ orgId, events: this.orgEventsFor(orgId) }));
        return;
      }
      if (req.method === "POST") {
        const raw = await readRawBody(req);
        let body;
        try {
          body = raw.trim() ? JSON.parse(raw) : {};
        } catch {
          errorResponse(res, 400, "invalid JSON body");
          return;
        }
        const events = Array.isArray(body.events) ? body.events : [];
        if (events.length > 500) {
          errorResponse(res, 413, "too many org events");
          return;
        }
        // Joining hosts and additional hosts bound by an existing org admin
        // are not active yet; their events are still validated by the org
        // reducer (invite/master signatures). Every other org write requires
        // an active host signature.
        const bootstrapEvents =
          events.length > 0 &&
          events.every((event) => ["org.member.join", "org.host.bind"].includes(event?.type));
        if (!bootstrapEvents) {
          const sender = this.#verifySignedRequest(req, url.pathname + url.search, raw);
          const state = this.#orgState(orgId);
          if (!state?.hosts?.[sender] || state.hosts[sender].status !== "active") {
            throw Object.assign(new Error("sender host is not active in this org"), { status: 403 });
          }
        }
        const result = this.receiveOrgEvents(events);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify(result));
        return;
      }
    }
    if (
      req.method === "GET" &&
      parts[0] === "api" &&
      parts[1] === "net" &&
      parts[2] === "blobs" &&
      parts[3]
    ) {
      const sender = this.#verifySignedRequest(req, url.pathname + url.search, "");
      if (!this.sharedOrgIds(sender).size) {
        throw Object.assign(new Error("sender has no shared org"), { status: 403 });
      }
      const data = this.getBlob(decodeURIComponent(parts[3]));
      if (!data) throw Object.assign(new Error("blob not found"), { status: 404 });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ hash: parts[3], size: data.length, data: data.toString("base64") }));
      return;
    }
    if (
      req.method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "net" &&
      parts[2] === "orgs" &&
      parts[4] === "admin-change" &&
      parts[5] &&
      parts.length === 6
    ) {
      const orgId = decodeURIComponent(parts[3]);
      const action = parts[5];
      const raw = await readRawBody(req);
      const sender = this.#verifySignedRequest(req, url.pathname + url.search, raw);
      let body;
      try {
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        errorResponse(res, 400, "invalid JSON body");
        return;
      }
      let result;
      if (action === "request") {
        result = {
          ok: true,
          pending: this.acceptAdminChangeRequest(orgId, body.request ?? {}, sender),
        };
      } else if (action === "cosign") {
        result = this.receiveAdminChangeCosign(orgId, body, sender);
      } else if (action === "reject") {
        result = this.receiveAdminChangeReject(orgId, body, sender);
      } else {
        errorResponse(res, 404, "not found");
        return;
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/net/snapshot") {
      const sender = this.#verifySignedRequest(req, url.pathname + url.search, "");
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(this.exportSnapshot({ forHostId: sender })));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/net/sync") {
      const raw = await readRawBody(req);
      const sender = this.#verifySignedRequest(req, url.pathname + url.search, raw);
      let body;
      try {
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        errorResponse(res, 400, "invalid JSON body");
        return;
      }
      const sync = body?.sync && typeof body.sync === "object" ? body.sync : null;
      if (sync && Array.isArray(sync.ack)) this.#recordPeerAck(sender, sync.ack);
      this.importSnapshot(body, { fromHostId: sender });
      const known = this.#knownSyncIds();
      const ack = [...this.#snapshotEventIds(body)].filter((id) => known.has(id));
      const want = sync?.want !== false;
      if (want) {
        const excludeIds = this.syncAcks.get(sender) ?? new Set();
        const snapshot = this.exportSnapshot({ forHostId: sender, excludeIds });
        snapshot.sync = { version: 2, ack };
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify(snapshot));
      } else {
        res.writeHead(200, JSON_HEADERS);
        res.end(
          JSON.stringify({
            ...this.#hostInfo(),
            orgs: {},
            rooms: {},
            tasks: {},
            directory: [],
            sync: { version: 2, ack },
          }),
        );
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/net/exec/info") {
      const sender = this.#verifySignedRequest(req, url.pathname + url.search, "");
      if (!this.sharedOrgIds(sender).size) {
        throw Object.assign(new Error("sender has no shared org"), { status: 403 });
      }
      let remoteExecution = Boolean(this.netExecHandler);
      if (typeof this.netExecHandler?.capability === "function") {
        try {
          const cap = this.netExecHandler.capability({ senderHostId: sender });
          remoteExecution = Boolean(cap?.allowed ?? cap);
        } catch {
          remoteExecution = false;
        }
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(
        JSON.stringify({
          ok: true,
          hostId: this.host.id,
          name: this.name,
          remoteExecution,
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/net/exec/turn") {
      const raw = await readRawBody(req);
      const sender = this.#verifySignedRequest(req, url.pathname + url.search, raw);
      if (!this.sharedOrgIds(sender).size) {
        throw Object.assign(new Error("sender has no shared org"), { status: 403 });
      }
      if (!this.netExecHandler) {
        throw Object.assign(new Error("remote execution disabled on this host"), { status: 403 });
      }
      await this.netExecHandler({ req, res, rawBody: raw, senderHostId: sender });
      return;
    }
    if (this.webDir && req.method === "GET" && !url.pathname.startsWith("/api/")) {
      if (this.#serveStatic(url.pathname, res)) return;
    }
    errorResponse(res, 404, "not found");
  }

  #serveStatic(pathname, res) {
    const root = this.webDir;
    if (!root) return false;
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (relative.includes("..")) return false;
    const file = join(root, relative);
    try {
      const body = readFileSync(file);
      const ext = file.slice(file.lastIndexOf("."));
      const type =
        ext === ".html"
          ? "text/html; charset=utf-8"
          : ext === ".js"
            ? "text/javascript; charset=utf-8"
            : ext === ".css"
              ? "text/css; charset=utf-8"
              : ext === ".json"
                ? "application/json; charset=utf-8"
                : "application/octet-stream";
      res.writeHead(200, { "Content-Type": type });
      res.end(body);
      return true;
    } catch {
      return false;
    }
  }
}

export {
  createIdentity,
  createRoomGenesis,
  isDiscoverableHostPeer,
  reduceOrg,
  reduceRoom,
  reduceTasks,
  publicOrgState,
  publicRoomState,
  publicTaskState,
};
