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

test("org host-exec policy API requires admin of the bound host tenant", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-host-exec-auth-"));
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
        id: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "admin-token",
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

  const adminToken = await login(base, "admin", "admin-password");
  const aliceToken = await login(base, "alice", "alice-password");
  const otherAdminToken = await login(base, "other-admin", "other-password");

  // Host-tenant admin can read and update the policy.
  const initial = await apiJson(base, "/api/org/host-exec", { token: adminToken });
  assert.equal(initial.status, 200, JSON.stringify(initial.data));
  assert.equal(initial.data.enabled, false);

  // Another tenant's admin must not read or change the host policy.
  const crossGet = await apiJson(base, "/api/org/host-exec", { token: otherAdminToken });
  assert.equal(crossGet.status, 403, "cross-tenant admin must not read host-exec policy");
  assert.match(String(crossGet.data?.error ?? ""), /host tenant admin required/);
  const crossPatch = await apiJson(base, "/api/org/host-exec", {
    method: "PATCH",
    token: otherAdminToken,
    body: { enabled: true, allowedSenders: [] },
  });
  assert.equal(crossPatch.status, 403, "cross-tenant admin must not change host-exec policy");
  assert.equal(existsSync(join(dataDir, "org-remote-exec.json")), false);

  // Same-tenant non-admin members are still rejected.
  const memberGet = await apiJson(base, "/api/org/host-exec", { token: aliceToken });
  assert.equal(memberGet.status, 403);
  const memberPatch = await apiJson(base, "/api/org/host-exec", {
    method: "PATCH",
    token: aliceToken,
    body: { enabled: true },
  });
  assert.equal(memberPatch.status, 403);

  // The host admin's update persists to disk.
  const patched = await apiJson(base, "/api/org/host-exec", {
    method: "PATCH",
    token: adminToken,
    body: { enabled: true, allowedSenders: [] },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.enabled, true);
  const stored = JSON.parse(readFileSync(join(dataDir, "org-remote-exec.json"), "utf8"));
  assert.equal(stored.enabled, true);
});
