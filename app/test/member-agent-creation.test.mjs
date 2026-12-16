import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  let roomSeq = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname.endsWith("/register")) {
      const body = JSON.parse(raw || "{}");
      res.end(
        JSON.stringify({
          user_id: `@${body.username}:localhost`,
          access_token: `token-${body.username}`,
          device_id: "TESTDEVICE",
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/login")) {
      const body = JSON.parse(raw || "{}");
      const username = body.identifier?.user ?? body.user ?? "user";
      res.end(JSON.stringify({ user_id: `@${username}:localhost`, access_token: `token-${username}` }));
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) {
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      await new Promise((r) => setTimeout(r, 200));
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/createRoom")) {
      roomSeq += 1;
      res.end(JSON.stringify({ room_id: `!room${roomSeq}:localhost` }));
      return;
    }
    if (req.method === "POST" && url.pathname.includes("/join/")) {
      res.end(JSON.stringify({ room_id: `!joined${Date.now()}:localhost` }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ errcode: "M_NOT_FOUND", error: "not found" }));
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

async function startTestApp(t, { workspaceRoot = null } = {}) {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-member-create-"));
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
    if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  });

  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      homeserver: `http://127.0.0.1:${matrix.port}`,
      serverName: "localhost",
      human: {
        id: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "admin-token",
      },
      registrationToken: "test-registration-token",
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
  const { user: alice } = auth.createUser({
    username: "alice",
    password: "alice-password",
    displayName: "Alice",
    role: "member",
    tenantId: "default",
  });
  const { user: bob } = auth.createUser({
    username: "bob",
    password: "bob-password",
    displayName: "Bob",
    role: "member",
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
      ...(workspaceRoot ? { AGENT_IM_WORKSPACE_ROOT: workspaceRoot } : {}),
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
      // server not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, `test server failed to start:\n${logs}`);

  return { base, dataDir, logs: () => logs, alice, bob, admin: { id: "@admin:localhost" } };
}

async function login(base, username, password) {
  const res = await apiJson(base, "/api/auth/login", { method: "POST", body: { username, password } });
  assert.equal(res.status, 200, `login failed for ${username}: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

test("member can create a public agent owned by themselves and same-tenant members can access it", async (t) => {
  const app = await startTestApp(t);
  const aliceToken = await login(app.base, "alice", "alice-password");
  const bobToken = await login(app.base, "bob", "bob-password");

  const anonymous = await apiJson(app.base, "/api/agents", {
    method: "POST",
    body: { username: "anon-helper", runtime: "script" },
  });
  assert.equal(anonymous.status, 401, "unauthenticated callers cannot create agents");

  const created = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: aliceToken,
    body: {
      username: "shared-helper",
      displayName: "Shared Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "public",
      tenantId: "other-tenant",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.id, "@shared-helper:localhost");
  assert.equal(created.data.ownerId, app.alice.id);
  assert.equal(created.data.tenantId, "default");
  assert.equal(created.data.visibility, "public");

  const bobBoot = await apiJson(app.base, "/api/bootstrap", { token: bobToken });
  const bobSees = bobBoot.data.agents.find((agent) => agent.id === "@shared-helper:localhost");
  assert.ok(bobSees, "same-tenant member should see the public agent");
  assert.equal(bobSees.ownerId, app.alice.id);
  assert.equal(bobSees.visibility, "public");
  assert.equal(bobSees.tenantId, "default");
  const bobCard = await apiJson(app.base, `/api/agents/${encodeURIComponent(created.data.id)}/card`, {
    token: bobToken,
  });
  assert.equal(bobCard.status, 200, "same-tenant member can view the public agent card");

  const bobPatch = await apiJson(app.base, `/api/agents/${encodeURIComponent(created.data.id)}`, {
    method: "PATCH",
    token: bobToken,
    body: { displayName: "Hijacked" },
  });
  assert.equal(bobPatch.status, 403, "another member must not manage someone else's public agent");

  const alicePatch = await apiJson(app.base, `/api/agents/${encodeURIComponent(created.data.id)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { displayName: "Shared Helper v2" },
  });
  assert.equal(alicePatch.status, 200, "creator should manage their own agent");

  const privateCreated = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: aliceToken,
    body: {
      username: "private-helper",
      displayName: "Private Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "private",
    },
  });
  assert.equal(privateCreated.status, 200, JSON.stringify(privateCreated.data));
  const bobBootAfter = await apiJson(app.base, "/api/bootstrap", { token: bobToken });
  assert.equal(
    bobBootAfter.data.agents.some((agent) => agent.id === "@private-helper:localhost"),
    false,
    "private agent stays hidden from other members",
  );

  const stored = JSON.parse(readFileSync(join(app.dataDir, "state.json"), "utf8"));
  const storedAgent = stored.agents.find((agent) => agent.id === "@shared-helper:localhost");
  assert.equal(storedAgent.ownerId, app.alice.id);
  assert.equal(storedAgent.tenantId, "default");
  assert.equal(storedAgent.visibility, "public");

  const auditLines = readFileSync(join(app.dataDir, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const audit = auditLines.find(
    (entry) => entry.kind === "agent_created" && entry.agentId === created.data.id,
  );
  assert.ok(audit, "agent creation should be audited");
  assert.equal(audit.by, app.alice.id);
  assert.equal(audit.visibility, "public");
  assert.equal(audit.tenantId, "default");
});

test("admin agent creation keeps admin ownership and private visibility", async (t) => {
  const app = await startTestApp(t);
  const adminToken = await login(app.base, "admin", "admin-password");
  const created = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "admin-helper",
      displayName: "Admin Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "private",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.ownerId, app.admin.id);
  assert.equal(created.data.tenantId, "default");
  assert.equal(created.data.visibility, "private");
});

test("node workspace root provisions agent and task subspaces", async (t) => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agentim-ws-root-"));
  const app = await startTestApp(t, { workspaceRoot });
  const adminToken = await login(app.base, "admin", "admin-password");

  const agentRes = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: { username: "ws-helper", displayName: "WS Helper", runtime: "script", templateId: "generic" },
  });
  assert.equal(agentRes.status, 200, JSON.stringify(agentRes.data));
  const agentDir = join(workspaceRoot, "agents", "ws-helper");
  assert.equal(existsSync(agentDir), true, "agent default workspace should be created under the node root");
  const state = JSON.parse(readFileSync(join(app.dataDir, "state.json"), "utf8"));
  assert.equal(state.agents.find((agent) => agent.id === agentRes.data.id)?.cwd, agentDir);

  const taskRes = await apiJson(app.base, "/api/tasks", {
    method: "POST",
    token: adminToken,
    body: { title: "workspace root task" },
  });
  assert.equal(taskRes.status, 200, JSON.stringify(taskRes.data));
  assert.ok(taskRes.data.workspace, "task should get an auto-provisioned workspace");
  const taskDir = join(workspaceRoot, "tasks", taskRes.data.id);
  assert.equal(taskRes.data.workspace.path, taskDir);
  assert.equal(taskRes.data.workspace.provider, "folder");
  assert.equal(taskRes.data.workspace.taskId, taskRes.data.id);
  assert.equal(existsSync(taskDir), true, "task workspace should be created under the node root");

  const recurringRes = await apiJson(app.base, "/api/tasks", {
    method: "POST",
    token: adminToken,
    body: { title: "recurring task", intervalMinutes: 60 },
  });
  assert.equal(recurringRes.status, 200, JSON.stringify(recurringRes.data));
  assert.equal(recurringRes.data.workspace, null, "recurring tasks do not bind a workspace");
  assert.equal(existsSync(join(workspaceRoot, "tasks", recurringRes.data.id)), false);

  const explicitDir = join(workspaceRoot, "explicit-agent");
  mkdirSync(explicitDir, { recursive: true });
  const explicitRes = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "ws-explicit",
      runtime: "script",
      templateId: "generic",
      cwd: explicitDir,
    },
  });
  assert.equal(explicitRes.status, 200, JSON.stringify(explicitRes.data));
  const after = JSON.parse(readFileSync(join(app.dataDir, "state.json"), "utf8"));
  assert.equal(after.agents.find((agent) => agent.id === explicitRes.data.id)?.cwd, explicitDir);
  assert.equal(existsSync(join(workspaceRoot, "agents", "ws-explicit")), false);
});
