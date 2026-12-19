import test from "node:test";
import assert from "node:assert/strict";
import {
  actionFor,
  actionSummary,
  buildAutomationPayload,
  emptyAutomationForm,
  ruleToForm,
  triggerSummary,
  validateCronExpression,
} from "../../web/src/automation-ui.mjs";

test("automation UI validates cron and interval like the backend", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 30);
  assert.deepEqual(validateCronExpression("0 9 * * *", "", now), { ok: true });
  assert.equal(validateCronExpression("0 9 * *", "", now).ok, false);
  assert.equal(validateCronExpression("61 9 * * *", "", now).ok, false);
  assert.equal(validateCronExpression("0 0 31 2 *", "", now).ok, false);
  assert.equal(validateCronExpression("0 9 * * *", "Mars/Olympus", now).ok, false);
  assert.deepEqual(validateCronExpression("* * * * *", "UTC", now), { ok: true });
});

test("automation UI builds schedule and task rule payloads and rejects unsafe inputs", () => {
  const intervalForm = emptyAutomationForm();
  intervalForm.name = "Minute reminder";
  Object.assign(intervalForm.actions[0], {
    roomId: "!room:test",
    textTemplate: "tick {{trigger.schedule.slot}}",
  });
  const intervalPayload = buildAutomationPayload(intervalForm);
  assert.deepEqual(intervalPayload.trigger, { type: "schedule", config: { intervalMinutes: 60 } });
  assert.equal(intervalPayload.conditions.all.length, 0);
  assert.equal(intervalPayload.actions[0].type, "room.message");

  intervalForm.intervalMinutes = "0";
  assert.throws(() => buildAutomationPayload(intervalForm), /1–525600/);

  const taskForm = emptyAutomationForm();
  taskForm.name = "Task done";
  taskForm.triggerType = "task";
  taskForm.taskEvents = ["done"];
  taskForm.triggerRoomIds = ["!room:test"];
  taskForm.conditions = [{ path: "trigger.task.status", op: "eq", value: "done" }];
  taskForm.actions = [
    actionFor("task.create", {
      type: "task.create",
      config: {
        titleTemplate: "Followup: {{trigger.task.title}}",
        roomId: "!room:test",
        priority: 5,
        dispatchNow: true,
      },
    }),
  ];
  const taskPayload = buildAutomationPayload(taskForm);
  assert.deepEqual(taskPayload.trigger.config.events, ["done"]);
  assert.equal(taskPayload.actions[0].config.priority, 5);
  assert.equal(taskPayload.actions[0].config.dispatchNow, true);

  taskForm.conditions = [{ path: "trigger.task.__proto__.x", op: "eq", value: "bad" }];
  assert.throws(() => buildAutomationPayload(taskForm), /白名单/);
});

test("automation UI round-trips webhook rules, sensitive webhook config, and summaries", () => {
  const form = emptyAutomationForm();
  form.name = "Inbound deploy";
  form.triggerType = "webhook";
  form.webhookMaxBytes = "4096";
  form.conditions = [{ path: "trigger.webhook.payload.env", op: "eq", value: "prod" }];
  form.actions = [
    actionFor("webhook.post", {
      type: "webhook.post",
      config: {
        urlTemplate: "https://example.com/hook",
        bodyTemplate: '{"env":"{{trigger.webhook.payload.env}}"}',
        allowSensitivePayload: true,
      },
    }),
  ];
  const payload = buildAutomationPayload(form);
  assert.deepEqual(payload.trigger, { type: "webhook", config: { maxBytes: 4096 } });
  assert.equal(payload.actions[0].config.allowSensitivePayload, true);

  const rule = {
    ...payload,
    id: "auto-1",
    trigger: {
      ...payload.trigger,
      config: {
        ...payload.trigger.config,
        publicId: "awh_abcdefghijklmnop",
        secretRef: "automation.webhook.auto-1.awh_abcdefghijklmnop:1",
      },
    },
  };
  const roundTrip = ruleToForm(rule);
  assert.equal(roundTrip.triggerType, "webhook");
  assert.equal(roundTrip.webhookMaxBytes, "4096");
  assert.equal(roundTrip.conditions[0].path, "trigger.webhook.payload.env");
  assert.equal(roundTrip.actions[0].allowSensitivePayload, true);
  assert.match(triggerSummary(rule), /入站 Webhook/);
  assert.match(actionSummary(rule.actions[0]), /example\.com/);
});
