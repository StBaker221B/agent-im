import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      res.end("{}");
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
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function startMinimalParallelismServer(t, overrides = {}) {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-parallelism-minimal-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const agentHome = join(dataDir, "agents", "legacy");
  mkdirSync(agentHome, { recursive: true });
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
        accessToken: "admin-token",
      },
      agents: [
        {
          id: "@legacy:localhost",
          name: "legacy",
          displayName: "Legacy",
          runtime: "claude",
          role: "generic",
          templateId: "generic",
          status: "active",
          visibility: "public",
          tenantId: "default",
          ownerId: "@admin:localhost",
          accessToken: "legacy-token",
          agentHome,
        },
      ],
      rooms: [],
    }),
  );
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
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
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: base,
      AGENT_IM_PEER_PING_MS: "0",
      AGENT_IM_AGENT_PARALLELISM: "2",
      AGENT_IM_AGENT_PARALLELISM_MAX: "4",
      AGENT_IM_NODE_PARALLELISM: "2",
      ...overrides,
    },
    stdio: "ignore",
  });
  t.after(async () => {
    if (child.exitCode === null) {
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
  const deadline = Date.now() + 15_000;
  let health = null;
  while (Date.now() < deadline && !health?.ok) {
    try {
      const res = await api(base, "/api/health");
      if (res.status === 200) health = res.data;
    } catch {
      // starting
    }
    if (!health?.ok) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.equal(health?.ok, true, "server did not become healthy");
  return { base, child, dataDir, health };
}

test("parallelism API defaults serial, gates production, validates input and rolls back", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-parallelism-api-"));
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

  const legacyHome = join(dataDir, "agents", "legacy");
  mkdirSync(legacyHome, { recursive: true });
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
        accessToken: "admin-token",
      },
      agents: [
        {
          id: "@legacy:localhost",
          name: "legacy",
          displayName: "Legacy",
          runtime: "claude",
          role: "generic",
          templateId: "generic",
          status: "active",
          visibility: "public",
          tenantId: "default",
          ownerId: "@admin:localhost",
          accessToken: "legacy-token",
          agentHome: legacyHome,
        },
      ],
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

  const commonEnv = {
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
    AGENT_IM_AGENT_PARALLELISM: "2",
    AGENT_IM_AGENT_PARALLELISM_MAX: "16",
    AGENT_IM_NODE_PARALLELISM: "8",
  };
  const startServer = (overrides = {}) => {
    child = spawn(process.execPath, [serverScript], {
      cwd: repoRoot,
      env: { ...commonEnv, ...overrides },
      stdio: "ignore",
    });
  };
  const waitReady = async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) return;
      } catch {
        // starting
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    assert.fail("server did not start");
  };
  startServer();
  await waitReady();

  const health = await api(base, "/api/health");
  assert.equal(health.status, 200);
  assert.deepEqual(health.data.parallelism, {
    featureState: "p0_config_only",
    configuredDefault: 2,
    configuredMax: 16,
    protectionMax: 64,
    nodeParallelism: 8,
    nodeProtectionMax: 1024,
    effectiveParallelism: 1,
    rollback: {
      available: true,
      strategy: "drain_to_serial",
      effectiveParallelism: 1,
    },
  });

  const login = await api(base, "/api/auth/login", {
    method: "POST",
    body: { username: "admin", password: "admin-password" },
  });
  assert.equal(login.status, 200);
  const token = login.data.token;
  const rollbackInactive = await api(base, "/api/admin/parallelism/rollback", {
    method: "POST",
    token,
    body: { reason: "must not drain serial process" },
  });
  assert.equal(rollbackInactive.status, 409);
  assert.match(rollbackInactive.data.error, /not active/);

  const listed = await api(base, "/api/agents", { token });
  assert.equal(listed.status, 200);
  const legacy = listed.data.agents.find((agent) => agent.id === "@legacy:localhost");
  assert.equal(legacy.configuredParallelism, 2);
  assert.equal(legacy.effectiveParallelism, 1);
  assert.equal(legacy.featureState, "p0_config_only");
  assert.deepEqual(legacy.parallelismMissing, []);
  assert.equal(legacy.nodeParallelism, 8);
  assert.equal(legacy.runtimeCapabilities.multi_session, true);
  assert.equal(legacy.runtimeCapabilities.interrupt, true);
  assert.deepEqual(legacy.activeTurns, []);
  assert.equal(legacy.activeTurnCount, 0);

  const tooHigh = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    token,
    body: { parallelism: 17 },
  });
  assert.equal(tooHigh.status, 400);
  assert.match(tooHigh.data.error, /between 1 and 16/);

  const invalid = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    token,
    body: { parallelism: 2.5 },
  });
  assert.equal(invalid.status, 400);

  const legacyOne = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    token,
    body: { parallelism: 1 },
  });
  assert.equal(legacyOne.status, 200);
  assert.equal(legacyOne.data.parallelism, 1);
  assert.equal(legacyOne.data.configuredParallelism, 1);
  assert.equal(legacyOne.data.effectiveParallelism, 1);

  const raised = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    token,
    body: { parallelism: 8 },
  });
  assert.equal(raised.status, 200, JSON.stringify(raised.data));
  assert.equal(raised.data.parallelism, 8);
  assert.equal(raised.data.configuredParallelism, 8);
  assert.equal(raised.data.effectiveParallelism, 1);
  assert.equal(raised.data.featureState, "p0_config_only");

  const created = await api(base, "/api/agents", {
    method: "POST",
    token,
    body: {
      username: "scripty",
      displayName: "Scripty",
      runtime: "script",
      parallelism: 8,
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.parallelism, 1);
  assert.equal(created.data.configuredParallelism, 1);
  assert.equal(created.data.effectiveParallelism, 1);
  assert.deepEqual(created.data.runtimeCapabilities.unsupportedReasons, ["script_runtime", "interrupt"]);

  const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const blocked = audit.find(
    (entry) => entry.kind === "parallel_gate_blocked" && entry.agentId === "@legacy:localhost",
  );
  assert.ok(blocked);
  assert.equal(blocked.configuredParallelism, 8);
  assert.equal(blocked.effectiveParallelism, 1);
  assert.equal(blocked.featureState, "p0_config_only");

  child.kill();
  await new Promise((resolveExit) => {
    if (child.exitCode !== null) return resolveExit();
    child.once("exit", resolveExit);
    setTimeout(resolveExit, 3000);
  });
  startServer({
    AGENT_IM_LANE_SCHEDULER: "production",
    AGENT_IM_SHARED_MEMORY: "1",
    AGENT_IM_REQUIRE_TOOL_GATE: "1",
  });
  await waitReady();
  const productionHealth = await api(base, "/api/health");
  assert.equal(productionHealth.status, 200);
  assert.equal(productionHealth.data.parallelism.featureState, "p3_production");
  assert.equal(productionHealth.data.parallelism.effectiveParallelism, 8);
  assert.equal(productionHealth.data.laneScheduler.effectiveMode, "production");
  assert.equal(productionHealth.data.laneScheduler.featureState, "p3_production");
  assert.equal(productionHealth.data.laneScheduler.effectiveParallelism, 8);
  assert.deepEqual(productionHealth.data.laneScheduler.missing, []);

  const productionLogin = await api(base, "/api/auth/login", {
    method: "POST",
    body: { username: "admin", password: "admin-password" },
  });
  assert.equal(productionLogin.status, 200);
  const productionToken = productionLogin.data.token;
  const productionAgents = await api(base, "/api/agents", { token: productionToken });
  const productionLegacy = productionAgents.data.agents.find((agent) => agent.id === "@legacy:localhost");
  assert.equal(productionLegacy.configuredParallelism, 8);
  assert.equal(productionLegacy.effectiveParallelism, 8);
  assert.equal(productionLegacy.featureState, "p3_production");
  assert.deepEqual(productionLegacy.parallelismMissing, []);

  const rollback = await api(base, "/api/admin/parallelism/rollback", {
    method: "POST",
    token: productionToken,
    body: { reason: "api rollback test", timeoutMs: 200 },
  });
  assert.equal(rollback.status, 200, JSON.stringify(rollback.data));
  assert.equal(rollback.data.featureState, "rollback");
  assert.equal(rollback.data.effectiveParallelism, 1);
  assert.equal(rollback.data.restartRequired, true);
  const rolledBackHealth = await api(base, "/api/health");
  assert.equal(rolledBackHealth.data.laneScheduler.featureState, "rollback");
  assert.equal(rolledBackHealth.data.laneScheduler.effectiveMode, "off");
  assert.equal(rolledBackHealth.data.laneScheduler.effectiveParallelism, 1);
});

test("env-cannot-bypass-parallelism-gate rejects mock mode at the host boundary", async (t) => {
  const { base, health } = await startMinimalParallelismServer(t, {
    AGENT_IM_LANE_SCHEDULER: "mock",
    AGENT_IM_SHARED_MEMORY: "1",
    AGENT_IM_REQUIRE_TOOL_GATE: "1",
  });
  assert.equal(health.laneScheduler.configuredMode, "mock");
  assert.equal(health.laneScheduler.effectiveMode, "off");
  assert.equal(health.laneScheduler.effectiveParallelism, 1);
  assert.equal(health.parallelism.effectiveParallelism, 1);
  assert.equal(health.laneScheduler.blockedReason, "mock_mode_internal_only");
  assert.equal(health.laneScheduler.missing.includes("mock_mode_internal_only"), true);
  const agents = await api(base, "/api/agents");
  const legacy = agents.data.agents.find((agent) => agent.id === "@legacy:localhost");
  assert.equal(legacy.configuredParallelism, 2);
  assert.equal(legacy.effectiveParallelism, 1);
  assert.equal(legacy.parallelismMissing.includes("mock_mode_internal_only"), true);
});

test("invalid parallelism environment refuses startup", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-parallelism-env-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: "0",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: "disabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_AGENT_PARALLELISM: "5",
      AGENT_IM_AGENT_PARALLELISM_MAX: "4",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exitCode = await new Promise((resolveExit) => child.once("exit", resolveExit));
  assert.notEqual(exitCode, 0);
  assert.match(output, /must be less than or equal/);
});
