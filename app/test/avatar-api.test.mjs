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
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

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
    if (req.method === "GET" && url.pathname.endsWith("/messages")) {
      res.end(
        JSON.stringify({
          start: "s0",
          end: "s1",
          chunk: [
            {
              event_id: "$avatar-message",
              sender: "@admin:localhost",
              type: "m.room.message",
              origin_server_ts: Date.parse("2026-12-18T15:00:00Z"),
              content: { msgtype: "m.text", body: "hello avatar" },
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
      return;
    }
    res.end("{}");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

async function request(base, path, { method = "GET", token, body, raw, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
  });
  return res;
}

async function jsonRequest(base, path, options = {}) {
  const res = await request(base, path, options);
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    data: text ? JSON.parse(text) : null,
  };
}

async function login(base, username, password) {
  const result = await jsonRequest(base, "/api/auth/login", {
    method: "POST",
    body: { username, password },
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.token;
}

test("avatar API stores, serves, versions, removes and propagates avatarUrl", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-avatar-api-"));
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
        matrixId: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "token-admin",
      },
      agents: [],
      rooms: [
        {
          id: "!room:localhost",
          kind: "group",
          name: "Avatar room",
          memberIds: ["@admin:localhost", "@alice:localhost"],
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
  auth.setMatrixId("@admin:localhost", "@admin:localhost");
  const alice = auth.createUser({
    username: "alice",
    password: "alice-password",
    displayName: "Alice",
    role: "member",
    tenantId: "default",
  }).user;
  auth.setMatrixId(alice.id, "@alice:localhost");
  const other = auth.createUser({
    username: "other",
    password: "other-password",
    displayName: "Other",
    role: "admin",
    tenantId: "tenant-b",
  }).user;
  auth.setMatrixId(other.id, "@other:localhost");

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
  const otherToken = await login(base, "other", "other-password");
  const before = await jsonRequest(base, "/api/auth/me", { token: admin });
  assert.equal(before.data.user.avatarUrl, null);

  const invalid = await jsonRequest(base, "/api/me/avatar", {
    method: "POST",
    token: admin,
    raw: Buffer.from("not-a-png"),
    headers: { "Content-Type": "image/png" },
  });
  assert.equal(invalid.status, 415);

  const upload = await jsonRequest(base, "/api/me/avatar", {
    method: "POST",
    token: admin,
    raw: PNG,
    headers: { "Content-Type": "image/png" },
  });
  assert.equal(upload.status, 200, JSON.stringify(upload.data));
  const avatarUrl = upload.data.avatarUrl;
  assert.match(avatarUrl, /^\/api\/avatars\/.+\?v=[0-9a-f]{16}$/);
  const relogin = await jsonRequest(base, "/api/auth/login", {
    method: "POST",
    body: { username: "admin", password: "admin-password" },
  });
  assert.equal(relogin.data.user.avatarUrl, avatarUrl);

  const image = await request(base, avatarUrl, { token: admin });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.match(image.headers.get("cache-control"), /private.*immutable/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);
  const etag = image.headers.get("etag");
  const cached = await request(base, avatarUrl, {
    token: admin,
    headers: { "If-None-Match": etag },
  });
  assert.equal(cached.status, 304);

  const crossTenant = await request(base, avatarUrl, { token: otherToken });
  assert.equal(crossTenant.status, 404);

  const boot = await jsonRequest(base, "/api/bootstrap", { token: admin });
  assert.equal(boot.status, 200);
  assert.equal(boot.data.human.avatarUrl, avatarUrl);
  const room = boot.data.rooms.find((item) => item.id === "!room:localhost");
  const member = room.members.find((item) => item.id === "@admin:localhost");
  assert.equal(member.avatarUrl, avatarUrl);

  const messages = await jsonRequest(
    base,
    `/api/rooms/${encodeURIComponent("!room:localhost")}/messages?limit=20`,
    { token: admin },
  );
  assert.equal(messages.status, 200);
  const sent = messages.data.messages.find((message) => message.id === "$avatar-message");
  assert.equal(sent.avatarUrl, avatarUrl);

  const replaced = await jsonRequest(base, "/api/me/avatar", {
    method: "POST",
    token: admin,
    raw: JPEG,
    headers: { "Content-Type": "image/jpeg" },
  });
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.data.avatarUrl, avatarUrl);
  assert.equal((await request(base, avatarUrl, { token: admin })).status, 404);
  assert.equal((await request(base, replaced.data.avatarUrl, { token: admin })).status, 200);

  const removed = await jsonRequest(base, "/api/me/avatar", {
    method: "DELETE",
    token: admin,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.avatarUrl, null);
  assert.equal((await request(base, replaced.data.avatarUrl, { token: admin })).status, 404);
});
