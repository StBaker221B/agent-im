import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutomationStore } from "../automations.mjs";
import { AutomationEngine, AutomationRunStore } from "../automation-runner.mjs";

function setup(
  t,
  {
    now,
    room = null,
    sendRoom = null,
    maxPerRulePerMinute = 20,
    canRunRule = () => true,
    createTask = null,
    dispatchTask = null,
    wakeAgent = null,
    postWebhook = null,
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-automation-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { value: now ?? Date.UTC(2026, 11, 18, 12, 0, 0) };
  const rules = new AutomationStore(join(dir, "automations.json"), { now: () => clock.value });
  const runPath = join(dir, "automation-runs.json");
  const runs = new AutomationRunStore(runPath, {
    now: () => clock.value,
  });
  const sent = [];
  const audit = [];
  const targetRoom = room ?? {
    id: "!room:test",
    tenantId: "default",
    memberIds: ["@helper:test"],
    paused: false,
  };
  const engine = new AutomationEngine({
    rules,
    runs,
    now: () => clock.value,
    sendRoom:
      sendRoom ??
      (async (roomId, payload) => {
        sent.push({ roomId, payload });
        return { eventId: `$sent-${sent.length}` };
      }),
    resolveRoom: async (_rule, roomId) => (roomId === targetRoom.id ? targetRoom : null),
    resolveMentions: async (text, _room, explicit) => {
      if (text.includes("@missing")) {
        throw Object.assign(new Error("unresolved mention"), { code: "unresolved_mention" });
      }
      const mentions = [...explicit];
      if (text.includes("@helper") && !mentions.includes("@helper:test")) {
        mentions.push("@helper:test");
      }
      return mentions;
    },
    audit: (entry) => audit.push(entry),
    maxPerRulePerMinute,
    canRunRule,
    createTask,
    dispatchTask,
    wakeAgent,
    postWebhook,
  });
  return { dir, runPath, clock, rules, runs, engine, sent, audit };
}

const roomAction = {
  type: "room.message",
  config: {
    roomId: "!room:test",
    textTemplate: "Task {{trigger.task.status}}: {{trigger.task.title}}",
    mentions: [],
  },
};

test("schedule rules fire the current slot once and persist run history", async (t) => {
  const { clock, runPath, rules, runs, engine, sent, audit } = setup(t);
  const rule = rules.create({
    tenantId: "default",
    name: "Minute tick",
    ownerId: "@admin:test",
    trigger: { type: "schedule", config: { intervalMinutes: 1 } },
    actions: [
      {
        type: "room.message",
        config: {
          roomId: "!room:test",
          textTemplate: "Tick {{trigger.schedule.slot}}",
        },
      },
    ],
  });

  assert.equal(engine.tickSchedule(clock.value + 30_000).length, 0);
  clock.value += 60_000;
  const created = engine.tickSchedule(clock.value);
  assert.equal(created.length, 1);
  await engine.waitForIdle();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.text, "Tick 2026-12-18T12:01:00.000Z");
  assert.deepEqual(sent[0].payload.automation, {
    id: rule.id,
    runId: created[0].id,
    rootRunId: created[0].id,
    chainDepth: 0,
  });
  const finished = runs.get(created[0].id);
  assert.equal(finished.status, "succeeded");
  assert.equal(finished.steps[0].status, "succeeded");
  assert.equal(runs.list({ ruleId: rule.id }).length, 1);

  assert.equal(engine.tickSchedule(clock.value).length, 0);
  await engine.waitForIdle();
  assert.equal(sent.length, 1);
  assert.equal(
    audit.some((entry) => entry.kind === "automation_run_finished"),
    true,
  );

  const reloaded = new AutomationRunStore(runPath);
  assert.equal(reloaded.get(created[0].id).status, "succeeded");
});

test("task events match conditions, dedupe, and ignore automation-origin events", async (t) => {
  const { rules, engine, runs, sent, audit } = setup(t);
  const rule = rules.create({
    tenantId: "default",
    name: "Done notification",
    ownerId: "@admin:test",
    trigger: {
      type: "task",
      config: { events: ["done"], roomIds: ["!room:test"], kinds: ["work"] },
    },
    conditions: {
      all: [{ path: "trigger.task.priority", op: "gte", value: 5 }],
    },
    actions: [roomAction],
  });
  const event = {
    id: "task:t1:3",
    type: "task.done",
    tenantId: "default",
    occurredAt: new Date().toISOString(),
    origin: { source: "live", chainDepth: 0 },
    data: {
      task: {
        id: "t1",
        title: "Ship release",
        status: "done",
        previousStatus: "active",
        roomId: "!room:test",
        priority: 5,
        kind: "work",
      },
    },
  };

  const lowPriority = structuredClone(event);
  lowPriority.id = "task:t2:1";
  lowPriority.data.task.priority = 1;
  assert.equal((await engine.handleEvent(lowPriority)).length, 0);
  assert.equal((await engine.handleEvent(event)).length, 1);
  await engine.waitForIdle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.text, "Task done: Ship release");
  assert.equal(runs.list({ ruleId: rule.id }).length, 1);

  assert.equal((await engine.handleEvent(event)).length, 1);
  await engine.waitForIdle();
  assert.equal(sent.length, 1);
  assert.equal(runs.list({ ruleId: rule.id }).length, 1);

  const automated = structuredClone(event);
  automated.id = "task:t1:4";
  automated.origin = { source: "automation_effect", runId: "arun-root", chainDepth: 1 };
  assert.equal((await engine.handleEvent(automated)).length, 0);
  assert.equal(
    audit.some((entry) => entry.kind === "automation_loop_suppressed"),
    true,
  );
});

test("cron schedules coalesce to the newest due slot", async (t) => {
  const { clock, rules, engine, runs, sent } = setup(t);
  rules.create({
    tenantId: "default",
    name: "Every minute",
    ownerId: "@admin:test",
    trigger: { type: "schedule", config: { cron: "* * * * *", timezone: "UTC" } },
    actions: [
      {
        type: "room.message",
        config: {
          roomId: "!room:test",
          textTemplate: "Cron {{trigger.schedule.slot}}",
        },
      },
    ],
  });
  clock.value = Date.UTC(2026, 11, 18, 12, 1, 30);
  const created = engine.tickSchedule(clock.value);
  assert.equal(created.length, 1);
  await engine.waitForIdle();
  assert.equal(sent[0].payload.text, "Cron 2026-12-18T12:01:00.000Z");
  assert.equal(runs.list().length, 1);
  assert.equal(engine.tickSchedule(clock.value).length, 0);
});

test("phase 3 actions dispatch to adapters with causation metadata", async (t) => {
  const calls = { created: [], dispatched: [], woken: [], webhooks: [] };
  const { rules, engine, runs } = setup(t, {
    createTask: async (rule, run, step, input) => {
      calls.created.push({ rule, run, step, input });
      return { taskId: "task-created" };
    },
    dispatchTask: async (rule, run, step, input) => {
      calls.dispatched.push({ rule, run, step, input });
      return { status: "active" };
    },
    wakeAgent: async (rule, run, step, input) => {
      calls.woken.push({ rule, run, step, input });
    },
    postWebhook: async (rule, run, step, input) => {
      calls.webhooks.push({ rule, run, step, input });
      return { ok: true, status: 200, targetSummary: "example.com" };
    },
  });
  const rule = rules.create({
    tenantId: "default",
    name: "Phase three actions",
    ownerId: "@admin:test",
    trigger: { type: "task", config: { events: ["done"] } },
    actions: [
      {
        type: "task.create",
        config: {
          titleTemplate: "Follow up: {{trigger.task.title}}",
          descriptionTemplate: "Created by {{rule.name}}",
        },
      },
      {
        type: "task.dispatch",
        config: { taskId: "task-existing", agentId: "@worker:test" },
      },
      {
        type: "agent.wake",
        config: {
          agentId: "@worker:test",
          roomId: "!room:test",
          threadId: "worker-lane",
          promptTemplate: "Handle {{trigger.task.title}}",
        },
      },
      {
        type: "webhook.post",
        config: {
          urlTemplate: "https://example.com/hook",
          bodyTemplate: '{"name":"{{rule.name}}"}',
        },
      },
    ],
  });
  const event = {
    id: "task:source:2",
    type: "task.done",
    tenantId: "default",
    occurredAt: new Date().toISOString(),
    origin: { source: "live", chainDepth: 0 },
    data: { task: { id: "source", title: "Ship", status: "done" } },
  };
  assert.equal((await engine.handleEvent(event)).length, 1);
  await engine.waitForIdle();
  const run = runs.list({ ruleId: rule.id })[0];
  assert.equal(run.status, "succeeded");
  assert.deepEqual(
    run.steps.map((step) => step.status),
    ["succeeded", "succeeded", "succeeded", "succeeded"],
  );
  assert.equal(calls.created[0].input.title, "Follow up: Ship");
  assert.equal(calls.created[0].input.automation.actionIndex, 0);
  assert.equal(calls.created[0].input.automation.chainDepth, 1);
  assert.equal(calls.dispatched[0].input.taskId, "task-existing");
  assert.equal(calls.dispatched[0].input.agentId, "@worker:test");
  assert.equal(calls.dispatched[0].input.automation.actionIndex, 1);
  assert.equal(calls.woken[0].input.prompt, "Handle Ship");
  assert.equal(calls.woken[0].input.threadId, "worker-lane");
  assert.deepEqual(calls.woken[0].input.automation, {
    id: rule.id,
    ruleId: rule.id,
    runId: run.id,
    parentRunId: run.id,
    rootRunId: run.id,
    actionIndex: 2,
    chainDepth: 0,
  });
  assert.deepEqual(JSON.parse(calls.webhooks[0].input.body), {
    name: "Phase three actions",
  });
});

test("webhook.post blocks sensitive task fields unless explicitly allowed", async (t) => {
  let called = 0;
  const { rules, engine, runs } = setup(t, {
    postWebhook: async () => {
      called += 1;
      return { ok: true, status: 200, targetSummary: "example.com" };
    },
  });
  rules.create({
    tenantId: "default",
    name: "Sensitive webhook",
    ownerId: "@admin:test",
    trigger: { type: "task", config: { events: ["created"] } },
    actions: [
      {
        type: "webhook.post",
        config: {
          urlTemplate: "https://example.com/hook",
          bodyTemplate: '{"title":"{{trigger.task.title}}"}',
          allowSensitivePayload: false,
        },
      },
    ],
  });
  await engine.handleEvent({
    id: "task:sensitive:1",
    type: "task.created",
    tenantId: "default",
    occurredAt: new Date().toISOString(),
    origin: { source: "live", chainDepth: 0 },
    data: { task: { id: "sensitive", title: "Secret", status: "pending" } },
  });
  await engine.waitForIdle();
  assert.equal(called, 0);
  assert.equal(runs.list()[0].status, "failed");
  assert.equal(runs.list()[0].steps[0].errorCode, "sensitive_payload_blocked");
});

test("queued runs resume after restart while running runs become interrupted", async (t) => {
  const { clock, rules, runs, engine, sent } = setup(t);
  const rule = rules.create({
    tenantId: "default",
    name: "Recovery rule",
    ownerId: "@admin:test",
    trigger: { type: "task", config: { events: ["created"] } },
    actions: [roomAction],
  });
  const at = new Date(clock.value).toISOString();
  const base = {
    ruleId: rule.id,
    ruleRevision: rule.revision,
    ruleName: rule.name,
    tenantId: "default",
    trigger: {
      type: "task",
      occurredAt: at,
      data: {
        task: {
          title: "Recovered",
          status: "pending",
          roomId: "!room:test",
        },
      },
    },
    dedupeKey: "recovery-queue",
    chainDepth: 0,
    origin: { source: "live", chainDepth: 0 },
    createdAt: at,
    steps: [{ index: 0, actionType: "room.message", status: "pending" }],
  };
  runs.create({ ...base, id: "arun-queued", status: "queued", rootRunId: "arun-queued" });
  runs.create({
    ...base,
    id: "arun-running",
    status: "running",
    rootRunId: "arun-running",
    dedupeKey: "recovery-running",
    startedAt: at,
  });

  engine.recover();
  await engine.waitForIdle();
  assert.equal(sent[0].payload.text, "Task pending: Recovered");
  assert.equal(runs.get("arun-queued").status, "succeeded");
  assert.equal(runs.get("arun-running").status, "failed");
  assert.equal(runs.get("arun-running").errorCode, "interrupted");
});

test("owner synchronization disables invalid rules without waiting for an API request", (t) => {
  let ownerValid = true;
  const { rules, engine, audit } = setup(t, { canRunRule: () => ownerValid });
  const rule = rules.create({
    tenantId: "default",
    name: "Owner checked",
    ownerId: "@admin:test",
    trigger: { type: "task", config: { events: ["done"] } },
    actions: [roomAction],
  });
  assert.equal(rule.enabled, true);
  ownerValid = false;
  engine.synchronizeOwners();
  assert.equal(rules.get(rule.id).enabled, false);
  assert.equal(
    audit.some((entry) => entry.kind === "automation_owner_invalid"),
    true,
  );
});

test("rate limiting, same-rule overlap, and mention failures are recorded as runs", async (t) => {
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const busySetup = setup(t, {
    maxPerRulePerMinute: 20,
    sendRoom: async (_roomId, payload) => {
      busySetup.sent.push(payload);
      await blocked;
      return { eventId: "$blocked" };
    },
  });
  const { clock, rules, engine, runs } = busySetup;
  const rule = rules.create({
    tenantId: "default",
    name: "Slow task notification",
    ownerId: "@admin:test",
    trigger: { type: "task", config: { events: ["created"] } },
    actions: [roomAction],
  });
  const event = (id, title = "Item") => ({
    id,
    type: "task.created",
    tenantId: "default",
    occurredAt: new Date(clock.value).toISOString(),
    origin: { source: "live", chainDepth: 0 },
    data: {
      task: {
        id,
        title,
        status: "pending",
        previousStatus: null,
        roomId: "!room:test",
        priority: 1,
        kind: "task",
      },
    },
  });
  await engine.handleEvent(event("task:a:1", "A"));
  await engine.handleEvent(event("task:b:1", "B"));
  const skipped = runs.list({ ruleId: rule.id }).filter((run) => run.status === "skipped");
  assert.ok(skipped.some((run) => run.errorCode === "rule_busy"));
  release();
  await engine.waitForIdle();
  assert.equal(runs.list({ ruleId: rule.id }).filter((run) => run.status === "succeeded").length, 1);

  const rateSetup = setup(t, { now: clock.value, maxPerRulePerMinute: 1 });
  const rateRule = rateSetup.rules.create({
    tenantId: "default",
    name: "Rate limited",
    ownerId: "@admin:test",
    trigger: { type: "task", config: { events: ["created"] } },
    actions: [roomAction],
  });
  await rateSetup.engine.handleEvent(event("task:rate-a:1", "Rate A"));
  await rateSetup.engine.waitForIdle();
  await rateSetup.engine.handleEvent(event("task:rate-b:1", "Rate B"));
  assert.equal(
    rateSetup.runs
      .list({ ruleId: rateRule.id })
      .some((run) => run.status === "skipped" && run.errorCode === "rate_limited_rule"),
    true,
  );

  const mentionDir = setup(t, { now: clock.value });
  mentionDir.rules.create({
    tenantId: "default",
    name: "Bad mention",
    ownerId: "@admin:test",
    trigger: { type: "task", config: { events: ["created"] } },
    actions: [
      {
        type: "room.message",
        config: { roomId: "!room:test", textTemplate: "Hello @missing" },
      },
    ],
  });
  await mentionDir.engine.handleEvent(event("task:mention:1"));
  await mentionDir.engine.waitForIdle();
  const failed = mentionDir.runs.list().find((run) => run.status === "failed");
  assert.equal(failed.steps[0].errorCode, "unresolved_mention");
});

test("corrupted automation run stores fail closed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-automation-runs-corrupt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "automation-runs.json");
  writeFileSync(path, "{broken", "utf8");
  assert.throws(() => new AutomationRunStore(path), /invalid automation run store/);
});

test("inbound webhook events match conditions, dedupe within the configured window, and page run history", async (t) => {
  const { clock, rules, runs, engine, sent } = setup(t);
  const rule = rules.create({
    tenantId: "default",
    name: "Deploy webhook",
    ownerId: "@admin:test",
    trigger: { type: "webhook", config: { maxBytes: 4096 } },
    conditions: {
      all: [{ path: "trigger.webhook.payload.env", op: "eq", value: "prod" }],
    },
    actions: [
      {
        type: "room.message",
        config: {
          roomId: "!room:test",
          textTemplate: "Deploy {{trigger.webhook.payload.env}}",
        },
      },
    ],
  });
  const event = (identity, env = "prod") => ({
    id: `webhook:${identity}`,
    type: "webhook.received",
    tenantId: "default",
    occurredAt: new Date(clock.value).toISOString(),
    origin: { source: "live", chainDepth: 0 },
    data: { webhook: { eventId: identity, payload: { env } } },
  });

  const ignored = engine.handleWebhook(rule, event("ignored", "dev"), `${rule.id}:webhook:ignored`);
  assert.equal(ignored.outcome, "unmatched");
  assert.equal(runs.list({ ruleId: rule.id }).length, 0);

  const first = engine.handleWebhook(rule, event("evt-1"), `${rule.id}:webhook:evt-1`);
  assert.equal(first.outcome, "triggered");
  await engine.waitForIdle();
  assert.equal(sent[0].payload.text, "Deploy prod");

  const duplicate = engine.handleWebhook(rule, event("evt-1"), `${rule.id}:webhook:evt-1`);
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.run.id, first.run.id);
  assert.equal(runs.list({ ruleId: rule.id }).length, 1);

  const bodyKey = `${rule.id}:webhook:sha256:body`;
  const bodyFirst = engine.handleWebhook(rule, event("sha256:body"), bodyKey, {
    dedupeWindowMs: 10 * 60_000,
  });
  assert.equal(bodyFirst.outcome, "triggered");
  await engine.waitForIdle();
  const bodyDuplicate = engine.handleWebhook(rule, event("sha256:body"), bodyKey, {
    dedupeWindowMs: 10 * 60_000,
  });
  assert.equal(bodyDuplicate.outcome, "duplicate");
  clock.value += 10 * 60_000 + 1;
  const afterWindow = engine.handleWebhook(rule, event("sha256:body"), bodyKey, {
    dedupeWindowMs: 10 * 60_000,
  });
  assert.equal(afterWindow.outcome, "triggered");
  await engine.waitForIdle();
  assert.equal(sent.length, 3);

  const pageOne = runs.listPage({ tenantId: "default", ruleId: rule.id, limit: 2 });
  assert.equal(pageOne.runs.length, 2);
  assert.equal(pageOne.hasMore, true);
  assert.ok(pageOne.nextCursor);
  const pageTwo = runs.listPage({
    tenantId: "default",
    ruleId: rule.id,
    limit: 2,
    cursor: pageOne.nextCursor,
  });
  assert.equal(pageTwo.runs.length, 1);
  assert.equal(pageTwo.hasMore, false);
  assert.equal(pageTwo.nextCursor, null);
  assert.equal(
    new Set([...pageOne.runs, ...pageTwo.runs].map((run) => run.id)).size,
    runs.list({ tenantId: "default", ruleId: rule.id }).length,
  );
});

test("dry-run previews without side effects and manual retry re-dispatches", async (t) => {
  const { clock, rules, runs, engine, sent, audit } = setup(t);
  const rule = rules.create({
    tenantId: "default",
    name: "Dry run rule",
    ownerId: "@admin:test",
    trigger: { type: "schedule", config: { intervalMinutes: 1 } },
    actions: [
      {
        type: "room.message",
        config: { roomId: "!room:test", textTemplate: "Retry {{trigger.schedule.slot}}" },
      },
    ],
  });
  const preview = engine.dryRun(rule.id, { tenantId: "default" });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.wouldRun, true);
  assert.equal(preview.actions.length, 1);
  assert.equal(preview.actions[0].type, "room.message");
  assert.match(preview.actions[0].summary, /Retry/);
  assert.equal(runs.list({ ruleId: rule.id }).length, 0);
  assert.equal(sent.length, 0);

  clock.value += 60_000;
  const created = engine.tickSchedule(clock.value);
  await engine.waitForIdle();
  assert.equal(created.length, 1);
  assert.equal(sent.length, 1);
  const original = runs.get(created[0].id);
  assert.equal(original.status, "succeeded");

  const retried = engine.retryRun(original.id, { tenantId: "default" });
  assert.notEqual(retried.id, original.id);
  await engine.waitForIdle();
  assert.equal(sent.length, 2);
  assert.equal(runs.get(retried.id).status, "succeeded");
  assert.ok(
    audit.some((entry) => entry.kind === "automation_manual_retry" && entry.originalRunId === original.id),
  );
});
