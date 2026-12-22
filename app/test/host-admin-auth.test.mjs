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
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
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

async function login(base, username, password) {
  const res = await apiJson(base, "/api/auth/login", { method: "POST", body: { username, password } });
  assert.equal(res.status, 200, `login failed for ${username}: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

async function startApp(dataDir, port, authEnabled) {
  let logs = "";
  const child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_IM_HOST: "127.0.0.1",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: authEnabled ? "enabled" : "disabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_BUS: "1",
      AGENT_IM_WRITE_RATE_LIMIT: "1000",
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: `http://127.0.0.1:${port}`,
      AGENT_IM_PEER_PING_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  const base = `http://127.0.0.1:${port}`;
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
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.ok(ready, `test server failed to start:\n${logs}`);
  return {
    base,
    child,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill();
      await new Promise((resolveExit) => {
        child.once("exit", resolveExit);
        setTimeout(resolveExit, 2000);
      });
    },
  };
}

test("global admin/settings endpoints reject cross-tenant admins but stay usable for the host admin and local mode", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-host-admin-auth-"));
  const port = await freePort();
  let app = null;
  t.after(async () => {
    await app?.stop();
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

  app = await startApp(dataDir, port, true);
  const hostAdmin = await login(app.base, "admin", "admin-password");
  const member = await login(app.base, "alice", "alice-password");
  const otherAdmin = await login(app.base, "other-admin", "other-password");

  const routes = [
    { method: "GET", path: "/api/logs/summary" },
    { method: "PATCH", path: "/api/settings", body: { policy: { agentRooms: "open" } } },
    { method: "POST", path: "/api/admin/pause-all", body: { paused: false } },
    { method: "POST", path: "/api/admin/tools-mode", body: { mode: "off" } },
    { method: "POST", path: "/api/admin/agents-visibility", body: { visibility: "public" } },
    { method: "POST", path: "/api/admin/dm-privacy-migration" },
    { method: "POST", path: "/api/admin/kill", body: { kill: false } },
    { method: "GET", path: "/api/admin/backups" },
    { method: "POST", path: "/api/admin/backup" },
  ];
  for (const route of routes) {
    const cross = await apiJson(app.base, route.path, {
      method: route.method,
      token: otherAdmin,
      body: route.body,
    });
    assert.equal(cross.status, 403, `cross-tenant admin must be denied on ${route.method} ${route.path}`);
    assert.match(String(cross.data?.error ?? ""), /host tenant admin required/);
    const denied = await apiJson(app.base, route.path, {
      method: route.method,
      token: member,
      body: route.body,
    });
    assert.equal(denied.status, 403, `same-tenant member must be denied on ${route.method} ${route.path}`);
    const allowed = await apiJson(app.base, route.path, {
      method: route.method,
      token: hostAdmin,
      body: route.body,
    });
    assert.ok(
      allowed.status >= 200 && allowed.status < 300,
      `host admin should be allowed on ${route.method} ${route.path}: ${allowed.status} ${JSON.stringify(allowed.data)}`,
    );
  }

  // Operator webhook URL validation: unsafe schemes/addresses are rejected at
  // save time, while public http(s) URLs save and clearing works.
  const badWebhooks = [
    "ftp://hooks.example.com/x",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "not a url",
    "http://169.254.169.254/latest/meta-data",
    "http://169.254.1.2/",
    "http://0xa9fea9fe/",
    "http://[fe80::1]/x",
    "http://[fd00:ec2::254]/x",
    "http://[::ffff:169.254.169.254]/x",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://100.100.100.200/latest/meta-data",
    "http://127.0.0.1/x",
    "http://[::1]/x",
    "http://localhost/x",
    "http://sub.localhost/x",
  ];
  for (const webhookUrl of badWebhooks) {
    const rejected = await apiJson(app.base, "/api/settings", {
      method: "PATCH",
      token: hostAdmin,
      body: { policy: { operator: { webhookUrl } } },
    });
    assert.equal(rejected.status, 400, `unsafe webhook URL must be rejected: ${webhookUrl}`);
    assert.match(String(rejected.data?.error ?? ""), /webhookUrl/);
  }
  const goodWebhook = "https://hooks.example.com/agent-im";
  const savedWebhook = await apiJson(app.base, "/api/settings", {
    method: "PATCH",
    token: hostAdmin,
    body: { policy: { operator: { webhookUrl: goodWebhook } } },
  });
  assert.equal(savedWebhook.status, 200, JSON.stringify(savedWebhook.data));
  assert.equal(savedWebhook.data.policy.operator.webhookUrl, goodWebhook);
  const clearedWebhook = await apiJson(app.base, "/api/settings", {
    method: "PATCH",
    token: hostAdmin,
    body: { policy: { operator: { webhookUrl: "" } } },
  });
  assert.equal(clearedWebhook.status, 200, JSON.stringify(clearedWebhook.data));
  assert.equal(clearedWebhook.data.policy.operator.webhookUrl, null);

  const badParallel = await apiJson(app.base, "/api/settings", {
    method: "PATCH",
    token: hostAdmin,
    body: { policy: { parallelismMode: "invalid" } },
  });
  assert.equal(badParallel.status, 400);
  const savedParallel = await apiJson(app.base, "/api/settings", {
    method: "PATCH",
    token: hostAdmin,
    body: { policy: { parallelismMode: "production" } },
  });
  assert.equal(savedParallel.status, 200, JSON.stringify(savedParallel.data));
  assert.equal(savedParallel.data.policy.parallelismMode, "production");
  assert.equal(savedParallel.data.restartRequired, true);
  const clearedParallel = await apiJson(app.base, "/api/settings", {
    method: "PATCH",
    token: hostAdmin,
    body: { policy: { parallelismMode: "off" } },
  });
  assert.equal(clearedParallel.status, 200, JSON.stringify(clearedParallel.data));
  assert.equal(clearedParallel.data.policy.parallelismMode, "off");

  // Local mode (auth disabled) keeps these endpoints usable.
  await app.stop();
  const localPort = await freePort();
  app = await startApp(dataDir, localPort, false);
  const localSettings = await apiJson(app.base, "/api/settings", {
    method: "PATCH",
    body: { policy: { agentContact: "open" } },
  });
  assert.equal(localSettings.status, 200, JSON.stringify(localSettings.data));
  const localLogs = await apiJson(app.base, "/api/logs/summary");
  assert.equal(localLogs.status, 200, JSON.stringify(localLogs.data));
  const localPause = await apiJson(app.base, "/api/admin/pause-all", {
    method: "POST",
    body: { paused: false },
  });
  assert.equal(localPause.status, 200, JSON.stringify(localPause.data));
});
