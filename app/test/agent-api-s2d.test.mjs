import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentTokenStore } from "../agent-tokens.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const ALPHA = "@alpha:localhost";
const BETA = "@beta:localhost";
const ROOM_A = "!room-a:localhost";
const ROOM_B = "!room-b:localhost";
const T0 = "2026-12-19T09:00:00.000Z";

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
      if (JSON.stringify(ev.content ?? "").includes("slow-race-reaction")) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
      }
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
      const sendText = String(body?.body ?? body?.text ?? "");
      if (sendText.includes("slow-race-send")) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
      }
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
      const uploadName = String(url.searchParams.get("filename") ?? "");
      if (uploadName.includes("slow-idem")) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
      }
      if (uploadName.includes("slow-race")) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 400));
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

async function api(base, path, { method = "GET", token, body, headers = {} } = {}) {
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

function taskRecord(id, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    description: "",
    owner: null,
    roomId: null,
    workspaceId: null,
    workspaceMode: "rw",
    claimEpoch: 0,
    dueAt: null,
    intervalMinutes: 0,
    cron: null,
    timezone: null,
    maxRetries: 2,
    retryCount: 0,
    retryBackoffMinutes: 5,
    needsAttention: false,
    blockedReason: null,
    priority: 0,
    dependsOn: [],
    assignee: null,
    claim: null,
    parentId: null,
    goalId: null,
    depth: 0,
    acceptance: "",
    artifactIds: [],
    kind: "task",
    verifiedAt: null,
    verifiedBy: null,
    verification: null,
    archivedAt: null,
    roomProvisioned: null,
    decompositionKeys: [],
    verificationFailures: [],
    verificationHistory: [],
    checkpoints: [],
    verificationFailed: false,
    status: "pending",
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("external S2d: lease gate, persistent idempotency, stale/restart/switch and CLI/MCP completions", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-s2d-api-"));
  let port = await freePort();
  let base = `http://127.0.0.1:${port}`;
  let app = null;
  t.after(async () => {
    await stopApp(app?.child);
    matrix.server.closeAllConnections?.();
    await new Promise((resolveClose) => matrix.server.close(resolveClose));
    rmSync(dataDir, { recursive: true, force: true });
  });
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
  const agents = [
    agentRecord("alpha"),
    agentRecord("beta"),
    agentRecord("gatewaybot", { driver: "gateway" }),
  ];
  for (const agent of agents) {
    agent.agentHome = join(dataDir, "agents", agent.username);
    mkdirSync(agent.agentHome, { recursive: true });
  }
  const rooms = [
    roomRecord(ROOM_A, { name: "Room A", memberIds: [ADMIN, ALPHA, BETA] }),
    roomRecord(ROOM_B, { name: "Room B", memberIds: [ADMIN, BETA] }),
  ];
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      homeserver: `http://127.0.0.1:${matrix.port}`,
      serverName: "localhost",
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
  writeFileSync(
    join(dataDir, "tasks.json"),
    JSON.stringify(
      {
        version: 1,
        tasks: [
          taskRecord("task-owner", {
            owner: ALPHA,
            roomId: ROOM_A,
            status: "pending",
            updatedAt: "2026-12-20T10:00:00.000Z",
          }),
        ],
      },
      null,
      2,
    ),
  );
  const tokenStore = new AgentTokenStore(join(dataDir, "agent-tokens.json"));
  const alphaFull = tokenStore.create(agents[0], {
    name: "alpha-full",
    scopes: ["agent:read", "agent:send"],
  }).token;
  const alphaRead = tokenStore.create(agents[0], { name: "alpha-read", scopes: ["agent:read"] }).token;
  const alphaSendOnly = tokenStore.create(agents[0], {
    name: "alpha-send",
    scopes: ["agent:send"],
  }).token;
  const gatewayToken = tokenStore.create(agents[2], {
    name: "gateway-full",
    scopes: ["agent:read", "agent:send"],
  }).token;
  for (const room of rooms) matrix.seedRoom(room.id, room.memberIds, room.name);
  const startApp = async () => {
    app = spawnApp(dataDir, port, {
      AGENT_IM_AGENT_API_READ_RPM: "1000",
      AGENT_IM_AGENT_API_WRITE_RPM: "1000",
      AGENT_IM_EXTERNAL_STALE_MS: "1200",
    });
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
  };
  await startApp();
  const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
  const sendHuman = async (text) => {
    const res = await api(base, `/api/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
      method: "POST",
      body: { text },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data.eventId;
  };
  const waitInbox = (token, after = null) => {
    const suffix = after ? `&after=${encodeURIComponent(after)}` : "";
    return api(base, `/api/agent/v1/wait?timeout=0${suffix}`, { token });
  };
  const leasePost = (token, body, path = "/api/agent/v1/lease") =>
    api(base, path, { method: "POST", token, body });
  const leaseDelete = (token, body) => api(base, "/api/agent/v1/lease", { method: "DELETE", token, body });
  const send = (token, headers = {}, body = { text: "hello" }, roomId = ROOM_A) =>
    api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      token,
      body,
      headers,
    });
  const upload = (token, headers = {}, body = {}) =>
    api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/media`, {
      method: "POST",
      token,
      body: {
        filename: "a.png",
        contentType: "image/png",
        data: Buffer.from("PNG-BYTES").toString("base64"),
        ...body,
      },
      headers,
    });
  const ack = (token, eventId, status, headers = {}) =>
    api(base, `/api/agent/v1/inbox/${encodeURIComponent(eventId)}/ack`, {
      method: "POST",
      token,
      body: { status },
      headers,
    });

  // Seed inbox records for stale/write-gate tests.
  const firstEventId = await sendHuman("@alpha lease inbox one");
  await waitFor(
    async () => {
      const res = await waitInbox(alphaFull);
      return res.data?.events?.some((evt) => evt.eventId === firstEventId) ? true : null;
    },
    "first inbox event",
    10_000,
  );

  // T-S2-14 stale flag: pending + old lastSeenAt => externalStale, recovered by request.
  await sleep(1400);
  const staleWho = await api(base, "/api/agent/v1/whoami", { token: alphaFull });
  assert.equal(staleWho.status, 200);
  assert.equal(staleWho.data.externalStale, true);
  assert.equal(staleWho.data.agent.driver, "external");
  const freshWho = await api(base, "/api/agent/v1/whoami", { token: alphaFull });
  assert.equal(freshWho.data.externalStale, false);
  assert.equal(freshWho.data.agent.driver, "external");

  // T-S2-11 lease acquire/conflict/validation.
  const badClient = await leasePost(alphaFull, { clientId: "bad client!" });
  assert.equal(badClient.status, 400);
  assert.equal(badClient.data.code, "invalid_client_id");
  const longClient = await leasePost(alphaFull, { clientId: "x".repeat(65) });
  assert.equal(longClient.status, 400);
  assert.equal(longClient.data.code, "invalid_client_id");
  for (const badTtl of [999, 300001, "1000", 1000.5]) {
    const res = await leasePost(alphaFull, { clientId: "client-a", ttlMs: badTtl });
    assert.equal(res.status, 400, `ttl ${badTtl}`);
    assert.equal(res.data.code, "invalid_ttl");
  }
  const gatewayLease = await leasePost(gatewayToken, { clientId: "client-a", ttlMs: 1000 });
  assert.equal(gatewayLease.status, 409);
  assert.equal(gatewayLease.data.code, "agent_driven_by_gateway");
  const acquiredA = await leasePost(alphaFull, { clientId: "client-a", ttlMs: 1200 });
  assert.equal(acquiredA.status, 200, JSON.stringify(acquiredA.data));
  assert.ok(acquiredA.data.leaseId.length >= 24 && acquiredA.data.leaseId.length <= 43);
  assert.equal(acquiredA.data.clientId, "client-a");
  assert.equal(acquiredA.data.ttlMs, 1200);
  assert.ok(acquiredA.data.expiresAt > Date.now());
  const leaseIdA = acquiredA.data.leaseId;
  const whoLease = await api(base, "/api/agent/v1/whoami", { token: alphaFull });
  assert.deepEqual(whoLease.data.lease, { active: true, expiresAt: acquiredA.data.expiresAt });
  assert.equal(JSON.stringify(whoLease.data).includes(leaseIdA), false);
  const conflict = await leasePost(alphaFull, { clientId: "client-b", ttlMs: 1200 });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.data));
  assert.equal(conflict.data.code, "lease_held");
  assert.equal(conflict.data.expiresAt, acquiredA.data.expiresAt);
  assert.ok(Number(conflict.headers.get("retry-after")) >= 1);
  assert.equal(JSON.stringify(conflict.data).includes(leaseIdA), false);
  assert.equal(JSON.stringify(conflict.data).includes("client-a"), false);
  // Same clientId re-acquire replaces leaseId and invalidates the old one.
  const acquiredA2 = await leasePost(alphaFull, { clientId: "client-a", ttlMs: 1000 });
  assert.equal(acquiredA2.status, 200, JSON.stringify(acquiredA2.data));
  assert.notEqual(acquiredA2.data.leaseId, leaseIdA);
  const leaseIdA2 = acquiredA2.data.leaseId;
  const renewOld = await leasePost(alphaFull, { leaseId: leaseIdA }, "/api/agent/v1/lease/renew");
  assert.equal(renewOld.status, 409);
  assert.equal(renewOld.data.code, "lease_lost");
  const releaseOld = await leaseDelete(alphaFull, { leaseId: leaseIdA });
  assert.equal(releaseOld.status, 200);
  assert.equal(releaseOld.data.released, false);
  const renewedA2 = await leasePost(alphaFull, { leaseId: leaseIdA2 }, "/api/agent/v1/lease/renew");
  assert.equal(renewedA2.status, 200, JSON.stringify(renewedA2.data));
  assert.ok(renewedA2.data.expiresAt >= acquiredA2.data.expiresAt);
  // Expiry: after TTL elapses another client can acquire; old leaseId is lost.
  await sleep(1200);
  const acquiredB = await leasePost(alphaSendOnly, { clientId: "client-b", ttlMs: 5000 });
  assert.equal(acquiredB.status, 200, JSON.stringify(acquiredB.data));
  const leaseIdB = acquiredB.data.leaseId;
  const renewExpired = await leasePost(alphaFull, { leaseId: leaseIdA2 }, "/api/agent/v1/lease/renew");
  assert.equal(renewExpired.status, 409);
  assert.equal(renewExpired.data.code, "lease_lost");

  // T-S2-13 write gates: send/media/ack require matching X-Agent-Lease; reads unaffected.
  const eventsBefore = matrix.roomEvents(ROOM_A).length;
  const sendBlocked = await send(alphaFull, {}, { text: "@alpha blocked by lease" });
  assert.equal(sendBlocked.status, 409, JSON.stringify(sendBlocked.data));
  assert.equal(sendBlocked.data.code, "lease_held");
  const sendWrong = await send(alphaFull, { "X-Agent-Lease": "wrong" }, { text: "wrong lease" });
  assert.equal(sendWrong.status, 409);
  assert.equal(sendWrong.data.code, "lease_held");
  assert.equal(
    matrix.roomEvents(ROOM_A).length,
    eventsBefore,
    `blocked send has no side effect: ${JSON.stringify(matrix.roomEvents(ROOM_A))}`,
  );
  const sendAllowed = await send(
    alphaFull,
    { "X-Agent-Lease": leaseIdB },
    { text: "@alpha allowed with lease" },
  );
  assert.equal(sendAllowed.status, 201, JSON.stringify(sendAllowed.data));
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBefore + 1);
  const uploadsBefore = matrix.mediaUploads();
  const uploadBlocked = await upload(alphaFull);
  assert.equal(uploadBlocked.status, 409, JSON.stringify(uploadBlocked.data));
  assert.equal(uploadBlocked.data.code, "lease_held");
  assert.equal(matrix.mediaUploads(), uploadsBefore, "blocked upload has no side effect");
  const uploadAllowed = await upload(alphaFull, { "X-Agent-Lease": leaseIdB });
  assert.equal(uploadAllowed.status, 201, JSON.stringify(uploadAllowed.data));
  assert.equal(matrix.mediaUploads(), uploadsBefore + 1);
  const ackBlocked = await ack(alphaFull, firstEventId, "processed");
  assert.equal(ackBlocked.status, 409, JSON.stringify(ackBlocked.data));
  assert.equal(ackBlocked.data.code, "lease_held");
  const inboxStill = await waitInbox(alphaFull);
  assert.equal(inboxStill.data.events.find((evt) => evt.eventId === firstEventId).status, "pending");
  const ackAllowed = await ack(alphaFull, firstEventId, "processed", {
    "X-Agent-Lease": leaseIdB,
  });
  assert.equal(ackAllowed.status, 200, JSON.stringify(ackAllowed.data));
  // Read endpoints unaffected while lease is held.
  for (const [path, token] of [
    ["/api/agent/v1/whoami", alphaRead],
    ["/api/agent/v1/rooms", alphaRead],
    [`/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/messages`, alphaRead],
    ["/api/agent/v1/wait?timeout=0", alphaRead],
    ["/api/agent/v1/tasks", alphaRead],
    ["/api/agent/v1/tasks/task-owner", alphaRead],
    ["/api/agent/v1/tasks/task-owner/events", alphaRead],
    ["/api/agent/v1/knowledge", alphaRead],
  ]) {
    const res = await api(base, path, { token });
    assert.equal(res.status, 200, `${path} -> ${JSON.stringify(res.data)}`);
  }
  const mediaRead = await api(base, `/api/agent/v1/media?uri=${encodeURIComponent(uploadAllowed.data.url)}`, {
    token: alphaRead,
  });
  assert.equal(mediaRead.status, 200);
  // Release is idempotent; without an active lease S1 behavior returns.
  const releasedB = await leaseDelete(alphaFull, { leaseId: leaseIdB });
  assert.equal(releasedB.status, 200);
  assert.equal(releasedB.data.released, true);
  const releasedAgain = await leaseDelete(alphaFull, { leaseId: leaseIdB });
  assert.equal(releasedAgain.status, 200);
  assert.equal(releasedAgain.data.released, false);
  const sendNoLease = await send(alphaFull, {}, { text: "S1 send without active lease", threadId: "main" });
  assert.equal(sendNoLease.status, 201, JSON.stringify(sendNoLease.data));
  const uploadNoLease = await upload(alphaFull, {}, { filename: "b.png" });
  assert.equal(uploadNoLease.status, 201, JSON.stringify(uploadNoLease.data));
  const sendScope = await send(alphaRead, {}, { text: "read token cannot send" });
  assert.equal(sendScope.status, 403);
  assert.equal(sendScope.data.code, "insufficient_scope");

  // T-S2-15 persistent idempotency results for send/media (restart below).
  const eventsBeforeIdem = matrix.roomEvents(ROOM_A).length;
  const sendKey1 = await send(
    alphaFull,
    { "Idempotency-Key": "send-key-1" },
    { text: "@alpha idempotent send body-zqx" },
  );
  assert.equal(sendKey1.status, 201, JSON.stringify(sendKey1.data));
  const sendKeyReplay = await send(
    alphaFull,
    { "Idempotency-Key": "send-key-1" },
    { text: "@alpha idempotent send body-zqx" },
  );
  assert.equal(sendKeyReplay.status, 200, JSON.stringify(sendKeyReplay.data));
  assert.equal(sendKeyReplay.data.eventId, sendKey1.data.eventId);
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBeforeIdem + 1);
  const mediaBytes1 = Buffer.from("PNG-MEDIA-ONE-BYTES");
  const mediaKey1 = await upload(
    alphaFull,
    { "Idempotency-Key": "media-key-1" },
    {
      filename: "m1.png",
      contentType: "image/png",
      data: mediaBytes1.toString("base64"),
      text: "@alpha idempotent media caption-qq",
    },
  );
  assert.equal(mediaKey1.status, 201, JSON.stringify(mediaKey1.data));
  const mediaUploadsAfter1 = matrix.mediaUploads();
  const mediaKeyReplay = await upload(
    alphaFull,
    { "Idempotency-Key": "media-key-1" },
    {
      filename: "m1.png",
      contentType: "image/png",
      data: mediaBytes1.toString("base64"),
      text: "@alpha idempotent media caption-qq",
    },
  );
  assert.equal(mediaKeyReplay.status, 200, JSON.stringify(mediaKeyReplay.data));
  assert.equal(mediaKeyReplay.data.eventId, mediaKey1.data.eventId);
  assert.equal(matrix.mediaUploads(), mediaUploadsAfter1);
  const mediaConflict = await upload(
    alphaFull,
    { "Idempotency-Key": "media-key-1" },
    { filename: "other.png", data: Buffer.from("DIFFERENT").toString("base64") },
  );
  assert.equal(mediaConflict.status, 409);
  assert.equal(mediaConflict.data.code, "idempotency_conflict");
  const sendSameKeyAsMedia = await send(
    alphaFull,
    { "Idempotency-Key": "media-key-1" },
    { text: "@alpha send shares raw key with media" },
  );
  assert.equal(sendSameKeyAsMedia.status, 201, JSON.stringify(sendSameKeyAsMedia.data));
  assert.notEqual(sendSameKeyAsMedia.data.eventId, mediaKey1.data.eventId);
  const idemPath = join(dataDir, "agent-api-idempotency.json");
  const idemRaw = readFileSync(idemPath, "utf8");
  const idemFile = JSON.parse(idemRaw);
  assert.ok(Array.isArray(idemFile.records));
  const sendKeyHash = createHash("sha256").update(`${ALPHA}\nsend-key-1`).digest("hex");
  const sendRecord = idemFile.records.find((row) => row.keyHash === sendKeyHash);
  assert.ok(sendRecord, "persisted send idempotency record");
  assert.equal(sendRecord.agentId, ALPHA);
  assert.equal(sendRecord.result.eventId, sendKey1.data.eventId);
  assert.ok(sendRecord.expiresAt > Date.now());
  assert.equal(idemRaw.includes("body-zqx"), false, "idempotency file must not store text");
  assert.equal(idemRaw.includes("caption-qq"), false, "idempotency file must not store text");
  assert.equal(idemRaw.includes(mediaBytes1.toString("base64")), false);
  // Same raw key for send vs media is namespaced (different hashes).
  const mediaKeyHash = createHash("sha256").update(`${ALPHA}\nmedia:media-key-1`).digest("hex");
  assert.equal(sendKeyHash === mediaKeyHash, false);
  assert.ok(idemFile.records.some((row) => row.keyHash === mediaKeyHash));

  // T-S2-14 restart: lease cleared, renew => lease_lost, re-acquire works,
  // cursor/inbox continues, idempotency replays without duplicate send.
  const leasePreRestart = await leasePost(alphaFull, { clientId: "client-c", ttlMs: 60_000 });
  assert.equal(leasePreRestart.status, 200, JSON.stringify(leasePreRestart.data));
  const waitBeforeRestart = await waitInbox(alphaFull);
  assert.equal(waitBeforeRestart.status, 200);
  const cursorBeforeRestart = waitBeforeRestart.data.nextCursor;
  await stopApp(app.child);
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  await startApp();
  const restartedWho = await api(base, "/api/agent/v1/whoami", { token: alphaFull });
  assert.equal(restartedWho.status, 200);
  assert.deepEqual(restartedWho.data.lease, { active: false, expiresAt: null });
  const renewAfterRestart = await leasePost(
    alphaFull,
    { leaseId: leasePreRestart.data.leaseId },
    "/api/agent/v1/lease/renew",
  );
  assert.equal(renewAfterRestart.status, 409);
  assert.equal(renewAfterRestart.data.code, "lease_lost");
  const reacquired = await leasePost(alphaFull, { clientId: "client-d", ttlMs: 60_000 });
  assert.equal(reacquired.status, 200, JSON.stringify(reacquired.data));
  const newMessageId = await sendHuman("@alpha after restart message");
  const resumed = await waitFor(
    async () => {
      const res = await waitInbox(alphaFull, cursorBeforeRestart ? `${cursorBeforeRestart}` : null);
      if (res.status !== 200) return null;
      const hit = res.data.events.find((evt) => evt.eventId === newMessageId);
      return hit ?? null;
    },
    "inbox/cursor continues after restart",
    15_000,
  );
  assert.equal(resumed.eventId, newMessageId);
  const releaseReacquired = await leaseDelete(alphaFull, { leaseId: reacquired.data.leaseId });
  assert.equal(releaseReacquired.status, 200);
  assert.equal(releaseReacquired.data.released, true);
  const eventsBeforeRestartReplay = matrix.roomEvents(ROOM_A).length;
  const sendReplayAfterRestart = await send(
    alphaFull,
    { "Idempotency-Key": "send-key-1" },
    { text: "@alpha idempotent send body-zqx" },
  );
  assert.equal(sendReplayAfterRestart.status, 200, JSON.stringify(sendReplayAfterRestart.data));
  assert.equal(sendReplayAfterRestart.data.eventId, sendKey1.data.eventId);
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBeforeRestartReplay);
  const mediaReplayAfterRestart = await upload(
    alphaFull,
    { "Idempotency-Key": "media-key-1" },
    {
      filename: "m1.png",
      contentType: "image/png",
      data: mediaBytes1.toString("base64"),
      text: "@alpha idempotent media caption-qq",
    },
  );
  assert.equal(mediaReplayAfterRestart.status, 200, JSON.stringify(mediaReplayAfterRestart.data));
  assert.equal(mediaReplayAfterRestart.data.eventId, mediaKey1.data.eventId);
  const mediaConflictAfterRestart = await upload(
    alphaFull,
    { "Idempotency-Key": "media-key-1" },
    { filename: "other.png", data: Buffer.from("DIFFERENT").toString("base64") },
  );
  assert.equal(mediaConflictAfterRestart.status, 409);
  assert.equal(mediaConflictAfterRestart.data.code, "idempotency_conflict");

  // T-S2-14 external -> gateway clears lease and audits driver_switch.
  const leaseBeforeSwitch = await leasePost(alphaFull, { clientId: "client-e", ttlMs: 60_000 });
  assert.equal(leaseBeforeSwitch.status, 200, JSON.stringify(leaseBeforeSwitch.data));
  const switched = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "gateway" },
  });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  const auditPath = join(dataDir, "audit.jsonl");
  const switchAudit = readJsonLines(auditPath);
  assert.ok(
    switchAudit.some(
      (entry) =>
        entry.kind === "agent_lease_released" &&
        entry.agentId === ALPHA &&
        entry.reason === "driver_switch" &&
        entry.clientId === "client-e",
    ),
  );
  const whoAfterSwitch = await api(base, "/api/agent/v1/whoami", { token: alphaFull });
  assert.equal(whoAfterSwitch.data.lease.active, false);
  const renewAfterSwitch = await leasePost(
    alphaFull,
    { leaseId: leaseBeforeSwitch.data.leaseId },
    "/api/agent/v1/lease/renew",
  );
  assert.equal(renewAfterSwitch.status, 409);
  assert.equal(renewAfterSwitch.data.code, "lease_lost");
  const gatewayWrite = await send(alphaFull, {}, { text: "gateway driven send" });
  assert.equal(gatewayWrite.status, 409);
  assert.equal(gatewayWrite.data.code, "agent_driven_by_gateway");
  const switchedBack = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(switchedBack.status, 200, JSON.stringify(switchedBack.data));
  // Concurrency race: slow request body + concurrent driver switch must not
  // create a lease (re-check driver after await readAgentJsonBody).
  const slowJsonPost = async (path, token, bodyObj, beforeFinish) => {
    const payload = JSON.stringify(bodyObj);
    const encoder = new TextEncoder();
    let streamController = null;
    const bodyStream = new ReadableStream({
      start(controller) {
        streamController = controller;
        controller.enqueue(encoder.encode(payload.slice(0, 5)));
      },
    });
    const responsePromise = fetch(base + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: bodyStream,
      duplex: "half",
    });
    await sleep(150);
    await beforeFinish();
    streamController.enqueue(encoder.encode(payload.slice(5)));
    streamController.close();
    const res = await responsePromise;
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  };
  const raceLease = await slowJsonPost(
    "/api/agent/v1/lease",
    alphaFull,
    { clientId: "race-client", ttlMs: 10_000 },
    async () => {
      const patch = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
        method: "PATCH",
        body: { driver: "gateway" },
      });
      assert.equal(patch.status, 200, JSON.stringify(patch.data));
    },
  );
  assert.equal(raceLease.status, 409, JSON.stringify(raceLease.data));
  assert.equal(raceLease.data.code, "agent_driven_by_gateway");
  const backExternal = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(backExternal.status, 200, JSON.stringify(backExternal.data));
  const whoAfterRace = await api(base, "/api/agent/v1/whoami", { token: alphaFull });
  assert.equal(whoAfterRace.data.lease.active, false, "race must not leave a residual lease");
  // Same post-await lease gate for send/media/ack: lease acquired while the
  // request body is still streaming must block the write without side effects.
  const eventsBeforeRaceSend = matrix.roomEvents(ROOM_A).length;
  let midFlightLeaseId = null;
  const raceSend = await slowJsonPost(
    `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/messages`,
    alphaFull,
    { text: "@alpha race send body" },
    async () => {
      const acq = await leasePost(alphaRead, { clientId: "client-race", ttlMs: 5000 });
      assert.equal(acq.status, 200, JSON.stringify(acq.data));
      midFlightLeaseId = acq.data.leaseId;
    },
  );
  assert.equal(raceSend.status, 409, JSON.stringify(raceSend.data));
  assert.equal(raceSend.data.code, "lease_held");
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBeforeRaceSend);
  const releaseRaceLease = await leaseDelete(alphaRead, { leaseId: midFlightLeaseId });
  assert.equal(releaseRaceLease.status, 200);
  assert.equal(releaseRaceLease.data.released, true);
  const uploadsBeforeRace = matrix.mediaUploads();
  midFlightLeaseId = null;
  const raceUpload = await slowJsonPost(
    `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/media`,
    alphaFull,
    {
      filename: "race.png",
      contentType: "image/png",
      data: Buffer.from("RACE-BYTES").toString("base64"),
    },
    async () => {
      const acq = await leasePost(alphaRead, { clientId: "client-race-media", ttlMs: 5000 });
      assert.equal(acq.status, 200, JSON.stringify(acq.data));
      midFlightLeaseId = acq.data.leaseId;
    },
  );
  assert.equal(raceUpload.status, 409, JSON.stringify(raceUpload.data));
  assert.equal(raceUpload.data.code, "lease_held");
  assert.equal(matrix.mediaUploads(), uploadsBeforeRace);
  const releaseRaceMedia = await leaseDelete(alphaRead, { leaseId: midFlightLeaseId });
  assert.equal(releaseRaceMedia.status, 200);
  assert.equal(releaseRaceMedia.data.released, true);
  midFlightLeaseId = null;
  const raceAck = await slowJsonPost(
    `/api/agent/v1/inbox/${encodeURIComponent(firstEventId)}/ack`,
    alphaFull,
    { status: "read" },
    async () => {
      const acq = await leasePost(alphaRead, { clientId: "client-race-ack", ttlMs: 5000 });
      assert.equal(acq.status, 200, JSON.stringify(acq.data));
      midFlightLeaseId = acq.data.leaseId;
    },
  );
  assert.equal(raceAck.status, 409, JSON.stringify(raceAck.data));
  assert.equal(raceAck.data.code, "lease_held");
  const releaseRaceAck = await leaseDelete(alphaRead, { leaseId: midFlightLeaseId });
  assert.equal(releaseRaceAck.status, 200);
  assert.equal(releaseRaceAck.data.released, true);
  // Late async window: driver switch during Matrix upload must abort before
  // the message is sent (final commit gate after upload, not just body read).
  const eventsBeforeLateUpload = matrix.roomEvents(ROOM_A).length;
  const slowUploadByDriver = upload(alphaFull, {}, { filename: "slow-race-driver.png" });
  await sleep(100);
  const switchDuringUpload = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "gateway" },
  });
  assert.equal(switchDuringUpload.status, 200, JSON.stringify(switchDuringUpload.data));
  const lateDriverUpload = await slowUploadByDriver;
  assert.equal(lateDriverUpload.status, 409, JSON.stringify(lateDriverUpload.data));
  assert.equal(lateDriverUpload.data.code, "agent_driven_by_gateway");
  assert.equal(
    matrix.roomEvents(ROOM_A).length,
    eventsBeforeLateUpload,
    "no message may be sent after driver switch during upload",
  );
  const backFromLate = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(backFromLate.status, 200, JSON.stringify(backFromLate.data));
  // Lease acquired during Matrix upload must also abort the pending upload.
  const slowUploadByLease = upload(alphaFull, {}, { filename: "slow-race-lease.png" });
  await sleep(100);
  const lateLease = await leasePost(alphaRead, { clientId: "client-late-upload", ttlMs: 5000 });
  assert.equal(lateLease.status, 200, JSON.stringify(lateLease.data));
  const lateLeaseUpload = await slowUploadByLease;
  assert.equal(lateLeaseUpload.status, 409, JSON.stringify(lateLeaseUpload.data));
  assert.equal(lateLeaseUpload.data.code, "lease_held");
  assert.equal(
    matrix.roomEvents(ROOM_A).length,
    eventsBeforeLateUpload,
    "no message may be sent after lease acquisition during upload",
  );
  const releaseLateLease = await leaseDelete(alphaRead, { leaseId: lateLease.data.leaseId });
  assert.equal(releaseLateLease.status, 200);
  assert.equal(releaseLateLease.data.released, true);
  // Final send is mutually exclusive with driver switch: a switch arriving
  // while the outbound Matrix send is in flight waits for that send to commit.
  const eventsBeforeSendLock = matrix.roomEvents(ROOM_A).length;
  const slowSendPromise = send(alphaFull, {}, { text: "slow-race-send" });
  await sleep(100);
  let switchResolved = false;
  const switchDuringSendPromise = api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "gateway" },
  }).then((result) => {
    switchResolved = true;
    return result;
  });
  await sleep(100);
  assert.equal(switchResolved, false, "driver switch must wait for in-flight final send");
  const slowSendResult = await slowSendPromise;
  assert.equal(slowSendResult.status, 201, JSON.stringify(slowSendResult.data));
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBeforeSendLock + 1);
  const switchDuringSend = await switchDuringSendPromise;
  assert.equal(switchDuringSend.status, 200, JSON.stringify(switchDuringSend.data));
  const backFromSendLock = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(backFromSendLock.status, 200, JSON.stringify(backFromSendLock.data));
  // Late async window inside #applyReplyText: reaction GET event delay with
  // concurrent driver switch / lease acquisition must abort before any side effect.
  const reactionTargetId = await sendHuman("@alpha slow-race-reaction target");
  const tasksPath = join(dataDir, "tasks.json");
  const artifactsPath = join(dataDir, "artifacts.json");
  const readTaskRows = () => JSON.parse(readFileSync(tasksPath, "utf8")).tasks ?? [];
  const readArtifactRows = () =>
    existsSync(artifactsPath) ? (JSON.parse(readFileSync(artifactsPath, "utf8")).artifacts ?? []) : [];
  const tasksBeforeReaction = readTaskRows();
  const artifactsBeforeReaction = readArtifactRows();
  const claimBeforeReaction = tasksBeforeReaction.find((task) => task.id === "task-owner")?.claim ?? null;
  const assertNoSideMarkerResiduals = (suffix) => {
    const rows = readTaskRows();
    assert.equal(
      rows.some((task) => String(task.title ?? "").startsWith(`must-not-remain-${suffix}`)),
      false,
      `TASK marker ${suffix} must not remain after 409`,
    );
    assert.equal(
      rows.some((task) => task.id === `must-not-remain-${suffix}`),
      false,
    );
    const claimAfter = rows.find((task) => task.id === "task-owner")?.claim ?? null;
    assert.deepEqual(claimAfter, claimBeforeReaction, "CLAIM marker must not remain after 409");
    assert.equal(
      readArtifactRows().some((artifact) => String(artifact.ref ?? "").includes(`must-not-remain-${suffix}`)),
      false,
      `ARTIFACT marker ${suffix} must not remain after 409`,
    );
  };
  const mixedMarkerText = (suffix) =>
    [
      `TASK: must-not-remain-${suffix}`,
      "CLAIM: task-owner",
      `ARTIFACT: pr https://example.invalid/must-not-remain-${suffix} | Must not remain ${suffix}`,
      `REACT: ${reactionTargetId} 👍`,
    ].join("\n");
  const reactionCount = () => matrix.roomEvents(ROOM_A).filter((ev) => ev.type === "m.reaction").length;
  const roomMessageCount = () =>
    matrix.roomEvents(ROOM_A).filter((ev) => ev.type === "m.room.message").length;
  const reactionsBefore = reactionCount();
  const roomMessagesBeforeReactionRace = roomMessageCount();
  const slowReactionByDriver = send(alphaFull, {}, { text: mixedMarkerText("driver") });
  await sleep(100);
  const switchDuringReaction = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "gateway" },
  });
  assert.equal(switchDuringReaction.status, 200, JSON.stringify(switchDuringReaction.data));
  const lateDriverReaction = await slowReactionByDriver;
  assert.equal(lateDriverReaction.status, 409, JSON.stringify(lateDriverReaction.data));
  assert.equal(lateDriverReaction.data.code, "agent_driven_by_gateway");
  assert.equal(reactionCount(), reactionsBefore, "no reaction after driver switch");
  assert.equal(roomMessageCount(), roomMessagesBeforeReactionRace, "no message after driver switch");
  assert.equal(readTaskRows().length, tasksBeforeReaction.length);
  assert.equal(readArtifactRows().length, artifactsBeforeReaction.length);
  assertNoSideMarkerResiduals("driver");
  const backFromReaction = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(backFromReaction.status, 200, JSON.stringify(backFromReaction.data));
  const slowReactionByLease = send(alphaFull, {}, { text: mixedMarkerText("lease") });
  await sleep(100);
  const reactionLease = await leasePost(alphaRead, {
    clientId: "client-race-reaction",
    ttlMs: 5000,
  });
  assert.equal(reactionLease.status, 200, JSON.stringify(reactionLease.data));
  const lateLeaseReaction = await slowReactionByLease;
  assert.equal(lateLeaseReaction.status, 409, JSON.stringify(lateLeaseReaction.data));
  assert.equal(lateLeaseReaction.data.code, "lease_held");
  assert.equal(reactionCount(), reactionsBefore, "no reaction after lease acquisition");
  assert.equal(roomMessageCount(), roomMessagesBeforeReactionRace, "no message after lease acquisition");
  assert.equal(readTaskRows().length, tasksBeforeReaction.length);
  assert.equal(readArtifactRows().length, artifactsBeforeReaction.length);
  assertNoSideMarkerResiduals("lease");
  const releaseReactionLease = await leaseDelete(alphaRead, {
    leaseId: reactionLease.data.leaseId,
  });
  assert.equal(releaseReactionLease.status, 200);
  assert.equal(releaseReactionLease.data.released, true);
  // Slow ack body + concurrent driver switch must reject without changing inbox.
  const ackStatusBefore = (await waitInbox(alphaRead)).data.events.find(
    (evt) => evt.eventId === firstEventId,
  )?.status;
  const slowAckDriver = await slowJsonPost(
    `/api/agent/v1/inbox/${encodeURIComponent(firstEventId)}/ack`,
    alphaFull,
    { status: "read" },
    async () => {
      const patch = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
        method: "PATCH",
        body: { driver: "gateway" },
      });
      assert.equal(patch.status, 200, JSON.stringify(patch.data));
    },
  );
  assert.equal(slowAckDriver.status, 409, JSON.stringify(slowAckDriver.data));
  assert.equal(slowAckDriver.data.code, "agent_driven_by_gateway");
  const backFromAck = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(backFromAck.status, 200, JSON.stringify(backFromAck.data));
  const ackStatusAfter = (await waitInbox(alphaRead)).data.events.find(
    (evt) => evt.eventId === firstEventId,
  )?.status;
  assert.equal(ackStatusAfter, ackStatusBefore, "rejected ack must not change inbox");

  // CLI/MCP: tasks/task/task-events/knowledge/media-get/media-upload/lease.
  const cliScript = resolve(repoRoot, "scripts", "agent-im-client.mjs");
  const mcpScript = resolve(repoRoot, "scripts", "agent-im-mcp.mjs");
  const runCli = async (args, env, timeoutMs = 15_000) =>
    new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [cliScript, ...args], {
        cwd: repoRoot,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const timer = setTimeout(() => {
        child.kill();
        rejectRun(new Error(`CLI timeout stdout=${stdout} stderr=${stderr}`));
      }, timeoutMs);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolveRun({ code, stdout, stderr });
      });
    });
  const cliEnv = { AGENT_IM_URL: base, AGENT_IM_AGENT_TOKEN: alphaFull };
  const cliTasks = await runCli(["tasks"], cliEnv);
  assert.equal(cliTasks.code, 0, cliTasks.stderr);
  assert.ok(
    JSON.parse(cliTasks.stdout).tasks.some((task) => task.id === "task-owner"),
    cliTasks.stdout,
  );
  const cliTask = await runCli(["task", "task-owner"], cliEnv);
  assert.equal(cliTask.code, 0, cliTask.stderr);
  assert.equal(JSON.parse(cliTask.stdout).task.id, "task-owner");
  const cliTaskEvents = await runCli(["task-events", "task-owner"], cliEnv);
  assert.equal(cliTaskEvents.code, 0, cliTaskEvents.stderr);
  assert.ok(Array.isArray(JSON.parse(cliTaskEvents.stdout).events));
  const cliKnowledge = await runCli(["knowledge"], cliEnv);
  assert.equal(cliKnowledge.code, 0, cliKnowledge.stderr);
  assert.ok(Array.isArray(JSON.parse(cliKnowledge.stdout).files));
  const mediaOutPath = join(dataDir, "cli-media.png");
  // Reacquire a fresh lease for CLI write commands via env (never argv/logs).
  const cliLeaseAcq = await runCli(
    ["lease", "acquire", "--client-id", "cli-client", "--ttl-ms", "60000"],
    cliEnv,
  );
  assert.equal(cliLeaseAcq.code, 0, cliLeaseAcq.stderr);
  const cliLease = JSON.parse(cliLeaseAcq.stdout);
  assert.ok(cliLease.leaseId);
  const cliLeaseEnv = { ...cliEnv, AGENT_IM_AGENT_LEASE: cliLease.leaseId };
  const cliMediaGet = await runCli(
    ["media-get", uploadAllowed.data.url, "--output", mediaOutPath],
    cliLeaseEnv,
  );
  assert.equal(cliMediaGet.code, 0, cliMediaGet.stderr);
  assert.equal(readFileSync(mediaOutPath).toString("base64"), Buffer.from("PNG-BYTES").toString("base64"));
  const cliUpload = await runCli(
    [
      "media-upload",
      ROOM_A,
      "--file",
      mediaOutPath,
      "--filename",
      "cli.png",
      "--content-type",
      "image/png",
      "--text",
      "@alpha cli upload",
      "--idempotency-key",
      "cli-media-1",
    ],
    cliLeaseEnv,
  );
  assert.equal(cliUpload.code, 0, cliUpload.stderr);
  assert.equal(JSON.parse(cliUpload.stdout).msgtype, "m.image");
  const cliSendLease = await runCli(["send", ROOM_A, "--text", "cli lease send"], cliLeaseEnv);
  assert.equal(cliSendLease.code, 0, cliSendLease.stderr);
  assert.equal(JSON.parse(cliSendLease.stdout).sent, true);
  const cliRenew = await runCli(["lease", "renew"], cliLeaseEnv);
  assert.equal(cliRenew.code, 0, cliRenew.stderr);
  assert.equal(JSON.parse(cliRenew.stdout).leaseId, cliLease.leaseId);
  const cliRelease = await runCli(["lease", "release"], cliLeaseEnv);
  assert.equal(cliRelease.code, 0, cliRelease.stderr);
  assert.equal(JSON.parse(cliRelease.stdout).released, true);
  for (const res of [
    cliTasks,
    cliTask,
    cliTaskEvents,
    cliKnowledge,
    cliLeaseAcq,
    cliMediaGet,
    cliUpload,
    cliSendLease,
    cliRenew,
    cliRelease,
  ]) {
    assert.equal(res.stdout.includes(alphaFull), false);
    assert.equal(res.stderr.includes(alphaFull), false);
    if (res !== cliLeaseAcq && res !== cliRenew) {
      assert.equal(res.stdout.includes(cliLease.leaseId), false);
      assert.equal(res.stderr.includes(cliLease.leaseId), false);
    }
  }

  const mcp = spawn(process.execPath, [mcpScript], {
    cwd: repoRoot,
    env: { ...process.env, ...cliEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (mcp.exitCode === null) mcp.kill();
  });
  let mcpOut = "";
  mcp.stdout.on("data", (chunk) => (mcpOut += chunk));
  const sendMcp = (obj) => mcp.stdin.write(`${JSON.stringify(obj)}\n`);
  sendMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  sendMcp({ jsonrpc: "2.0", method: "notifications/initialized" });
  sendMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const mcpCalls = [
    ["agentim_tasks", { status: "pending" }],
    ["agentim_task", { taskId: "task-owner" }],
    ["agentim_task_events", { taskId: "task-owner" }],
    ["agentim_knowledge", {}],
    ["agentim_lease_acquire", { clientId: "mcp-client", ttlMs: 5000 }],
    ["agentim_media_get", { uri: uploadAllowed.data.url }],
  ];
  mcpCalls.forEach(([name, args], index) => {
    sendMcp({ jsonrpc: "2.0", id: 10 + index, method: "tools/call", params: { name, arguments: args } });
  });
  await waitFor(
    () => {
      const lines = mcpOut
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        });
      return lines.some((msg) => msg?.id === 10 + mcpCalls.length - 1);
    },
    "MCP S2d responses",
    10_000,
  );
  const mcpMessages = mcpOut
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const toolsList = mcpMessages.find((msg) => msg.id === 2).result.tools;
  assert.equal(toolsList.length, 16);
  for (const name of [
    "agentim_tasks",
    "agentim_task",
    "agentim_task_events",
    "agentim_knowledge",
    "agentim_media_get",
    "agentim_media_upload",
    "agentim_lease_acquire",
    "agentim_lease_renew",
    "agentim_lease_release",
  ]) {
    assert.ok(
      toolsList.some((tool) => tool.name === name),
      name,
    );
  }
  const mcpResults = {};
  mcpCalls.forEach(([name], index) => {
    const msg = mcpMessages.find((item) => item.id === 10 + index);
    assert.equal(msg.result.isError, undefined, `${name}: ${JSON.stringify(msg)}`);
    mcpResults[name] = JSON.parse(msg.result.content[0].text);
  });
  assert.equal(mcpResults.agentim_tasks.tasks[0].id, "task-owner");
  assert.equal(mcpResults.agentim_task.task.id, "task-owner");
  assert.ok(Array.isArray(mcpResults.agentim_task_events.events));
  assert.ok(Array.isArray(mcpResults.agentim_knowledge.files));
  const mcpLease = mcpResults.agentim_lease_acquire;
  assert.ok(mcpLease.leaseId);
  assert.equal(mcpResults.agentim_media_get.base64, Buffer.from("PNG-BYTES").toString("base64"));
  // MCP lease renew/release and gated send.
  sendMcp({
    jsonrpc: "2.0",
    id: 30,
    method: "tools/call",
    params: { name: "agentim_lease_renew", arguments: { leaseId: mcpLease.leaseId } },
  });
  sendMcp({
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: {
      name: "agentim_send",
      arguments: { roomId: ROOM_A, text: "mcp lease send", leaseId: mcpLease.leaseId },
    },
  });
  sendMcp({
    jsonrpc: "2.0",
    id: 32,
    method: "tools/call",
    params: { name: "agentim_lease_release", arguments: { leaseId: mcpLease.leaseId } },
  });
  await waitFor(() => mcpOut.includes('"id":32'), "MCP lease responses", 10_000);
  mcp.kill();
  const allMcp = mcpOut
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(allMcp.find((msg) => msg.id === 30).result.isError, undefined);
  assert.equal(allMcp.find((msg) => msg.id === 31).result.isError, undefined);
  assert.equal(JSON.parse(allMcp.find((msg) => msg.id === 32).result.content[0].text).released, true);
  assert.equal(mcpOut.includes(alphaFull), false);
  assert.equal(mcpOut.includes(cliLease.leaseId), false);

  // No leaseId or token leaks into audit or server logs.
  const finalAudit = readJsonLines(auditPath);
  const leaseAudits = finalAudit.filter((entry) => entry.kind.startsWith("agent_lease_"));
  assert.ok(leaseAudits.some((entry) => entry.kind === "agent_lease_acquired"));
  assert.ok(leaseAudits.some((entry) => entry.kind === "agent_lease_released"));
  const auditText = JSON.stringify(finalAudit);
  const logText = app.logs();
  for (const leaseId of [
    leaseIdA,
    leaseIdA2,
    leaseIdB,
    leasePreRestart.data.leaseId,
    reacquired.data.leaseId,
    leaseBeforeSwitch.data.leaseId,
    cliLease.leaseId,
    mcpLease.leaseId,
  ]) {
    assert.equal(auditText.includes(leaseId), false, "leaseId must not appear in audit");
    assert.equal(logText.includes(leaseId), false, "leaseId must not appear in logs");
  }
  assert.equal(auditText.includes(alphaFull), false);
  assert.equal(logText.includes(alphaFull), false);

  // Normal success path must apply TASK/CLAIM/ARTIFACT/ASSIGN/RELEASE + reaction
  // atomically under the final authorization lock.
  const successTargetId = await sendHuman("@alpha normal marker success target");
  const successReactionBefore = reactionCount();
  const auditBeforeSuccess = readJsonLines(auditPath).length;
  const successTitle = `normal-success-task-${Date.now()}`;
  const successText = [
    `TASK: ${successTitle}`,
    "ASSIGN: @beta Normal success assignment",
    "CLAIM: task-owner",
    "RELEASE: task-owner",
    "ARTIFACT: pr https://example.invalid/normal-success-artifact | Normal success artifact",
    `REACT: ${successTargetId} 👍`,
  ].join("\n");
  const successRes = await send(alphaFull, {}, { text: successText });
  assert.equal(successRes.status, 201, JSON.stringify(successRes.data));
  assert.equal(successRes.data.sent, true);
  assert.equal(successRes.data.action, "message");
  assert.equal(reactionCount(), successReactionBefore + 1);
  const successTasks = readTaskRows();
  assert.ok(successTasks.some((task) => String(task.title ?? "") === successTitle));
  assert.ok(successTasks.some((task) => String(task.title ?? "").includes("Normal success assignment")));
  assert.ok(
    readArtifactRows().some((artifact) => String(artifact.ref ?? "").includes("normal-success-artifact")),
  );
  assert.equal(successTasks.find((task) => task.id === "task-owner")?.claim ?? null, null);
  const successAudit = readJsonLines(auditPath).slice(auditBeforeSuccess);
  assert.ok(
    successAudit.some(
      (entry) => entry.kind === "task_claim" && entry.taskId === "task-owner" && entry.agentId === ALPHA,
    ),
  );
  assert.ok(
    successAudit.some(
      (entry) => entry.kind === "task_release" && entry.taskId === "task-owner" && entry.agentId === ALPHA,
    ),
  );

  // Process-mode driver switch regression: PATCH driver must traverse IPC to
  // the real gateway child (observable via child audit + external write path).
  await stopApp(app.child);
  const processPort = await freePort();
  base = `http://127.0.0.1:${processPort}`;
  app = spawnApp(dataDir, processPort, {
    AGENT_IM_AGENT_API_READ_RPM: "1000",
    AGENT_IM_AGENT_API_WRITE_RPM: "1000",
    AGENT_IM_GATEWAY: "process",
  });
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${base}/api/health`);
        return res.ok;
      } catch {
        return false;
      }
    },
    "process-mode server ready",
    20_000,
  ).catch((err) => {
    throw new Error(`${err.message}\n${app.logs()}`);
  });
  const procWho = await api(base, "/api/agent/v1/whoami", { token: alphaFull });
  assert.equal(procWho.status, 200, JSON.stringify(procWho.data));
  assert.equal(procWho.data.agent.driver, "external");
  const auditBeforeProcGateway = readJsonLines(auditPath).length;
  const procSwitchGateway = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "gateway" },
  });
  assert.equal(procSwitchGateway.status, 200, `${JSON.stringify(procSwitchGateway.data)}\n${app.logs()}`);
  assert.equal(procSwitchGateway.data.driver, "gateway");
  const childGatewaySwitchAudit = await waitFor(
    async () => {
      const entries = readJsonLines(auditPath).slice(auditBeforeProcGateway);
      return (
        entries.find(
          (entry) =>
            entry.kind === "external_driver_switch" && entry.agentId === ALPHA && entry.to === "gateway",
        ) ?? null
      );
    },
    `process child driver switch to gateway\n${app.logs()}`,
    8000,
  );
  assert.ok(childGatewaySwitchAudit, "child gateway must actually execute setDriver(gateway)");
  const auditBeforeProcBack = readJsonLines(auditPath).length;
  const procSwitchBack = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(procSwitchBack.status, 200, `${JSON.stringify(procSwitchBack.data)}\n${app.logs()}`);
  assert.equal(procSwitchBack.data.driver, "external");
  const childExternalSwitchAudit = await waitFor(
    async () => {
      const entries = readJsonLines(auditPath).slice(auditBeforeProcBack);
      return (
        entries.find(
          (entry) =>
            entry.kind === "external_driver_switch" && entry.agentId === ALPHA && entry.to === "external",
        ) ?? null
      );
    },
    `process child driver switch back to external\n${app.logs()}`,
    8000,
  );
  assert.ok(childExternalSwitchAudit, "child gateway must actually execute setDriver(external)");
  // Child profile is external again, so external write succeeds through it.
  const procSend = await send(alphaFull, {}, { text: "process driver roundtrip" });
  assert.equal(procSend.status, 201, `${JSON.stringify(procSend.data)}\n${app.logs()}`);
  assert.equal(procSwitchBack.data.driver, "external");
  // Process-mode normal side markers + reaction through the IPC authorize lock.
  const procTargetId = await sendHuman("@alpha process marker success target");
  const procReactionBefore = reactionCount();
  const procAuditBefore = readJsonLines(auditPath).length;
  const procMarkerRes = await send(
    alphaFull,
    {},
    {
      text: [
        "TASK: process-node-task",
        "ASSIGN: @beta Process node assignment",
        "CLAIM: task-owner",
        "RELEASE: task-owner",
        "ARTIFACT: pr https://example.invalid/process-node-artifact | Process artifact",
        `REACT: ${procTargetId} 👍`,
      ].join("\n"),
    },
  );
  assert.equal(procMarkerRes.status, 201, `${JSON.stringify(procMarkerRes.data)}\n${app.logs()}`);
  assert.equal(procMarkerRes.data.action, "message");
  assert.equal(reactionCount(), procReactionBefore + 1);
  assert.ok(readTaskRows().some((task) => String(task.title ?? "") === "process-node-task"));
  assert.ok(readTaskRows().some((task) => String(task.title ?? "").includes("Process node assignment")));
  assert.ok(
    readArtifactRows().some((artifact) => String(artifact.ref ?? "").includes("process-node-artifact")),
  );
  await waitFor(
    async () => {
      const entries = readJsonLines(auditPath).slice(procAuditBefore);
      const claimed = entries.some(
        (entry) => entry.kind === "task_claim" && entry.taskId === "task-owner" && entry.agentId === ALPHA,
      );
      const released = entries.some(
        (entry) => entry.kind === "task_release" && entry.taskId === "task-owner" && entry.agentId === ALPHA,
      );
      return claimed && released ? true : null;
    },
    `process-mode marker claim/release audit\n${app.logs()}`,
    8000,
  );
  // Process-mode mixed side markers + delayed reaction + driver switch must be
  // atomic across the IPC authorize callback (409 with zero residual effects).
  const procRaceTargetId = await sendHuman("@alpha slow-race-reaction process target");
  const procRaceTasksBefore = readTaskRows().length;
  const procRaceArtifactsBefore = readArtifactRows().length;
  const procRaceReactionsBefore = reactionCount();
  const procRaceMessagesBefore = roomMessageCount();
  const procSlowMixed = send(
    alphaFull,
    {},
    {
      text: [
        "TASK: process-must-not-remain",
        "CLAIM: task-owner",
        "ARTIFACT: pr https://example.invalid/process-must-not-remain | Must not remain",
        `REACT: ${procRaceTargetId} 👍`,
      ].join("\n"),
    },
  );
  await sleep(120);
  const procSwitchDuringMarker = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "gateway" },
  });
  assert.equal(procSwitchDuringMarker.status, 200, JSON.stringify(procSwitchDuringMarker.data));
  const procLateMixed = await procSlowMixed;
  assert.equal(procLateMixed.status, 409, JSON.stringify(procLateMixed.data));
  assert.equal(procLateMixed.data.code, "agent_driven_by_gateway");
  assert.equal(reactionCount(), procRaceReactionsBefore);
  assert.equal(roomMessageCount(), procRaceMessagesBefore);
  assert.equal(readTaskRows().length, procRaceTasksBefore);
  assert.equal(readArtifactRows().length, procRaceArtifactsBefore);
  assert.equal(
    readTaskRows().some((task) => String(task.title ?? "") === "process-must-not-remain"),
    false,
  );
  assert.equal(
    readArtifactRows().some((artifact) => String(artifact.ref ?? "").includes("process-must-not-remain")),
    false,
  );
  const procBackAfterRace = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}`, {
    method: "PATCH",
    body: { driver: "external" },
  });
  assert.equal(procBackAfterRace.status, 200, JSON.stringify(procBackAfterRace.data));
  assert.equal(app.logs().includes(alphaFull), false);
});

test("AgentIdempotencyStore TTL, cap eviction and reload", async () => {
  const { AgentIdempotencyStore } = await import("../agent-idempotency.mjs");
  const dir = mkdtempSync(join(tmpdir(), "agentim-idem-store-"));
  try {
    const filePath = join(dir, "idem.json");
    let clock = 1_000_000;
    const store = new AgentIdempotencyStore({
      filePath,
      now: () => clock,
      ttlMs: 1000,
      maxRecords: 3,
    });
    for (let index = 0; index < 4; index += 1) {
      clock += 10;
      store.complete(ALPHA, `k${index}`, {
        action: "message",
        sent: true,
        eventId: `evt-${index}`,
        roomId: ROOM_A,
        threadId: "main",
        createdAt: clock,
      });
    }
    assert.equal(store.records.size, 3, "cap keeps newest maxRecords");
    assert.equal(store.lookup(ALPHA, "k0").state, "miss", "oldest evicted");
    assert.equal(store.lookup(ALPHA, "k3").state, "hit");
    const reloaded = new AgentIdempotencyStore({ filePath, now: () => clock, ttlMs: 1000, maxRecords: 3 });
    assert.equal(reloaded.lookup(ALPHA, "k3").state, "hit");
    clock += 1001;
    assert.equal(reloaded.lookup(ALPHA, "k3").state, "miss", "expired after TTL");
    assert.equal(reloaded.lookup(ALPHA, "k3").state, "miss");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
