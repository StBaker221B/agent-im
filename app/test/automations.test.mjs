import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutomationStore,
  AutomationWebhookLimiter,
  automationWebhookBodyHash,
  automationWebhookJsonDepthWithin,
  automationWebhookSignature,
  normalizeAutomationWebhookEventId,
  parseAutomationWebhookTimestamp,
  verifyAutomationWebhookSignature,
} from "../automations.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-automations-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const roomAction = {
  type: "room.message",
  config: {
    roomId: "!room:test",
    textTemplate: "Automation: {{trigger.task.title}}",
    mentions: ["@helper:test"],
  },
};

test("automation store creates, filters, updates, persists, and removes rules", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "automations.json");
  let clock = Date.UTC(2026, 11, 18, 12, 0, 0);
  const store = new AutomationStore(path, { now: () => clock });

  const scheduled = store.create({
    tenantId: "default",
    name: "Daily reminder",
    description: "Post a reminder",
    ownerId: "@admin:test",
    trigger: { type: "schedule", config: { intervalMinutes: 60, timezone: "Asia/Shanghai" } },
    actions: [roomAction],
  });
  assert.equal(scheduled.revision, 1);
  assert.equal(scheduled.enabled, true);
  assert.equal(scheduled.trigger.config.intervalMinutes, 60);

  clock += 1_000;
  const taskRule = store.create({
    tenantId: "default",
    name: "Notify high priority task",
    ownerId: "@admin:test",
    trigger: {
      type: "task",
      config: {
        events: ["created", "dispatched"],
        roomIds: ["!room:test"],
        kinds: ["work"],
        needsAttention: false,
      },
    },
    conditions: {
      all: [
        { path: "trigger.task.priority", op: "gte", value: 5 },
        { path: "trigger.task.title", op: "contains", value: "release" },
      ],
    },
    actions: [roomAction],
  });
  assert.equal(store.list({ tenantId: "default" }).length, 2);
  assert.equal(store.list({ triggerType: "task" })[0].id, taskRule.id);
  assert.equal(store.list({ tenantId: "other" }).length, 0);

  clock += 1_000;
  const disabled = store.update(taskRule.id, { enabled: false, name: "Notify urgent task" });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.revision, 2);
  assert.equal(store.list({ enabled: false })[0].id, taskRule.id);

  const webhookRule = store.create({
    tenantId: "default",
    name: "Inbound webhook",
    ownerId: "@admin:test",
    trigger: { type: "webhook", config: { maxBytes: 4096 } },
    actions: [
      {
        type: "task.create",
        config: { titleTemplate: "Webhook task", dispatchNow: false },
      },
    ],
  });
  assert.match(webhookRule.trigger.config.publicId, /^awh_[A-Za-z0-9_-]{16,72}$/);
  assert.equal(webhookRule.trigger.config.secretGeneration, 1);
  assert.match(
    webhookRule.trigger.config.secretRef,
    new RegExp(`^automation\\.webhook\\.${webhookRule.id}\\.${webhookRule.trigger.config.publicId}:1$`),
  );
  const rotated = store.rotateWebhookSecret(webhookRule.id);
  assert.equal(rotated.trigger.config.secretGeneration, 2);
  assert.ok(rotated.trigger.config.secretRef.endsWith(":2"));
  assert.equal(rotated.trigger.config.publicId, webhookRule.trigger.config.publicId);

  const reloaded = new AutomationStore(path);
  assert.equal(reloaded.list().length, 3);
  assert.equal(reloaded.get(taskRule.id).enabled, false);
  assert.equal(reloaded.get(webhookRule.id).trigger.config.secretGeneration, 2);
  assert.equal(reloaded.remove(webhookRule.id), true);
  assert.equal(reloaded.get(webhookRule.id), null);
});

test("automation validation rejects unsafe or malformed rules", (t) => {
  const dir = tempDir(t);
  const store = new AutomationStore(join(dir, "automations.json"));
  const base = {
    name: "Invalid",
    ownerId: "@admin:test",
    trigger: { type: "schedule", config: { intervalMinutes: 60 } },
    actions: [roomAction],
  };

  assert.throws(
    () =>
      store.create({
        ...base,
        trigger: { type: "schedule", config: { cron: "0 9 * * *", intervalMinutes: 60 } },
      }),
    /exactly one of cron or intervalMinutes/,
  );
  assert.throws(
    () =>
      store.create({
        ...base,
        trigger: { type: "schedule", config: { cron: "0 9 * * *", timezone: "Mars/Olympus" } },
      }),
    /bad timezone/,
  );
  assert.throws(
    () =>
      store.create({
        ...base,
        conditions: { all: [{ path: "trigger.__proto__.polluted", op: "eq", value: true }] },
      }),
    /bad condition path/,
  );
  assert.throws(
    () =>
      store.create({
        ...base,
        conditions: { all: [{ path: "trigger.does.not.exist", op: "exists", value: true }] },
      }),
    /condition path is not allowed for schedule trigger/,
  );
  assert.throws(() => store.create({ ...base, name: "x".repeat(121) }), /text too long/);
  assert.throws(
    () =>
      store.create({
        ...base,
        actions: [{ type: "webhook.post", config: { urlTemplate: "file:///tmp/hook", headers: {} } }],
      }),
    /unknown field/,
  );
  assert.throws(
    () =>
      store.create({
        ...base,
        actions: [{ type: "webhook.post", config: { urlTemplate: "file:///tmp/hook" } }],
      }),
    /only http\/https allowed/,
  );
  assert.throws(
    () =>
      store.create({
        ...base,
        trigger: { type: "webhook", config: { publicId: "client-supplied", maxBytes: 4096 } },
      }),
    /unknown field/,
  );
  assert.throws(() => store.create({ ...base, actions: [] }), /1 to 10/);
});

test("corrupted automation stores fail closed and preserve the damaged file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "automations.json");
  writeFileSync(path, "{broken", "utf8");
  assert.throws(() => new AutomationStore(path), /invalid automation store/);
  assert.equal(existsSync(path), false);
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith("automations.json.corrupt-")),
    true,
  );
});

test("webhook signature, timestamp, canonical body hash, depth, and event-id helpers", () => {
  const timestamp = "1766030400";
  const raw = Buffer.from('{"env":"prod","nested":{"a":1}}', "utf8");
  const signature = automationWebhookSignature("top-secret", timestamp, raw);
  assert.match(signature, /^sha256=[0-9a-f]{64}$/);
  assert.equal(
    verifyAutomationWebhookSignature({
      secret: "top-secret",
      timestamp,
      signature,
      rawBody: raw,
    }),
    true,
  );
  assert.equal(
    verifyAutomationWebhookSignature({
      secret: "wrong",
      timestamp,
      signature,
      rawBody: raw,
    }),
    false,
  );
  assert.equal(
    verifyAutomationWebhookSignature({
      secret: "top-secret",
      timestamp,
      signature: "sha256=not-a-digest",
      rawBody: raw,
    }),
    false,
  );

  assert.deepEqual(parseAutomationWebhookTimestamp(timestamp, { now: 1766030400_000 }), {
    ok: true,
    ms: 1766030400_000,
    reason: null,
  });
  assert.equal(
    parseAutomationWebhookTimestamp(timestamp, { now: 1766030400_000 + 301_000 }).reason,
    "timestamp_expired",
  );
  assert.equal(parseAutomationWebhookTimestamp("yesterday").reason, "invalid_timestamp");

  const left = { b: 2, a: { y: true, x: [2, 1] } };
  const right = { a: { x: [2, 1], y: true }, b: 2 };
  assert.equal(automationWebhookBodyHash(left), automationWebhookBodyHash(right));
  assert.equal(automationWebhookJsonDepthWithin({ a: { b: { c: {} } } }, 4), true);
  assert.equal(automationWebhookJsonDepthWithin({ a: { b: { c: { d: {} } } } }, 4), false);
  assert.equal(normalizeAutomationWebhookEventId(" evt-1 "), "evt-1");
  assert.equal(normalizeAutomationWebhookEventId(""), null);
  assert.throws(() => normalizeAutomationWebhookEventId("bad\nid"), /bad webhook event id/);
});

test("webhook limiter enforces per-public-id, per-IP, and verification backoff windows", () => {
  let now = 1_000_000;
  const limiter = new AutomationWebhookLimiter({
    now: () => now,
    windowMs: 60_000,
    perPublicId: 2,
    perIp: 2,
    failureLimit: 2,
    failureWindowMs: 300_000,
    blockMs: 300_000,
  });
  assert.equal(limiter.check("pub-a", "ip-1").allowed, true);
  assert.equal(limiter.check("pub-a", "ip-2").allowed, true);
  const publicLimited = limiter.check("pub-a", "ip-3");
  assert.equal(publicLimited.allowed, false);
  assert.equal(publicLimited.reason, "rate_limited_public_id");
  assert.equal(limiter.check("pub-b", "ip-1").allowed, true);
  const ipLimited = limiter.check("pub-b", "ip-1");
  assert.equal(ipLimited.allowed, false);
  assert.equal(ipLimited.reason, "rate_limited_ip");

  now += 60_000;
  assert.equal(limiter.check("pub-fail", "ip-9").allowed, true);
  limiter.recordVerificationFailure("pub-fail", "ip-9");
  limiter.recordVerificationFailure("pub-fail", "ip-9");
  const blocked = limiter.check("pub-fail", "ip-9");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "backoff");
  assert.equal(blocked.retryAfterMs, 300_000);
  assert.equal(limiter.check("pub-fail", "ip-10").allowed, true);
  now += 300_000;
  assert.equal(limiter.check("pub-fail", "ip-9").allowed, true);
});
