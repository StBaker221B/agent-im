import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ALICE = "@alice:localhost";
const BOB = "@bob:localhost";

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

function createFakeMatrix() {
  const rooms = new Map();
  const tokens = new Map([
    ["token-alice", ALICE],
    ["token-bob", BOB],
  ]);
  const eventRoom = new WeakMap();
  const control = { searchOverride: null, failMessages: false };
  let seq = 0;

  const addRoom = ({ id, name = id, members = [ALICE], tenantId = "default" }) => {
    const room = { id, name, members: new Set(members), tenantId, events: [] };
    rooms.set(id, room);
    return room;
  };
  const addEvent = (roomId, event) => {
    const room = rooms.get(roomId);
    seq += 1;
    const ev = {
      type: "m.room.message",
      event_id: `$ev${seq}`,
      sender: ALICE,
      origin_server_ts: 1700000000000 + seq * 1000,
      content: { msgtype: "m.text", body: "" },
      ...event,
    };
    eventRoom.set(ev, roomId);
    room.events.push(ev);
    return ev;
  };
  const textOf = (ev) => {
    const content = ev.content ?? {};
    if (content["m.relates_to"]?.rel_type === "m.replace" && content["m.new_content"]) {
      return String(content["m.new_content"].body ?? "");
    }
    return String(content.body ?? "");
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/_matrix\/(?:client|media)\/(?:v3|v1)/, "");
    const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const user = tokens.get(token) ?? ALICE;
    const body = raw && req.headers["content-type"]?.includes("json") ? JSON.parse(raw) : {};
    const json = (status, payload) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(payload));
    };

    if (req.method === "GET" && path === "/account/whoami") {
      return json(200, { user_id: user });
    }
    if (req.method === "GET" && path === "/joined_rooms") {
      return json(200, { joined_rooms: [] });
    }
    if (req.method === "GET" && path === "/sync") {
      return json(200, { next_batch: "s1", rooms: { join: {} }, presence: { events: [] } });
    }
    if (req.method === "GET" && path === "/capabilities") {
      return json(200, { capabilities: {} });
    }
    if (req.method === "POST" && path === "/login") {
      const username = body.identifier?.user ?? body.user ?? "alice";
      const accessToken = `token-${username}`;
      tokens.set(accessToken, `@${username}:localhost`);
      return json(200, { user_id: `@${username}:localhost`, access_token: accessToken });
    }
    if (req.method === "POST" && path === "/search") {
      const nextBatch = url.searchParams.get("next_batch");
      if (control.searchOverride) {
        try {
          const custom = await control.searchOverride({ body, nextBatch, url });
          if (custom !== undefined) return json(custom?.status ?? 200, custom?.body ?? custom);
        } catch {
          return json(500, { errcode: "M_UNKNOWN", error: "override failure" });
        }
      }
      const roomEvents = body.search_categories?.room_events ?? {};
      const filter = roomEvents.filter ?? {};
      const term = String(roomEvents.search_term ?? "").toLowerCase();
      const limit = Math.max(1, Math.min(100, Number(filter.limit) || 10));
      const roomFilter = Array.isArray(filter.rooms) ? new Set(filter.rooms) : null;
      const senderFilter = Array.isArray(filter.senders) ? new Set(filter.senders) : null;
      let rawCount = 0;
      const matched = [];
      for (const room of rooms.values()) {
        for (const ev of room.events) {
          if (ev.type !== "m.room.message") continue;
          if (!term || !textOf(ev).toLowerCase().includes(term)) continue;
          rawCount += 1;
          if (ev.unsigned?.redacted_because) continue;
          if (roomFilter && !roomFilter.has(room.id)) continue;
          if (senderFilter && !senderFilter.has(ev.sender)) continue;
          matched.push(ev);
        }
      }
      matched.sort(
        (a, b) =>
          (b.origin_server_ts ?? 0) - (a.origin_server_ts ?? 0) ||
          String(b.event_id).localeCompare(String(a.event_id)),
      );
      const offset = Math.max(0, Number(nextBatch) || 0);
      const page = matched.slice(offset, offset + limit);
      const next = offset + limit < matched.length ? String(offset + limit) : undefined;
      return json(200, {
        search_categories: {
          room_events: {
            count: rawCount,
            results: page.map((ev) => ({
              result: { ...ev, room_id: eventRoom.get(ev) },
            })),
            ...(next ? { next_batch: next } : {}),
          },
        },
      });
    }
    if (req.method === "GET" && /^\/rooms\/[^/]+\/messages$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      if (control.failMessages) {
        return json(500, { errcode: "M_UNKNOWN", error: "messages failure" });
      }
      const room = rooms.get(roomId);
      if (!room) return json(404, { errcode: "M_NOT_FOUND", error: "no room" });
      const limit = Math.max(1, Number(url.searchParams.get("limit")) || 50);
      const offset = Math.max(0, Number(url.searchParams.get("from")) || 0);
      const sorted = [...room.events].sort(
        (a, b) =>
          (b.origin_server_ts ?? 0) - (a.origin_server_ts ?? 0) ||
          String(b.event_id).localeCompare(String(a.event_id)),
      );
      // MatrixClient.getMessagesPage reverses the chunk, so return oldest-first
      // within the page to present chronological order after normalization.
      const page = sorted.slice(offset, offset + limit).reverse();
      const next = offset + limit < sorted.length ? String(offset + limit) : undefined;
      return json(200, {
        chunk: page,
        start: String(offset),
        ...(next ? { end: next } : {}),
      });
    }
    if (req.method === "GET" && /^\/rooms\/[^/]+\/event\/[^/]+$/.test(path)) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[2]);
      const eventId = decodeURIComponent(parts[4]);
      const ev = (rooms.get(roomId)?.events ?? []).find((item) => item.event_id === eventId);
      if (!ev) return json(404, { errcode: "M_NOT_FOUND", error: "not found" });
      return json(200, ev);
    }
    if (req.method === "GET" && /^\/rooms\/[^/]+\/joined_members$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const joined = {};
      for (const member of rooms.get(roomId)?.members ?? []) joined[member] = {};
      return json(200, { joined });
    }
    if (req.method === "GET" && /^\/rooms\/[^/]+\/state\/m\.room\.name$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      return json(200, { name: rooms.get(roomId)?.name ?? roomId });
    }
    if (req.method === "GET" && /^\/rooms\/[^/]+\/relations\//.test(path)) {
      return json(404, { errcode: "M_NOT_FOUND", error: "not found" });
    }
    return json(200, {});
  });

  return {
    rooms,
    control,
    addRoom,
    addEvent,
    async listen() {
      await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
      return server.address().port;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

async function startSearchApp(t, { matrix, env = {} }) {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-search-api-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const roomState = [...matrix.rooms.values()].map((room) => ({
    id: room.id,
    kind: "group",
    name: room.name,
    mode: "brief",
    memberIds: [...room.members],
    ownerId: ALICE,
    invitePolicy: "members",
    tenantId: room.tenantId,
    createdAt: new Date().toISOString(),
    lastReadTs: 0,
  }));
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      homeserver: `http://127.0.0.1:${matrix.port}`,
      serverName: "localhost",
      human: {
        id: ALICE,
        name: "alice",
        displayName: "Alice",
        tenantId: "default",
        accessToken: "token-alice",
      },
      agents: [],
      rooms: roomState,
    }),
  );
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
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
      AGENT_IM_SEARCH_RATE_LIMIT: String(env.searchRateLimit ?? 1000),
      AGENT_IM_SEARCH_CONCURRENCY: String(env.searchConcurrency ?? 2),
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: base,
      AGENT_IM_PEER_PING_MS: "0",
      AGENT_IM_AGENT_SELF_CHECK_MS: "0",
      AGENT_IM_ORG_NETWORK: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolveExit) => {
        child.once("exit", resolveExit);
        setTimeout(resolveExit, 2000);
      });
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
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
  return { base, dataDir, getLogs: () => logs };
}

async function getJson(base, path) {
  const res = await fetch(base + path);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

async function startFixture(t, { rooms, events = [], env = {} }) {
  const matrix = createFakeMatrix();
  for (const room of rooms) matrix.addRoom(room);
  for (const event of events) matrix.addEvent(event.roomId, event);
  const port = await matrix.listen();
  t.after(() => matrix.close());
  const app = await startSearchApp(t, { matrix: { ...matrix, port }, env });
  return { matrix, ...app };
}

test("search S1 contract: filters, categories, permissions, validation and empty query", async (t) => {
  const { base } = await startFixture(t, {
    rooms: [
      { id: "!r1:localhost", name: "Room One", members: [ALICE, BOB] },
      { id: "!r2:localhost", name: "Room Two", members: [ALICE] },
      { id: "!other:localhost", name: "Private", members: [BOB] },
      { id: "!tenant:localhost", name: "Tenant", members: [ALICE], tenantId: "other" },
    ],
    events: [
      {
        roomId: "!r1:localhost",
        event_id: "$m1",
        sender: ALICE,
        origin_server_ts: 1000,
        content: { msgtype: "m.text", body: "hello alpha world" },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$m2",
        sender: BOB,
        origin_server_ts: 2000,
        content: { msgtype: "m.text", body: "hello alpha request", "com.agentim.intent": "tool_request" },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$m3",
        sender: ALICE,
        origin_server_ts: 3000,
        content: { msgtype: "m.file", body: "hello alpha file", url: "mxc://localhost/f1" },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$m4",
        sender: ALICE,
        origin_server_ts: 4000,
        content: { msgtype: "m.text", body: "hello alpha task", "com.agentim.task_id": "t1" },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$m5",
        sender: BOB,
        origin_server_ts: 5000,
        content: { msgtype: "m.text", body: "hello alpha approval", "com.agentim.intent": "ask_human" },
      },
      {
        roomId: "!r2:localhost",
        event_id: "$m6",
        sender: ALICE,
        origin_server_ts: 1500,
        content: { msgtype: "m.text", body: "hello alpha room2" },
      },
      {
        roomId: "!other:localhost",
        event_id: "$m7",
        sender: BOB,
        origin_server_ts: 2500,
        content: { msgtype: "m.text", body: "hello alpha secret" },
      },
      {
        roomId: "!tenant:localhost",
        event_id: "$m8",
        sender: ALICE,
        origin_server_ts: 2600,
        content: { msgtype: "m.text", body: "hello alpha tenant" },
      },
    ],
  });

  let res = await getJson(base, "/api/search?q=hello");
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.query, "hello");
  assert.equal(res.data.total, res.data.results.length);
  assert.equal(res.data.visible, res.data.results.length);
  assert.equal(res.data.totalExact, false);
  assert.equal(res.data.hasMore, Boolean(res.data.nextCursor));
  assert.equal(res.data.source, "matrix+scan");
  assert.equal(res.data.degraded, false);
  assert.deepEqual(res.data.filters, { roomId: null, sender: null, from: null, to: null, type: [] });
  assert.deepEqual(res.data.results.map((item) => item.message.id).sort(), [
    "$m1",
    "$m2",
    "$m3",
    "$m4",
    "$m5",
    "$m6",
  ]);
  assert.equal(
    res.data.results.every((item) => typeof item.category === "string"),
    true,
  );
  assert.equal("count" in res.data, false);
  assert.ok(res.data.scanned && typeof res.data.scanned.rooms === "number");
  assert.equal(JSON.stringify(res.data).includes("token-alice"), false);

  res = await getJson(base, "/api/search?q=hello&type=attachment");
  assert.deepEqual(
    res.data.results.map((item) => item.message.id),
    ["$m3"],
  );
  assert.equal(res.data.results[0].category, "attachment");

  res = await getJson(base, "/api/search?q=hello&type=request,approval");
  assert.deepEqual(res.data.results.map((item) => item.message.id).sort(), ["$m2", "$m5"]);
  assert.equal(res.data.results.find((item) => item.message.id === "$m2").category, "request");
  assert.equal(res.data.results.find((item) => item.message.id === "$m5").category, "approval");

  res = await getJson(base, "/api/search?q=hello&type=task");
  assert.deepEqual(
    res.data.results.map((item) => item.message.id),
    ["$m4"],
  );

  res = await getJson(base, `/api/search?q=hello&sender=${encodeURIComponent(BOB)}`);
  assert.deepEqual(res.data.results.map((item) => item.message.id).sort(), ["$m2", "$m5"]);

  res = await getJson(base, "/api/search?q=hello&from=2000&to=4000");
  assert.deepEqual(res.data.results.map((item) => item.message.id).sort(), ["$m2", "$m3", "$m4"]);

  res = await getJson(base, "/api/search?q=hello&roomId=" + encodeURIComponent("!r1:localhost"));
  assert.deepEqual(res.data.results.map((item) => item.message.id).sort(), [
    "$m1",
    "$m2",
    "$m3",
    "$m4",
    "$m5",
  ]);
  assert.equal(res.data.filters.roomId, "!r1:localhost");

  res = await getJson(base, "/api/search?q=hello&roomId=" + encodeURIComponent("!other:localhost"));
  assert.equal(res.status, 404);
  assert.equal(res.data.error, "room not found");
  res = await getJson(base, "/api/search?q=hello&roomId=" + encodeURIComponent("!tenant:localhost"));
  assert.equal(res.status, 404);
  res = await getJson(base, "/api/search?q=&roomId=" + encodeURIComponent("!missing:localhost"));
  assert.equal(res.status, 404);

  res = await getJson(base, "/api/search?q=&roomId=" + encodeURIComponent("!r1:localhost"));
  assert.equal(res.status, 200);
  assert.equal(res.data.total, 0);
  assert.equal(res.data.visible, 0);
  assert.equal(res.data.totalExact, true);
  assert.equal(res.data.hasMore, false);
  assert.equal(res.data.nextCursor, null);
  assert.deepEqual(res.data.results, []);

  for (const [qs, code] of [
    ["q=hello&sender=alice", "invalid_sender"],
    ["q=hello&from=10&to=5", "invalid_time_range"],
    ["q=hello&from=abc", "invalid_time_range"],
    ["q=hello&type=wat", "invalid_type"],
    [`q=${"x".repeat(257)}`, "invalid_query"],
    ["q=hello&cursor=not-base64!", "invalid_cursor"],
  ]) {
    const bad = await getJson(base, `/api/search?${qs}`);
    assert.equal(bad.status, 400, qs);
    assert.equal(bad.data.error, code, qs);
  }
  res = await getJson(base, "/api/search?q=hello&sender=" + encodeURIComponent("@nobody:localhost"));
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.results, []);
  assert.equal(res.data.total, 0);
});

test("search S1 pagination avoids duplicates across Matrix + scan supplement and validates cursor fingerprint", async (t) => {
  const events = [];
  for (let i = 1; i <= 30; i += 1) {
    events.push({
      roomId: "!r1:localhost",
      event_id: `$p${String(i).padStart(2, "0")}`,
      sender: ALICE,
      origin_server_ts: 1700000000000 + i * 1000,
      content: { msgtype: "m.text", body: `page item ${i}` },
    });
  }
  const { base } = await startFixture(t, {
    rooms: [{ id: "!r1:localhost", name: "Room One", members: [ALICE, BOB] }],
    events,
  });
  const baseQuery = `/api/search?q=page&roomId=${encodeURIComponent("!r1:localhost")}&limit=5&pages=1`;
  let res = await getJson(base, baseQuery);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.hasMore, true);
  assert.ok(res.data.nextCursor);
  assert.ok(res.data.results.length <= 25);
  assert.equal(res.data.total, res.data.results.length);
  const cursor = res.data.nextCursor;
  const allKeys = [];
  for (const item of res.data.results) allKeys.push(`${item.room.id}|${item.message.id}`);
  assert.equal(new Set(allKeys).size, allKeys.length);
  const collected = [...allKeys];
  let nextCursor = res.data.nextCursor;
  let guard = 0;
  while (nextCursor && guard < 20) {
    guard += 1;
    const page = await getJson(base, `${baseQuery}&cursor=${encodeURIComponent(nextCursor)}`);
    assert.equal(page.status, 200, JSON.stringify(page.data));
    assert.equal(page.data.total, page.data.results.length);
    assert.equal(page.data.visible, page.data.results.length);
    assert.equal(page.data.totalExact, false);
    const times = page.data.results.map((item) => item.message.createdAt ?? 0);
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i - 1] >= times[i]);
    for (const item of page.data.results) {
      const key = `${item.room.id}|${item.message.id}`;
      assert.equal(collected.includes(key), false, `duplicate ${key}`);
      collected.push(key);
    }
    nextCursor = page.data.nextCursor;
  }
  assert.equal(nextCursor, null);
  assert.equal(collected.length, 30);
  assert.equal(new Set(collected).size, 30);

  const wrongQuery = await getJson(
    base,
    `/api/search?q=other&roomId=${encodeURIComponent("!r1:localhost")}&cursor=${encodeURIComponent(cursor)}`,
  );
  assert.equal(wrongQuery.status, 400);
  assert.equal(wrongQuery.data.error, "invalid_cursor");
  const wrongFilter = await getJson(
    base,
    `/api/search?q=page&roomId=${encodeURIComponent("!r1:localhost")}&type=task&cursor=${encodeURIComponent(cursor)}`,
  );
  assert.equal(wrongFilter.status, 400);
  assert.equal(wrongFilter.data.error, "invalid_cursor");

  const legacy = await getJson(base, `${baseQuery}&cursor=0`);
  assert.equal(legacy.status, 200, JSON.stringify(legacy.data));
  assert.equal(legacy.data.warnings.includes("legacy_cursor"), true);
  assert.equal(legacy.data.results.length, 5);
  assert.equal(legacy.data.results[0].message.id, "$p30");
  assert.ok(legacy.data.nextCursor);
  const decodedNext = await getJson(
    base,
    `${baseQuery}&cursor=${encodeURIComponent(legacy.data.nextCursor)}`,
  );
  assert.equal(decodedNext.status, 200);
  assert.equal(decodedNext.data.results[0].message.id, "$p25");
});

test("search S1 scan fallback covers Chinese literals, thread replies and clearedAt", async (t) => {
  const now = Date.now();
  const { base, matrix } = await startFixture(t, {
    rooms: [
      { id: "!r1:localhost", name: "Room One", members: [ALICE, BOB] },
      { id: "!other:localhost", name: "Private", members: [BOB] },
    ],
    events: [
      {
        roomId: "!r1:localhost",
        event_id: "$a",
        sender: ALICE,
        origin_server_ts: now - 5000,
        content: { msgtype: "m.text", body: "星河漫游 在房间" },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$root",
        sender: ALICE,
        origin_server_ts: now - 4000,
        content: { msgtype: "m.text", body: "thread root" },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$thread",
        sender: BOB,
        origin_server_ts: now - 3000,
        content: {
          msgtype: "m.text",
          body: "线程回复 zebra 星河",
          "m.relates_to": { rel_type: "m.thread", event_id: "$root", "m.in_reply_to": { event_id: "$root" } },
        },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$b",
        sender: BOB,
        origin_server_ts: now - 2000,
        content: { msgtype: "m.text", body: "星河 清理前" },
      },
      {
        roomId: "!other:localhost",
        event_id: "$secret",
        sender: BOB,
        origin_server_ts: now - 1000,
        content: { msgtype: "m.text", body: "星河 secret" },
      },
    ],
  });
  matrix.control.searchOverride = () => {
    throw new Error("matrix down");
  };
  let res = await getJson(base, "/api/search?q=" + encodeURIComponent("星河"));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.source, "scan");
  assert.equal(res.data.degraded, true);
  assert.equal(res.data.warnings.includes("matrix_failed"), true);
  assert.equal(res.data.total, res.data.results.length);
  assert.equal(res.data.totalExact, false);
  assert.deepEqual(
    res.data.results.map((item) => item.message.id),
    ["$b", "$thread", "$a"],
  );
  const thread = res.data.results.find((item) => item.message.id === "$thread");
  assert.equal(thread.message.threadId, "$root");
  assert.equal(
    res.data.results.some((item) => item.message.id === "$secret"),
    false,
  );

  const cleared = await fetch(`${base}/api/rooms/${encodeURIComponent("!r1:localhost")}/clear`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(cleared.status, 200);
  res = await getJson(base, "/api/search?q=" + encodeURIComponent("星河"));
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.results, []);
  assert.equal(res.data.total, 0);
  assert.equal(res.data.visible, 0);
  assert.equal(res.data.totalExact, false);
  assert.equal(res.data.warnings.includes("matrix_failed"), true);

  matrix.control.failMessages = true;
  res = await getJson(base, "/api/search?q=" + encodeURIComponent("星河"));
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.results, []);
  assert.equal(res.data.warnings.includes("matrix_failed"), true);
  assert.equal(res.data.warnings.includes("scan_partial"), true);
  assert.equal(res.data.warnings.includes("search_unavailable"), true);
  assert.equal(res.data.degraded, true);
});

test("search S1 resolves edits, drops redacted/dangling edits, and handles Matrix budget", async (t) => {
  const now = Date.now();
  const { base, matrix } = await startFixture(t, {
    rooms: [{ id: "!r1:localhost", name: "Room One", members: [ALICE, BOB] }],
    events: [
      {
        roomId: "!r1:localhost",
        event_id: "$orig",
        sender: ALICE,
        origin_server_ts: now - 9000,
        content: { msgtype: "m.text", body: "old alpha text" },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$gone",
        sender: ALICE,
        origin_server_ts: now - 8000,
        content: { msgtype: "m.text", body: "beta recalled" },
        unsigned: { redacted_because: { event_id: "$redact" } },
      },
      {
        roomId: "!r1:localhost",
        event_id: "$edit",
        sender: ALICE,
        origin_server_ts: now - 7000,
        content: {
          msgtype: "m.text",
          body: "* new beta",
          "m.relates_to": { rel_type: "m.replace", event_id: "$orig" },
          "m.new_content": { msgtype: "m.text", body: "new beta" },
        },
      },
    ],
  });
  matrix.control.searchOverride = ({ body }) => {
    const term = String(body.search_categories?.room_events?.search_term ?? "");
    if (term === "beta") {
      const room = matrix.rooms.get("!r1:localhost");
      const orig = room.events.find((ev) => ev.event_id === "$orig");
      const edit = room.events.find((ev) => ev.event_id === "$edit");
      const gone = room.events.find((ev) => ev.event_id === "$gone");
      return {
        search_categories: {
          room_events: {
            count: 99,
            results: [
              { result: { ...orig, room_id: "!r1:localhost" } },
              { result: { ...edit, room_id: "!r1:localhost" } },
              { result: { ...gone, room_id: "!r1:localhost" } },
            ],
          },
        },
      };
    }
    return undefined;
  };
  let sparseCalls = 0;
  let res = await getJson(base, "/api/search?q=beta&roomId=" + encodeURIComponent("!r1:localhost"));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(
    res.data.results.map((item) => ({
      id: item.message.id,
      text: item.message.text,
      edited: item.message.edited,
    })),
    [{ id: "$orig", text: "new beta", edited: true }],
  );
  assert.equal(
    res.data.results.some((item) => item.message.id === "$edit"),
    false,
  );
  assert.equal(res.data.total, 1);
  assert.equal(res.data.totalExact, false);

  matrix.control.searchOverride = ({ body }) => {
    const term = String(body.search_categories?.room_events?.search_term ?? "");
    if (term === "dangling") {
      return {
        search_categories: {
          room_events: {
            results: [
              {
                result: {
                  type: "m.room.message",
                  event_id: "$dangle",
                  room_id: "!r1:localhost",
                  sender: ALICE,
                  origin_server_ts: now - 6000,
                  content: {
                    msgtype: "m.text",
                    body: "* dangling edit",
                    "m.relates_to": { rel_type: "m.replace", event_id: "$missing" },
                    "m.new_content": { msgtype: "m.text", body: "dangling" },
                  },
                },
              },
            ],
          },
        },
      };
    }
    if (term === "sparse") {
      return {
        search_categories: {
          room_events: {
            count: 4,
            next_batch: `next-sparse-${++sparseCalls}`,
            results: [
              {
                result: {
                  type: "m.room.message",
                  event_id: `$sparse-${Date.now()}-${Math.random()}`,
                  room_id: "!r1:localhost",
                  sender: BOB,
                  origin_server_ts: now - 5000,
                  content: { msgtype: "m.text", body: "sparse not matching sender" },
                },
              },
            ],
          },
        },
      };
    }
    return {
      search_categories: {
        room_events: {
          count: 0,
          next_batch: `batch-${Date.now()}-${Math.random()}`,
          results: [
            {
              result: {
                type: "m.room.message",
                event_id: `$budget-${Date.now()}-${Math.random()}`,
                room_id: "!r1:localhost",
                sender: BOB,
                origin_server_ts: now - 4000,
                content: { msgtype: "m.text", body: "budget mismatched sender" },
              },
            },
          ],
        },
      },
    };
  };
  res = await getJson(base, "/api/search?q=dangling&roomId=" + encodeURIComponent("!r1:localhost"));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data.results, []);
  assert.equal(res.data.warnings.includes("edit_unresolved"), true);

  res = await getJson(
    base,
    `/api/search?q=sparse&roomId=${encodeURIComponent("!r1:localhost")}&sender=${encodeURIComponent(ALICE)}&limit=5`,
  );
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data.results, []);
  assert.equal(res.data.warnings.includes("matrix_budget"), true);
  assert.equal(res.data.degraded, true);
  assert.ok(res.data.nextCursor);
});

test("search S1 enforces rate limit and per-user concurrency", async (t) => {
  const matrix = createFakeMatrix();
  matrix.addRoom({ id: "!r1:localhost", members: [ALICE] });
  const port = await matrix.listen();
  t.after(() => matrix.close());
  const env = { searchRateLimit: 2, searchConcurrency: 1 };
  const { base } = await startSearchApp(t, { matrix: { ...matrix, port }, env });
  const first = await getJson(base, "/api/search?q=rate");
  const second = await getJson(base, "/api/search?q=rate");
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const third = await getJson(base, "/api/search?q=rate");
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get("retry-after")) >= 1);
});

test("search S1 returns 429 when the same principal exceeds concurrency", async (t) => {
  const matrix = createFakeMatrix();
  matrix.addRoom({ id: "!r1:localhost", members: [ALICE] });
  const port = await matrix.listen();
  t.after(() => matrix.close());
  let release;
  matrix.control.searchOverride = async () => {
    await new Promise((resolveRelease) => {
      release = resolveRelease;
    });
    return {
      search_categories: {
        room_events: { count: 0, results: [] },
      },
    };
  };
  const { base } = await startSearchApp(t, {
    matrix: { ...matrix, port },
    env: { searchRateLimit: 100, searchConcurrency: 1 },
  });
  const firstPromise = getJson(base, "/api/search?q=slow");
  while (!release) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  const second = await getJson(base, "/api/search?q=slow");
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get("retry-after")) >= 1);
  release();
  const first = await firstPromise;
  assert.equal(first.status, 200);
});
