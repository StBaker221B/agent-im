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
const GAMMA = "@gamma:localhost";
const OTHER = "@other:localhost";
const ROOM_A = "!room-a:localhost";
const ROOM_B = "!room-b:localhost";
const ROOM_C = "!room-c:localhost";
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
    verificationFailed: false,
    status: "pending",
    createdAt: T0,
    updatedAt: T0,
    lastDispatchedAt: null,
    lastError: null,
    checkpoints: [],
    createdBy: ADMIN,
    origin: null,
    revision: 1,
    ...overrides,
  };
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

test("external S2a: read-only tasks and knowledge endpoints, visibility, filters, markers and scope", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-s2a-api-"));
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
  const agents = [
    agentRecord("alpha"),
    agentRecord("beta"),
    agentRecord("gamma"),
    agentRecord("other", { tenantId: "other" }),
  ];
  for (const agent of agents) {
    agent.agentHome = join(dataDir, "agents", agent.username);
    mkdirSync(join(agent.agentHome, "knowledge"), { recursive: true });
  }
  writeFileSync(
    join(dataDir, "agents", "alpha", "knowledge", "notes.md"),
    "# Alpha notes\nsecret-alpha-knowledge\n",
    "utf8",
  );
  writeFileSync(join(dataDir, "agents", "alpha", "AGENTS.md"), "alpha identity\n", "utf8");
  writeFileSync(join(dataDir, "agents", "beta", "knowledge", "notes.md"), "beta only\n", "utf8");
  const rooms = [
    roomRecord(ROOM_A, { name: "Room A", memberIds: [ADMIN, ALPHA, BETA] }),
    roomRecord(ROOM_B, { name: "Room B", memberIds: [ADMIN, GAMMA] }),
    roomRecord(ROOM_C, { name: "Room C", memberIds: [ADMIN, ALPHA] }),
    roomRecord(ROOM_OTHER, {
      name: "Room Other",
      tenantId: "other",
      memberIds: [ADMIN, OTHER],
    }),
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
  const tasks = [
    taskRecord("task-owner", {
      owner: ALPHA,
      createdBy: BETA,
      status: "pending",
      updatedAt: "2026-12-19T10:00:02.000Z",
    }),
    taskRecord("task-claim", {
      owner: BETA,
      claim: {
        agentId: ALPHA,
        claimedAt: T0,
        leaseUntil: "2000-01-01T00:00:00.000Z",
        epoch: 0,
      },
      status: "pending",
      updatedAt: "2026-12-19T10:00:01.000Z",
    }),
    taskRecord("task-created", {
      owner: BETA,
      createdBy: ALPHA,
      status: "blocked",
      updatedAt: "2026-12-19T10:00:00.000Z",
    }),
    taskRecord("task-room-a", {
      owner: BETA,
      createdBy: GAMMA,
      roomId: ROOM_A,
      status: "active",
      updatedAt: "2026-12-19T10:00:05.000Z",
      decompositionKeys: ["hidden-decomposition-key"],
      verificationHistory: [{ ts: T0, by: ADMIN, verdict: "approve" }],
    }),
    taskRecord("task-room-a2", {
      owner: BETA,
      roomId: ROOM_A,
      status: "done",
      updatedAt: "2026-12-19T10:00:04.000Z",
    }),
    taskRecord("task-room-b", {
      owner: BETA,
      roomId: ROOM_B,
      status: "active",
      updatedAt: "2026-12-19T10:00:06.000Z",
    }),
    taskRecord("task-room-other", {
      owner: OTHER,
      roomId: ROOM_OTHER,
      status: "active",
      updatedAt: "2026-12-19T10:00:07.000Z",
    }),
    taskRecord("task-other-owner", {
      owner: OTHER,
      status: "active",
      updatedAt: "2026-12-19T10:00:08.000Z",
    }),
    taskRecord("task-unrelated", {
      owner: BETA,
      createdBy: GAMMA,
      status: "pending",
      updatedAt: "2026-12-19T10:00:03.000Z",
    }),
  ];
  writeFileSync(join(dataDir, "tasks.json"), JSON.stringify({ version: 1, tasks }, null, 2));
  writeFileSync(
    join(dataDir, "artifacts.json"),
    JSON.stringify(
      {
        version: 1,
        artifacts: [
          {
            id: "art_public",
            kind: "url",
            ref: "https://example.invalid/report",
            title: "Report",
            taskId: "task-room-a",
            roomId: ROOM_A,
            agentId: ALPHA,
            createdBy: ADMIN,
            createdAt: T0,
            url: "https://example.invalid/report",
          },
          {
            id: "art_other",
            kind: "file",
            ref: "docs/other.md",
            title: "Other task artifact",
            taskId: "task-room-b",
            roomId: ROOM_B,
            agentId: BETA,
            createdBy: ADMIN,
            createdAt: T0,
          },
        ],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dataDir, "audit.jsonl"),
    [
      JSON.stringify({
        ts: "2026-12-19T10:01:00.000Z",
        kind: "task_done_transition",
        taskId: "task-room-a",
        agentId: BETA,
        decompositionKeys: ["private-decomposition"],
        idempotencyKey: "private-idem-key",
      }),
      JSON.stringify({ ts: "2026-12-19T10:02:00.000Z", kind: "unrelated", taskId: "task-room-b" }),
    ].join("\n") + "\n",
    "utf8",
  );
  const tokenStore = new AgentTokenStore(join(dataDir, "agent-tokens.json"));
  const alphaFull = tokenStore.create(agents[0], { name: "alpha-full" }).token;
  const alphaRead = tokenStore.create(agents[0], {
    name: "alpha-read",
    scopes: ["agent:read"],
  }).token;
  const alphaSendOnly = tokenStore.create(agents[0], {
    name: "alpha-send",
    scopes: ["agent:send"],
  }).token;
  const betaFull = tokenStore.create(agents[1], { name: "beta-full" }).token;
  for (const room of rooms) {
    matrix.seedRoom(
      room.id,
      room.memberIds.map((id) => (id === ADMIN ? ADMIN : id)),
      room.name,
    );
  }
  app = spawnApp(dataDir, port);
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

  // T-S2-2 list shape/filter/sort, decompositionKeys stripped.
  const listed = await api(base, "/api/agent/v1/tasks", { token: alphaFull });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.total, 5);
  assert.equal(listed.data.truncated, false);
  assert.deepEqual(
    listed.data.tasks.map((task) => task.id),
    ["task-room-a", "task-room-a2", "task-owner", "task-claim", "task-created"],
  );
  for (const task of listed.data.tasks) {
    assert.equal(Object.hasOwn(task, "decompositionKeys"), false);
    assert.equal(typeof task.title, "string");
  }
  const byStatus = await api(base, "/api/agent/v1/tasks?status=pending,done", { token: alphaRead });
  assert.equal(byStatus.status, 200);
  assert.deepEqual(
    byStatus.data.tasks.map((task) => task.id),
    ["task-room-a", "task-room-a2", "task-owner", "task-claim"],
  );
  assert.equal(
    byStatus.data.tasks.every((task) => ["pending", "done"].includes(task.status)),
    true,
  );
  const byRoom = await api(base, `/api/agent/v1/tasks?roomId=${encodeURIComponent(ROOM_A)}`, {
    token: alphaRead,
  });
  assert.equal(byRoom.status, 200);
  assert.deepEqual(
    byRoom.data.tasks.map((task) => task.id),
    ["task-room-a", "task-room-a2"],
  );
  const badStatus = await api(base, "/api/agent/v1/tasks?status=bogus", { token: alphaRead });
  assert.equal(badStatus.status, 400);
  assert.equal(badStatus.data.code, "invalid_request");
  const nonMemberRoom = await api(base, `/api/agent/v1/tasks?roomId=${encodeURIComponent(ROOM_B)}`, {
    token: alphaRead,
  });
  assert.equal(nonMemberRoom.status, 403);
  assert.equal(nonMemberRoom.data.code, "not_room_member");
  const missingRoom = await api(base, "/api/agent/v1/tasks?roomId=!missing:localhost", {
    token: alphaRead,
  });
  assert.equal(missingRoom.status, 404);
  assert.equal(missingRoom.data.code, "room_not_found");
  const crossTenantRoom = await api(base, `/api/agent/v1/tasks?roomId=${encodeURIComponent(ROOM_OTHER)}`, {
    token: alphaRead,
  });
  assert.equal(crossTenantRoom.status, 404);
  assert.equal(crossTenantRoom.data.code, "room_not_found");

  // T-S2-1 detail/events visibility and indistinguishability.
  const detail = await api(base, "/api/agent/v1/tasks/task-room-a", { token: alphaRead });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.task.id, "task-room-a");
  assert.equal(Object.hasOwn(detail.data.task, "decompositionKeys"), false);
  assert.deepEqual(detail.data.artifacts, [
    {
      id: "art_public",
      kind: "url",
      ref: "https://example.invalid/report",
      title: "Report",
      url: "https://example.invalid/report",
      agentId: ALPHA,
      createdAt: T0,
    },
  ]);
  assert.deepEqual(detail.data.verificationHistory, [{ ts: T0, by: ADMIN, verdict: "approve" }]);
  const events = await api(base, "/api/agent/v1/tasks/task-room-a/events", { token: alphaRead });
  assert.equal(events.status, 200, JSON.stringify(events.data));
  assert.equal(events.data.task.id, "task-room-a");
  assert.equal(events.data.events.length, 1);
  assert.equal(events.data.events[0].decompositionKeys, undefined);
  assert.equal(events.data.events[0].idempotencyKey, undefined);
  assert.equal(events.data.artifacts[0].id, "art_public");
  for (const hiddenId of [
    "task-room-b",
    "task-room-other",
    "task-other-owner",
    "task-unrelated",
    "task-nope",
  ]) {
    const hidden = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(hiddenId)}`, {
      token: alphaRead,
    });
    assert.equal(hidden.status, 404, hiddenId);
    assert.deepEqual(hidden.data, { error: "task not found", code: "task_not_found" }, hiddenId);
    const hiddenEvents = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(hiddenId)}/events`, {
      token: alphaRead,
    });
    assert.equal(hiddenEvents.status, 404, hiddenId);
    assert.deepEqual(hiddenEvents.data, { error: "task not found", code: "task_not_found" }, hiddenId);
  }

  // Unauthenticated and scope checks.
  const noToken = await api(base, "/api/agent/v1/tasks");
  assert.equal(noToken.status, 401);
  assert.equal(noToken.data.code, "invalid_agent_token");
  const sendOnlyTasks = await api(base, "/api/agent/v1/tasks", { token: alphaSendOnly });
  assert.equal(sendOnlyTasks.status, 403);
  assert.equal(sendOnlyTasks.data.code, "insufficient_scope");
  assert.equal(sendOnlyTasks.data.required, "agent:read");

  // T-S2-4 knowledge read-only snapshot equals human endpoint; token-bound.
  const knowledge = await api(base, "/api/agent/v1/knowledge", { token: alphaRead });
  assert.equal(knowledge.status, 200, JSON.stringify(knowledge.data));
  const humanKnowledge = await api(base, `/api/agents/${encodeURIComponent(ALPHA)}/knowledge`);
  assert.equal(humanKnowledge.status, 200);
  assert.deepEqual(knowledge.data, humanKnowledge.data);
  assert.ok(knowledge.data.files.some((file) => file.name === "notes.md"));
  assert.ok(
    knowledge.data.files.find((file) => file.name === "notes.md").content.includes("secret-alpha-knowledge"),
  );
  assert.equal(JSON.stringify(knowledge.data).includes("beta only"), false);
  const betaKnowledge = await api(base, "/api/agent/v1/knowledge", { token: betaFull });
  assert.equal(betaKnowledge.status, 200);
  assert.equal(
    betaKnowledge.data.files.some((file) => file.name === "notes.md"),
    true,
  );
  assert.equal(JSON.stringify(betaKnowledge.data).includes("secret-alpha-knowledge"), false);
  const sendOnlyKnowledge = await api(base, "/api/agent/v1/knowledge", { token: alphaSendOnly });
  assert.equal(sendOnlyKnowledge.status, 403);
  assert.equal(sendOnlyKnowledge.data.code, "insufficient_scope");
  assert.equal(sendOnlyKnowledge.data.required, "agent:read");
  const knowledgeAgentVariant = await api(base, `/api/agent/v1/knowledge/${encodeURIComponent(BETA)}`, {
    token: alphaRead,
  });
  assert.equal(knowledgeAgentVariant.status, 404);
  assert.equal(knowledgeAgentVariant.data.code, "invalid_request");

  // Task/knowledge writes do not exist on the agent prefix.
  for (const [method, path] of [
    ["POST", "/api/agent/v1/tasks"],
    ["PATCH", "/api/agent/v1/tasks/task-owner"],
    ["DELETE", "/api/agent/v1/tasks/task-owner"],
    ["PUT", "/api/agent/v1/tasks/task-owner"],
    ["POST", "/api/agent/v1/knowledge"],
    ["PUT", "/api/agent/v1/knowledge"],
    ["PATCH", "/api/agent/v1/knowledge"],
    ["DELETE", "/api/agent/v1/knowledge"],
  ]) {
    const res = await api(base, path, { method, token: alphaFull, body: { title: "nope" } });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(res.data.code, "invalid_request", `${method} ${path}`);
  }
  const auditBefore = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  assert.equal(auditBefore.includes('"action":"send"') || auditBefore.includes('"action":"tasks"'), false);
  assert.equal(JSON.stringify(listed.data).includes("hidden-decomposition-key"), false);
  assert.equal(JSON.stringify(knowledge.data).length > 0, true);

  // T-S2-3 task mutations still go through message markers and show up in GET /tasks.
  const markerTask = async (title, overrides = {}) => {
    const res = await api(base, "/api/tasks", {
      method: "POST",
      body: { title, owner: ALPHA, roomId: ROOM_C, ...overrides },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data.id;
  };
  const claimTaskId = await markerTask("marker claim");
  const claimSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_C)}/messages`, {
    method: "POST",
    token: alphaFull,
    body: { text: `CLAIM: ${claimTaskId}` },
  });
  assert.equal(claimSend.status, 201, JSON.stringify(claimSend.data));
  await waitFor(async () => {
    const res = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(claimTaskId)}`, {
      token: alphaRead,
    });
    return res.status === 200 && res.data.task.claim?.agentId === ALPHA;
  }, "CLAIM marker visible via GET /tasks/:id");
  const doneExplicitId = await markerTask("marker done explicit");
  const doneSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_C)}/messages`, {
    method: "POST",
    token: alphaFull,
    body: { text: "DONE: explicit finished", taskId: doneExplicitId },
  });
  assert.equal(doneSend.status, 201, JSON.stringify(doneSend.data));
  await waitFor(async () => {
    const res = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(doneExplicitId)}`, {
      token: alphaRead,
    });
    return res.status === 200 && res.data.task.status === "done";
  }, "explicit DONE marker visible");
  // Finish the claimed task so the implicit DONE binding has a single active task in ROOM_C.
  const doneClaimed = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_C)}/messages`, {
    method: "POST",
    token: alphaFull,
    body: { text: "DONE: claimed finished", taskId: claimTaskId },
  });
  assert.equal(doneClaimed.status, 201, JSON.stringify(doneClaimed.data));
  await waitFor(async () => {
    const res = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(claimTaskId)}`, {
      token: alphaRead,
    });
    return res.status === 200 && res.data.task.status === "done";
  }, "claimed task done");
  const doneImplicitId = await markerTask("marker done implicit");
  const blockedSeed = await api(base, `/api/tasks/${encodeURIComponent(doneImplicitId)}`, {
    method: "PATCH",
    body: { status: "blocked" },
  });
  assert.equal(blockedSeed.status, 200, JSON.stringify(blockedSeed.data));
  const implicitSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_C)}/messages`, {
    method: "POST",
    token: alphaFull,
    body: { text: "DONE: implicit finished" },
  });
  assert.equal(implicitSend.status, 201, JSON.stringify(implicitSend.data));
  await waitFor(async () => {
    const res = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(doneImplicitId)}`, {
      token: alphaRead,
    });
    return res.status === 200 && res.data.task.status === "done";
  }, "implicit DONE marker visible");
  const blockId = await markerTask("marker block");
  const blockSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_C)}/messages`, {
    method: "POST",
    token: alphaFull,
    body: { text: "BLOCK: waiting on review", taskId: blockId },
  });
  assert.equal(blockSend.status, 201, JSON.stringify(blockSend.data));
  await waitFor(async () => {
    const res = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(blockId)}`, {
      token: alphaRead,
    });
    return res.status === 200 && res.data.task.status === "blocked";
  }, "BLOCK marker visible");
  const failId = await markerTask("marker fail", { maxRetries: 0 });
  const failSend = await api(base, `/api/agent/v1/rooms/${encodeURIComponent(ROOM_C)}/messages`, {
    method: "POST",
    token: alphaFull,
    body: { text: "FAIL: runtime failed", taskId: failId },
  });
  assert.equal(failSend.status, 201, JSON.stringify(failSend.data));
  await waitFor(async () => {
    const res = await api(base, `/api/agent/v1/tasks/${encodeURIComponent(failId)}`, {
      token: alphaRead,
    });
    return res.status === 200 && res.data.task.status === "failed";
  }, "FAIL marker visible");
  const finalList = await api(base, `/api/agent/v1/tasks?roomId=${encodeURIComponent(ROOM_C)}`, {
    token: alphaRead,
  });
  assert.equal(finalList.status, 200);
  assert.deepEqual(
    finalList.data.tasks.map((task) => task.id).sort(),
    [claimTaskId, doneExplicitId, doneImplicitId, blockId, failId].sort(),
  );
});
