// Persistent automation rule definitions. Phase 1 stores and validates rules;
// trigger matching and action execution live in the runner added later.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import { normalizeTimezone, nextCronAfter } from "./tasks.mjs";
import { validateOutboundWebhookUrl } from "./outbound-url.mjs";

export const AUTOMATION_TRIGGER_TYPES = ["schedule", "task", "message", "attachment", "webhook", "goal"];
export const AUTOMATION_ACTION_TYPES = [
  "room.message",
  "task.create",
  "task.dispatch",
  "agent.wake",
  "webhook.post",
];
export const AUTOMATION_CONDITION_OPS = ["eq", "neq", "contains", "in", "exists", "gt", "gte", "lt", "lte"];
export const AUTOMATION_WEBHOOK_MAX_BYTES = 65_536;
export const AUTOMATION_WEBHOOK_TIMESTAMP_SKEW_MS = 5 * 60_000;
const AUTOMATION_WEBHOOK_DUMMY_SECRET = "agentim.automation.webhook.dummy.v1";

const TRIGGER_SET = new Set(AUTOMATION_TRIGGER_TYPES);
const ACTION_SET = new Set(AUTOMATION_ACTION_TYPES);
const OP_SET = new Set(AUTOMATION_CONDITION_OPS);
const TASK_EVENTS = new Set(["created", "dispatched", "done", "failed", "blocked", "awaiting", "cancelled"]);
const TASK_STATUSES = new Set(["pending", "active", "awaiting", "done", "failed", "blocked", "cancelled"]);
const TASK_KINDS = new Set(["work", "verify", "group"]);
const SENDER_KINDS = new Set(["human", "agent", "system"]);
const MESSAGE_TYPES = new Set(["m.text", "m.notice", "m.image", "m.file", "m.audio", "m.video"]);
const GOAL_EVENTS = new Set(["stalled", "progress", "completed"]);
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const CONDITION_PATHS = {
  schedule: new Set(["rule.name", "trigger.schedule.slot", "trigger.schedule.firedAt"]),
  task: new Set([
    "rule.name",
    "trigger.task.id",
    "trigger.task.title",
    "trigger.task.status",
    "trigger.task.previousStatus",
    "trigger.task.roomId",
    "trigger.task.goalId",
    "trigger.task.owner",
    "trigger.task.assignee",
    "trigger.task.priority",
    "trigger.task.kind",
    "trigger.task.needsAttention",
    "trigger.task.revision",
    "trigger.task.updatedAt",
  ]),
  message: new Set([
    "rule.name",
    "trigger.message.id",
    "trigger.message.roomId",
    "trigger.message.senderId",
    "trigger.message.senderKind",
    "trigger.message.msgtype",
    "trigger.message.text",
    "trigger.message.mentions",
    "trigger.message.createdAt",
  ]),
  attachment: new Set([
    "rule.name",
    "trigger.attachment.eventId",
    "trigger.attachment.partIndex",
    "trigger.attachment.roomId",
    "trigger.attachment.senderId",
    "trigger.attachment.filename",
    "trigger.attachment.mimeType",
    "trigger.attachment.bytes",
  ]),
  webhook: new Set(["rule.name"]),
  goal: new Set([
    "rule.name",
    "trigger.goal.id",
    "trigger.goal.title",
    "trigger.goal.event",
    "trigger.goal.state",
    "trigger.goal.status",
    "trigger.goal.roomId",
    "trigger.goal.agentId",
    "trigger.goal.iteration",
    "trigger.goal.noProgressRounds",
  ]),
};
const RULE_FIELDS = new Set([
  "name",
  "description",
  "enabled",
  "trigger",
  "conditions",
  "actions",
  "ownerId",
]);
const CREATE_FIELDS = new Set([...RULE_FIELDS, "tenantId", "createdBy"]);

function fail(message, code = "invalid_automation") {
  throw Object.assign(new Error(message), { status: 400, code });
}

function cleanText(value, max) {
  const text = String(value ?? "").trim();
  if (text.length > max) fail("text too long");
  return text;
}

function requiredText(value, label, max) {
  const text = cleanText(value, max);
  if (!text) fail(`${label} required`);
  return text;
}

function optionalText(value, label, max) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") fail(`${label} must be a string`);
  return cleanText(value, max);
}

function optionalId(value, label) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") fail(`${label} must be a string`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > 200) fail(`${label} too long`);
  return text;
}

function objectValue(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}

function onlyKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) fail(`${label} has unknown field(s): ${unknown.join(", ")}`);
}

function stringList(value, label, { maxItems = 50, maxLength = 200 } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  if (value.length > maxItems) fail(`${label} supports at most ${maxItems} items`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") fail(`${label} entries must be strings`);
    const text = item.trim();
    if (!text) continue;
    if (text.length > maxLength) fail(`${label} entry too long`);
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

function boundedInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback = null } = {}) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) fail(`bad ${label}`);
  return number;
}

function flag(value, label, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") fail(`${label} must be a boolean`);
  return value;
}

function validateTextTemplate(value, label, max, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) fail(`${label} required`);
    return "";
  }
  if (typeof value !== "string") fail(`${label} must be a string`);
  if (value.length > max) fail(`${label} too long`);
  if (required && !value.trim()) fail(`${label} required`);
  return value;
}

function normalizeScheduleConfig(config, now) {
  onlyKeys(config, new Set(["cron", "intervalMinutes", "timezone"]), "schedule trigger");
  const cron =
    config.cron === undefined || config.cron === null || config.cron === ""
      ? null
      : String(config.cron).trim();
  const intervalMinutes = boundedInteger(config.intervalMinutes, "intervalMinutes", {
    min: 1,
    max: 525_600,
  });
  if ((cron ? 1 : 0) + (intervalMinutes === null ? 0 : 1) !== 1) {
    fail("schedule trigger requires exactly one of cron or intervalMinutes");
  }
  let timezone;
  try {
    timezone = normalizeTimezone(config.timezone);
  } catch {
    fail("bad timezone");
  }
  if (cron) {
    try {
      if (!nextCronAfter(cron, now, timezone)) fail("cron never matches");
    } catch (err) {
      if (err.status === 400) throw err;
      fail(`bad cron: ${err.message}`);
    }
  }
  return { cron, intervalMinutes, timezone };
}

function normalizeTaskConfig(config) {
  onlyKeys(
    config,
    new Set(["events", "roomIds", "goalIds", "ownerIds", "kinds", "statuses", "needsAttention"]),
    "task trigger",
  );
  const events = stringList(config.events, "task events", { maxItems: 20, maxLength: 40 });
  if (!events.length || events.some((event) => !TASK_EVENTS.has(event))) {
    fail("task trigger events must contain valid task event names");
  }
  const kinds = stringList(config.kinds, "task kinds", { maxItems: 10, maxLength: 20 });
  if (kinds.some((kind) => !TASK_KINDS.has(kind))) fail("bad task kind");
  const statuses = stringList(config.statuses, "task statuses", { maxItems: 20, maxLength: 20 });
  if (statuses.some((status) => !TASK_STATUSES.has(status))) fail("bad task status");
  return {
    events: [...new Set(events)],
    roomIds: stringList(config.roomIds, "task rooms"),
    goalIds: stringList(config.goalIds, "task goals"),
    ownerIds: stringList(config.ownerIds, "task owners"),
    kinds,
    statuses,
    needsAttention:
      config.needsAttention === undefined || config.needsAttention === null
        ? null
        : flag(config.needsAttention, "task needsAttention"),
  };
}

function normalizeMessageConfig(config) {
  onlyKeys(
    config,
    new Set(["roomIds", "keywords", "mentionIds", "senderKinds", "msgtypes"]),
    "message trigger",
  );
  const keywords = stringList(config.keywords, "message keywords", { maxItems: 20, maxLength: 100 });
  const senderKinds = stringList(config.senderKinds, "senderKinds", { maxItems: 10, maxLength: 20 });
  if (senderKinds.some((kind) => !SENDER_KINDS.has(kind))) fail("bad senderKinds");
  const msgtypes = stringList(config.msgtypes, "msgtypes", { maxItems: 20, maxLength: 30 });
  if (msgtypes.some((type) => !MESSAGE_TYPES.has(type))) fail("bad msgtypes");
  return {
    roomIds: stringList(config.roomIds, "message rooms"),
    keywords,
    mentionIds: stringList(config.mentionIds, "message mentions"),
    senderKinds,
    msgtypes,
  };
}

function normalizeAttachmentConfig(config) {
  onlyKeys(config, new Set(["roomIds", "mimeTypes", "minBytes", "maxBytes"]), "attachment trigger");
  const minBytes = boundedInteger(config.minBytes, "minBytes", { min: 0 });
  const maxBytes = boundedInteger(config.maxBytes, "maxBytes", { min: 0 });
  if (minBytes !== null && maxBytes !== null && minBytes > maxBytes) {
    fail("attachment minBytes cannot exceed maxBytes");
  }
  return {
    roomIds: stringList(config.roomIds, "attachment rooms"),
    mimeTypes: stringList(config.mimeTypes, "attachment mimeTypes"),
    minBytes,
    maxBytes,
  };
}

function normalizeWebhookConfig(config, stored) {
  onlyKeys(
    config,
    new Set(stored ? ["publicId", "maxBytes", "secretGeneration", "secretRef"] : ["maxBytes"]),
    "webhook trigger",
  );
  if (stored) {
    const publicId = requiredText(config.publicId, "webhook publicId", 80);
    if (!/^awh_[A-Za-z0-9_-]{16,72}$/.test(publicId)) fail("bad webhook publicId");
    const secretGeneration = boundedInteger(config.secretGeneration, "webhook secretGeneration", {
      min: 1,
      max: 1_000_000,
      fallback: 1,
    });
    const secretRef = requiredText(config.secretRef, "webhook secretRef", 300);
    if (
      !/^automation\.webhook\.[^:]+\.awh_[A-Za-z0-9_-]+:\d+$/.test(secretRef) ||
      !secretRef.endsWith(`:${secretGeneration}`) ||
      !secretRef.includes(`.${publicId}:`)
    ) {
      fail("bad webhook secretRef");
    }
    return {
      publicId,
      maxBytes: boundedInteger(config.maxBytes, "maxBytes", { min: 1024, max: 65_536, fallback: 65_536 }),
      secretGeneration,
      secretRef,
    };
  }
  return {
    maxBytes: boundedInteger(config.maxBytes, "maxBytes", { min: 1024, max: 65_536, fallback: 65_536 }),
  };
}

function normalizeGoalConfig(config) {
  onlyKeys(config, new Set(["events", "goalIds", "agentIds", "roomIds"]), "goal trigger");
  const events = stringList(config.events, "goal events", { maxItems: 10, maxLength: 30 });
  if (!events.length || events.some((event) => !GOAL_EVENTS.has(event))) {
    fail("goal trigger events must be stalled/progress/completed");
  }
  return {
    events: [...new Set(events)],
    goalIds: stringList(config.goalIds, "goal ids"),
    agentIds: stringList(config.agentIds, "goal agents"),
    roomIds: stringList(config.roomIds, "goal rooms"),
  };
}

function normalizeTrigger(trigger, { stored = false, now = Date.now() } = {}) {
  const input = objectValue(trigger, "trigger");
  onlyKeys(input, new Set(["type", "config"]), "trigger");
  const type = String(input.type ?? "").trim();
  if (!TRIGGER_SET.has(type)) fail("bad trigger type");
  const config = objectValue(input.config ?? {}, "trigger.config");
  switch (type) {
    case "schedule":
      return { type, config: normalizeScheduleConfig(config, now) };
    case "task":
      return { type, config: normalizeTaskConfig(config) };
    case "message":
      return { type, config: normalizeMessageConfig(config) };
    case "attachment":
      return { type, config: normalizeAttachmentConfig(config) };
    case "webhook":
      return { type, config: normalizeWebhookConfig(config, stored) };
    case "goal":
      return { type, config: normalizeGoalConfig(config) };
    default:
      fail("bad trigger type");
  }
}

function primitive(value, label) {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
  fail(`${label} must be a primitive value`);
}

function conditionPathAllowed(triggerType, path) {
  if (CONDITION_PATHS[triggerType]?.has(path)) return true;
  if (triggerType === "webhook" && path.startsWith("trigger.webhook.payload.")) {
    return path.split(".").length <= 8;
  }
  return false;
}

function normalizeConditions(input, triggerType) {
  if (input === undefined || input === null) return { all: [] };
  const conditions = objectValue(input, "conditions");
  onlyKeys(conditions, new Set(["all"]), "conditions");
  if (conditions.all === undefined) return { all: [] };
  if (!Array.isArray(conditions.all)) fail("conditions.all must be an array");
  if (conditions.all.length > 10) fail("conditions supports at most 10 items");
  const all = conditions.all.map((raw, index) => {
    const item = objectValue(raw, `conditions.all[${index}]`);
    onlyKeys(item, new Set(["path", "op", "value"]), `conditions.all[${index}]`);
    const path = String(item.path ?? "").trim();
    const segments = path.split(".");
    if (
      path.length > 160 ||
      segments.length < 2 ||
      segments.length > 6 ||
      !["trigger", "rule"].includes(segments[0]) ||
      segments.some((part) => !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(part) || FORBIDDEN_PATH_SEGMENTS.has(part))
    ) {
      fail(`bad condition path: ${path}`);
    }
    if (!conditionPathAllowed(triggerType, path)) {
      fail(`condition path is not allowed for ${triggerType} trigger: ${path}`);
    }
    const op = String(item.op ?? "").trim();
    if (!OP_SET.has(op)) fail(`bad condition operator: ${op}`);
    let value = item.value;
    if (op === "exists") {
      value = flag(value, "exists condition value");
    } else if (["gt", "gte", "lt", "lte"].includes(op)) {
      value = Number(value);
      if (!Number.isFinite(value)) fail(`${op} condition requires a number`);
    } else if (op === "in") {
      if (!Array.isArray(value) || value.length > 20)
        fail("in condition requires an array of at most 20 values");
      value = value.map((entry) => primitive(entry, "in condition value"));
    } else if (op === "contains") {
      if (typeof value !== "string" || value.length > 500) fail("contains condition requires a string");
    } else {
      value = primitive(value, "condition value");
    }
    return { path, op, value };
  });
  return { all };
}

function normalizeActionConfig(type, config) {
  switch (type) {
    case "room.message": {
      onlyKeys(config, new Set(["roomId", "textTemplate", "mentions", "threadId"]), "room.message config");
      return {
        roomId: requiredText(config.roomId, "room.message roomId", 200),
        textTemplate: validateTextTemplate(config.textTemplate, "room.message textTemplate", 8192, {
          required: true,
        }),
        mentions: stringList(config.mentions, "room.message mentions", { maxItems: 50 }),
        threadId: optionalId(config.threadId, "room.message threadId"),
      };
    }
    case "task.create": {
      onlyKeys(
        config,
        new Set([
          "titleTemplate",
          "descriptionTemplate",
          "acceptanceTemplate",
          "roomId",
          "ownerId",
          "goalId",
          "priority",
          "dueAtTemplate",
          "dispatchNow",
        ]),
        "task.create config",
      );
      return {
        titleTemplate: validateTextTemplate(config.titleTemplate, "task.create titleTemplate", 200, {
          required: true,
        }),
        descriptionTemplate: validateTextTemplate(
          config.descriptionTemplate,
          "task.create descriptionTemplate",
          8192,
        ),
        acceptanceTemplate: validateTextTemplate(
          config.acceptanceTemplate,
          "task.create acceptanceTemplate",
          2000,
        ),
        roomId: optionalId(config.roomId, "task.create roomId"),
        ownerId: optionalId(config.ownerId, "task.create ownerId"),
        goalId: optionalId(config.goalId, "task.create goalId"),
        priority: boundedInteger(config.priority, "task.create priority", {
          min: -1000,
          max: 1000,
          fallback: 0,
        }),
        dueAtTemplate: validateTextTemplate(config.dueAtTemplate, "task.create dueAtTemplate", 200),
        dispatchNow: flag(config.dispatchNow, "task.create dispatchNow"),
      };
    }
    case "task.dispatch": {
      onlyKeys(config, new Set(["taskId", "agentId"]), "task.dispatch config");
      return {
        taskId: optionalId(config.taskId, "task.dispatch taskId"),
        agentId: optionalId(config.agentId, "task.dispatch agentId"),
      };
    }
    case "agent.wake": {
      onlyKeys(config, new Set(["agentId", "roomId", "threadId", "promptTemplate"]), "agent.wake config");
      return {
        agentId: requiredText(config.agentId, "agent.wake agentId", 200),
        roomId: requiredText(config.roomId, "agent.wake roomId", 200),
        ...(config.threadId !== undefined
          ? { threadId: requiredText(config.threadId, "agent.wake threadId", 200) }
          : {}),
        promptTemplate: validateTextTemplate(config.promptTemplate, "agent.wake promptTemplate", 4096),
      };
    }
    case "webhook.post": {
      onlyKeys(
        config,
        new Set(["urlTemplate", "bodyTemplate", "allowSensitivePayload"]),
        "webhook.post config",
      );
      const urlTemplate = validateTextTemplate(config.urlTemplate, "webhook.post urlTemplate", 2048, {
        required: true,
      });
      if (!urlTemplate.includes("{{")) {
        const checked = validateOutboundWebhookUrl(urlTemplate);
        if (!checked.ok) fail(`bad webhook.post url: ${checked.error}`);
      } else if (!/^https?:\/\//i.test(urlTemplate)) {
        fail("webhook.post urlTemplate must start with http:// or https://");
      }
      return {
        urlTemplate,
        bodyTemplate: validateTextTemplate(config.bodyTemplate ?? "{}", "webhook.post bodyTemplate", 65_536),
        allowSensitivePayload: flag(
          config.allowSensitivePayload,
          "webhook.post allowSensitivePayload",
          false,
        ),
      };
    }
    default:
      fail("bad action type");
  }
}

function normalizeActions(input) {
  if (!Array.isArray(input)) fail("actions must be an array");
  if (!input.length || input.length > 10) fail("actions supports 1 to 10 items");
  return input.map((raw, index) => {
    const action = objectValue(raw, `actions[${index}]`);
    onlyKeys(action, new Set(["type", "config"]), `actions[${index}]`);
    const type = String(action.type ?? "").trim();
    if (!ACTION_SET.has(type)) fail(`bad action type: ${type}`);
    return {
      type,
      config: normalizeActionConfig(type, objectValue(action.config ?? {}, `actions[${index}].config`)),
    };
  });
}

function webhookIdentity(rule, previous = null) {
  if (rule.trigger.type !== "webhook") return rule;
  const previousConfig = previous?.trigger?.type === "webhook" ? previous.trigger.config : null;
  const publicId = previousConfig?.publicId || `awh_${randomBytes(18).toString("base64url")}`;
  const secretGeneration = previousConfig?.secretGeneration ?? 1;
  const secretRef =
    previousConfig?.secretRef ?? `automation.webhook.${rule.id || "pending"}.${publicId}:${secretGeneration}`;
  return {
    ...rule,
    trigger: {
      ...rule.trigger,
      config: {
        ...rule.trigger.config,
        publicId,
        secretGeneration,
        secretRef,
      },
    },
  };
}

export function automationWebhookSecretRef(ruleId, publicId, generation = 1) {
  return `automation.webhook.${ruleId}.${publicId}:${generation}`;
}

function rawWebhookBody(rawBody) {
  if (Buffer.isBuffer(rawBody)) return rawBody;
  if (rawBody instanceof Uint8Array) return Buffer.from(rawBody);
  return Buffer.from(String(rawBody ?? ""), "utf8");
}

function webhookDigest(secret, timestamp, rawBody) {
  return createHmac("sha256", String(secret ?? ""))
    .update(`${String(timestamp ?? "")}.`)
    .update(rawWebhookBody(rawBody))
    .digest();
}

export function automationWebhookSignature(secret, timestamp, rawBody) {
  return `sha256=${webhookDigest(secret, timestamp, rawBody).toString("hex")}`;
}

export function verifyAutomationWebhookSignature({ secret, timestamp, signature, rawBody }) {
  const expected = webhookDigest(secret, timestamp, rawBody);
  const header = String(signature ?? "").trim();
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header);
  const supplied = Buffer.alloc(expected.length);
  if (match) Buffer.from(match[1], "hex").copy(supplied);
  const equal = timingSafeEqual(expected, supplied);
  return Boolean(match) && equal;
}

export function automationWebhookDummySignature({ timestamp, signature, rawBody }) {
  return verifyAutomationWebhookSignature({
    secret: AUTOMATION_WEBHOOK_DUMMY_SECRET,
    timestamp,
    signature,
    rawBody,
  });
}

export function parseAutomationWebhookTimestamp(value, { now = Date.now() } = {}) {
  const text = String(value ?? "").trim();
  if (!/^\d{10,13}$/.test(text)) return { ok: false, ms: null, reason: "invalid_timestamp" };
  const number = Number(text);
  const ms = text.length >= 12 ? number : number * 1000;
  if (!Number.isSafeInteger(ms)) return { ok: false, ms: null, reason: "invalid_timestamp" };
  if (Math.abs(now - ms) > AUTOMATION_WEBHOOK_TIMESTAMP_SKEW_MS) {
    return { ok: false, ms, reason: "timestamp_expired" };
  }
  return { ok: true, ms, reason: null };
}

export function automationWebhookJsonDepthWithin(value, maxDepth = 8) {
  const stack = [[value, 1]];
  while (stack.length) {
    const [current, depth] = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (depth > maxDepth) return false;
    for (const child of Array.isArray(current) ? current : Object.values(current)) {
      if (child && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return true;
}

function canonicalJsonValue(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonValue(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonValue(value[key])}`).join(",")}}`;
}

export function automationWebhookBodyHash(payload) {
  return createHash("sha256").update(canonicalJsonValue(payload)).digest("hex");
}

export function normalizeAutomationWebhookEventId(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const hasControl = [...text].some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (text.length > 200 || hasControl) {
    throw Object.assign(new Error("bad webhook event id"), { code: "invalid_webhook_event_id" });
  }
  return text;
}

/**
 * Bounded in-memory public webhook limiter. It deliberately keys source IPs as
 * supplied by the socket (never X-Forwarded-For) and never persists them.
 */
export class AutomationWebhookLimiter {
  constructor({
    now = Date.now,
    windowMs = 60_000,
    perPublicId = 60,
    perIp = 120,
    failureWindowMs = 5 * 60_000,
    failureLimit = 10,
    blockMs = 5 * 60_000,
    maxEntries = 4096,
  } = {}) {
    this.now = now;
    this.windowMs = Math.max(1_000, Number(windowMs) || 60_000);
    this.perPublicId = Math.max(1, Math.trunc(Number(perPublicId) || 60));
    this.perIp = Math.max(1, Math.trunc(Number(perIp) || 120));
    this.failureWindowMs = Math.max(1_000, Number(failureWindowMs) || 5 * 60_000);
    this.failureLimit = Math.max(1, Math.trunc(Number(failureLimit) || 10));
    this.blockMs = Math.max(1_000, Number(blockMs) || 5 * 60_000);
    this.maxEntries = Math.max(16, Math.trunc(Number(maxEntries) || 4096));
    this.publicWindows = new Map();
    this.ipWindows = new Map();
    this.failures = new Map();
    this.lastPrune = 0;
  }

  #prune(now) {
    if (now - this.lastPrune < this.windowMs && this.publicWindows.size <= this.maxEntries) return;
    this.lastPrune = now;
    for (const [key, entry] of this.publicWindows) {
      if (entry.resetAt <= now) this.publicWindows.delete(key);
    }
    for (const [key, entry] of this.ipWindows) {
      if (entry.resetAt <= now) this.ipWindows.delete(key);
    }
    for (const [key, entry] of this.failures) {
      const recent = entry.failures.filter((at) => now - at < this.failureWindowMs);
      if (recent.length) entry.failures = recent;
      if (!entry.failures.length && entry.blockedUntil <= now) this.failures.delete(key);
    }
    for (const map of [this.publicWindows, this.ipWindows, this.failures]) {
      while (map.size > this.maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
  }

  #takeWindow(map, key, limit, now) {
    const current = map.get(key);
    if (!current || current.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, retryAfterMs: 0 };
    }
    if (current.count >= limit) {
      return { allowed: false, retryAfterMs: Math.max(1, current.resetAt - now) };
    }
    current.count += 1;
    map.delete(key);
    map.set(key, current);
    return { allowed: true, retryAfterMs: 0 };
  }

  check(publicId, sourceIp) {
    const now = this.now();
    this.#prune(now);
    const failureKey = `${publicId}\u0000${sourceIp ?? "unknown"}`;
    const failures = this.failures.get(failureKey);
    if (failures?.blockedUntil > now) {
      return {
        allowed: false,
        retryAfterMs: Math.max(1, failures.blockedUntil - now),
        reason: "backoff",
      };
    }
    const byPublicId = this.#takeWindow(this.publicWindows, publicId, this.perPublicId, now);
    if (!byPublicId.allowed) return { ...byPublicId, reason: "rate_limited_public_id" };
    const byIp = this.#takeWindow(this.ipWindows, sourceIp ?? "unknown", this.perIp, now);
    if (!byIp.allowed) return { ...byIp, reason: "rate_limited_ip" };
    return { allowed: true, retryAfterMs: 0, reason: null };
  }

  recordVerificationFailure(publicId, sourceIp) {
    const now = this.now();
    this.#prune(now);
    const key = `${publicId}\u0000${sourceIp ?? "unknown"}`;
    const current = this.failures.get(key) ?? { failures: [], blockedUntil: 0 };
    current.failures = current.failures.filter((at) => now - at < this.failureWindowMs);
    current.failures.push(now);
    if (current.failures.length >= this.failureLimit) {
      current.failures = [];
      current.blockedUntil = now + this.blockMs;
    }
    this.failures.delete(key);
    this.failures.set(key, current);
  }
}

function normalizeRule(raw, { now = Date.now(), stored = false } = {}) {
  const input = objectValue(raw, "automation rule");
  if (!stored) onlyKeys(input, CREATE_FIELDS, "automation rule");
  else
    onlyKeys(
      input,
      new Set([...CREATE_FIELDS, "id", "revision", "createdAt", "updatedAt"]),
      "automation rule",
    );
  const trigger = normalizeTrigger(input.trigger, { stored, now });
  let normalized = {
    id: stored ? requiredText(input.id, "automation id", 200) : "",
    tenantId: requiredText(input.tenantId ?? "default", "tenantId", 200),
    name: requiredText(input.name, "automation name", 120),
    description: optionalText(input.description, "automation description", 2000),
    enabled: flag(input.enabled, "automation enabled", true),
    trigger,
    conditions: normalizeConditions(input.conditions, trigger.type),
    actions: normalizeActions(input.actions),
    ownerId: requiredText(input.ownerId, "automation ownerId", 200),
    createdBy:
      optionalId(input.createdBy, "automation createdBy") ??
      requiredText(input.ownerId, "automation ownerId", 200),
    revision: stored ? boundedInteger(input.revision, "automation revision", { min: 1, max: 1_000_000 }) : 1,
    createdAt: stored ? String(input.createdAt ?? "") : new Date(now).toISOString(),
    updatedAt: stored ? String(input.updatedAt ?? "") : new Date(now).toISOString(),
  };
  if (stored) {
    if (!Number.isFinite(Date.parse(normalized.createdAt))) fail("bad automation createdAt");
    if (!Number.isFinite(Date.parse(normalized.updatedAt))) fail("bad automation updatedAt");
    normalized = webhookIdentity(normalized, normalized);
    normalized.trigger = normalizeTrigger(normalized.trigger, { stored: true, now });
  }
  return normalized;
}

function preserveCorrupt(path, error) {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
  } catch {
    // Keep the original parse/validation error.
  }
  return new Error(`invalid automation store: ${path}`, { cause: error });
}

export class AutomationStore {
  constructor(path, { now = Date.now, onChange = null, validate = null } = {}) {
    this.path = path;
    this.now = now;
    this.onChange = typeof onChange === "function" ? onChange : null;
    this.validate = typeof validate === "function" ? validate : null;
    this.automations = [];
    mkdirSync(dirname(path), { recursive: true });
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        this.save();
        return;
      }
      throw preserveCorrupt(path, error);
    }
    try {
      if (!raw || !Array.isArray(raw.automations)) fail("automations must be an array");
      if (raw.version !== undefined && raw.version !== 1) fail("unsupported automation store version");
      this.automations = raw.automations.map((rule) =>
        normalizeRule(rule, { now: this.now(), stored: true }),
      );
      const ids = new Set();
      const publicIds = new Set();
      for (const rule of this.automations) {
        if (ids.has(rule.id)) fail(`duplicate automation id: ${rule.id}`);
        ids.add(rule.id);
        if (rule.trigger.type === "webhook") {
          const publicId = rule.trigger.config.publicId;
          if (publicIds.has(publicId)) fail(`duplicate webhook publicId: ${publicId}`);
          publicIds.add(publicId);
        }
      }
    } catch (error) {
      throw preserveCorrupt(path, error);
    }
    this.save();
  }

  save() {
    writeFileAtomic(this.path, `${JSON.stringify({ version: 1, automations: this.automations }, null, 2)}\n`);
  }

  list({ tenantId = null, enabled = null, triggerType = null } = {}) {
    return this.automations
      .filter((rule) => (tenantId ? rule.tenantId === tenantId : true))
      .filter((rule) => (enabled === null ? true : rule.enabled === enabled))
      .filter((rule) => (triggerType ? rule.trigger.type === triggerType : true))
      .slice()
      .sort(
        (left, right) =>
          Number(right.enabled) - Number(left.enabled) ||
          String(right.updatedAt).localeCompare(String(left.updatedAt)),
      );
  }

  get(id, { tenantId = null } = {}) {
    return (
      this.automations.find((rule) => rule.id === id && (!tenantId || rule.tenantId === tenantId)) ?? null
    );
  }

  create(input = {}) {
    const now = this.now();
    let rule = normalizeRule(input, { now, stored: false });
    if (this.automations.filter((item) => item.tenantId === rule.tenantId).length >= 200) {
      fail("automation limit reached", "automation_limit");
    }
    const id = `auto-${now.toString(36)}-${randomBytes(3).toString("hex")}`;
    rule = webhookIdentity({ ...rule, id }, null);
    rule = normalizeRule(
      {
        ...rule,
        id,
        revision: 1,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      },
      { now, stored: true },
    );
    this.validate?.(rule, null);
    this.automations.push(rule);
    this.save();
    this.onChange?.(rule, "create");
    return structuredClone(rule);
  }

  update(id, patch = {}, { tenantId = null } = {}) {
    const current = this.get(id, { tenantId });
    if (!current) return null;
    const input = objectValue(patch, "automation patch");
    onlyKeys(input, RULE_FIELDS, "automation patch");
    if (!Object.keys(input).length) fail("automation patch required");
    if (input.trigger !== undefined) normalizeTrigger(input.trigger, { stored: false, now: this.now() });
    const now = this.now();
    let candidate = {
      ...current,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
      ...(input.conditions !== undefined ? { conditions: input.conditions } : {}),
      ...(input.actions !== undefined ? { actions: input.actions } : {}),
      ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
      updatedAt: new Date(now).toISOString(),
      revision: current.revision + 1,
    };
    candidate = webhookIdentity(candidate, current);
    candidate = normalizeRule(candidate, { now, stored: true });
    this.validate?.(candidate, current);
    const index = this.automations.findIndex(
      (rule) => rule.id === id && (!tenantId || rule.tenantId === tenantId),
    );
    this.automations[index] = candidate;
    this.save();
    this.onChange?.(candidate, "update");
    return structuredClone(candidate);
  }

  rotateWebhookSecret(id, { tenantId = null } = {}) {
    const rule = this.get(id, { tenantId });
    if (!rule) return null;
    if (rule.trigger.type !== "webhook") {
      throw Object.assign(new Error("automation does not have a webhook trigger"), {
        status: 400,
        code: "webhook_unavailable",
      });
    }
    const now = this.now();
    const nextGeneration = rule.trigger.config.secretGeneration + 1;
    const nextRef = automationWebhookSecretRef(rule.id, rule.trigger.config.publicId, nextGeneration);
    const candidate = normalizeRule(
      {
        ...rule,
        revision: rule.revision + 1,
        updatedAt: new Date(now).toISOString(),
        trigger: {
          ...rule.trigger,
          config: {
            ...rule.trigger.config,
            secretGeneration: nextGeneration,
            secretRef: nextRef,
          },
        },
      },
      { now, stored: true },
    );
    const index = this.automations.findIndex(
      (item) => item.id === id && (!tenantId || item.tenantId === tenantId),
    );
    this.automations[index] = candidate;
    this.save();
    this.onChange?.(candidate, "update");
    return structuredClone(candidate);
  }

  remove(id, { tenantId = null } = {}) {
    const index = this.automations.findIndex(
      (rule) => rule.id === id && (!tenantId || rule.tenantId === tenantId),
    );
    if (index < 0) return false;
    const [removed] = this.automations.splice(index, 1);
    this.save();
    this.onChange?.(removed, "remove");
    return true;
  }
}
