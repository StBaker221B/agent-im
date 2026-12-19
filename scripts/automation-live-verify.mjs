// End-to-end live verification for automation rules against a running server.
// Creates and removes temporary rules/tasks/messages. Never prints tokens,
// webhook secrets, signatures, or request bodies.
//
//   AGENT_IM_ADMIN_USER=admin AGENT_IM_ADMIN_PASSWORD=... \
//     BASE=http://127.0.0.1:8791 node scripts/automation-live-verify.mjs
//
// Optional:
//   AGENT_IM_BASE_URL=http://127.0.0.1:8791  (wins over BASE)
//   AGENT_IM_VERIFY_TIMEOUT_MS=120000       (schedule tick + run timeout)

import "../engine/src/config.mjs";
import { createHmac, randomBytes } from "node:crypto";

const rawBase = String(process.env.AGENT_IM_BASE_URL ?? process.env.BASE ?? "http://127.0.0.1:8791").trim();
let baseUrl;
try {
  const parsed = new URL(rawBase);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("invalid protocol or credentials");
  }
  baseUrl = parsed.href.replace(/\/+$/, "");
} catch {
  console.error("invalid BASE / AGENT_IM_BASE_URL");
  process.exit(2);
}

const adminUser = String(process.env.AGENT_IM_ADMIN_USER ?? "admin").trim() || "admin";
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
if (!adminPassword) {
  console.error("AGENT_IM_ADMIN_PASSWORD is required");
  process.exit(2);
}
const waitTimeoutMs = Math.max(10_000, Number(process.env.AGENT_IM_VERIFY_TIMEOUT_MS) || 120_000);
const normalRunTimeoutMs = Math.min(waitTimeoutMs, 20_000);
const suffix = `${Date.now()}-${randomBytes(3).toString("hex")}`;
const marker = `AUTOMATION_VERIFY_${suffix}`;

let failed = 0;
let adminToken = null;
let roomId = null;
const createdRules = new Set();
const createdTasks = new Set();

function check(name, ok, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

function mustCheck(name, ok, detail = "") {
  if (!check(name, ok, detail)) throw new Error(`required check failed: ${name}`);
}

function responseDetail(result) {
  const code = result?.data && typeof result.data === "object" ? result.data.code : null;
  return `HTTP ${result?.status ?? 0}${code ? ` (${code})` : ""}`;
}

async function request(
  path,
  { method = "GET", token = null, body, rawBody, headers = {}, timeoutMs = 15_000 } = {},
) {
  const requestHeaders = { ...headers };
  if (body !== undefined && requestHeaders["Content-Type"] === undefined) {
    requestHeaders["Content-Type"] = "application/json";
  }
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: requestHeaders,
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: response.status, data, headers: response.headers };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, fn, { timeoutMs = waitTimeoutMs, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function createRule({ name, trigger, conditions, actions }) {
  const result = await request("/api/automations", {
    method: "POST",
    token: adminToken,
    body: {
      name,
      trigger,
      ...(conditions ? { conditions } : {}),
      actions,
    },
  });
  const automation = result.data?.automation;
  if (automation?.id) createdRules.add(automation.id);
  mustCheck(`create rule: ${name}`, result.status === 200 && Boolean(automation?.id), responseDetail(result));
  return {
    rule: automation,
    webhookSecret: result.data?.webhookSecret ?? null,
    webhookPublicId: result.data?.webhookPublicId ?? null,
  };
}

async function deleteRule(ruleId, name) {
  const result = await request(`/api/automations/${encodeURIComponent(ruleId)}`, {
    method: "DELETE",
    token: adminToken,
  });
  const ok = check(`delete rule: ${name}`, result.status === 200, responseDetail(result));
  if (ok) createdRules.delete(ruleId);
  return ok;
}

async function getRuns(ruleId, params = {}) {
  const query = new URLSearchParams(params);
  const queryText = query.toString();
  const suffixQuery = queryText ? `?${queryText}` : "";
  return request(`/api/automations/${encodeURIComponent(ruleId)}/runs${suffixQuery}`, {
    token: adminToken,
  });
}

async function waitForSucceededRun(ruleId, minimum = 1, timeoutMs = waitTimeoutMs) {
  return waitFor(
    `succeeded run for ${ruleId}`,
    async () => {
      const result = await getRuns(ruleId, { status: "succeeded", limit: "50" });
      if (result.status !== 200) return null;
      const runs = Array.isArray(result.data?.runs) ? result.data.runs : [];
      return runs.length >= minimum ? runs[0] : null;
    },
    { timeoutMs },
  );
}

async function waitForMessage(expectedText, timeoutMs = 10_000) {
  return waitFor(
    `room message containing test marker`,
    async () => {
      const result = await request(`/api/rooms/${encodeURIComponent(roomId)}/messages?limit=100`, {
        token: adminToken,
      });
      if (result.status !== 200) return null;
      const messages = Array.isArray(result.data?.messages) ? result.data.messages : [];
      return messages.find((message) => !message.redacted && message.text === expectedText) ?? null;
    },
    { timeoutMs, intervalMs: 150 },
  );
}

function webhookSignature(secret, timestamp, rawBody) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
  return `sha256=${digest}`;
}

async function sendWebhook(
  publicId,
  { rawBody, timestamp, signature, eventId, contentType = "application/json" },
) {
  const headers = {
    "Content-Type": contentType,
    "X-AgentIM-Timestamp": timestamp,
    "X-AgentIM-Signature": signature,
  };
  if (eventId !== undefined) headers["X-AgentIM-Event-Id"] = eventId;
  return request(`/api/automation-hooks/${encodeURIComponent(publicId)}`, {
    method: "POST",
    rawBody,
    headers,
    timeoutMs: 15_000,
  });
}

async function cleanup() {
  let errors = 0;
  for (const ruleId of [...createdRules]) {
    try {
      const result = await request(`/api/automations/${encodeURIComponent(ruleId)}`, {
        method: "DELETE",
        token: adminToken,
      });
      if (![200, 404].includes(result.status)) {
        errors += 1;
        console.log(`FAIL cleanup rule ${ruleId} — ${responseDetail(result)}`);
      }
    } catch {
      errors += 1;
      console.log(`FAIL cleanup rule ${ruleId} — request failed`);
    }
  }
  createdRules.clear();

  for (const taskId of [...createdTasks]) {
    try {
      let result = await request(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: "DELETE",
        token: adminToken,
      });
      if (![200, 404].includes(result.status)) {
        result = await request(`/api/tasks/${encodeURIComponent(taskId)}`, {
          method: "PATCH",
          token: adminToken,
          body: { status: "cancelled" },
        });
      }
      if (![200, 404].includes(result.status)) {
        errors += 1;
        console.log(`FAIL cleanup task ${taskId} — ${responseDetail(result)}`);
      }
    } catch {
      errors += 1;
      console.log(`FAIL cleanup task ${taskId} — request failed`);
    }
  }
  createdTasks.clear();

  if (roomId && adminToken) {
    try {
      const page = await request(`/api/rooms/${encodeURIComponent(roomId)}/messages?limit=100`, {
        token: adminToken,
      });
      const messages = Array.isArray(page.data?.messages) ? page.data.messages : [];
      for (const message of messages) {
        if (message.redacted || !String(message.text ?? "").includes(marker)) continue;
        const result = await request(
          `/api/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(message.id)}`,
          { method: "DELETE", token: adminToken },
        );
        if (![200, 404].includes(result.status)) {
          errors += 1;
          console.log(`FAIL cleanup message ${message.id} — ${responseDetail(result)}`);
        }
      }
    } catch {
      errors += 1;
      console.log("FAIL cleanup test messages — request failed");
    }
  }
  return errors;
}

try {
  const login = await request("/api/auth/login", {
    method: "POST",
    body: { username: adminUser, password: adminPassword },
  });
  adminToken = login.data?.token ?? null;
  mustCheck("admin login", login.status === 200 && Boolean(adminToken), responseDetail(login));

  const anonymous = await request("/api/automations");
  check("automation API requires auth", anonymous.status === 401, responseDetail(anonymous));

  const boot = await request("/api/bootstrap", { token: adminToken });
  mustCheck("admin bootstrap", boot.status === 200, responseDetail(boot));
  const rooms = Array.isArray(boot.data?.rooms) ? boot.data.rooms : [];
  const targetRoom =
    rooms.find((room) => room.kind === "group" && !room.paused) ?? rooms.find((room) => !room.paused) ?? null;
  roomId = targetRoom?.id ?? null;
  mustCheck("active target room available", Boolean(roomId));

  // Start the schedule rule first because the production scheduler ticks every 30s.
  const scheduleText = `${marker} SCHEDULE`;
  const schedule = await createRule({
    name: `Live verify schedule ${suffix}`,
    trigger: { type: "schedule", config: { intervalMinutes: 1 } },
    actions: [
      {
        type: "room.message",
        config: { roomId, textTemplate: scheduleText },
      },
    ],
  });

  const taskText = `${marker} TASK`;
  const taskRule = await createRule({
    name: `Live verify task ${suffix}`,
    trigger: { type: "task", config: { events: ["created"], roomIds: [roomId] } },
    conditions: {
      all: [{ path: "trigger.task.title", op: "contains", value: marker }],
    },
    actions: [
      {
        type: "room.message",
        config: { roomId, textTemplate: `${taskText} {{trigger.task.title}}` },
      },
    ],
  });

  const list = await request("/api/automations", { token: adminToken });
  check(
    "list rules",
    list.status === 200 &&
      Array.isArray(list.data?.automations) &&
      list.data.automations.some((rule) => rule.id === taskRule.rule.id),
    responseDetail(list),
  );
  const detail = await request(`/api/automations/${encodeURIComponent(taskRule.rule.id)}`, {
    token: adminToken,
  });
  check(
    "get rule",
    detail.status === 200 && detail.data?.automation?.id === taskRule.rule.id,
    responseDetail(detail),
  );

  const patched = await request(`/api/automations/${encodeURIComponent(taskRule.rule.id)}`, {
    method: "PATCH",
    token: adminToken,
    body: { name: `Live verify task ${suffix} v2` },
  });
  check(
    "update rule increments revision",
    patched.status === 200 && patched.data?.automation?.revision === taskRule.rule.revision + 1,
    responseDetail(patched),
  );

  const createdTask = await request("/api/tasks", {
    method: "POST",
    token: adminToken,
    body: { title: taskText, roomId, priority: 1 },
  });
  if (createdTask.data?.id) createdTasks.add(createdTask.data.id);
  mustCheck(
    "create task event",
    createdTask.status === 200 && Boolean(createdTask.data?.id),
    responseDetail(createdTask),
  );

  const taskRun = await waitForSucceededRun(taskRule.rule.id, 1, normalRunTimeoutMs);
  check(
    "task.created triggers run",
    taskRun?.status === "succeeded" && taskRun?.steps?.[0]?.actionType === "room.message",
  );
  const expectedTaskMessage = `${taskText} ${taskText}`;
  const taskMessage = await waitForMessage(expectedTaskMessage);
  check("room.message action posted task notification", Boolean(taskMessage));

  const runDetail = await request(`/api/automation-runs/${encodeURIComponent(taskRun.id)}`, {
    token: adminToken,
  });
  check(
    "run detail is redacted and successful",
    runDetail.status === 200 &&
      runDetail.data?.run?.status === "succeeded" &&
      runDetail.data?.run?.trigger?.data === undefined,
    responseDetail(runDetail),
  );
  const finishedAudit = await request(
    `/api/audit?kind=automation_run_finished&ruleId=${encodeURIComponent(taskRule.rule.id)}&runId=${encodeURIComponent(taskRun.id)}&limit=20`,
    { token: adminToken },
  );
  check(
    "run audit is queryable by ruleId/runId",
    finishedAudit.status === 200 &&
      Array.isArray(finishedAudit.data?.events) &&
      finishedAudit.data.events.some(
        (event) =>
          event.ruleId === taskRule.rule.id && event.runId === taskRun.id && event.triggerType === "task",
      ),
    responseDetail(finishedAudit),
  );

  await deleteRule(taskRule.rule.id, `task ${suffix}`);
  const deletedRule = await request(`/api/automations/${encodeURIComponent(taskRule.rule.id)}`, {
    token: adminToken,
  });
  check("deleted rule returns 404", deletedRule.status === 404, responseDetail(deletedRule));
  const historyAfterDelete = await getRuns(taskRule.rule.id, { limit: "20" });
  check(
    "run history remains readable after delete",
    historyAfterDelete.status === 200 && historyAfterDelete.data?.runs?.some((run) => run.id === taskRun.id),
    responseDetail(historyAfterDelete),
  );

  const webhookRule = await createRule({
    name: `Live verify webhook ${suffix}`,
    trigger: { type: "webhook", config: { maxBytes: 4096 } },
    conditions: {
      all: [{ path: "trigger.webhook.payload.env", op: "eq", value: "prod" }],
    },
    actions: [
      {
        type: "room.message",
        config: {
          roomId,
          textTemplate: `${marker} WEBHOOK {{trigger.webhook.payload.env}}`,
        },
      },
    ],
  });
  mustCheck(
    "webhook secret returned once",
    Boolean(webhookRule.webhookSecret && webhookRule.webhookPublicId),
  );

  const rawBody = Buffer.from(JSON.stringify({ env: "prod", marker }), "utf8");
  const nowSeconds = () => String(Math.floor(Date.now() / 1000));
  const validTimestamp = nowSeconds();
  const validEventId = `${marker}-valid`;
  const validSignature = webhookSignature(webhookRule.webhookSecret, validTimestamp, rawBody);
  const accepted = await sendWebhook(webhookRule.webhookPublicId, {
    rawBody,
    timestamp: validTimestamp,
    signature: validSignature,
    eventId: validEventId,
  });
  mustCheck(
    "signed inbound webhook accepted",
    accepted.status === 200 &&
      accepted.data?.matched === true &&
      accepted.data?.duplicate === false &&
      Boolean(accepted.data?.runId),
    responseDetail(accepted),
  );

  const webhookRun = await waitForSucceededRun(webhookRule.rule.id, 1, normalRunTimeoutMs);
  check("webhook run succeeded", webhookRun.id === accepted.data.runId);
  const webhookMessage = await waitForMessage(`${marker} WEBHOOK prod`);
  check("webhook room.message action posted", Boolean(webhookMessage));

  const duplicate = await sendWebhook(webhookRule.webhookPublicId, {
    rawBody,
    timestamp: validTimestamp,
    signature: validSignature,
    eventId: validEventId,
  });
  check(
    "duplicate event id is idempotent",
    duplicate.status === 200 &&
      duplicate.data?.duplicate === true &&
      duplicate.data?.runId === accepted.data.runId,
    responseDetail(duplicate),
  );
  const webhookRuns = await getRuns(webhookRule.rule.id, { limit: "50" });
  check(
    "duplicate event created no new run",
    webhookRuns.status === 200 && webhookRuns.data?.runs?.length === 1,
    responseDetail(webhookRuns),
  );

  const expiredTimestamp = String(Math.floor(Date.now() / 1000) - 301);
  const expired = await sendWebhook(webhookRule.webhookPublicId, {
    rawBody,
    timestamp: expiredTimestamp,
    signature: webhookSignature(webhookRule.webhookSecret, expiredTimestamp, rawBody),
    eventId: `${marker}-expired`,
  });
  check(
    "expired timestamp rejected with uniform 401",
    expired.status === 401 && expired.data?.error === "webhook_rejected",
    responseDetail(expired),
  );

  const badSignature = await sendWebhook(webhookRule.webhookPublicId, {
    rawBody,
    timestamp: nowSeconds(),
    signature: `sha256=${"0".repeat(64)}`,
    eventId: `${marker}-bad-direct`,
  });
  check(
    "bad signature rejected with uniform 401",
    badSignature.status === 401 && badSignature.data?.error === "webhook_rejected",
    responseDetail(badSignature),
  );

  let failedVerifications = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const rejected = await sendWebhook(webhookRule.webhookPublicId, {
      rawBody,
      timestamp: nowSeconds(),
      signature: `sha256=${"f".repeat(64)}`,
      eventId: `${marker}-bad-${attempt}`,
    });
    if (rejected.status === 401 && rejected.data?.error === "webhook_rejected") {
      failedVerifications += 1;
    }
  }
  check("verification failures use uniform 401", failedVerifications === 8);

  const rateLimitTimestamp = nowSeconds();
  const rateLimited = await sendWebhook(webhookRule.webhookPublicId, {
    rawBody,
    timestamp: rateLimitTimestamp,
    signature: webhookSignature(webhookRule.webhookSecret, rateLimitTimestamp, rawBody),
    eventId: `${marker}-rate-limited`,
  });
  check(
    "verification backoff returns 429",
    rateLimited.status === 429 &&
      rateLimited.data?.error === "rate_limited" &&
      Boolean(rateLimited.headers.get("retry-after")),
    responseDetail(rateLimited),
  );

  const acceptedAudit = await request(
    `/api/audit?kind=automation_webhook_accepted&ruleId=${encodeURIComponent(webhookRule.rule.id)}&runId=${encodeURIComponent(accepted.data.runId)}&limit=20`,
    { token: adminToken },
  );
  check(
    "webhook acceptance is audited",
    acceptedAudit.status === 200 && acceptedAudit.data?.events?.length >= 1,
    responseDetail(acceptedAudit),
  );
  const rejectedAudit = await request(
    `/api/audit?kind=automation_webhook_rejected&ruleId=${encodeURIComponent(webhookRule.rule.id)}&limit=50`,
    { token: adminToken },
  );
  check(
    "webhook rejections are audited",
    rejectedAudit.status === 200 && rejectedAudit.data?.events?.length >= 10,
    responseDetail(rejectedAudit),
  );
  const auditText = JSON.stringify(rejectedAudit.data ?? {});
  check(
    "audit omits secret and webhook payload",
    !auditText.includes(webhookRule.webhookSecret) && !auditText.includes(marker),
  );

  await deleteRule(webhookRule.rule.id, `webhook ${suffix}`);

  console.log(`INFO waiting for schedule tick (up to ${Math.ceil(waitTimeoutMs / 1000)}s)`);
  const scheduleRun = await waitForSucceededRun(schedule.rule.id);
  check(
    "schedule triggers run",
    scheduleRun?.status === "succeeded" && scheduleRun?.steps?.[0]?.actionType === "room.message",
  );
  const scheduleMessage = await waitForMessage(scheduleText);
  check("schedule room.message action posted", Boolean(scheduleMessage));
  await deleteRule(schedule.rule.id, `schedule ${suffix}`);
} catch (error) {
  failed += 1;
  console.error(`ERROR ${error?.message ?? String(error)}`);
} finally {
  const cleanupErrors = adminToken ? await cleanup() : 0;
  failed += cleanupErrors;
  console.log(`SUMMARY ${failed === 0 ? "PASS" : "FAIL"} — failures=${failed}`);
}

process.exit(failed === 0 ? 0 : 1);
