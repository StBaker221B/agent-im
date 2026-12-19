import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";
import { TaskStore } from "../tasks.mjs";
import { resolveReplyTaskBinding, resolveReplyTaskId } from "../task-reply-binding.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const AGENT = "@binding-bot:localhost";
const OTHER = "@other-bot:localhost";
const ROOM = "!bind-room:localhost";
const QUIET = "!bind-quiet:localhost";
const AMBIG_ROOM = "!bind-ambig:localhost";
const OTHER_ROOM = "!bind-other:localhost";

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
  const tokens = new Map([
    ["token-admin", ADMIN],
    ["token-binding-bot", AGENT],
    ["token-other", OTHER],
  ]);
  const rooms = new Map();
  let eventSeq = 0;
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
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/_matrix\/(?:client|media)\/(?:v3|v1)/, "");
    const tokenUser = userForToken(req.headers.authorization);
    const json = (status, body) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    const body = raw.trim() && req.headers["content-type"]?.includes("json") ? JSON.parse(raw) : {};
    const method = req.method;
    if (method === "GET" && url.pathname.endsWith("/account/whoami")) {
      return json(200, { user_id: tokenUser ?? ADMIN });
    }
    if (method === "POST" && (path === "/login" || path === "/register")) {
      const username = body.identifier?.user ?? body.user ?? body.username ?? "admin";
      const userId = `@${username}:localhost`;
      const accessToken = `token-${username}`;
      tokens.set(accessToken, userId);
      return json(200, {
        user_id: userId,
        access_token: accessToken,
        device_id: "TESTDEVICE",
      });
    }
    if (method === "PUT" && path.includes("/profile/")) return json(200, {});
    if (method === "POST" && path === "/createRoom") {
      const roomId = body.name ? String(body.name) : `!room-${rooms.size + 1}:localhost`;
      const room = roomFor(roomId);
      room.name = String(body.name ?? roomId);
      if (tokenUser) room.members.add(tokenUser);
      for (const invitee of body.invite ?? []) room.members.add(invitee);
      return json(200, { room_id: roomId });
    }
    if (method === "POST" && path.startsWith("/join/")) {
      const roomId = decodeURIComponent(path.slice("/join/".length));
      if (tokenUser) roomFor(roomId).members.add(tokenUser);
      return json(200, { room_id: roomId });
    }
    if (method === "POST" && /^\/rooms\/[^/]+\/invite$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      if (body.user_id) roomFor(roomId).members.add(body.user_id);
      return json(200, {});
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/joined_members$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const joined = {};
      for (const member of roomFor(roomId).members) joined[member] = {};
      return json(200, { joined });
    }
    if (method === "GET" && path === "/joined_rooms") {
      const joined_rooms = [...rooms.entries()]
        .filter(([, room]) => tokenUser && room.members.has(tokenUser))
        .map(([id]) => id);
      return json(200, { joined_rooms });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/messages$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const limit = Math.max(1, Number(url.searchParams.get("limit")) || 50);
      const offset = Math.max(0, Number(url.searchParams.get("from")) || 0);
      const all = [...roomFor(roomId).events].filter((ev) => ev.type !== "m.reaction").reverse();
      const chunk = all.slice(offset, offset + limit);
      const next = offset + limit < all.length ? String(offset + limit) : undefined;
      return json(200, { chunk, start: String(offset), ...(next ? { end: next } : {}) });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/event\/[^/]+$/.test(path)) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[2]);
      const eventId = decodeURIComponent(parts[4]);
      const ev = roomFor(roomId).events.find((item) => item.event_id === eventId);
      if (!ev) return json(404, { errcode: "M_NOT_FOUND", error: "not found" });
      return json(200, ev);
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/state\/m\.room\.name$/.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      return json(200, { name: roomFor(roomId).name });
    }
    if (method === "PUT" && /^\/rooms\/[^/]+\/send\/m\.room\.message\//.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const ev = addEvent(roomId, {
        type: "m.room.message",
        sender: tokenUser ?? ADMIN,
        content: body,
      });
      return json(200, { event_id: ev.event_id });
    }
    if (method === "PUT" && /^\/rooms\/[^/]+\/send\/m\.reaction\//.test(path)) {
      const roomId = decodeURIComponent(path.split("/")[2]);
      const ev = addEvent(roomId, {
        type: "m.reaction",
        sender: tokenUser ?? ADMIN,
        content: body,
      });
      return json(200, { event_id: ev.event_id });
    }
    if (method === "PUT" && /^\/rooms\/[^/]+\/redact\/[^/]+\//.test(path)) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[2]);
      const target = decodeURIComponent(parts[4]);
      addEvent(roomId, {
        type: "m.room.redaction",
        sender: tokenUser ?? ADMIN,
        redacts: target,
        content: { reason: body.reason ?? "" },
      });
      return json(200, {});
    }
    if (method === "GET" && path === "/sync") {
      const since = Number(url.searchParams.get("since") ?? 0) || 0;
      const join = {};
      let maxSeq = since;
      for (const [roomId, room] of rooms.entries()) {
        for (const ev of room.events) maxSeq = Math.max(maxSeq, ev.seq ?? 0);
        if (!tokenUser || !room.members.has(tokenUser)) continue;
        const timeline = [];
        for (const ev of room.events) {
          if ((ev.seq ?? 0) <= since) continue;
          if (ev.sender === tokenUser) continue;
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
      return json(200, {
        next_batch: String(maxSeq),
        rooms: { join },
        presence: { events: [] },
      });
    }
    if (method === "GET" && /^\/rooms\/[^/]+\/relations\//.test(path)) {
      return json(404, { errcode: "M_NOT_FOUND", error: "not found" });
    }
    if (method === "POST" && path === "/search") {
      return json(200, { search_categories: { room_events: { count: 0, results: [] } } });
    }
    return json(200, {});
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return {
    server,
    port: server.address().port,
    seedRoom(id, memberIds) {
      const room = roomFor(id);
      room.name = id;
      for (const member of memberIds) room.members.add(member);
    },
    eventCount(roomId) {
      return roomFor(roomId).events.length;
    },
  };
}

function setTask(tasks, taskId, { status, at, lastDispatchedAt, updatedAt, createdAt, needsAttention }) {
  if (status) tasks.update(taskId, { status });
  const task = tasks.get(taskId);
  if (createdAt) task.createdAt = createdAt;
  if (needsAttention !== undefined) task.needsAttention = needsAttention;
  if (at) {
    task.lastDispatchedAt = at;
    task.updatedAt = at;
  }
  if (lastDispatchedAt !== undefined) task.lastDispatchedAt = lastDispatchedAt;
  if (updatedAt !== undefined) task.updatedAt = updatedAt;
  tasks.save();
  return task;
}

function makeFakeClaude(dir) {
  const js = join(dir, "fake-claude.mjs");
  writeFileSync(
    js,
    `let buffer = "";
let seq = 0;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.includes('"type":"user"')) continue;
    seq += 1;
    let text = "";
    try {
      const parsed = JSON.parse(line);
      const content = parsed?.message?.content;
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        for (const block of content) if (block?.type === "text" && block.text) text += block.text;
      }
    } catch {
      text = line;
    }
    const choices = [
      ["block-report", "BLOCK: manual block"],
      ["fail-report", "FAIL: manual fail"],
      ["blocked-done", "DONE: closed blocked task"],
      ["done-report", "DONE: finished active task"],
    ];
    let reply = "DONE: finished active task";
    let bestIndex = -1;
    for (const [token, candidate] of choices) {
      const index = text.lastIndexOf(token);
      if (index > bestIndex) {
        bestIndex = index;
        reply = candidate;
      }
    }
    process.stdout.write(JSON.stringify({
      type: "assistant",
      message: {
        id: "fake-msg-" + seq,
        content: [{ type: "text", text: reply }],
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "result",
      session_id: "fake-claude-binding",
      usage: { input_tokens: 1, output_tokens: 1 },
      total_cost_usd: 0,
    }) + "\\n");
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

test("resolveReplyTaskBinding enforces explicit precedence, owner/room/status compatibility and ambiguity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-reply-bind-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tasks = new TaskStore(join(dir, "tasks.json"));
  const base = "2026-12-19T09:00:00.000Z";
  const active = setTask(tasks, tasks.create({ title: "active", owner: AGENT, roomId: ROOM }).id, {
    status: "active",
    at: "2026-12-19T10:00:00.000Z",
    createdAt: base,
  });
  const blocked = setTask(tasks, tasks.create({ title: "blocked", owner: AGENT, roomId: ROOM }).id, {
    status: "blocked",
    at: "2026-12-19T09:30:00.000Z",
    createdAt: base,
  });
  const awaiting = setTask(tasks, tasks.create({ title: "awaiting", owner: AGENT, roomId: ROOM }).id, {
    status: "awaiting",
    at: "2026-12-19T09:20:00.000Z",
    createdAt: base,
  });
  setTask(tasks, tasks.create({ title: "pending", owner: AGENT, roomId: ROOM }).id, {
    at: "2026-12-19T12:00:00.000Z",
    createdAt: base,
  });
  setTask(tasks, tasks.create({ title: "failed", owner: AGENT, roomId: ROOM }).id, {
    status: "failed",
    at: "2026-12-19T12:00:00.000Z",
    createdAt: base,
  });
  setTask(tasks, tasks.create({ title: "terminal", owner: AGENT, roomId: ROOM }).id, {
    status: "done",
    at: "2026-12-19T12:00:00.000Z",
    createdAt: base,
  });
  const otherAgent = setTask(tasks, tasks.create({ title: "other-agent", owner: OTHER, roomId: ROOM }).id, {
    status: "active",
    at: "2026-12-19T13:00:00.000Z",
    createdAt: base,
  });
  const otherRoom = setTask(
    tasks,
    tasks.create({ title: "other-room", owner: AGENT, roomId: OTHER_ROOM }).id,
    { status: "active", at: "2026-12-19T14:00:00.000Z", createdAt: base },
  );
  const explicit = resolveReplyTaskBinding({
    tasks: tasks.list(),
    taskId: "task-explicit",
    agentId: AGENT,
    roomId: ROOM,
    marker: "done",
  });
  assert.equal(explicit.taskId, "task-explicit");
  assert.equal(explicit.explicit, true);
  assert.equal(explicit.ambiguous, false);
  // Explicit taskId (even a missing one) is never replaced by a guessed candidate.
  assert.equal(
    resolveReplyTaskId({
      tasks: tasks.list(),
      taskId: "task-missing",
      agentId: AGENT,
      roomId: ROOM,
      marker: "done",
    }),
    "task-missing",
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "done" }),
    active.id,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "block" }),
    active.id,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "fail" }),
    active.id,
  );
  // DONE accepts blocked/awaiting too; BLOCK/FAIL only accept active tasks.
  setTask(tasks, active.id, { status: "done" });
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "done" }),
    blocked.id,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "block" }),
    null,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "fail" }),
    null,
  );
  setTask(tasks, blocked.id, { status: "done" });
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "done" }),
    awaiting.id,
    "DONE binds an awaiting task",
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "block" }),
    null,
  );
  // Once all candidates are terminal, the same ordinary report resolves to nothing.
  setTask(tasks, awaiting.id, { status: "done" });
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "done" }),
    null,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: OTHER, roomId: ROOM, marker: "done" }),
    otherAgent.id,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: OTHER_ROOM, marker: "done" }),
    otherRoom.id,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: "!none:localhost", marker: "done" }),
    null,
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: AGENT, roomId: ROOM, marker: "unknown" }),
    null,
  );

  // lastDispatchedAt desc wins over a newer updatedAt.
  const dispatchA = setTask(
    tasks,
    tasks.create({ title: "dispatch-a", owner: "sort-agent", roomId: ROOM }).id,
    {
      status: "active",
      lastDispatchedAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T09:00:00.000Z",
      createdAt: base,
    },
  );
  const dispatchB = setTask(
    tasks,
    tasks.create({ title: "dispatch-b", owner: "sort-agent", roomId: ROOM }).id,
    {
      status: "active",
      lastDispatchedAt: "2026-12-19T08:00:00.000Z",
      updatedAt: "2026-12-19T11:00:00.000Z",
      createdAt: base,
    },
  );
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: "sort-agent", roomId: ROOM, marker: "done" }),
    dispatchA.id,
  );
  // Same lastDispatchedAt -> newer updatedAt wins.
  setTask(tasks, dispatchA.id, { lastDispatchedAt: "2026-12-19T12:00:00.000Z" });
  setTask(tasks, dispatchB.id, { lastDispatchedAt: "2026-12-19T12:00:00.000Z" });
  setTask(tasks, dispatchA.id, { updatedAt: "2026-12-19T12:10:00.000Z" });
  setTask(tasks, dispatchB.id, { updatedAt: "2026-12-19T12:20:00.000Z" });
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: "sort-agent", roomId: ROOM, marker: "done" }),
    dispatchB.id,
  );
  // Top candidates tied on lastDispatchedAt AND updatedAt -> ambiguous, even when
  // createdAt/id differ (neither may break the tie).
  const ambA = setTask(tasks, tasks.create({ title: "amb-a", owner: "amb-agent", roomId: ROOM }).id, {
    status: "active",
    lastDispatchedAt: "2026-12-19T14:00:00.000Z",
    updatedAt: "2026-12-19T14:00:00.000Z",
    createdAt: "2026-12-19T09:00:00.000Z",
  });
  const ambB = setTask(tasks, tasks.create({ title: "amb-b", owner: "amb-agent", roomId: ROOM }).id, {
    status: "active",
    lastDispatchedAt: "2026-12-19T14:00:00.000Z",
    updatedAt: "2026-12-19T14:00:00.000Z",
    createdAt: "2026-12-19T13:00:00.000Z",
  });
  const ambiguous = resolveReplyTaskBinding({
    tasks: tasks.list(),
    agentId: "amb-agent",
    roomId: ROOM,
    marker: "done",
  });
  assert.equal(ambiguous.taskId, null);
  assert.equal(ambiguous.ambiguous, true);
  assert.deepEqual(ambiguous.candidateIds, [ambA.id, ambB.id].sort());
  assert.equal(
    resolveReplyTaskId({ tasks: tasks.list(), agentId: "amb-agent", roomId: ROOM, marker: "done" }),
    null,
  );
});

test("ordinary room DONE/BLOCK/FAIL reports bind the owner's current task end-to-end", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-reply-bind-e2e-"));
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
  matrix.seedRoom(ROOM, [ADMIN, AGENT]);
  matrix.seedRoom(QUIET, [ADMIN, AGENT]);
  matrix.seedRoom(AMBIG_ROOM, [ADMIN, AGENT]);
  matrix.seedRoom(OTHER_ROOM, [ADMIN]);
  const now = Date.now();
  const room = (id, memberIds) => ({
    id,
    kind: "group",
    name: id,
    mode: "brief",
    memberIds,
    ownerId: ADMIN,
    invitePolicy: "members",
    tenantId: "default",
    speakingMode: "mentions",
    paused: false,
    createdAt: new Date(now).toISOString(),
    lastReadTs: now,
  });
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify(
      {
        version: 1,
        createdAt: new Date(now).toISOString(),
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
        rooms: [room(ROOM, [ADMIN, AGENT]), room(QUIET, [ADMIN, AGENT]), room(AMBIG_ROOM, [ADMIN, AGENT])],
      },
      null,
      2,
    ),
  );
  for (const dir of ["agents", "teams", "media", "backups", "agents/binding-bot"]) {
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
  const tasks = new TaskStore(join(dataDir, "tasks.json"));
  const at = (offsetSeconds) => new Date(now + offsetSeconds * 1000).toISOString();
  const activeTask = setTask(tasks, tasks.create({ title: "active", owner: AGENT, roomId: ROOM }).id, {
    status: "active",
    at: at(6),
    createdAt: at(-100),
  });
  const blockedTask = setTask(tasks, tasks.create({ title: "blocked", owner: AGENT, roomId: ROOM }).id, {
    status: "blocked",
    at: at(5),
    createdAt: at(-100),
  });
  const blockTask = setTask(tasks, tasks.create({ title: "blockable", owner: AGENT, roomId: ROOM }).id, {
    status: "active",
    at: at(4),
    createdAt: at(-100),
  });
  const failTask = setTask(
    tasks,
    tasks.create({ title: "failable", owner: AGENT, roomId: ROOM, maxRetries: 0 }).id,
    {
      status: "active",
      at: at(3),
      createdAt: at(-100),
    },
  );
  const awaitingTask = setTask(tasks, tasks.create({ title: "awaiting", owner: AGENT, roomId: ROOM }).id, {
    status: "awaiting",
    at: at(2),
    createdAt: at(-100),
  });
  // Keep a second awaiting task in the room so the human-message auto-resume
  // shortcut (single awaiting task -> message carries explicit taskId) does not
  // take over the ordinary-report binding path under test.
  const awaitingOld = setTask(tasks, tasks.create({ title: "awaiting-old", owner: AGENT, roomId: ROOM }).id, {
    status: "awaiting",
    at: at(1),
    createdAt: at(-100),
  });
  const ambiguousA = setTask(
    tasks,
    tasks.create({ title: "ambiguous-a", owner: AGENT, roomId: AMBIG_ROOM }).id,
    {
      status: "active",
      at: at(8),
      createdAt: at(-100),
      needsAttention: true,
    },
  );
  const ambiguousB = setTask(
    tasks,
    tasks.create({ title: "ambiguous-b", owner: AGENT, roomId: AMBIG_ROOM }).id,
    {
      status: "active",
      at: at(8),
      createdAt: at(-50),
      needsAttention: true,
    },
  );
  const otherRoomTask = setTask(
    tasks,
    tasks.create({ title: "other-room", owner: AGENT, roomId: OTHER_ROOM }).id,
    { status: "active", at: at(90), createdAt: at(-100) },
  );
  const otherAgentTask = setTask(
    tasks,
    tasks.create({ title: "other-agent", owner: OTHER, roomId: ROOM }).id,
    { status: "active", at: at(90), createdAt: at(-100) },
  );
  const terminalTask = setTask(tasks, tasks.create({ title: "terminal", owner: AGENT, roomId: ROOM }).id, {
    status: "done",
    at: at(95),
    createdAt: at(-100),
  });
  const fakeClaude = makeFakeClaude(dataDir);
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
      AGENT_IM_NODE_ENDPOINT: `http://127.0.0.1:${port}`,
      AGENT_IM_PEER_PING_MS: "0",
      AGENT_IM_TASK_HEARTBEAT_MS: "0",
      AGENT_IM_AGENT_SELF_CHECK_MS: "0",
      AGENT_IM_CLAUDE_BIN: fakeClaude,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  const waitFor = async (fn, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    throw new Error(`timeout waiting for ${label}\n${logs}`);
  };
  await waitFor(async () => {
    try {
      const res = await fetch(`${base}/api/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, "server ready");
  const api = async (path, { method = "GET", token, body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };
  const loginRes = await api("/api/auth/login", {
    method: "POST",
    body: { username: "admin", password: "admin-password" },
  });
  assert.equal(loginRes.status, 200, JSON.stringify(loginRes.data));
  const adminToken = loginRes.data.token;
  const createdAgent = await api("/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "binding-bot",
      displayName: "Binding Bot",
      runtime: "claude",
      model: "fake",
      templateId: "generic",
      visibility: "public",
    },
  });
  assert.equal(createdAgent.status, 200, JSON.stringify(createdAgent.data));
  assert.equal(createdAgent.data.id, AGENT);
  // Let the newly attached agent finish its initial Matrix room sync.
  await new Promise((resolveWait) => setTimeout(resolveWait, 400));
  const send = async (roomId, text) => {
    const res = await api(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      token: adminToken,
      body: { text: `@binding-bot ${text}` },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  };
  const taskStatus = async (taskId) => {
    const res = await api(`/api/tasks/${encodeURIComponent(taskId)}`, { token: adminToken });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data.task;
  };
  const waitStatus = (taskId, status) =>
    waitFor(async () => {
      const task = await taskStatus(taskId);
      return task.status === status ? task : null;
    }, `${taskId} -> ${status}`);

  await send(ROOM, "done-report");
  const doneActive = await waitStatus(activeTask.id, "done");
  assert.ok(
    (doneActive.checkpoints ?? []).some((item) => item.text.includes("agent DONE")),
    "ordinary DONE checkpoint recorded",
  );

  await send(ROOM, "blocked-done");
  await waitStatus(blockedTask.id, "done");

  await send(ROOM, "block-report");
  const blockedNow = await waitStatus(blockTask.id, "blocked");
  assert.match(blockedNow.lastError ?? "", /manual block/);

  // DONE also closes a blocked task (blockTask is newer than failTask).
  await send(ROOM, "done-report");
  await waitStatus(blockTask.id, "done");

  await send(ROOM, "fail-report");
  const failedNow = await waitStatus(failTask.id, "failed");
  assert.match(failedNow.lastError ?? "", /manual fail/);

  // DONE also closes an awaiting task (implicit binding: two awaiting tasks
  // existed, so the human message did not carry an auto-resume taskId).
  await send(ROOM, "done-report");
  await waitStatus(awaitingTask.id, "done");
  await send(ROOM, "done-report");
  await waitStatus(awaitingOld.id, "done");

  // With only terminal/failed/other-agent tasks left, another DONE is a no-op.
  const tasksBefore = readFileSync(join(dataDir, "tasks.json"), "utf8");
  const doneEventsBefore = matrix.eventCount(ROOM);
  await send(ROOM, "done-report");
  await waitFor(() => matrix.eventCount(ROOM) >= doneEventsBefore + 2, "bot reply for terminal DONE");
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  assert.equal(readFileSync(join(dataDir, "tasks.json"), "utf8"), tasksBefore);
  for (const id of [otherRoomTask.id, otherAgentTask.id, terminalTask.id]) {
    const current = await taskStatus(id);
    assert.equal(current.status, id === terminalTask.id ? "done" : "active");
  }

  // A room whose owner has no compatible task leaves the task store untouched.
  const quietEventsBefore = matrix.eventCount(QUIET);
  await send(QUIET, "done-report");
  await waitFor(() => matrix.eventCount(QUIET) >= quietEventsBefore + 2, "bot reply in quiet room");
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  assert.equal(readFileSync(join(dataDir, "tasks.json"), "utf8"), tasksBefore);

  // Tied candidates are ambiguous: no task update, no task notification, an
  // audit is written, and the room reply is still posted.
  const ambigEventsBefore = matrix.eventCount(AMBIG_ROOM);
  await send(AMBIG_ROOM, "done-report");
  await waitFor(() => matrix.eventCount(AMBIG_ROOM) >= ambigEventsBefore + 2, "bot reply in ambiguous room");
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  assert.equal(readFileSync(join(dataDir, "tasks.json"), "utf8"), tasksBefore);
  assert.equal((await taskStatus(ambiguousA.id)).status, "active");
  assert.equal((await taskStatus(ambiguousB.id)).status, "active");

  const auditText = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  const audits = auditText
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const transitions = audits.filter((entry) => entry.kind === "task_done_transition");
  assert.deepEqual(
    transitions.map((entry) => entry.taskId).sort(),
    [activeTask.id, blockedTask.id, blockTask.id, awaitingTask.id, awaitingOld.id].sort(),
  );
  assert.equal(
    audits.some(
      (entry) =>
        entry.kind === "task_done_transition" &&
        [otherAgentTask.id, otherRoomTask.id, terminalTask.id, ambiguousA.id, ambiguousB.id].includes(
          entry.taskId,
        ),
    ),
    false,
  );
  const ambiguousAudits = audits.filter((entry) => entry.kind === "task_bind_ambiguous");
  assert.equal(ambiguousAudits.length, 1, JSON.stringify(ambiguousAudits));
  assert.equal(ambiguousAudits[0].agentId, AGENT);
  assert.equal(ambiguousAudits[0].roomId, AMBIG_ROOM);
  assert.equal(ambiguousAudits[0].marker, "done");
  assert.deepEqual(ambiguousAudits[0].candidateIds, [ambiguousA.id, ambiguousB.id].sort());
  assert.equal(
    audits.some(
      (entry) =>
        ["task_done", "task_blocked", "task_failed"].includes(entry.kind) &&
        [ambiguousA.id, ambiguousB.id].includes(entry.taskId),
    ),
    false,
  );
});
