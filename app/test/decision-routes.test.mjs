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

async function api(base, path, { method = "GET", body, rawBody } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: rawBody !== undefined || body !== undefined ? { "Content-Type": "application/json" } : {},
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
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

test("F3 decision routes: batch dismiss/restore, validation, single compatibility and audit", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-decision-routes-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const roomId = "!r:localhost";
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
      agents: [],
      rooms: [
        {
          id: roomId,
          kind: "group",
          mode: "discussion",
          name: "Room",
          memberIds: ["@admin:localhost"],
          createdAt: new Date().toISOString(),
        },
      ],
      policy: {},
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

  const roomPath = `/api/rooms/${encodeURIComponent(roomId)}/decisions`;
  const auditEntries = () =>
    readFileSync(join(dataDir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const persistedPref = () => {
    const state = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
    return state.roomPrefs?.["@admin:localhost"]?.[roomId] ?? null;
  };

  // Not found routes.
  for (const [path, body] of [
    ["/api/rooms/%21missing%3Alocalhost/decisions/dismiss", { messageIds: ["$m1"] }],
    ["/api/rooms/%21missing%3Alocalhost/decisions/restore", { all: true }],
    ["/api/rooms/%21missing%3Alocalhost/decisions/%24m1/dismiss", {}],
  ]) {
    const res = await api(base, path, { method: "POST", body });
    assert.equal(res.status, 404, path);
  }

  // Dismiss validation.
  for (const body of [
    {},
    { messageIds: "$m1" },
    { messageIds: [] },
    { messageIds: Array.from({ length: 201 }, (_, index) => `$id-${index}`) },
    { messageIds: ["x".repeat(201)] },
    { messageIds: ["$m1", 5] },
  ]) {
    const res = await api(base, `${roomPath}/dismiss`, { method: "POST", body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const invalidJson = await api(base, `${roomPath}/dismiss`, {
    method: "POST",
    rawBody: "{bad json",
  });
  assert.equal(invalidJson.status, 400);

  // PR #11 single route remains compatible.
  const single = await api(base, `${roomPath}/${encodeURIComponent("$m1")}/dismiss`, {
    method: "POST",
    body: {},
  });
  assert.equal(single.status, 200);
  assert.deepEqual(single.data, { ok: true, dismissedDecisions: ["$m1"] });
  const singleAgain = await api(base, `${roomPath}/${encodeURIComponent("$m1")}/dismiss`, {
    method: "POST",
    body: {},
  });
  assert.deepEqual(singleAgain.data, { ok: true, dismissedDecisions: ["$m1"] });

  const batch = await api(base, `${roomPath}/dismiss`, {
    method: "POST",
    body: { messageIds: ["$m2", "$m3", "$m2"] },
  });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.data, { ok: true, dismissedDecisions: ["$m1", "$m2", "$m3"] });
  const batchRepeat = await api(base, `${roomPath}/dismiss`, {
    method: "POST",
    body: { messageIds: ["$m2", "$m3"] },
  });
  assert.deepEqual(batchRepeat.data, { ok: true, dismissedDecisions: ["$m1", "$m2", "$m3"] });
  assert.deepEqual(persistedPref().dismissedDecisions, ["$m1", "$m2", "$m3"]);
  const dismissAudit = auditEntries().filter((entry) => entry.kind === "room_decision_dismissed");
  assert.equal(dismissAudit.length, 4);
  assert.equal(dismissAudit[0].messageId, "$m1");
  assert.equal(dismissAudit[0].count, 1);
  assert.equal(dismissAudit[1].count, 1);
  assert.equal(dismissAudit[2].count, 2);
  assert.equal(dismissAudit[3].count, 2);

  // Restore validation.
  for (const body of [
    { messageIds: "m2" },
    { messageIds: [] },
    { messageIds: Array.from({ length: 201 }, (_, index) => `$id-${index}`) },
    { messageIds: ["x".repeat(201)] },
    { messageIds: ["$m1", 5] },
    { all: false },
  ]) {
    const res = await api(base, `${roomPath}/restore`, { method: "POST", body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }

  const subset = await api(base, `${roomPath}/restore`, {
    method: "POST",
    body: { messageIds: ["$m2"] },
  });
  assert.equal(subset.status, 200);
  assert.deepEqual(subset.data, { ok: true, dismissedDecisions: ["$m1", "$m3"] });
  const missing = await api(base, `${roomPath}/restore`, {
    method: "POST",
    body: { messageIds: ["$missing"] },
  });
  assert.deepEqual(missing.data, { ok: true, dismissedDecisions: ["$m1", "$m3"] });
  const subsetRepeat = await api(base, `${roomPath}/restore`, {
    method: "POST",
    body: { messageIds: ["$m2"] },
  });
  assert.deepEqual(subsetRepeat.data, { ok: true, dismissedDecisions: ["$m1", "$m3"] });

  const restoreAll = await api(base, `${roomPath}/restore`, {
    method: "POST",
    body: { all: true },
  });
  assert.equal(restoreAll.status, 200);
  assert.deepEqual(restoreAll.data, { ok: true, dismissedDecisions: [] });
  const restoreAllRepeat = await api(base, `${roomPath}/restore`, {
    method: "POST",
    body: { all: true },
  });
  assert.deepEqual(restoreAllRepeat.data, { ok: true, dismissedDecisions: [] });

  await api(base, `${roomPath}/dismiss`, { method: "POST", body: { messageIds: ["$m4", "$m5"] } });
  const restoreOmitted = await api(base, `${roomPath}/restore`, { method: "POST", body: {} });
  assert.equal(restoreOmitted.status, 200);
  assert.deepEqual(restoreOmitted.data, { ok: true, dismissedDecisions: [] });

  const restoreAudit = auditEntries().filter((entry) => entry.kind === "room_decision_restored");
  assert.equal(restoreAudit.length, 6);
  assert.deepEqual(
    restoreAudit.map((entry) => [entry.count, entry.all]),
    [
      [1, false],
      [0, false],
      [0, false],
      [2, true],
      [0, true],
      [2, true],
    ],
  );
  assert.equal(restoreAudit.at(-1).by, "@admin:localhost");
  assert.equal(restoreAudit.at(-1).roomId, roomId);
});
