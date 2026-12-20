// Standalone P1 hub role HTTP server.
//
// The hub is a communication-only component. It never creates a Store,
// gateway host, runtime, turn, workspace or peer/exec path. All non-hub API
// requests are rejected with 403 hub_role_forbidden and audited.

import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../engine/src/audit.mjs";
import {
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

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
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
    maxEvents: Math.max(1, Number(env.AGENT_IM_HUB_MAX_EVENTS) || 1000),
  });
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
      modeF: false,
      relay: false,
      redlineGuard: true,
    },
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
      sendError(res, 403, "host is not attached to this hub", "host_not_attached");
      writeAudit({
        kind: "hub_relay_denied",
        code: "host_not_attached",
        endpoint: safeAuditPath(path),
        hostId: headers.hostId,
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
      deny(res, 403, "organization does not match hub", "org_mismatch", "hub_invite_denied", { orgId });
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
    const invite = state.createInvite({
      inviteId,
      orgId: state.orgId,
      codeHash: hubInviteCodeHash({ orgId: state.orgId, inviteId, code }),
      expiresAt,
      certFingerprint: pinnedCert,
      serverName: pinnedServerName,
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
    const derivedHostId = hostIdForPublicKey(publicKey);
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
    if (!state.consumeNonce(`attach:${hostId}:${checked.headers.nonce}`)) {
      failAttach(401, "replayed hub request", "replayed_hub_request", { hostId });
      return;
    }
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      failAttach(403, "organization does not match hub", "org_mismatch", { hostId, orgId });
      return;
    }
    const inviteId = validateInviteId(body.inviteId);
    const code = validateInviteCode(body.code);
    if (!inviteId || !code) {
      failAttach(403, "invalid or missing invite", "invite_invalid", { hostId, orgId });
      return;
    }
    const invite = state.state.invites[inviteId] ?? null;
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
    if (existing) {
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
    const owner = state.serverNameOwner(serverName);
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
    const now = Date.now();
    const host = {
      hostId,
      orgId: state.orgId,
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
    state.attachHost({ invite, host });
    writeAudit({
      kind: "hub_attach",
      hostId,
      serverName,
      mode: modeRaw,
      inviteId,
      result: "ok",
    });
    sendJson(res, 200, {
      ok: true,
      hub: infoView(),
      host: {
        hostId,
        orgId: state.orgId,
        serverName,
        certFingerprint,
        publicKey,
        mode: modeRaw,
        endpoint,
        status: host.status,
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
    });
  };

  const handlePush = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      deny(res, 403, "organization does not match hub", "org_mismatch", "hub_relay_denied", {
        hostId: host.hostId,
        endpoint: safeAuditPath(path),
      });
      return;
    }
    const stream = String(body.stream ?? "ledger").trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(stream)) {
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
    const result = state.pushEvents({ hostId: host.hostId, stream, events: body.events });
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
    sendJson(res, 200, {
      accepted: result.accepted,
      duplicates: result.duplicates,
      rejected: result.rejected,
      cursor: state.hubSeq,
      hubSeq: state.hubSeq,
      headHash: state.headHash,
      hubHead,
    });
  };

  const handlePull = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      deny(res, 403, "organization does not match hub", "org_mismatch", "hub_relay_denied", {
        hostId: host.hostId,
        endpoint: safeAuditPath(path),
      });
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
    const knownHead = body.knownHead && typeof body.knownHead === "object" ? body.knownHead : null;
    const pulled = state.pullEvents({ sinceHubSeq, knownHead });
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
    const hubHead = hubHeadView(state, identity);
    writeAudit({
      kind: "hub_relay_pull",
      hostId: host.hostId,
      sinceHubSeq,
      count: pulled.events.length,
      cursor: pulled.cursor,
      result: "ok",
    });
    sendJson(res, 200, {
      events: pulled.events,
      directory: [],
      presence: state.presence(),
      cursor: pulled.cursor,
      hubSeq: state.hubSeq,
      headHash: state.headHash,
      hubHead,
      more: false,
    });
  };

  const handleHeartbeat = async (req, res, path) => {
    const parsed = await readJsonBody(req, res);
    if (!parsed) return;
    const { rawText, body } = parsed;
    const host = requireAttachedHost(req, path, rawText, res);
    if (!host) return;
    const orgId = String(body.orgId ?? state.orgId).trim();
    if (orgId !== state.orgId) {
      deny(res, 403, "organization does not match hub", "org_mismatch", "hub_relay_denied", {
        hostId: host.hostId,
        endpoint: safeAuditPath(path),
      });
      return;
    }
    state.touchHost(host.hostId);
    writeAudit({ kind: "hub_heartbeat", hostId: host.hostId, result: "ok" });
    sendJson(res, 200, {
      ok: true,
      hubHead: hubHeadView(state, identity),
      presence: state.presence(),
      serverTime: Date.now(),
    });
  };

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
      if (path === "/api/hub/v1/invite" && method === "POST") {
        await handleInvite(req, res);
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
      if (path === "/api/hub/v1/presence" && method === "GET") {
        const orgId = url.searchParams.get("orgId");
        if (orgId && orgId !== state.orgId) {
          sendError(res, 403, "organization does not match hub", "org_mismatch");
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
      server.close(() => {
        writeAudit({ kind: "hub_stopped", result: "ok" });
        resolveRun();
      });
      server.closeAllConnections?.();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
