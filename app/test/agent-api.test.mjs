import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";
import { AgentTokenStore } from "../agent-tokens.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const cliScript = resolve(repoRoot, "scripts", "agent-im-client.mjs");
const mcpScript = resolve(repoRoot, "scripts", "agent-im-mcp.mjs");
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
  const rooms = new Map();
  let roomSeq = 0;
  let eventSeq = 0;
  let mediaSeq = 0;
  const userForToken = (value) => tokens.get(String(value ?? "").replace(/^Bearer\s+/i, "")) ?? null;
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
      if (typeof body?.body === "string" && body.body.includes("concurrent idem")) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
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
      const target = decodeURIComponent(parts[4]);
      addEvent(roomId, {
        type: "m.room.redaction",
        sender: token ?? ADMIN,
        redacts: target,
        content: { reason: body.reason ?? "" },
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
    if (method === "POST" && path === "/search") {
      return reply(200, { search_categories: { room_events: { count: 0, results: [] } } });
    }
    if (method === "POST" && url.pathname.endsWith("/media/v3/upload")) {
      mediaSeq += 1;
      return reply(200, { content_uri: `mxc://localhost/m${mediaSeq}` });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/typing\//.test(path)) return reply(200, {});
    if (method === "PUT" && /^\/rooms\/[^/]+\/typing\//.test(path)) return reply(200, {});
    if (method === "POST" && /^\/rooms\/[^/]+\/receipt\//.test(path)) return reply(200, {});
    if (method === "GET" && path.startsWith("/capabilities")) return reply(200, { capabilities: {} });
    return reply(200, {});
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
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
      AGENT_IM_AUTH: "enabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_BUS: "1",
      AGENT_IM_WRITE_RATE_LIMIT: "1000",
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: `http://127.0.0.1:${port}`,
      AGENT_IM_PEER_PING_MS: "0",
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

async function startReady(base, child, logs) {
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${base}/api/health`);
        return res.ok;
      } catch {
        return false;
      }
    },
    `server ready\n${logs()}`,
    15_000,
  );
}

async function login(base, username, password) {
  const res = await api(base, "/api/auth/login", { method: "POST", body: { username, password } });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

function makeFakeClaude(dir) {
  const js = join(dir, "fake-claude.mjs");
  writeFileSync(
    js,
    `let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.includes('"type":"user"')) continue;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        type: "result",
        session_id: "fake-claude-s1",
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: 0,
      }) + "\\n", () => process.exit(0));
    }, 500);
  }
});
`,
    "utf8",
  );
  const bin = process.platform === "win32" ? join(dir, "fake-claude.cmd") : join(dir, "fake-claude.sh");
  writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`,
    process.platform === "win32" ? "utf8" : { encoding: "utf8", mode: 0o755 },
  );
  return bin;
}

test("AgentTokenStore lifecycle, bounds and validation", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-token-store-"));
  try {
    let clock = 1_700_000_000_000;
    const store = new AgentTokenStore(join(dir, "agent-tokens.json"), { now: () => clock });
    const agent = { id: "@a:localhost", tenantId: "default" };
    const created = store.create(agent, { name: "laptop", createdBy: "user-1" });
    assert.match(created.token, /^aim_agt_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.record.id.length, 12);
    assert.equal(created.record.prefix, created.token.slice(0, 12));
    assert.deepEqual(created.record.scopes, ["agent:read", "agent:send"]);
    assert.equal(created.record.expiresAt, clock + 30 * 24 * 60 * 60 * 1000);
    assert.equal(JSON.stringify(store.list(agent.id)).includes(created.token), false);
    assert.equal(JSON.stringify(store.list(agent.id)).includes("tokenHash"), false);
    assert.ok(store.verify(created.token, clock));
    assert.equal(store.verify(`${created.token}x`, clock), null);
    assert.equal(store.verify(created.token, clock + 31 * 24 * 60 * 60 * 1000), null);
    const revoked = store.revoke(agent.id, created.record.id);
    assert.ok(revoked.revokedAt);
    assert.equal(store.verify(created.token, clock), null);
    assert.equal(store.revoke(agent.id, created.record.id).revokedAt, revoked.revokedAt);
    assert.throws(
      () => store.revoke(agent.id, "missing-token"),
      (err) => err.code === "token_not_found",
    );
    assert.throws(
      () => store.create(agent, { name: "" }),
      (err) => err.code === "invalid_name",
    );
    assert.throws(
      () => store.create(agent, { name: "x", scopes: ["unknown"] }),
      (err) => err.code === "invalid_scope",
    );
    assert.throws(
      () => store.create(agent, { name: "x", expiresInDays: 91 }),
      (err) => err.code === "invalid_expiry",
    );
    for (let index = 0; index < 20; index += 1) {
      store.create(agent, { name: `t-${index}` });
    }
    assert.throws(
      () => store.create(agent, { name: "overflow" }),
      (err) => err.status === 409 && err.code === "too_many_tokens",
    );
    const reloaded = new AgentTokenStore(join(dir, "agent-tokens.json"), { now: () => clock });
    assert.equal(reloaded.list(agent.id).length, 21);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external S1 API end-to-end: tokens, isolation, driver, send, wait/ack, restart, CLI/MCP", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-s1-api-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let app = null;
  t.after(async () => {
    await stopApp(app?.child);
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
  auth.createUser({
    username: "alice",
    password: "alice-password",
    displayName: "Alice",
    role: "member",
    tenantId: "default",
  });
  auth.createUser({
    username: "bob",
    password: "bob-password",
    displayName: "Bob",
    role: "member",
    tenantId: "default",
  });
  const fakeClaude = makeFakeClaude(dataDir);
  app = spawnApp(dataDir, port, { AGENT_IM_CLAUDE_BIN: fakeClaude });
  await startReady(base, app.child, app.logs);
  const adminToken = await login(base, "admin", "admin-password");
  const aliceToken = await login(base, "alice", "alice-password");
  const bobToken = await login(base, "bob", "bob-password");

  const created = await api(base, "/api/agents", {
    method: "POST",
    token: aliceToken,
    body: {
      username: "helper",
      displayName: "Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "public",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const agentId = created.data.id;
  assert.equal(agentId, "@helper:localhost");
  const created2 = await api(base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: { username: "helper2", runtime: "script", templateId: "generic", visibility: "public" },
  });
  assert.equal(created2.status, 200, JSON.stringify(created2.data));
  const agent2Id = created2.data.id;

  // T-E1 token lifecycle.
  const createdToken = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: aliceToken,
    body: { name: "laptop" },
  });
  assert.equal(createdToken.status, 201, JSON.stringify(createdToken.data));
  const token = createdToken.data.token;
  assert.match(token, /^aim_agt_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
  assert.equal(createdToken.data.id.length, 12);
  const tokenList = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    token: aliceToken,
  });
  assert.equal(tokenList.status, 200);
  const listed = tokenList.data.tokens.find((item) => item.id === createdToken.data.id);
  assert.ok(listed);
  assert.equal(listed.prefix, token.slice(0, 12));
  assert.equal(JSON.stringify(tokenList.data).includes(token), false);
  assert.equal(JSON.stringify(tokenList.data).includes("tokenHash"), false);
  const bobTokenCreate = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: bobToken,
    body: { name: "bob-token" },
  });
  assert.equal(bobTokenCreate.status, 403);
  assert.equal(bobTokenCreate.data.code, "forbidden");
  const adminTokenCreate = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: adminToken,
    body: { name: "admin-token" },
  });
  assert.equal(adminTokenCreate.status, 201, JSON.stringify(adminTokenCreate.data));
  const adminAgentToken = adminTokenCreate.data.token;
  for (const [badBody, expectedCode] of [
    [{ name: "" }, "invalid_name"],
    [{ name: "bad", scopes: ["nope"] }, "invalid_scope"],
    [{ name: "bad", expiresInDays: 0 }, "invalid_expiry"],
  ]) {
    const res = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
      method: "POST",
      token: aliceToken,
      body: badBody,
    });
    assert.equal(res.status, 400, JSON.stringify(res.data));
    assert.equal(res.data.code, expectedCode);
  }
  const readTokenRes = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: aliceToken,
    body: { name: "readonly", scopes: ["agent:read"] },
  });
  assert.equal(readTokenRes.status, 201);
  const readToken = readTokenRes.data.token;
  const who = await api(base, "/api/agent/v1/whoami", { token });
  assert.equal(who.status, 200, JSON.stringify(who.data));
  assert.equal(who.data.agent.id, agentId);
  assert.equal(who.data.agent.driver, "gateway");
  assert.deepEqual(who.data.scopes, ["agent:read", "agent:send"]);
  assert.ok(typeof who.data.serverTime === "number");

  // T-E2 auth isolation and scope.
  const humanWho = await api(base, "/api/agent/v1/whoami", { token: aliceToken });
  assert.equal(humanWho.status, 401);
  assert.equal(humanWho.data.code, "invalid_agent_token");
  const cookieWho = await fetch(`${base}/api/agent/v1/whoami`, {
    headers: { Cookie: `agentim_session=${aliceToken}` },
  });
  assert.equal(cookieWho.status, 401);
  assert.equal((await cookieWho.json()).code, "invalid_agent_token");
  const agentOnAgents = await api(base, "/api/agents", { token });
  assert.equal(agentOnAgents.status, 401);
  const missingToken = await api(base, "/api/agent/v1/whoami");
  const wrongToken = await api(base, "/api/agent/v1/whoami", { token: `${token}x` });
  assert.equal(missingToken.status, 401);
  assert.equal(wrongToken.status, 401);
  assert.deepEqual(missingToken.data, wrongToken.data);
  assert.equal(missingToken.data.code, "invalid_agent_token");

  // Room + T-E3 rooms/messages/scope.
  const group = await api(base, "/api/rooms", {
    method: "POST",
    token: adminToken,
    body: { kind: "group", name: "s1-room", agentIds: [agentId, agent2Id] },
  });
  assert.equal(group.status, 200, JSON.stringify(group.data));
  const roomId = group.data.room.id;
  const readOnlySend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token: readToken,
    body: { text: "nope" },
  });
  assert.equal(readOnlySend.status, 403);
  assert.equal(readOnlySend.data.code, "insufficient_scope");
  assert.equal(readOnlySend.data.required, "agent:send");
  const roomsRes = await waitFor(async () => {
    const res = await api(base, "/api/agent/v1/rooms", { token });
    return res.status === 200 && res.data.rooms.some((room) => room.id === roomId) ? res : null;
  }, "agent sees the created room");
  const roomInfo = roomsRes.data.rooms.find((room) => room.id === roomId);
  assert.equal(roomInfo.kind, "group");
  assert.ok(roomInfo.memberCount >= 3);
  assert.equal(typeof roomInfo.pendingInbox, "number");

  // T-E4 driver mutual exclusion.
  const gatewaySend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "blocked while gateway" },
  });
  assert.equal(gatewaySend.status, 409);
  assert.equal(gatewaySend.data.code, "agent_driven_by_gateway");
  const badDriver = await api(base, `/api/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { driver: "other" },
  });
  assert.equal(badDriver.status, 400);
  assert.equal(badDriver.data.code, "invalid_driver");
  const switched = await api(base, `/api/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { driver: "external" },
  });
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  assert.equal(switched.data.driver, "external");
  const card = await api(base, `/api/agents/${encodeURIComponent(agentId)}/card`, {
    token: aliceToken,
  });
  assert.equal(card.data.card.driver, "external");
  assert.equal(card.data.card.externalStale, false);
  const humanMessage = await api(base, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "@helper external ping" },
  });
  assert.equal(humanMessage.status, 200, JSON.stringify(humanMessage.data));
  const pingEventId = humanMessage.data.eventId;
  const waitPing = await waitFor(async () => {
    const res = await api(base, "/api/agent/v1/wait?timeout=1", { token });
    if (res.status !== 200) return null;
    return res.data.events.some((event) => event.eventId === pingEventId) ? res : null;
  }, "external wake only lands in inbox pending");
  assert.equal(waitPing.data.events.find((event) => event.eventId === pingEventId).status, "pending");
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  const humanPage = await api(base, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    token: adminToken,
  });
  assert.equal(
    humanPage.data.messages.some((message) => message.sender === agentId),
    false,
    "no gateway turn/runtime reply while driver=external",
  );

  // T-E5 send semantics + markers.
  const passRes = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "PASS" },
  });
  assert.equal(passRes.status, 200, JSON.stringify(passRes.data));
  assert.equal(passRes.data.action, "pass");
  assert.equal(passRes.data.sent, false);
  assert.equal(passRes.data.eventId, null);
  const sendRes = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "hello from external" },
  });
  assert.equal(sendRes.status, 201, JSON.stringify(sendRes.data));
  assert.equal(sendRes.data.sent, true);
  assert.equal(typeof sendRes.data.eventId, "string");
  const afterSendPage = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    token,
  });
  assert.equal(afterSendPage.status, 200, JSON.stringify(afterSendPage.data));
  assert.ok(
    afterSendPage.data.messages.some(
      (message) => message.eventId === sendRes.data.eventId && message.text === "hello from external",
    ),
  );
  const taskMarker = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "TASK: external created task" },
  });
  assert.equal(taskMarker.status, 201, JSON.stringify(taskMarker.data));
  assert.equal(taskMarker.data.sent, true);
  const taskList = await api(base, "/api/tasks", { token: adminToken });
  assert.ok(
    taskList.data.tasks.some((task) => task.title === "external created task" && task.createdBy === agentId),
  );
  const doneTaskCreate = await api(base, "/api/tasks", {
    method: "POST",
    token: adminToken,
    body: { title: "external done task", owner: agentId, roomId },
  });
  assert.equal(doneTaskCreate.status, 200, JSON.stringify(doneTaskCreate.data));
  const doneTaskId = doneTaskCreate.data.id;
  const doneSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "DONE: finished externally", taskId: doneTaskId },
  });
  assert.equal(doneSend.status, 201, JSON.stringify(doneSend.data));
  assert.equal(doneSend.data.action, "done");
  assert.equal(doneSend.data.sent, true);
  const doneTask = await api(base, `/api/tasks/${encodeURIComponent(doneTaskId)}`, {
    token: adminToken,
  });
  assert.equal(doneTask.data.task.status, "done");

  // T-E6 idempotency.
  const idem1 = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    headers: { "Idempotency-Key": "idem-key-1" },
    body: { text: "idempotent hello" },
  });
  assert.equal(idem1.status, 201, JSON.stringify(idem1.data));
  const idem2 = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    headers: { "Idempotency-Key": "idem-key-1" },
    body: { text: "idempotent hello" },
  });
  assert.equal(idem2.status, 200);
  assert.equal(idem2.data.eventId, idem1.data.eventId);
  const noKey1 = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "two without key" },
  });
  const noKey2 = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "two without key" },
  });
  assert.notEqual(noKey1.data.eventId, noKey2.data.eventId);
  const [concurrent1, concurrent2] = await Promise.all([
    api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      token,
      headers: { "Idempotency-Key": "idem-concurrent" },
      body: { text: "concurrent idem" },
    }),
    api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      token,
      headers: { "Idempotency-Key": "idem-concurrent" },
      body: { text: "concurrent idem" },
    }),
  ]);
  assert.deepEqual(
    [concurrent1.status, concurrent2.status].sort((a, b) => a - b),
    [200, 201],
    `${JSON.stringify(concurrent1.data)} / ${JSON.stringify(concurrent2.data)}`,
  );
  assert.equal(concurrent1.data.eventId, concurrent2.data.eventId);
  assert.ok(concurrent1.data.eventId);
  const allAgentEvents = [];
  let readCursor = null;
  while (true) {
    const suffix = readCursor ? `?after=${encodeURIComponent(readCursor)}` : "";
    const page = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages${suffix}`, {
      token,
    });
    assert.equal(page.status, 200);
    allAgentEvents.push(...page.data.messages);
    if (!page.data.hasMore || !page.data.nextCursor || page.data.nextCursor === readCursor) break;
    readCursor = page.data.nextCursor;
  }
  assert.equal(allAgentEvents.filter((message) => message.text === "idempotent hello").length, 1);
  assert.equal(allAgentEvents.filter((message) => message.text === "concurrent idem").length, 1);
  assert.equal(allAgentEvents.filter((message) => message.text === "two without key").length, 2);

  // T-E7 wait/ack and ack on another agent's inbox.
  const mention2 = await api(base, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "@helper wait one" },
  });
  const mention3 = await api(base, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "@helper wait two" },
  });
  const waitTwo = await waitFor(async () => {
    const res = await api(base, "/api/agent/v1/wait?timeout=1", { token });
    if (res.status !== 200) return null;
    const ids = res.data.events.map((event) => event.eventId);
    return ids.includes(mention2.data.eventId) && ids.includes(mention3.data.eventId) ? res : null;
  }, "both mentions in inbox");
  const cursorBefore = waitTwo.data.nextCursor;
  assert.ok(cursorBefore);
  const ackRead = await api(base, `/api/agent/v1/inbox/${encodeURIComponent(mention2.data.eventId)}/ack`, {
    method: "POST",
    token,
    body: { status: "read" },
  });
  assert.equal(ackRead.status, 200, JSON.stringify(ackRead.data));
  assert.equal(ackRead.data.status, "read");
  const waitAfterRead = await api(base, "/api/agent/v1/wait?timeout=0", { token });
  assert.equal(
    waitAfterRead.data.events.find((event) => event.eventId === mention2.data.eventId).status,
    "read",
    "wait must not mutate inbox status",
  );
  const ackProcessed = await api(
    base,
    `/api/agent/v1/inbox/${encodeURIComponent(mention2.data.eventId)}/ack`,
    { method: "POST", token, body: { status: "processed" } },
  );
  assert.equal(ackProcessed.data.status, "processed");
  const ackDowngrade = await api(
    base,
    `/api/agent/v1/inbox/${encodeURIComponent(mention2.data.eventId)}/ack`,
    { method: "POST", token, body: { status: "read" } },
  );
  assert.equal(ackDowngrade.status, 200);
  assert.equal(ackDowngrade.data.status, "processed", "read must not downgrade terminal status");
  const ackIdem = await api(base, `/api/agent/v1/inbox/${encodeURIComponent(mention2.data.eventId)}/ack`, {
    method: "POST",
    token,
    body: { status: "processed" },
  });
  assert.equal(ackIdem.data.status, "processed");
  const ackMissing = await api(base, "/api/agent/v1/inbox/does-not-exist/ack", {
    method: "POST",
    token,
    body: { status: "read" },
  });
  assert.equal(ackMissing.status, 404);
  assert.equal(ackMissing.data.code, "inbox_event_not_found");
  const ackBadStatus = await api(
    base,
    `/api/agent/v1/inbox/${encodeURIComponent(mention2.data.eventId)}/ack`,
    { method: "POST", token, body: { status: "bogus" } },
  );
  assert.equal(ackBadStatus.status, 400);
  assert.equal(ackBadStatus.data.code, "invalid_status");
  const badCursor = await api(base, "/api/agent/v1/wait?after=not-a-cursor", { token });
  assert.equal(badCursor.status, 400);
  assert.equal(badCursor.data.code, "invalid_cursor");
  const badTimeout = await api(base, "/api/agent/v1/wait?timeout=31", { token });
  assert.equal(badTimeout.status, 400);
  assert.equal(badTimeout.data.code, "invalid_timeout");
  const mention4 = await api(base, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "@helper wait three" },
  });
  const waitNext = await waitFor(async () => {
    const res = await api(base, `/api/agent/v1/wait?timeout=1&after=${encodeURIComponent(cursorBefore)}`, {
      token,
    });
    if (res.status !== 200) return null;
    return res.data.events.some((event) => event.eventId === mention4.data.eventId) ? res : null;
  }, "cursor returns only new events");
  const nextIds = waitNext.data.events.map((event) => event.eventId);
  assert.ok(nextIds.includes(mention4.data.eventId));
  assert.equal(nextIds.includes(mention2.data.eventId), false);
  const ackMarkerSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: `ACK: ${mention4.data.eventId}` },
  });
  assert.equal(ackMarkerSend.status, 200, JSON.stringify(ackMarkerSend.data));
  assert.equal(ackMarkerSend.data.action, "ack");
  assert.equal(ackMarkerSend.data.sent, false);
  assert.equal(ackMarkerSend.data.eventId, null);
  const waitAfterAckMarker = await api(base, "/api/agent/v1/wait?timeout=0", { token });
  assert.equal(
    waitAfterAckMarker.data.events.find((event) => event.eventId === mention4.data.eventId)?.status,
    "processed",
    "external ACK marker closes the acknowledged inbox event",
  );
  const otherTokenRes = await api(base, `/api/agents/${encodeURIComponent(agent2Id)}/tokens`, {
    method: "POST",
    token: adminToken,
    body: { name: "helper2" },
  });
  assert.equal(otherTokenRes.status, 201, JSON.stringify(otherTokenRes.data));
  const otherExternal = await api(base, `/api/agents/${encodeURIComponent(agent2Id)}`, {
    method: "PATCH",
    token: adminToken,
    body: { driver: "external" },
  });
  assert.equal(otherExternal.status, 200, JSON.stringify(otherExternal.data));
  const otherAck = await api(base, `/api/agent/v1/inbox/${encodeURIComponent(mention4.data.eventId)}/ack`, {
    method: "POST",
    token: otherTokenRes.data.token,
    body: { status: "processed" },
  });
  assert.equal(otherAck.status, 404);
  assert.equal(otherAck.data.code, "inbox_event_not_found");

  // T-E3 real-time membership + room listing/errors.
  const room2 = await api(base, "/api/rooms", {
    method: "POST",
    token: adminToken,
    body: { kind: "group", name: "s1-room-2", agentIds: [agentId] },
  });
  assert.equal(room2.status, 200, JSON.stringify(room2.data));
  const room2Id = room2.data.room.id;
  await waitFor(async () => {
    const res = await api(base, "/api/agent/v1/rooms", { token });
    return res.data.rooms.some((room) => room.id === room2Id);
  }, "agent sees room2");
  const removed = await api(
    base,
    `/api/rooms/${encodeURIComponent(room2Id)}/members/${encodeURIComponent(agentId)}`,
    { method: "DELETE", token: adminToken },
  );
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const removedRead = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(room2Id)}/messages`, {
    token,
  });
  assert.equal(removedRead.status, 403);
  assert.equal(removedRead.data.code, "not_room_member");
  const roomsAfterRemove = await api(base, "/api/agent/v1/rooms", { token });
  assert.equal(
    roomsAfterRemove.data.rooms.some((room) => room.id === room2Id),
    false,
  );
  const missingRoom = await api(base, "/api/agent/v1/rooms/no-such-room/messages", { token });
  assert.equal(missingRoom.status, 404);
  assert.equal(missingRoom.data.code, "room_not_found");
  const expiredCursor = await api(
    base,
    `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages?after=no-such-event`,
    { token },
  );
  assert.equal(expiredCursor.status, 409);
  assert.equal(expiredCursor.data.code, "cursor_expired");
  const badReply = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "reply to nowhere", replyTo: "no-such-message" },
  });
  assert.equal(badReply.status, 404);
  assert.equal(badReply.data.code, "reply_target_not_found");
  const emptyText = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "   " },
  });
  assert.equal(emptyText.status, 400);
  assert.equal(emptyText.data.code, "empty_message");
  const longText = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token,
    body: { text: "x".repeat(16001) },
  });
  assert.equal(longText.status, 400);
  assert.equal(longText.data.code, "text_too_long");

  // T-E4 active turn blocks switch (separate claude agent with a running turn).
  const slow = await api(base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "slow",
      displayName: "Slow",
      runtime: "claude",
      model: "fake",
      templateId: "generic",
      visibility: "public",
    },
  });
  assert.equal(slow.status, 200, JSON.stringify(slow.data));
  const slowId = slow.data.id;
  const slowRoom = await api(base, "/api/rooms", {
    method: "POST",
    token: adminToken,
    body: { kind: "group", name: "slow-room", agentIds: [slowId] },
  });
  assert.equal(slowRoom.status, 200, JSON.stringify(slowRoom.data));
  await api(base, `/api/rooms/${encodeURIComponent(slowRoom.data.room.id)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "@slow run" },
  });
  await waitFor(async () => {
    const boot = await api(base, "/api/bootstrap", { token: adminToken });
    const row = (boot.data.agents ?? []).find((agent) => agent.id === slowId);
    return row && row.status !== "idle";
  }, "slow agent has an active turn");
  const switchActive = await api(base, `/api/agents/${encodeURIComponent(slowId)}`, {
    method: "PATCH",
    token: adminToken,
    body: { driver: "external" },
  });
  assert.equal(switchActive.status, 409, JSON.stringify(switchActive.data));
  assert.equal(switchActive.data.code, "agent_has_active_turn");
  await waitFor(
    async () => {
      const boot = await api(base, "/api/bootstrap", { token: adminToken });
      return (boot.data.agents ?? []).find((agent) => agent.id === slowId)?.status === "idle";
    },
    "slow turn finished",
    10_000,
  );
  const switchNow = await api(base, `/api/agents/${encodeURIComponent(slowId)}`, {
    method: "PATCH",
    token: adminToken,
    body: { driver: "external" },
  });
  assert.equal(switchNow.status, 200, JSON.stringify(switchNow.data));
  assert.equal(switchNow.data.driver, "external");

  // T-E10 audit/redaction.
  const auditLines = readFileSync(join(dataDir, "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean);
  const auditJson = auditLines.join("\n");
  assert.equal(auditJson.includes(token), false, "audit never stores plaintext token");
  assert.equal(auditJson.includes(adminAgentToken), false);
  assert.equal(auditJson.includes("hello from external"), false, "audit never stores message text");
  const apiAudits = auditLines.map((line) => JSON.parse(line)).filter((entry) => entry.kind === "agent_api");
  assert.ok(apiAudits.some((entry) => entry.action === "send" && entry.tokenId && entry.agentId));
  assert.ok(apiAudits.some((entry) => entry.action === "ack"));
  const driverAudits = auditLines
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.kind === "agent_driver_changed");
  assert.ok(driverAudits.some((entry) => entry.agentId === agentId && entry.to === "external"));
  // Revoke token takes effect immediately.
  const revoked = await api(
    base,
    `/api/agents/${encodeURIComponent(agentId)}/tokens/${encodeURIComponent(createdToken.data.id)}`,
    { method: "DELETE", token: aliceToken },
  );
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  const revokedWho = await api(base, "/api/agent/v1/whoami", { token });
  assert.equal(revokedWho.status, 401);
  assert.equal(revokedWho.data.code, "invalid_agent_token");

  // T-E8 restart persistence (driver, token, lastSeenAt, inbox, cursor, expiry).
  const secondTokenRes = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: aliceToken,
    body: { name: "after-restart" },
  });
  assert.equal(secondTokenRes.status, 201);
  const secondToken = secondTokenRes.data.token;
  const whoBefore = await api(base, "/api/agent/v1/whoami", { token: secondToken });
  assert.equal(whoBefore.status, 200);
  const lastSeenBefore = whoBefore.data.lastSeenAt;
  assert.ok(lastSeenBefore);
  const waitForCursor = await api(base, "/api/agent/v1/wait?timeout=0", { token: secondToken });
  assert.equal(waitForCursor.status, 200);
  const savedCursor = waitForCursor.data.nextCursor;
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  await stopApp(app.child);
  // Expire adminAgentToken on disk before restart.
  const tokensPath = join(dataDir, "agent-tokens.json");
  const tokenFile = JSON.parse(readFileSync(tokensPath, "utf8"));
  const adminRecord = tokenFile.tokens.find((record) => record.id === adminTokenCreate.data.id);
  assert.ok(adminRecord);
  adminRecord.expiresAt = Date.now() - 1000;
  writeFileSync(tokensPath, JSON.stringify(tokenFile, null, 2));
  app = spawnApp(dataDir, port, { AGENT_IM_CLAUDE_BIN: fakeClaude });
  await startReady(base, app.child, app.logs);
  const whoAfter = await api(base, "/api/agent/v1/whoami", { token: secondToken });
  assert.equal(whoAfter.status, 200, JSON.stringify(whoAfter.data));
  assert.equal(whoAfter.data.agent.driver, "external");
  assert.ok(whoAfter.data.lastSeenAt >= lastSeenBefore);
  const expiredWho = await api(base, "/api/agent/v1/whoami", { token: adminAgentToken });
  assert.equal(expiredWho.status, 401);
  assert.equal(expiredWho.data.code, "invalid_agent_token");
  const waitAfterRestart = await api(
    base,
    `/api/agent/v1/wait?timeout=0&after=${encodeURIComponent(savedCursor)}`,
    { token: secondToken },
  );
  assert.equal(waitAfterRestart.status, 200, JSON.stringify(waitAfterRestart.data));
  assert.ok(Array.isArray(waitAfterRestart.data.events));
  const backlogAfterRestart = await api(base, "/api/agent/v1/wait?timeout=0", { token: secondToken });
  assert.equal(backlogAfterRestart.status, 200);
  assert.ok(backlogAfterRestart.data.events.length > 0, "inbox survives restart");

  // T-E11 CLI and MCP smoke.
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
  const cliEnv = { AGENT_IM_URL: base, AGENT_IM_AGENT_TOKEN: secondToken };
  const cliWho = await runCli(["whoami"], cliEnv);
  assert.equal(cliWho.code, 0, cliWho.stderr);
  assert.equal(JSON.parse(cliWho.stdout).agent?.id, agentId, cliWho.stdout);
  const cliRooms = await runCli(["rooms"], cliEnv);
  assert.equal(cliRooms.code, 0);
  assert.ok(Array.isArray(JSON.parse(cliRooms.stdout).rooms));
  const cliRead = await runCli(["read", roomId, "--limit", "5"], cliEnv);
  assert.equal(cliRead.code, 0);
  assert.ok(Array.isArray(JSON.parse(cliRead.stdout).messages));
  const cliWait = await runCli(["wait", "--timeout", "0"], cliEnv);
  assert.equal(cliWait.code, 0);
  const cliError = await runCli(["whoami"], { AGENT_IM_URL: base, AGENT_IM_AGENT_TOKEN: `${secondToken}x` });
  assert.equal(cliError.code, 1);
  assert.equal(JSON.parse(cliError.stderr.trim().split("\n").at(-1)).code, "invalid_agent_token");
  assert.equal(cliError.stderr.includes(secondToken), false);
  const cliSend = await runCli(["send", roomId, "--text", "hello from cli"], cliEnv);
  assert.equal(cliSend.code, 0, cliSend.stderr);
  assert.equal(JSON.parse(cliSend.stdout).sent, true);

  const mcp = spawn(process.execPath, [mcpScript], {
    cwd: repoRoot,
    env: { ...process.env, ...cliEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let mcpOut = "";
  mcp.stdout.on("data", (chunk) => (mcpOut += chunk));
  const sendMcp = (obj) => mcp.stdin.write(`${JSON.stringify(obj)}\n`);
  sendMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  sendMcp({ jsonrpc: "2.0", method: "notifications/initialized" });
  sendMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  sendMcp({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "agentim_whoami", arguments: {} },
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
      return lines.some((msg) => msg?.id === 3);
    },
    "MCP tool response",
    10_000,
  );
  mcp.kill();
  const mcpMessages = mcpOut
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const toolsListMsg = mcpMessages.find((msg) => msg.id === 2);
  assert.equal(toolsListMsg.result.tools.length, 19);
  assert.deepEqual(toolsListMsg.result.tools.map((tool) => tool.name).sort(), [
    "agentim_ack",
    "agentim_agents",
    "agentim_create_room",
    "agentim_events",
    "agentim_invite",
    "agentim_knowledge",
    "agentim_lease_acquire",
    "agentim_lease_release",
    "agentim_lease_renew",
    "agentim_media_get",
    "agentim_media_upload",
    "agentim_read",
    "agentim_rooms",
    "agentim_send",
    "agentim_task",
    "agentim_task_events",
    "agentim_tasks",
    "agentim_wait",
    "agentim_whoami",
  ]);
  const whoCall = mcpMessages.find((msg) => msg.id === 3);
  assert.equal(whoCall.result.isError, undefined);
  assert.equal(JSON.parse(whoCall.result.content[0].text).agent.id, agentId);
  assert.equal(mcpOut.includes(secondToken), false);

  // T-E12 regression spot check: gateways still deliver when driver=gateway.
  const pendingMention = await api(base, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "@helper switch back pending" },
  });
  assert.equal(pendingMention.status, 200, JSON.stringify(pendingMention.data));
  await waitFor(async () => {
    const res = await api(base, "/api/agent/v1/wait?timeout=1", { token: secondToken });
    return res.data.events.some(
      (event) => event.eventId === pendingMention.data.eventId && event.status === "pending",
    );
  }, "pending inbox before switching back to gateway");
  const backToGateway = await api(base, `/api/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { driver: "gateway" },
  });
  assert.equal(backToGateway.status, 200, JSON.stringify(backToGateway.data));
  assert.equal(backToGateway.data.driver, "gateway");
  const gatewayAckBlocked = await api(
    base,
    `/api/agent/v1/inbox/${encodeURIComponent(pendingMention.data.eventId)}/ack`,
    { method: "POST", token: secondToken, body: { status: "processed" } },
  );
  assert.equal(gatewayAckBlocked.status, 409, JSON.stringify(gatewayAckBlocked.data));
  assert.equal(gatewayAckBlocked.data.code, "agent_driven_by_gateway");
  const waitAfterGatewayAck = await api(base, "/api/agent/v1/wait?timeout=0", {
    token: secondToken,
  });
  assert.equal(
    waitAfterGatewayAck.data.events.find((event) => event.eventId === pendingMention.data.eventId)?.status,
    "pending",
    "gateway-driven ack must not modify the inbox",
  );
});

test("agent API enforces per-token read/write rate limits and wait concurrency", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-s1-limits-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let app = null;
  t.after(async () => {
    await stopApp(app?.child);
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
  app = spawnApp(dataDir, port, {
    AGENT_IM_AGENT_API_READ_RPM: "5",
    AGENT_IM_AGENT_API_WRITE_RPM: "2",
    AGENT_IM_AGENT_API_WAIT_CONCURRENCY: "2",
  });
  await startReady(base, app.child, app.logs);
  const adminToken = await login(base, "admin", "admin-password");
  const created = await api(base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: { username: "ratelimit", runtime: "script", templateId: "generic", visibility: "public" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const agentId = created.data.id;
  const tokenRes = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: adminToken,
    body: { name: "limits" },
  });
  assert.equal(tokenRes.status, 201);
  const token = tokenRes.data.token;
  const statuses = [];
  for (let index = 0; index < 6; index += 1) {
    const res = await api(base, "/api/agent/v1/whoami", { token });
    statuses.push(res.status);
    if (res.status === 429) {
      assert.equal(res.data.code, "rate_limited");
      assert.ok(Number(res.headers.get("retry-after")) >= 1);
    }
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
  // Separate token for write/wait checks so its read window is fresh.
  const token2Res = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: adminToken,
    body: { name: "limits-2", scopes: ["agent:read", "agent:send"] },
  });
  assert.equal(token2Res.status, 201);
  const token2 = token2Res.data.token;
  const group = await api(base, "/api/rooms", {
    method: "POST",
    token: adminToken,
    body: { kind: "group", name: "limits-room", agentIds: [agentId] },
  });
  assert.equal(group.status, 200, JSON.stringify(group.data));
  const roomId = group.data.room.id;
  await api(base, `/api/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    token: adminToken,
    body: { driver: "external" },
  });
  const writeStatuses = [];
  for (let index = 0; index < 3; index += 1) {
    const res = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      token: token2,
      body: { text: `rate message ${index}` },
    });
    writeStatuses.push(res.status);
    if (res.status === 429) assert.equal(res.data.code, "rate_limited");
  }
  assert.deepEqual(writeStatuses, [201, 201, 429]);
  // Wait concurrency uses a fresh token (read limit not exhausted by waits yet).
  const token3Res = await api(base, `/api/agents/${encodeURIComponent(agentId)}/tokens`, {
    method: "POST",
    token: adminToken,
    body: { name: "limits-3", scopes: ["agent:read"] },
  });
  assert.equal(token3Res.status, 201);
  const token3 = token3Res.data.token;
  const controllerA = new AbortController();
  const controllerB = new AbortController();
  const waitA = fetch(`${base}/api/agent/v1/wait?timeout=5`, {
    headers: { Authorization: `Bearer ${token3}` },
    signal: controllerA.signal,
  }).catch(() => null);
  const waitB = fetch(`${base}/api/agent/v1/wait?timeout=5`, {
    headers: { Authorization: `Bearer ${token3}` },
    signal: controllerB.signal,
  }).catch(() => null);
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  const third = await api(base, "/api/agent/v1/wait?timeout=0", { token: token3 });
  assert.equal(third.status, 429, JSON.stringify(third.data));
  assert.equal(third.data.code, "wait_concurrency_limit");
  controllerA.abort();
  controllerB.abort();
  await Promise.all([waitA, waitB]);
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  const afterRelease = await api(base, "/api/agent/v1/wait?timeout=0", { token: token3 });
  assert.equal(afterRelease.status, 200, JSON.stringify(afterRelease.data));
});
