import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

function parseSseBlock(block) {
  let id;
  let event = "message";
  const dataLines = [];
  let hasPayload = false;
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const idx = line.indexOf(":");
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? "" : line.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") {
      id = value;
      hasPayload = true;
    } else if (field === "event") {
      event = value;
      hasPayload = true;
    } else if (field === "data") {
      dataLines.push(value);
      hasPayload = true;
    }
  }
  if (!hasPayload) return null;
  const raw = dataLines.join("\n");
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  }
  return { ...(id !== undefined ? { id } : {}), event, data };
}

function openSse(base, path, { token, headers = {} } = {}) {
  const controller = new AbortController();
  const state = {
    status: null,
    headers: null,
    raw: "",
    events: [],
    comments: [],
    error: null,
    closed: false,
  };
  const responsePromise = fetch(base + path, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "text/event-stream",
      ...headers,
    },
    signal: controller.signal,
  })
    .then(async (res) => {
      state.status = res.status;
      state.headers = res.headers;
      if (!res.ok) {
        state.errorText = await res.text().catch(() => "");
        state.closed = true;
        return res;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            state.raw += text;
            buffer += text;
            let match;
            while ((match = /\r?\n\r?\n/.exec(buffer))) {
              const block = buffer.slice(0, match.index);
              buffer = buffer.slice(match.index + match[0].length);
              for (const line of block.split(/\r?\n/)) {
                if (line.startsWith(":")) state.comments.push(line.slice(1).trim());
              }
              const evt = parseSseBlock(block);
              if (evt) state.events.push(evt);
            }
          }
        } catch (err) {
          if (!controller.signal.aborted) state.error = err;
        } finally {
          state.closed = true;
        }
      })();
      return res;
    })
    .catch((err) => {
      if (!controller.signal.aborted) state.error = err;
      state.closed = true;
      return null;
    });
  const waitFor = async (predicate, label, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = predicate(state);
      if (found) return found;
      if (state.error) throw state.error;
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    throw new Error(
      `timeout waiting for ${label}: status=${state.status} raw=${state.raw} events=${JSON.stringify(state.events)}`,
    );
  };
  const inboxEvents = () => state.events.filter((evt) => evt.event === "inbox");
  return { controller, state, responsePromise, waitFor, inboxEvents, close: () => controller.abort() };
}

test("external S2c: SSE events cursors, replay, concurrency, CLI/MCP events", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-s2c-api-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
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
  const agents = [agentRecord("alpha"), agentRecord("beta")];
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
  const tokenStore = new AgentTokenStore(join(dataDir, "agent-tokens.json"));
  const readToken = (name) => tokenStore.create(agents[0], { name, scopes: ["agent:read"] }).token;
  const tWait = readToken("wait");
  const tBacklog = readToken("backlog");
  const tAfter = readToken("after");
  const tHeader = readToken("header");
  const tPriority = readToken("priority");
  const tInvalid = readToken("invalid");
  const tInvalidHeader = readToken("invalid-header");
  const tInterop = readToken("interop");
  const tInteropStream = readToken("interop-stream");
  const tLive = readToken("live");
  const tLiveReconnect = readToken("live-reconnect");
  const tConcurrency = readToken("concurrency");
  const tConcurrencyWait = readToken("concurrency-wait");
  const tRate = readToken("rate");
  const tScope = tokenStore.create(agents[0], { name: "send-only", scopes: ["agent:send"] }).token;
  const alphaRead = readToken("alpha-read");
  for (const room of rooms) matrix.seedRoom(room.id, room.memberIds, room.name);
  app = spawnApp(dataDir, port, {
    AGENT_IM_AGENT_API_READ_RPM: "40",
    AGENT_IM_AGENT_API_STREAM_CONCURRENCY: "2",
    AGENT_IM_AGENT_API_STREAM_HEARTBEAT_MS: "200",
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
    `server ready\n${app.logs()}`,
    15_000,
  );
  const sendHuman = async (text) => {
    const res = await api(base, `/api/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
      method: "POST",
      body: { text },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res;
  };
  for (const text of ["@alpha ping one", "@alpha ping two", "@alpha ping three"]) {
    await sendHuman(text);
  }
  const waitBacklog = () => api(base, "/api/agent/v1/wait?timeout=0", { token: tWait });
  const backlogResponse = await waitFor(
    async () => {
      const res = await waitBacklog();
      const events = res.data?.events ?? [];
      return events.length >= 3 ? events : null;
    },
    "3 inbox backlog events",
    15_000,
    150,
  );
  const backlogIds = backlogResponse.slice(0, 3).map((evt) => evt.eventId);
  assert.equal(new Set(backlogIds).size, 3);
  assert.equal(backlogResponse[0].status, "pending");
  for (const evt of backlogResponse.slice(0, 3)) {
    assert.deepEqual(Object.keys(evt).sort(), [
      "attempts",
      "createdAt",
      "eventId",
      "roomId",
      "status",
      "statusReason",
      "threadId",
    ]);
    assert.equal(evt.roomId, ROOM_A);
    assert.equal(evt.threadId, "main");
  }
  const acked = await api(base, `/api/agent/v1/inbox/${encodeURIComponent(backlogIds[0])}/ack`, {
    method: "POST",
    token: alphaRead,
    body: { status: "processed" },
  });
  assert.equal(acked.status, 200, JSON.stringify(acked.data));
  assert.equal(acked.data.status, "processed");

  // T-S2-8: headers, retry/ready, backlog replay with status, heartbeat.
  const sseBacklog = openSse(base, "/api/agent/v1/events", { token: tBacklog });
  const backlogRes = await sseBacklog.responsePromise;
  assert.equal(backlogRes.status, 200);
  assert.match(backlogRes.headers.get("content-type"), /^text\/event-stream; charset=utf-8$/i);
  assert.equal(backlogRes.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(backlogRes.headers.get("x-accel-buffering"), "no");
  assert.equal(backlogRes.headers.get("connection"), "keep-alive");
  const readyBacklog = await sseBacklog.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "ready event",
  );
  assert.equal(typeof readyBacklog.data.serverTime, "number");
  assert.equal(readyBacklog.data.cursor, null);
  assert.ok(sseBacklog.state.raw.includes("retry: 3000"), sseBacklog.state.raw);
  const inboxBacklog = await sseBacklog.waitFor((state) => {
    const inbox = state.events.filter((evt) => evt.event === "inbox");
    return inbox.length >= 3 ? inbox : null;
  }, "backlog inbox events");
  const backlogCursors = inboxBacklog.slice(0, 3).map((evt) => evt.id);
  assert.deepEqual(
    inboxBacklog.slice(0, 3).map((evt) => evt.data.eventId),
    backlogIds,
  );
  assert.ok(backlogCursors.every((cursor) => typeof cursor === "string" && cursor.length > 0));
  assert.equal(inboxBacklog[0].data.status, "processed");
  assert.equal(inboxBacklog[1].data.status, "pending");
  assert.equal(inboxBacklog[0].data.eventId, backlogIds[0]);
  await sseBacklog.waitFor((state) => state.comments.includes("ping"), "heartbeat comment", 3000);
  sseBacklog.close();
  await new Promise((resolveWait) => setTimeout(resolveWait, 150));

  // T-S2-9: Last-Event-ID and after are equivalent; header wins; invalid cursor is JSON 400.
  const sseAfter = openSse(base, `/api/agent/v1/events?after=${encodeURIComponent(backlogCursors[0])}`, {
    token: tAfter,
  });
  const afterRes = await sseAfter.responsePromise;
  assert.equal(afterRes.status, 200, sseAfter.state.errorText);
  const readyAfter = await sseAfter.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "after ready",
  );
  assert.equal(readyAfter.data.cursor, backlogCursors[0]);
  const afterInbox = await sseAfter.waitFor((state) => {
    const inbox = state.events.filter((evt) => evt.event === "inbox");
    return inbox.length >= 2 ? inbox : null;
  }, "after replay");
  assert.deepEqual(
    afterInbox.slice(0, 2).map((evt) => evt.data.eventId),
    backlogIds.slice(1),
  );
  sseAfter.close();

  const sseHeader = openSse(base, "/api/agent/v1/events", {
    token: tHeader,
    headers: { "Last-Event-ID": backlogCursors[0] },
  });
  const headerRes = await sseHeader.responsePromise;
  assert.equal(headerRes.status, 200);
  const readyHeader = await sseHeader.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "header ready",
  );
  assert.equal(readyHeader.data.cursor, backlogCursors[0]);
  const headerInbox = await sseHeader.waitFor((state) => {
    const inbox = state.events.filter((evt) => evt.event === "inbox");
    return inbox.length >= 2 ? inbox : null;
  }, "header replay");
  assert.deepEqual(
    headerInbox.slice(0, 2).map((evt) => evt.data.eventId),
    backlogIds.slice(1),
  );
  sseHeader.close();

  const ssePriority = openSse(base, `/api/agent/v1/events?after=${encodeURIComponent(backlogCursors[0])}`, {
    token: tPriority,
    headers: { "Last-Event-ID": backlogCursors[1] },
  });
  const priorityRes = await ssePriority.responsePromise;
  assert.equal(priorityRes.status, 200);
  const readyPriority = await ssePriority.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "priority ready",
  );
  assert.equal(readyPriority.data.cursor, backlogCursors[1]);
  const priorityInbox = await ssePriority.waitFor((state) => {
    const inbox = state.events.filter((evt) => evt.event === "inbox");
    return inbox.length >= 1 ? inbox : null;
  }, "priority replay");
  assert.deepEqual(
    priorityInbox.slice(0, 1).map((evt) => evt.data.eventId),
    backlogIds.slice(2),
  );
  ssePriority.close();

  const badCursor = await api(base, "/api/agent/v1/events?after=not-a-cursor", { token: tInvalid });
  assert.equal(badCursor.status, 400, JSON.stringify(badCursor.data));
  assert.match(badCursor.headers.get("content-type"), /application\/json/i);
  assert.equal(badCursor.data.code, "invalid_cursor");
  assert.equal(badCursor.text.includes("text/event-stream"), false);
  const badHeader = await api(base, `/api/agent/v1/events?after=${encodeURIComponent(backlogCursors[0])}`, {
    token: tInvalidHeader,
    headers: { "Last-Event-ID": "not-a-cursor" },
  });
  assert.equal(badHeader.status, 400);
  assert.equal(badHeader.data.code, "invalid_cursor");
  assert.match(badHeader.headers.get("content-type"), /application\/json/i);

  // Strict cursor validation: trailing junk or padding is rejected as JSON 400.
  for (const badValue of [`${backlogCursors[0]}!`, `${backlogCursors[0]}=`]) {
    const strictEvents = await api(base, `/api/agent/v1/events?after=${encodeURIComponent(badValue)}`, {
      token: tInvalid,
    });
    assert.equal(strictEvents.status, 400, JSON.stringify(strictEvents.data));
    assert.equal(strictEvents.data.code, "invalid_cursor");
    assert.match(strictEvents.headers.get("content-type"), /application\/json/i);
    assert.equal(strictEvents.text.includes("text/event-stream"), false);
    const strictWait = await api(base, `/api/agent/v1/wait?timeout=0&after=${encodeURIComponent(badValue)}`, {
      token: tInvalid,
    });
    assert.equal(strictWait.status, 400, JSON.stringify(strictWait.data));
    assert.equal(strictWait.data.code, "invalid_cursor");
    const strictHeader = await api(base, "/api/agent/v1/events", {
      token: tInvalid,
      headers: { "Last-Event-ID": badValue },
    });
    assert.equal(strictHeader.status, 400);
    assert.equal(strictHeader.data.code, "invalid_cursor");
  }

  // Events cursor -> wait after; wait nextCursor -> events after.
  const waitAfterSse = await api(
    base,
    `/api/agent/v1/wait?timeout=0&after=${encodeURIComponent(backlogCursors[0])}`,
    { token: tInterop },
  );
  assert.equal(waitAfterSse.status, 200, JSON.stringify(waitAfterSse.data));
  assert.deepEqual(
    waitAfterSse.data.events.map((evt) => evt.eventId),
    backlogIds.slice(1),
  );
  assert.equal(typeof waitAfterSse.data.nextCursor, "string");
  const sseFromWait = openSse(
    base,
    `/api/agent/v1/events?after=${encodeURIComponent(waitAfterSse.data.nextCursor)}`,
    { token: tInteropStream },
  );
  const waitCursorRes = await sseFromWait.responsePromise;
  assert.equal(waitCursorRes.status, 200);
  const readyFromWait = await sseFromWait.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "wait cursor ready",
  );
  assert.equal(readyFromWait.data.cursor, waitAfterSse.data.nextCursor);
  await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  assert.equal(sseFromWait.inboxEvents().length, 0);
  sseFromWait.close();
  const waitAfterSseCursor = await api(
    base,
    `/api/agent/v1/wait?timeout=0&after=${encodeURIComponent(backlogCursors[1])}`,
    { token: tInterop },
  );
  assert.equal(waitAfterSseCursor.status, 200);
  assert.deepEqual(
    waitAfterSseCursor.data.events.map((evt) => evt.eventId),
    backlogIds.slice(2),
  );

  // Reconnect by Last-Event-ID, live delivery <= 1s, no dup or loss.
  const sseLive = openSse(base, `/api/agent/v1/events?after=${encodeURIComponent(backlogCursors[2])}`, {
    token: tLive,
  });
  const liveRes = await sseLive.responsePromise;
  assert.equal(liveRes.status, 200);
  await sseLive.waitFor((state) => state.events.find((evt) => evt.event === "ready"), "live ready");
  assert.equal(sseLive.inboxEvents().length, 0);
  const liveMessage = await sendHuman("@alpha ping four");
  const liveEventId = liveMessage.data.eventId;
  const liveInbox = await sseLive.waitFor(
    (state) => {
      const hit = state.events.find((evt) => evt.event === "inbox" && evt.data.eventId === liveEventId);
      return hit ?? null;
    },
    "live inbox event",
    1500,
  );
  assert.equal(liveInbox.data.roomId, ROOM_A);
  assert.equal(liveInbox.data.threadId, "main");
  assert.equal(typeof liveInbox.id, "string");
  sseLive.close();
  const sseReconnect = openSse(base, "/api/agent/v1/events", {
    token: tLiveReconnect,
    headers: { "Last-Event-ID": liveInbox.id },
  });
  const reconnectRes = await sseReconnect.responsePromise;
  assert.equal(reconnectRes.status, 200);
  const readyReconnect = await sseReconnect.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "reconnect ready",
  );
  assert.equal(readyReconnect.data.cursor, liveInbox.id);
  await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  assert.equal(sseReconnect.inboxEvents().length, 0, "reconnect must not replay seen event");
  const seenIds = new Set([...backlogIds, liveEventId]);
  assert.equal(seenIds.size, 4);
  sseReconnect.close();

  // Same createdAt pair: sorting and cursor filtering must use one comparator,
  // otherwise the second event is lost after the first event's cursor.
  const sameTs = Date.now() + 1000;
  matrix.seedEvent(ROOM_A, {
    event_id: "$case-a",
    sender: ADMIN,
    origin_server_ts: sameTs,
    type: "m.room.message",
    content: {
      msgtype: "m.text",
      body: "@alpha same timestamp a",
      "m.mentions": { user_ids: [ALPHA] },
    },
  });
  matrix.seedEvent(ROOM_A, {
    event_id: "$case-B",
    sender: ADMIN,
    origin_server_ts: sameTs,
    type: "m.room.message",
    content: {
      msgtype: "m.text",
      body: "@alpha same timestamp b",
      "m.mentions": { user_ids: [ALPHA] },
    },
  });
  const sameWait = await waitFor(
    async () => {
      const res = await api(base, `/api/agent/v1/wait?timeout=0&after=${encodeURIComponent(liveInbox.id)}`, {
        token: tInterop,
      });
      if (res.status !== 200) return null;
      const events = res.data.events ?? [];
      const ids = events.map((evt) => evt.eventId);
      return ids.includes("$case-a") && ids.includes("$case-B") ? events : null;
    },
    "same-timestamp inbox pair",
    15_000,
    150,
  );
  const sameWaitIds = sameWait.map((evt) => evt.eventId);
  assert.equal(sameWait.find((evt) => evt.eventId === "$case-a").createdAt, sameTs);
  assert.equal(sameWait.find((evt) => evt.eventId === "$case-B").createdAt, sameTs);
  const sseSame = openSse(base, `/api/agent/v1/events?after=${encodeURIComponent(liveInbox.id)}`, {
    token: tHeader,
  });
  assert.equal((await sseSame.responsePromise).status, 200);
  await sseSame.waitFor((state) => state.events.find((evt) => evt.event === "ready"), "same-ts ready");
  const sameInbox = await sseSame.waitFor((state) => {
    const inbox = state.events.filter((evt) => evt.event === "inbox");
    return inbox.length >= 2 ? inbox : null;
  }, "same-ts replay");
  assert.deepEqual(
    sameInbox.slice(0, 2).map((evt) => evt.data.eventId),
    sameWaitIds,
  );
  const firstSame = sameInbox[0];
  const secondSame = sameInbox[1];
  assert.notEqual(firstSame.data.eventId, secondSame.data.eventId);
  const sseSameAfter = openSse(base, `/api/agent/v1/events?after=${encodeURIComponent(firstSame.id)}`, {
    token: tPriority,
  });
  assert.equal((await sseSameAfter.responsePromise).status, 200);
  await sseSameAfter.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "same-ts after ready",
  );
  const sameAfterInbox = await sseSameAfter.waitFor((state) => {
    const inbox = state.events.filter((evt) => evt.event === "inbox");
    return inbox.length >= 1 ? inbox : null;
  }, "same-ts after replay");
  assert.equal(sameAfterInbox[0].data.eventId, secondSame.data.eventId);
  assert.equal(sameAfterInbox[0].id, secondSame.id);
  sseSameAfter.close();
  const waitSameAfter = await api(
    base,
    `/api/agent/v1/wait?timeout=0&after=${encodeURIComponent(firstSame.id)}`,
    { token: tInterop },
  );
  assert.equal(waitSameAfter.status, 200, JSON.stringify(waitSameAfter.data));
  assert.ok(
    waitSameAfter.data.events.some((evt) => evt.eventId === secondSame.data.eventId),
    "wait after first same-timestamp event must include the second",
  );
  assert.equal(
    waitSameAfter.data.events.some((evt) => evt.eventId === firstSame.data.eventId),
    false,
  );
  sseSame.close();
  const sseSameHeader = openSse(base, "/api/agent/v1/events", {
    token: tPriority,
    headers: { "Last-Event-ID": firstSame.id },
  });
  assert.equal((await sseSameHeader.responsePromise).status, 200);
  await sseSameHeader.waitFor(
    (state) => state.events.find((evt) => evt.event === "ready"),
    "same-ts header ready",
  );
  const sameHeaderInbox = await sseSameHeader.waitFor((state) => {
    const inbox = state.events.filter((evt) => evt.event === "inbox");
    return inbox.length >= 1 ? inbox : null;
  }, "same-ts header replay");
  assert.equal(sameHeaderInbox[0].data.eventId, secondSame.data.eventId);
  sseSameHeader.close();
  await new Promise((resolveWait) => setTimeout(resolveWait, 150));

  // T-S2-10: concurrency limit per token, Retry-After, independent wait quota, release on close.
  const sseA = openSse(base, "/api/agent/v1/events", { token: tConcurrency });
  const sseB = openSse(base, "/api/agent/v1/events", { token: tConcurrency });
  assert.equal((await sseA.responsePromise).status, 200);
  assert.equal((await sseB.responsePromise).status, 200);
  await sseA.waitFor((state) => state.events.find((evt) => evt.event === "ready"), "stream A ready");
  await sseB.waitFor((state) => state.events.find((evt) => evt.event === "ready"), "stream B ready");
  const third = await api(base, "/api/agent/v1/events", { token: tConcurrency });
  assert.equal(third.status, 429, JSON.stringify(third.data));
  assert.equal(third.data.code, "stream_concurrency_limit");
  assert.equal(third.headers.get("retry-after"), "1");
  assert.match(third.headers.get("content-type"), /application\/json/i);
  const waitWhileStreams = await api(base, "/api/agent/v1/wait?timeout=0", {
    token: tConcurrencyWait,
  });
  assert.equal(waitWhileStreams.status, 200, JSON.stringify(waitWhileStreams.data));
  sseA.close();
  let reopened = null;
  await waitFor(
    async () => {
      const candidate = openSse(base, "/api/agent/v1/events", { token: tConcurrency });
      const res = await candidate.responsePromise;
      if (res.status === 200) {
        reopened = candidate;
        return true;
      }
      candidate.close();
      return false;
    },
    "stream slot released after close",
    4000,
    120,
  );
  await reopened.waitFor((state) => state.events.find((evt) => evt.event === "ready"), "reopened ready");
  reopened.close();
  sseB.close();
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));

  // Scope, auth, method and read rate-limit regressions.
  const forbidden = await api(base, "/api/agent/v1/events", { token: tScope });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.code, "insufficient_scope");
  assert.equal(forbidden.data.required, "agent:read");
  const unauthorized = await api(base, "/api/agent/v1/events");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.data.code, "invalid_agent_token");
  const wrongMethod = await api(base, "/api/agent/v1/events", { method: "POST", token: tBacklog });
  assert.equal(wrongMethod.status, 404);
  assert.equal(wrongMethod.data.code, "invalid_request");
  for (let index = 0; index < 40; index += 1) {
    const res = await api(base, "/api/agent/v1/whoami", { token: tRate });
    assert.equal(res.status, 200, `whoami ${index}`);
  }
  const rateLimited = await api(base, "/api/agent/v1/events", { token: tRate });
  assert.equal(rateLimited.status, 429, JSON.stringify(rateLimited.data));
  assert.equal(rateLimited.data.code, "rate_limited");
  assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1);

  // CLI events streams NDJSON and exits after --max-events; invalid cursor stays JSON error.
  const cliScript = resolve(repoRoot, "scripts", "agent-im-client.mjs");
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
  const cliEnv = { AGENT_IM_URL: base, AGENT_IM_AGENT_TOKEN: tLive };
  const cliEvents = await runCli(["events", "--last-event-id", backlogCursors[2], "--max-events", "1"], {
    AGENT_IM_URL: base,
    AGENT_IM_AGENT_TOKEN: tLiveReconnect,
  });
  assert.equal(cliEvents.code, 0, cliEvents.stderr);
  const cliLines = cliEvents.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(cliLines[0].event, "ready");
  assert.equal(cliLines[0].data.cursor, backlogCursors[2]);
  assert.equal(cliLines[1].event, "inbox");
  assert.equal(cliLines[1].data.eventId, liveEventId);
  assert.equal(cliEvents.stderr.includes(tLiveReconnect), false);
  assert.equal(cliEvents.stdout.includes(tLiveReconnect), false);
  const cliBad = await runCli(["events", "--after", "not-a-cursor", "--max-events", "1"], cliEnv);
  assert.equal(cliBad.code, 1);
  assert.equal(JSON.parse(cliBad.stderr.trim().split("\n").at(-1)).code, "invalid_cursor");
  assert.equal(cliBad.stderr.includes(tLive), false);

  // MCP exposes agentim_events and returns stream events.
  const mcpScript = resolve(repoRoot, "scripts", "agent-im-mcp.mjs");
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
    params: {
      name: "agentim_events",
      arguments: { after: backlogCursors[2], maxEvents: 1, timeoutMs: 5000 },
    },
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
    "MCP events response",
    10_000,
  );
  mcp.kill();
  const mcpMessages = mcpOut
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const toolsListMsg = mcpMessages.find((msg) => msg.id === 2);
  assert.equal(toolsListMsg.result.tools.length, 19);
  assert.ok(toolsListMsg.result.tools.some((tool) => tool.name === "agentim_events"));
  const eventsCall = mcpMessages.find((msg) => msg.id === 3);
  assert.equal(eventsCall.result.isError, undefined, JSON.stringify(eventsCall));
  const eventsPayload = JSON.parse(eventsCall.result.content[0].text);
  assert.equal(eventsPayload.events[0].event, "ready");
  assert.equal(eventsPayload.events[1].event, "inbox");
  assert.equal(eventsPayload.events[1].data.eventId, liveEventId);
  assert.equal(eventsPayload.lastEventId, eventsPayload.events[1].id);
  assert.equal(mcpOut.includes(tLive), false);

  // Stream lifecycle: server ends the stream after AGENT_IM_AGENT_API_STREAM_MAX_MS.
  await stopApp(app.child);
  const lifePort = await freePort();
  app = spawnApp(dataDir, lifePort, {
    AGENT_IM_AGENT_API_STREAM_MAX_MS: "400",
    AGENT_IM_AGENT_API_STREAM_HEARTBEAT_MS: "150",
  });
  const lifeBase = `http://127.0.0.1:${lifePort}`;
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${lifeBase}/api/health`);
        return res.ok;
      } catch {
        return false;
      }
    },
    `lifecycle server ready\n${app.logs()}`,
    15_000,
  );
  const lifeSse = openSse(lifeBase, `/api/agent/v1/events?after=${encodeURIComponent(liveInbox.id)}`, {
    token: tLiveReconnect,
  });
  assert.equal((await lifeSse.responsePromise).status, 200);
  await lifeSse.waitFor((state) => state.events.find((evt) => evt.event === "ready"), "lifecycle ready");
  await lifeSse.waitFor((state) => state.closed, "server ended stream after max duration", 3000);
  assert.equal(lifeSse.state.error, null);
});
