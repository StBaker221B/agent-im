import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";
import { TaskStore } from "../tasks.mjs";
import { TurnStore } from "../turns.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const LOCAL = "@localworker:localhost";
const REMOTE = "@remoteworker:localhost";
const IDLE = "@idleworker:localhost";
const PAUSED = "@pausedworker:localhost";
const ROOM = "!recovery-room:localhost";

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function startFakeMatrix({ onSync = null } = {}) {
  let eventSeq = 0;
  let firstSync = true;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    // All tokens in this isolated instance belong to the single seeded human.
    if (req.method === "GET" && url.pathname.endsWith("/account/whoami")) {
      res.end(JSON.stringify({ user_id: ADMIN }));
      return;
    }
    if (req.method === "POST" && (url.pathname.endsWith("/login") || url.pathname.endsWith("/register"))) {
      const body = JSON.parse(raw || "{}");
      const username = body.identifier?.user ?? body.user ?? body.username ?? "admin";
      res.end(
        JSON.stringify({
          user_id: `@${username}:localhost`,
          access_token: `token-${username}`,
          device_id: "TESTDEVICE",
        }),
      );
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) {
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/send/m.room.message/")) {
      eventSeq += 1;
      res.end(JSON.stringify({ event_id: `$evt-${eventSeq}` }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/joined_members")) {
      res.end(
        JSON.stringify({
          joined: {
            [ADMIN]: { display_name: "Admin" },
            [LOCAL]: { display_name: "Local Worker" },
            [REMOTE]: { display_name: "Remote Worker" },
            [IDLE]: { display_name: "Idle Worker" },
            [PAUSED]: { display_name: "Paused Worker" },
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/joined_rooms")) {
      res.end(JSON.stringify({ joined_rooms: [ROOM] }));
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/messages")) {
      res.end(JSON.stringify({ chunk: [], start: "s0", end: null }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      if (firstSync) {
        firstSync = false;
        onSync?.();
      }
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/createRoom")) {
      res.end(JSON.stringify({ room_id: ROOM }));
      return;
    }
    if (req.method === "POST" && url.pathname.includes("/join/")) {
      res.end(JSON.stringify({ room_id: ROOM }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({}));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

async function waitFor(fn, label, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function auditEvents(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

test("isolated restart recovers local active tasks, leaves remote ones, and stales running turns before sync", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-recovery-verify-"));
  let syncSnapshot = null;
  const matrix = await startFakeMatrix({
    onSync: () => {
      // Captured when the first Matrix sync arrives, i.e. before sync can
      // deliver any events/turns: receipts must already be unknown here.
      syncSnapshot = readJson(join(dataDir, "turns.json")).turns.map((turn) => ({
        id: turn.id,
        status: turn.status,
      }));
    },
  });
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

  const now = Date.now();
  const agent = (name, hostId, status = "active") => ({
    id: `@${name}:localhost`,
    name,
    username: name,
    displayName: name,
    runtime: "script",
    script: "worker",
    role: "coder",
    templateId: "generic",
    roles: ["generic"],
    tenantId: "default",
    ownerId: ADMIN,
    visibility: "public",
    status,
    accessToken: `token-${name}`,
    agentHome: join(dataDir, "agents", name),
    ...(hostId ? { hostId } : {}),
    toolsMode: "template",
    toolsEnabled: true,
    fullAccess: true,
    wakePolicy: "mention_only",
    toolGate: false,
    extraArgs: [],
    approvedTools: [],
    triage: {},
    createdAt: new Date(now).toISOString(),
  });
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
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
      agents: [
        agent("localworker"),
        agent("remoteworker", "peer:node_missing"),
        agent("idleworker"),
        agent("pausedworker", null, "paused"),
      ],
      rooms: [
        {
          id: ROOM,
          kind: "group",
          name: "Recovery room",
          mode: "brief",
          memberIds: [ADMIN, LOCAL, REMOTE, IDLE, PAUSED],
          ownerId: ADMIN,
          invitePolicy: "members",
          tenantId: "default",
          speakingMode: "mentions",
          paused: false,
          createdAt: new Date(now).toISOString(),
          lastReadTs: now,
        },
      ],
    }),
  );
  for (const dir of [
    "agents",
    "teams",
    "media",
    "backups",
    "agents/localworker",
    "agents/remoteworker",
    "agents/pausedworker",
  ]) {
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

  const dueAt = new Date(now - 1000).toISOString();
  const oldClaim = (agentId, epoch) => ({
    agentId,
    leaseUntil: now + 10 * 60_000,
    claimedAt: new Date(now).toISOString(),
    epoch,
    workspaceId: null,
    mode: "rw",
  });
  const tasksPath = join(dataDir, "tasks.json");
  const turnsPath = join(dataDir, "turns.json");
  const auditPath = join(dataDir, "audit.jsonl");
  const taskStore = new TaskStore(tasksPath);
  const localTask = taskStore.create({
    title: "local active task",
    owner: LOCAL,
    roomId: ROOM,
    dueAt,
    maxRetries: 2,
    createdBy: ADMIN,
  });
  taskStore.dispatch(localTask.id, "seed");
  taskStore.update(localTask.id, { claim: oldClaim(LOCAL, 3) });
  const remoteTask = taskStore.create({
    title: "remote active task",
    owner: REMOTE,
    roomId: ROOM,
    dueAt,
    maxRetries: 2,
    createdBy: ADMIN,
  });
  taskStore.dispatch(remoteTask.id, "seed");
  taskStore.update(remoteTask.id, { claim: oldClaim(REMOTE, 4) });
  const exhaustedTask = taskStore.create({
    title: "retry exhausted active task",
    owner: LOCAL,
    roomId: ROOM,
    dueAt,
    maxRetries: 2,
    createdBy: ADMIN,
  });
  taskStore.update(exhaustedTask.id, { retryCount: 2 });
  taskStore.dispatch(exhaustedTask.id, "seed");
  taskStore.update(exhaustedTask.id, { claim: oldClaim(LOCAL, 5) });
  const pausedTask = taskStore.create({
    title: "paused owner recovery task",
    owner: PAUSED,
    roomId: ROOM,
    dueAt,
    maxRetries: 2,
    createdBy: ADMIN,
  });
  taskStore.dispatch(pausedTask.id, "seed");
  taskStore.update(pausedTask.id, { claim: oldClaim(PAUSED, 6) });
  const heartbeatTask = taskStore.create({
    title: "unscheduled pending task",
    owner: IDLE,
    roomId: ROOM,
    createdBy: ADMIN,
  });

  const pastClock = () => Date.now() - 5000;
  const turnStore = new TurnStore(turnsPath, { now: pastClock });
  const running = turnStore.create({
    roomId: ROOM,
    triggerEventId: "$running-trigger",
    agentId: LOCAL,
  });
  turnStore.update(running.id, { status: "running" });
  const awaiting = turnStore.create({
    roomId: ROOM,
    triggerEventId: "$awaiting-trigger",
    agentId: LOCAL,
  });
  turnStore.update(awaiting.id, { status: "running" });
  turnStore.update(awaiting.id, { status: "awaiting_approval" });
  const sent = turnStore.create({
    roomId: ROOM,
    triggerEventId: "$sent-trigger",
    agentId: LOCAL,
  });
  turnStore.update(sent.id, { status: "running" });
  turnStore.update(sent.id, { status: "sent" });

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
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${base}/api/health`);
        return res.ok;
      } catch {
        return false;
      }
    },
    `server ready\n${logs}`,
    15_000,
  );

  // --- Immediately after startup, before the 5s dispatch tick ---
  const afterStart = readJson(tasksPath).tasks;
  const localAfterStart = afterStart.find((item) => item.id === localTask.id);
  assert.ok(
    ["pending", "active"].includes(localAfterStart.status),
    "local interrupted task is requeued or already redispatched by a late boot tick",
  );
  assert.equal(localAfterStart.retryCount, 1, "local task retryCount increments once");
  assert.equal(localAfterStart.needsAttention, false);
  assert.ok(
    localAfterStart.checkpoints.some((cp) => /recovery 1\/2/.test(String(cp.text ?? ""))),
    "recovery checkpoint recorded even if the boot tick already fired",
  );
  if (localAfterStart.status === "pending") {
    assert.equal(localAfterStart.claim, null, "old local claim must be cleared");
  }

  const remoteAfterStart = afterStart.find((item) => item.id === remoteTask.id);
  assert.equal(remoteAfterStart.status, "active", "remote task must stay active");
  assert.deepEqual(remoteAfterStart.claim, oldClaim(REMOTE, 4), "remote task claim untouched");
  assert.equal(remoteAfterStart.retryCount, 0);

  const exhaustedAfterStart = afterStart.find((item) => item.id === exhaustedTask.id);
  assert.equal(exhaustedAfterStart.status, "failed", "exhausted active task fails");
  assert.equal(exhaustedAfterStart.needsAttention, true, "exhausted task needs attention");
  assert.equal(exhaustedAfterStart.claim, null, "exhausted task old claim cleared");
  assert.match(String(exhaustedAfterStart.lastError ?? ""), /retry exhausted after restart/);

  const pausedAfterStart = afterStart.find((item) => item.id === pausedTask.id);
  assert.equal(pausedAfterStart.status, "pending", "paused owner's recovered task stays pending");
  assert.equal(pausedAfterStart.claim, null, "paused owner old claim must be cleared");
  assert.equal(pausedAfterStart.retryCount, 1, "paused owner recovery still consumes retry budget");

  const turnsAfterStart = readJson(turnsPath).turns;
  assert.equal(turnsAfterStart.find((item) => item.id === running.id).status, "unknown");
  assert.equal(turnsAfterStart.find((item) => item.id === awaiting.id).status, "unknown");
  assert.equal(turnsAfterStart.find((item) => item.id === sent.id).status, "sent");

  // First sync must already observe the stale receipts as unknown (marked
  // before sync loops start, not after receiving events from the server).
  await waitFor(() => syncSnapshot, "first Matrix sync");
  assert.equal(syncSnapshot.find((item) => item.id === running.id)?.status, "unknown");
  assert.equal(syncSnapshot.find((item) => item.id === awaiting.id)?.status, "unknown");

  // --- After the 5s startup dispatch tick: local task redispatched once ---
  await waitFor(
    () =>
      auditEvents(auditPath).some((ev) => ev.kind === "task_dispatch" && ev.taskId === localTask.id) &&
      auditEvents(auditPath).some((ev) => ev.kind === "task_dispatch" && ev.taskId === heartbeatTask.id),
    "local task re-dispatch and idle heartbeat",
    12_000,
    150,
  );
  await new Promise((r) => setTimeout(r, 1500));
  const dispatches = auditEvents(auditPath).filter((ev) => ev.kind === "task_dispatch");
  assert.equal(
    dispatches.filter((ev) => ev.taskId === localTask.id).length,
    1,
    "local task dispatched exactly once after restart",
  );
  assert.equal(
    dispatches.some((ev) => ev.taskId === remoteTask.id),
    false,
    "remote task must not be dispatched",
  );
  assert.equal(
    dispatches.some((ev) => ev.taskId === exhaustedTask.id),
    false,
    "retry-exhausted task must not be dispatched",
  );
  assert.equal(
    dispatches.some((ev) => ev.taskId === pausedTask.id),
    false,
    "paused owner's task must not be dispatched",
  );
  const afterDispatch = readJson(tasksPath).tasks;
  const localRedispatched = afterDispatch.find((item) => item.id === localTask.id);
  assert.equal(localRedispatched.status, "active");
  assert.equal(localRedispatched.retryCount, 1, "re-dispatch must not increment retryCount again");
  assert.ok(
    localRedispatched.checkpoints.some((cp) => /recovery 1\/2/.test(String(cp.text ?? ""))),
    "recovery checkpoint recorded",
  );
  const remoteAfterTick = afterDispatch.find((item) => item.id === remoteTask.id);
  assert.equal(remoteAfterTick.status, "active");
  assert.deepEqual(remoteAfterTick.claim, oldClaim(REMOTE, 4));
  const heartbeatAfterTick = afterDispatch.find((item) => item.id === heartbeatTask.id);
  assert.equal(heartbeatAfterTick.status, "active");
  assert.equal(heartbeatAfterTick.checkpoints.at(-1)?.by, "idle_heartbeat");
  const pausedAfterTick = afterDispatch.find((item) => item.id === pausedTask.id);
  assert.equal(pausedAfterTick.status, "pending", "paused owner's task stays pending after scheduler tick");
  assert.equal(pausedAfterTick.blockedReason ?? null, null, "pause must not mark the task blocked");
  assert.equal(pausedAfterTick.needsAttention, false);
});
