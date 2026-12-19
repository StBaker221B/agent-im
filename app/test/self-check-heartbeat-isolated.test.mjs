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

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const IDLE = "@idleworker:localhost";
const QUIET = "@quietworker:localhost";
const ROOM = "!selfcheck-room:localhost";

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
  let eventSeq = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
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
            [IDLE]: { display_name: "Idle Worker" },
            [QUIET]: { display_name: "Quiet Worker" },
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

test("idle self-check wakes an agent with a ready task once, not an agent without signals", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-self-check-"));
  const matrix = await startFakeMatrix();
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
  const agent = (name, id) => ({
    id,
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
    status: "active",
    accessToken: `token-${name}`,
    agentHome: join(dataDir, "agents", name),
    toolsMode: "off",
    toolsEnabled: false,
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
      agents: [agent("idleworker", IDLE), agent("quietworker", QUIET)],
      rooms: [
        {
          id: ROOM,
          kind: "group",
          name: "Self-check room",
          mode: "brief",
          memberIds: [ADMIN, IDLE, QUIET],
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
  for (const dir of ["agents", "teams", "media", "backups", "agents/idleworker", "agents/quietworker"]) {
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
  const tasksPath = join(dataDir, "tasks.json");
  const auditPath = join(dataDir, "audit.jsonl");
  const taskStore = new TaskStore(tasksPath);
  const readyTask = taskStore.create({
    title: "pending task for self-check",
    owner: IDLE,
    roomId: ROOM,
    createdBy: ADMIN,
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
      AGENT_IM_TASK_HEARTBEAT_MS: "0",
      AGENT_IM_AGENT_SELF_CHECK_MS: "30000",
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

  // Script runtime agents must never be self-checked: the heartbeat would be
  // echoed or relayed instead of judged, self-sustaining across agents.
  await new Promise((r) => setTimeout(r, 6500));
  const audits = auditEvents(auditPath);
  assert.equal(
    audits.filter((ev) => ev.kind === "self_check_wake").length,
    0,
    "script runtime agents must not receive self-check wakes",
  );
  assert.equal(
    audits.filter((ev) => ev.kind === "self_check_replay" || ev.kind === "self_check_skipped").length,
    0,
    "script runtime agents must not be self-check replayed or skipped",
  );
  assert.equal(
    audits.some((ev) => ev.kind === "task_dispatch" && ev.agentId === IDLE),
    false,
    "no self-check task dispatch to script runtime owner",
  );
  assert.equal(
    audits.some((ev) => ev.kind === "task_dispatch" && ev.agentId === QUIET),
    false,
    "no task dispatched to the quiet agent",
  );
  const tasksAfter = JSON.parse(readFileSync(tasksPath, "utf8")).tasks;
  const after = tasksAfter.find((item) => item.id === readyTask.id);
  assert.equal(after.status, "pending");
  assert.equal(after.checkpoints.length, 0);

  // Agent-level configuration via API.
  const login = await apiJson(base, "/api/auth/login", {
    method: "POST",
    body: { username: "admin", password: "admin-password" },
  });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const token = login.data.token;
  const patched = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}`, {
    method: "PATCH",
    token,
    body: { selfCheck: false, selfCheckMs: 60000 },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.selfCheck, false);
  assert.equal(patched.data.selfCheckMs, 60000);
  const boot = await apiJson(base, "/api/bootstrap", { token });
  const idles = (boot.data.agents ?? []).find((item) => item.id === IDLE);
  assert.equal(idles.selfCheck, false);
  assert.equal(idles.selfCheckMs, 60000);

  // Knowledge CRUD + reload API, and handoff archive retention.
  const badName = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}/knowledge/bad.js`, {
    method: "PUT",
    token,
    body: { content: "nope" },
  });
  assert.equal(badName.status, 400);
  const putKnowledge = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}/knowledge/notes.md`, {
    method: "PUT",
    token,
    body: { content: "# Notes\nremember this" },
  });
  assert.equal(putKnowledge.status, 200, JSON.stringify(putKnowledge.data));
  const listed = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}/knowledge`, { token });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.ok(listed.data.files.some((file) => file.name === "notes.md" && file.content.includes("remember")));
  const reloaded = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}/knowledge/reload`, {
    method: "POST",
    token,
    body: {},
  });
  assert.equal(reloaded.status, 200, JSON.stringify(reloaded.data));
  assert.equal(reloaded.data.reloaded, true);
  const handoff = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}/session/handoff`, {
    method: "POST",
    token,
    body: {},
  });
  assert.equal(handoff.status, 200, JSON.stringify(handoff.data));
  assert.ok(handoff.data.archivePath && existsSync(handoff.data.archivePath), "handoff archive exists");
  const deleted = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}/knowledge/notes.md`, {
    method: "DELETE",
    token,
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  const afterDelete = await apiJson(base, `/api/agents/${encodeURIComponent(IDLE)}/knowledge`, { token });
  assert.equal(
    afterDelete.data.files.some((file) => file.name === "notes.md"),
    false,
  );
});
