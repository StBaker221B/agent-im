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
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname.endsWith("/login")) {
      const body = JSON.parse(raw || "{}");
      const username = body.identifier?.user ?? body.user ?? "user";
      res.end(JSON.stringify({ user_id: `@${username}:localhost`, access_token: `token-${username}` }));
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) {
      res.end("{}");
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
      return;
    }
    res.statusCode = 200;
    res.end("{}");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

async function api(base, path, { method = "GET", token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, data };
}

async function login(base, username, password) {
  const result = await api(base, "/api/auth/login", {
    method: "POST",
    body: { username, password },
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.token;
}

test("goal API enforces tenant visibility, owner writes, task linkage, and delete safety", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-goals-api-"));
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
      homeserver: `http://127.0.0.1:${matrix.port}`,
      serverName: "localhost",
      human: {
        id: "@admin:localhost",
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
    id: "@admin:localhost",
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
    username: "other-admin",
    password: "other-password",
    displayName: "Other Admin",
    role: "admin",
    tenantId: "tenant-b",
  });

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
    stdio: "ignore",
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      // starting
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.ok(Date.now() < deadline, "server did not start");

  const admin = await login(base, "admin", "admin-password");
  const alice = await login(base, "alice", "alice-password");
  const other = await login(base, "other-admin", "other-password");
  const created = await api(base, "/api/goals", {
    method: "POST",
    token: admin,
    body: {
      title: "Ship Goal support",
      acceptance: "Workbench and API work",
      ownerId: "@admin:localhost",
      priority: 5,
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const goalId = created.data.goal.id;
  const listed = await api(base, "/api/goals", { token: alice });
  assert.equal(listed.status, 200);
  assert.equal(
    listed.data.goals.some((goal) => goal.id === goalId),
    true,
  );
  assert.equal(
    (await api(base, `/api/goals/${goalId}`, { method: "PATCH", token: alice, body: { status: "paused" } }))
      .status,
    403,
  );
  assert.equal((await api(base, `/api/goals/${goalId}`, { token: other })).status, 404);
  assert.equal(
    (
      await api(base, `/api/goals/${goalId}/checkpoint`, {
        method: "POST",
        token: alice,
        body: { text: "not allowed" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await api(base, `/api/goals/${goalId}/checkpoint`, {
        method: "POST",
        token: admin,
        body: { text: "API and UI tracked" },
      })
    ).status,
    200,
  );

  const taskResult = await api(base, "/api/tasks", {
    method: "POST",
    token: admin,
    body: { title: "Implement goal UI", goalId },
  });
  assert.equal(taskResult.status, 200, JSON.stringify(taskResult.data));
  const taskId = taskResult.data.id;
  assert.equal(taskResult.data.goalId, goalId);
  const detail = await api(base, `/api/goals/${goalId}`, { token: admin });
  assert.equal(detail.data.goal.progress.total, 1);
  assert.equal(detail.data.goal.tasks[0].id, taskId);
  assert.equal((await api(base, `/api/goals/${goalId}`, { method: "DELETE", token: admin })).status, 409);
  await api(base, `/api/tasks/${taskId}`, {
    method: "PATCH",
    token: admin,
    body: { status: "done" },
  });
  assert.equal((await api(base, `/api/goals/${goalId}`, { method: "DELETE", token: admin })).status, 200);
});

test("goal list and detail enforce room and private-agent visibility", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-goals-visibility-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const privateRoomId = "!admin-only:localhost";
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
      homeserver: `http://127.0.0.1:${matrix.port}`,
      serverName: "localhost",
      human: {
        id: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "token-admin",
      },
      agents: [],
      rooms: [
        {
          id: privateRoomId,
          kind: "group",
          name: "Admin only",
          memberIds: ["@admin:localhost"],
          tenantId: "default",
          ownerId: "@admin:localhost",
          visibility: "private",
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  );
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
  const auth = new AuthStore({ dataDir });
  auth.ensureAdmin({
    id: "@admin:localhost",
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
    stdio: "ignore",
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      // starting
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.ok(Date.now() < deadline, "server did not start");

  const admin = await login(base, "admin", "admin-password");
  const alice = await login(base, "alice", "alice-password");
  const agentResult = await api(base, "/api/agents", {
    method: "POST",
    token: admin,
    body: {
      username: "private-helper",
      displayName: "Private Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "private",
    },
  });
  assert.equal(agentResult.status, 200, JSON.stringify(agentResult.data));
  const privateAgentId = agentResult.data.id;

  const roomGoal = await api(base, "/api/goals", {
    method: "POST",
    token: admin,
    body: { title: "Room-bound goal", ownerId: "@admin:localhost", roomId: privateRoomId },
  });
  const agentGoal = await api(base, "/api/goals", {
    method: "POST",
    token: admin,
    body: { title: "Private-agent goal", ownerId: privateAgentId },
  });
  assert.equal(roomGoal.status, 200, JSON.stringify(roomGoal.data));
  assert.equal(agentGoal.status, 200, JSON.stringify(agentGoal.data));

  const aliceList = await api(base, "/api/goals", { token: alice });
  assert.equal(aliceList.status, 200);
  assert.equal(
    aliceList.data.goals.some((goal) => goal.id === roomGoal.data.goal.id),
    false,
  );
  assert.equal(
    aliceList.data.goals.some((goal) => goal.id === agentGoal.data.goal.id),
    false,
  );
  for (const goalId of [roomGoal.data.goal.id, agentGoal.data.goal.id]) {
    assert.equal((await api(base, `/api/goals/${goalId}`, { token: alice })).status, 404);
    assert.equal(
      (
        await api(base, `/api/goals/${goalId}`, {
          method: "PATCH",
          token: alice,
          body: { status: "paused" },
        })
      ).status,
      404,
    );
  }
  const adminList = await api(base, "/api/goals", { token: admin });
  assert.equal(
    adminList.data.goals.some((goal) => goal.id === roomGoal.data.goal.id),
    true,
  );
  assert.equal(
    adminList.data.goals.some((goal) => goal.id === agentGoal.data.goal.id),
    true,
  );
});
