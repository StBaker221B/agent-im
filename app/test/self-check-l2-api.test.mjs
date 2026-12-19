import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

async function api(base, path, { method = "GET", body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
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

test("A1/A6 selfCheckL2 and selfCheckModel defaults, API validation and persistence", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-selfcheck-l2-api-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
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
          username: "legacy",
          displayName: "Legacy",
          runtime: "script",
          script: "reviewer",
          role: "generic",
          templateId: "generic",
          selfCheck: true,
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
  child = spawn(process.execPath, [serverScript], {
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
      AGENT_IM_TASK_HEARTBEAT_MS: "0",
      AGENT_IM_AGENT_SELF_CHECK_MS: "0",
    },
    stdio: "ignore",
  });
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline && !ready) {
    try {
      const res = await api(base, "/api/health");
      ready = res.status === 200 && res.data?.ok === true;
    } catch {
      // starting
    }
    if (!ready) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.equal(ready, true, "server did not become healthy");

  const stateAgent = () => JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")).agents[0];
  const bootstrapLegacy = async () => {
    const boot = await api(base, "/api/bootstrap");
    assert.equal(boot.status, 200);
    return boot.data.agents.find((agent) => agent.id === "@legacy:localhost");
  };
  const initial = await bootstrapLegacy();
  assert.equal(initial.selfCheck, true);
  assert.equal(initial.selfCheckL2, false, "missing selfCheckL2 normalizes off (no implicit L2)");
  assert.equal(initial.selfCheckModel, null);

  for (const [patch, label] of [
    [{ selfCheckL2: "yes" }, "non-boolean selfCheckL2"],
    [{ selfCheckL2: 1 }, "numeric selfCheckL2"],
    [{ selfCheckModel: 123 }, "non-string selfCheckModel"],
    [{ selfCheckModel: "x".repeat(101) }, "too long selfCheckModel"],
  ]) {
    const res = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
      method: "PATCH",
      body: patch,
    });
    assert.equal(res.status, 400, label);
    assert.equal((await bootstrapLegacy()).selfCheckL2, false, `${label} must not mutate`);
    assert.equal(stateAgent().selfCheckL2, undefined, `${label} must not persist`);
  }

  const enabled = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    body: { selfCheckL2: true, selfCheckModel: "  deepseek-flash  " },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  assert.equal(enabled.data.selfCheckL2, true);
  assert.equal(enabled.data.selfCheckModel, "deepseek-flash");
  assert.equal(stateAgent().selfCheckL2, true);
  assert.equal(stateAgent().selfCheckModel, "deepseek-flash");
  const bootEnabled = await bootstrapLegacy();
  assert.equal(bootEnabled.selfCheckL2, true);
  assert.equal(bootEnabled.selfCheckModel, "deepseek-flash");

  const disabled = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    body: { selfCheckL2: false, selfCheckModel: null },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.selfCheckL2, false);
  assert.equal(disabled.data.selfCheckModel, null);
  assert.equal(stateAgent().selfCheckL2, false, "explicit false is preserved, not defaulted");
  assert.equal((await bootstrapLegacy()).selfCheckL2, false);

  const created = await api(base, "/api/agents", {
    method: "POST",
    body: {
      username: "l2agent",
      runtime: "script",
      templateId: "generic",
      selfCheckL2: true,
      selfCheckModel: "deepseek-flash",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.selfCheckL2, true);
  assert.equal(created.data.selfCheckModel, "deepseek-flash");
  const boot = await api(base, "/api/bootstrap");
  const l2agent = boot.data.agents.find((agent) => agent.id === "@l2agent:localhost");
  assert.equal(l2agent.selfCheckL2, true);
  assert.equal(l2agent.selfCheckModel, "deepseek-flash");
});
