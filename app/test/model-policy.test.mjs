import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isForbiddenAgentModel, normalizeAgentModel, validateAgentModel } from "../model-policy.mjs";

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
  let registerCalls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname.endsWith("/register")) {
      registerCalls += 1;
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
  return {
    server,
    port: server.address().port,
    registerCalls: () => registerCalls,
    resetRegisterCalls: () => {
      registerCalls = 0;
    },
  };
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

test("shared model policy validates allowed values and rejects deepseek-v4-pro variants", () => {
  for (const value of [
    "deepseek-flash",
    "deepseek-flash[1m]",
    "deepseek/deepseek-flash",
    "  deepseek-flash  ",
    "",
    "   ",
    null,
    undefined,
    "other-model",
  ]) {
    const result = validateAgentModel(value);
    assert.equal(result.ok, true, `allowed ${JSON.stringify(value)}`);
    assert.equal(isForbiddenAgentModel(value), false);
  }
  assert.equal(normalizeAgentModel("  deepseek-flash  "), "deepseek-flash");
  assert.equal(normalizeAgentModel("   "), null);
  assert.equal(normalizeAgentModel(null), null);
  assert.equal(validateAgentModel("  deepseek-flash ").model, "deepseek-flash");
  assert.equal(validateAgentModel(null).model, null);
  assert.equal(validateAgentModel("").model, null);

  for (const value of [
    "deepseek-v4-pro",
    " DeepSeek-V4-Pro ",
    "deepseek-v4-pro[1m]",
    "DEEPSEEK-V4-PRO[1M]",
    "deepseek-v4-pro-1m",
    "deepseek/deepseek-v4-pro",
    "deepseek/deepseek-v4-pro[1m]",
  ]) {
    assert.equal(isForbiddenAgentModel(value), true, `forbidden ${value}`);
    const result = validateAgentModel(value);
    assert.equal(result.ok, false, `rejected ${value}`);
    assert.match(result.error, /deepseek-v4-pro/);
    assert.match(result.error, /not allowed|forbidden/i);
  }
});

test("createAgent and updateAgent reject deepseek-v4-pro with 400 and do not mutate agents", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-model-policy-"));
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
          model: "deepseek-flash",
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

  const stateAgents = () => JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")).agents;
  const listedAgents = async () => {
    const res = await api(base, "/api/agents");
    assert.equal(res.status, 200);
    return res.data.agents ?? [];
  };

  for (const badModel of ["deepseek-v4-pro", "  DeepSeek-V4-Pro[1m]  ", "deepseek/deepseek-v4-pro"]) {
    matrix.resetRegisterCalls();
    const before = (await listedAgents()).length;
    const created = await api(base, "/api/agents", {
      method: "POST",
      body: {
        username: "blockedpro",
        runtime: "script",
        templateId: "generic",
        model: badModel,
      },
    });
    assert.equal(created.status, 400, JSON.stringify(created.data));
    assert.match(created.data.error, /deepseek-v4-pro/);
    assert.match(created.data.error, /not allowed|forbidden/i);
    assert.equal(matrix.registerCalls(), 0, "rejected creation must run before Matrix registration");
    assert.equal((await listedAgents()).length, before);
    assert.equal(
      (await listedAgents()).some((agent) => agent.id === "@blockedpro:localhost"),
      false,
    );
    assert.equal(stateAgents().length, before);
  }

  const legacyBefore = stateAgents().find((agent) => agent.id === "@legacy:localhost");
  assert.equal(legacyBefore.model, "deepseek-flash");
  for (const badModel of ["deepseek-v4-pro", "DeepSeek-V4-Pro[1m]", "deepseek/deepseek-v4-pro"]) {
    const updated = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
      method: "PATCH",
      body: { model: badModel, displayName: "MustNotApply" },
    });
    assert.equal(updated.status, 400, JSON.stringify(updated.data));
    assert.match(updated.data.error, /deepseek-v4-pro/);
    const legacy = stateAgents().find((agent) => agent.id === "@legacy:localhost");
    assert.equal(legacy.model, "deepseek-flash");
    assert.equal(legacy.displayName, "Legacy");
  }

  // Allowed values create agents and update the existing agent.
  const createdFlash = await api(base, "/api/agents", {
    method: "POST",
    body: {
      username: "flashbot",
      runtime: "script",
      templateId: "generic",
      model: "deepseek/deepseek-flash",
    },
  });
  assert.equal(createdFlash.status, 200, JSON.stringify(createdFlash.data));
  assert.equal(createdFlash.data.model, "deepseek/deepseek-flash");
  const createdSuffix = await api(base, "/api/agents", {
    method: "POST",
    body: {
      username: "suffixbot",
      runtime: "script",
      templateId: "generic",
      model: "deepseek-flash[1m]",
    },
  });
  assert.equal(createdSuffix.status, 200, JSON.stringify(createdSuffix.data));
  assert.equal(createdSuffix.data.model, "deepseek-flash[1m]");
  const createdEmpty = await api(base, "/api/agents", {
    method: "POST",
    body: { username: "emptybot", runtime: "script", templateId: "generic", model: "" },
  });
  assert.equal(createdEmpty.status, 200, JSON.stringify(createdEmpty.data));
  const createdNull = await api(base, "/api/agents", {
    method: "POST",
    body: { username: "nullbot", runtime: "script", templateId: "generic", model: null },
  });
  assert.equal(createdNull.status, 200, JSON.stringify(createdNull.data));

  const updatedAllowed = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    body: { model: "  deepseek-flash[1m]  " },
  });
  assert.equal(updatedAllowed.status, 200, JSON.stringify(updatedAllowed.data));
  assert.equal(updatedAllowed.data.model, "deepseek-flash[1m]");
  const updatedNull = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    body: { model: null },
  });
  assert.equal(updatedNull.status, 200, JSON.stringify(updatedNull.data));
  assert.equal(updatedNull.data.model, null);
  const updatedEmpty = await api(base, `/api/agents/${encodeURIComponent("@legacy:localhost")}`, {
    method: "PATCH",
    body: { model: "" },
  });
  assert.equal(updatedEmpty.status, 200, JSON.stringify(updatedEmpty.data));
  assert.equal(updatedEmpty.data.model, null);

  const allAgents = await listedAgents();
  const persisted = stateAgents();
  assert.equal(
    allAgents.some((agent) => agent.id === "@blockedpro:localhost"),
    false,
  );
  assert.equal(persisted.find((agent) => agent.id === "@emptybot:localhost").model ?? null, null);
  assert.equal(persisted.find((agent) => agent.id === "@nullbot:localhost").model ?? null, null);
  assert.equal(
    persisted.find((agent) => agent.id === "@flashbot:localhost").model,
    "deepseek/deepseek-flash",
  );
  assert.equal(persisted.find((agent) => agent.id === "@suffixbot:localhost").model, "deepseek-flash[1m]");
});
