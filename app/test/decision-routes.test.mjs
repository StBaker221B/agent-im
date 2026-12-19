import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chunkDecisionIds } from "../../web/src/lib/decisions.js";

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

async function startDecisionServer(t) {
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
  return {
    base,
    roomId,
    roomPath: `/api/rooms/${encodeURIComponent(roomId)}/decisions`,
    auditEntries: () =>
      readFileSync(join(dataDir, "audit.jsonl"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    persistedPref: () => {
      const state = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
      return state.roomPrefs?.["@admin:localhost"]?.[roomId] ?? null;
    },
  };
}

test("F3 decision routes: batch dismiss/restore, validation, single compatibility and audit", async (t) => {
  const { base, roomId, roomPath, auditEntries, persistedPref } = await startDecisionServer(t);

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

test("F3 201+ card dismiss-all chunks at 200 and preserves partial progress on failure", async (t) => {
  const { base, roomPath, auditEntries, persistedPref } = await startDecisionServer(t);
  const ids = Array.from({ length: 401 }, (_, index) => `$many-${index}`);
  const chunks = chunkDecisionIds(ids);
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [200, 200, 1],
  );
  let latest = null;
  const lengths = [];
  for (const chunk of chunks) {
    const res = await api(base, `${roomPath}/dismiss`, {
      method: "POST",
      body: { messageIds: chunk },
    });
    assert.equal(res.status, 200);
    latest = res.data.dismissedDecisions;
    lengths.push(latest.length);
  }
  assert.deepEqual(lengths, [200, 400, 401]);
  assert.deepEqual(latest, ids);
  assert.deepEqual(persistedPref().dismissedDecisions, ids);

  const cleared = await api(base, `${roomPath}/restore`, {
    method: "POST",
    body: { all: true },
  });
  assert.deepEqual(cleared.data, { ok: true, dismissedDecisions: [] });

  const retryIds = Array.from({ length: 205 }, (_, index) => `$retry-${index}`);
  const retryChunks = chunkDecisionIds(retryIds);
  assert.deepEqual(
    retryChunks.map((chunk) => chunk.length),
    [200, 5],
  );
  const first = await api(base, `${roomPath}/dismiss`, {
    method: "POST",
    body: { messageIds: retryChunks[0] },
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.dismissedDecisions.length, 200);
  const failed = await api(base, "/api/rooms/%21missing%3Alocalhost/decisions/dismiss", {
    method: "POST",
    body: { messageIds: retryChunks[1] },
  });
  assert.equal(failed.status, 404);
  assert.equal(persistedPref().dismissedDecisions.length, 200);
  const retried = await api(base, `${roomPath}/dismiss`, {
    method: "POST",
    body: { messageIds: retryChunks[1] },
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.data.dismissedDecisions.length, 205);
  assert.equal(retried.data.dismissedDecisions.at(-1), "$retry-204");
  const dismissAudit = auditEntries().filter((entry) => entry.kind === "room_decision_dismissed");
  assert.deepEqual(
    dismissAudit.map((entry) => entry.count),
    [200, 200, 1, 200, 5],
  );
});

test("F3 501/601 card dismiss-all keeps every id across the old 500 persistence cap", async (t) => {
  const { base, roomPath, persistedPref } = await startDecisionServer(t);

  const ids501 = Array.from({ length: 501 }, (_, index) => `$h501-${index}`);
  const chunks501 = chunkDecisionIds(ids501);
  assert.deepEqual(
    chunks501.map((chunk) => chunk.length),
    [200, 200, 101],
  );
  const lengths501 = [];
  let latest = null;
  for (const chunk of chunks501) {
    const res = await api(base, `${roomPath}/dismiss`, {
      method: "POST",
      body: { messageIds: chunk },
    });
    assert.equal(res.status, 200);
    latest = res.data.dismissedDecisions;
    lengths501.push(latest.length);
  }
  assert.deepEqual(lengths501, [200, 400, 501]);
  assert.deepEqual(latest, ids501);
  assert.deepEqual(persistedPref().dismissedDecisions, ids501);

  const cleared = await api(base, `${roomPath}/restore`, {
    method: "POST",
    body: { all: true },
  });
  assert.deepEqual(cleared.data, { ok: true, dismissedDecisions: [] });

  const ids601 = Array.from({ length: 601 }, (_, index) => `$h601-${index}`);
  const chunks601 = chunkDecisionIds(ids601);
  assert.deepEqual(
    chunks601.map((chunk) => chunk.length),
    [200, 200, 200, 1],
  );
  const lengths601 = [];
  for (const chunk of chunks601) {
    const res = await api(base, `${roomPath}/dismiss`, {
      method: "POST",
      body: { messageIds: chunk },
    });
    assert.equal(res.status, 200);
    latest = res.data.dismissedDecisions;
    lengths601.push(latest.length);
  }
  assert.deepEqual(lengths601, [200, 400, 600, 601]);
  assert.equal(latest.length, 601);
  assert.equal(new Set(latest).size, 601);
  assert.deepEqual(latest, ids601);
  const persisted601 = persistedPref().dismissedDecisions;
  assert.deepEqual(persisted601, ids601);
  assert.equal(persisted601.includes("$h601-0"), true);
  assert.equal(persisted601.includes("$h601-600"), true);
});
