import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const OTHER = "@other:localhost";
const ROOM_A = "!room-a:localhost";
const ROOM_B = "!room-b:localhost";
const ROOM_OTHER = "!room-other:localhost";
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

async function rawRequest(base, path, { method = "GET", token, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
  return {
    status: res.status,
    headers: res.headers,
    body: Buffer.from(await res.arrayBuffer()),
  };
}

test("external S2b: media attachments, download Range/permissions, upload validation/idempotency/audit, and local-path safety", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-s2b-api-"));
  const port = await freePort();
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
    agentRecord("other", { tenantId: "other" }),
  ];
  for (const agent of agents) {
    agent.agentHome = join(dataDir, "agents", agent.username);
    mkdirSync(agent.agentHome, { recursive: true });
  }
  const rooms = [
    roomRecord(ROOM_A, { name: "Room A", memberIds: [ADMIN, ALPHA, BETA] }),
    roomRecord(ROOM_B, { name: "Room B", memberIds: [ADMIN, BETA] }),
    roomRecord(ROOM_OTHER, { name: "Room Other", tenantId: "other", memberIds: [ADMIN, OTHER] }),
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
  const alphaFull = tokenStore.create(agents[0], { name: "alpha-full" }).token;
  const alphaRead = tokenStore.create(agents[0], { name: "alpha-read", scopes: ["agent:read"] }).token;
  const alphaSendOnly = tokenStore.create(agents[0], {
    name: "alpha-send",
    scopes: ["agent:send"],
  }).token;
  const betaFull = tokenStore.create(agents[1], { name: "beta-full" }).token;
  const gatewayFull = tokenStore.create(agents[2], { name: "gateway-full" }).token;
  const otherFull = tokenStore.create(agents[3], { name: "other-full" }).token;
  for (const room of rooms) matrix.seedRoom(room.id, room.memberIds, room.name);
  const localImagePath = join(dataDir, "local-secret.png");
  writeFileSync(localImagePath, Buffer.from("SECRET-LOCAL-IMAGE-BYTES"));
  app = spawnApp(dataDir, port, {
    AGENT_IM_AGENT_API_MEDIA_MAX_BYTES: "1024",
    AGENT_IM_UPLOAD_MAX_MB: "1",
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

  const upload = (roomId, token, body, headers = {}) =>
    api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/media`, {
      method: "POST",
      token,
      body: { threadId: "main", ...body },
      headers,
    });
  const messagesOf = (token = alphaRead, roomId = ROOM_A, query = "") =>
    api(base, `/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages${query}`, { token });
  const waitMessage = (eventId, token = alphaRead, roomId = ROOM_A) =>
    waitFor(
      async () => {
        const res = await messagesOf(token, roomId, "?limit=100");
        if (res.status !== 200) return null;
        return res.data.messages.find((message) => message.eventId === eventId) ?? null;
      },
      `message ${eventId}`,
      10_000,
    );
  const mediaPath = (uri) => `/api/agent/v1/media?uri=${encodeURIComponent(uri)}`;
  const download = (uri, opts = {}) => rawRequest(base, mediaPath(uri), opts);

  // T-S2-5/T-S2-6: agent upload -> message with attachments metadata -> download.
  const imageBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
  ]);
  const caption = "@beta inspect this image";
  const uploaded = await upload(ROOM_A, alphaFull, {
    filename: "pic.png",
    contentType: "image/png",
    data: imageBytes.toString("base64"),
    text: caption,
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.roomId, ROOM_A);
  assert.equal(uploaded.data.threadId, "main");
  assert.equal(uploaded.data.msgtype, "m.image");
  assert.match(uploaded.data.url, /^mxc:\/\//);
  assert.deepEqual(uploaded.data.fileInfo, {
    mimetype: "image/png",
    size: imageBytes.length,
    name: "pic.png",
  });
  assert.ok(uploaded.data.mentions.includes(BETA), JSON.stringify(uploaded.data.mentions));
  assert.equal(typeof uploaded.data.createdAt, "number");
  const sentEvents = matrix.roomEvents(ROOM_A);
  assert.equal(sentEvents.length, 1);
  assert.equal(sentEvents[0].sender, ALPHA);
  assert.equal(sentEvents[0].content.msgtype, "m.image");
  assert.equal(sentEvents[0].content.url, uploaded.data.url);
  assert.equal(sentEvents[0].content.body, caption);
  assert.deepEqual(sentEvents[0].content.info, uploaded.data.fileInfo);
  assert.equal(sentEvents[0].content["m.mentions"]?.user_ids?.includes(BETA), true);
  assert.deepEqual(matrix.mediaBody(uploaded.data.url), imageBytes);
  const uploadedMessage = await waitMessage(uploaded.data.eventId);
  assert.equal(uploadedMessage.text, caption);
  assert.ok(uploadedMessage.mentions.includes(BETA));
  assert.deepEqual(uploadedMessage.attachments, [
    {
      kind: "image",
      msgtype: "m.image",
      url: uploaded.data.url,
      name: "pic.png",
      mimetype: "image/png",
      size: imageBytes.length,
    },
  ]);

  // Plain external send keeps S1 shape (no attachments) and never resolves local paths.
  const uploadsBeforePlain = matrix.mediaUploads();
  const plainSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
    method: "POST",
    token: alphaFull,
    body: { text: `plain paths ${localImagePath} /etc/passwd C:\\Users\\test\\secret.png` },
  });
  assert.equal(plainSend.status, 201, JSON.stringify(plainSend.data));
  const plainMessage = await waitMessage(plainSend.data.eventId);
  assert.equal(Object.hasOwn(plainMessage, "attachments"), false);
  const plainEvent = matrix.roomEvents(ROOM_A).find((event) => event.event_id === plainSend.data.eventId);
  assert.equal(plainEvent.content.msgtype, "m.text");
  assert.equal(plainEvent.content.url, undefined);
  assert.equal(matrix.mediaUploads(), uploadsBeforePlain);

  // Download full + Range semantics + security headers.
  const full = await download(uploaded.data.url, { token: alphaRead });
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, imageBytes);
  assert.equal(full.headers.get("content-type"), "image/png");
  assert.equal(full.headers.get("cache-control"), "private, max-age=3600");
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(full.headers.get("content-length"), String(imageBytes.length));
  const rangeHead = await download(uploaded.data.url, {
    token: alphaRead,
    headers: { Range: "bytes=0-3" },
  });
  assert.equal(rangeHead.status, 206);
  assert.deepEqual(rangeHead.body, imageBytes.subarray(0, 4));
  assert.equal(rangeHead.headers.get("content-range"), `bytes 0-3/${imageBytes.length}`);
  assert.equal(rangeHead.headers.get("content-length"), "4");
  const rangeSuffix = await download(uploaded.data.url, {
    token: alphaRead,
    headers: { Range: "bytes=-4" },
  });
  assert.equal(rangeSuffix.status, 206);
  assert.deepEqual(rangeSuffix.body, imageBytes.subarray(imageBytes.length - 4));
  assert.equal(
    rangeSuffix.headers.get("content-range"),
    `bytes ${imageBytes.length - 4}-${imageBytes.length - 1}/${imageBytes.length}`,
  );
  const rangeOpen = await download(uploaded.data.url, {
    token: alphaRead,
    headers: { Range: "bytes=2-" },
  });
  assert.equal(rangeOpen.status, 206);
  assert.deepEqual(rangeOpen.body, imageBytes.subarray(2));
  assert.equal(
    rangeOpen.headers.get("content-range"),
    `bytes 2-${imageBytes.length - 1}/${imageBytes.length}`,
  );
  const rangeClamped = await download(uploaded.data.url, {
    token: alphaRead,
    headers: { Range: "bytes=0-999" },
  });
  assert.equal(rangeClamped.status, 206);
  assert.deepEqual(rangeClamped.body, imageBytes);
  assert.equal(
    rangeClamped.headers.get("content-range"),
    `bytes 0-${imageBytes.length - 1}/${imageBytes.length}`,
  );
  for (const invalidRange of ["bytes=999-", "bytes=5-2", "bytes=abc", "bytes=0-1,3-4"]) {
    const invalid = await download(uploaded.data.url, {
      token: alphaRead,
      headers: { Range: invalidRange },
    });
    assert.equal(invalid.status, 416, invalidRange);
    assert.equal(invalid.headers.get("content-range"), `bytes */${imageBytes.length}`);
    assert.equal(invalid.body.length, 0);
  }

  // Scope/auth/media visibility.
  const sendOnlyDownload = await download(uploaded.data.url, { token: alphaSendOnly });
  assert.equal(sendOnlyDownload.status, 403);
  assert.equal(JSON.parse(sendOnlyDownload.body.toString()).code, "insufficient_scope");
  assert.equal(JSON.parse(sendOnlyDownload.body.toString()).required, "agent:read");
  const noTokenDownload = await download(uploaded.data.url);
  assert.equal(noTokenDownload.status, 401);
  assert.equal(JSON.parse(noTokenDownload.body.toString()).code, "invalid_agent_token");
  const betaUpload = await upload(ROOM_B, betaFull, {
    filename: "beta.txt",
    contentType: "text/plain",
    data: Buffer.from("beta-secret").toString("base64"),
  });
  assert.equal(betaUpload.status, 201, JSON.stringify(betaUpload.data));
  const hiddenRoomMedia = await download(betaUpload.data.url, { token: alphaRead });
  assert.equal(hiddenRoomMedia.status, 404);
  const hiddenRoomBody = JSON.parse(hiddenRoomMedia.body.toString());
  assert.deepEqual(hiddenRoomBody, { error: "media not found", code: "media_not_found" });
  const otherUpload = await upload(ROOM_OTHER, otherFull, {
    filename: "other.txt",
    contentType: "text/plain",
    data: Buffer.from("other-tenant").toString("base64"),
  });
  assert.equal(otherUpload.status, 201, JSON.stringify(otherUpload.data));
  const hiddenCrossTenant = await download(otherUpload.data.url, { token: alphaRead });
  assert.equal(hiddenCrossTenant.status, 404);
  assert.deepEqual(JSON.parse(hiddenCrossTenant.body.toString()), hiddenRoomBody);
  const missingMedia = await download("mxc://localhost/missing", { token: alphaRead });
  assert.equal(missingMedia.status, 404);
  assert.deepEqual(JSON.parse(missingMedia.body.toString()), hiddenRoomBody);
  for (const badUri of [
    "",
    "https://example.invalid/x",
    "mxc://server",
    "mxc://server/",
    "mxc://server/a/b",
  ]) {
    const bad = await download(badUri, { token: alphaRead });
    assert.equal(bad.status, 400, badUri);
    assert.equal(JSON.parse(bad.body.toString()).code, "invalid_media_uri");
  }
  const noUri = await rawRequest(base, "/api/agent/v1/media", { token: alphaRead });
  assert.equal(noUri.status, 400);
  assert.equal(JSON.parse(noUri.body.toString()).code, "invalid_media_uri");

  // Download size limit.
  const bigBytes = Buffer.alloc(2000, 0x41);
  const bigUpload = await upload(ROOM_A, alphaFull, {
    filename: "big.bin",
    contentType: "application/octet-stream",
    data: bigBytes.toString("base64"),
  });
  assert.equal(bigUpload.status, 201, JSON.stringify(bigUpload.data));
  const tooBigDownload = await download(bigUpload.data.url, { token: alphaRead });
  assert.equal(tooBigDownload.status, 413);
  assert.deepEqual(JSON.parse(tooBigDownload.body.toString()), {
    error: "media too large",
    code: "media_too_large",
  });

  // Upload preconditions and validation.
  const roomAEventsBeforeFailures = matrix.roomEvents(ROOM_A).length;
  const gatewayUpload = await upload(ROOM_A, gatewayFull, {
    filename: "gw.txt",
    contentType: "text/plain",
    data: Buffer.from("gateway").toString("base64"),
  });
  assert.equal(gatewayUpload.status, 409);
  assert.equal(gatewayUpload.data.code, "agent_driven_by_gateway");
  assert.equal(matrix.roomEvents(ROOM_A).length, roomAEventsBeforeFailures);
  const nonMemberUpload = await upload(ROOM_B, alphaFull, {
    filename: "nope.txt",
    contentType: "text/plain",
    data: Buffer.from("nope").toString("base64"),
  });
  assert.equal(nonMemberUpload.status, 403);
  assert.equal(nonMemberUpload.data.code, "not_room_member");
  const crossTenantUpload = await upload(ROOM_OTHER, alphaFull, {
    filename: "nope.txt",
    contentType: "text/plain",
    data: Buffer.from("nope").toString("base64"),
  });
  assert.equal(crossTenantUpload.status, 404);
  assert.equal(crossTenantUpload.data.code, "room_not_found");
  const missingRoomUpload = await upload("!missing:localhost", alphaFull, {
    filename: "nope.txt",
    contentType: "text/plain",
    data: Buffer.from("nope").toString("base64"),
  });
  assert.equal(missingRoomUpload.status, 404);
  assert.equal(missingRoomUpload.data.code, "room_not_found");
  const readOnlyUpload = await upload(ROOM_A, alphaRead, {
    filename: "nope.txt",
    contentType: "text/plain",
    data: Buffer.from("nope").toString("base64"),
  });
  assert.equal(readOnlyUpload.status, 403);
  assert.equal(readOnlyUpload.data.code, "insufficient_scope");
  assert.equal(readOnlyUpload.data.required, "agent:send");
  const smallData = Buffer.from("small").toString("base64");
  const omittedThread = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/media`, {
    method: "POST",
    token: alphaFull,
    body: {
      filename: "default-thread.txt",
      contentType: "text/plain",
      data: smallData,
    },
  });
  assert.equal(omittedThread.status, 201, JSON.stringify(omittedThread.data));
  assert.equal(omittedThread.data.threadId, "main");
  const omittedMessage = await waitMessage(omittedThread.data.eventId);
  assert.equal(omittedMessage.threadId, "main");
  assert.equal(omittedMessage.attachments[0].name, "default-thread.txt");
  for (const [body, status, code] of [
    [{ contentType: "text/plain", data: smallData }, 400, "invalid_request"],
    [{ filename: "", contentType: "text/plain", data: smallData }, 400, "invalid_request"],
    [{ filename: "x".repeat(201), contentType: "text/plain", data: smallData }, 400, "invalid_request"],
    [{ filename: "a.txt", data: smallData }, 400, "invalid_request"],
    [{ filename: "a.txt", contentType: "", data: smallData }, 400, "invalid_request"],
    [{ filename: "a.txt", contentType: "x".repeat(121), data: smallData }, 400, "invalid_request"],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, text: "x".repeat(4001) },
      400,
      "text_too_long",
    ],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, threadId: "side" },
      400,
      "invalid_request",
    ],
    [{ filename: "a.txt", contentType: "text/plain", data: smallData, threadId: "" }, 400, "invalid_request"],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, threadId: "   " },
      400,
      "invalid_request",
    ],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, threadId: " main " },
      400,
      "invalid_request",
    ],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, threadId: null },
      400,
      "invalid_request",
    ],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, threadId: 123 },
      400,
      "invalid_request",
    ],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, threadId: true },
      400,
      "invalid_request",
    ],
    [
      {
        filename: "a.txt",
        contentType: "text/plain",
        data: smallData,
        threadId: { id: "main" },
      },
      400,
      "invalid_request",
    ],
    [
      { filename: "a.txt", contentType: "text/plain", data: smallData, threadId: ["main"] },
      400,
      "invalid_request",
    ],
    [{ filename: "a.txt", contentType: "text/plain", data: "" }, 400, "empty_file"],
    [{ filename: "a.txt", contentType: "text/plain" }, 400, "empty_file"],
    [{ filename: "a.txt", contentType: "text/plain", data: "!!!!" }, 400, "invalid_request"],
    [{ filename: "a.txt", contentType: "text/plain", data: "A" }, 400, "invalid_request"],
    [{ filename: "a.txt", contentType: "text/plain", data: 123 }, 400, "invalid_request"],
  ]) {
    const res = await upload(ROOM_A, alphaFull, body);
    assert.equal(res.status, status, JSON.stringify(body));
    assert.equal(res.data.code, code, JSON.stringify(body));
  }
  const overBytes = Buffer.alloc(1024 * 1024 + 1, 0x55);
  const overUpload = await upload(ROOM_A, alphaFull, {
    filename: "over.bin",
    contentType: "application/octet-stream",
    data: overBytes.toString("base64"),
  });
  assert.equal(overUpload.status, 413);
  assert.equal(overUpload.data.code, "file_too_large");
  assert.equal(matrix.roomEvents(ROOM_A).length, roomAEventsBeforeFailures + 1);
  const sendOnlyUpload = await upload(ROOM_A, alphaSendOnly, {
    filename: "sendonly.txt",
    contentType: "text/plain",
    data: Buffer.from("sendonly").toString("base64"),
  });
  assert.equal(sendOnlyUpload.status, 201, JSON.stringify(sendOnlyUpload.data));

  // msgtype/kind mapping and caption mentions.
  for (const [filename, contentType, data, expectedMsgtype, expectedKind] of [
    ["sound.mp3", "audio/mpeg", Buffer.from("ID3audio"), "m.audio", "audio"],
    ["clip.mp4", "video/mp4", Buffer.from("mp4video"), "m.video", "video"],
    ["doc.txt", "text/plain", Buffer.from("plain file"), "m.file", "file"],
    ["blob.bin", "application/octet-stream", Buffer.from("blob"), "m.file", "file"],
  ]) {
    const res = await upload(ROOM_A, alphaFull, {
      filename,
      contentType,
      data: data.toString("base64"),
      text: "@beta file",
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.msgtype, expectedMsgtype);
    const message = await waitMessage(res.data.eventId);
    assert.equal(message.attachments.length, 1);
    assert.equal(message.attachments[0].kind, expectedKind);
    assert.equal(message.attachments[0].msgtype, expectedMsgtype);
    assert.equal(message.attachments[0].name, filename);
    assert.ok(message.mentions.includes(BETA));
  }

  // Idempotency (in-memory for S2b; persisted store is S2d), concurrency and namespace isolation.
  const idemBody = {
    filename: "idem.txt",
    contentType: "text/plain",
    data: Buffer.from("idem-data").toString("base64"),
    text: "idem caption",
  };
  const uploadsBeforeIdem = matrix.mediaUploads();
  const eventsBeforeIdem = matrix.roomEvents(ROOM_A).length;
  const idemFirst = await upload(ROOM_A, alphaFull, idemBody, { "Idempotency-Key": "media-idem-1" });
  assert.equal(idemFirst.status, 201);
  const idemSecond = await upload(ROOM_A, alphaFull, idemBody, {
    "Idempotency-Key": "media-idem-1",
  });
  assert.equal(idemSecond.status, 200);
  assert.equal(idemSecond.data.eventId, idemFirst.data.eventId);
  assert.equal(idemSecond.data.url, idemFirst.data.url);
  assert.equal(matrix.mediaUploads(), uploadsBeforeIdem + 1);
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBeforeIdem + 1);
  const idemConflict = await upload(
    ROOM_A,
    alphaFull,
    { ...idemBody, text: "different payload" },
    { "Idempotency-Key": "media-idem-1" },
  );
  assert.equal(idemConflict.status, 409);
  assert.equal(idemConflict.data.code, "idempotency_conflict");
  assert.equal(matrix.mediaUploads(), uploadsBeforeIdem + 1);
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBeforeIdem + 1);
  const slowBody = {
    filename: "slow-idem.txt",
    contentType: "text/plain",
    data: Buffer.from("slow").toString("base64"),
  };
  const uploadsBeforeSlow = matrix.mediaUploads();
  const [slowA, slowB] = await Promise.all([
    upload(ROOM_A, alphaFull, slowBody, { "Idempotency-Key": "media-slow-1" }),
    upload(ROOM_A, alphaFull, slowBody, { "Idempotency-Key": "media-slow-1" }),
  ]);
  assert.deepEqual(
    [slowA.status, slowB.status].sort((a, b) => a - b),
    [200, 201],
  );
  assert.equal(slowA.data.eventId, slowB.data.eventId);
  assert.equal(matrix.mediaUploads(), uploadsBeforeSlow + 1);
  const sharedHeader = { "Idempotency-Key": "shared-key-1" };
  const sharedMedia = await upload(
    ROOM_A,
    alphaFull,
    {
      filename: "shared.txt",
      contentType: "text/plain",
      data: Buffer.from("shared-media").toString("base64"),
    },
    sharedHeader,
  );
  assert.equal(sharedMedia.status, 201, JSON.stringify(sharedMedia.data));
  const sharedSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_A)}/messages`, {
    method: "POST",
    token: alphaFull,
    headers: sharedHeader,
    body: { text: "shared send" },
  });
  assert.equal(sharedSend.status, 201, JSON.stringify(sharedSend.data));
  assert.notEqual(sharedSend.data.eventId, sharedMedia.data.eventId);

  // T-S2-7: upload caption with local paths only uploads the explicit bytes.
  const uploadsBeforePathUpload = matrix.mediaUploads();
  const eventsBeforePathUpload = matrix.roomEvents(ROOM_A).length;
  const pathCaption = `see ${localImagePath} and /tmp/secret.png and C:\\Users\\public\\hidden.png`;
  const pathUpload = await upload(ROOM_A, alphaFull, {
    filename: "note.txt",
    contentType: "text/plain",
    data: Buffer.from("explicit note bytes").toString("base64"),
    text: pathCaption,
  });
  assert.equal(pathUpload.status, 201, JSON.stringify(pathUpload.data));
  assert.equal(pathUpload.data.msgtype, "m.file");
  assert.equal(matrix.mediaUploads(), uploadsBeforePathUpload + 1);
  assert.equal(matrix.roomEvents(ROOM_A).length, eventsBeforePathUpload + 1);
  const pathEvent = matrix.roomEvents(ROOM_A).at(-1);
  assert.equal(pathEvent.content.url, pathUpload.data.url);
  assert.deepEqual(matrix.mediaBody(pathUpload.data.url), Buffer.from("explicit note bytes"));
  const pathMessage = await waitMessage(pathUpload.data.eventId);
  assert.equal(pathMessage.attachments.length, 1);
  assert.equal(pathMessage.attachments[0].name, "note.txt");

  // Audit contains agent_api media_upload without caption/base64/filename.
  const auditEntries = readFileSync(join(dataDir, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const uploadAudit = auditEntries.find(
    (entry) =>
      entry.kind === "agent_api" &&
      entry.action === "media_upload" &&
      entry.eventId === uploaded.data.eventId,
  );
  assert.ok(uploadAudit);
  assert.equal(uploadAudit.agentId, ALPHA);
  assert.equal(uploadAudit.roomId, ROOM_A);
  assert.equal(uploadAudit.status, 201);
  assert.ok(uploadAudit.tokenId);
  const mediaAuditJson = JSON.stringify(
    auditEntries.filter(
      (entry) =>
        (entry.kind === "agent_api" || entry.kind === "external_send") && entry.action === "media_upload",
    ),
  );
  assert.equal(mediaAuditJson.includes(caption), false);
  assert.equal(mediaAuditJson.includes(imageBytes.toString("base64")), false);
  assert.equal(mediaAuditJson.includes("pic.png"), false);

  // Human-uploaded attachment shows metadata; redacted message has no attachments.
  const humanBytes = Buffer.from("human-media-bytes");
  const humanUpload = await api(base, `/api/rooms/${encodeURIComponent(ROOM_A)}/upload`, {
    method: "POST",
    body: {
      filename: "human.png",
      contentType: "image/png",
      data: humanBytes.toString("base64"),
      text: "human caption",
    },
  });
  assert.equal(humanUpload.status, 200, JSON.stringify(humanUpload.data));
  const humanEventId = humanUpload.data.eventId;
  const humanMessage = await waitMessage(humanEventId);
  assert.equal(humanMessage.attachments?.length, 1);
  assert.equal(humanMessage.attachments[0].kind, "image");
  assert.equal(humanMessage.attachments[0].name, "human.png");
  assert.equal(humanMessage.attachments[0].size, humanBytes.length);
  const redactedRes = await api(
    base,
    `/api/rooms/${encodeURIComponent(ROOM_A)}/messages/${encodeURIComponent(humanEventId)}`,
    { method: "DELETE" },
  );
  assert.equal(redactedRes.status, 200, JSON.stringify(redactedRes.data));
  const redactedMessage = await waitFor(
    async () => {
      const res = await messagesOf();
      const found = res.data.messages.find((message) => message.eventId === humanEventId);
      return found?.redacted ? found : null;
    },
    "redacted attachment message",
    10_000,
  );
  assert.equal(Object.hasOwn(redactedMessage, "attachments"), false);

  // Process-mode gateway regression: externalSendMedia must be bridged over IPC.
  await stopApp(app.child);
  const processPort = await freePort();
  base = `http://127.0.0.1:${processPort}`;
  app = spawnApp(dataDir, processPort, {
    AGENT_IM_GATEWAY: "process",
    AGENT_IM_AGENT_API_MEDIA_MAX_BYTES: "1024",
    AGENT_IM_UPLOAD_MAX_MB: "1",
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
    `process-mode server ready\n${app.logs()}`,
    20_000,
  );
  const processBody = Buffer.from("process-mode-media");
  const processUpload = await upload(ROOM_A, alphaFull, {
    filename: "proc.txt",
    contentType: "text/plain",
    data: processBody.toString("base64"),
    text: "process upload",
  });
  assert.equal(processUpload.status, 201, `${JSON.stringify(processUpload.data)}\n${app.logs()}`);
  assert.equal(processUpload.data.roomId, ROOM_A);
  assert.equal(processUpload.data.msgtype, "m.file");
  const processEvent = matrix
    .roomEvents(ROOM_A)
    .find((event) => event.event_id === processUpload.data.eventId);
  assert.ok(processEvent, "process-mode upload emitted a Matrix message");
  assert.equal(processEvent.sender, ALPHA);
  assert.equal(processEvent.content.url, processUpload.data.url);
  assert.deepEqual(matrix.mediaBody(processUpload.data.url), processBody);
  const processDownload = await download(processUpload.data.url, { token: alphaRead });
  assert.equal(processDownload.status, 200);
  assert.deepEqual(processDownload.body, processBody);
  const processEventsBeforeGateway = matrix.roomEvents(ROOM_A).length;
  const processGatewayUpload = await upload(ROOM_A, gatewayFull, {
    filename: "gw.txt",
    contentType: "text/plain",
    data: Buffer.from("gateway").toString("base64"),
  });
  assert.equal(processGatewayUpload.status, 409);
  assert.equal(processGatewayUpload.data.code, "agent_driven_by_gateway");
  assert.equal(matrix.roomEvents(ROOM_A).length, processEventsBeforeGateway);
});
