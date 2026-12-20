import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentTokenStore } from "../agent-tokens.mjs";
import { createMatrixAdmin } from "../matrix-admin.mjs";
import { MatrixClient } from "../../engine/src/matrix-transport.mjs";
import { startIsolatedTuwunel } from "./helpers/tuwunel.mjs";
import {
  hubConfigFromEnv,
  hubRequestSignature,
  hubSignedHeaders,
  normalizeCertFingerprint,
  parseAgentImRole,
  validateServerName,
  verifyHubHead,
} from "../hub-role.mjs";
import { createIdentity, signText } from "../../engine/src/decentralized/crypto.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const ALPHA = "@alpha:localhost";
const ROOM_A = "!room-a:localhost";
const T0 = "2026-12-19T09:00:00.000Z";
const HUB_ADMIN_TOKEN = "hub-admin-test-token";

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function startFakeMatrix() {
  const tokens = new Map([["token-admin", ADMIN]]);
  const rooms = new Map();
  let roomSeq = 0;
  let eventSeq = 0;
  let mediaSeq = 0;
  const media = new Map();
  const userForToken = (value) => {
    const token = String(value ?? "").replace(/^Bearer\s+/i, "");
    if (tokens.has(token)) return tokens.get(token);
    if (token.startsWith("token-")) return `@${token.slice("token-".length)}:localhost`;
    return null;
  };
  const roomFor = (id) => {
    if (!rooms.has(id)) rooms.set(id, { members: new Set(), events: [], name: id });
    return rooms.get(id);
  };
  const addEvent = (roomId, event) => {
    const room = roomFor(roomId);
    eventSeq += 1;
    const ev = {
      seq: eventSeq,
      event_id: `$evt${eventSeq}`,
      origin_server_ts: Date.now(),
      room_id: roomId,
      ...event,
    };
    room.events.push(ev);
    return ev;
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const text = raw.toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/_matrix\/(?:client|media)\/(?:v3|v1)/, "");
    const token = userForToken(req.headers.authorization);
    const reply = (status, body) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    const body = text.trim() && req.headers["content-type"]?.includes("json") ? JSON.parse(text) : {};
    const method = req.method;
    if (method === "GET" && url.pathname.endsWith("/account/whoami")) {
      return reply(200, { user_id: token ?? ADMIN });
    }
    if (method === "POST" && path === "/register") {
      const username = String(body.username ?? "user").replace(/[^a-z0-9._-]/gi, "-");
      const userId = `@${username}:localhost`;
      const accessToken = `token-${username}`;
      tokens.set(accessToken, userId);
      return reply(200, { user_id: userId, access_token: accessToken, device_id: "TESTDEVICE" });
    }
    if (method === "POST" && path === "/login") {
      const username = body.identifier?.user ?? body.user ?? "admin";
      const userId = `@${username}:localhost`;
      const accessToken = `token-${username}`;
      tokens.set(accessToken, userId);
      return reply(200, { user_id: userId, access_token: accessToken });
    }
    if (method === "PUT" && path.includes("/profile/")) return reply(200, {});
    if (method === "POST" && path === "/createRoom") {
      roomSeq += 1;
      const roomId = `!room${roomSeq}:localhost`;
      const room = roomFor(roomId);
      room.name = String(body.name ?? roomId);
      if (token) room.members.add(token);
      for (const invitee of body.invite ?? []) room.members.add(invitee);
      return reply(200, { room_id: roomId });
    }
    if (method === "POST" && path.startsWith("/join/")) {
      const roomId = decodeURIComponent(path.slice("/join/".length));
      const room = roomFor(roomId);
      if (token) room.members.add(token);
      return reply(200, { room_id: roomId });
    }
    if (method === "POST" && /^\/rooms\/[^/]+\/invite$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      if (body.user_id) roomFor(roomId).members.add(body.user_id);
      return reply(200, {});
    }
    if (method === "POST" && /^\/rooms\/[^/]+\/leave$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      if (token) roomFor(roomId).members.delete(token);
      return reply(200, {});
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/joined_members$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const joined = {};
      for (const member of roomFor(roomId).members) joined[member] = {};
      return reply(200, { joined });
    }
    if (method === "GET" && path === "/joined_rooms") {
      const joined_rooms = [...rooms.entries()]
        .filter(([, room]) => token && room.members.has(token))
        .map(([id]) => id);
      return reply(200, { joined_rooms });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/messages$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const limit = Math.max(1, Number(url.searchParams.get("limit")) || 50);
      const offset = Math.max(0, Number(url.searchParams.get("from")) || 0);
      const all = [...roomFor(roomId).events].filter((ev) => ev.type !== "m.reaction").reverse();
      const chunk = all.slice(offset, offset + limit);
      const next = offset + limit < all.length ? String(offset + limit) : undefined;
      return reply(200, { chunk, start: String(offset), ...(next ? { end: next } : {}) });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/event\/[^/]+$/.test(path)) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[2]);
      const eventId = decodeURIComponent(parts[4]);
      const ev = roomFor(roomId).events.find((item) => item.event_id === eventId);
      if (!ev) return reply(404, { errcode: "M_NOT_FOUND", error: "not found" });
      return reply(200, ev);
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/relations\//.test(path)) {
      return reply(404, { errcode: "M_NOT_FOUND", error: "not found" });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/state\/m\.room\.name$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      return reply(200, { name: roomFor(roomId).name });
    }
    if (method === "PUT" && /^\/rooms\/[^/]+\/send\/m\.room\.message\//.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const ev = addEvent(roomId, { type: "m.room.message", sender: token ?? ADMIN, content: body });
      return reply(200, { event_id: ev.event_id });
    }
    if (method === "PUT" && /^\/rooms\/[^/]+\/send\/m\.reaction\//.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const ev = addEvent(roomId, { type: "m.reaction", sender: token ?? ADMIN, content: body });
      return reply(200, { event_id: ev.event_id });
    }
    if (method === "PUT" && /^\/rooms\/[^/]+\/redact\/[^/]+\//.test(path)) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[2]);
      addEvent(roomId, {
        type: "m.room.redaction",
        sender: token ?? ADMIN,
        redacts: decodeURIComponent(parts[4]),
        content: { reason: body.reason ?? "", redacts: decodeURIComponent(parts[4]) },
      });
      return reply(200, {});
    }
    if (method === "GET" && path === "/sync") {
      const since = Number(url.searchParams.get("since") ?? 0) || 0;
      const join = {};
      let maxSeq = since;
      for (const [roomId, room] of rooms.entries()) {
        if (!token || !room.members.has(token)) continue;
        const timeline = [];
        for (const ev of room.events) {
          maxSeq = Math.max(maxSeq, ev.seq ?? 0);
          if ((ev.seq ?? 0) <= since) continue;
          if (ev.sender === token) continue;
          timeline.push({
            type: ev.type,
            event_id: ev.event_id,
            sender: ev.sender,
            origin_server_ts: ev.origin_server_ts,
            room_id: roomId,
            content: ev.content,
            ...(ev.redacts ? { redacts: ev.redacts } : {}),
          });
        }
        if (timeline.length) join[roomId] = { timeline: { events: timeline } };
      }
      for (const room of rooms.values()) {
        for (const ev of room.events) maxSeq = Math.max(maxSeq, ev.seq ?? 0);
      }
      return reply(200, {
        next_batch: String(maxSeq),
        rooms: { join },
        presence: { events: [] },
      });
    }
    if (method === "POST" && url.pathname.includes("/media/v3/upload")) {
      if (String(url.searchParams.get("filename") ?? "").includes("slow-idem")) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
      }
      mediaSeq += 1;
      const mxc = `mxc://localhost/m${mediaSeq}`;
      media.set(mxc, {
        body: Buffer.from(raw),
        contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
      });
      return reply(200, { content_uri: mxc });
    }
    if (method === "GET" && /^\/media\/download\/[^/]+\/[^/]+$/.test(path)) {
      const pieces = path.split("/");
      const mxc = `mxc://${decodeURIComponent(pieces[3])}/${decodeURIComponent(pieces[4])}`;
      const stored = media.get(mxc);
      if (!stored) return reply(404, { errcode: "M_NOT_FOUND", error: "not found" });
      res.statusCode = 200;
      res.setHeader("Content-Type", stored.contentType);
      res.end(stored.body);
      return;
    }
    if (method === "POST" && path === "/search") {
      return reply(200, { search_categories: { room_events: { count: 0, results: [] } } });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/typing\//.test(path)) return reply(200, {});
    if (method === "PUT" && /^\/rooms\/[^/]+\/typing\//.test(path)) return reply(200, {});
    if (method === "POST" && /^\/rooms\/[^/]+\/receipt\//.test(path)) return reply(200, {});
    if (method === "GET" && path.startsWith("/capabilities")) return reply(200, { capabilities: {} });
    return reply(200, {});
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return {
    server,
    port: server.address().port,
    seedRoom(id, members, name = id) {
      const room = roomFor(id);
      room.name = name;
      for (const member of members) room.members.add(member);
    },
    seedEvent(roomId, event) {
      return addEvent(roomId, event);
    },
    roomEvents(roomId) {
      return [...roomFor(roomId).events];
    },
    mediaUploads() {
      return mediaSeq;
    },
    mediaBody(mxc) {
      return media.get(mxc)?.body ?? null;
    },
  };
}

async function waitFor(fn, label, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function spawnApp(dataDir, port, env = {}) {
  let logs = "";
  const child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_IM_HOST: "127.0.0.1",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: "disabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_BUS: "1",
      AGENT_IM_WRITE_RATE_LIMIT: "1000",
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: `http://127.0.0.1:${port}`,
      AGENT_IM_PEER_PING_MS: "0",
      AGENT_IM_AGENT_SELF_CHECK_MS: "0",
      AGENT_IM_TASK_HEARTBEAT_MS: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  return { child, logs: () => logs };
}

async function stopApp(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise((resolveExit) => {
    child.once("exit", resolveExit);
    setTimeout(resolveExit, 2000);
  });
}

function agentRecord(username, { tenantId = "default", driver = "external" } = {}) {
  return {
    id: `@${username}:localhost`,
    name: username,
    username,
    displayName: username,
    runtime: "script",
    script: "reviewer",
    role: "generic",
    templateId: "generic",
    tenantId,
    ownerId: ADMIN,
    visibility: "public",
    status: "active",
    accessToken: `token-${username}`,
    agentHome: "",
    toolsMode: "off",
    toolsEnabled: false,
    fullAccess: true,
    wakePolicy: "mention_only",
    toolGate: false,
    extraArgs: [],
    approvedTools: [],
    triage: {},
    driver,
    createdAt: T0,
  };
}

function roomRecord(id, { name = id, tenantId = "default", memberIds = [] } = {}) {
  return {
    id,
    kind: "group",
    name,
    mode: "brief",
    memberIds,
    ownerId: ADMIN,
    invitePolicy: "members",
    tenantId,
    speakingMode: "mentions",
    paused: false,
    createdAt: T0,
    lastReadTs: Date.now(),
  };
}

async function fetchJson(base, path, { method = "GET", token, headers = {}, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

async function signedCall(base, path, { identity, method = "POST", body = {} } = {}) {
  const bodyText = JSON.stringify(body);
  const headers = {
    ...hubSignedHeaders({ identity, method, path, bodyText }),
    "Content-Type": "application/json",
  };
  const res = await fetch(base + path, { method, headers, body: bodyText });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitHealth(base, app) {
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${base}/api/health`);
        return res.ok;
      } catch {
        return false;
      }
    },
    "server ready",
    15_000,
  ).catch((err) => {
    throw new Error(`${err.message}\n${app.logs()}`);
  });
}

test("hub role P1: config parsing and footprint helpers", () => {
  assert.equal(parseAgentImRole(undefined), "mesh");
  assert.equal(parseAgentImRole(""), "mesh");
  assert.equal(parseAgentImRole(" Edge "), "edge");
  assert.equal(parseAgentImRole("HUB"), "hub");
  assert.throws(() => parseAgentImRole("gateway"), /invalid AGENT_IM_ROLE/);
  const config = hubConfigFromEnv(
    {
      AGENT_IM_ROLE: "hub",
      AGENT_IM_HUB_ID: "hub-unit",
      AGENT_IM_ORG_ID: "org-unit",
      AGENT_IM_HUB_EPOCH: "3",
      AGENT_IM_HUB_PARENT: "hub-parent",
      AGENT_IM_HUB_SERVER_NAME: " HUB.Unit.Test. ",
      AGENT_IM_HUB_HOMESERVER: "http://127.0.0.1:18008",
      AGENT_IM_HUB_CERT_FINGERPRINT: "AA:BB:CC:DD",
      AGENT_IM_HUB_ADMIN_TOKEN: "admin-unit",
    },
    { port: 18000, hostName: "127.0.0.1" },
  );
  assert.equal(config.role, "hub");
  assert.equal(config.hubId, "hub-unit");
  assert.equal(config.orgId, "org-unit");
  assert.equal(config.epoch, 3);
  assert.equal(config.parent, "hub-parent");
  assert.equal(config.serverName, "hub.unit.test");
  assert.equal(config.listen, "127.0.0.1:18000");
  assert.equal(config.endpoint, "http://127.0.0.1:18000");
  assert.equal(config.homeserver, "http://127.0.0.1:18008");
  assert.equal(config.certFingerprint, "aabbccdd");
  assert.equal(normalizeCertFingerprint("AA:BB:CC:DD"), "aabbccdd");
  assert.equal(validateServerName(" EDGE.Test. "), "edge.test");
  assert.equal(validateServerName("edge..test"), null);
  assert.equal(validateServerName(".edge.test"), null);
  assert.equal(validateServerName("edge test"), null);
  assert.equal(normalizeCertFingerprint("not a cert"), "not a cert");
  assert.equal(normalizeCertFingerprint(""), null);
});

test("hub role P1: redline guard, invite/attach, signed sync skeleton, redaction and restart", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-p1-"));
  const apps = [];
  const cleanup = [];
  t.after(async () => {
    for (const child of cleanup) await stopApp(child);
    rmSync(hubData, { recursive: true, force: true });
  });
  let port = await freePort();
  let base = `http://127.0.0.1:${port}`;
  const hubEnv = () => ({
    AGENT_IM_ROLE: "hub",
    AGENT_IM_HUB_ID: "hub-p1-test",
    AGENT_IM_ORG_ID: "org-p1",
    AGENT_IM_HUB_EPOCH: "1",
    AGENT_IM_HUB_SERVER_NAME: "hub.p1.test",
    AGENT_IM_HUB_ENDPOINT: base,
    AGENT_IM_HUB_HOMESERVER: "http://127.0.0.1:9",
    AGENT_IM_HUB_CERT_FINGERPRINT: "AA:BB:CC:DD",
    AGENT_IM_HUB_ADMIN_TOKEN: HUB_ADMIN_TOKEN,
  });
  const startHub = async () => {
    const app = spawnApp(hubData, port, hubEnv());
    apps.push(app);
    cleanup.push(app.child);
    await waitHealth(base, app);
    return app;
  };
  let app = await startHub();

  const health = await fetchJson(base, "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.role, "hub");
  assert.equal(health.data.hubId, "hub-p1-test");
  const info = await fetchJson(base, "/api/hub/v1/info");
  assert.equal(info.status, 200);
  assert.equal(info.data.role, "hub");
  assert.equal(info.data.hubId, "hub-p1-test");
  assert.equal(info.data.orgId, "org-p1");
  assert.equal(info.data.epoch, 1);
  assert.equal(info.data.parent, null);
  assert.equal(info.data.serverName, "hub.p1.test");
  assert.equal(info.data.endpoint, base);
  assert.equal(info.data.homeserver, "http://127.0.0.1:9");
  assert.equal(info.data.certFingerprint, "aabbccdd");
  assert.equal(info.data.executable, false);
  assert.equal(info.data.hostId, null);
  assert.equal(info.data.redline.runtime, false);
  assert.equal(info.data.redline.gateway, false);
  assert.equal(info.data.redline.turn, false);
  assert.equal(info.data.redline.exec, false);
  assert.deepEqual(info.data.streams, ["ledger", "directory", "task", "presence"]);
  assert.equal(info.data.hubHead.hubSeq, 0);
  assert.equal(verifyHubHead(info.data.publicKey, info.data.hubHead), true);
  assert.equal(verifyHubHead(info.data.publicKey, { ...info.data.hubHead, headHash: "0".repeat(64) }), false);

  // T-HUB-1: hub never starts runtime/gateway/turn/exec paths, and every
  // forbidden API route is rejected with hub_role_forbidden + audit.
  const redlineProbes = [
    ["GET", "/api/agents"],
    ["POST", "/api/agents"],
    ["POST", "/api/agents/@alpha:localhost/turns"],
    ["POST", "/api/agent-tools/gate"],
    ["GET", "/api/peers"],
    ["POST", "/api/peers"],
    ["GET", "/api/workspaces"],
    ["POST", "/api/orgs/org-p1/remote-exec"],
    ["GET", "/api/hosts"],
    ["GET", "/api/approvals"],
  ];
  for (const [method, path] of redlineProbes) {
    const res = await fetchJson(base, path, { method, body: method === "POST" ? {} : undefined });
    assert.equal(res.status, 403, `${method} ${path}: ${res.text}`);
    assert.equal(res.data.code, "hub_role_forbidden");
  }
  const hubAuditPath = join(hubData, "audit.jsonl");
  const redlineAudit = readJsonLines(hubAuditPath).filter((entry) => entry.kind === "hub_redline_denied");
  assert.equal(redlineAudit.length, redlineProbes.length);
  assert.ok(redlineAudit.some((entry) => entry.path === "/api/agents"));
  assert.ok(redlineAudit.every((entry) => entry.code === "hub_role_forbidden"));
  assert.match(
    app.logs(),
    /role=hub redline guard active: runtime\/gateway\/turn\/exec\/workspace\/peer disabled/,
  );
  assert.equal(existsSync(join(hubData, "gateway.lock")), false);
  assert.equal(existsSync(join(hubData, "state.json")), false);
  assert.equal(existsSync(join(hubData, "agents")), false);
  assert.equal(existsSync(join(hubData, "gateway-state.json")), false);

  // T-HUB-2: admin invite + signed attach validation.
  const invite = (body, token = HUB_ADMIN_TOKEN) =>
    fetchJson(base, "/api/hub/v1/invite", { method: "POST", token, body });
  assert.equal((await invite({ orgId: "org-p1" }, "wrong-token")).status, 401);
  assert.equal((await invite({ orgId: "org-p1" }, null)).status, 401);
  const inviteA = await invite({
    orgId: "org-p1",
    inviteId: "inv-a",
    code: "invite-code-a-123",
    ttlMs: 60_000,
  });
  assert.equal(inviteA.status, 200, JSON.stringify(inviteA.data));
  assert.equal(inviteA.data.invite.inviteId, "inv-a");
  assert.equal(inviteA.data.invite.code, "invite-code-a-123");
  assert.equal(inviteA.data.invite.hubEndpoint, base);
  assert.equal((await invite({ orgId: "other-org" })).status, 403);
  assert.equal((await invite({ orgId: "org-p1", inviteId: "inv-a", code: "invite-code-a-123" })).status, 409);
  assert.equal((await invite({ orgId: "org-p1", expiresAt: Date.now() - 1000 })).status, 400);
  const pinnedInvite = await invite({
    orgId: "org-p1",
    inviteId: "inv-pinned",
    code: "invite-code-pinned",
    ttlMs: 60_000,
    certFingerprint: "fingerprint-pinned",
    serverName: "edge-pinned.p1.test",
  });
  assert.equal(pinnedInvite.status, 200, JSON.stringify(pinnedInvite.data));
  assert.equal(pinnedInvite.data.invite.certFingerprint, "fingerprint-pinned");
  assert.equal(pinnedInvite.data.invite.serverName, "edge-pinned.p1.test");
  for (const [inviteId, code] of [
    ["inv-conflict", "invite-code-conflict"],
    ["inv-dup", "invite-code-dup"],
  ]) {
    const res = await invite({ orgId: "org-p1", inviteId, code, ttlMs: 60_000 });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  }
  const shortInvite = await invite({
    orgId: "org-p1",
    inviteId: "inv-short",
    code: "invite-code-short",
    ttlMs: 20,
  });
  assert.equal(shortInvite.status, 200);
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));

  const hostA = createIdentity("host", { name: "edge-pinned" });
  const hostB = createIdentity("host", { name: "edge-conflict" });
  const hostC = createIdentity("host", { name: "edge-restart" });
  const attach = (identity, body) =>
    signedCall(base, "/api/hub/v1/attach", {
      identity,
      body: {
        orgId: "org-p1",
        hostId: identity.id,
        publicKey: identity.publicKey,
        ...body,
      },
    });
  const missingSig = await fetchJson(base, "/api/hub/v1/attach", {
    method: "POST",
    body: { orgId: "org-p1" },
  });
  assert.equal(missingSig.status, 401);
  assert.equal(missingSig.data.code, "signed_request_required");
  const badSig = await signedCall(base, "/api/hub/v1/attach", {
    identity: hostB,
    body: {
      orgId: "org-p1",
      hostId: hostA.id,
      publicKey: hostA.publicKey,
      inviteId: "inv-pinned",
      code: "invite-code-pinned",
      certFingerprint: "fingerprint-pinned",
      serverName: "edge-pinned.p1.test",
    },
  });
  assert.equal(badSig.status, 401);
  assert.equal(badSig.data.code, "invalid_hub_signature");
  const wrongCert = await attach(hostA, {
    inviteId: "inv-pinned",
    code: "invite-code-pinned",
    certFingerprint: "fingerprint-wrong",
    serverName: "edge-pinned.p1.test",
    mode: "S",
  });
  assert.equal(wrongCert.status, 403, JSON.stringify(wrongCert.data));
  assert.equal(wrongCert.data.code, "cert_fingerprint_mismatch");
  const wrongInvite = await attach(hostA, {
    inviteId: "inv-pinned",
    code: "wrong-code-123",
    certFingerprint: "fingerprint-pinned",
    serverName: "edge-pinned.p1.test",
    mode: "S",
  });
  assert.equal(wrongInvite.status, 403);
  assert.equal(wrongInvite.data.code, "invite_invalid");
  const attached = await attach(hostA, {
    inviteId: "inv-pinned",
    code: "invite-code-pinned",
    certFingerprint: "fingerprint-pinned",
    serverName: "edge-pinned.p1.test",
    mode: "S",
    endpoint: "http://127.0.0.1:18101",
  });
  assert.equal(attached.status, 200, JSON.stringify(attached.data));
  assert.equal(attached.data.ok, true);
  assert.equal(attached.data.host.hostId, hostA.id);
  assert.equal(attached.data.host.serverName, "edge-pinned.p1.test");
  assert.equal(attached.data.config.hubId, "hub-p1-test");
  assert.equal(attached.data.config.epoch, 1);
  assert.equal(attached.data.modeS.homeserver, "http://127.0.0.1:9");
  assert.equal(attached.data.modeS.serverName, "hub.p1.test");
  assert.equal(attached.data.uplink.endpoint, base);
  assert.equal(verifyHubHead(attached.data.hub.publicKey, attached.data.hub.hubHead), true);
  const reusedInvite = await attach(hostB, {
    inviteId: "inv-pinned",
    code: "invite-code-pinned",
    certFingerprint: "fingerprint-pinned",
    serverName: "edge-pinned.p1.test",
    mode: "S",
  });
  assert.equal(reusedInvite.status, 409);
  assert.equal(reusedInvite.data.code, "invite_used");
  const pinnedMismatchServer = await attach(hostB, {
    inviteId: "inv-conflict",
    code: "invite-code-conflict",
    certFingerprint: "fingerprint-b",
    serverName: "edge-b.p1.test",
    mode: "S",
  });
  assert.equal(pinnedMismatchServer.status, 200, JSON.stringify(pinnedMismatchServer.data));
  assert.equal(pinnedMismatchServer.data.host.serverName, "edge-b.p1.test");
  const conflictHost = createIdentity("host", { name: "edge-conflict-2" });
  const conflictInvite = await invite({
    orgId: "org-p1",
    inviteId: "inv-conflict-2",
    code: "invite-code-conflict-2",
    ttlMs: 60_000,
  });
  assert.equal(conflictInvite.status, 200);
  const serverConflict = await attach(conflictHost, {
    inviteId: "inv-conflict-2",
    code: "invite-code-conflict-2",
    certFingerprint: "fingerprint-c2",
    serverName: " EDGE-B.P1.TEST. ",
    mode: "S",
  });
  assert.equal(serverConflict.status, 409);
  assert.equal(serverConflict.data.code, "server_name_conflict");
  const duplicateHost = await attach(hostA, {
    inviteId: "inv-dup",
    code: "invite-code-dup",
    certFingerprint: "fingerprint-pinned",
    serverName: "edge-pinned.p1.test",
    mode: "S",
  });
  assert.equal(duplicateHost.status, 409);
  assert.equal(duplicateHost.data.code, "host_already_attached");
  const expiredAttach = await attach(hostC, {
    inviteId: "inv-short",
    code: "invite-code-short",
    certFingerprint: "fingerprint-c",
    serverName: "edge-expired.p1.test",
    mode: "S",
  });
  assert.equal(expiredAttach.status, 403);
  assert.equal(expiredAttach.data.code, "invite_expired");

  // Signed requests bind the host header and publicKey-derived hostId.
  const spoofInvite1 = await invite({
    orgId: "org-p1",
    inviteId: "inv-spoof-1",
    code: "invite-code-spoof-1",
    ttlMs: 60_000,
  });
  assert.equal(spoofInvite1.status, 200);
  const spoofIdentity = createIdentity("host", { name: "edge-spoof-header" });
  const spoofBody = JSON.stringify({
    orgId: "org-p1",
    hostId: "spoofed-host-id",
    publicKey: spoofIdentity.publicKey,
    inviteId: "inv-spoof-1",
    code: "invite-code-spoof-1",
    certFingerprint: "fingerprint-spoof",
    serverName: "edge-spoof-header.p1.test",
    mode: "S",
  });
  const spoofHeaders = {
    ...hubSignedHeaders({
      identity: spoofIdentity,
      method: "POST",
      path: "/api/hub/v1/attach",
      bodyText: spoofBody,
    }),
    "Content-Type": "application/json",
    "X-AgentIM-Host": "spoofed-host-id",
  };
  const headerSpoofRes = await fetch(base + "/api/hub/v1/attach", {
    method: "POST",
    headers: spoofHeaders,
    body: spoofBody,
  });
  assert.equal(headerSpoofRes.status, 401);
  assert.equal((await headerSpoofRes.json()).code, "invalid_hub_signature");
  const spoofInvite2 = await invite({
    orgId: "org-p1",
    inviteId: "inv-spoof-2",
    code: "invite-code-spoof-2",
    ttlMs: 60_000,
  });
  assert.equal(spoofInvite2.status, 200);
  const spoofDerivedIdentity = createIdentity("host", { name: "edge-spoof-derived" });
  const spoofDerivedBody = JSON.stringify({
    orgId: "org-p1",
    hostId: "spoofed-host-id",
    publicKey: spoofDerivedIdentity.publicKey,
    inviteId: "inv-spoof-2",
    code: "invite-code-spoof-2",
    certFingerprint: "fingerprint-spoof-derived",
    serverName: "edge-spoof-derived.p1.test",
    mode: "S",
  });
  const spoofTs = String(Date.now());
  const spoofNonce = "a1b2c3d4e5f60708";
  const spoofSig = signText(
    spoofDerivedIdentity.privateKey,
    hubRequestSignature(
      "POST",
      "/api/hub/v1/attach",
      spoofTs,
      spoofNonce,
      spoofDerivedBody,
      "spoofed-host-id",
    ),
  );
  const derivedSpoofRes = await fetch(base + "/api/hub/v1/attach", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AgentIM-Host": "spoofed-host-id",
      "X-AgentIM-Ts": spoofTs,
      "X-AgentIM-Nonce": spoofNonce,
      "X-AgentIM-Sig": spoofSig,
    },
    body: spoofDerivedBody,
  });
  assert.equal(derivedSpoofRes.status, 403);
  assert.equal((await derivedSpoofRes.json()).code, "host_id_mismatch");
  const missingHostInvite = await invite({
    orgId: "org-p1",
    inviteId: "inv-missing-host",
    code: "invite-code-missing-host",
    ttlMs: 60_000,
  });
  assert.equal(missingHostInvite.status, 200);
  const missingHostIdentity = createIdentity("host", { name: "edge-missing-host" });
  const missingHostBody = JSON.stringify({
    orgId: "org-p1",
    publicKey: missingHostIdentity.publicKey,
    inviteId: "inv-missing-host",
    code: "invite-code-missing-host",
    certFingerprint: "fingerprint-missing-host",
    serverName: "edge-missing-host.p1.test",
    mode: "S",
  });
  const missingHostHeaders = {
    ...hubSignedHeaders({
      identity: missingHostIdentity,
      method: "POST",
      path: "/api/hub/v1/attach",
      bodyText: missingHostBody,
    }),
    "Content-Type": "application/json",
  };
  const missingHostRes = await fetch(base + "/api/hub/v1/attach", {
    method: "POST",
    headers: missingHostHeaders,
    body: missingHostBody,
  });
  assert.equal(missingHostRes.status, 400);
  assert.equal((await missingHostRes.json()).code, "invalid_request");

  // Signed push/pull/heartbeat skeleton with idempotency and rollback detection.
  const pushBody1 = {
    orgId: "org-p1",
    stream: "ledger",
    events: [
      { id: "evt-1", type: "demo", secret: "payload-secret-one" },
      { id: "evt-2", type: "demo", secret: "payload-secret-two" },
    ],
  };
  const push1 = await signedCall(base, "/api/hub/v1/push", { identity: hostA, body: pushBody1 });
  assert.equal(push1.status, 200, JSON.stringify(push1.data));
  assert.deepEqual(push1.data.accepted, ["evt-1", "evt-2"]);
  assert.deepEqual(push1.data.duplicates, []);
  assert.equal(push1.data.cursor, 2);
  assert.equal(push1.data.hubHead.hubSeq, 2);
  assert.equal(verifyHubHead(info.data.publicKey, push1.data.hubHead), true);
  const pushDup = await signedCall(base, "/api/hub/v1/push", { identity: hostA, body: pushBody1 });
  assert.equal(pushDup.status, 200);
  assert.deepEqual(pushDup.data.accepted, []);
  assert.deepEqual(pushDup.data.duplicates, ["evt-1", "evt-2"]);
  assert.equal(pushDup.data.cursor, 2);
  const pull1 = await signedCall(base, "/api/hub/v1/pull", {
    identity: hostA,
    body: { orgId: "org-p1", sinceHubSeq: 0 },
  });
  assert.equal(pull1.status, 200, JSON.stringify(pull1.data));
  assert.equal(pull1.data.events.length, 2);
  assert.equal(pull1.data.events[0].id, "evt-1");
  assert.equal(pull1.data.events[0].payload.secret, "payload-secret-one");
  assert.equal(pull1.data.cursor, 2);
  assert.equal(pull1.data.hubHead.headHash, push1.data.hubHead.headHash);
  const pullKnown = await signedCall(base, "/api/hub/v1/pull", {
    identity: hostA,
    body: { orgId: "org-p1", knownHead: push1.data.hubHead },
  });
  assert.equal(pullKnown.status, 200);
  assert.equal(pullKnown.data.events.length, 0);
  const pullBadHead = await signedCall(base, "/api/hub/v1/pull", {
    identity: hostA,
    body: {
      orgId: "org-p1",
      knownHead: { ...push1.data.hubHead, headHash: "0".repeat(64) },
    },
  });
  assert.equal(pullBadHead.status, 409);
  assert.equal(pullBadHead.data.code, "hub_head_mismatch");
  const pullAhead = await signedCall(base, "/api/hub/v1/pull", {
    identity: hostA,
    body: { orgId: "org-p1", sinceHubSeq: 99 },
  });
  assert.equal(pullAhead.status, 409);
  assert.equal(pullAhead.data.code, "hub_head_mismatch");
  const unsignedPush = await fetchJson(base, "/api/hub/v1/push", {
    method: "POST",
    body: pushBody1,
  });
  assert.equal(unsignedPush.status, 401);
  assert.equal(unsignedPush.data.code, "signed_request_required");
  const unattachedPush = await signedCall(base, "/api/hub/v1/push", {
    identity: createIdentity("host", { name: "unattached" }),
    body: { orgId: "org-p1", stream: "ledger", events: [{ id: "evt-x" }] },
  });
  assert.equal(unattachedPush.status, 403);
  assert.equal(unattachedPush.data.code, "host_not_attached");
  const heartbeat = await signedCall(base, "/api/hub/v1/heartbeat", {
    identity: hostA,
    body: { orgId: "org-p1" },
  });
  assert.equal(heartbeat.status, 200, JSON.stringify(heartbeat.data));
  assert.equal(heartbeat.data.ok, true);
  const presence = await fetchJson(base, "/api/hub/v1/presence?orgId=org-p1");
  assert.equal(presence.status, 200);
  const hostPresence = presence.data.hosts.find((row) => row.hostId === hostA.id);
  assert.ok(hostPresence);
  assert.equal(hostPresence.online, true);
  assert.equal(hostPresence.serverName, "edge-pinned.p1.test");
  assert.equal(Object.hasOwn(hostPresence, "publicKey"), false);

  // Replay of the exact same signed request (same nonce) is rejected.
  const replayIdentity = createIdentity("host", { name: "edge-replay" });
  const replayInvite = await invite({
    orgId: "org-p1",
    inviteId: "inv-replay",
    code: "invite-code-replay",
    ttlMs: 60_000,
  });
  assert.equal(replayInvite.status, 200);
  const replayBody = JSON.stringify({
    orgId: "org-p1",
    hostId: replayIdentity.id,
    publicKey: replayIdentity.publicKey,
    inviteId: "inv-replay",
    code: "invite-code-replay",
    certFingerprint: "fingerprint-replay",
    serverName: "edge-replay.p1.test",
    mode: "S",
  });
  const replayPath = "/api/hub/v1/attach";
  const replayHeaders = {
    ...hubSignedHeaders({
      identity: replayIdentity,
      method: "POST",
      path: replayPath,
      bodyText: replayBody,
    }),
    "Content-Type": "application/json",
  };
  const replayFirst = await fetch(base + replayPath, {
    method: "POST",
    headers: replayHeaders,
    body: replayBody,
  });
  assert.equal(replayFirst.status, 200, await replayFirst.text());
  const replaySecond = await fetch(base + replayPath, {
    method: "POST",
    headers: replayHeaders,
    body: replayBody,
  });
  assert.equal(replaySecond.status, 401);
  assert.equal((await replaySecond.json()).code, "replayed_hub_request");

  // Hub restart keeps identity/state/head and attached-host/invite status.
  await stopApp(app.child);
  cleanup.splice(cleanup.indexOf(app.child), 1);
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  app = await startHub();
  const infoAfter = await fetchJson(base, "/api/hub/v1/info");
  assert.equal(infoAfter.status, 200);
  assert.equal(infoAfter.data.hubId, "hub-p1-test");
  assert.equal(infoAfter.data.publicKey, info.data.publicKey);
  assert.equal(infoAfter.data.hubHead.hubSeq, 2);
  assert.equal(infoAfter.data.hubHead.headHash, push1.data.hubHead.headHash);
  assert.equal(verifyHubHead(infoAfter.data.publicKey, infoAfter.data.hubHead), true);
  const reuseAfterRestart = await attach(hostC, {
    inviteId: "inv-pinned",
    code: "invite-code-pinned",
    certFingerprint: "fingerprint-pinned",
    serverName: "edge-pinned.p1.test",
    mode: "S",
  });
  assert.equal(reuseAfterRestart.status, 409);
  assert.equal(reuseAfterRestart.data.code, "invite_used");
  const restartInvite = await invite({
    orgId: "org-p1",
    inviteId: "inv-restart",
    code: "invite-code-restart",
    ttlMs: 60_000,
  });
  assert.equal(restartInvite.status, 200);
  const conflictAfterRestart = await attach(hostC, {
    inviteId: "inv-restart",
    code: "invite-code-restart",
    certFingerprint: "fingerprint-c",
    serverName: "edge-pinned.p1.test",
    mode: "S",
  });
  assert.equal(conflictAfterRestart.status, 409);
  assert.equal(conflictAfterRestart.data.code, "server_name_conflict");
  const pushAfterRestart = await signedCall(base, "/api/hub/v1/push", {
    identity: hostA,
    body: pushBody1,
  });
  assert.equal(pushAfterRestart.status, 200);
  assert.deepEqual(pushAfterRestart.data.accepted, []);
  assert.deepEqual(pushAfterRestart.data.duplicates, ["evt-1", "evt-2"]);
  assert.equal(pushAfterRestart.data.cursor, 2);
  const pullAfterRestart = await signedCall(base, "/api/hub/v1/pull", {
    identity: hostA,
    body: { orgId: "org-p1", sinceHubSeq: 0 },
  });
  assert.equal(pullAfterRestart.status, 200);
  assert.equal(pullAfterRestart.data.events.length, 2);
  const presenceAfterRestart = await fetchJson(base, "/api/hub/v1/presence?orgId=org-p1");
  assert.equal(presenceAfterRestart.status, 200);
  assert.ok(presenceAfterRestart.data.hosts.some((row) => row.hostId === hostA.id));

  // Audit/logs: required hub events exist and no secret/code/payload leaks.
  const finalAudit = readJsonLines(hubAuditPath);
  const kinds = new Set(finalAudit.map((entry) => entry.kind));
  for (const kind of [
    "hub_started",
    "hub_redline_denied",
    "hub_invite",
    "hub_attach",
    "hub_attach_denied",
    "hub_relay_push",
    "hub_relay_pull",
    "hub_heartbeat",
    "hub_relay_denied",
  ]) {
    assert.ok(kinds.has(kind), `missing audit kind ${kind}`);
  }
  assert.ok(
    finalAudit.some(
      (entry) => entry.kind === "hub_attach_denied" && entry.code === "cert_fingerprint_mismatch",
    ),
  );
  const auditText = JSON.stringify(finalAudit);
  const hubLogText = app.logs();
  const secrets = [
    HUB_ADMIN_TOKEN,
    "invite-code-a-123",
    "invite-code-pinned",
    "invite-code-conflict",
    "invite-code-dup",
    "invite-code-short",
    "invite-code-replay",
    "invite-code-restart",
    "invite-code-spoof-1",
    "invite-code-spoof-2",
    "invite-code-missing-host",
    "payload-secret-one",
    "payload-secret-two",
  ];
  for (const secret of secrets) {
    assert.equal(auditText.includes(secret), false, `audit leaked ${secret}`);
    assert.equal(hubLogText.includes(secret), false, `logs leaked ${secret}`);
  }
  assert.equal(auditText.includes("PRIVATE KEY"), false);
  assert.equal(hubLogText.includes("PRIVATE KEY"), false);
});

test("hub role P1 mode S: isolated hub + edge share hub homeserver for messages/media", async (t) => {
  const matrix = await startFakeMatrix();
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-s-"));
  const edgeData = mkdtempSync(join(tmpdir(), "agentim-edge-s-"));
  const cleanup = [];
  t.after(async () => {
    for (const child of cleanup) await stopApp(child);
    matrix.server.closeAllConnections?.();
    await new Promise((resolveClose) => matrix.server.close(resolveClose));
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeData, { recursive: true, force: true });
  });
  let hubPort = await freePort();
  let hubBase = `http://127.0.0.1:${hubPort}`;
  const homeserver = `http://127.0.0.1:${matrix.port}`;
  const startHub = async () => {
    const hubApp = spawnApp(hubData, hubPort, {
      AGENT_IM_ROLE: "hub",
      AGENT_IM_HUB_ID: "hub-s",
      AGENT_IM_ORG_ID: "org-s",
      AGENT_IM_HUB_SERVER_NAME: "localhost",
      AGENT_IM_HUB_ENDPOINT: hubBase,
      AGENT_IM_HUB_HOMESERVER: homeserver,
      AGENT_IM_HUB_CERT_FINGERPRINT: "hub-cert-s",
    });
    cleanup.push(hubApp.child);
    await waitHealth(hubBase, hubApp);
    return hubApp;
  };
  let hubApp = await startHub();
  const info = await fetchJson(hubBase, "/api/hub/v1/info");
  assert.equal(info.status, 200);
  assert.equal(info.data.homeserver, homeserver);
  assert.equal(info.data.capabilities.modeS, true);
  const inviteRes = await fetchJson(hubBase, "/api/hub/v1/invite", {
    method: "POST",
    body: { orgId: "org-s", inviteId: "inv-s", code: "invite-code-mode-s", ttlMs: 60_000 },
  });
  assert.equal(inviteRes.status, 200, JSON.stringify(inviteRes.data));
  const edgeHost = createIdentity("host", { name: "edge-s" });
  const attachRes = await signedCall(hubBase, "/api/hub/v1/attach", {
    identity: edgeHost,
    body: {
      orgId: "org-s",
      hostId: edgeHost.id,
      publicKey: edgeHost.publicKey,
      inviteId: "inv-s",
      code: "invite-code-mode-s",
      certFingerprint: "edge-cert-s",
      serverName: "edge-s.localhost",
      mode: "S",
      endpoint: `http://127.0.0.1:${await freePort()}`,
    },
  });
  assert.equal(attachRes.status, 200, JSON.stringify(attachRes.data));
  assert.equal(attachRes.data.modeS.homeserver, homeserver);
  assert.equal(attachRes.data.modeS.serverName, "localhost");

  // Edge uses the hub's shared homeserver (mock Tuwunel) with no local
  // homeserver process; messages and media flow through that shared server.
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(edgeData, dir), { recursive: true });
  }
  const agents = [agentRecord("alpha")];
  agents[0].agentHome = join(edgeData, "agents", "alpha");
  mkdirSync(agents[0].agentHome, { recursive: true });
  const rooms = [roomRecord(ROOM_A, { name: "Mode S Room", memberIds: [ADMIN, ALPHA] })];
  writeFileSync(
    join(edgeData, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      homeserver: attachRes.data.modeS.homeserver,
      serverName: attachRes.data.modeS.serverName,
      human: {
        id: ADMIN,
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "token-admin",
      },
      agents,
      rooms,
    }),
  );
  const tokenStore = new AgentTokenStore(join(edgeData, "agent-tokens.json"));
  const alphaFull = tokenStore.create(agents[0], {
    name: "edge-s-full",
    scopes: ["agent:read", "agent:send"],
  }).token;
  for (const room of rooms) matrix.seedRoom(room.id, room.memberIds, room.name);
  const edgePort = await freePort();
  const edgeBase = `http://127.0.0.1:${edgePort}`;
  const edgeApp = spawnApp(edgeData, edgePort, {
    AGENT_IM_ROLE: "edge",
    AGENT_IM_HUB_ENDPOINT: hubBase,
  });
  cleanup.push(edgeApp.child);
  await waitHealth(edgeBase, edgeApp);
  assert.match(edgeApp.logs(), /\[app\] role=edge/);

  // Send through edge -> shared hub homeserver -> Matrix event.
  const humanSend = await fetchJson(edgeBase, `/api/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
    method: "POST",
    body: { text: "mode S hello through hub homeserver" },
  });
  assert.equal(humanSend.status, 200, humanSend.text);
  assert.ok(
    matrix
      .roomEvents(ROOM_A)
      .some(
        (event) =>
          event.type === "m.room.message" && event.content?.body === "mode S hello through hub homeserver",
      ),
  );
  // Edge receives the shared homeserver message into its agent API projection.
  const received = await waitFor(
    async () => {
      const res = await fetchJson(edgeBase, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
        token: alphaFull,
      });
      if (res.status !== 200) return null;
      return res.data.messages.find((msg) => msg.text === "mode S hello through hub homeserver") ?? null;
    },
    "edge receives shared-homeserver message",
    10_000,
  );
  assert.ok(received);
  const uploadRes = await fetchJson(edgeBase, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/media`, {
    method: "POST",
    token: alphaFull,
    body: {
      filename: "mode-s.txt",
      contentType: "text/plain",
      data: Buffer.from("mode-s-media-bytes").toString("base64"),
      text: "mode S media caption",
    },
  });
  assert.equal(uploadRes.status, 201, uploadRes.text);
  assert.equal(matrix.mediaUploads() >= 1, true);
  assert.deepEqual(matrix.mediaBody(uploadRes.data.url), Buffer.from("mode-s-media-bytes"));
  const downloadRes = await fetch(
    `${edgeBase}/api/agent/v1/media?uri=${encodeURIComponent(uploadRes.data.url)}`,
    { headers: { Authorization: `Bearer ${alphaFull}` } },
  );
  assert.equal(downloadRes.status, 200);
  assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), Buffer.from("mode-s-media-bytes"));

  // Hub restart keeps hub identity/state; edge communication keeps working.
  const hubInfoBefore = await fetchJson(hubBase, "/api/hub/v1/info");
  await stopApp(hubApp.child);
  cleanup.splice(cleanup.indexOf(hubApp.child), 1);
  hubPort = await freePort();
  hubBase = `http://127.0.0.1:${hubPort}`;
  hubApp = await startHub();
  const hubInfoAfter = await fetchJson(hubBase, "/api/hub/v1/info");
  assert.equal(hubInfoAfter.status, 200);
  assert.equal(hubInfoAfter.data.hubId, "hub-s");
  assert.equal(hubInfoAfter.data.publicKey, hubInfoBefore.data.publicKey);
  assert.equal(hubInfoAfter.data.hubHead.headHash, hubInfoBefore.data.hubHead.headHash);
  assert.equal(verifyHubHead(hubInfoAfter.data.publicKey, hubInfoAfter.data.hubHead), true);
  const presence = await fetchJson(hubBase, "/api/hub/v1/presence?orgId=org-s");
  assert.equal(presence.status, 200);
  assert.ok(presence.data.hosts.some((host) => host.hostId === edgeHost.id));
  const humanSend2 = await fetchJson(edgeBase, `/api/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
    method: "POST",
    body: { text: "mode S after hub restart" },
  });
  assert.equal(humanSend2.status, 200, humanSend2.text);
  await waitFor(
    async () => {
      const res = await fetchJson(edgeBase, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
        token: alphaFull,
      });
      return res.status === 200 && res.data.messages.some((msg) => msg.text === "mode S after hub restart");
    },
    "edge receives message after hub restart",
    10_000,
  );
  const finalAudit = JSON.stringify(readJsonLines(join(hubData, "audit.jsonl")));
  assert.equal(finalAudit.includes("invite-code-mode-s"), false);
  assert.equal(finalAudit.includes("edge-cert-s"), false);
  assert.equal(finalAudit.includes("PRIVATE KEY"), false);
  const hubLogs = hubApp.logs();
  assert.equal(hubLogs.includes("invite-code-mode-s"), false);
  assert.equal(hubLogs.includes("PRIVATE KEY"), false);
  assert.equal(existsSync(join(hubData, "agents")), false);
  assert.equal(existsSync(join(hubData, "gateway.lock")), false);
});

test("hub role P1 T-HUB-3: isolated Tuwunel mode S, control-hub restart, edge outbox retry and dedupe", async (t) => {
  const tuwunel = await startIsolatedTuwunel({ serverName: "localhost" });
  if (!tuwunel) {
    t.skip("Tuwunel unavailable (set AGENT_IM_TUWUNEL_BIN or provide WSL agentim Tuwunel)");
    return;
  }
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-tuw-"));
  const edgeData = mkdtempSync(join(tmpdir(), "agentim-edge-tuw-"));
  const cleanup = [];
  t.after(async () => {
    for (const child of cleanup) await stopApp(child);
    await tuwunel.cleanup();
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeData, { recursive: true, force: true });
  });

  const adminApi = createMatrixAdmin({
    homeserver: tuwunel.base,
    registrationToken: tuwunel.registrationToken,
  });
  const adminSession = await adminApi.registerOrLogin({
    username: "admin",
    password: "admin-mode-s-pass-1",
    displayName: "Admin",
  });
  const alphaSession = await adminApi.registerOrLogin({
    username: "alpha",
    password: "alpha-mode-s-pass-1",
    displayName: "Alpha",
  });
  assert.equal(adminSession.userId, ADMIN);
  assert.equal(alphaSession.userId, ALPHA);
  const createRoomRes = await fetch(`${tuwunel.base}/_matrix/client/v3/createRoom`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${adminSession.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Mode S Tuwunel", invite: [ALPHA] }),
  });
  const createRoomText = await createRoomRes.text();
  assert.equal(createRoomRes.status, 200, createRoomText);
  const { room_id: tuwRoomId } = JSON.parse(createRoomText);
  assert.ok(tuwRoomId);
  const joinRes = await fetch(`${tuwunel.base}/_matrix/client/v3/join/${encodeURIComponent(tuwRoomId)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${alphaSession.accessToken}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  const joinText = await joinRes.text();
  assert.equal(joinRes.status, 200, joinText);

  let hubPort = await freePort();
  let hubBase = `http://127.0.0.1:${hubPort}`;
  const startHub = async () => {
    const app = spawnApp(hubData, hubPort, {
      AGENT_IM_ROLE: "hub",
      AGENT_IM_HUB_ID: "hub-tuw",
      AGENT_IM_ORG_ID: "org-tuw",
      AGENT_IM_HUB_SERVER_NAME: "localhost",
      AGENT_IM_HUB_ENDPOINT: hubBase,
      AGENT_IM_HUB_HOMESERVER: tuwunel.base,
      AGENT_IM_HUB_CERT_FINGERPRINT: "hub-cert-tuw",
    });
    cleanup.push(app.child);
    await waitHealth(hubBase, app);
    return app;
  };
  let hubApp = await startHub();
  const hubInfoBefore = await fetchJson(hubBase, "/api/hub/v1/info");
  assert.equal(hubInfoBefore.status, 200);
  assert.equal(hubInfoBefore.data.homeserver, tuwunel.base);
  const inviteRes = await fetchJson(hubBase, "/api/hub/v1/invite", {
    method: "POST",
    body: { orgId: "org-tuw", inviteId: "inv-tuw", code: "invite-code-tuw-1", ttlMs: 60_000 },
  });
  assert.equal(inviteRes.status, 200, JSON.stringify(inviteRes.data));
  const edgeHost = createIdentity("host", { name: "edge-tuw" });
  const attachRes = await signedCall(hubBase, "/api/hub/v1/attach", {
    identity: edgeHost,
    body: {
      orgId: "org-tuw",
      hostId: edgeHost.id,
      publicKey: edgeHost.publicKey,
      inviteId: "inv-tuw",
      code: "invite-code-tuw-1",
      certFingerprint: "edge-cert-tuw",
      serverName: "edge-tuw.localhost",
      mode: "S",
    },
  });
  assert.equal(attachRes.status, 200, JSON.stringify(attachRes.data));
  assert.equal(attachRes.data.modeS.homeserver, tuwunel.base);
  assert.equal(attachRes.data.modeS.serverName, "localhost");

  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(edgeData, dir), { recursive: true });
  }
  const agents = [agentRecord("alpha")];
  agents[0].accessToken = alphaSession.accessToken;
  agents[0].agentHome = join(edgeData, "agents", "alpha");
  mkdirSync(agents[0].agentHome, { recursive: true });
  const rooms = [roomRecord(tuwRoomId, { name: "Mode S Tuwunel", memberIds: [ADMIN, ALPHA] })];
  writeFileSync(
    join(edgeData, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      homeserver: attachRes.data.modeS.homeserver,
      serverName: attachRes.data.modeS.serverName,
      human: {
        id: ADMIN,
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: adminSession.accessToken,
      },
      agents,
      rooms,
    }),
  );
  const tokenStore = new AgentTokenStore(join(edgeData, "agent-tokens.json"));
  const alphaFull = tokenStore.create(agents[0], {
    name: "edge-tuw-full",
    scopes: ["agent:read", "agent:send"],
  }).token;
  let edgePort = await freePort();
  let edgeBase = `http://127.0.0.1:${edgePort}`;
  let edgeLogs = "";
  const startEdge = async () => {
    const app = spawnApp(edgeData, edgePort, {
      AGENT_IM_ROLE: "edge",
      AGENT_IM_HUB_ENDPOINT: hubBase,
    });
    cleanup.push(app.child);
    await waitHealth(edgeBase, app);
    edgeLogs += app.logs();
    return app;
  };
  let edgeApp = await startEdge();
  assert.match(edgeApp.logs(), /\[app\] role=edge/);

  const agentMessages = async () => {
    const res = await fetchJson(edgeBase, `/api/agent/v1/rooms/${encodeURIComponent(tuwRoomId)}/messages`, {
      token: alphaFull,
    });
    assert.equal(res.status, 200, res.text);
    return res.data.messages;
  };
  const countText = async (text) => (await agentMessages()).filter((message) => message.text === text).length;
  const readOutboxEntries = () => {
    const dir = join(edgeData, "hub-outbox");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        const raw = JSON.parse(readFileSync(join(dir, name), "utf8"));
        return Array.isArray(raw.entries) ? raw.entries : [];
      });
  };

  const sendHuman = (text) =>
    fetchJson(edgeBase, `/api/rooms/${encodeURIComponent(tuwRoomId)}/messages`, {
      method: "POST",
      body: { text },
    });

  const normal = await sendHuman("mode S tuwenel hello");
  assert.equal(normal.status, 200, normal.text);
  assert.equal(normal.data.queued, undefined);
  assert.ok(normal.data.eventId && !String(normal.data.eventId).startsWith("$pending-"));
  await waitFor(
    async () => (await countText("mode S tuwenel hello")) === 1,
    "edge receives isolated Tuwunel message",
    15_000,
  );

  const uploadRes = await fetchJson(edgeBase, `/api/agent/v1/rooms/${encodeURIComponent(tuwRoomId)}/media`, {
    method: "POST",
    token: alphaFull,
    body: {
      filename: "mode-s-tuwunel.txt",
      contentType: "text/plain",
      data: Buffer.from("isolated-tuwunel-media").toString("base64"),
      text: "mode S Tuwunel media",
    },
  });
  assert.equal(uploadRes.status, 201, uploadRes.text);
  assert.match(uploadRes.data.url, /^mxc:\/\//);
  const downloadRes = await fetch(
    `${edgeBase}/api/agent/v1/media?uri=${encodeURIComponent(uploadRes.data.url)}`,
    { headers: { Authorization: `Bearer ${alphaFull}` } },
  );
  assert.equal(downloadRes.status, 200);
  assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), Buffer.from("isolated-tuwunel-media"));

  // Same txnId retried after a lost response must not create a duplicate.
  const adminMatrix = new MatrixClient({
    homeserver: tuwunel.base,
    userId: adminSession.userId,
    accessToken: adminSession.accessToken,
  });
  const txnA = await adminMatrix.send(tuwRoomId, {
    text: "mode S txn dedupe",
    txnId: "tuwunel-dedupe-txn-1",
  });
  const txnB = await adminMatrix.send(tuwRoomId, {
    text: "mode S txn dedupe",
    txnId: "tuwunel-dedupe-txn-1",
  });
  assert.equal(txnA.eventId, txnB.eventId);
  await waitFor(
    async () => (await countText("mode S txn dedupe")) === 1,
    "txnId dedupe appears once",
    15_000,
  );
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  assert.equal(await countText("mode S txn dedupe"), 1);

  // Control hub restart keeps identity/head; shared Tuwunel traffic continues.
  await stopApp(hubApp.child);
  cleanup.splice(cleanup.indexOf(hubApp.child), 1);
  hubPort = await freePort();
  hubBase = `http://127.0.0.1:${hubPort}`;
  hubApp = await startHub();
  const hubInfoAfter = await fetchJson(hubBase, "/api/hub/v1/info");
  assert.equal(hubInfoAfter.status, 200);
  assert.equal(hubInfoAfter.data.publicKey, hubInfoBefore.data.publicKey);
  assert.equal(hubInfoAfter.data.hubHead.headHash, hubInfoBefore.data.hubHead.headHash);
  assert.equal(verifyHubHead(hubInfoAfter.data.publicKey, hubInfoAfter.data.hubHead), true);
  const afterHubRestart = await sendHuman("mode S after control hub restart");
  assert.equal(afterHubRestart.status, 200, afterHubRestart.text);
  await waitFor(
    async () => (await countText("mode S after control hub restart")) === 1,
    "edge sends after control hub restart",
    15_000,
  );

  // Shared homeserver outage: queue locally, then recover and deliver once.
  await tuwunel.stop();
  await assert.rejects(fetch(`${tuwunel.base}/_matrix/client/versions`));
  const queued1 = await sendHuman("mode S queued during outage 1");
  assert.equal(queued1.status, 200, queued1.text);
  assert.equal(queued1.data.queued, true);
  assert.equal(queued1.data.message.pending, true);
  assert.match(queued1.data.eventId, /^\$pending-/);
  assert.ok(queued1.data.txnId);
  const queued2 = await sendHuman("mode S queued during outage 2");
  assert.equal(queued2.status, 200, queued2.text);
  assert.equal(queued2.data.queued, true);
  assert.notEqual(queued2.data.txnId, queued1.data.txnId);
  assert.match(edgeApp.logs(), /outbox queued txn=/);
  const outboxEntries = readOutboxEntries();
  assert.equal(outboxEntries.length, 2);
  assert.ok(outboxEntries.some((entry) => entry.txnId === queued1.data.txnId));
  assert.ok(outboxEntries.some((entry) => entry.txnId === queued2.data.txnId));
  const outboxText = JSON.stringify(outboxEntries);
  assert.equal(outboxText.includes(adminSession.accessToken), false);
  assert.equal(outboxText.includes(alphaSession.accessToken), false);
  assert.equal(outboxText.includes("PRIVATE KEY"), false);

  await tuwunel.start();
  await waitFor(
    async () =>
      (await countText("mode S queued during outage 1")) === 1 &&
      (await countText("mode S queued during outage 2")) === 1 &&
      readOutboxEntries().length === 0,
    "outbox retries to isolated Tuwunel without duplicates",
    25_000,
  );
  await new Promise((resolveWait) => setTimeout(resolveWait, 600));
  assert.equal(await countText("mode S queued during outage 1"), 1);
  assert.equal(await countText("mode S queued during outage 2"), 1);

  // Outbox survives an edge process restart while the homeserver is down.
  await tuwunel.stop();
  const queued3 = await sendHuman("mode S queued across edge restart");
  assert.equal(queued3.status, 200, queued3.text);
  assert.equal(queued3.data.queued, true);
  assert.equal(readOutboxEntries().length, 1);
  edgeLogs += edgeApp.logs();
  await stopApp(edgeApp.child);
  cleanup.splice(cleanup.indexOf(edgeApp.child), 1);
  await tuwunel.start();
  edgePort = await freePort();
  edgeBase = `http://127.0.0.1:${edgePort}`;
  edgeApp = await startEdge();
  await waitFor(
    async () =>
      (await countText("mode S queued across edge restart")) === 1 && readOutboxEntries().length === 0,
    "persisted outbox drains after edge restart",
    25_000,
  );
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  assert.equal(await countText("mode S queued across edge restart"), 1);
  edgeLogs += edgeApp.logs();
  const hubAuditText = JSON.stringify(readJsonLines(join(hubData, "audit.jsonl")));
  for (const token of [adminSession.accessToken, alphaSession.accessToken]) {
    assert.equal(hubAuditText.includes(token), false);
    assert.equal(hubApp.logs().includes(token), false);
    assert.equal(edgeLogs.includes(token), false);
  }
  assert.equal(edgeLogs.includes("PRIVATE KEY"), false);
  assert.equal(hubAuditText.includes("invite-code-tuw-1"), false);
  assert.equal(hubAuditText.includes("PRIVATE KEY"), false);
  assert.equal(existsSync(join(hubData, "agents")), false);
});
