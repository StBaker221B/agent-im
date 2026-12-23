// Edge-side Matrix hub client.
//
// The edge remains the source of truth for local ledger/directory/task state.
// Depending on hub.mode, the client mirrors (shadow), relays (primary), or stays
// mesh-only/degraded while preserving outbox, cursors and known-head files.
// It also verifies the hub head hash chain and independent anchors
// (admin checkpoints / mesh head observations) to detect rollback, equivocation
// and omission.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import { canonicalJson, sha256Hex } from "../engine/src/decentralized/crypto.mjs";
import { hubSignedHeaders, normalizeCertFingerprint, verifyHubHead } from "./hub-role.mjs";

const KNOWN_ORG_TYPES = new Set([
  "org.genesis",
  "org.member.join",
  "org.member.update",
  "org.member.remove",
  "org.member.leave",
  "org.host.bind",
  "org.host.update",
  "org.host.remove",
  "org.invite",
  "org.role.set",
  "org.admin.set",
  "org.admin.cosign",
  "org.admin.reject",
  "org.team.create",
  "org.team.rename",
  "org.team.delete",
  "org.team.member.add",
  "org.team.member.remove",
  "org.policy.update",
  "org.dissolved",
  "org.hub.set",
  "hub.checkpoint",
  "org.ca.set",
  "org.ca.delegate",
  "org.ca.revoke",
  "org.host.cert",
  "org.host.cert.revoke",
]);

function envMs(env, name, fallback, min = 0) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, value);
}

export function hubClientConfigFromEnv(env = process.env, overrides = {}) {
  const raw = (name) => String(env?.[name] ?? "").trim();
  const modeRaw = raw("AGENT_IM_HUB_MODE").toLowerCase();
  const anchorModeRaw = raw("AGENT_IM_HUB_ANCHOR_MODE").toLowerCase();
  return {
    orgId: raw("AGENT_IM_ORG_ID") || "default",
    endpoint: raw("AGENT_IM_HUB_URL") || raw("AGENT_IM_HUB_ENDPOINT") || null,
    hubId: raw("AGENT_IM_HUB_ID") || null,
    publicKey: raw("AGENT_IM_HUB_PUBLIC_KEY") || null,
    tlsCertFingerprint: normalizeCertFingerprint(raw("AGENT_IM_HUB_CERT_FINGERPRINT")),
    inviteId: raw("AGENT_IM_HUB_INVITE_ID") || raw("AGENT_IM_HUB_ATTACH_INVITE_ID") || null,
    code: raw("AGENT_IM_HUB_INVITE_CODE") || raw("AGENT_IM_HUB_ATTACH_INVITE_CODE") || null,
    serverName: raw("AGENT_IM_HUB_SERVER_NAME") || null,
    mode: ["mesh-only", "shadow", "primary", "degraded"].includes(modeRaw) ? modeRaw : "shadow",
    anchorMode: ["checkpoint", "mesh", "both", "none"].includes(anchorModeRaw) ? anchorModeRaw : "both",
    anchorStaleAfterMs: Math.max(1, Number(env?.AGENT_IM_HUB_ANCHOR_STALE_AFTER_MS) || 24 * 60 * 60 * 1000),
    anchorDegradeAfterMs: Math.max(
      1,
      Number(env?.AGENT_IM_HUB_ANCHOR_DEGRADE_AFTER_MS) || 72 * 60 * 60 * 1000,
    ),
    headGossipMaxAgeMs: Math.max(1, Number(env?.AGENT_IM_HUB_HEAD_GOSSIP_MAX_AGE_MS) || 5 * 60 * 1000),
    checkpointMaxAgeMs: Math.max(1, Number(env?.AGENT_IM_HUB_CHECKPOINT_MAX_AGE_MS) || 24 * 60 * 60 * 1000),
    shadowWindowMs: envMs(env, "AGENT_IM_HUB_SHADOW_WINDOW_MS", 24 * 60 * 60 * 1000, 0),
    stableWindowMs: envMs(env, "AGENT_IM_HUB_STABLE_WINDOW_MS", 10 * 60 * 1000, 0),
    failureThreshold: Math.max(1, Number(env?.AGENT_IM_HUB_FAILURE_THRESHOLD) || 3),
    failureWindowMs: envMs(env, "AGENT_IM_HUB_FAILURE_WINDOW_MS", 30_000, 0),
    pollMs: envMs(env, "AGENT_IM_HUB_POLL_MS", 1000, 250),
    strictSsrf: /^(1|true|yes|on)$/i.test(raw("AGENT_IM_HUB_STRICT_SSRF")),
    allowLoopback: !/^(0|false|no|off)$/i.test(raw("AGENT_IM_HUB_ALLOW_LOOPBACK")),
    allowedCidrs: raw("AGENT_IM_HUB_ALLOWED_CIDRS")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    ...overrides,
  };
}

/**
 * Outbound URL safety checks (T-HUB-10): no credentials, no redirects,
 * loopback/link-local/metadata rejected unless explicitly allowed, and an
 * optional private CIDR allowlist. Returns {ok, host, protocol, url} or throws.
 */
export function checkOutboundUrl(rawUrl, { allowLoopback = false, allowedCidrs = [] } = {}) {
  let url;
  try {
    url = new URL(String(rawUrl ?? ""));
  } catch {
    throw Object.assign(new Error("invalid outbound URL"), { code: "invalid_url" });
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw Object.assign(new Error("unsupported outbound protocol"), { code: "invalid_protocol" });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error("URL credentials are not allowed"), { code: "url_credentials_denied" });
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopbackHost = host === "localhost" || host === "::1" || host.endsWith(".localhost");
  if (
    host === "metadata.google.internal" ||
    host === "metadata" ||
    loopbackHost ||
    host === "0.0.0.0" ||
    host === "::"
  ) {
    if (!(allowLoopback && loopbackHost)) {
      throw Object.assign(new Error("outbound target is not allowed"), { code: "ssrf_target_denied" });
    }
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map(Number);
    const isLoopback = parts[0] === 127;
    const isLinkLocal = parts[0] === 169 && parts[1] === 254;
    const isPrivate =
      parts[0] === 10 ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168);
    const allowedByCidr = allowedCidrs.some((cidr) => ipv4InCidr(host, cidr));
    if ((isLoopback || isLinkLocal) && !(allowLoopback && isLoopback) && !allowedByCidr) {
      throw Object.assign(new Error("outbound target is not allowed"), { code: "ssrf_target_denied" });
    }
    if (isPrivate && !allowedByCidr) {
      throw Object.assign(new Error("outbound private target requires allowlist"), {
        code: "ssrf_target_denied",
      });
    }
  } else if (ipVersion === 6) {
    const lower = host.toLowerCase();
    const isLoopback = lower === "::1";
    const isLinkLocal = lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd");
    if ((isLoopback || isLinkLocal) && !(allowLoopback && isLoopback)) {
      throw Object.assign(new Error("outbound target is not allowed"), { code: "ssrf_target_denied" });
    }
  }
  return { ok: true, host, protocol: url.protocol, url };
}

function ipv4ToInt(ip) {
  const parts = String(ip).split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function ipv4InCidr(ip, cidr) {
  const [base, bitsRaw] = String(cidr).trim().split("/");
  const bits = Number(bitsRaw);
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(base);
  if (ipInt === null || baseInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) >>> 0 === (baseInt & mask) >>> 0;
}

function normalizeFingerprint(value) {
  return normalizeCertFingerprint(value) ?? "";
}

function pinFromPeerCertificate(cert) {
  if (!cert?.raw) return null;
  return createHash("sha256").update(cert.raw).digest("hex");
}

function writeJsonAtomic(filePath, value) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

function readJsonFile(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function eventHash(event) {
  return sha256Hex(canonicalJson(event ?? null));
}

function directoryEventFor(snapshot) {
  return {
    id: `directory:${snapshot.orgId}:${snapshot.hostId}:${snapshot.seq}`,
    type: "directory.snapshot",
    orgId: snapshot.orgId,
    hostId: snapshot.hostId,
    seq: snapshot.seq,
    ts: snapshot.updatedAt ?? 0,
    snapshot,
  };
}

export function extractEventFromHubRow(row) {
  const payload = row?.payload ?? row;
  if (row?.stream === "directory") return payload?.snapshot ?? payload;
  return payload;
}

/**
 * Collects local edge truth from a DecentralizedHost-compatible object.
 */
export function createHostHubSource(host, orgId = null) {
  return {
    host,
    orgState() {
      try {
        if (orgId) return host.orgState?.(orgId) ?? null;
        const first = host.listOrgs?.()[0];
        return first ? (host.orgState?.(first.orgId ?? first.id) ?? null) : null;
      } catch {
        return null;
      }
    },
    collect() {
      const out = [];
      for (const org of host.listOrgs?.() ?? []) {
        const orgId = org.orgId ?? org.id;
        if (!orgId) continue;
        for (const event of host.orgEventsFor?.(orgId) ?? []) {
          out.push({ stream: "ledger", event });
        }
        for (const snapshot of host.directorySnapshots?.values?.() ?? []) {
          if (snapshot.orgId === orgId) out.push({ stream: "directory", event: directoryEventFor(snapshot) });
        }
        for (const room of host.listRooms?.({ orgId }) ?? []) {
          const roomId = room.roomId ?? room.id;
          if (!roomId) continue;
          for (const event of host.taskEventsFor?.(roomId) ?? []) {
            out.push({ stream: "task", event });
          }
        }
      }
      return out;
    },
    apply({ stream, events }) {
      if (stream === "ledger") {
        if (events.length) host.receiveOrgEvents?.(events);
      } else if (stream === "directory") {
        const snapshots = events
          .map((event) => event?.snapshot ?? event)
          .filter((snapshot) => snapshot && typeof snapshot === "object");
        if (snapshots.length) host.receiveDirectorySnapshots?.(snapshots);
      } else if (stream === "task") {
        if (events.length) host.receiveTaskEvents?.(events);
      }
      return { applied: events.length };
    },
  };
}

export class HubClient {
  constructor({
    dataDir,
    identity,
    orgId = "default",
    endpoint = null,
    hubId = null,
    publicKey = null,
    tlsCertFingerprint = null,
    certFingerprint = null,
    inviteId = null,
    code = null,
    serverName = null,
    mode = "shadow",
    anchorMode = "both",
    anchorStaleAfterMs = 24 * 60 * 60 * 1000,
    anchorDegradeAfterMs = 72 * 60 * 60 * 1000,
    headGossipMaxAgeMs = 5 * 60 * 1000,
    checkpointMaxAgeMs = 24 * 60 * 60 * 1000,
    shadowWindowMs = 24 * 60 * 60 * 1000,
    stableWindowMs = 10 * 60 * 1000,
    failureThreshold = 3,
    failureWindowMs = 30_000,
    autoRecover = true,
    strictSsrf = false,
    allowLoopback = true,
    allowedCidrs = [],
    source = null,
    host = null,
    audit = null,
    fetchImpl = null,
    now = () => Date.now(),
    requestTimeoutMs = 10_000,
  } = {}) {
    if (!dataDir) throw new Error("HubClient requires dataDir");
    if (!identity?.id || !identity?.privateKey || !identity?.publicKey) {
      throw new Error("HubClient requires edge host identity");
    }
    mkdirSync(dataDir, { recursive: true });
    this.dataDir = dataDir;
    this.identity = identity;
    this.orgId = orgId;
    this.config = {
      endpoint,
      hubId,
      publicKey,
      tlsCertFingerprint: normalizeFingerprint(tlsCertFingerprint),
      certFingerprint: certFingerprint ? String(certFingerprint).trim() : null,
      inviteId,
      code,
      serverName,
      mode,
      anchorMode,
      anchorStaleAfterMs,
      anchorDegradeAfterMs,
      headGossipMaxAgeMs,
      checkpointMaxAgeMs,
      shadowWindowMs,
      stableWindowMs,
      failureThreshold,
      failureWindowMs,
      autoRecover,
      strictSsrf,
      allowLoopback,
      allowedCidrs,
    };
    this.source = source ?? (host ? createHostHubSource(host, orgId) : null);
    this.audit = audit;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.requestTimeoutMs = requestTimeoutMs;
    this.files = {
      link: `${dataDir}/hub-link.json`,
      outbox: `${dataDir}/hub-outbox.json`,
      cursors: `${dataDir}/hub-cursors.json`,
      knownHead: `${dataDir}/hub-known-head.json`,
      shadowReport: `${dataDir}/hub-shadow-report.json`,
      shadowState: `${dataDir}/hub-shadow-state.json`,
    };
    this.link = readJsonFile(this.files.link, null);
    this.outbox = readJsonFile(this.files.outbox, []);
    this.cursors = readJsonFile(this.files.cursors, { cursor: 0, streams: {} });
    this.knownHead = readJsonFile(this.files.knownHead, {
      orgId,
      hubId: null,
      epoch: null,
      hubSeq: 0,
      headHash: null,
      heads: {},
      seenIds: {},
      lastSeq: 0,
      updatedAt: null,
    });
    this.shadowState = readJsonFile(this.files.shadowState, {
      startedAt: null,
      cleanSince: null,
      hubEvents: [],
      appliedIds: [],
      roundTripped: false,
      lastReport: null,
    });
    this.localEvents = new Map();
    this.appliedEvents = [];
    this.remotePresence = [];
    this.pendingApply = [];
    this.lastCheckpoints = [];
    this.lastShadowReport = readJsonFile(this.files.shadowReport, null);
    this.failures = 0;
    this.firstFailureAt = null;
    this.degradeEvents = [];
    this.lastHealthyAt = null;
    this.lastMeshAnchorAt = null;
    this.lastAnchorCheckAt = null;
    this.lastAnchorStaleAlertAt = null;
    this.trustDegraded = false;
    this.quarantined = null;
    this.pinned = Boolean(
      this.config.tlsCertFingerprint && String(endpoint ?? this.link?.endpoint ?? "").startsWith("https://"),
    );
    this.timer = null;
    if (this.link) {
      this.cursors = this.cursors ?? { cursor: 0, streams: {} };
      this.config.endpoint = this.config.endpoint || this.link.endpoint;
      this.config.hubId = this.config.hubId || this.link.hubId;
      this.config.publicKey = this.config.publicKey || this.link.publicKey;
      this.config.anchorMode = this.config.anchorMode || this.link.anchorPolicy?.anchorMode;
      if (!existsSync(this.files.cursors)) writeJsonAtomic(this.files.cursors, this.cursors);
    }
  }

  #audit(entry) {
    const clean = {
      ts: this.now(),
      orgId: this.orgId,
      hubId: this.link?.hubId ?? this.config.hubId ?? null,
      ...entry,
    };
    delete clean.payload;
    delete clean.events;
    delete clean.secret;
    delete clean.token;
    try {
      writeFileSync(`${this.dataDir}/hub-audit.jsonl`, JSON.stringify(clean) + "\n", { flag: "a" });
    } catch {
      // best-effort local audit
    }
    try {
      this.audit?.(clean);
    } catch {
      // ignore audit callback errors
    }
  }

  #persistLink() {
    writeJsonAtomic(this.files.link, this.link);
  }
  #persistOutbox() {
    writeJsonAtomic(this.files.outbox, this.outbox);
  }
  #persistCursors() {
    writeJsonAtomic(this.files.cursors, this.cursors);
  }
  #persistKnownHead() {
    const ids = Object.keys(this.knownHead.seenIds ?? {});
    if (ids.length > 50_000) {
      const keep = ids.slice(-50_000);
      const next = {};
      for (const id of keep) next[id] = this.knownHead.seenIds[id];
      this.knownHead.seenIds = next;
    }
    writeJsonAtomic(this.files.knownHead, this.knownHead);
  }
  #persistShadowState() {
    writeJsonAtomic(this.files.shadowState, this.shadowState);
  }

  get mode() {
    return this.link?.mode ?? this.config.mode ?? "mesh-only";
  }
  get endpoint() {
    return String(this.link?.endpoint ?? this.config.endpoint ?? "").replace(/\/+$/, "");
  }
  get hubId() {
    return this.link?.hubId ?? this.config.hubId ?? null;
  }
  get hubPublicKey() {
    return this.link?.publicKey ?? this.config.publicKey ?? null;
  }
  get epoch() {
    return Number(this.link?.epoch ?? 0);
  }

  status() {
    return {
      role: "edge",
      configured: Boolean(this.endpoint),
      mode: this.mode,
      online: Boolean(
        this.lastHealthyAt &&
        this.now() - this.lastHealthyAt < Math.max(30_000, this.config.failureWindowMs * 2),
      ),
      degraded: this.mode === "degraded",
      quarantined: this.quarantined,
      trustDegraded: this.trustDegraded || this.config.anchorMode === "none",
      anchorMode: this.config.anchorMode,
      link: this.link
        ? {
            hubId: this.link.hubId,
            orgId: this.link.orgId,
            endpoint: this.link.endpoint,
            publicKey: this.link.publicKey,
            tlsCertFingerprint: this.link.tlsCertFingerprint ?? null,
            pinned: Boolean(this.link.pinned),
            epoch: this.link.epoch,
            attachId: this.link.attachId,
            mode: this.link.mode,
            status: this.link.status,
            attachedAt: this.link.attachedAt,
            cutoverAt: this.link.cutoverAt ?? null,
            degradedAt: this.link.degradedAt ?? null,
            degradedReason: this.link.degradedReason ?? null,
            lastHeartbeatAt: this.link.lastHeartbeatAt ?? null,
          }
        : null,
      knownHead: {
        hubId: this.knownHead.hubId,
        epoch: this.knownHead.epoch,
        hubSeq: this.knownHead.hubSeq,
        headHash: this.knownHead.headHash,
        lastSeq: this.knownHead.lastSeq,
      },
      cursor: this.cursors.cursor ?? 0,
      outbox: this.outbox.length,
      failures: this.failures,
      lastHealthyAt: this.lastHealthyAt,
      shadowReport: this.lastShadowReport,
      lastCheckpoints: this.lastCheckpoints,
      remotePresence: this.remotePresence,
      pinning: this.pinned ? "pinned" : "not-pinned",
      trust: this.config.anchorMode === "none" || this.trustDegraded ? "hub_trust_degraded" : "anchored",
    };
  }

  #selectTransport() {
    const base = this.endpoint;
    let url;
    try {
      url = new URL(base);
    } catch {
      throw Object.assign(new Error("hub endpoint is not configured or invalid"), {
        code: "hub_endpoint_invalid",
      });
    }
    if (this.config.strictSsrf) {
      checkOutboundUrl(base, {
        allowLoopback: this.config.allowLoopback,
        allowedCidrs: this.config.allowedCidrs,
      });
    }
    const pinned = Boolean(
      url.protocol === "https:" && (this.link?.tlsCertFingerprint || this.config.tlsCertFingerprint),
    );
    return { url, base, pinned };
  }

  async #rawRequest({ method = "GET", path = "/", bodyText = null, headers = {} }) {
    const { url } = this.#selectTransport();
    const expectedPin = normalizeFingerprint(this.link?.tlsCertFingerprint || this.config.tlsCertFingerprint);
    const pinned = Boolean(url.protocol === "https:" && expectedPin);
    if (this.fetchImpl && !pinned) {
      const res = await this.fetchImpl(`${this.endpoint}${path}`, {
        method,
        headers: { ...(bodyText === null ? {} : { "Content-Type": "application/json" }), ...headers },
        body: bodyText ?? undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        throw Object.assign(new Error("hub redirect rejected"), { code: "hub_redirect_denied" });
      }
      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, data: json, headers: res.headers, pinned: false };
    }
    const target = new URL(path, `${url.origin}/`);
    const lib = target.protocol === "https:" ? https : http;
    const requestHeaders = { ...headers };
    if (bodyText !== null) {
      requestHeaders["Content-Type"] = "application/json";
      requestHeaders["Content-Length"] = Buffer.byteLength(bodyText);
    }
    let pinnedAddress = null;
    if (net.isIP(url.hostname) === 0) {
      const looked = await dns.promises.lookup(url.hostname).catch(() => null);
      if (!looked?.address) {
        throw Object.assign(new Error("hub DNS lookup failed"), { code: "hub_dns_failed" });
      }
      pinnedAddress = looked.address;
      if (this.config.strictSsrf) {
        checkOutboundUrl(`${target.protocol}//${pinnedAddress}${target.pathname}`, {
          allowLoopback: this.config.allowLoopback,
          allowedCidrs: this.config.allowedCidrs,
        });
      }
    } else if (this.config.strictSsrf) {
      checkOutboundUrl(`${target.protocol}//${url.hostname}${target.pathname}`, {
        allowLoopback: this.config.allowLoopback,
        allowedCidrs: this.config.allowedCidrs,
      });
    }
    return await new Promise((resolveReq, rejectReq) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        rejectReq(err);
      };
      const req = lib.request(
        {
          host: pinnedAddress ?? url.hostname,
          port: url.port || (target.protocol === "https:" ? 443 : 80),
          servername: target.protocol === "https:" ? url.hostname : undefined,
          path: target.pathname + target.search,
          method,
          headers: { ...requestHeaders, Host: url.host },
          rejectUnauthorized: false,
          agent: false,
          timeout: this.requestTimeoutMs,
          ...(pinnedAddress
            ? {
                lookup: (hostname, options, callback) =>
                  callback(null, pinnedAddress, net.isIP(pinnedAddress)),
              }
            : {}),
        },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400) {
            res.resume();
            fail(Object.assign(new Error("hub redirect rejected"), { code: "hub_redirect_denied" }));
            req.destroy();
            return;
          }
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            if (settled) return;
            settled = true;
            const text = Buffer.concat(chunks).toString("utf8");
            let json;
            try {
              json = text ? JSON.parse(text) : null;
            } catch {
              json = null;
            }
            resolveReq({ status: res.statusCode, data: json, headers: res.headers, pinned });
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(Object.assign(new Error("hub request timeout"), { code: "hub_timeout" }));
      });
      req.on("error", (err) => fail(err));
      if (pinned) {
        req.on("socket", (socket) => {
          socket.once("secureConnect", () => {
            try {
              const cert = socket.getPeerCertificate(true);
              const fp = pinFromPeerCertificate(cert);
              if (!fp || fp !== expectedPin) {
                this.#audit({ kind: "hub_pin_mismatch", code: "hub_pin_mismatch", result: "denied" });
                req.destroy(
                  Object.assign(new Error("hub certificate fingerprint mismatch"), {
                    code: "hub_pin_mismatch",
                  }),
                );
                return;
              }
              const now = this.now();
              if (cert.valid_from && new Date(cert.valid_from).getTime() > now) {
                req.destroy(
                  Object.assign(new Error("hub certificate not yet valid"), { code: "hub_cert_invalid" }),
                );
                return;
              }
              if (cert.valid_to && new Date(cert.valid_to).getTime() < now) {
                req.destroy(
                  Object.assign(new Error("hub certificate expired"), { code: "hub_cert_invalid" }),
                );
              }
            } catch (err) {
              req.destroy(err);
            }
          });
        });
      }
      if (bodyText !== null) req.write(bodyText);
      req.end();
    });
  }

  async #hubJson(path, { method = "GET", body = null, signed = false } = {}) {
    const bodyText = body === null ? null : JSON.stringify(body);
    const headers = {};
    if (signed) {
      const signedHeaders = hubSignedHeaders({
        identity: this.identity,
        method,
        path,
        bodyText: bodyText ?? "",
        now: this.now(),
      });
      Object.assign(headers, signedHeaders);
    }
    return await this.#rawRequest({ method, path, bodyText, headers });
  }

  #hubError(res, fallbackCode) {
    const code = res?.data?.code || fallbackCode;
    return Object.assign(new Error(res?.data?.error || `hub request failed (${res?.status})`), {
      code,
      status: res?.status,
      data: res?.data,
    });
  }

  async fetchInfo() {
    const res = await this.#hubJson("/api/hub/v1/info", { method: "GET" });
    if (res.status !== 200 || !res.data) throw this.#hubError(res, "hub_info_failed");
    if (!verifyHubHead(res.data.publicKey, res.data.hubHead)) {
      throw Object.assign(new Error("hub head signature is invalid"), { code: "hub_head_invalid" });
    }
    if (
      this.config.publicKey &&
      String(res.data.publicKey ?? "").trim() !== String(this.config.publicKey).trim()
    ) {
      this.#audit({ kind: "hub_hint_mismatch", code: "public_key_mismatch", result: "denied" });
      throw Object.assign(new Error("hub public key mismatch"), { code: "hub_hint_mismatch" });
    }
    if (this.config.hubId && res.data.hubId !== this.config.hubId) {
      this.#audit({ kind: "hub_hint_mismatch", code: "hub_id_mismatch", result: "denied" });
      throw Object.assign(new Error("hub id mismatch"), { code: "hub_hint_mismatch" });
    }
    if (res.data.orgId && res.data.orgId !== this.orgId) {
      this.#audit({ kind: "hub_hint_mismatch", code: "org_mismatch", result: "denied" });
      throw Object.assign(new Error("hub organization mismatch"), { code: "hub_hint_mismatch" });
    }
    return res.data;
  }

  #verifyHintAgainstLedger(info, orgState) {
    if (!orgState?.hubs) return null;
    const hubs = Array.isArray(orgState.hubs)
      ? Object.fromEntries(orgState.hubs.map((item) => [item.hubId, item]))
      : orgState.hubs;
    const hub = hubs[info.hubId];
    if (!hub || hub.status !== "active") {
      this.#audit({ kind: "hub_hint_mismatch", code: "hub_not_active_in_ledger", result: "denied" });
      throw Object.assign(new Error("hub is not active in org ledger"), { code: "hub_hint_mismatch" });
    }
    if (String(hub.publicKey ?? "").trim() !== String(info.publicKey ?? "").trim()) {
      this.#audit({ kind: "hub_hint_mismatch", code: "ledger_public_key_mismatch", result: "denied" });
      throw Object.assign(new Error("hub public key does not match org ledger"), {
        code: "hub_hint_mismatch",
      });
    }
    if (hub.endpoint && String(hub.endpoint).replace(/\/+$/, "") !== this.endpoint) {
      this.#audit({ kind: "hub_hint_mismatch", code: "ledger_endpoint_mismatch", result: "denied" });
      throw Object.assign(new Error("hub endpoint does not match org ledger"), {
        code: "hub_hint_mismatch",
      });
    }
    const pinned = normalizeFingerprint(this.config.tlsCertFingerprint || hub.tlsCertFingerprint);
    const advertised = normalizeFingerprint(info.certFingerprint || info.tlsCertFingerprint);
    if (pinned && advertised && pinned !== advertised) {
      this.#audit({ kind: "hub_hint_mismatch", code: "ledger_fingerprint_mismatch", result: "denied" });
      throw Object.assign(new Error("hub certificate fingerprint does not match"), {
        code: "hub_hint_mismatch",
      });
    }
    if (hub.tlsCertFingerprint && advertised && normalizeFingerprint(hub.tlsCertFingerprint) !== advertised) {
      this.#audit({ kind: "hub_hint_mismatch", code: "ledger_fingerprint_mismatch", result: "denied" });
      throw Object.assign(new Error("hub certificate fingerprint does not match org ledger"), {
        code: "hub_hint_mismatch",
      });
    }
    return hub;
  }

  async attach({ orgState = null } = {}) {
    if (!this.endpoint) {
      throw Object.assign(new Error("hub endpoint is not configured"), { code: "hub_not_configured" });
    }
    const info = await this.fetchInfo();
    const ledgerHub = this.#verifyHintAgainstLedger(info, orgState);
    if (this.config.tlsCertFingerprint) {
      const advertised = normalizeFingerprint(info.certFingerprint);
      if (advertised && advertised !== this.config.tlsCertFingerprint) {
        this.#audit({ kind: "hub_hint_mismatch", code: "cert_fingerprint_mismatch", result: "denied" });
        throw Object.assign(new Error("hub certificate fingerprint mismatch"), {
          code: "hub_hint_mismatch",
        });
      }
    }
    const hostCert = this.identity.hostCert ?? null;
    const body = {
      orgId: this.orgId,
      hubId: info.hubId,
      epoch: info.epoch,
      hostId: this.identity.id,
      publicKey: this.identity.publicKey,
      kind: "edge",
      inviteId: this.config.inviteId ?? undefined,
      code: this.config.code ?? undefined,
      certFingerprint:
        this.config.certFingerprint ??
        ledgerHub?.tlsCertFingerprint ??
        `edge-${sha256Hex(this.identity.publicKey).slice(0, 24)}`,
      serverName: this.config.serverName ?? undefined,
      mode: this.identity.hubMode ?? "F",
      protocolVersion: 1,
      ...(hostCert
        ? {
            hostCert,
            invitee: {
              publicKey: this.identity.masterPublicKey ?? hostCert.issuerPublicKey ?? undefined,
            },
          }
        : {}),
    };
    const res = await this.#hubJson("/api/hub/v1/attach", { method: "POST", body, signed: true });
    if (res.status !== 200 || !res.data?.ok) {
      this.#audit({
        kind: "hub_attach_denied",
        code: res.data?.code ?? "attach_failed",
        result: "denied",
      });
      throw this.#hubError(res, "hub_attach_failed");
    }
    const data = res.data;
    if (!verifyHubHead(data.hub?.publicKey ?? info.publicKey, data.hubHead ?? data.hub?.hubHead)) {
      throw Object.assign(new Error("attach hub head signature is invalid"), {
        code: "hub_head_invalid",
      });
    }
    let tlsFingerprint = normalizeFingerprint(
      this.config.tlsCertFingerprint || ledgerHub?.tlsCertFingerprint,
    );
    if (!tlsFingerprint) {
      tlsFingerprint = normalizeFingerprint(data.hub?.certFingerprint) || null;
    }
    this.link = {
      version: 1,
      orgId: this.orgId,
      hubId: data.config?.hubId ?? info.hubId,
      endpoint: this.endpoint,
      publicKey: data.hub?.publicKey ?? info.publicKey,
      tlsCertFingerprint: tlsFingerprint,
      epoch: Number(data.config?.epoch ?? info.epoch),
      attachId: data.attachId,
      status: data.status ?? "active",
      mode: this.config.mode === "primary" ? "primary" : "shadow",
      pinned: Boolean(tlsFingerprint && this.endpoint.startsWith("https://")),
      parent: data.uplink?.parent ?? info.parent ?? null,
      anchorPolicy: data.anchorPolicy ?? info.anchorPolicy ?? null,
      bootstrap: {
        hubSeq: data.bootstrap?.hubSeq ?? 0,
        cursor: data.bootstrap?.cursor ?? 0,
        stateDigest: data.bootstrap?.stateDigest ?? null,
        eventHeadHash: data.bootstrap?.eventHeadHash ?? null,
        eventCount: data.bootstrap?.events?.length ?? 0,
      },
      attachedAt: this.now(),
      lastHeartbeatAt: null,
      cutoverAt: null,
      degradedAt: null,
      degradedReason: null,
    };
    this.#persistLink();
    this.#seedKnownHeadFromLink();
    this.#audit({
      kind: "hub_attach",
      attachId: data.attachId,
      mode: this.link.mode,
      result: "ok",
    });
    return { link: this.link, info: data.hub ?? info, bootstrap: data.bootstrap ?? null };
  }

  #seedKnownHeadFromLink() {
    if (!this.link) return;
    const expected = {
      orgId: this.orgId,
      hubId: this.link.hubId,
      epoch: this.link.epoch,
    };
    if (this.knownHead.hubId !== expected.hubId || Number(this.knownHead.epoch) !== Number(expected.epoch)) {
      const genesis = sha256Hex(
        canonicalJson({
          genesis: true,
          hubId: expected.hubId,
          orgId: this.orgId,
          epoch: expected.epoch,
        }),
      );
      this.knownHead = {
        orgId: this.orgId,
        hubId: expected.hubId,
        epoch: expected.epoch,
        hubSeq: 0,
        headHash: genesis,
        heads: { 0: genesis },
        seenIds: {},
        lastSeq: 0,
        updatedAt: this.now(),
      };
      this.cursors = { cursor: 0, streams: {} };
      this.shadowState = {
        startedAt: this.now(),
        cleanSince: null,
        hubEvents: [],
        appliedIds: [],
        roundTripped: false,
        lastReport: null,
      };
      this.#persistKnownHead();
      this.#persistCursors();
      this.#persistShadowState();
    }
  }

  #recordQuarantine(code, reason, { immediate = true } = {}) {
    this.quarantined = { code, reason: String(reason ?? code).slice(0, 160), at: this.now() };
    this.#audit({ kind: "hub_quarantine", code, result: "quarantined" });
    if (immediate) this.degrade(code, { immediate: true });
  }

  degrade(reason = "hub_unavailable", { immediate = false } = {}) {
    if (!this.link) return;
    const wasDegraded = this.link.mode === "degraded";
    this.link.mode = "degraded";
    if (!wasDegraded) {
      this.link.degradedAt = this.now();
      this.link.degradedReason = String(reason).slice(0, 120);
      this.degradeEvents = [
        ...this.degradeEvents.filter((ts) => this.now() - ts < 24 * 60 * 60 * 1000),
        this.now(),
      ];
      this.#persistLink();
      this.#audit({
        kind: "hub_degrade",
        code: String(reason).slice(0, 80),
        immediate: Boolean(immediate),
        degradeCount24h: this.degradeEvents.length,
        result: "degraded",
      });
      if (this.degradeEvents.length >= 3) {
        this.#audit({
          kind: "hub_flapping_alert",
          code: "degrade_flapping",
          degradeCount24h: this.degradeEvents.length,
          result: "alert",
        });
      }
    }
  }

  async rollback({ reason = "admin" } = {}) {
    if (!this.link) return { ok: false, code: "not_attached" };
    this.link.mode = "mesh-only";
    this.link.degradedAt = null;
    this.link.degradedReason = null;
    this.#persistLink();
    this.#audit({ kind: "hub_rollback", code: reason, result: "ok" });
    return { ok: true, mode: this.link.mode };
  }

  async recordFailure(code = "hub_sync_failed") {
    const now = this.now();
    if (!this.firstFailureAt) this.firstFailureAt = now;
    this.failures += 1;
    this.#audit({ kind: "hub_delivery", result: "failed", code: String(code).slice(0, 80) });
    if (this.link?.mode !== "primary" && this.link?.mode !== "shadow") return;
    const immediateCodes = new Set([
      "hub_epoch_stale",
      "hub_rollback_detected",
      "hub_equivocation_detected",
      "hub_omission_suspected",
      "hub_anchor_stale_degrade",
    ]);
    if (
      immediateCodes.has(code) ||
      (this.failures >= this.config.failureThreshold &&
        now - this.firstFailureAt >= this.config.failureWindowMs)
    ) {
      this.degrade(code, { immediate: immediateCodes.has(code) });
    }
  }

  #recordSuccess() {
    this.failures = 0;
    this.firstFailureAt = null;
    this.lastHealthyAt = this.now();
  }

  #verifyHubHeadResponse(resData, { allowEmpty = false } = {}) {
    if (!resData) return;
    const head = resData.hubHead;
    if (!head) {
      if (!allowEmpty) {
        throw Object.assign(new Error("hub response is missing hubHead"), { code: "hub_head_invalid" });
      }
      return;
    }
    if (!verifyHubHead(this.hubPublicKey, head)) {
      this.#recordQuarantine("hub_head_invalid", "hubHead signature invalid");
      throw Object.assign(new Error("hub head signature is invalid"), { code: "hub_head_invalid" });
    }
    if (head.hubId !== this.hubId && !allowEmpty) {
      this.#recordQuarantine("hub_equivocation_detected", "hubId changed");
      throw Object.assign(new Error("hub id changed"), { code: "hub_equivocation_detected" });
    }
    if (Number(head.epoch) < this.epoch) {
      this.#recordQuarantine("hub_epoch_stale", "hub epoch rolled back");
      throw Object.assign(new Error("hub epoch is stale"), { code: "hub_epoch_stale" });
    }
    if (Number(head.epoch) > this.epoch) {
      this.degrade("hub_epoch_changed", { immediate: true });
      this.#audit({ kind: "hub_epoch_changed", result: "degraded" });
      throw Object.assign(new Error("hub epoch changed"), { code: "hub_epoch_changed" });
    }
    const knownSeq = Number(this.knownHead.hubSeq ?? 0);
    if (Number(head.hubSeq) < knownSeq) {
      this.#audit({
        kind: "hub_rollback_detected",
        code: "hub_seq_regressed",
        observedHubSeq: Number(head.hubSeq),
        expectedHubSeq: knownSeq,
        result: "denied",
      });
      this.#recordQuarantine("hub_rollback_detected", "hub head regressed");
      throw Object.assign(new Error("hub rollback detected"), { code: "hub_rollback_detected" });
    }
    if (
      Number(head.hubSeq) === knownSeq &&
      this.knownHead.headHash &&
      head.headHash !== this.knownHead.headHash
    ) {
      this.#audit({
        kind: "hub_rollback_detected",
        code: "head_hash_mismatch",
        observedHubSeq: Number(head.hubSeq),
        result: "denied",
      });
      this.#recordQuarantine("hub_equivocation_detected", "same hubSeq has a different headHash");
      throw Object.assign(new Error("hub head mismatch"), { code: "hub_equivocation_detected" });
    }
    if (
      this.knownHead.heads?.[String(head.hubSeq)] &&
      this.knownHead.heads[String(head.hubSeq)] !== head.headHash
    ) {
      this.#audit({
        kind: "hub_rollback_detected",
        code: "head_prefix_mismatch",
        observedHubSeq: Number(head.hubSeq),
        result: "denied",
      });
      this.#recordQuarantine("hub_equivocation_detected", "hub head does not extend known prefix");
      throw Object.assign(new Error("hub head prefix mismatch"), {
        code: "hub_equivocation_detected",
      });
    }
  }

  #ingestRows(events) {
    this.#seedKnownHeadFromLink();
    const rows = [...(Array.isArray(events) ? events : [])].sort(
      (a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0),
    );
    const staged = [];
    for (const row of rows) {
      if (!row || row.seq === undefined || row.seq === null || !row.id) continue;
      const seq = Number(row.seq);
      const id = String(row.id);
      const payload = row.payload ?? row;
      const hash = eventHash(payload);
      const existingHash = this.knownHead.seenIds?.[id];
      if (existingHash) {
        if (existingHash !== hash) {
          this.#audit({
            kind: "hub_divergent_payload",
            code: "same_id_different_payload",
            result: "denied",
          });
          this.#recordQuarantine("hub_divergent_payload", "same event id with different payload");
          throw Object.assign(new Error("divergent event payload"), {
            code: "hub_divergent_payload",
          });
        }
        if (seq <= this.knownHead.lastSeq) continue;
      }
      if (seq <= Number(this.knownHead.lastSeq ?? 0)) continue;
      if (seq !== Number(this.knownHead.lastSeq ?? 0) + 1) {
        this.#audit({
          kind: "hub_omission_suspected",
          code: "hub_seq_gap",
          expectedSeq: Number(this.knownHead.lastSeq ?? 0) + 1,
          receivedSeq: seq,
          result: "denied",
        });
        this.#recordQuarantine("hub_omission_suspected", "hub returned a sequence gap");
        throw Object.assign(new Error("hub event sequence gap"), {
          code: "hub_omission_suspected",
        });
      }
      const prev =
        this.knownHead.heads?.[String(seq - 1)] ??
        (seq - 1 === 0
          ? sha256Hex(
              canonicalJson({
                genesis: true,
                hubId: this.hubId,
                orgId: this.orgId,
                epoch: this.epoch,
              }),
            )
          : this.knownHead.headHash);
      const nextHead = sha256Hex(canonicalJson({ prev, hubSeq: seq, eventId: id }));
      this.knownHead.heads[String(seq)] = nextHead;
      this.knownHead.lastSeq = seq;
      this.knownHead.hubSeq = seq;
      this.knownHead.headHash = nextHead;
      this.knownHead.seenIds[id] = hash;
      const entry = {
        id,
        stream: row.stream ?? "ledger",
        seq,
        hostId: row.hostId ?? null,
        payload,
      };
      staged.push(entry);
      if (!this.shadowState.hubEvents.some((item) => item.id === id)) {
        this.shadowState.hubEvents.push(entry);
      }
    }
    this.knownHead.updatedAt = this.now();
    this.#persistKnownHead();
    this.#persistShadowState();
    return staged;
  }

  #applyEvents(entries) {
    if (!this.source?.apply) {
      for (const entry of entries) {
        if (!this.appliedEvents.some((item) => item.id === entry.id)) {
          this.appliedEvents.push({
            stream: entry.stream ?? "ledger",
            event: entry.payload ?? entry,
          });
        }
        if (!this.shadowState.appliedIds.includes(entry.id)) {
          this.shadowState.appliedIds.push(entry.id);
        }
      }
      this.#persistShadowState();
      return;
    }
    const groups = new Map();
    for (const entry of entries) {
      const stream = entry.stream ?? "ledger";
      if (this.shadowState.appliedIds.includes(entry.id)) continue;
      if (!groups.has(stream)) groups.set(stream, []);
      const event = extractEventFromHubRow(entry);
      if (stream === "directory") {
        const snapshot = event;
        if (!snapshot || typeof snapshot !== "object") continue;
        groups.get(stream).push(snapshot);
      } else {
        groups.get(stream).push(event);
      }
    }
    for (const stream of ["ledger", "directory", "task", "presence"]) {
      const list = groups.get(stream);
      if (!list?.length) continue;
      try {
        const res = this.source.apply({ stream, events: list });
        if (res && res.rejected?.length && stream !== "directory") {
          this.pendingApply.push(...list);
        }
        for (const entry of entries.filter((item) => (item.stream ?? "ledger") === stream)) {
          if (!this.shadowState.appliedIds.includes(entry.id)) {
            this.shadowState.appliedIds.push(entry.id);
          }
        }
      } catch {
        this.#audit({ kind: "hub_delivery", code: "apply_failed", stream, result: "failed" });
        this.pendingApply.push(...list);
      }
    }
    this.#persistShadowState();
  }

  #stagingEvents() {
    return this.shadowState.hubEvents.map((entry) => ({
      id: entry.id,
      stream: entry.stream,
      event: entry.payload,
      seq: entry.seq,
    }));
  }

  collectLocal() {
    if (this.source?.collect) {
      const list = this.source.collect() ?? [];
      return list.map((item) => ({ stream: item.stream, event: item.event }));
    }
    const merged = new Map();
    for (const item of [...this.localEvents.values(), ...this.appliedEvents]) {
      const id = String(item.event?.id ?? "");
      if (!id) continue;
      merged.set(id, { stream: item.stream, event: item.event });
    }
    return [...merged.values()];
  }

  recordLocalEvent(stream, event) {
    if (!event?.id) throw new Error("local event requires id");
    this.localEvents.set(event.id, { stream, event });
    return event;
  }

  enqueueLocalEvent(stream, event) {
    if (!event?.id) throw new Error("event id required");
    if (!this.outbox.some((item) => item.id === event.id)) {
      this.outbox.push({ id: event.id, stream, event, queuedAt: this.now() });
      this.#persistOutbox();
    }
    return event;
  }

  #classifyUnsupported(stream, event) {
    const type = String(event?.type ?? "");
    if (stream === "ledger" || stream === "org") {
      if (type === "hub.checkpoint") return false;
      if (type.startsWith("org.")) return !KNOWN_ORG_TYPES.has(type);
      return false;
    }
    return false;
  }

  reconcile() {
    this.#seedKnownHeadFromLink();
    const local = this.collectLocal().filter((item) => item.stream !== "presence");
    const localMap = new Map();
    for (const item of local) {
      const id = String(item.event?.id ?? "");
      if (!id) continue;
      localMap.set(id, {
        id,
        stream: item.stream,
        hash: eventHash(item.event),
        event: item.event,
      });
    }
    const hubMap = new Map();
    for (const item of this.#stagingEvents()) {
      if (item.stream === "presence") continue;
      hubMap.set(item.id, {
        id: item.id,
        stream: item.stream,
        hash: eventHash(item.event),
        event: item.event,
      });
    }
    const missingOnHub = [];
    const missingOnEdge = [];
    const divergent = [];
    const unsupported = [];
    for (const [id, item] of localMap) {
      const other = hubMap.get(id);
      if (!other) missingOnHub.push(id);
      else if (other.hash !== item.hash) divergent.push(id);
      if (this.#classifyUnsupported(item.stream, item.event)) unsupported.push(id);
    }
    for (const [id, item] of hubMap) {
      const other = localMap.get(id);
      if (!other) missingOnEdge.push(id);
      else if (other.hash !== item.hash) {
        if (!divergent.includes(id)) divergent.push(id);
      }
      if (this.#classifyUnsupported(item.stream, item.event)) {
        if (!unsupported.includes(id)) unsupported.push(id);
      }
    }
    const roundTripped =
      this.shadowState.roundTripped ||
      [...localMap.keys()].some((id) => hubMap.has(id)) ||
      localMap.size === 0;
    if (roundTripped) this.shadowState.roundTripped = true;
    const now = this.now();
    if (!this.shadowState.startedAt) this.shadowState.startedAt = this.link?.attachedAt ?? now;
    const clean =
      missingOnHub.length === 0 &&
      missingOnEdge.length === 0 &&
      divergent.length === 0 &&
      unsupported.length === 0;
    if (clean) {
      if (!this.shadowState.cleanSince) this.shadowState.cleanSince = now;
    } else {
      this.shadowState.cleanSince = null;
    }
    const anchor = this.#evaluateAnchors({ mutate: false });
    const blockers = [];
    if (!clean) {
      if (divergent.length) blockers.push("divergent_payload");
      if (missingOnHub.length) blockers.push("missing_on_hub");
      if (missingOnEdge.length) blockers.push("missing_on_edge");
      if (unsupported.length) blockers.push("unsupported_event");
    }
    if (!roundTripped) blockers.push("no_roundtrip");
    if (unsupported.length) blockers.push("unsupported_event_gate");
    if (
      this.shadowState.cleanSince !== null &&
      now - this.shadowState.cleanSince < this.config.shadowWindowMs
    ) {
      blockers.push("shadow_window_not_elapsed");
    }
    if (!anchor.ready) blockers.push("anchor_not_ready");
    const canCutover = blockers.length === 0;
    const report = {
      version: 1,
      generatedAt: now,
      hubId: this.hubId,
      orgId: this.orgId,
      shadowSince: this.shadowState.startedAt,
      cleanSince: this.shadowState.cleanSince,
      counts: {
        local: localMap.size,
        hub: hubMap.size,
        missing_on_hub: missingOnHub.length,
        missing_on_edge: missingOnEdge.length,
        divergent_payload: divergent.length,
        unsupported_event: unsupported.length,
      },
      missing_on_hub: missingOnHub.slice(0, 50),
      missing_on_edge: missingOnEdge.slice(0, 50),
      divergent_payload: divergent.slice(0, 50),
      unsupported_event: unsupported.slice(0, 50),
      roundTripped,
      anchorReady: anchor.ready,
      anchorMode: this.config.anchorMode,
      trustDegraded: this.trustDegraded || this.config.anchorMode === "none",
      canCutover,
      blockers,
    };
    this.lastShadowReport = report;
    this.shadowState.lastReport = report;
    writeJsonAtomic(this.files.shadowReport, report);
    this.#persistShadowState();
    this.#audit({
      kind: "hub_shadow_report",
      result: canCutover ? "ok" : "blocked",
      missing_on_hub: report.counts.missing_on_hub,
      missing_on_edge: report.counts.missing_on_edge,
      divergent_payload: report.counts.divergent_payload,
      unsupported_event: report.counts.unsupported_event,
      blockers: blockers.join(","),
    });
    if (divergent.length && this.mode === "primary") {
      this.#recordQuarantine("hub_divergent_payload", "same event id with divergent payload");
    }
    return report;
  }

  async cutover({ confirm = false, force = false } = {}) {
    if (!this.link) throw Object.assign(new Error("not attached"), { code: "not_attached" });
    if (this.link.mode !== "shadow") {
      throw Object.assign(new Error("cutover requires shadow mode"), { code: "invalid_hub_mode" });
    }
    const report = this.reconcile();
    if (!report.canCutover && !force) {
      throw Object.assign(new Error(`shadow reconciliation blocked: ${report.blockers.join(", ")}`), {
        code: "shadow_blocked",
        blockers: report.blockers,
        report,
      });
    }
    if (confirm === false && !force && this.config.shadowWindowMs > 0 && !this.shadowState.roundTripped) {
      throw Object.assign(new Error("admin confirmation required"), {
        code: "cutover_confirm_required",
      });
    }
    await this.#pushOutbox();
    await this.#pullOnce({ apply: false });
    const latest = this.reconcile();
    if (!latest.canCutover && !force) {
      throw Object.assign(new Error(`shadow reconciliation blocked: ${latest.blockers.join(", ")}`), {
        code: "shadow_blocked",
        blockers: latest.blockers,
        report: latest,
      });
    }
    const staged = this.#stagingEvents();
    this.#applyEvents(staged);
    this.link.mode = "primary";
    this.link.cutoverAt = this.now();
    this.#persistLink();
    this.#audit({ kind: "hub_cutover", result: "ok" });
    return { ok: true, mode: this.link.mode, report: latest };
  }

  async rollbackToShadow({ reason = "admin" } = {}) {
    if (!this.link) throw Object.assign(new Error("not attached"), { code: "not_attached" });
    this.link.mode = "shadow";
    this.#persistLink();
    this.#audit({ kind: "hub_cutover", mode: "shadow", code: reason, result: "ok" });
    return { ok: true, mode: this.link.mode };
  }

  async #pushOutbox() {
    if (!this.outbox.length) return { accepted: 0, duplicates: 0 };
    const groups = new Map();
    for (const item of this.outbox) {
      if (!groups.has(item.stream)) groups.set(item.stream, []);
      groups.get(item.stream).push(item);
    }
    let acceptedTotal = 0;
    let duplicatesTotal = 0;
    for (const [stream, items] of groups) {
      for (let i = 0; i < items.length; i += 200) {
        const batch = items.slice(i, i + 200);
        const body = {
          orgId: this.orgId,
          hubId: this.hubId,
          epoch: this.epoch,
          stream,
          events: batch.map((item) => item.event),
        };
        const res = await this.#hubJson("/api/hub/v1/push", { method: "POST", body, signed: true });
        if (res.status !== 200) {
          if (res.status === 403 && res.data?.code === "hub_epoch_stale") {
            await this.recordFailure("hub_epoch_stale");
          } else if (res.status === 403 && res.data?.code === "host_not_attached") {
            await this.recordFailure("host_not_attached");
          } else if (res.status === 429) {
            await this.recordFailure("rate_limited");
          } else if (res.status === 507) {
            await this.recordFailure("queue_full");
          } else {
            await this.recordFailure(res.data?.code || "push_failed");
          }
          throw this.#hubError(res, "hub_push_failed");
        }
        this.#verifyHubHeadResponse(res.data, { allowEmpty: true });
        const accepted = new Set(res.data?.accepted ?? []);
        const duplicates = new Set(res.data?.duplicates ?? []);
        const drop = new Set([...accepted, ...duplicates]);
        this.outbox = this.outbox.filter((item) => !drop.has(item.id));
        const permanent = new Set(
          (res.data?.rejected ?? [])
            .filter((item) => !["queue_full", "queue_full_low_priority", "rate_limited"].includes(item?.code))
            .map((item) => item?.id),
        );
        if (permanent.size) this.outbox = this.outbox.filter((item) => !permanent.has(item.id));
        this.#persistOutbox();
        acceptedTotal += accepted.size;
        duplicatesTotal += duplicates.size;
        const rejected = res.data?.rejected ?? [];
        if (
          rejected.length &&
          !accepted.size &&
          !duplicates.size &&
          rejected.every((r) => r.code === "queue_full" || r.code === "queue_full_low_priority")
        ) {
          await this.recordFailure("queue_full");
          throw Object.assign(new Error("hub queue is full"), { code: "queue_full" });
        }
      }
    }
    this.#recordSuccess();
    this.#audit({
      kind: "hub_delivery",
      result: "ok",
      accepted: acceptedTotal,
      duplicates: duplicatesTotal,
    });
    return { accepted: acceptedTotal, duplicates: duplicatesTotal };
  }

  #syncOutboxFromLocal() {
    if (this.mode === "mesh-only") return 0;
    const local = this.collectLocal();
    const hubIds = new Set(this.shadowState.hubEvents.map((item) => item.id));
    const queued = new Set(this.outbox.map((item) => item.id));
    const applied = new Set(this.shadowState.appliedIds);
    let added = 0;
    for (const item of local) {
      const id = String(item.event?.id ?? "");
      if (!id || item.stream === "presence") continue;
      if (applied.has(id)) continue;
      if (hubIds.has(id) || queued.has(id)) continue;
      this.outbox.push({ id, stream: item.stream, event: item.event, queuedAt: this.now() });
      queued.add(id);
      added += 1;
    }
    if (added) this.#persistOutbox();
    return added;
  }

  async #pullOnce({ apply = null } = {}) {
    if (!this.link) throw Object.assign(new Error("not attached"), { code: "not_attached" });
    this.#seedKnownHeadFromLink();
    const body = {
      orgId: this.orgId,
      hubId: this.hubId,
      epoch: this.epoch,
      sinceHubSeq: Number(this.knownHead.hubSeq ?? 0),
      knownHead: {
        hubId: this.hubId,
        epoch: this.epoch,
        hubSeq: Number(this.knownHead.hubSeq ?? 0),
        headHash: this.knownHead.headHash,
      },
      limit: 500,
      includeSnapshot: Number(this.knownHead.hubSeq ?? 0) === 0,
      ackCursor: Number(this.knownHead.hubSeq ?? 0),
    };
    const res = await this.#hubJson("/api/hub/v1/pull", { method: "POST", body, signed: true });
    if (
      res.status === 409 &&
      (res.data?.code === "hub_head_mismatch" || res.data?.code === "hub_epoch_stale")
    ) {
      this.#audit({ kind: "hub_rollback_detected", code: res.data?.code, result: "denied" });
      this.#recordQuarantine("hub_rollback_detected", res.data?.code ?? "hub_head_mismatch");
      throw this.#hubError(res, "hub_rollback_detected");
    }
    if (res.status === 403 && res.data?.code === "host_not_attached") {
      await this.recordFailure("host_not_attached");
      this.degrade("host_not_active", { immediate: true });
      throw this.#hubError(res, "host_not_attached");
    }
    if (res.status !== 200) {
      await this.recordFailure(res.data?.code || "pull_failed");
      throw this.#hubError(res, "hub_pull_failed");
    }
    const data = res.data;
    this.#verifyHubHeadResponse(data);
    const rows = Array.isArray(data.events) ? data.events : [];
    this.#ingestRows(rows);
    const head = data.hubHead;
    if (Number(head.hubSeq) > Number(this.knownHead.hubSeq ?? 0)) {
      if (!data.more) {
        this.#audit({
          kind: "hub_omission_suspected",
          code: "hub_tail_missing",
          deliveredHubSeq: Number(this.knownHead.hubSeq ?? 0),
          hubHeadSeq: Number(head.hubSeq),
          result: "denied",
        });
        this.#recordQuarantine("hub_omission_suspected", "hub omitted tail events");
        throw Object.assign(new Error("hub omitted tail events"), {
          code: "hub_omission_suspected",
        });
      }
    } else if (Number(this.knownHead.hubSeq) === Number(head.hubSeq)) {
      if (this.knownHead.headHash !== head.headHash) {
        this.#audit({
          kind: "hub_equivocation_detected",
          code: "recomputed_head_mismatch",
          result: "denied",
        });
        this.#recordQuarantine("hub_equivocation_detected", "recomputed head hash differs from hub head");
        throw Object.assign(new Error("hub head mismatch"), {
          code: "hub_equivocation_detected",
        });
      }
    }
    this.cursors.cursor = Number(this.knownHead.hubSeq ?? 0);
    this.cursors.streams = this.cursors.streams ?? {};
    this.cursors.streams.all = this.cursors.cursor;
    this.#persistCursors();
    if (Array.isArray(data.directory) && data.directory.length) {
      for (const snapshot of data.directory) {
        if (!snapshot?.hostId) continue;
        const normalized = {
          ...snapshot,
          orgId: snapshot.orgId ?? this.orgId,
          updatedAt: snapshot.updatedAt ?? 0,
        };
        const wrapper = directoryEventFor(normalized);
        if (!this.shadowState.hubEvents.some((item) => item.id === wrapper.id)) {
          this.shadowState.hubEvents.push({
            id: wrapper.id,
            stream: "directory",
            seq: this.knownHead.hubSeq,
            hostId: snapshot.hostId,
            payload: wrapper,
          });
        }
      }
      this.#persistShadowState();
    }
    if (Array.isArray(data.presence)) this.remotePresence = data.presence;
    if (Array.isArray(data.checkpoints)) this.lastCheckpoints = data.checkpoints;
    this.#applyCheckpointAnchors(data.checkpoints);
    const shouldApply = apply === null ? this.mode === "primary" : Boolean(apply);
    if (shouldApply && rows.length) {
      const entries = rows.map((row) => ({
        id: String(row.id),
        stream: row.stream ?? "ledger",
        seq: Number(row.seq),
        hostId: row.hostId ?? null,
        payload: row.payload ?? row,
      }));
      this.#applyEvents(entries);
    }
    this.#recordSuccess();
    if (this.link.mode === "degraded") {
      this.#tryRecoverFromDegraded();
    }
    return {
      events: rows.length,
      hubSeq: Number(head.hubSeq),
      more: Boolean(data.more),
      directory: data.directory?.length ?? 0,
    };
  }

  async heartbeat() {
    if (!this.link) throw Object.assign(new Error("not attached"), { code: "not_attached" });
    const body = {
      orgId: this.orgId,
      hubId: this.hubId,
      epoch: this.epoch,
      hubSeq: Number(this.knownHead.hubSeq ?? 0),
    };
    const res = await this.#hubJson("/api/hub/v1/heartbeat", { method: "POST", body, signed: true });
    if (res.status === 403 && res.data?.code === "hub_epoch_stale") {
      await this.recordFailure("hub_epoch_stale");
      throw this.#hubError(res, "hub_epoch_stale");
    }
    if (res.status !== 200) {
      await this.recordFailure(res.data?.code || "heartbeat_failed");
      throw this.#hubError(res, "hub_heartbeat_failed");
    }
    this.#verifyHubHeadResponse(res.data);
    if (res.data.presence) this.remotePresence = res.data.presence;
    this.link.lastHeartbeatAt = this.now();
    this.#persistLink();
    this.#recordSuccess();
    return res.data;
  }

  #evaluateAnchors({ mutate = true } = {}) {
    const mode = this.config.anchorMode;
    if (mode === "none") {
      this.trustDegraded = true;
      return { ready: true, trustDegraded: true, mode, reason: "none" };
    }
    const now = this.now();
    let checkpointFresh = false;
    let meshFresh = false;
    if (mode === "checkpoint" || mode === "both") {
      const orgState = this.#orgStateForAnchor();
      const checkpoints = [
        ...(this.lastCheckpoints ?? []),
        ...(Array.isArray(orgState?.hubCheckpoints)
          ? orgState.hubCheckpoints
          : Object.values(orgState?.hubCheckpoints ?? {})),
      ]
        .filter((cp) => cp && cp.hubId === this.hubId)
        .sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0));
      const latest = checkpoints[0] ?? null;
      if (latest) {
        const age = now - Number(latest.at ?? 0);
        checkpointFresh = age <= this.config.anchorStaleAfterMs;
        if (age > this.config.anchorStaleAfterMs) {
          if (
            mutate &&
            (!this.lastAnchorStaleAlertAt ||
              now - this.lastAnchorStaleAlertAt > this.config.anchorStaleAfterMs)
          ) {
            this.lastAnchorStaleAlertAt = now;
            this.#audit({ kind: "hub_anchor_stale", code: "checkpoint_stale", result: "stale" });
          }
          if (age > this.config.anchorDegradeAfterMs) {
            if (mutate) {
              this.trustDegraded = true;
              this.degrade("hub_anchor_stale", { immediate: true });
            }
          }
        }
      } else {
        const since = Number(this.link?.attachedAt ?? now);
        if (now - since > this.config.anchorStaleAfterMs) {
          if (
            mutate &&
            (!this.lastAnchorStaleAlertAt ||
              now - this.lastAnchorStaleAlertAt > this.config.anchorStaleAfterMs)
          ) {
            this.lastAnchorStaleAlertAt = now;
            this.#audit({ kind: "hub_anchor_stale", code: "checkpoint_missing", result: "stale" });
          }
          if (now - since > this.config.anchorDegradeAfterMs && mutate) {
            this.trustDegraded = true;
            this.degrade("hub_anchor_stale", { immediate: true });
          }
        }
      }
    }
    if (mode === "mesh" || mode === "both") {
      const last = this.lastMeshAnchorAt ? Number(this.lastMeshAnchorAt) : null;
      const since = last ?? Number(this.link?.attachedAt ?? now);
      const age = now - since;
      meshFresh = age <= Math.max(this.config.headGossipMaxAgeMs, this.config.anchorStaleAfterMs);
      if (age > this.config.anchorStaleAfterMs) {
        if (
          mutate &&
          (!this.lastAnchorStaleAlertAt || now - this.lastAnchorStaleAlertAt > this.config.anchorStaleAfterMs)
        ) {
          this.lastAnchorStaleAlertAt = now;
          this.#audit({ kind: "hub_anchor_stale", code: "mesh_anchor_stale", result: "stale" });
        }
        if (age > this.config.anchorDegradeAfterMs && mutate) {
          this.trustDegraded = true;
          this.degrade("hub_anchor_stale", { immediate: true });
        }
      }
    }
    const ready =
      mode === "both" ? checkpointFresh || meshFresh : mode === "mesh" ? meshFresh : checkpointFresh;
    if (mutate) this.lastAnchorCheckAt = now;
    return { ready, checkpointFresh, meshFresh, trustDegraded: this.trustDegraded };
  }

  #orgStateForAnchor() {
    try {
      if (this.source?.orgState) return this.source.orgState();
      if (this.source?.host) return this.source.host.orgState?.(this.orgId) ?? null;
      return null;
    } catch {
      return null;
    }
  }

  #applyCheckpointAnchors(checkpoints = []) {
    const list = Array.isArray(checkpoints) ? checkpoints : [];
    if (list.length) this.lastCheckpoints = list;
    const orgState = this.#orgStateForAnchor();
    const all = [
      ...list,
      ...(Array.isArray(orgState?.hubCheckpoints)
        ? orgState.hubCheckpoints
        : Object.values(orgState?.hubCheckpoints ?? {})),
    ].filter((cp) => cp && cp.hubId === this.hubId && Number(cp.epoch) === this.epoch);
    for (const cp of all) {
      const cpSeq = Number(cp.hubSeq);
      const localSeq = Number(this.knownHead.hubSeq ?? 0);
      if (Number.isInteger(cpSeq) && this.knownHead.heads?.[String(cpSeq)]) {
        if (this.knownHead.heads[String(cpSeq)] !== cp.headHash) {
          this.#audit({
            kind: "hub_equivocation_detected",
            code: "checkpoint_prefix_mismatch",
            checkpointSeq: cpSeq,
            result: "denied",
          });
          this.#recordQuarantine("hub_equivocation_detected", "history does not match admin checkpoint");
        }
      } else if (cpSeq > localSeq && list.includes(cp)) {
        this.#audit({
          kind: "hub_omission_suspected",
          code: "checkpoint_ahead_of_hub",
          checkpointSeq: cpSeq,
          hubSeq: localSeq,
          result: "denied",
        });
        this.#recordQuarantine("hub_omission_suspected", "hub history is behind checkpoint");
      }
    }
  }

  localAnchorObservation() {
    return {
      type: "hub.head.observed",
      hubId: this.hubId,
      epoch: this.epoch,
      hubSeq: Number(this.knownHead.hubSeq ?? 0),
      headHash: this.knownHead.headHash,
      observerHostId: this.identity.id,
      ts: this.now(),
      eventIds: Object.keys(this.knownHead.seenIds ?? {}).slice(-500),
    };
  }

  async publishAnchorObservation() {
    if (!this.link) return { ok: false, code: "not_attached" };
    const body = {
      orgId: this.orgId,
      hubId: this.hubId,
      epoch: this.epoch,
      hubSeq: Number(this.knownHead.hubSeq ?? 0),
      headHash: this.knownHead.headHash,
      ts: this.now(),
    };
    const res = await this.#hubJson("/api/hub/v1/anchor", { method: "POST", body, signed: true });
    if (res.status !== 200) {
      if (res.status === 409 && res.data?.code === "hub_equivocation_detected") {
        this.#recordQuarantine("hub_equivocation_detected", "anchor observation rejected");
      }
      return { ok: false, code: res.data?.code ?? "anchor_failed" };
    }
    if (Array.isArray(res.data?.observations)) {
      for (const obs of res.data.observations) {
        if (obs?.observerHostId && obs.observerHostId !== this.identity.id) {
          this.observePeerHead(obs, { local: true });
        }
      }
    }
    return { ok: true };
  }

  observePeerHead(observation, { local = false } = {}) {
    const obs = observation ?? {};
    if (obs.type && obs.type !== "hub.head.observed") {
      return { ok: false, code: "invalid_observation" };
    }
    if (obs.hubId !== this.hubId || Number(obs.epoch) !== this.epoch) {
      return { ok: false, code: "hub_epoch_stale" };
    }
    const seq = Number(obs.hubSeq);
    const headHash = String(obs.headHash ?? "").toLowerCase();
    if (!Number.isInteger(seq) || seq < 0 || !/^[a-f0-9]{64}$/.test(headHash)) {
      return { ok: false, code: "invalid_observation" };
    }
    const localSeq = Number(this.knownHead.hubSeq ?? 0);
    const localHead =
      seq === 0
        ? sha256Hex(canonicalJson({ genesis: true, hubId: this.hubId, orgId: this.orgId, epoch: this.epoch }))
        : (this.knownHead.heads?.[String(seq)] ?? null);
    if (localHead && localHead !== headHash) {
      this.#audit({
        kind: "hub_equivocation_detected",
        code: "mesh_anchor_mismatch",
        hubSeq: seq,
        result: "denied",
      });
      this.#recordQuarantine("hub_equivocation_detected", "peer observed a different head at same hubSeq");
      return { ok: false, code: "hub_equivocation_detected" };
    }
    if (seq < localSeq && localHead === null) {
      this.#audit({
        kind: "hub_equivocation_detected",
        code: "mesh_anchor_prefix_mismatch",
        hubSeq: seq,
        result: "denied",
      });
      this.#recordQuarantine("hub_equivocation_detected", "peer head conflicts with retained prefix");
      return { ok: false, code: "hub_equivocation_detected" };
    }
    if (Array.isArray(obs.eventIds) && seq >= localSeq) {
      const peerIds = new Set(obs.eventIds.map(String));
      const localKnown = Object.keys(this.knownHead.seenIds ?? {}).filter(
        (id) => this.knownHead.seenIds[id] <= seq,
      );
      const missingOnPeer = localKnown.filter((id) => !peerIds.has(id));
      if (missingOnPeer.length) {
        this.#audit({
          kind: "hub_omission_suspected",
          code: "peer_missing_known_events",
          count: missingOnPeer.length,
          hubSeq: seq,
          result: "denied",
        });
        this.#recordQuarantine("hub_omission_suspected", "peer at same/higher hubSeq lacks known events");
        return { ok: false, code: "hub_omission_suspected" };
      }
    }
    this.lastMeshAnchorAt = this.now();
    if (!local) this.lastAnchorCheckAt = this.now();
    return { ok: true };
  }

  async syncOnce({ apply = null } = {}) {
    if (!this.link) throw Object.assign(new Error("not attached"), { code: "not_attached" });
    if (this.mode === "mesh-only") return { skipped: true, mode: "mesh-only" };
    const startFailures = this.failures;
    const startFirstFailureAt = this.firstFailureAt;
    try {
      if (this.quarantined) {
        await this.heartbeat().catch(() => {});
        return { ok: false, mode: this.mode, quarantined: this.quarantined };
      }
      if (this.mode === "degraded") {
        try {
          await this.heartbeat();
          this.#tryRecoverFromDegraded();
          return { ok: true, mode: this.mode, probe: true };
        } catch (err) {
          await this.recordFailure(err.code ?? "probe_failed");
          return { ok: false, mode: this.mode, error: err.code };
        }
      }
      this.#syncOutboxFromLocal();
      await this.heartbeat().catch(async (err) => {
        if (err.code === "hub_epoch_stale") throw err;
        await this.recordFailure(err.code ?? "heartbeat_failed");
        throw err;
      });
      await this.#pushOutbox();
      const pulled = await this.#pullOnce({ apply });
      if (this.mode === "shadow") {
        let page = pulled;
        let guard = 0;
        while (page.more && guard < 100) {
          page = await this.#pullOnce({ apply: false });
          guard += 1;
        }
        this.reconcile();
      } else if (this.mode === "primary") {
        let page = pulled;
        let guard = 0;
        while (page.more && guard < 100) {
          page = await this.#pullOnce({ apply: true });
          guard += 1;
        }
        this.#evaluateAnchors({ mutate: true });
        if (this.config.anchorMode === "mesh" || this.config.anchorMode === "both") {
          await this.publishAnchorObservation().catch(() => {});
        }
      }
      return { ok: true, mode: this.mode, pulled: pulled.events, hubSeq: pulled.hubSeq };
    } catch (err) {
      const code = err.code ?? "sync_failed";
      const alreadyRecorded = this.failures !== startFailures || this.firstFailureAt !== startFirstFailureAt;
      if (!alreadyRecorded && !(this.link.mode === "degraded" && code === "hub_epoch_stale")) {
        await this.recordFailure(code);
      }
      return { ok: false, mode: this.mode, error: code, message: String(err.message ?? "").slice(0, 160) };
    }
  }

  #tryRecoverFromDegraded() {
    if (!this.link || this.link.mode !== "degraded") return false;
    if (this.quarantined) return false;
    const now = this.now();
    const since = Math.max(Number(this.link.degradedAt ?? now), Number(this.firstFailureAt ?? 0));
    if (now - since < this.config.stableWindowMs) return false;
    const anchor = this.#evaluateAnchors({ mutate: false });
    if (!anchor.ready && this.config.anchorMode !== "none") return false;
    this.link.mode = "shadow";
    this.link.degradedAt = null;
    this.link.degradedReason = null;
    this.#persistLink();
    this.#audit({ kind: "hub_recover", result: "ok" });
    const report = this.reconcile();
    if (this.config.autoRecover && report.canCutover) {
      const staged = this.#stagingEvents();
      this.#applyEvents(staged);
      this.link.mode = "primary";
      this.link.cutoverAt = now;
      this.#persistLink();
      this.#audit({ kind: "hub_cutover", code: "auto_recover", result: "ok" });
      return true;
    }
    return true;
  }

  start(intervalMs = 1000) {
    if (this.timer) return this.timer;
    this.timer = setInterval(
      () => {
        void this.syncOnce();
      },
      Math.max(100, Number(intervalMs) || 1000),
    );
    this.timer.unref?.();
    return this.timer;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  exportState() {
    return {
      link: this.link,
      cursors: this.cursors,
      knownHead: this.knownHead,
      outbox: this.outbox,
      shadowReport: this.lastShadowReport,
      localEvents: this.localEvents,
      appliedEvents: this.appliedEvents,
    };
  }
}
