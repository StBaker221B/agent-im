import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";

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
  const users = new Set([ADMIN]);
  const rooms = new Map();
  const media = new Map();
  let roomSeq = 0;
  let eventSeq = 0;
  let mediaSeq = 0;

  const userForToken = (token) => tokens.get(String(token ?? "").replace(/^Bearer\s+/i, "")) ?? null;
  const roomFor = (id) => {
    if (!rooms.has(id)) rooms.set(id, { members: new Set(), events: [], name: id });
    return rooms.get(id);
  };
  const addEvent = (roomId, event) => {
    const room = roomFor(roomId);
    eventSeq += 1;
    const ev = {
      event_id: `$evt${eventSeq}`,
      origin_server_ts: Date.now(),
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
    const json = (status, body) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    const body = text.trim() && req.headers["content-type"]?.includes("json") ? JSON.parse(text) : {};
    const send = req.method;

    if (send === "GET" && url.pathname.endsWith("/account/whoami")) {
      return json(200, { user_id: token ?? ADMIN });
    }
    if (send === "POST" && path === "/register") {
      const username = String(body.username ?? "user").replace(/[^a-z0-9._-]/gi, "-");
      const userId = `@${username}:localhost`;
      users.add(userId);
      const accessToken = `token-${username}`;
      tokens.set(accessToken, userId);
      return json(200, { user_id: userId, access_token: accessToken, device_id: "TESTDEVICE" });
    }
    if (send === "POST" && path === "/login") {
      const username = body.identifier?.user ?? body.user ?? "admin";
      const userId = `@${username}:localhost`;
      users.add(userId);
      const accessToken = `token-${username}`;
      tokens.set(accessToken, userId);
      return json(200, { user_id: userId, access_token: accessToken });
    }
    if (send === "PUT" && path.includes("/profile/")) {
      return json(200, {});
    }
    if (send === "POST" && path === "/createRoom") {
      roomSeq += 1;
      const roomId = `!room${roomSeq}:localhost`;
      const room = roomFor(roomId);
      room.name = String(body.name ?? roomId);
      if (token) room.members.add(token);
      for (const invitee of body.invite ?? []) room.members.add(invitee);
      return json(200, { room_id: roomId });
    }
    if (send === "POST" && path.startsWith("/join/")) {
      const roomId = decodeURIComponent(path.slice("/join/".length));
      const room = roomFor(roomId);
      if (token) room.members.add(token);
      return json(200, { room_id: roomId });
    }
    if (send === "POST" && /^\/rooms\/[^/]+\/invite$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      if (body.user_id) roomFor(roomId).members.add(body.user_id);
      return json(200, {});
    }
    if (send === "POST" && /^\/rooms\/[^/]+\/leave$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      if (token) roomFor(roomId).members.delete(token);
      return json(200, {});
    }
    if (send === "GET" && /^\/rooms\/[^/]+\/joined_members$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const joined = {};
      for (const member of roomFor(roomId).members) joined[member] = {};
      return json(200, { joined });
    }
    if (send === "GET" && path === "/joined_rooms") {
      const joined = [...rooms.entries()]
        .filter(([, room]) => token && room.members.has(token))
        .map(([id]) => id);
      return json(200, { joined_rooms: joined });
    }
    if (send === "GET" && /^\/rooms\/[^/]+\/messages$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const limit = Math.max(1, Number(url.searchParams.get("limit")) || 50);
      const offset = Math.max(0, Number(url.searchParams.get("from")) || 0);
      const all = [...roomFor(roomId).events].reverse();
      const chunk = all.slice(offset, offset + limit);
      const next = offset + limit < all.length ? String(offset + limit) : undefined;
      return json(200, { chunk, start: String(offset), ...(next ? { end: next } : {}) });
    }
    if (send === "GET" && /^\/rooms\/[^/]+\/event\/[^/]+$/.test(path)) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[2]);
      const eventId = decodeURIComponent(parts[4]);
      const ev = roomFor(roomId).events.find((item) => item.event_id === eventId);
      if (!ev) return json(404, { errcode: "M_NOT_FOUND", error: "not found" });
      return json(200, ev);
    }
    if (send === "GET" && /^\/rooms\/[^/]+\/relations\//.test(path)) {
      return json(404, { errcode: "M_NOT_FOUND", error: "not found" });
    }
    if (send === "GET" && /^\/rooms\/[^/]+\/state\/m\.room\.name$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      return json(200, { name: roomFor(roomId).name });
    }
    if (send === "PUT" && /^\/rooms\/[^/]+\/send\/m\.room\.message\//.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const ev = addEvent(roomId, { type: "m.room.message", sender: token, content: body });
      return json(200, { event_id: ev.event_id });
    }
    if (send === "PUT" && /^\/rooms\/[^/]+\/send\/m\.reaction\//.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const ev = addEvent(roomId, { type: "m.reaction", sender: token, content: body });
      return json(200, { event_id: ev.event_id });
    }
    if (send === "PUT" && /^\/rooms\/[^/]+\/redact\/[^/]+\//.test(path)) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[2]);
      const target = decodeURIComponent(parts[4]);
      addEvent(roomId, {
        type: "m.room.redaction",
        sender: token,
        redacts: target,
        content: { reason: body.reason ?? "" },
      });
      return json(200, {});
    }
    if (send === "GET" && path === "/sync") {
      return json(200, { next_batch: "s1", rooms: { join: {} }, presence: { events: [] } });
    }
    if (send === "POST" && path === "/search") {
      return json(200, { search_categories: { room_events: { count: 0, results: [] } } });
    }
    if (send === "POST" && url.pathname.endsWith("/media/v3/upload")) {
      mediaSeq += 1;
      const mediaId = `m${mediaSeq}`;
      media.set(mediaId, {
        body: raw,
        contentType: req.headers["content-type"] || "application/octet-stream",
      });
      return json(200, { content_uri: `mxc://localhost/${mediaId}` });
    }
    if (send === "GET" && path.startsWith("/media/download/")) {
      const mediaId = decodeURIComponent(path.split("/").pop());
      const item = media.get(mediaId);
      if (!item) return json(404, { errcode: "M_NOT_FOUND", error: "not found" });
      res.statusCode = 200;
      res.setHeader("Content-Type", item.contentType);
      res.end(item.body);
      return;
    }
    if (send === "GET" && /^\/rooms\/[^/]+\/typing\//.test(path)) {
      return json(200, {});
    }
    if (send === "PUT" && /^\/rooms\/[^/]+\/typing\//.test(path)) {
      return json(200, {});
    }
    if (send === "POST" && /^\/rooms\/[^/]+\/receipt\//.test(path)) {
      return json(200, {});
    }
    if (send === "GET" && path.startsWith("/capabilities")) {
      return json(200, { capabilities: {} });
    }
    return json(200, {});
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

async function apiJson(base, path, { method = "GET", token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
  return { status: res.status, data };
}

async function login(base, username, password) {
  const res = await apiJson(base, "/api/auth/login", { method: "POST", body: { username, password } });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

async function waitFor(fn, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test("emergency stop: room/agent interrupt fences external sends, control events, global stop/resume", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-emergency-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((resolveExit) => {
        child.once("exit", resolveExit);
        setTimeout(resolveExit, 2000);
      });
    }
    matrix.server.closeAllConnections?.();
    await new Promise((resolveClose) => matrix.server.close(resolveClose));
    rmSync(dataDir, { recursive: true, force: true });
  });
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
      agents: [],
      rooms: [],
    }),
  );
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
  const auth = new AuthStore({ dataDir });
  auth.ensureAdmin({
    id: ADMIN,
    username: "admin",
    password: "admin-password",
    displayName: "Admin",
    tenantId: "default",
  });
  auth.createUser({ username: "alice", password: "alice-password", displayName: "Alice", role: "member" });

  let logs = "";
  child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_IM_HOST: "127.0.0.1",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: "enabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_BUS: "1",
      AGENT_IM_WRITE_RATE_LIMIT: "1000",
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: base,
      AGENT_IM_PEER_PING_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  await waitFor(async () => {
    try {
      const res = await fetch(`${base}/api/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, `server ready\n${logs}`);
  const adminToken = await login(base, "admin", "admin-password");
  const aliceToken = await login(base, "alice", "alice-password");

  const agentA = (
    await apiJson(base, "/api/agents", {
      method: "POST",
      token: adminToken,
      body: {
        username: "alpha",
        displayName: "Alpha",
        runtime: "script",
        templateId: "generic",
        driver: "external",
        visibility: "public",
      },
    })
  ).data.id;
  const agentB = (
    await apiJson(base, "/api/agents", {
      method: "POST",
      token: adminToken,
      body: {
        username: "beta",
        displayName: "Beta",
        runtime: "script",
        templateId: "generic",
        driver: "external",
        visibility: "public",
      },
    })
  ).data.id;
  const tokenA = (
    await apiJson(base, `/api/agents/${encodeURIComponent(agentA)}/tokens`, {
      method: "POST",
      token: adminToken,
      body: { name: "bridge" },
    })
  ).data.token;
  const tokenB = (
    await apiJson(base, `/api/agents/${encodeURIComponent(agentB)}/tokens`, {
      method: "POST",
      token: adminToken,
      body: { name: "bridge" },
    })
  ).data.token;
  const group = await apiJson(base, "/api/rooms", {
    method: "POST",
    token: adminToken,
    body: { kind: "group", name: "ops", agentIds: [agentA, agentB] },
  });
  assert.equal(group.status, 200, JSON.stringify(group.data));
  const roomId = group.data.room.id;
  const agentApi = (path, token, method = "GET", body) =>
    apiJson(base, `/api/agent/v1${path}`, { method, token, body });
  const sendAgent = (token, text) =>
    agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, token, "POST", { text });
  const control = async (token, after = 0) =>
    agentApi(`/control?after=${encodeURIComponent(String(after))}`, token);

  const first = await sendAgent(tokenA, "hello from A");
  assert.equal(first.status, 201, JSON.stringify(first.data));

  // Agent-scope interrupt only queues control for that agent and fences it in this room.
  const stopA = await apiJson(base, `/api/rooms/${encodeURIComponent(roomId)}/interrupt`, {
    method: "POST",
    token: adminToken,
    body: { scope: "agent", agentId: agentA, reason: "stop A" },
  });
  assert.equal(stopA.status, 200, JSON.stringify(stopA.data));
  assert.equal(stopA.data.externalInterrupted.length, 1);
  assert.equal(stopA.data.externalInterrupted[0].agentId, agentA);
  const controlA = await control(tokenA);
  assert.ok(controlA.data.events.some((ev) => ev.type === "interrupt" && ev.roomId === roomId));
  const controlB0 = await control(tokenB);
  assert.equal(
    controlB0.data.events.some((ev) => ev.type === "interrupt"),
    false,
  );
  const blockedA = await sendAgent(tokenA, "late from A");
  assert.equal(blockedA.status, 409);
  assert.equal(blockedA.data.code, "agent_interrupted");
  const allowedB = await sendAgent(tokenB, "from B clears fence");
  assert.equal(allowedB.status, 201, JSON.stringify(allowedB.data));
  const allowedA = await sendAgent(tokenA, "A after new message");
  assert.equal(allowedA.status, 201, JSON.stringify(allowedA.data));

  // Room-scope interrupt freezes every external member; a new human message clears the fence.
  const stopRoom = await apiJson(base, `/api/rooms/${encodeURIComponent(roomId)}/interrupt`, {
    method: "POST",
    token: adminToken,
    body: { reason: "esc" },
  });
  assert.equal(stopRoom.status, 200, JSON.stringify(stopRoom.data));
  const roomTargets = stopRoom.data.externalInterrupted.map((item) => item.agentId).sort();
  assert.deepEqual(roomTargets, [agentA, agentB].sort());
  for (const token of [tokenA, tokenB]) {
    const blocked = await sendAgent(token, "blocked in room stop");
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, "agent_interrupted");
  }
  const humanMsg = await apiJson(base, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "new human message" },
  });
  assert.equal(humanMsg.status, 200, JSON.stringify(humanMsg.data));
  const afterHuman = await sendAgent(tokenA, "A after human message");
  assert.equal(afterHuman.status, 201, JSON.stringify(afterHuman.data));

  // Global emergency stop is admin-only; blocks sends, pauses rooms, delivers control events.
  const nonAdminStop = await apiJson(base, "/api/emergency-stop", {
    method: "POST",
    token: aliceToken,
    body: { reason: "not allowed" },
  });
  assert.equal(nonAdminStop.status, 403);
  const stopped = await apiJson(base, "/api/emergency-stop", {
    method: "POST",
    token: adminToken,
    body: { reason: "global test" },
  });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.data));
  assert.equal(stopped.data.active, true);
  assert.ok(stopped.data.pausedRoomIds.includes(roomId));
  const externalIds = stopped.data.externalInterrupted.map((item) => item.agentId);
  assert.ok(externalIds.includes(agentA) && externalIds.includes(agentB));
  const status = await apiJson(base, "/api/emergency-stop/status", { token: adminToken });
  assert.equal(status.data.emergencyStop.active, true);
  const bootStopped = await apiJson(base, "/api/bootstrap", { token: adminToken });
  assert.equal(bootStopped.data.emergencyStop.active, true);
  assert.equal(
    bootStopped.data.rooms.find((room) => room.id === roomId)?.paused,
    true,
    "room is paused while global emergency stop is active",
  );
  for (const token of [tokenA, tokenB]) {
    const blocked = await sendAgent(token, "blocked during emergency");
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, "emergency_stop");
  }
  const controlGlobal = await control(tokenA, 1);
  assert.ok(
    controlGlobal.data.events.some((ev) => ev.type === "interrupt" && ev.scope === "all"),
    "global stop queues a scope=all control event",
  );
  const resumed = await apiJson(base, "/api/emergency-stop/resume", {
    method: "POST",
    token: adminToken,
    body: {},
  });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.data));
  assert.equal(resumed.data.active, false);
  const bootResumed = await apiJson(base, "/api/bootstrap", { token: adminToken });
  assert.equal(bootResumed.data.emergencyStop.active, false);
  assert.equal(bootResumed.data.rooms.find((room) => room.id === roomId)?.paused, false);
  const afterResume = await sendAgent(tokenA, "A after resume");
  assert.equal(afterResume.status, 201, JSON.stringify(afterResume.data));

  const { readFileSync } = await import("node:fs");
  const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  for (const kind of ["external_agent_interrupt_queued", "emergency_stop", "emergency_stop_resume"]) {
    assert.ok(audit.includes(`"kind":"${kind}"`), `audit missing ${kind}`);
  }
});
