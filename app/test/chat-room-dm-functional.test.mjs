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
const AGENT = "@helper:localhost";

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

test("chat, room, attachment, thread and DM API flows work end-to-end", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-chat-e2e-"));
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
      AGENT_IM_UPLOAD_MAX_MB: "1",
      AGENT_IM_UPLOAD_MAX_SESSIONS_PER_USER: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolveReady) => setTimeout(resolveReady, 100));
  }
  assert.ok(ready, `server failed to start:\n${logs}`);
  const token = await login(base, "admin", "admin-password");

  // Create a script agent (used as the DM/group target).
  const createdAgent = await apiJson(base, "/api/agents", {
    method: "POST",
    token,
    body: { username: "helper", displayName: "Helper", runtime: "script", templateId: "generic" },
  });
  assert.equal(createdAgent.status, 200, JSON.stringify(createdAgent.data));
  assert.equal(createdAgent.data.id, AGENT);

  // --- DM: create, dedupe existing, send, read ---
  const dm = await apiJson(base, "/api/rooms", {
    method: "POST",
    token,
    body: { kind: "dm", agentId: AGENT },
  });
  assert.equal(dm.status, 200, JSON.stringify(dm.data));
  const dmId = dm.data.room.id;
  const dmAgain = await apiJson(base, "/api/rooms", {
    method: "POST",
    token,
    body: { kind: "dm", agentId: AGENT },
  });
  assert.equal(dmAgain.status, 200);
  assert.equal(dmAgain.data.room.id, dmId);
  assert.equal(dmAgain.data.existing, true);

  // Concurrent DM creation for the same target must yield one room (no duplicates).
  const createdAgent2 = await apiJson(base, "/api/agents", {
    method: "POST",
    token,
    body: { username: "helper2", displayName: "Helper2", runtime: "script", templateId: "generic" },
  });
  assert.equal(createdAgent2.status, 200, JSON.stringify(createdAgent2.data));
  const agent2 = createdAgent2.data.id;
  const racing = await Promise.all(
    [1, 2, 3].map(() =>
      apiJson(base, "/api/rooms", { method: "POST", token, body: { kind: "dm", agentId: agent2 } }),
    ),
  );
  for (const item of racing) assert.equal(item.status, 200, JSON.stringify(item.data));
  const racingIds = new Set(racing.map((item) => item.data.room.id));
  assert.equal(racingIds.size, 1);
  const dm2Id = [...racingIds][0];

  // Leaving a DM as the master deletes it instead of failing with a service-human error.
  const leaveDm = await apiJson(base, `/api/rooms/${encodeURIComponent(dm2Id)}/leave`, {
    method: "POST",
    token,
    body: {},
  });
  assert.equal(leaveDm.status, 200, JSON.stringify(leaveDm.data));
  assert.equal(leaveDm.data.deleted, true);
  const bootAfterDm = await apiJson(base, "/api/bootstrap", { token });
  assert.equal(bootAfterDm.status, 200);
  assert.equal(
    (bootAfterDm.data.rooms ?? []).some((room) => room.id === dm2Id),
    false,
  );

  const dmMsg = await apiJson(base, `/api/rooms/${encodeURIComponent(dmId)}/messages`, {
    method: "POST",
    token,
    body: { text: "hello @helper in DM" },
  });
  assert.equal(dmMsg.status, 200, JSON.stringify(dmMsg.data));
  assert.deepEqual(dmMsg.data.mentions, [AGENT]);

  // --- Group: create, mention parsing, edit keeps mentions, reactions, undo ---
  const group = await apiJson(base, "/api/rooms", {
    method: "POST",
    token,
    body: { kind: "group", name: "chat-e2e", agentIds: [AGENT] },
  });
  assert.equal(group.status, 200, JSON.stringify(group.data));
  const groupId = group.data.room.id;

  const sent = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, {
    method: "POST",
    token,
    body: { text: "@helper 原始消息" },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.deepEqual(sent.data.mentions, [AGENT]);
  const msgId = sent.data.eventId;

  const edited = await apiJson(
    base,
    `/api/rooms/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(msgId)}`,
    {
      method: "PATCH",
      token,
      body: { text: "@helper 编辑后的消息" },
    },
  );
  assert.equal(edited.status, 200, JSON.stringify(edited.data));

  const reacted = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/reactions`, {
    method: "POST",
    token,
    body: { messageId: msgId, key: "👍" },
  });
  assert.equal(reacted.status, 200, JSON.stringify(reacted.data));

  let page = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, { token });
  assert.equal(page.status, 200, JSON.stringify(page.data));
  let target = page.data.messages.find((m) => m.id === msgId);
  assert.equal(target.text, "@helper 编辑后的消息");
  assert.equal(target.edited, true);
  assert.deepEqual(target.mentions, [AGENT], "edit must keep mentions");
  const reactionList = page.data.reactions[msgId] ?? [];
  assert.equal(reactionList.length, 1);
  const reactionEventId = reactionList[0].id;

  const unreact = await apiJson(
    base,
    `/api/rooms/${encodeURIComponent(groupId)}/reactions/${encodeURIComponent(reactionEventId)}`,
    { method: "DELETE", token },
  );
  assert.equal(unreact.status, 200, JSON.stringify(unreact.data));

  page = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, { token });
  assert.equal(page.status, 200);
  assert.deepEqual(page.data.reactions[msgId] ?? [], [], "removed reaction must disappear");

  // --- Attachment upload with caption mention + media download ---
  const payload = Buffer.from("hello attachment", "utf8").toString("base64");
  const upload = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload`, {
    method: "POST",
    token,
    body: { filename: "note.txt", contentType: "text/plain", data: payload, text: "@helper caption file" },
  });
  assert.equal(upload.status, 200, JSON.stringify(upload.data));
  assert.deepEqual(upload.data.mentions, [AGENT]);
  assert.equal(upload.data.message.msgtype, "m.file");
  const mxc = upload.data.message.url;
  const mediaRes = await fetch(`${base}/api/media?uri=${encodeURIComponent(mxc)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(mediaRes.status, 200);
  assert.equal(await mediaRes.text(), "hello attachment");

  // --- Audio/video attachments + configurable limit + chunked upload + Range ---
  const bootUpload = await apiJson(base, "/api/bootstrap", { token });
  assert.equal(bootUpload.data.upload.maxMb, 1);
  assert.equal(bootUpload.data.upload.maxBytes, 1024 * 1024);
  assert.equal(bootUpload.data.upload.chunkBytes, 1024 * 1024);

  const audioUpload = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload`, {
    method: "POST",
    token,
    body: {
      filename: "clip.mp3",
      contentType: "audio/mpeg",
      data: Buffer.from("fake-audio-bytes", "utf8").toString("base64"),
      text: "voice note",
    },
  });
  assert.equal(audioUpload.status, 200, JSON.stringify(audioUpload.data));
  assert.equal(audioUpload.data.message.msgtype, "m.audio");
  assert.equal(audioUpload.data.message.fileInfo.mimetype, "audio/mpeg");
  const audioMedia = await fetch(
    `${base}/api/media?uri=${encodeURIComponent(audioUpload.data.message.url)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert.equal(audioMedia.status, 200);
  assert.equal(audioMedia.headers.get("content-type"), "audio/mpeg");
  assert.equal(audioMedia.headers.get("accept-ranges"), "bytes");
  const messagesAfterMedia = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, {
    token,
  });
  const audioMessage = messagesAfterMedia.data.messages.find((m) => m.id === audioUpload.data.eventId);
  assert.equal(audioMessage?.msgtype, "m.audio", "audio message survives timeline normalization");
  assert.equal(audioMessage?.fileInfo?.mimetype, "audio/mpeg");

  const videoUpload = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload`, {
    method: "POST",
    token,
    body: {
      filename: "demo.mp4",
      contentType: "video/mp4",
      data: Buffer.from("fake-video-bytes", "utf8").toString("base64"),
      text: "demo video",
    },
  });
  assert.equal(videoUpload.status, 200, JSON.stringify(videoUpload.data));
  assert.equal(videoUpload.data.message.msgtype, "m.video");
  const videoPage = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, { token });
  const videoMessage = videoPage.data.messages.find((m) => m.id === videoUpload.data.eventId);
  assert.equal(videoMessage?.msgtype, "m.video", "video message survives timeline normalization");
  const videoMedia = await fetch(
    `${base}/api/media?uri=${encodeURIComponent(videoUpload.data.message.url)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert.equal(videoMedia.status, 200);
  assert.equal(videoMedia.headers.get("content-type"), "video/mp4");

  // Range requests support inline seeking for audio/video players.
  const rangeRes = await fetch(`${base}/api/media?uri=${encodeURIComponent(audioUpload.data.message.url)}`, {
    headers: { Authorization: `Bearer ${token}`, Range: "bytes=2-5" },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-range"), "bytes 2-5/16");
  assert.equal(await rangeRes.text(), "ke-a");
  const badRange = await fetch(`${base}/api/media?uri=${encodeURIComponent(audioUpload.data.message.url)}`, {
    headers: { Authorization: `Bearer ${token}`, Range: "bytes=99-120" },
  });
  assert.equal(badRange.status, 416);

  // Chunked upload with offset validation and signed-size guard.
  const chunkInit = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload/init`, {
    method: "POST",
    token,
    body: {
      filename: "chunked.bin",
      contentType: "application/octet-stream",
      size: 10,
      text: "chunked @helper",
    },
  });
  assert.equal(chunkInit.status, 200, JSON.stringify(chunkInit.data));
  assert.equal(chunkInit.data.chunkBytes, 1024 * 1024);
  const uploadId = chunkInit.data.uploadId;
  const putChunk = async (offset, bytes) => {
    const res = await fetch(
      `${base}/api/rooms/${encodeURIComponent(groupId)}/upload/${encodeURIComponent(uploadId)}?offset=${offset}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
        },
        body: Buffer.from(bytes),
      },
    );
    let data;
    try {
      data = await res.json();
    } catch {
      // non-JSON error body
    }
    return { status: res.status, data };
  };
  // Missing offset is rejected with 400 (never appends to offset 0 implicitly).
  const missingOffset = await fetch(
    `${base}/api/rooms/${encodeURIComponent(groupId)}/upload/${encodeURIComponent(uploadId)}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
      },
      body: Buffer.from("zz"),
    },
  );
  assert.equal(missingOffset.status, 400);
  assert.match(String((await missingOffset.json()).error), /offset/i);

  // Per-user session quota: another init while this one is active returns 429
  // without evicting the active session.
  const overQuota = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload/init`, {
    method: "POST",
    token,
    body: { filename: "second.bin", contentType: "application/octet-stream", size: 4, text: "" },
  });
  assert.equal(overQuota.status, 429, JSON.stringify(overQuota.data));
  const c1 = await putChunk(0, "abcd");
  assert.equal(c1.status, 200, JSON.stringify(c1.data));
  assert.equal(c1.data.received, 4);
  const wrongOffset = await putChunk(99, "zz");
  assert.equal(wrongOffset.status, 409);
  assert.equal(wrongOffset.data.received, 4);
  const c2 = await putChunk(4, "efghij");
  assert.equal(c2.status, 200, JSON.stringify(c2.data));
  assert.equal(c2.data.received, 10);
  const completed = await apiJson(
    base,
    `/api/rooms/${encodeURIComponent(groupId)}/upload/${encodeURIComponent(uploadId)}/complete`,
    { method: "POST", token, body: { text: "chunked @helper" } },
  );
  assert.equal(completed.status, 200, JSON.stringify(completed.data));
  assert.deepEqual(completed.data.mentions, [AGENT]);
  assert.equal(completed.data.message.fileInfo.size, 10);
  const chunkMedia = await fetch(`${base}/api/media?uri=${encodeURIComponent(completed.data.message.url)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(chunkMedia.status, 200);
  assert.equal(await chunkMedia.text(), "abcdefghij");

  const tooBigInit = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload/init`, {
    method: "POST",
    token,
    body: {
      filename: "too-big.bin",
      contentType: "application/octet-stream",
      size: 1024 * 1024 + 1,
      text: "",
    },
  });
  assert.equal(tooBigInit.status, 400);
  assert.match(String(tooBigInit.data?.error ?? ""), /1MB/);

  const tooBigSingle = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload`, {
    method: "POST",
    token,
    body: {
      filename: "too-big.bin",
      contentType: "application/octet-stream",
      data: Buffer.alloc(1024 * 1024 + 1, 1).toString("base64"),
      text: "",
    },
  });
  assert.equal(tooBigSingle.status, 400);
  assert.match(String(tooBigSingle.data?.error ?? ""), /1MB/);

  // --- Thread reply + thread view ---
  const threadReply = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, {
    method: "POST",
    token,
    body: { text: "thread reply", threadId: msgId },
  });
  assert.equal(threadReply.status, 200, JSON.stringify(threadReply.data));
  const thread = await apiJson(
    base,
    `/api/rooms/${encodeURIComponent(groupId)}/threads/${encodeURIComponent(msgId)}`,
    { token },
  );
  assert.equal(thread.status, 200, JSON.stringify(thread.data));
  assert.equal(
    thread.data.messages.some((m) => m.text === "thread reply"),
    true,
    "thread view lists the reply",
  );

  // --- Search finds the edited text ---
  const search = await apiJson(base, "/api/search?q=" + encodeURIComponent("编辑后的消息"), { token });
  assert.equal(search.status, 200, JSON.stringify(search.data));
  assert.equal(
    search.data.results.some((item) => item.message.id === msgId),
    true,
    "search finds the edited message",
  );

  // --- Reply reference + redaction tombstone ---
  const reply = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, {
    method: "POST",
    token,
    body: { text: "reply text", replyTo: msgId },
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal(reply.data.message.replyTo, msgId);
  const toRedact = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, {
    method: "POST",
    token,
    body: { text: "will be recalled" },
  });
  assert.equal(toRedact.status, 200);
  const recalled = await apiJson(
    base,
    `/api/rooms/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(toRedact.data.eventId)}`,
    { method: "DELETE", token },
  );
  assert.equal(recalled.status, 200, JSON.stringify(recalled.data));
  page = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages`, { token });
  const tomb = page.data.messages.find((m) => m.id === toRedact.data.eventId);
  assert.equal(tomb.redacted, true);
  assert.equal(tomb.text, "");
  const replyView = page.data.messages.find((m) => m.id === reply.data.eventId);
  assert.equal(replyView.replyTo, msgId);

  // --- Pagination walks older pages without duplicates ---
  const allIds = new Set();
  let cursor = null;
  for (let pageNo = 0; pageNo < 10; pageNo += 1) {
    const q = cursor ? `?limit=2&from=${encodeURIComponent(cursor)}` : "?limit=2";
    const p = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/messages${q}`, { token });
    assert.equal(p.status, 200, JSON.stringify(p.data));
    for (const m of p.data.messages) allIds.add(m.id);
    if (!p.data.next) break;
    cursor = p.data.next;
  }
  assert.equal(allIds.has(msgId), true);
  assert.equal(allIds.has(reply.data.eventId), true);

  // --- Room settings + member remove/add ---
  const patched = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}`, {
    method: "PATCH",
    token,
    body: { speakingMode: "lead", leaderId: AGENT, visibility: "private", invitePolicy: "owner" },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  const boot = await apiJson(base, "/api/bootstrap", { token });
  const bootRoom = (boot.data.rooms ?? []).find((r) => r.id === groupId);
  assert.ok(bootRoom, "group appears in bootstrap");
  assert.equal(bootRoom.speakingMode, "lead");
  assert.equal(bootRoom.leaderId, AGENT);
  assert.equal(bootRoom.visibility, "private");
  assert.equal(bootRoom.invitePolicy, "owner");

  const removed = await apiJson(
    base,
    `/api/rooms/${encodeURIComponent(groupId)}/members/${encodeURIComponent(AGENT)}`,
    { method: "DELETE", token },
  );
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const reAdded = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/members`, {
    method: "POST",
    token,
    body: { agentIds: [AGENT] },
  });
  assert.equal(reAdded.status, 200, JSON.stringify(reAdded.data));

  // --- Attachment hardening: HTML uploads are sandboxed, unauth media denied ---
  const htmlUpload = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload`, {
    method: "POST",
    token,
    body: {
      filename: "x.html",
      contentType: "text/html",
      data: Buffer.from("<script>alert(1)</script>", "utf8").toString("base64"),
      text: "",
    },
  });
  assert.equal(htmlUpload.status, 200, JSON.stringify(htmlUpload.data));
  const htmlMedia = await fetch(`${base}/api/media?uri=${encodeURIComponent(htmlUpload.data.message.url)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(htmlMedia.status, 200);
  assert.match(htmlMedia.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.equal(htmlMedia.headers.get("x-content-type-options"), "nosniff");
  const unauthMedia = await fetch(`${base}/api/media?uri=${encodeURIComponent(htmlUpload.data.message.url)}`);
  assert.equal(unauthMedia.status, 401);

  // --- Empty upload rejected ---
  const emptyUpload = await apiJson(base, `/api/rooms/${encodeURIComponent(groupId)}/upload`, {
    method: "POST",
    token,
    body: { filename: "empty.txt", contentType: "text/plain", data: "", text: "" },
  });
  assert.equal(emptyUpload.status, 400);

  // --- DELETE awaiting task: explicit verify-or-cancel hint ---
  const awaitingTask = await apiJson(base, "/api/tasks", {
    method: "POST",
    token,
    body: { title: "awaiting delete hint" },
  });
  assert.equal(awaitingTask.status, 200, JSON.stringify(awaitingTask.data));
  const awaitingTaskId = awaitingTask.data.id;
  const movedToAwaiting = await apiJson(base, `/api/tasks/${encodeURIComponent(awaitingTaskId)}`, {
    method: "PATCH",
    token,
    body: { status: "awaiting" },
  });
  assert.equal(movedToAwaiting.status, 200, JSON.stringify(movedToAwaiting.data));
  const deleteAwaiting = await apiJson(base, `/api/tasks/${encodeURIComponent(awaitingTaskId)}`, {
    method: "DELETE",
    token,
  });
  assert.equal(deleteAwaiting.status, 409);
  assert.match(
    String(deleteAwaiting.data?.error ?? ""),
    /awaiting verification; verify it or cancel it first/,
  );
});
