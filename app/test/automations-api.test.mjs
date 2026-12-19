import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";
import { automationWebhookSignature } from "../automations.mjs";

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

async function api(base, path, { method = "GET", token, body, rawBody, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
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

test("automation CRUD enforces host-admin permissions, validation, audit, and tenant isolation", async (t) => {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-automations-api-"));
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
      rooms: [
        {
          id: "!room:localhost",
          kind: "group",
          name: "Automation room",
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
  auth.createUser({
    username: "other-admin",
    password: "other-password",
    displayName: "Other Admin",
    role: "admin",
    tenantId: "tenant-b",
  });
  const secondAdmin = auth.createUser({
    username: "second-admin",
    password: "second-password",
    displayName: "Second Admin",
    role: "admin",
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
      AGENT_IM_SECRETS: "enabled",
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
  const secondAdminToken = await login(base, "second-admin", "second-password");
  const validRule = {
    name: "Notify room",
    description: "Notify when a task changes",
    trigger: {
      type: "task",
      config: { events: ["done", "blocked"], roomIds: ["!room:localhost"] },
    },
    conditions: { all: [{ path: "trigger.task.status", op: "eq", value: "done" }] },
    actions: [
      {
        type: "room.message",
        config: { roomId: "!room:localhost", textTemplate: "Task done: {{trigger.task.title}}" },
      },
    ],
  };

  const created = await api(base, "/api/automations", {
    method: "POST",
    token: admin,
    body: validRule,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const rule = created.data.automation;
  assert.equal(rule.ownerId, "@admin:localhost");
  assert.equal(rule.revision, 1);
  assert.equal(rule.enabled, true);

  assert.equal((await api(base, "/api/automations", { token: alice })).status, 403);
  assert.equal((await api(base, "/api/automations", { token: other })).status, 404);
  assert.equal((await api(base, `/api/automations/${rule.id}`, { token: other })).status, 404);
  assert.equal((await api(base, "/api/automations", { token: admin })).data.automations.length, 1);

  const patched = await api(base, `/api/automations/${rule.id}`, {
    method: "PATCH",
    token: admin,
    body: { enabled: false, name: "Notify room v2" },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.automation.enabled, false);
  assert.equal(patched.data.automation.revision, 2);
  assert.equal(
    (await api(base, "/api/automations?enabled=false&trigger=task", { token: admin })).data.automations[0].id,
    rule.id,
  );

  const bad = await api(base, "/api/automations", {
    method: "POST",
    token: admin,
    body: {
      ...validRule,
      trigger: { type: "schedule", config: { cron: "0 9 * * *", intervalMinutes: 60 } },
    },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "invalid_automation");

  const badTarget = await api(base, "/api/automations", {
    method: "POST",
    token: admin,
    body: {
      ...validRule,
      actions: [
        {
          type: "room.message",
          config: { roomId: "!missing:localhost", textTemplate: "should fail" },
        },
      ],
    },
  });
  assert.equal(badTarget.status, 400);
  assert.equal(badTarget.data.code, "invalid_automation_target");

  const badOwner = await api(base, `/api/automations/${rule.id}`, {
    method: "PATCH",
    token: admin,
    body: { ownerId: "@alice:localhost" },
  });
  assert.equal(badOwner.status, 400);
  assert.equal(badOwner.data.code, "invalid_automation_owner");

  const webhookRule = await api(base, "/api/automations", {
    method: "POST",
    token: admin,
    body: {
      name: "Inbound webhook",
      trigger: { type: "webhook", config: { maxBytes: 4096 } },
      conditions: {
        all: [{ path: "trigger.webhook.payload.env", op: "eq", value: "prod" }],
      },
      actions: [
        {
          type: "task.create",
          config: { titleTemplate: "Webhook task {{trigger.webhook.payload.env}}" },
        },
      ],
    },
  });
  assert.equal(webhookRule.status, 200, JSON.stringify(webhookRule.data));
  const firstSecret = webhookRule.data.webhookSecret;
  const firstRef = webhookRule.data.automation.trigger.config.secretRef;
  assert.ok(firstSecret);
  let storedSecrets = JSON.parse(readFileSync(join(dataDir, "secrets.json"), "utf8")).secrets;
  assert.equal(storedSecrets[firstRef], firstSecret);
  const webhookRead = await api(base, `/api/automations/${webhookRule.data.automation.id}`, {
    token: admin,
  });
  assert.equal(webhookRead.data.webhookSecret, undefined);

  const webhookAutomation = webhookRule.data.automation;
  const webhookPublicId = webhookAutomation.trigger.config.publicId;
  const webhookPath = `/api/automation-hooks/${webhookPublicId}`;
  const signedHook = async ({
    secret = firstSecret,
    rawBody,
    eventId,
    timestamp = String(Math.floor(Date.now() / 1000)),
    headers = {},
  }) => {
    const raw = Buffer.from(rawBody, "utf8");
    return api(base, webhookPath, {
      method: "POST",
      rawBody: raw,
      headers: {
        "X-AgentIM-Timestamp": timestamp,
        "X-AgentIM-Signature": automationWebhookSignature(secret, timestamp, raw),
        ...(eventId === undefined ? {} : { "X-AgentIM-Event-Id": eventId }),
        ...headers,
      },
    });
  };

  const secretPayload = JSON.stringify({ env: "prod", note: "super-secret-payload-marker" });
  const hookAccepted = await signedHook({ rawBody: secretPayload, eventId: "evt-1" });
  assert.equal(hookAccepted.status, 200, JSON.stringify(hookAccepted.data));
  assert.equal(hookAccepted.data.matched, true);
  assert.equal(hookAccepted.data.duplicate, false);
  const hookDuplicate = await signedHook({ rawBody: secretPayload, eventId: "evt-1" });
  assert.equal(hookDuplicate.status, 200, JSON.stringify(hookDuplicate.data));
  assert.equal(hookDuplicate.data.duplicate, true);
  assert.equal(hookDuplicate.data.runId, hookAccepted.data.runId);

  let webhookRuns = [];
  const webhookDeadline = Date.now() + 5_000;
  while (Date.now() < webhookDeadline) {
    webhookRuns = (
      await api(base, `/api/automations/${webhookAutomation.id}/runs?limit=1&status=succeeded`, {
        token: admin,
      })
    ).data.runs;
    if (webhookRuns.length) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  assert.equal(webhookRuns.length, 1, JSON.stringify(webhookRuns));
  assert.equal(webhookRuns[0].trigger.data, undefined);
  assert.equal(webhookRuns[0].steps[0].actionType, "task.create");

  const withoutEventId = await signedHook({ rawBody: secretPayload });
  assert.equal(withoutEventId.status, 200, JSON.stringify(withoutEventId.data));
  assert.equal(withoutEventId.data.duplicate, false);
  const withoutEventIdAgain = await signedHook({ rawBody: secretPayload });
  assert.equal(withoutEventIdAgain.data.duplicate, true);
  assert.equal(withoutEventIdAgain.data.runId, withoutEventId.data.runId);

  const badSignature = await signedHook({
    rawBody: secretPayload,
    eventId: "evt-bad-signature",
    headers: { "X-AgentIM-Signature": `sha256=${"0".repeat(64)}` },
  });
  assert.equal(badSignature.status, 401);
  assert.deepEqual(badSignature.data, { error: "webhook_rejected" });

  const expiredTimestamp = String(Math.floor(Date.now() / 1000) - 301);
  const expired = await signedHook({
    rawBody: secretPayload,
    eventId: "evt-expired",
    timestamp: expiredTimestamp,
  });
  assert.equal(expired.status, 401);
  assert.deepEqual(expired.data, { error: "webhook_rejected" });

  const unsignedOversized = await signedHook({
    rawBody: `{"env":"prod","pad":"${"x".repeat(5000)}"}`,
    eventId: "evt-unsigned-oversized",
    headers: { "X-AgentIM-Signature": `sha256=${"c".repeat(64)}` },
  });
  assert.equal(unsignedOversized.status, 401);
  assert.deepEqual(unsignedOversized.data, { error: "webhook_rejected" });

  const oversized = await signedHook({
    rawBody: `{"env":"prod","pad":"${"x".repeat(5000)}"}`,
    eventId: "evt-oversized",
  });
  assert.equal(oversized.status, 413);

  const malformedJson = await signedHook({ rawBody: "{bad", eventId: "evt-malformed" });
  assert.equal(malformedJson.status, 400);
  assert.equal(malformedJson.data.code, "invalid_json");

  const arrayRoot = await signedHook({ rawBody: "[1,2]", eventId: "evt-array" });
  assert.equal(arrayRoot.status, 400);
  assert.equal(arrayRoot.data.code, "invalid_json_root");

  let tooDeep = {};
  let cursor = tooDeep;
  for (let depth = 0; depth < 8; depth += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const deepBody = await signedHook({
    rawBody: JSON.stringify({ env: "prod", nested: tooDeep }),
    eventId: "evt-deep",
  });
  assert.equal(deepBody.status, 400);
  assert.equal(deepBody.data.code, "json_depth_exceeded");

  const badContentType = await signedHook({
    rawBody: secretPayload,
    eventId: "evt-content-type",
    headers: { "Content-Type": "text/plain" },
  });
  assert.equal(badContentType.status, 415);

  const unknownHook = await api(base, "/api/automation-hooks/awh_unknown_unknown_unknown", {
    method: "POST",
    rawBody: Buffer.from(secretPayload),
    headers: {
      "X-AgentIM-Timestamp": String(Math.floor(Date.now() / 1000)),
      "X-AgentIM-Signature": `sha256=${"a".repeat(64)}`,
    },
  });
  assert.equal(unknownHook.status, 401);
  assert.deepEqual(unknownHook.data, { error: "webhook_rejected" });

  const rotated = await api(
    base,
    `/api/automations/${webhookRule.data.automation.id}/rotate-webhook-secret`,
    { method: "POST", token: admin },
  );
  assert.equal(rotated.status, 200, JSON.stringify(rotated.data));
  assert.notEqual(rotated.data.webhookSecret, firstSecret);
  const secondRef = rotated.data.automation.trigger.config.secretRef;
  assert.equal(rotated.data.automation.trigger.config.secretGeneration, 2);
  storedSecrets = JSON.parse(readFileSync(join(dataDir, "secrets.json"), "utf8")).secrets;
  assert.equal(storedSecrets[firstRef], undefined);
  assert.equal(storedSecrets[secondRef], rotated.data.webhookSecret);

  const oldSecret = await signedHook({
    rawBody: secretPayload,
    eventId: "evt-old-secret",
  });
  assert.equal(oldSecret.status, 401);
  assert.deepEqual(oldSecret.data, { error: "webhook_rejected" });
  const newSecret = await signedHook({
    secret: rotated.data.webhookSecret,
    rawBody: secretPayload,
    eventId: "evt-new-secret",
  });
  assert.equal(newSecret.status, 200, JSON.stringify(newSecret.data));
  assert.equal(newSecret.data.matched, true);

  // 1 bad signature + 1 expired timestamp + 1 unsigned oversize + 1 old-secret
  // attempt already counted; six more failures trigger the five-minute backoff.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const rejected = await signedHook({
      secret: rotated.data.webhookSecret,
      rawBody: secretPayload,
      eventId: `evt-fail-${attempt}`,
      headers: { "X-AgentIM-Signature": `sha256=${"b".repeat(64)}` },
    });
    assert.equal(rejected.status, 401);
  }
  const backedOff = await signedHook({
    secret: rotated.data.webhookSecret,
    rawBody: secretPayload,
    eventId: "evt-backed-off",
  });
  assert.equal(backedOff.status, 429);
  assert.deepEqual(backedOff.data, { error: "rate_limited" });
  const firstRunPage = await api(base, `/api/automations/${webhookAutomation.id}/runs?limit=1`, {
    token: admin,
  });
  assert.equal(firstRunPage.status, 200);
  assert.equal(firstRunPage.data.runs.length, 1);
  assert.equal(firstRunPage.data.hasMore, true);
  assert.ok(firstRunPage.data.nextCursor);
  const secondRunPage = await api(
    base,
    `/api/automations/${webhookAutomation.id}/runs?limit=1&cursor=${encodeURIComponent(firstRunPage.data.nextCursor)}`,
    { token: admin },
  );
  assert.equal(secondRunPage.status, 200);
  assert.equal(secondRunPage.data.runs.length, 1);
  assert.notEqual(secondRunPage.data.runs[0].id, firstRunPage.data.runs[0].id);
  assert.equal(
    (
      await api(base, `/api/automations/${webhookAutomation.id}/runs?status=bogus`, {
        token: admin,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await api(base, `/api/automations/${webhookAutomation.id}/runs?cursor=not-a-cursor`, {
        token: admin,
      })
    ).status,
    400,
  );

  assert.equal(
    (
      await api(base, `/api/automations/${webhookRule.data.automation.id}`, {
        method: "DELETE",
        token: admin,
      })
    ).status,
    200,
  );
  storedSecrets = JSON.parse(readFileSync(join(dataDir, "secrets.json"), "utf8")).secrets;
  assert.equal(storedSecrets[secondRef], undefined);
  const deletedHistory = await api(base, `/api/automations/${webhookRule.data.automation.id}/runs?limit=1`, {
    token: admin,
  });
  assert.equal(deletedHistory.status, 200, JSON.stringify(deletedHistory.data));
  assert.equal(deletedHistory.data.runs.length, 1);

  const ownedBySecond = await api(base, "/api/automations", {
    method: "POST",
    token: secondAdminToken,
    body: {
      name: "Second admin rule",
      ownerId: secondAdmin.user.id,
      trigger: { type: "schedule", config: { intervalMinutes: 60 } },
      actions: [{ type: "task.create", config: { titleTemplate: "Owned automation task" } }],
    },
  });
  assert.equal(ownedBySecond.status, 200, JSON.stringify(ownedBySecond.data));
  assert.equal(
    (
      await api(base, `/api/users/${encodeURIComponent(secondAdmin.user.id)}`, {
        method: "PATCH",
        token: admin,
        body: { role: "member" },
      })
    ).status,
    200,
  );
  const synced = await api(base, "/api/automations", { token: admin });
  assert.equal(
    synced.data.automations.find((item) => item.id === ownedBySecond.data.automation.id).enabled,
    false,
  );

  const runtimeRule = await api(base, "/api/automations", {
    method: "POST",
    token: admin,
    body: {
      name: "Task done message",
      trigger: { type: "task", config: { events: ["done"], roomIds: ["!room:localhost"] } },
      actions: [
        {
          type: "room.message",
          config: {
            roomId: "!room:localhost",
            textTemplate: "Task done: {{trigger.task.title}} @admin.",
          },
        },
        {
          type: "task.create",
          config: {
            titleTemplate: "Followup: {{trigger.task.title}}",
            descriptionTemplate: "Created by {{rule.name}}",
          },
        },
      ],
    },
  });
  assert.equal(runtimeRule.status, 200, JSON.stringify(runtimeRule.data));
  const createdTask = await api(base, "/api/tasks", {
    method: "POST",
    token: admin,
    body: { title: "Runtime event", roomId: "!room:localhost" },
  });
  assert.equal(createdTask.status, 200, JSON.stringify(createdTask.data));
  const doneTask = await api(base, `/api/tasks/${createdTask.data.id}`, {
    method: "PATCH",
    token: admin,
    body: { status: "done" },
  });
  assert.equal(doneTask.status, 200, JSON.stringify(doneTask.data));

  const runDeadline = Date.now() + 5_000;
  let runtimeRuns = [];
  while (Date.now() < runDeadline) {
    runtimeRuns = (
      await api(base, `/api/automations/${runtimeRule.data.automation.id}/runs`, {
        token: admin,
      })
    ).data.runs;
    if (runtimeRuns.some((run) => run.status === "succeeded")) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  assert.equal(
    runtimeRuns.some((run) => run.status === "succeeded" && run.steps[0]?.actionType === "room.message"),
    true,
    JSON.stringify(runtimeRuns),
  );
  const runDetail = await api(base, `/api/automation-runs/${runtimeRuns[0].id}`, {
    token: admin,
  });
  assert.equal(runDetail.status, 200);
  assert.equal(runDetail.data.run.trigger.data, undefined);
  const taskList = await api(base, "/api/tasks", { token: admin });
  const followup = taskList.data.tasks.find((task) => task.origin?.runId === runtimeRuns[0].id);
  assert.ok(followup, JSON.stringify(taskList.data.tasks));
  assert.equal(followup.title, "Followup: Runtime event");
  assert.equal(followup.origin.actionIndex, 1);

  const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  assert.match(audit, /"kind":"automation_created"/);
  assert.match(audit, /"kind":"automation_disabled"/);
  assert.match(audit, /"kind":"automation_updated"/);
  assert.match(audit, /"kind":"automation_owner_invalid"/);
  assert.match(audit, /"kind":"automation_run_finished"/);
  assert.match(audit, /"kind":"automation_webhook_accepted"/);
  assert.match(audit, /"kind":"automation_webhook_duplicate"/);
  assert.match(audit, /"kind":"automation_webhook_rejected"/);
  assert.doesNotMatch(audit, /super-secret-payload-marker/);
  assert.doesNotMatch(audit, /top-secret|sha256=[0-9a-f]{64}/);
  assert.doesNotMatch(audit, new RegExp(rotated.data.webhookSecret));
  const hookAudit = await api(
    base,
    `/api/audit?kind=automation_webhook_accepted&ruleId=${encodeURIComponent(webhookAutomation.id)}&runId=${encodeURIComponent(hookAccepted.data.runId)}&limit=20`,
    { token: admin },
  );
  assert.equal(hookAudit.status, 200);
  assert.equal(hookAudit.data.events.length, 1);
  assert.equal(hookAudit.data.events[0].ruleId, webhookAutomation.id);
  assert.equal(hookAudit.data.events[0].runId, hookAccepted.data.runId);

  assert.equal(
    (await api(base, `/api/automations/${rule.id}`, { method: "DELETE", token: admin })).status,
    200,
  );
  assert.equal((await api(base, `/api/automations/${rule.id}`, { token: admin })).status, 404);
});
