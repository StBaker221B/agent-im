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

test("agent DM supervision: true 1:1 DM, default whitelist approval, owner controls and send gates", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-dm-sup-"));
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
  auth.createUser({ username: "bob", password: "bob-password", displayName: "Bob", role: "member" });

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
  const bobToken = await login(base, "bob", "bob-password");

  const createdA = await apiJson(base, "/api/agents", {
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
  });
  assert.equal(createdA.status, 200, JSON.stringify(createdA.data));
  const A = createdA.data.id;
  const createdB = await apiJson(base, "/api/agents", {
    method: "POST",
    token: aliceToken,
    body: {
      username: "beta",
      displayName: "Beta",
      runtime: "script",
      templateId: "generic",
      driver: "external",
      visibility: "public",
    },
  });
  assert.equal(createdB.status, 200, JSON.stringify(createdB.data));
  const B = createdB.data.id;

  const tokenA = (
    await apiJson(base, `/api/agents/${encodeURIComponent(A)}/tokens`, {
      method: "POST",
      token: adminToken,
      body: { name: "bridge" },
    })
  ).data.token;
  const tokenB = (
    await apiJson(base, `/api/agents/${encodeURIComponent(B)}/tokens`, {
      method: "POST",
      token: aliceToken,
      body: { name: "bridge" },
    })
  ).data.token;
  assert.ok(tokenA && tokenB);

  const agentApi = (path, token, method = "GET", body) =>
    apiJson(base, `/api/agent/v1${path}`, { method, token, body });

  // 1) Default whitelist: first agent contact requires target owner approval.
  const pending1 = await agentApi("/rooms", tokenA, "POST", {
    kind: "dm",
    targetIds: [B],
    reason: "想讨论接口",
  });
  assert.equal(pending1.status, 200, JSON.stringify(pending1.data));
  assert.equal(pending1.data.pending, true);
  assert.ok(pending1.data.requestId);
  const pending2 = await agentApi("/rooms", tokenA, "POST", {
    kind: "dm",
    targetIds: [B],
    reason: "想讨论接口",
  });
  assert.equal(pending2.data.requestId, pending1.data.requestId, "pending request is idempotent");

  // Tenant admin but not owner cannot read/supervise B's DM requests.
  const adminListB = await apiJson(base, `/api/agents/${encodeURIComponent(B)}/dm-requests`, {
    token: adminToken,
  });
  assert.equal(adminListB.status, 403);
  const aliceListB = await apiJson(base, `/api/agents/${encodeURIComponent(B)}/dm-requests`, {
    token: aliceToken,
  });
  assert.equal(aliceListB.status, 200, JSON.stringify(aliceListB.data));
  assert.equal(aliceListB.data.requests.length, 1);
  assert.equal(aliceListB.data.requests[0].fromKind, "agent");
  assert.equal(aliceListB.data.requests[0].fromId, A);

  // 2) Approve -> true 2-person DM, allowlist updated, seed sent.
  const approved = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dm-requests/${encodeURIComponent(pending1.data.requestId)}/approve`,
    { method: "POST", token: aliceToken, body: {} },
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const roomId = approved.data.room.id;
  assert.equal(approved.data.room.kind, "dm");
  assert.deepEqual([...approved.data.room.memberIds].sort(), [A, B].sort());
  assert.equal(approved.data.room.memberIds.includes(ADMIN), false, "owner is not a room member");
  assert.equal(approved.data.seedSent, true, "approval sends the opening DM seed");

  const bootAlice = await apiJson(base, "/api/bootstrap", { token: aliceToken });
  const beta = bootAlice.data.agents.find((agent) => agent.id === B);
  assert.deepEqual(beta.dmPolicy.mode, "whitelist");
  assert.ok(beta.dmPolicy.allowlist.includes(A));

  // Symmetric reuse: B -> A returns the same DM.
  const reuse = await agentApi("/rooms", tokenB, "POST", { kind: "dm", targetIds: [A] });
  assert.equal(reuse.status, 200, JSON.stringify(reuse.data));
  assert.equal(reuse.data.existing, true);
  assert.equal(reuse.data.room.id, roomId);

  // 3) Send works and both owners can read the transcript; non-owner tenants cannot.
  const sentA = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenA, "POST", {
    text: "hello beta",
  });
  assert.equal(sentA.status, 201, JSON.stringify(sentA.data));
  const sentB = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenB, "POST", {
    text: "hello alpha",
  });
  assert.equal(sentB.status, 201, JSON.stringify(sentB.data));

  const dmsA = await apiJson(base, `/api/agents/${encodeURIComponent(A)}/dms`, { token: adminToken });
  assert.equal(dmsA.status, 200);
  assert.ok(dmsA.data.rooms.some((room) => room.id === roomId));
  const readA = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(A)}/dms/${encodeURIComponent(roomId)}/messages`,
    {
      token: adminToken,
    },
  );
  assert.equal(readA.status, 200, JSON.stringify(readA.data));
  assert.ok(readA.data.messages.some((m) => m.text === "hello beta"));
  assert.ok(readA.data.messages.some((m) => m.text === "hello alpha"));
  assert.ok(
    readA.data.messages.some((m) => String(m.text ?? "").includes("想讨论接口")),
    "opening seed is visible",
  );
  const readB = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(roomId)}/messages`,
    {
      token: aliceToken,
    },
  );
  assert.equal(readB.status, 200, JSON.stringify(readB.data));
  const readByAdminNonOwner = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(roomId)}/messages`,
    { token: adminToken },
  );
  assert.equal(readByAdminNonOwner.status, 403);
  const readByBob = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(A)}/dms/${encodeURIComponent(roomId)}/messages`,
    {
      token: bobToken,
    },
  );
  assert.equal(readByBob.status, 403);

  // 4) Per-owner pause/resume freezes sends for both sides; non-owner cannot pause B.
  const pauseByAdmin = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(roomId)}/pause`,
    { method: "POST", token: adminToken, body: { paused: true } },
  );
  assert.equal(pauseByAdmin.status, 403);
  const paused = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(roomId)}/pause`,
    { method: "POST", token: aliceToken, body: { paused: true, reason: "check" } },
  );
  assert.equal(paused.status, 200, JSON.stringify(paused.data));
  const blockedSendA = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenA, "POST", {
    text: "while paused",
  });
  assert.equal(blockedSendA.status, 409);
  assert.equal(blockedSendA.data.code, "dm_member_paused");
  const blockedSendB = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenB, "POST", {
    text: "while paused B",
  });
  assert.equal(blockedSendB.status, 409);
  assert.equal(blockedSendB.data.code, "dm_member_paused");
  const resumed = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(roomId)}/pause`,
    { method: "POST", token: aliceToken, body: { paused: false } },
  );
  assert.equal(resumed.status, 200);
  const afterResume = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenA, "POST", {
    text: "after resume",
  });
  assert.equal(afterResume.status, 201);
  const interrupted = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(roomId)}/interrupt`,
    { method: "POST", token: aliceToken, body: { reason: "owner interrupt" } },
  );
  assert.equal(interrupted.status, 200, JSON.stringify(interrupted.data));

  // Internal gateway turn output is also blocked while paused (room meta sync).
  // (Covered by engine gateway unit tests; here we verify external send gates.)

  // 5) Block peer is symmetric and immediate; unblock restores sending.
  const block = await apiJson(base, `/api/agents/${encodeURIComponent(B)}/blocked-peers`, {
    method: "POST",
    token: aliceToken,
    body: { peerId: A },
  });
  assert.equal(block.status, 200, JSON.stringify(block.data));
  const blockedByPeer = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenA, "POST", {
    text: "blocked",
  });
  assert.equal(blockedByPeer.status, 409);
  assert.equal(blockedByPeer.data.code, "peer_blocked");
  const unblock = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/blocked-peers/${encodeURIComponent(A)}`,
    { method: "DELETE", token: aliceToken },
  );
  assert.equal(unblock.status, 200);
  const afterUnblock = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenA, "POST", {
    text: "unblocked",
  });
  assert.equal(afterUnblock.status, 201);

  // 6) Policy validation + owner-only update; open mode bypasses approval.
  const invalidPolicy = await apiJson(base, `/api/agents/${encodeURIComponent(B)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { dmPolicy: { mode: "approval" } },
  });
  assert.equal(invalidPolicy.status, 400);
  const adminPolicy = await apiJson(base, `/api/agents/${encodeURIComponent(B)}`, {
    method: "PATCH",
    token: adminToken,
    body: { dmPolicy: { mode: "open", allowlist: [], notify: "off" } },
  });
  assert.equal(adminPolicy.status, 403);
  const openPolicy = await apiJson(base, `/api/agents/${encodeURIComponent(B)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { dmPolicy: { mode: "open", allowlist: [], notify: "all" } },
  });
  assert.equal(openPolicy.status, 200, JSON.stringify(openPolicy.data));

  const createdC = await apiJson(base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "gamma",
      displayName: "Gamma",
      runtime: "script",
      templateId: "generic",
      driver: "external",
      visibility: "public",
    },
  });
  const C = createdC.data.id;
  const tokenC = (
    await apiJson(base, `/api/agents/${encodeURIComponent(C)}/tokens`, {
      method: "POST",
      token: adminToken,
      body: { name: "bridge" },
    })
  ).data.token;
  const openCreated = await agentApi("/rooms", tokenC, "POST", {
    kind: "dm",
    targetIds: [B],
    reason: "open works",
  });
  assert.equal(openCreated.status, 200, JSON.stringify(openCreated.data));
  assert.equal(Boolean(openCreated.data.pending), false);
  assert.ok(openCreated.data.room?.id);
  const openRoomId = openCreated.data.room.id;

  // 7) Disabled rejects new DMs.
  const disabledPolicy = await apiJson(base, `/api/agents/${encodeURIComponent(B)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { dmPolicy: { mode: "disabled", allowlist: [], notify: "off" } },
  });
  assert.equal(disabledPolicy.status, 200);
  const createdD = await apiJson(base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "delta",
      displayName: "Delta",
      runtime: "script",
      templateId: "generic",
      driver: "external",
      visibility: "public",
    },
  });
  const D = createdD.data.id;
  const tokenD = (
    await apiJson(base, `/api/agents/${encodeURIComponent(D)}/tokens`, {
      method: "POST",
      token: adminToken,
      body: { name: "bridge" },
    })
  ).data.token;
  const disabledTry = await agentApi("/rooms", tokenD, "POST", { kind: "dm", targetIds: [B] });
  assert.equal(disabledTry.status, 403);
  assert.equal(disabledTry.data.code, "dm_disabled");
  const reuseWhileDisabled = await agentApi("/rooms", tokenA, "POST", { kind: "dm", targetIds: [B] });
  assert.equal(reuseWhileDisabled.status, 200, JSON.stringify(reuseWhileDisabled.data));
  assert.equal(reuseWhileDisabled.data.room.id, roomId, "existing active DM is not broken by policy change");

  // 8) Deny + 24h cooldown.
  await apiJson(base, `/api/agents/${encodeURIComponent(B)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { dmPolicy: { mode: "whitelist", allowlist: [], notify: "off" } },
  });
  const pending3 = await agentApi("/rooms", tokenD, "POST", { kind: "dm", targetIds: [B], reason: "please" });
  assert.equal(pending3.status, 200);
  assert.equal(pending3.data.pending, true);
  const denied = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dm-requests/${encodeURIComponent(pending3.data.requestId)}/deny`,
    { method: "POST", token: aliceToken, body: { note: "no" } },
  );
  assert.equal(denied.status, 200, JSON.stringify(denied.data));
  const cooldown = await agentApi("/rooms", tokenD, "POST", { kind: "dm", targetIds: [B] });
  assert.equal(cooldown.status, 429);
  assert.equal(cooldown.data.code, "dm_request_cooldown");

  // 9) Human owner bypass + non-owner human first-contact request.
  const humanOwnerDM = await apiJson(base, "/api/rooms", {
    method: "POST",
    token: adminToken,
    body: { kind: "dm", agentId: A },
  });
  assert.equal(humanOwnerDM.status, 200, JSON.stringify(humanOwnerDM.data));
  assert.ok(humanOwnerDM.data.room?.id, "owner can DM own agent without approval");
  const bobDM = await apiJson(base, "/api/rooms", {
    method: "POST",
    token: bobToken,
    body: { kind: "dm", agentId: A },
  });
  assert.equal(bobDM.status, 200, JSON.stringify(bobDM.data));
  assert.equal(bobDM.data.pending, true);
  const humanReq = await apiJson(base, `/api/agents/${encodeURIComponent(A)}/dm-requests`, {
    token: adminToken,
  });
  const bobRequest = humanReq.data.requests.find((request) => request.id === bobDM.data.requestId);
  assert.equal(bobRequest.fromKind, "human");
  const bobDenied = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(A)}/dm-requests/${encodeURIComponent(bobDM.data.requestId)}/deny`,
    { method: "POST", token: adminToken, body: {} },
  );
  assert.equal(bobDenied.status, 200);

  // Non-owner human (tenant admin, not B's owner) can request B; owner approves -> human-agent DM created.
  const adminDMRequest = await apiJson(base, "/api/rooms", {
    method: "POST",
    token: adminToken,
    body: { kind: "dm", agentId: B },
  });
  assert.equal(adminDMRequest.status, 200, JSON.stringify(adminDMRequest.data));
  assert.equal(adminDMRequest.data.pending, true);
  const adminDMApproved = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dm-requests/${encodeURIComponent(adminDMRequest.data.requestId)}/approve`,
    { method: "POST", token: aliceToken, body: {} },
  );
  assert.equal(adminDMApproved.status, 200, JSON.stringify(adminDMApproved.data));
  assert.ok(adminDMApproved.data.room?.id);
  assert.equal(adminDMApproved.data.room.kind, "dm");
  const bootAdmin = await apiJson(base, "/api/bootstrap", { token: adminToken });
  assert.ok(bootAdmin.data.rooms.some((room) => room.id === adminDMApproved.data.room.id));
  const humanDmId = adminDMApproved.data.room.id;
  const humanDmPaused = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(humanDmId)}/pause`,
    { method: "POST", token: aliceToken, body: { paused: true } },
  );
  assert.equal(humanDmPaused.status, 200);
  const webBlockedSend = await apiJson(base, `/api/rooms/${encodeURIComponent(humanDmId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "web blocked" },
  });
  assert.equal(webBlockedSend.status, 409);
  assert.equal(webBlockedSend.data.code, "dm_member_paused");
  const webBlockedUpload = await apiJson(base, `/api/rooms/${encodeURIComponent(humanDmId)}/upload`, {
    method: "POST",
    token: adminToken,
    body: {
      filename: "x.txt",
      contentType: "text/plain",
      data: Buffer.from("hi").toString("base64"),
    },
  });
  assert.equal(webBlockedUpload.status, 409);
  const humanDmResumed = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(humanDmId)}/pause`,
    { method: "POST", token: aliceToken, body: { paused: false } },
  );
  assert.equal(humanDmResumed.status, 200);
  const webSent = await apiJson(base, `/api/rooms/${encodeURIComponent(humanDmId)}/messages`, {
    method: "POST",
    token: adminToken,
    body: { text: "web allowed" },
  });
  assert.equal(webSent.status, 200, JSON.stringify(webSent.data));

  // 10) Terminate closes the DM read-only; messages rejected; history still readable.
  const terminated = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(A)}/dms/${encodeURIComponent(roomId)}/terminate`,
    { method: "POST", token: adminToken, body: { reason: "stop" } },
  );
  assert.equal(terminated.status, 200, JSON.stringify(terminated.data));
  assert.ok(terminated.data.room.closedAt);
  const closedSend = await agentApi(`/rooms/${encodeURIComponent(roomId)}/messages`, tokenB, "POST", {
    text: "after close",
  });
  assert.equal(closedSend.status, 409);
  assert.equal(closedSend.data.code, "room_closed");
  const readClosed = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(A)}/dms/${encodeURIComponent(roomId)}/messages`,
    {
      token: adminToken,
    },
  );
  assert.equal(readClosed.status, 200);
  assert.ok(readClosed.data.messages.length > 0);
  const readClosedByB = await apiJson(
    base,
    `/api/agents/${encodeURIComponent(B)}/dms/${encodeURIComponent(roomId)}/messages`,
    {
      token: aliceToken,
    },
  );
  assert.equal(readClosedByB.status, 200);

  // 11) Audit trail recorded.
  const { readFileSync } = await import("node:fs");
  const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  for (const kind of [
    "agent_dm_request_created",
    "agent_dm_request_approved",
    "agent_dm_supervisor_view",
    "agent_dm_member_paused",
    "agent_dm_member_terminated",
    "agent_dm_peer_blocked",
    "agent_dm_policy_updated",
  ]) {
    assert.ok(audit.includes(`"kind":"${kind}"`), `audit missing ${kind}`);
  }
  void openRoomId;
});
