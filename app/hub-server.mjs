// Standalone P1 hub role HTTP server.
//
// The hub is a communication-only component. It never creates a Store,
// gateway host, runtime, turn, workspace or peer/exec path. All non-hub API
// requests are rejected with 403 hub_role_forbidden and audited.

import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { idForKey, sha256Hex, verifyEvent } from "../engine/src/decentralized/crypto.mjs";
import { reduceOrg } from "../engine/src/decentralized/org-ledger.mjs";
import { verifyDirectorySnapshot } from "../engine/src/decentralized/directory.mjs";
import { startSniRelay, validateRelayRoutes } from "./hub-relay.mjs";
import { verifyHostCert } from "../engine/src/decentralized/org-ledger.mjs";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../engine/src/audit.mjs";
import {
  hubSignedHeaders,
  HUB_DEFAULT_INVITE_TTL_MS,
  HUB_HEADER_NAMES,
  HUB_MAX_INVITE_TTL_MS,
  HUB_REQUEST_WINDOW_MS,
  HubStateStore,
  hostIdForPublicKey,
  hubConfigFromEnv,
  hubHeadView,
  hubInviteCodeHash,
  inviteCodeMatches,
  isAuthDisabled,
  loadOrCreateHubIdentity,
  normalizeCertFingerprint,
  validateHostId,
  validateInviteCode,
  validateInviteId,
  validateServerName,
  verifyHubSignature,
} from "./hub-role.mjs";

const MAX_BODY_BYTES = Math.max(
  1024,
  Math.min(4 * 1024 * 1024, Number(process.env.AGENT_IM_HUB_MAX_BODY_BYTES) || 1024 * 1024),
);
const MAX_PUSH_EVENTS = 200;

function sendJson(res, status, payload, { gzip = false } = {}) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (gzip) {
    const body = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("Content-Length", Buffer.byteLength(body));
    res.end(body);
    return;
  }
  res.end(JSON.stringify(payload));
}

function sendError(res, status, error, code, extra = {}) {
  sendJson(res, status, { error, code, ...extra });
}

async function readJsonBody(req, res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      sendError(res, 413, "request body too large", "payload_too_large");
      return null;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return { rawText: "", body: {} };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendError(res, 400, "invalid JSON body", "invalid_json");
      return null;
    }
    return { rawText: text, body: parsed };
  } catch {
    sendError(res, 400, "invalid JSON body", "invalid_json");
    return null;
  }
}

function safeAuditString(value, max = 128) {
  let out = "";
  for (const ch of String(value ?? "")) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) out += ch;
    if (out.length >= max) break;
  }
  return out;
}

function safeAuditPath(pathname) {
  return safeAuditString(pathname, 200);
}

export async function runHubServer({
  port = 8790,
  hostName = "127.0.0.1",
  dataDir,
  log = console.log,
  env = process.env,
  onListening = null,
  stopSignal = null,
} = {}) {
  if (!dataDir) throw new Error("runHubServer requires dataDir");
  mkdirSync(dataDir, { recursive: true });
  const config = hubConfigFromEnv(env, { port, hostName });
  const identity = loadOrCreateHubIdentity({ dataDir, name: config.hubId ?? "hub" });
  const hubId = config.hubId || identity.id;
  const state = new HubStateStore({
    filePath: join(dataDir, "hub-state.json"),
    hubId,
    orgId: config.orgId,
    epoch: config.epoch,
    maxEvents: config.maxQueueEvents,
    presenceTtlMs: config.presenceTtlMs,
  });
  const hostRateBuckets = new Map();
  const rateLimitPerMinute = config.rateLimitPerMinute;
  const checkHostRate = (hostId) => {
    const now = Date.now();
    let bucket = hostRateBuckets.get(hostId);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + 60_000 };
      hostRateBuckets.set(hostId, bucket);
    }
    if (bucket.count >= rateLimitPerMinute) {
      return { allowed: false, retryAfterMs: Math.max(1000, bucket.resetAt - now) };
    }
    bucket.count += 1;
    return { allowed: true, retryAfterMs: 0 };
  };
  const deriveOrgState = (orgId = state.orgId) => {
    const rows = state.state.events?.[state.orgId] ?? [];
    const events = rows
      .map((row) => row.payload)
      .filter((event) => event && typeof event.type === "string" && event.type.startsWith("org."));
    if (!events.some((event) => event.type === "org.genesis")) return null;
    try {
      const reduced = reduceOrg(events);
      return reduced?.orgId === orgId ? reduced : null;
    } catch {
      return null;
    }
  };
  const audit = new AuditLog(join(dataDir, "audit.jsonl"));
  const writeAudit = (entry) => {
    const clean = { role: "hub", hubId: state.hubId, orgId: state.orgId };
    for (const [key, value] of Object.entries(entry)) {
      if (value === undefined) continue;
      if (typeof value === "string") clean[key] = safeAuditString(value, key === "path" ? 200 : 128);
      else if (value === null || typeof value === "number" || typeof value === "boolean") {
        clean[key] = value;
      } else if (typeof value === "object") clean[key] = value;
    }
    audit.write(clean);
  };
  let relayServer = null;
  const redline = {
    runtime: false,
    gateway: false,
    turn: false,
    exec: false,
    workspace: false,
    peer: false,
    toolGate: false,
  };
  const infoView = () => ({
    role: "hub",
    hubId: state.hubId,
    orgId: state.orgId,
    epoch: state.epoch,
    parent: config.parent,
    serverName: config.serverName,
    listen: config.listen,
    endpoint: config.endpoint,
    homeserver: config.homeserver,
    certFingerprint: config.certFingerprint,
    publicKey: identity.publicKey,
    keyId: identity.id,
    streams: ["ledger", "directory", "task", "presence"],
    versions: { hub: 1 },
    capabilities: {
      sync: true,
      modeS: Boolean(config.homeserver),
      modeF: true,
      relay: relayServer !== null,
      redlineGuard: true,
      anchors: true,
      checkpoint: true,
      gzip: true,
      multiLevel: true,
    },
    anchorPolicy: {
      anchorMode: config.anchorMode,
      checkpointMaxAge: config.checkpointMaxAgeMs,
      headGossipMaxAge: config.headGossipMaxAgeMs,
      anchorStaleAfter: config.anchorStaleAfterMs,
      anchorDegradeAfter: config.anchorDegradeAfterMs,
    },
    attestation: {
      parent: config.parent,
      parentHubId: config.parentHubId ?? null,
      protocolVersion: 1,
    },
    maxQueueEvents: config.maxQueueEvents,
    presenceTtlMs: config.presenceTtlMs,
    redline,
    hostId: null,
    executable: false,
    hubHead: hubHeadView(state, identity),
    createdAt: state.createdAt,
  });

  const adminAllowed = (req) => {
    if (config.adminToken) {
      const header = String(req.headers.authorization ?? "");
      const match = /^Bearer\s+(.+)$/i.exec(header);
      const supplied = Buffer.from(String(match?.[1] ?? ""), "utf8");
      const expected = Buffer.from(config.adminToken, "utf8");
      return supplied.length === expected.length && timingSafeEqual(supplied, expected);
    }
    return isAuthDisabled(env);
  };

  const deny = (res, status, error, code, auditKind, extras = {}, sendExtra = {}) => {
    writeAudit({ kind: auditKind, code, error, result: "denied", ...extras });
    sendError(res, status, error, code, sendExtra);
  };

  const signedHeaders = (req) => ({
    hostId: String(req.headers[HUB_HEADER_NAMES.host] ?? "").trim(),
    ts: String(req.headers[HUB_HEADER_NAMES.ts] ?? "").trim(),
    nonce: String(req.headers[HUB_HEADER_NAMES.nonce] ?? "").trim(),
    sig: String(req.headers[HUB_HEADER_NAMES.sig] ?? "").trim(),
  });

  const checkSignedEnvelope = (req, path, rawText, publicKey) => {
    const headers = signedHeaders(req);
    if (!headers.hostId || !headers.ts || !headers.nonce || !headers.sig) {
      return {
        ok: false,
        status: 401,
        error: "signed hub request required",
        code: "signed_request_required",
      };
    }
    if (!/^[a-f0-9]{16,64}$/i.test(headers.nonce)) {
      return { ok: false, status: 401, error: "invalid hub request nonce", code: "invalid_hub_nonce" };
    }
    const ts = Number(headers.ts);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > HUB_REQUEST_WINDOW_MS) {
      return { ok: false, status: 401, error: "stale hub request", code: "stale_hub_request" };
    }
    if (!publicKey || typeof publicKey !== "string") {
      return {
        ok: false,
        status: 401,
        error: "invalid hub request signature",
        code: "invalid_hub_signature",
      };
    }
    const valid = verifyHubSignature({
      publicKey,
      hostId: headers.hostId,
      method: req.method ?? "POST",
      path,
      ts: headers.ts,
      nonce: headers.nonce,
      sig: headers.sig,
      bodyText: rawText,
    });
    if (!valid) {
      return {
        ok: false,
        status: 401,
        error: "invalid hub request signature",
        code: "invalid_hub_signature",
      };
    }
    return { ok: true, headers };
  };

  const requireAttachedHost = (req, path, rawText, res) => {
    const headers = signedHeaders(req);
    if (!headers.hostId || !headers.ts || !headers.nonce || !headers.sig) {
      sendError(res, 401, "signed hub request required", "signed_request_required");
      writeAudit({
        kind: "hub_relay_denied",
        code: "signed_request_required",
        endpoint: safeAuditPath(path),
      });
      return null;
    }
    const host = state.hostById(headers.hostId);
    if (!host || host.status !== "active") {
      const code = host && host.status !== "active" ? "host_not_active" : "host_not_attached";
      sendError(res, 403, host ? "host is not active on this hub" : "host is not attached to this hub", code);
      writeAudit({
        kind: host && host.status !== "active" ? "hub_host_revoked" : "hub_relay_denied",
        code,
        endpoint: safeAuditPath(path),
        hostId: headers.hostId,
        result: "denied",
      });
      return null;
    }
    const checked = checkSignedEnvelope(req, path, rawText, host.publicKey);
    if (!checked.ok) {
      sendError(res, checked.status, checked.error, checked.code);
      writeAudit({
        kind: "hub_relay_denied",
        code: checked.code,
        endpoint: safeAuditPath(path),
        hostId: headers.hostId,
      });
      return null;
    }
    if (!state.consumeNonce(`host:${headers.hostId}:${headers.nonce}`)) {
      sendError(res, 401, "replayed hub request", "replayed_hub_request");
      writeAudit({
        kind: "hub_relay_denied",
        code: "replayed_hub_request",
        endpoint: safeAuditPath(path),
        hostId: headers.hostId,
      });
      return null;
    }
    return host;
  };

  const handleInvite = async (req, res) => {
    if (!adminAllowed(req)) {
      deny(res, 401, "hub admin authorization required", "hub_admin_required", "hub_invite_denied");
      return;
    }
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { body } = parsed;
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      deny(res, 403, "organization does not match hub", "hub_cross_org_denied", "hub_invite_denied", {
        orgId,
      });
      return;
    }
    let inviteId;
    if (body.inviteId === undefined || body.inviteId === null || body.inviteId === "") {
      inviteId = `inv_${randomBytes(12).toString("hex")}`;
    } else {
      inviteId = validateInviteId(body.inviteId);
      if (!inviteId) {
        deny(res, 400, "invalid inviteId", "invalid_invite_id", "hub_invite_denied", { orgId });
        return;
      }
    }
    let code;
    if (body.code === undefined || body.code === null || body.code === "") {
      code = randomBytes(18).toString("base64url");
    } else {
      code = validateInviteCode(body.code);
      if (!code) {
        deny(res, 400, "invalid invite code", "invalid_invite_code", "hub_invite_denied", {
          orgId,
          inviteId,
        });
        return;
      }
    }
    const now = Date.now();
    let expiresAt;
    if (body.expiresAt !== undefined) {
      const raw = typeof body.expiresAt === "number" ? body.expiresAt : Date.parse(String(body.expiresAt));
      if (!Number.isFinite(raw)) {
        deny(res, 400, "invalid invite expiry", "invalid_invite_expiry", "hub_invite_denied", {
          orgId,
          inviteId,
        });
        return;
      }
      expiresAt = raw;
    } else if (body.ttlMs !== undefined) {
      const ttl = Number(body.ttlMs);
      if (!Number.isFinite(ttl) || ttl <= 0 || ttl > HUB_MAX_INVITE_TTL_MS) {
        deny(res, 400, "invalid invite ttl", "invalid_invite_expiry", "hub_invite_denied", {
          orgId,
          inviteId,
        });
        return;
      }
      expiresAt = now + Math.floor(ttl);
    } else {
      expiresAt = now + HUB_DEFAULT_INVITE_TTL_MS;
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + HUB_MAX_INVITE_TTL_MS) {
      deny(res, 400, "invalid invite expiry", "invalid_invite_expiry", "hub_invite_denied", {
        orgId,
        inviteId,
      });
      return;
    }
    let pinnedCert = null;
    if (body.certFingerprint !== undefined && body.certFingerprint !== null && body.certFingerprint !== "") {
      pinnedCert = normalizeCertFingerprint(body.certFingerprint);
      if (!pinnedCert) {
        deny(res, 400, "invalid certFingerprint", "invalid_cert_fingerprint", "hub_invite_denied", {
          orgId,
          inviteId,
        });
        return;
      }
    }
    let pinnedServerName = null;
    if (body.serverName !== undefined && body.serverName !== null && body.serverName !== "") {
      pinnedServerName = validateServerName(body.serverName);
      if (!pinnedServerName) {
        deny(res, 400, "invalid serverName", "invalid_server_name", "hub_invite_denied", { orgId, inviteId });
        return;
      }
    }
    let inviteePublicKey = null;
    if (
      body.inviteePublicKey !== undefined &&
      body.inviteePublicKey !== null &&
      body.inviteePublicKey !== ""
    ) {
      const pub = String(body.inviteePublicKey).trim();
      if (!pub.includes("BEGIN PUBLIC KEY") || pub.length > 4096) {
        deny(res, 400, "invalid inviteePublicKey", "invalid_invitee_public_key", "hub_invite_denied", {
          orgId,
          inviteId,
        });
        return;
      }
      inviteePublicKey = pub;
    }
    const invite = state.createInvite({
      inviteId,
      orgId: state.orgId,
      codeHash: hubInviteCodeHash({ orgId: state.orgId, inviteId, code }),
      expiresAt,
      certFingerprint: pinnedCert,
      serverName: pinnedServerName,
      inviteePublicKey,
    });
    if (!invite) {
      deny(res, 409, "invite already exists", "invite_exists", "hub_invite_denied", { orgId, inviteId });
      return;
    }
    writeAudit({
      kind: "hub_invite",
      inviteId,
      expiresAt: new Date(expiresAt).toISOString(),
      pinnedCert: Boolean(pinnedCert),
      pinnedServerName: Boolean(pinnedServerName),
      result: "ok",
    });
    sendJson(res, 200, {
      ok: true,
      invite: {
        inviteId,
        orgId: state.orgId,
        hubId: state.hubId,
        code,
        expiresAt: new Date(expiresAt).toISOString(),
        hubEndpoint: config.endpoint,
        ...(pinnedCert ? { certFingerprint: pinnedCert } : {}),
        ...(pinnedServerName ? { serverName: pinnedServerName } : {}),
      },
    });
  };

  const effectiveHostStatus = (host) => {
    if (!host) return "unknown";
    if (host.status !== "active") return host.status;
    if (host.kind === "hub") return "active";
    const orgState = deriveOrgState();
    if (!orgState?.hosts) return host.status;
    return orgState.hosts[host.hostId]?.status === "active" ? "active" : "awaiting_join";
  };

  const attachPayload = (host, attachId, { reused = false } = {}) => {
    const events = state.state.events?.[state.orgId] ?? [];
    const hostStatus = effectiveHostStatus(host);
    const orgEvents = events
      .map((row) => row.payload)
      .filter((event) => event && typeof event.type === "string" && event.type.startsWith("org."));
    const hubInfo = infoView();
    return {
      ok: true,
      ...(reused ? { reused: true } : {}),
      attachId,
      status: hostStatus,
      hub: hubInfo,
      host: {
        hostId: host.hostId,
        orgId: host.orgId,
        serverName: host.serverName,
        certFingerprint: host.certFingerprint,
        publicKey: host.publicKey,
        mode: host.mode,
        kind: host.kind ?? "edge",
        endpoint: host.endpoint ?? null,
        status: hostStatus,
      },
      uplink: { endpoint: config.endpoint, parent: config.parent },
      config: {
        hubId: state.hubId,
        orgId: state.orgId,
        epoch: state.epoch,
        serverName: config.serverName,
        homeserver: config.homeserver,
      },
      modeS: config.homeserver ? { homeserver: config.homeserver, serverName: config.serverName } : null,
      anchorPolicy: hubInfo.anchorPolicy,
      hubHead: hubInfo.hubHead,
      bootstrap: {
        hubSeq: state.hubSeq,
        cursor: state.hubSeq,
        stateDigest: sha256Hex(orgEvents.length ? orgEvents : events),
        eventHeadHash: state.headHash,
        events: state.pullEvents({ sinceHubSeq: 0 }).events ?? [],
        more: false,
      },
    };
  };

  const handleAttach = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const auditBase = {
      inviteId: typeof body.inviteId === "string" ? safeAuditString(body.inviteId) : null,
    };
    const failAttach = (status, error, code, extras = {}, sendExtras = {}) => {
      deny(res, status, error, code, "hub_attach_denied", { ...auditBase, ...extras }, sendExtras);
    };
    if (body.hubId !== undefined && body.hubId !== null && String(body.hubId) !== state.hubId) {
      failAttach(403, "hub epoch or hub id is stale", "hub_epoch_stale");
      return;
    }
    if (body.epoch !== undefined && body.epoch !== null) {
      const reqEpoch = Number(body.epoch);
      if (!Number.isInteger(reqEpoch) || reqEpoch < Number(state.epoch)) {
        failAttach(403, "hub epoch is stale", "hub_epoch_stale");
        return;
      }
    }
    const headers = signedHeaders(req);
    if (!headers.hostId || !headers.ts || !headers.nonce || !headers.sig) {
      failAttach(401, "signed hub request required", "signed_request_required");
      return;
    }
    const publicKey = typeof body.publicKey === "string" ? body.publicKey : null;
    if (!publicKey) {
      failAttach(400, "publicKey is required for signed attach", "invalid_public_key");
      return;
    }
    const checked = checkSignedEnvelope(req, path, rawText, publicKey);
    if (!checked.ok) {
      failAttach(checked.status, checked.error, checked.code, { hostId: signedHeaders(req).hostId || null });
      return;
    }
    const hostId = validateHostId(checked.headers.hostId);
    if (!hostId) {
      failAttach(400, "invalid hostId", "invalid_host_id", { hostId: checked.headers.hostId || null });
      return;
    }
    const kind =
      String(body.kind ?? "edge")
        .trim()
        .toLowerCase() === "hub"
        ? "hub"
        : "edge";
    const derivedHostId = kind === "hub" ? idForKey(publicKey, "hub") : hostIdForPublicKey(publicKey);
    const bodyHostId = typeof body.hostId === "string" ? body.hostId.trim() : "";
    if (!bodyHostId) {
      failAttach(400, "hostId is required", "invalid_request", { hostId });
      return;
    }
    if (bodyHostId !== hostId) {
      failAttach(403, "signed host does not match hostId", "host_id_mismatch", { hostId });
      return;
    }
    if (!derivedHostId) {
      failAttach(400, "invalid publicKey", "invalid_public_key", { hostId });
      return;
    }
    if (hostId !== derivedHostId) {
      failAttach(403, "hostId does not match publicKey", "host_id_mismatch", { hostId });
      return;
    }
    const rawHostCert = body.hostCert ?? null;
    if (body.hostCert) {
      const inviteePub = body.invitee?.publicKey ?? body.masterPublicKey ?? null;
      if (
        !inviteePub ||
        !verifyHostCert(body.hostCert, inviteePub) ||
        body.hostCert.hostId !== hostId ||
        body.hostCert.hostPublicKey !== publicKey
      ) {
        failAttach(403, "invalid host certificate", "invalid_host_cert", { hostId });
        return;
      }
    }
    if (!state.consumeNonce(`attach:${hostId}:${checked.headers.nonce}`)) {
      failAttach(401, "replayed hub request", "replayed_hub_request", { hostId });
      return;
    }
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      failAttach(403, "organization does not match hub", "hub_cross_org_denied", { hostId, orgId });
      return;
    }
    const attachInviteId = validateInviteId(body.inviteId) ?? "";
    const attachId = `attach_${createHash("sha256").update(["agentim-hub-attach-v1", state.orgId, state.hubId, hostId, attachInviteId].join("\n")).digest("hex").slice(0, 32)}`;
    const paramsDigest = createHash("sha256")
      .update(
        JSON.stringify({
          orgId: state.orgId,
          hostId,
          publicKey,
          inviteId: attachInviteId,
          certFingerprint: String(body.certFingerprint ?? ""),
          serverName: String(body.serverName ?? ""),
          mode: String(body.mode ?? "S").toUpperCase(),
          kind,
          endpoint: String(body.endpoint ?? ""),
        }),
      )
      .digest("hex");
    const existingAttach = state.findAttach(attachId);
    if (existingAttach) {
      if (existingAttach.paramsDigest !== paramsDigest) {
        failAttach(409, "attach request conflicts with existing attachId", "attach_conflict", { hostId });
        return;
      }
      const existingHost = state.hostById(existingAttach.hostId);
      writeAudit({ kind: "hub_attach_duplicate", hostId, attachId, result: "ok" });
      sendJson(res, 200, attachPayload(existingHost, attachId, { reused: true }));
      return;
    }
    const ledgerAuth = !body.inviteId && !body.code;
    let inviteId = null;
    let invite;
    if (ledgerAuth) {
      const ledger = deriveOrgState();
      const hubRecord = ledger?.hubs?.[state.hubId] ?? null;
      const ledgerHost = ledger?.hosts?.[hostId] ?? null;
      if (!ledger || !hubRecord || hubRecord.status !== "active") {
        failAttach(403, "hub is not active in organization ledger", "hub_not_registered", { hostId, orgId });
        return;
      }
      if (String(hubRecord.publicKey ?? "").trim() !== String(identity.publicKey ?? "").trim()) {
        failAttach(403, "hub public key does not match organization ledger", "hub_identity_mismatch", {
          hostId,
          orgId,
        });
        return;
      }
      if (
        !ledgerHost ||
        ledgerHost.status !== "active" ||
        String(ledgerHost.publicKey ?? "").trim() !== String(publicKey).trim()
      ) {
        failAttach(403, "host is not active in organization ledger", "host_not_active", { hostId, orgId });
        return;
      }
      invite = {
        inviteId: null,
        orgId: state.orgId,
        certFingerprint: null,
        serverName: null,
        inviteePublicKey: null,
      };
    } else {
      inviteId = validateInviteId(body.inviteId);
      const code = validateInviteCode(body.code);
      if (!inviteId || !code) {
        failAttach(403, "invalid or missing invite", "invite_invalid", { hostId, orgId });
        return;
      }
      invite = state.state.invites[inviteId] ?? null;
      if (
        !invite ||
        invite.orgId !== state.orgId ||
        !inviteCodeMatches(invite.codeHash, { orgId: state.orgId, inviteId, code })
      ) {
        failAttach(403, "invalid or missing invite", "invite_invalid", { hostId, orgId, inviteId });
        return;
      }
      if (invite.usedAt) {
        failAttach(409, "invite already used", "invite_used", { hostId, orgId, inviteId });
        return;
      }
      if (Number(invite.expiresAt) <= Date.now()) {
        failAttach(403, "invite expired", "invite_expired", { hostId, orgId, inviteId });
        return;
      }
    }
    if (invite.inviteePublicKey) {
      const providedInvitee = body.invitee?.publicKey ?? body.masterPublicKey ?? null;
      if (
        typeof providedInvitee !== "string" ||
        providedInvitee.trim() !== String(invite.inviteePublicKey).trim()
      ) {
        failAttach(403, "invitee public key does not match invite", "invitee_mismatch", {
          hostId,
          orgId,
          inviteId,
        });
        return;
      }
      if (
        rawHostCert &&
        (!verifyHostCert(rawHostCert, invite.inviteePublicKey) ||
          rawHostCert.hostId !== hostId ||
          rawHostCert.hostPublicKey !== publicKey)
      ) {
        failAttach(403, "invalid host certificate", "invalid_host_cert", { hostId, orgId, inviteId });
        return;
      }
    }
    const certFingerprint = normalizeCertFingerprint(body.certFingerprint);
    if (!certFingerprint) {
      failAttach(400, "valid certFingerprint is required", "invalid_cert_fingerprint", {
        hostId,
        orgId,
        inviteId,
      });
      return;
    }
    if (invite.certFingerprint && invite.certFingerprint !== certFingerprint) {
      failAttach(403, "certificate fingerprint does not match invite", "cert_fingerprint_mismatch", {
        hostId,
        orgId,
        inviteId,
      });
      return;
    }
    const rawServerName = body.serverName ?? invite.serverName ?? null;
    const serverName = validateServerName(rawServerName);
    if (!serverName) {
      failAttach(400, "valid serverName is required", "invalid_server_name", {
        hostId,
        orgId,
        inviteId,
      });
      return;
    }
    if (invite.serverName && serverName !== invite.serverName) {
      failAttach(403, "serverName does not match invite", "server_name_mismatch", {
        hostId,
        orgId,
        inviteId,
      });
      return;
    }
    const existing = state.hostById(hostId);
    const rejoining = existing?.status === "removed";
    if (existing && !rejoining) {
      if (existing.certFingerprint !== certFingerprint) {
        failAttach(409, "host certificate fingerprint changed", "cert_fingerprint_mismatch", {
          hostId,
          orgId,
          inviteId,
        });
      } else {
        failAttach(409, "host is already attached", "host_already_attached", { hostId, orgId, inviteId });
      }
      return;
    }
    const owner = state.serverNameOwner(serverName, rejoining ? hostId : null);
    if (owner) {
      failAttach(409, "serverName is already attached to another host", "server_name_conflict", {
        hostId,
        orgId,
        inviteId,
      });
      return;
    }
    let endpoint = null;
    if (body.endpoint !== undefined && body.endpoint !== null && body.endpoint !== "") {
      endpoint = String(body.endpoint).trim();
      if (!/^https?:\/\/[^\s]{1,400}$/i.test(endpoint)) {
        failAttach(400, "invalid endpoint", "invalid_endpoint", { hostId, orgId, inviteId });
        return;
      }
    }
    const modeRaw = String(body.mode ?? "S")
      .trim()
      .toUpperCase();
    if (!["S", "F"].includes(modeRaw)) {
      failAttach(400, "invalid mode", "invalid_mode", { hostId, orgId, inviteId });
      return;
    }
    if (modeRaw === "S" && !config.homeserver) {
      failAttach(409, "hub homeserver is not configured for mode S", "mode_s_unavailable", {
        hostId,
        orgId,
        inviteId,
      });
      return;
    }
    if (ledgerAuth && modeRaw === "S" && deriveOrgState()?.hubPolicy?.allowModeS === false) {
      failAttach(403, "mode S is disabled by organization policy", "mode_s_forbidden", { hostId, orgId });
      return;
    }
    const now = Date.now();
    const host = {
      hostId,
      orgId: state.orgId,
      kind,
      attachId,
      protocolVersion: Number(body.protocolVersion ?? 1) || 1,
      scope: body.scope ? String(body.scope).slice(0, 120) : null,
      hostname:
        String(body.hostName ?? "")
          .trim()
          .slice(0, 128) || null,
      endpoint,
      publicKey,
      certFingerprint,
      serverName,
      mode: modeRaw,
      status: "active",
      attachedAt: now,
      updatedAt: now,
      lastSeenAt: null,
    };
    const attached = state.attachHost({ invite: ledgerAuth ? null : invite, host, attachId, paramsDigest });
    if (rejoining) {
      writeAudit({ kind: "host_rejoin", hostId, serverName, inviteId, result: "ok" });
    }
    writeAudit({
      kind: "hub_attach",
      hostId,
      serverName,
      mode: modeRaw,
      hostKind: kind,
      inviteId,
      auth: ledgerAuth ? "ledger" : "invite",
      result: "ok",
    });
    sendJson(res, 200, attachPayload(attached ?? host, attachId));
  };

  const checkEpochFields = (body, res) => {
    if (body?.hubId !== undefined && body?.hubId !== null && String(body.hubId) !== state.hubId) {
      sendError(res, 403, "hub epoch or hub id is stale", "hub_epoch_stale");
      return false;
    }
    if (body?.epoch !== undefined && body?.epoch !== null) {
      const epoch = Number(body.epoch);
      if (!Number.isInteger(epoch) || epoch !== Number(state.epoch)) {
        sendError(res, 403, "hub epoch mismatch", "hub_epoch_stale");
        return false;
      }
    }
    return true;
  };

  const validatePushEvent = (event, stream, host, orgState) => {
    if (!event || typeof event !== "object") return "invalid_event";
    const type = typeof event.type === "string" ? event.type : "";
    if (stream === "ledger" && type.startsWith("org.")) {
      let key;
      if (type === "org.genesis") key = event.data?.founder?.publicKey ?? null;
      else if (type === "org.member.join") key = event.data?.member?.publicKey ?? null;
      else {
        const actor = event.actor;
        key =
          orgState?.admins?.[actor]?.publicKey ??
          orgState?.members?.[actor]?.publicKey ??
          orgState?.caIssuers?.[actor]?.publicKey ??
          null;
      }
      if (!key || !verifyEvent(event, key)) return "invalid_event_signature";
    }
    if (stream === "task" && type.startsWith("task.")) {
      const authority = event.authorityHost ?? event.actor;
      const key = orgState?.hosts?.[authority]?.publicKey ?? state.hostById(authority)?.publicKey ?? null;
      if (!key || !verifyEvent(event, key)) return "invalid_event_signature";
    }
    if (stream === "directory") {
      const snapshot = event.snapshot ?? event.payload ?? event;
      const owner = snapshot.hostId ?? event.hostId ?? null;
      if (host.kind === "hub") {
        if (!owner) return "directory_host_mismatch";
        const key = orgState?.hosts?.[owner]?.publicKey ?? (owner === host.hostId ? host.publicKey : null);
        if (!key || !verifyDirectorySnapshot(snapshot, key)) return "invalid_directory_snapshot";
      } else {
        if (!owner || owner !== host.hostId) return "directory_host_mismatch";
        const key = orgState?.hosts?.[owner]?.publicKey ?? host.publicKey;
        if (!verifyDirectorySnapshot(snapshot, key)) return "invalid_directory_snapshot";
      }
      if ((snapshot.agents ?? []).some((card) => card?.visibility === "private")) {
        return "private_agent_card";
      }
    }
    return null;
  };

  const handlePush = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    if (!checkEpochFields(body, res)) return;
    const rate = checkHostRate(host.hostId);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(Math.ceil(rate.retryAfterMs / 1000)));
      writeAudit({
        kind: "hub_rate_limited",
        hostId: host.hostId,
        endpoint: "/api/hub/v1/push",
        code: "rate_limited",
      });
      sendError(res, 429, "hub rate limit exceeded", "rate_limited");
      return;
    }
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      deny(res, 403, "organization does not match hub", "hub_cross_org_denied", "hub_cross_org_denied", {
        hostId: host.hostId,
        endpoint: safeAuditPath(path),
      });
      return;
    }
    const stream = String(body.stream ?? "ledger").trim();
    if (!["ledger", "directory", "task", "presence", "room_intent"].includes(stream)) {
      sendError(res, 400, "invalid stream", "invalid_stream");
      return;
    }
    if (!Array.isArray(body.events)) {
      sendError(res, 400, "events must be an array", "invalid_request");
      return;
    }
    if (body.events.length > MAX_PUSH_EVENTS) {
      sendError(res, 413, "too many events in one push", "payload_too_large");
      return;
    }
    let workingOrgState = deriveOrgState();
    const orgEventsSoFar = (state.state.events?.[state.orgId] ?? [])
      .map((row) => row.payload)
      .filter((event) => event && typeof event.type === "string" && event.type.startsWith("org."));
    const preRejected = [];
    const validEvents = [];
    for (const event of body.events) {
      let errorCode = validatePushEvent(event, stream, host, workingOrgState);
      if (
        !errorCode &&
        stream === "ledger" &&
        typeof event?.type === "string" &&
        event.type.startsWith("org.")
      ) {
        try {
          const nextOrgState = reduceOrg([...orgEventsSoFar, event]);
          if (nextOrgState.orgId !== state.orgId) {
            errorCode = "hub_cross_org_denied";
          } else {
            workingOrgState = nextOrgState;
            orgEventsSoFar.push(event);
          }
        } catch {
          errorCode = "invalid_org_event";
        }
      }
      if (errorCode) preRejected.push({ id: String(event?.id ?? "").slice(0, 200) || null, code: errorCode });
      else validEvents.push(event);
    }
    const result = state.pushEvents({ hostId: host.hostId, stream, events: validEvents });
    result.rejected.unshift(...preRejected);
    const acceptedSet = new Set(result.accepted);
    if (stream === "directory" && result.accepted.length) {
      const latestOrgState = deriveOrgState();
      for (const event of validEvents) {
        const id = String(event?.id ?? "").trim();
        if (!acceptedSet.has(id)) continue;
        const snapshot = event.snapshot ?? event.payload ?? event;
        const owner = host.kind === "hub" ? (snapshot.hostId ?? event.hostId) : host.hostId;
        const applied = state.applyDirectorySnapshot({
          orgId: state.orgId,
          hostId: owner,
          snapshot: { ...snapshot, hostId: owner, orgId: state.orgId },
          orgState: latestOrgState,
        });
        if (!applied.ok) {
          result.accepted = result.accepted.filter((item) => item !== id);
          const codeByError = {
            "stale snapshot": "stale_snapshot",
            "private agent card rejected": "private_agent_card",
            "host not active": "host_not_active",
            "host mismatch": "directory_host_mismatch",
            "invalid signature": "invalid_directory_snapshot",
            "org mismatch": "hub_cross_org_denied",
          };
          result.rejected.push({ id, code: codeByError[applied.error] ?? "directory_rejected" });
        }
      }
    }
    for (const item of result.rejected.filter((entry) => entry.code === "authority_conflict")) {
      writeAudit({
        kind: "authority_conflict",
        hostId: host.hostId,
        stream,
        eventId: item.id,
        code: "authority_conflict",
        result: "denied",
      });
    }
    const loopRejected = result.rejected.filter(
      (item) => item.code === "hub_loop_rejected" || item.code === "hop_limit_exceeded",
    );
    if (loopRejected.length) {
      writeAudit({
        kind: "hub_loop_rejected",
        hostId: host.hostId,
        stream,
        count: loopRejected.length,
        result: "denied",
      });
    }
    for (const item of result.quotaDropped ?? []) {
      writeAudit({
        kind: "hub_queue_drop",
        hostId: host.hostId,
        stream: item.stream,
        eventId: item.id,
        code: item.code,
        result: "dropped",
      });
    }
    // Org ledger removals revoke host delivery/cache immediately.
    const revokedHosts = [];
    if (stream === "ledger" && result.accepted.length) {
      const latestOrg = deriveOrgState();
      if (latestOrg?.hosts) {
        for (const attached of Object.values(state.state.hosts ?? {})) {
          if (attached.status !== "active") continue;
          const ledgerHost = latestOrg.hosts[attached.hostId];
          if (ledgerHost && ledgerHost.status !== "active") {
            state.revokeHost(attached.hostId, "removed in org ledger");
            revokedHosts.push(attached.hostId);
            writeAudit({
              kind: "hub_host_revoked",
              hostId: attached.hostId,
              result: "revoked",
            });
          }
        }
      }
    }
    const hubHead = hubHeadView(state, identity);
    writeAudit({
      kind: "hub_relay_push",
      hostId: host.hostId,
      stream,
      accepted: result.accepted.length,
      duplicates: result.duplicates.length,
      rejected: result.rejected.length,
      cursor: state.hubSeq,
      result: "ok",
    });
    const payload = {
      accepted: result.accepted,
      duplicates: result.duplicates,
      rejected: result.rejected,
      quotaDropped: result.quotaDropped ?? [],
      revokedHosts,
      cursor: state.hubSeq,
      hubSeq: state.hubSeq,
      headHash: state.headHash,
      hubHead,
      queue: state.queueDepth(host.hostId),
    };
    const allQueueFull =
      result.accepted.length === 0 &&
      result.rejected.length > 0 &&
      result.rejected.every((item) => item.code === "queue_full" || item.code === "queue_full_low_priority");
    if (allQueueFull) {
      sendError(res, 507, "hub queue is full", "queue_full", payload);
      return;
    }
    sendJson(res, 200, payload);
  };

  const handlePull = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    if (!checkEpochFields(body, res)) return;
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      deny(res, 403, "organization does not match hub", "hub_cross_org_denied", "hub_cross_org_denied", {
        hostId: host.hostId,
        endpoint: safeAuditPath(path),
      });
      return;
    }
    const rate = checkHostRate(host.hostId);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(Math.ceil(rate.retryAfterMs / 1000)));
      writeAudit({
        kind: "hub_rate_limited",
        hostId: host.hostId,
        endpoint: "/api/hub/v1/pull",
        code: "rate_limited",
      });
      sendError(res, 429, "hub rate limit exceeded", "rate_limited");
      return;
    }
    let sinceHubSeq = null;
    if (body.sinceHubSeq !== undefined && body.sinceHubSeq !== null) {
      const value = Number(body.sinceHubSeq);
      if (!Number.isInteger(value) || value < 0) {
        sendError(res, 400, "invalid sinceHubSeq", "invalid_cursor");
        return;
      }
      sinceHubSeq = value;
    }
    const allowedStreams = ["ledger", "directory", "task", "presence", "room_intent"];
    let streams = null;
    if (body.streams !== undefined && body.streams !== null) {
      if (!Array.isArray(body.streams) || body.streams.some((item) => !allowedStreams.includes(item))) {
        sendError(res, 400, "invalid streams", "invalid_stream");
        return;
      }
      streams = body.streams;
    }
    const knownHead = body.knownHead && typeof body.knownHead === "object" ? body.knownHead : null;
    const includeSnapshot = Boolean(body.includeSnapshot || body.snapshot);
    const pulled = state.pullEvents({
      sinceHubSeq,
      knownHead,
      streams,
      limit: body.limit ?? null,
      limitBytes: body.limitBytes ?? null,
      includeSnapshot,
    });
    if (!pulled.ok) {
      writeAudit({
        kind: "hub_relay_pull_denied",
        hostId: host.hostId,
        sinceHubSeq,
        code: pulled.code,
        result: "denied",
      });
      sendError(res, 409, "hub head does not extend known history", pulled.code);
      return;
    }
    const ackCursor = Number.isInteger(Number(body.ackCursor))
      ? Number(body.ackCursor)
      : Number(sinceHubSeq ?? 0);
    if (Number.isInteger(ackCursor) && ackCursor >= 0) state.updateHostAck(host.hostId, ackCursor);
    const orgState = deriveOrgState();
    const wantDirectory =
      includeSnapshot || streams === null || streams.includes("directory") || Boolean(body.includeDirectory);
    const directoryCursors =
      body.cursors && typeof body.cursors.directory === "object" && body.cursors.directory !== null
        ? body.cursors.directory
        : null;
    const directory = wantDirectory
      ? state
          .directorySnapshots({ staleAfterMs: config.directoryStaleAfterMs, orgState })
          .filter(
            (snapshot) =>
              !directoryCursors ||
              directoryCursors[snapshot.hostId] === undefined ||
              Number(snapshot.seq) > Number(directoryCursors[snapshot.hostId]),
          )
      : [];
    const presence = streams === null || streams.includes("presence") ? state.presence() : [];
    const hubHead = hubHeadView(state, identity);
    const gzip =
      String(req.headers["x-hub-compress"] ?? "").toLowerCase() === "gzip" ||
      body.compress === "gzip" ||
      String(req.headers["accept-encoding"] ?? "")
        .toLowerCase()
        .includes("gzip");
    writeAudit({
      kind: "hub_relay_pull",
      hostId: host.hostId,
      sinceHubSeq,
      streams: streams ? streams.join(",") : "all",
      count: pulled.events.length,
      cursor: pulled.cursor,
      gzip,
      result: "ok",
    });
    sendJson(
      res,
      200,
      {
        events: pulled.events,
        directory,
        presence,
        checkpoints: orgState?.hubCheckpoints ?? [],
        cursor: pulled.cursor,
        hubSeq: state.hubSeq,
        headHash: state.headHash,
        hubHead,
        more: pulled.more,
        total: pulled.total,
        queue: state.queueDepth(host.hostId),
        serverTime: Date.now(),
        anchorPolicy: {
          anchorMode: config.anchorMode,
          checkpointMaxAge: config.checkpointMaxAgeMs,
          headGossipMaxAge: config.headGossipMaxAgeMs,
          anchorStaleAfter: config.anchorStaleAfterMs,
          anchorDegradeAfter: config.anchorDegradeAfterMs,
        },
      },
      { gzip },
    );
  };

  const handleHeartbeat = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    if (!checkEpochFields(body, res)) return;
    const rate = checkHostRate(host.hostId);
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(Math.ceil(rate.retryAfterMs / 1000)));
      writeAudit({
        kind: "hub_rate_limited",
        hostId: host.hostId,
        endpoint: "/api/hub/v1/heartbeat",
        code: "rate_limited",
      });
      sendError(res, 429, "hub rate limit exceeded", "rate_limited");
      return;
    }
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      deny(res, 403, "organization does not match hub", "hub_cross_org_denied", "hub_cross_org_denied", {
        hostId: host.hostId,
        endpoint: safeAuditPath(path),
      });
      return;
    }
    state.touchHost(host.hostId);
    const orgState = deriveOrgState();
    const hidden = new Set(
      Object.values(orgState?.hosts ?? {})
        .filter((item) => item?.status && item.status !== "active")
        .map((item) => item.hostId),
    );
    writeAudit({ kind: "hub_heartbeat", hostId: host.hostId, result: "ok" });
    sendJson(res, 200, {
      ok: true,
      hubId: state.hubId,
      epoch: state.epoch,
      hubHead: hubHeadView(state, identity),
      presence: state.presence(),
      queue: state.queueDepth(host.hostId),
      removed: hidden.has(host.hostId),
      anchorPolicy: {
        anchorMode: config.anchorMode,
        checkpointMaxAge: config.checkpointMaxAgeMs,
        headGossipMaxAge: config.headGossipMaxAgeMs,
        anchorStaleAfter: config.anchorStaleAfterMs,
        anchorDegradeAfter: config.anchorDegradeAfterMs,
      },
      serverTime: Date.now(),
    });
  };

  const handleAck = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    if (!checkEpochFields(body, res)) return;
    const cursor = Number(body.hubSeq ?? body.cursor ?? body.ackCursor);
    if (!Number.isInteger(cursor) || cursor < 0) {
      sendError(res, 400, "invalid ack cursor", "invalid_cursor");
      return;
    }
    state.updateHostAck(host.hostId, cursor);
    writeAudit({ kind: "hub_ack", hostId: host.hostId, cursor, result: "ok" });
    sendJson(res, 200, { ok: true, cursor, queue: state.queueDepth(host.hostId) });
  };

  const handleAnchor = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    if (!checkEpochFields(body, res)) return;
    const result = state.recordAnchorObservation({
      observerHostId: host.hostId,
      hubId: String(body.hubId ?? state.hubId),
      epoch: Number(body.epoch ?? state.epoch),
      hubSeq: Number(body.hubSeq),
      headHash: body.headHash,
      ts: Number.isFinite(Number(body.ts)) ? Number(body.ts) : null,
    });
    if (!result.ok) {
      if (result.code === "hub_equivocation_detected") {
        writeAudit({
          kind: "hub_equivocation_detected",
          hostId: host.hostId,
          hubSeq: Number(body.hubSeq),
          result: "denied",
        });
      }
      const status = result.code === "hub_epoch_stale" || result.code === "hub_mismatch" ? 403 : 400;
      sendError(res, status, "anchor observation rejected", result.code);
      return;
    }
    writeAudit({
      kind: "hub_anchor_observation",
      hostId: host.hostId,
      hubSeq: Number(body.hubSeq),
      result: "ok",
    });
    sendJson(res, 200, {
      ok: true,
      hubHead: hubHeadView(state, identity),
      observations: state.anchorObservations(),
      anchorPolicy: {
        anchorMode: config.anchorMode,
        checkpointMaxAge: config.checkpointMaxAgeMs,
        headGossipMaxAge: config.headGossipMaxAgeMs,
        anchorStaleAfter: config.anchorStaleAfterMs,
        anchorDegradeAfter: config.anchorDegradeAfterMs,
      },
    });
  };

  const handleRemoveHost = async (req, res) => {
    if (!adminAllowed(req)) {
      deny(res, 401, "admin token required", "admin_required", "hub_admin_denied");
      return;
    }
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const hostId = String(parsed.body.hostId ?? "").trim();
    if (!hostId) {
      sendError(res, 400, "hostId required", "invalid_request");
      return;
    }
    const removed = state.revokeHost(hostId, String(parsed.body.reason ?? "admin removed"));
    if (!removed) {
      sendError(res, 404, "host not found", "host_not_found");
      return;
    }
    writeAudit({ kind: "hub_host_revoked", hostId, result: "revoked" });
    sendJson(res, 200, { ok: true, hostId });
  };

  const handleBackup = async (req, res) => {
    if (!adminAllowed(req)) {
      deny(res, 401, "admin token required", "admin_required", "hub_admin_denied");
      return;
    }
    writeAudit({ kind: "hub_backup_exported", result: "ok", hubSeq: state.hubSeq });
    sendJson(res, 200, {
      version: 1,
      kind: "hub-backup",
      hubId: state.hubId,
      orgId: state.orgId,
      epoch: state.epoch,
      exportedAt: Date.now(),
      identity: {
        version: 1,
        id: identity.id,
        kind: "hub",
        name: identity.name ?? "",
        publicKey: identity.publicKey,
        privateKey: identity.privateKey,
      },
      state: state.state,
    });
  };

  const handleAuditExport = async (req, res, url) => {
    if (!adminAllowed(req)) {
      deny(res, 401, "admin token required", "admin_required", "hub_admin_denied");
      return;
    }
    const filterOrg = url?.searchParams?.get("orgId") || null;
    const limit = Math.max(1, Math.min(5000, Number(url?.searchParams?.get("limit")) || 2000));
    let entries;
    try {
      const lines = readFileSync(join(dataDir, "audit.jsonl"), "utf8").split("\n").filter(Boolean);
      entries = lines
        .slice(-limit * 2)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .filter((entry) => !filterOrg || entry.orgId === filterOrg)
        .slice(-limit);
    } catch {
      entries = [];
    }
    sendJson(res, 200, { orgId: filterOrg ?? state.orgId, count: entries.length, entries });
  };

  const handleCheckpoints = async (req, res) => {
    const orgState = deriveOrgState();
    const policy = {
      anchorMode: config.anchorMode,
      checkpointMaxAge: config.checkpointMaxAgeMs,
      headGossipMaxAge: config.headGossipMaxAgeMs,
      anchorStaleAfter: config.anchorStaleAfterMs,
      anchorDegradeAfter: config.anchorDegradeAfterMs,
    };
    sendJson(res, 200, {
      hubId: state.hubId,
      epoch: state.epoch,
      hubHead: hubHeadView(state, identity),
      anchorPolicy: policy,
      checkpoints: orgState?.hubCheckpoints ?? [],
      observations: state.anchorObservations(),
      serverTime: Date.now(),
    });
  };

  // Mode F strict SNI relay (optional). Started before HTTP listen so info reflects it.
  if (config.relayPort) {
    try {
      const rawRoutes = env.AGENT_IM_HUB_RELAY_ROUTES ? JSON.parse(env.AGENT_IM_HUB_RELAY_ROUTES) : {};
      const routes = validateRelayRoutes(rawRoutes, {
        relayListen: `127.0.0.1:${config.relayPort}`,
        relayEndpoints: env.AGENT_IM_HUB_RELAY_ENDPOINTS
          ? String(env.AGENT_IM_HUB_RELAY_ENDPOINTS).split(",")
          : [],
      });
      relayServer = await startSniRelay({
        listenHost: "127.0.0.1",
        listenPort: config.relayPort,
        routes: Object.fromEntries(routes),
        relayEndpoints: env.AGENT_IM_HUB_RELAY_ENDPOINTS
          ? String(env.AGENT_IM_HUB_RELAY_ENDPOINTS).split(",")
          : [],
        audit: writeAudit,
      });
      writeAudit({
        kind: "hub_relay_started",
        port: relayServer.port,
        routes: routes.size,
        result: "ok",
      });
    } catch (err) {
      relayServer = null;
      writeAudit({
        kind: "hub_relay_start_denied",
        code: "relay_start_failed",
        error: String(err?.message ?? "relay failed").slice(0, 120),
        result: "denied",
      });
    }
  }

  // Parent hub sync loop (multi-level): push branch-local events upward and
  // pull parent events downward, preserving event ids/signatures and cursors.
  const parentSync = {
    info: null,
    attached: false,
    inFlight: false,
    stopped: false,
    failures: 0,
    lastSyncAt: null,
    lastError: null,
    timer: null,
  };
  const parentSignedFetch = async (pathname, body) => {
    const base = String(config.parent).replace(/\/+$/, "");
    const bodyText = JSON.stringify(body);
    const headers = {
      ...hubSignedHeaders({ identity, method: "POST", path: pathname, bodyText }),
      "Content-Type": "application/json",
    };
    const res = await fetch(`${base}${pathname}`, { method: "POST", headers, body: bodyText });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  };
  const syncWithParent = async () => {
    if (!config.parent || parentSync.inFlight || parentSync.stopped) return;
    parentSync.inFlight = true;
    try {
      const base = String(config.parent).replace(/\/+$/, "");
      if (!parentSync.info) {
        const res = await fetch(`${base}/api/hub/v1/info`);
        if (!res.ok) throw Object.assign(new Error("parent info failed"), { code: "parent_info_failed" });
        const info = await res.json();
        if (config.parentHubId && info.hubId !== config.parentHubId) {
          throw Object.assign(new Error("parent hub id mismatch"), { code: "parent_hub_mismatch" });
        }
        if (
          config.parentPublicKey &&
          String(info.publicKey ?? "").trim() !== String(config.parentPublicKey).trim()
        ) {
          throw Object.assign(new Error("parent public key mismatch"), { code: "parent_key_mismatch" });
        }
        parentSync.info = info;
      }
      const parentInfo = parentSync.info;
      if (!parentSync.attached) {
        if (state.state.parentAttached) {
          parentSync.attached = true;
        } else if (config.parentInviteId && config.parentInviteCode) {
          const attach = await parentSignedFetch("/api/hub/v1/attach", {
            orgId: state.orgId,
            hubId: parentInfo.hubId,
            epoch: parentInfo.epoch,
            hostId: identity.id,
            publicKey: identity.publicKey,
            kind: "hub",
            inviteId: config.parentInviteId,
            code: config.parentInviteCode,
            certFingerprint: config.certFingerprint ?? `hub-${sha256Hex(identity.publicKey).slice(0, 24)}`,
            serverName: config.serverName,
            endpoint: config.endpoint,
            mode: "F",
          });
          if (
            attach.status === 200 ||
            (attach.status === 409 && attach.data?.code === "host_already_attached")
          ) {
            parentSync.attached = true;
            state.state.parentAttached = true;
            state.save();
          } else {
            parentSync.lastError = attach.data?.code ?? `attach_${attach.status}`;
            if (attach.data?.code === "hub_epoch_stale") parentSync.info = null;
            throw Object.assign(new Error("parent attach failed"), { code: parentSync.lastError });
          }
        } else {
          parentSync.lastError = "parent_invite_missing";
          throw Object.assign(new Error("parent invite required"), { code: "parent_invite_missing" });
        }
      }
      // Push branch queue to parent, grouped by stream, priority first.
      const batch = state.nextParentQueueBatch(200);
      const groups = new Map();
      for (const item of batch) {
        const key = item.stream ?? "ledger";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      const streamOrder = ["ledger", "task", "room_intent", "directory", "presence"];
      const ordered = [...groups.keys()].sort((a, b) => streamOrder.indexOf(a) - streamOrder.indexOf(b));
      for (const stream of ordered) {
        const items = groups.get(stream);
        const pushBody = {
          orgId: state.orgId,
          hubId: parentInfo.hubId,
          epoch: parentInfo.epoch,
          stream,
          events: items.map((item) => item.event),
        };
        const pushed = await parentSignedFetch("/api/hub/v1/push", pushBody);
        if (pushed.status === 200) {
          const acceptedIds = new Set([...(pushed.data?.accepted ?? []), ...(pushed.data?.duplicates ?? [])]);
          for (const rejected of pushed.data?.rejected ?? []) {
            if (!["queue_full", "queue_full_low_priority", "rate_limited"].includes(rejected?.code)) {
              acceptedIds.add(rejected?.id);
            }
          }
          state.ackParentQueue(items.filter((item) => acceptedIds.has(item.id)).map((item) => item.id));
        } else if (pushed.status === 403 || pushed.status === 409) {
          if (pushed.data?.code === "hub_epoch_stale") parentSync.info = null;
          parentSync.attached = false;
          if (pushed.data?.code === "host_not_attached" || pushed.data?.code === "host_not_active") {
            state.state.parentAttached = false;
            state.save();
          }
        }
      }
      // Pull parent events and snapshots downward.
      const pullBody = {
        orgId: state.orgId,
        hubId: parentInfo.hubId,
        epoch: parentInfo.epoch,
        sinceHubSeq: Number(state.state.parentCursor ?? 0),
        limit: 200,
        includeSnapshot: Boolean(state.state.parentCursor === 0),
        ackCursor: Number(state.state.parentCursor ?? 0),
      };
      const pulledRes = await parentSignedFetch("/api/hub/v1/pull", pullBody);
      if (pulledRes.status === 200 && pulledRes.data) {
        const pulled = pulledRes.data;
        const events = Array.isArray(pulled.events) ? pulled.events : [];
        const ingested = state.ingestParentEvents(events);
        const loopRejected = ingested.rejected.filter(
          (item) => item.code === "hub_loop_rejected" || item.code === "hop_limit_exceeded",
        );
        if (loopRejected.length) {
          writeAudit({
            kind: "hub_loop_rejected",
            code: loopRejected[0].code,
            count: loopRejected.length,
            source: "parent",
            result: "denied",
          });
        }
        if (Array.isArray(pulled.directory) && pulled.directory.length) {
          const orgState = deriveOrgState();
          for (const snapshot of pulled.directory) {
            if (!snapshot?.hostId) continue;
            state.applyDirectorySnapshot({
              orgId: state.orgId,
              hostId: snapshot.hostId,
              snapshot,
              orgState,
            });
          }
        }
        if (!ingested.rejected.length && Number.isInteger(Number(pulled.cursor))) {
          state.state.parentCursor = Number(pulled.cursor);
          state.save();
        }
        parentSync.lastSyncAt = Date.now();
      } else if (pulledRes.status === 403 || pulledRes.status === 409) {
        if (pulledRes.data?.code === "hub_epoch_stale") parentSync.info = null;
        parentSync.attached = false;
        if (pulledRes.data?.code === "host_not_attached" || pulledRes.data?.code === "host_not_active") {
          state.state.parentAttached = false;
          state.save();
        }
      }
      parentSync.failures = 0;
      parentSync.lastError = null;
    } catch (err) {
      parentSync.failures += 1;
      parentSync.lastError = String(err?.code ?? "parent_sync_failed").slice(0, 120);
      if (!parentSync.stopped && (parentSync.failures === 1 || parentSync.failures % 20 === 0)) {
        writeAudit({
          kind: "hub_parent_sync_failed",
          code: parentSync.lastError,
          failures: parentSync.failures,
          result: "failed",
        });
      }
    } finally {
      parentSync.inFlight = false;
    }
  };
  if (config.parent) {
    parentSync.timer = setInterval(
      () => {
        void syncWithParent();
      },
      Math.max(100, Number(env.AGENT_IM_HUB_PARENT_SYNC_MS) || 2000),
    );
    parentSync.timer.unref?.();
    setTimeout(() => {
      void syncWithParent();
    }, 100).unref?.();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = String(req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const path = url.pathname;
      if (path === "/api/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          role: "hub",
          hubId: state.hubId,
          orgId: state.orgId,
          epoch: state.epoch,
          redline,
        });
        return;
      }
      if (path === "/api/hub/v1/info" && method === "GET") {
        sendJson(res, 200, infoView());
        return;
      }
      if ((path === "/" || path === "/ops") && method === "GET") {
        const info = infoView();
        const hosts = Object.values(state.state.hosts ?? {}).map((host) => ({
          hostId: host.hostId,
          kind: host.kind ?? "edge",
          mode: host.mode ?? null,
          status: host.status ?? "unknown",
          serverName: host.serverName ?? null,
          endpoint: host.endpoint ?? null,
          lastSeenAt: host.lastSeenAt ?? null,
          queue: state.queueDepth(host.hostId),
        }));
        const esc = (value) =>
          String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
        const capabilities = info.capabilities ?? {};
        const rows = hosts
          .map(
            (h) =>
              `<tr><td>${esc(h.hostId)}</td><td>${esc(h.kind)}</td><td>${esc(h.mode)}</td><td>${esc(h.status)}</td><td>${esc(h.serverName)}</td><td>${esc(h.queue?.pending ?? 0)}</td><td>${h.lastSeenAt ? new Date(h.lastSeenAt).toISOString() : "—"}</td></tr>`,
          )
          .join("");
        const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent IM Hub Ops</title><style>body{font-family:system-ui,sans-serif;margin:24px;background:#0f1419;color:#e6edf3}h1{font-size:20px}table{border-collapse:collapse;width:100%;margin-top:12px}td,th{border:1px solid #30363d;padding:6px 8px;text-align:left;font-size:13px}code{color:#9ecbff}.muted{color:#8b949e}.card{border:1px solid #30363d;border-radius:8px;padding:12px 16px;margin:12px 0}</style></head><body>
<h1>Agent IM Hub 运维控制台</h1>
<p class="muted">只读最小运维页：不提供 Agent/房间/任务/执行 API。</p>
<div class="card"><div>hubId: <code>${esc(state.hubId)}</code> · orgId: <code>${esc(state.orgId)}</code> · epoch: <code>${esc(state.epoch)}</code></div>
<div>角色: <code>hub</code> · 红线守卫: <code>${esc(redline)}</code> · hubHead: <code>${esc(info.hubHead ?? "—")}</code></div>
<div>S 共享 homeserver 能力: <code>${capabilities.modeS ? "enabled" : "disabled"}</code> (${esc(config.homeserver ?? "not configured")}) · F 联邦能力: <code>${capabilities.modeF ? "enabled" : "disabled"}</code></div></div>
<h2>已附着 Host (${hosts.length})</h2>
<table><thead><tr><th>hostId</th><th>kind</th><th>mode</th><th>status</th><th>serverName</th><th>queue</th><th>lastSeen</th><th>操作</th></tr></thead><tbody>${hosts.map((h) => `<tr><td>${esc(h.hostId)}</td><td>${esc(h.kind)}</td><td>${esc(h.mode)}</td><td>${esc(h.status)}</td><td>${esc(h.serverName)}</td><td>${esc(h.queue?.pending ?? 0)}</td><td>${h.lastSeenAt ? new Date(h.lastSeenAt).toISOString() : "—"}</td><td>${h.status === "active" ? `<button type="button" onclick="removeHost('${esc(h.hostId)}')">移除</button>` : ""}</td></tr>`).join("") || '<tr><td colspan="8" class="muted">暂无</td></tr>'}</tbody></table>
<h2>运维操作</h2>
<div class="card"><input id="admin-token" placeholder="hub admin token" type="password" size="36"> <button type="button" id="btn-backup">下载备份</button> <button type="button" id="btn-audit">导出审计</button> <span id="ops-result" class="muted"></span><pre id="ops-output" class="muted" style="max-height:220px;overflow:auto"></pre></div>
<h2>同意加入组织</h2>
<div class="card"><p class="muted">粘贴邀请方 edge 地址、一次性 inviteId 与 code（不落盘、不写入 localStorage）。</p>
<form id="join-form"><input id="join-edge" placeholder="edge endpoint 例如 http://host:8790" size="38"> <input id="join-id" placeholder="inviteId"> <input id="join-code" placeholder="code" type="password"> <input id="join-token" placeholder="hub admin token" type="password"> <button type="submit">同意加入</button></form><pre id="join-result" class="muted"></pre></div>
<p class="muted">数据源: /api/hub/v1/info、hub-state；刷新页面更新。备份请使用 /api/hub/v1/backup（需 hub admin token）。</p>
<script>
async function hubAdminFetch(path, init = {}) {
  const token = document.getElementById("admin-token").value || document.getElementById("join-token").value;
  return fetch(path, { ...init, headers: { ...(init.headers || {}), Authorization: "Bearer " + token } });
}
async function removeHost(hostId) {
  if (!confirm("移除 host " + hostId + "？")) return;
  const res = await hubAdminFetch("/api/hub/v1/hosts/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId }) });
  document.getElementById("ops-result").textContent = res.ok ? "已移除 " + hostId : "移除失败 " + res.status;
}
document.getElementById("btn-backup").addEventListener("click", async () => {
  const res = await hubAdminFetch("/api/hub/v1/backup");
  document.getElementById("ops-result").textContent = res.ok ? "备份已下载" : "备份失败 " + res.status;
  if (res.ok) {
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "hub-backup.json"; a.click();
  }
});
document.getElementById("btn-audit").addEventListener("click", async () => {
  const res = await hubAdminFetch("/api/hub/v1/audit/export?limit=200");
  const text = await res.text();
  document.getElementById("ops-result").textContent = res.ok ? "审计已导出" : "审计失败 " + res.status;
  document.getElementById("ops-output").textContent = text.slice(0, 20000);
});
document.getElementById("join-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const out = document.getElementById("join-result");
  out.textContent = "提交中…";
  try {
    const res = await fetch("/api/hub/v1/join", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + document.getElementById("join-token").value },
      body: JSON.stringify({
        edgeEndpoint: document.getElementById("join-edge").value.trim(),
        inviteId: document.getElementById("join-id").value.trim(),
        code: document.getElementById("join-code").value,
      }),
    });
    const data = await res.json().catch(() => ({}));
    out.textContent = res.ok ? "已加入: " + (data.orgName || data.orgId || "") + " (accepted=" + data.accepted + ")" : "失败: " + (data.code || res.status);
  } catch (err) {
    out.textContent = "失败: " + err.message;
  }
});
</script>
</body></html>`;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }
      if (path === "/api/hub/v1/invite" && method === "POST") {
        await handleInvite(req, res);
        return;
      }
      if (path === "/api/hub/v1/join" && method === "POST") {
        if (!adminAllowed(req)) {
          deny(res, 401, "hub admin authorization required", "hub_admin_required", "hub_invite_denied");
          return;
        }
        const parsed = await readJsonBody(req, res);
        if (!parsed) return;
        const { body } = parsed;
        const edgeEndpoint = String(body?.edgeEndpoint ?? "").replace(/\/+$/, "");
        const inviteId = String(body?.inviteId ?? "").trim();
        const code = String(body?.code ?? "");
        if (!/^https?:\/\/[^\s]{1,400}$/i.test(edgeEndpoint) || !inviteId || !code) {
          deny(res, 400, "invalid hub join request", "invalid_hub_join", "hub_invite_denied");
          return;
        }
        const resJoin = await fetch(`${edgeEndpoint}/api/hub/invite-accept`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            inviteId,
            code,
            orgId: state.orgId,
            hub: {
              hubId: state.hubId,
              publicKey: identity.publicKey,
              endpoint: config.endpoint,
              tlsCertFingerprint: config.certFingerprint ?? null,
              matrixServerName: config.serverName ?? null,
            },
          }),
          signal: AbortSignal.timeout(8000),
        });
        const joined = await resJoin.json().catch(() => null);
        if (!resJoin.ok || !joined?.ok || !Array.isArray(joined.events)) {
          deny(
            res,
            403,
            "hub join was rejected by organization",
            joined?.code ?? "hub_join_denied",
            "hub_invite_denied",
            {
              orgId: state.orgId,
              inviteId: safeAuditString(inviteId),
            },
          );
          return;
        }
        let reduced;
        try {
          reduced = reduceOrg(joined.events);
        } catch {
          deny(res, 400, "invalid organization ledger events", "invalid_org_event", "hub_invite_denied");
          return;
        }
        const hubRecord = reduced?.hubs?.[state.hubId] ?? null;
        if (
          !hubRecord ||
          hubRecord.status !== "active" ||
          String(hubRecord.publicKey ?? "").trim() !== String(identity.publicKey).trim()
        ) {
          deny(
            res,
            403,
            "organization ledger does not authorize this hub",
            "hub_not_registered",
            "hub_invite_denied",
          );
          return;
        }
        const pushed = state.pushEvents({ hostId: "org-join", stream: "ledger", events: joined.events });
        writeAudit({
          kind: "hub_org_joined",
          orgId: state.orgId,
          hubId: state.hubId,
          accepted: pushed.accepted.length,
          result: "ok",
        });
        sendJson(res, 200, {
          ok: true,
          orgId: state.orgId,
          orgName: joined.orgName ?? reduced.name ?? "",
          hubRegistryEpoch: Number(reduced.hubRegistryEpoch ?? 0),
          accepted: pushed.accepted.length,
          duplicates: pushed.duplicates.length,
        });
        return;
      }
      if (path === "/api/hub/v1/org/bootstrap" && method === "POST") {
        if (!adminAllowed(req)) {
          deny(res, 401, "hub admin authorization required", "hub_admin_required", "hub_invite_denied");
          return;
        }
        const parsed = await readJsonBody(req, res);
        if (!parsed) return;
        const { body } = parsed;
        const orgId = String(body?.orgId ?? state.orgId).trim();
        const events = Array.isArray(body?.events) ? body.events : [];
        if (orgId !== state.orgId || !events.length || events.length > config.maxQueueEvents) {
          deny(res, 400, "invalid org bootstrap payload", "invalid_org_bootstrap", "hub_invite_denied", {
            orgId,
          });
          return;
        }
        let reduced;
        try {
          reduced = reduceOrg(events);
        } catch {
          deny(res, 400, "invalid organization ledger events", "invalid_org_event", "hub_invite_denied", {
            orgId,
          });
          return;
        }
        const hubRecord = reduced?.hubs?.[state.hubId] ?? null;
        if (
          !reduced ||
          reduced.orgId !== state.orgId ||
          !hubRecord ||
          hubRecord.status !== "active" ||
          String(hubRecord.publicKey ?? "").trim() !== String(identity.publicKey ?? "").trim()
        ) {
          deny(
            res,
            403,
            "organization ledger does not authorize this hub",
            "hub_not_registered",
            "hub_invite_denied",
            {
              orgId,
            },
          );
          return;
        }
        const pushed = state.pushEvents({ hostId: "org-bootstrap", stream: "ledger", events });
        writeAudit({
          kind: "hub_org_bootstrap",
          orgId,
          hubRegistryEpoch: Number(reduced.hubRegistryEpoch ?? 0),
          accepted: pushed.accepted.length,
          duplicates: pushed.duplicates.length,
          rejected: pushed.rejected.length,
          result: "ok",
        });
        sendJson(res, 200, {
          ok: true,
          orgId,
          hubId: state.hubId,
          hubRegistryEpoch: Number(reduced.hubRegistryEpoch ?? 0),
          accepted: pushed.accepted,
          duplicates: pushed.duplicates,
          rejected: pushed.rejected,
        });
        return;
      }
      if (path === "/api/hub/v1/attach" && method === "POST") {
        await handleAttach(req, res, path + url.search);
        return;
      }
      if (path === "/api/hub/v1/push" && method === "POST") {
        await handlePush(req, res, path + url.search);
        return;
      }
      if (path === "/api/hub/v1/pull" && method === "POST") {
        await handlePull(req, res, path + url.search);
        return;
      }
      if (path === "/api/hub/v1/heartbeat" && method === "POST") {
        await handleHeartbeat(req, res, path + url.search);
        return;
      }
      if (path === "/api/hub/v1/ack" && method === "POST") {
        await handleAck(req, res, path + url.search);
        return;
      }
      if (path === "/api/hub/v1/anchor" && method === "POST") {
        await handleAnchor(req, res, path + url.search);
        return;
      }
      if (path === "/api/hub/v1/anchor" && method === "GET") {
        await handleCheckpoints(req, res);
        return;
      }
      if (path === "/api/hub/v1/checkpoints" && method === "GET") {
        await handleCheckpoints(req, res);
        return;
      }
      if (path === "/api/hub/v1/hosts/remove" && method === "POST") {
        await handleRemoveHost(req, res);
        return;
      }
      if (path === "/api/hub/v1/backup" && method === "GET") {
        await handleBackup(req, res);
        return;
      }
      if (
        (path === "/api/hub/v1/audit/export" ||
          path === "/api/hub/v1/audit" ||
          path === "/api/hub/v1/admin/audit") &&
        method === "GET"
      ) {
        await handleAuditExport(req, res, url);
        return;
      }
      if (path === "/api/hub/v1/presence" && method === "GET") {
        const orgId = url.searchParams.get("orgId");
        if (orgId && orgId !== state.orgId) {
          sendError(res, 403, "organization does not match hub", "hub_cross_org_denied");
          return;
        }
        sendJson(res, 200, {
          orgId: state.orgId,
          hubId: state.hubId,
          serverTime: Date.now(),
          hosts: state.presence(),
        });
        return;
      }
      if (path.startsWith("/api/hub/v1/")) {
        sendError(res, 404, "not found", "invalid_request");
        return;
      }
      writeAudit({
        kind: "hub_redline_denied",
        method,
        path: safeAuditPath(path),
        code: "hub_role_forbidden",
        result: "denied",
      });
      sendError(
        res,
        403,
        "hub role cannot serve runtime/gateway/turn/exec/workspace/agent operations",
        "hub_role_forbidden",
      );
    } catch (err) {
      const status = Number(err?.status) || 500;
      const code = err?.code && typeof err.code === "string" ? err.code : "internal_error";
      const error = status >= 500 ? "internal error" : String(err?.message ?? "request failed");
      if (status >= 500) log(`[hub] request failed code=${code}`);
      sendError(res, status, error, code);
    }
  });

  // P1 hub never constructs or starts runtime/gateway/turn/exec components.
  log(
    `[app] role=hub redline guard active: runtime/gateway/turn/exec/workspace/peer disabled (hubId=${state.hubId}, orgId=${state.orgId})`,
  );
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, hostName, () => {
      server.off("error", rejectListen);
      log(`[app] hub listening http://${hostName}:${port}`);
      onListening?.({
        port,
        hostName,
        endpoint: config.endpoint,
        hubId: state.hubId,
        orgId: state.orgId,
      });
      resolveListen();
    });
  });
  writeAudit({
    kind: "hub_started",
    listen: config.listen,
    endpoint: config.endpoint,
    serverName: config.serverName,
    parent: config.parent,
    epoch: state.epoch,
    homeserverConfigured: Boolean(config.homeserver),
    certFingerprintConfigured: Boolean(config.certFingerprint),
    redline,
    result: "ok",
  });

  return await new Promise((resolveRun) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, shutdown);
      parentSync.stopped = true;
      if (parentSync.timer) clearInterval(parentSync.timer);
      stopSignal?.removeEventListener?.("abort", shutdown);
      const finish = async () => {
        try {
          if (relayServer) {
            try {
              await relayServer.close();
            } catch {
              // ignore relay close errors on shutdown
            }
            relayServer = null;
          }
          writeAudit({ kind: "hub_stopped", result: "ok" });
        } catch {
          // shutdown must resolve even if the data directory is gone
        } finally {
          resolveRun();
        }
      };
      server.close(() => {
        void finish();
      });
      server.closeAllConnections?.();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    if (stopSignal) {
      if (stopSignal.aborted) shutdown();
      else stopSignal.addEventListener("abort", shutdown, { once: true });
    }
  });
}
