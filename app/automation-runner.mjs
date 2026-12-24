// Persistent run history and the phase-2 automation core: scheduled/task
// triggers, conditions/templates, room.message actions, dedupe, limits, and
// loop prevention. Webhook and Agent/task mutation actions live in phase 3.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import { nextCronAfter } from "./tasks.mjs";

export const AUTOMATION_RUN_STATUSES = ["queued", "running", "succeeded", "partial", "failed", "skipped"];
const RUN_STATUSES = new Set(AUTOMATION_RUN_STATUSES);
const STEP_STATUSES = new Set(["pending", "succeeded", "failed", "not_run", "skipped"]);
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

function cleanText(value, max) {
  return String(value ?? "")
    .trim()
    .slice(0, max);
}

function objectValue(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeStep(step, index) {
  const at = nowIso();
  return {
    index: Number.isInteger(step?.index) ? step.index : index,
    actionType: cleanText(step?.actionType, 80),
    status: STEP_STATUSES.has(step?.status) ? step.status : "pending",
    targetSummary: cleanText(step?.targetSummary, 300),
    startedAt: typeof step?.startedAt === "string" ? step.startedAt : null,
    finishedAt: typeof step?.finishedAt === "string" ? step.finishedAt : null,
    errorCode: cleanText(step?.errorCode, 100) || null,
    createdAt: typeof step?.createdAt === "string" ? step.createdAt : at,
  };
}

function normalizeRun(run) {
  const trigger = objectValue(run?.trigger);
  const origin = objectValue(run?.origin);
  return {
    id: cleanText(run?.id, 200),
    ruleId: cleanText(run?.ruleId, 200),
    ruleRevision: Math.max(1, Math.trunc(Number(run?.ruleRevision) || 1)),
    ruleName: cleanText(run?.ruleName, 120),
    tenantId: cleanText(run?.tenantId, 200) || "default",
    trigger: {
      type: cleanText(trigger.type, 40),
      sourceEventId: cleanText(trigger.sourceEventId, 300),
      occurredAt: typeof trigger.occurredAt === "string" ? trigger.occurredAt : nowIso(),
      summary: cleanText(trigger.summary, 300),
      slot: cleanText(trigger.slot, 80) || null,
      data: objectValue(trigger.data),
    },
    status: RUN_STATUSES.has(run?.status) ? run.status : "failed",
    dedupeKey: cleanText(run?.dedupeKey, 500) || null,
    rootRunId: cleanText(run?.rootRunId, 200) || null,
    parentRunId: cleanText(run?.parentRunId, 200) || null,
    chainDepth: Math.max(0, Math.trunc(Number(run?.chainDepth) || 0)),
    origin: {
      source: ["live", "automation", "automation_effect"].includes(origin.source) ? origin.source : "live",
      ruleId: cleanText(origin.ruleId, 200) || null,
      runId: cleanText(origin.runId, 200) || null,
      rootRunId: cleanText(origin.rootRunId, 200) || null,
      chainDepth: Math.max(0, Math.trunc(Number(origin.chainDepth) || 0)),
    },
    createdAt: typeof run?.createdAt === "string" ? run.createdAt : nowIso(),
    startedAt: typeof run?.startedAt === "string" ? run.startedAt : null,
    finishedAt: typeof run?.finishedAt === "string" ? run.finishedAt : null,
    errorCode: cleanText(run?.errorCode, 100) || null,
    errorMessage: cleanText(run?.errorMessage, 500) || null,
    steps: Array.isArray(run?.steps) ? run.steps.map(normalizeStep) : [],
  };
}

function preserveCorrupt(path, error) {
  const backup = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, backup);
  } catch {
    // Preserve the original parse/validation error.
  }
  return new Error(`invalid automation run store: ${path}`, { cause: error });
}

function encodeRunCursor(run) {
  return Buffer.from(JSON.stringify([run.createdAt, run.id]), "utf8").toString("base64url");
}

function decodeRunCursor(cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== "string" ||
      typeof parsed[1] !== "string" ||
      !parsed[0] ||
      !parsed[1]
    ) {
      throw new Error("invalid cursor");
    }
    return { createdAt: parsed[0], id: parsed[1] };
  } catch {
    throw Object.assign(new Error("bad automation run cursor"), {
      status: 400,
      code: "invalid_automation_cursor",
    });
  }
}

export class AutomationRunStore {
  constructor(path, { now = Date.now, maxRuns = 5000, retentionMs = 30 * 24 * 60 * 60_000 } = {}) {
    this.path = path;
    this.now = now;
    this.maxRuns = Math.max(100, Math.trunc(Number(maxRuns) || 5000));
    this.retentionMs = Math.max(60_000, Number(retentionMs) || 30 * 24 * 60 * 60_000);
    this.runs = [];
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
      if (!raw || !Array.isArray(raw.runs)) throw new Error("runs must be an array");
      if (raw.version !== undefined && raw.version !== 1) {
        throw new Error("unsupported automation run store version");
      }
      this.runs = raw.runs.map(normalizeRun);
    } catch (error) {
      throw preserveCorrupt(path, error);
    }
    this.#prune();
    this.save();
  }

  save() {
    writeFileAtomic(this.path, `${JSON.stringify({ version: 1, runs: this.runs }, null, 2)}\n`);
  }

  #prune(now = this.now()) {
    const terminal = (run) => !["queued", "running"].includes(run.status);
    this.runs = this.runs.filter((run) => {
      if (!terminal(run)) return true;
      const at = Date.parse(run.finishedAt ?? run.createdAt ?? "");
      return !Number.isFinite(at) || now - at <= this.retentionMs;
    });
    if (this.runs.length <= this.maxRuns) return;
    const removable = this.runs
      .filter(terminal)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const drop = new Set(removable.slice(0, this.runs.length - this.maxRuns).map((run) => run.id));
    this.runs = this.runs.filter((run) => !drop.has(run.id));
  }

  list({ tenantId = null, ruleId = null, status = null, limit = null, cursor = null } = {}) {
    const before = cursor ? decodeRunCursor(cursor) : null;
    const rows = this.runs
      .filter((run) => (tenantId ? run.tenantId === tenantId : true))
      .filter((run) => (ruleId ? run.ruleId === ruleId : true))
      .filter((run) => (status ? run.status === status : true))
      .filter((run) => {
        if (!before) return true;
        if (run.createdAt < before.createdAt) return true;
        return run.createdAt === before.createdAt && run.id < before.id;
      })
      .slice()
      .sort(
        (left, right) =>
          String(right.createdAt).localeCompare(String(left.createdAt)) ||
          String(right.id).localeCompare(String(left.id)),
      );
    return limit ? rows.slice(0, Math.max(1, Math.trunc(Number(limit) || 50))) : rows;
  }

  listPage({ tenantId = null, ruleId = null, status = null, limit = 50, cursor = null } = {}) {
    const pageSize = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
    const rows = this.list({ tenantId, ruleId, status, cursor });
    const page = rows.slice(0, pageSize);
    const hasMore = rows.length > pageSize;
    return {
      runs: page.map((run) => structuredClone(run)),
      hasMore,
      nextCursor: hasMore ? encodeRunCursor(page[page.length - 1]) : null,
    };
  }

  get(id, { tenantId = null } = {}) {
    return this.runs.find((run) => run.id === id && (!tenantId || run.tenantId === tenantId)) ?? null;
  }

  findByDedupe(dedupeKey, { tenantId = null, withinMs = null } = {}) {
    if (!dedupeKey) return null;
    const now = this.now();
    return (
      this.runs.find((run) => {
        if (run.dedupeKey !== dedupeKey || (tenantId && run.tenantId !== tenantId)) return false;
        if (withinMs === null || withinMs === undefined) return true;
        const createdAt = Date.parse(run.createdAt ?? "");
        return Number.isFinite(createdAt) && now - createdAt < Number(withinMs);
      }) ?? null
    );
  }

  create(input = {}, { dedupeWindowMs = null } = {}) {
    const run = normalizeRun(input);
    if (!run.id || !run.ruleId || !run.trigger.type) {
      throw new Error("automation run requires id, ruleId, and trigger.type");
    }
    if (run.dedupeKey) {
      const existing = this.findByDedupe(run.dedupeKey, {
        tenantId: run.tenantId,
        withinMs: dedupeWindowMs,
      });
      if (existing) return { run: structuredClone(existing), created: false };
    }
    this.runs.push(run);
    this.#prune();
    this.save();
    return { run: structuredClone(run), created: true };
  }

  update(id, patch = {}) {
    const current = this.get(id);
    if (!current) return null;
    const next = normalizeRun({ ...current, ...patch });
    const index = this.runs.findIndex((run) => run.id === id);
    this.runs[index] = next;
    this.#prune();
    this.save();
    return structuredClone(next);
  }

  lastScheduleSlot(ruleId, tenantId = null) {
    let latest = null;
    for (const run of this.runs) {
      if (run.ruleId !== ruleId || (tenantId && run.tenantId !== tenantId)) continue;
      if (run.trigger.type !== "schedule") continue;
      const slot = Date.parse(run.trigger.slot ?? run.trigger.sourceEventId ?? "");
      if (Number.isFinite(slot) && (latest === null || slot > latest)) latest = slot;
    }
    return latest;
  }

  markInterrupted(now = this.now()) {
    const changed = [];
    for (const run of this.runs) {
      if (run.status !== "running") continue;
      run.status = "failed";
      run.finishedAt = nowIso(now);
      run.errorCode = "interrupted";
      run.errorMessage = "automation runner restarted";
      for (const step of run.steps) {
        if (step.status === "pending") step.status = "not_run";
      }
      changed.push(structuredClone(run));
    }
    if (changed.length) this.save();
    return changed;
  }
}

function readPath(context, path) {
  const segments = String(path ?? "").split(".");
  if (
    !segments.length ||
    segments.some(
      (segment) => !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(segment) || FORBIDDEN_PATH_SEGMENTS.has(segment),
    )
  ) {
    return { found: false, value: undefined };
  }
  let value = context;
  for (const segment of segments) {
    if (
      value === null ||
      value === undefined ||
      typeof value !== "object" ||
      !Object.prototype.hasOwnProperty.call(value, segment)
    ) {
      return { found: false, value: undefined };
    }
    value = value[segment];
  }
  return { found: true, value };
}

function equalValue(left, right) {
  return Object.is(left, right) || String(left) === String(right);
}

export function evaluateAutomationConditions(conditions, context) {
  for (const condition of conditions?.all ?? []) {
    const { found, value } = readPath(context, condition.path);
    let ok;
    switch (condition.op) {
      case "exists":
        ok = found === Boolean(condition.value);
        break;
      case "eq":
        ok = found && equalValue(value, condition.value);
        break;
      case "neq":
        ok = !found || !equalValue(value, condition.value);
        break;
      case "contains":
        ok = found && String(value ?? "").includes(String(condition.value));
        break;
      case "in":
        ok = found && condition.value.some((entry) => equalValue(value, entry));
        break;
      case "gt":
        ok = found && Number(value) > Number(condition.value);
        break;
      case "gte":
        ok = found && Number(value) >= Number(condition.value);
        break;
      case "lt":
        ok = found && Number(value) < Number(condition.value);
        break;
      case "lte":
        ok = found && Number(value) <= Number(condition.value);
        break;
      default:
        ok = false;
    }
    if (!ok) return false;
  }
  return true;
}

function templateValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function automationTemplatePaths(template) {
  return [...String(template ?? "").matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map((match) =>
    String(match[1] ?? "").trim(),
  );
}

export function renderAutomationTemplate(template, context, { denyPath = null } = {}) {
  return String(template ?? "").replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawPath) => {
    const path = String(rawPath ?? "").trim();
    if (denyPath?.(path)) {
      throw Object.assign(new Error(`template path is not allowed: ${path}`), {
        code: "sensitive_payload_blocked",
      });
    }
    const result = readPath(context, path);
    if (!result.found) {
      throw Object.assign(new Error(`template path not found: ${path}`), {
        code: "template_error",
      });
    }
    return templateValue(result.value);
  });
}

function terminalRunStatus(run) {
  const failed = run.steps.some((step) => step.status === "failed");
  if (!failed) return "succeeded";
  return run.steps.some((step) => step.status === "succeeded") ? "partial" : "failed";
}

function runId(now) {
  return `arun-${now.toString(36)}-${randomBytes(4).toString("hex")}`;
}

export class AutomationEngine {
  constructor({
    rules,
    runs,
    now = Date.now,
    sendRoom = null,
    resolveRoom = null,
    resolveMentions = null,
    createTask = null,
    dispatchTask = null,
    wakeAgent = null,
    postWebhook = null,
    canRunRule = () => true,
    audit = () => {},
    log = () => {},
    maxConcurrent = 4,
    maxPerRulePerMinute = 20,
    maxPerTenantPerMinute = 200,
    maxChainDepth = 2,
  }) {
    this.rules = rules;
    this.runs = runs;
    this.now = now;
    this.sendRoom = sendRoom;
    this.resolveRoom = resolveRoom;
    this.resolveMentions = resolveMentions;
    this.createTask = createTask;
    this.dispatchTask = dispatchTask;
    this.wakeAgent = wakeAgent;
    this.postWebhook = postWebhook;
    this.canRunRule = canRunRule;
    this.audit = audit;
    this.log = log;
    this.maxConcurrent = Math.max(1, Math.trunc(Number(maxConcurrent) || 4));
    this.maxPerRulePerMinute = Math.max(1, Math.trunc(Number(maxPerRulePerMinute) || 20));
    this.maxPerTenantPerMinute = Math.max(1, Math.trunc(Number(maxPerTenantPerMinute) || 200));
    this.maxChainDepth = Math.max(0, Math.trunc(Number(maxChainDepth) || 2));
    this.queue = [];
    this.active = 0;
    this.idleWaiters = [];
  }

  dryRun(ruleId, { tenantId, triggerData = {} } = {}) {
    const rule = this.rules.get(ruleId, { tenantId });
    if (!rule) {
      throw Object.assign(new Error("automation not found"), {
        status: 404,
        code: "automation_not_found",
      });
    }
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
    const matched = evaluateAutomationConditions(rule.conditions, {
      trigger: objectValue(triggerData),
      rule: { name: rule.name },
    });
    const actions = (rule.actions ?? []).map((action, index) => {
      const config = action.config && typeof action.config === "object" ? action.config : {};
      const summary =
        action.type === "room.message"
          ? (config.textTemplate ?? action.text)
          : action.type === "task.create"
            ? (config.title ?? action.title)
            : action.type === "task.dispatch"
              ? (config.taskId ?? config.title ?? action.taskId ?? "")
              : action.type === "agent.wake"
                ? (config.agentId ?? action.agentId)
                : action.type === "webhook.post"
                  ? (config.url ?? action.url)
                  : JSON.stringify(action);
      return { index, type: action.type, summary: cleanText(summary, 240) };
    });
    const warnings = [];
    if (!rule.enabled) warnings.push("rule_disabled");
    if (!matched) warnings.push("conditions_not_matched");
    if (!actions.length) warnings.push("no_actions");
    return {
      dryRun: true,
      ruleId: rule.id,
      ruleName: rule.name,
      triggerType: rule.trigger.type,
      enabled: rule.enabled,
      conditions: { count: conditions.length, matched },
      actions,
      wouldRun: Boolean(rule.enabled && matched && actions.length),
      warnings,
    };
  }

  retryRun(runId, { tenantId, actor = null } = {}) {
    const original = this.runs.get(runId, { tenantId });
    if (!original) {
      throw Object.assign(new Error("automation run not found"), {
        status: 404,
        code: "automation_run_not_found",
      });
    }
    const rule = this.rules.get(original.ruleId, { tenantId: original.tenantId });
    if (!rule) {
      throw Object.assign(new Error("automation rule no longer exists"), {
        status: 409,
        code: "automation_rule_missing",
      });
    }
    if (!rule.enabled) {
      throw Object.assign(new Error("automation rule is disabled"), {
        status: 409,
        code: "automation_rule_disabled",
      });
    }
    const now = this.now();
    const event = {
      id: `manual-retry:${runId}:${now}`,
      occurredAt: nowIso(now),
      summary: `Manual retry of ${runId}`,
      data: objectValue(original.trigger?.data),
      origin: { source: "live", chainDepth: 0 },
    };
    const { run, created } = this.#triggerRuleDetailed(
      rule,
      event,
      `manual-retry:${runId}:${now}:${Math.random().toString(36).slice(2, 8)}`,
      {},
    );
    if (!created) {
      throw Object.assign(new Error("retry was not created"), { status: 409, code: "retry_not_created" });
    }
    this.audit({
      kind: "automation_manual_retry",
      ruleId: rule.id,
      runId: run.id,
      originalRunId: runId,
      tenantId: rule.tenantId,
      by: actor ?? "admin",
    });
    return run;
  }

  recover() {
    const interrupted = this.runs.markInterrupted(this.now());
    for (const run of interrupted) {
      this.#audit("automation_run_failed", run, { reason: "interrupted" });
    }
    this.synchronizeOwners();
    for (const run of this.runs.list({ status: "queued" })) {
      this.#enqueue(run.id);
    }
  }

  synchronizeOwners() {
    for (const rule of this.rules.list({ enabled: true })) this.#ruleCanRun(rule);
  }

  waitForIdle() {
    if (!this.queue.length && this.active === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async handleEvent(event = {}) {
    const tenantId = cleanText(event.tenantId, 200);
    if (!tenantId || !event.type) return [];
    const source = event.origin?.source ?? "live";
    const chainDepth = Math.max(0, Math.trunc(Number(event.origin?.chainDepth) || 0));
    if (source !== "live" || chainDepth > this.maxChainDepth) {
      this.audit({
        kind: "automation_loop_suppressed",
        tenantId,
        eventId: cleanText(event.id, 300),
        source,
        chainDepth,
      });
      return [];
    }
    const triggerType = event.type.startsWith("task.") ? "task" : null;
    if (!triggerType) return [];
    const eventName = event.type.slice(triggerType.length + 1);
    const rows = [];
    for (const rule of this.rules.list({ tenantId, enabled: true, triggerType })) {
      if (!this.#ruleCanRun(rule)) continue;
      if (!this.#matchesTaskTrigger(rule.trigger.config, eventName, event.data?.task ?? {})) continue;
      if (
        !evaluateAutomationConditions(rule.conditions, {
          trigger: event.data,
          rule: { name: rule.name },
        })
      ) {
        continue;
      }
      rows.push(await this.#triggerRule(rule, event, `${rule.id}:${event.id}`));
    }
    return rows.filter(Boolean);
  }

  handleWebhook(rule, event = {}, dedupeKey, { dedupeWindowMs = null } = {}) {
    const current = rule?.id ? this.rules.get(rule.id, { tenantId: rule.tenantId }) : null;
    if (!current || current.trigger?.type !== "webhook" || !current.enabled) {
      return { outcome: "ignored", reason: "rule_unavailable", run: null };
    }
    if (!this.#ruleCanRun(current)) {
      return { outcome: "ignored", reason: "owner_invalid", run: null };
    }
    if (
      !evaluateAutomationConditions(current.conditions, {
        trigger: event.data,
        rule: { name: current.name },
      })
    ) {
      return { outcome: "unmatched", reason: "condition_not_met", run: null };
    }
    const detailed = this.#triggerRuleDetailed(current, event, dedupeKey, { dedupeWindowMs });
    return {
      outcome: detailed.created ? "triggered" : "duplicate",
      reason: detailed.created ? null : "duplicate_event",
      run: detailed.run,
    };
  }

  tickSchedule(now = this.now()) {
    const current = Number(now) || this.now();
    const created = [];
    for (const rule of this.rules.list({ enabled: true, triggerType: "schedule" })) {
      if (!this.#ruleCanRun(rule)) continue;
      const slot = this.#latestScheduleSlot(rule, current);
      if (slot === null) continue;
      const slotIso = nowIso(slot);
      const event = {
        id: `schedule:${rule.id}:${slotIso}`,
        type: "schedule.tick",
        tenantId: rule.tenantId,
        occurredAt: nowIso(current),
        data: { schedule: { slot: slotIso, firedAt: nowIso(current) } },
        origin: { source: "live", chainDepth: 0 },
      };
      if (
        !evaluateAutomationConditions(rule.conditions, {
          trigger: event.data,
          rule: { name: rule.name },
        })
      ) {
        continue;
      }
      const run = this.#triggerRule(rule, event, `${rule.id}:schedule:${slotIso}`, slotIso);
      if (run) created.push(run);
    }
    return created;
  }

  async triggerGoalEvent(goal, eventName, { run = null } = {}) {
    if (!goal?.id || !["stalled", "progress", "completed"].includes(eventName)) return [];
    const tenantId = String(goal.tenantId ?? "default");
    const event = {
      id: `goal:${goal.id}:${run?.iteration ?? goal.iteration ?? 0}:${eventName}`,
      type: `goal.${eventName}`,
      tenantId,
      occurredAt: new Date(this.now()).toISOString(),
      data: {
        goal: {
          id: goal.id,
          title: goal.title ?? "",
          event: eventName,
          state: goal.state ?? "",
          status: goal.status ?? "",
          roomId: goal.roomId ?? null,
          agentId: goal.agentId ?? null,
          iteration: Number(run?.iteration ?? goal.iteration ?? 0),
          noProgressRounds: Number(goal.noProgressRounds ?? 0),
        },
      },
      origin: { source: "live", chainDepth: 0 },
    };
    const rows = [];
    for (const rule of this.rules.list({ tenantId, enabled: true, triggerType: "goal" })) {
      if (!this.#ruleCanRun(rule)) continue;
      const config = rule.trigger.config ?? {};
      if (!config.events?.includes(eventName)) continue;
      if (config.goalIds?.length && !config.goalIds.includes(goal.id)) continue;
      if (config.agentIds?.length && !config.agentIds.includes(goal.agentId)) continue;
      if (config.roomIds?.length && !config.roomIds.includes(goal.roomId)) continue;
      if (
        !evaluateAutomationConditions(rule.conditions, {
          trigger: event.data,
          rule: { name: rule.name },
        })
      ) {
        continue;
      }
      rows.push(await this.#triggerRule(rule, event, `${rule.id}:${event.id}`));
    }
    return rows.filter(Boolean);
  }

  #ruleCanRun(rule) {
    if (this.canRunRule(rule)) return true;
    try {
      this.rules.update(rule.id, { enabled: false }, { tenantId: rule.tenantId });
      this.audit({
        kind: "automation_owner_invalid",
        tenantId: rule.tenantId,
        ruleId: rule.id,
        by: "system",
      });
    } catch (error) {
      this.log(`[automation] disable invalid owner ${rule.id}: ${error.message}`);
    }
    return false;
  }

  #matchesTaskTrigger(config, eventName, task) {
    if (!config.events?.includes(eventName)) return false;
    if (config.roomIds?.length && !config.roomIds.includes(task.roomId)) return false;
    if (config.goalIds?.length && !config.goalIds.includes(task.goalId)) return false;
    if (config.ownerIds?.length && !config.ownerIds.includes(task.owner)) return false;
    if (config.kinds?.length && !config.kinds.includes(task.kind)) return false;
    if (config.statuses?.length && !config.statuses.includes(task.status)) return false;
    if (config.needsAttention !== null && config.needsAttention !== undefined) {
      if (Boolean(task.needsAttention) !== config.needsAttention) return false;
    }
    return true;
  }

  #latestScheduleSlot(rule, now) {
    const created = Date.parse(rule.createdAt);
    if (!Number.isFinite(created)) return null;
    const lastSlot = this.runs.lastScheduleSlot(rule.id, rule.tenantId);
    if (Number.isInteger(rule.trigger.config.intervalMinutes)) {
      const interval = rule.trigger.config.intervalMinutes * 60_000;
      const steps = Math.floor((now - created) / interval);
      if (steps < 1) return null;
      const slot = created + steps * interval;
      return lastSlot === null || slot > lastSlot ? slot : null;
    }
    const cron = rule.trigger.config.cron;
    if (!cron) return null;
    // Coalesce long downtime: search at most the last 48 hours for the newest
    // due cron slot instead of replaying every historical occurrence.
    let cursor = Math.max(lastSlot ?? created, now - 48 * 60 * 60_000);
    let latest = null;
    for (let guard = 0; guard < 3_000; guard += 1) {
      const next = nextCronAfter(cron, cursor, rule.trigger.config.timezone);
      const at = Date.parse(next ?? "");
      if (!Number.isFinite(at) || at > now) break;
      latest = at;
      cursor = at;
    }
    return latest !== null && (lastSlot === null || latest > lastSlot) ? latest : null;
  }

  #triggerRule(rule, event, dedupeKey, slot = null) {
    return this.#triggerRuleDetailed(rule, event, dedupeKey, { slot }).run;
  }

  #triggerRuleDetailed(rule, event, dedupeKey, { slot = null, dedupeWindowMs = null } = {}) {
    const existing = this.runs.findByDedupe(dedupeKey, {
      tenantId: rule.tenantId,
      withinMs: dedupeWindowMs,
    });
    if (existing) return { run: existing, created: false };
    const now = this.now();
    const recent = this.runs
      .list({ tenantId: rule.tenantId })
      .filter((run) => now - Date.parse(run.createdAt) < 60_000);
    const recentRule = recent.filter((run) => run.ruleId === rule.id);
    let skipReason = null;
    if (recentRule.length >= this.maxPerRulePerMinute) skipReason = "rate_limited_rule";
    else if (recent.length >= this.maxPerTenantPerMinute) skipReason = "rate_limited_tenant";
    else if (
      this.runs
        .list({ tenantId: rule.tenantId, ruleId: rule.id })
        .some((run) => ["queued", "running"].includes(run.status))
    ) {
      skipReason = "rule_busy";
    }
    const id = runId(now);
    const base = {
      id,
      ruleId: rule.id,
      ruleRevision: rule.revision,
      ruleName: rule.name,
      tenantId: rule.tenantId,
      trigger: {
        type: rule.trigger.type,
        sourceEventId: cleanText(event.id, 300),
        occurredAt: nowIso(event.occurredAt ? Date.parse(event.occurredAt) : now),
        summary: cleanText(event.summary, 300),
        slot,
        data: objectValue(event.data),
      },
      status: skipReason ? "skipped" : "queued",
      dedupeKey,
      rootRunId: null,
      parentRunId: cleanText(event.origin?.runId, 200) || null,
      chainDepth: Math.max(0, Math.trunc(Number(event.origin?.chainDepth) || 0)),
      origin: {
        source: event.origin?.source ?? "live",
        ruleId: null,
        runId: null,
        rootRunId: cleanText(event.origin?.rootRunId, 200) || null,
        chainDepth: Math.max(0, Math.trunc(Number(event.origin?.chainDepth) || 0)),
      },
      createdAt: nowIso(now),
      startedAt: skipReason ? nowIso(now) : null,
      finishedAt: skipReason ? nowIso(now) : null,
      errorCode: skipReason,
      errorMessage: skipReason ? "automation run skipped" : null,
      steps: rule.actions.map((action, index) => ({
        index,
        actionType: action.type,
        status: skipReason ? "skipped" : "pending",
        targetSummary: "",
        startedAt: skipReason ? nowIso(now) : null,
        finishedAt: skipReason ? nowIso(now) : null,
        errorCode: skipReason,
      })),
    };
    base.rootRunId = base.origin.rootRunId || id;
    base.origin.rootRunId = base.rootRunId;
    const { run, created } = this.runs.create(base, { dedupeWindowMs });
    if (!created) return { run, created: false };
    if (skipReason) {
      this.#audit("automation_run_skipped", run, { reason: skipReason });
      return { run, created: true };
    }
    this.#audit("automation_triggered", run);
    this.#enqueue(run.id);
    return { run, created: true };
  }

  #enqueue(id) {
    if (!this.queue.includes(id)) this.queue.push(id);
    this.#drain();
  }

  #drain() {
    while (this.active < this.maxConcurrent && this.queue.length) {
      const id = this.queue.shift();
      this.active += 1;
      void this.#execute(id)
        .catch((error) => this.log(`[automation] run ${id} failed: ${error.message}`))
        .finally(() => {
          this.active -= 1;
          if (!this.queue.length && this.active === 0) {
            for (const resolve of this.idleWaiters.splice(0)) resolve();
          }
          this.#drain();
        });
    }
  }

  async #execute(id) {
    let run = this.runs.get(id);
    if (!run || run.status !== "queued") return;
    const now = this.now();
    run = this.runs.update(id, { status: "running", startedAt: nowIso(now) });
    this.#audit("automation_run_started", run);
    const rule = this.rules.get(run.ruleId, { tenantId: run.tenantId });
    if (!rule || !rule.enabled || rule.revision !== run.ruleRevision) {
      this.#finishUnavailable(run, !rule ? "rule_missing" : !rule.enabled ? "rule_disabled" : "rule_changed");
      return;
    }
    if (!this.#ruleCanRun(rule)) {
      this.#finishUnavailable(run, "owner_invalid");
      return;
    }
    const context = { trigger: run.trigger.data, rule: { name: rule.name } };
    for (const step of run.steps) {
      if (step.status !== "pending") continue;
      const action = rule.actions[step.index];
      const started = nowIso(this.now());
      step.startedAt = started;
      if (!action) {
        step.status = "failed";
        step.errorCode = "action_missing";
        step.finishedAt = nowIso(this.now());
        await this.#failRemainingAndFinish(run, step.index);
        return;
      }
      try {
        const result = await this.#executeAction(rule, run, step, action, context);
        step.status = "succeeded";
        step.targetSummary = cleanText(result?.targetSummary, 300);
        step.finishedAt = nowIso(this.now());
        this.runs.update(run.id, run);
      } catch (error) {
        step.status = "failed";
        step.errorCode = cleanText(error.code, 100) || "action_failed";
        step.finishedAt = nowIso(this.now());
        this.#audit("automation_action_failed", run, {
          actionIndex: step.index,
          actionType: step.actionType,
          errorCode: step.errorCode,
        });
        await this.#failRemainingAndFinish(run, step.index);
        return;
      }
    }
    run.status = terminalRunStatus(run);
    run.finishedAt = nowIso(this.now());
    run = this.runs.update(run.id, run);
    this.#audit(run.status === "succeeded" ? "automation_run_finished" : "automation_run_failed", run);
  }

  async #failRemainingAndFinish(run, failedIndex) {
    for (const step of run.steps) {
      if (step.index > failedIndex && step.status === "pending") {
        step.status = "not_run";
        step.finishedAt = nowIso(this.now());
      }
    }
    run.status = terminalRunStatus(run);
    run.finishedAt = nowIso(this.now());
    const finished = this.runs.update(run.id, run);
    this.#audit("automation_run_failed", finished, {
      errorCode: finished.steps[failedIndex]?.errorCode ?? "action_failed",
    });
  }

  #finishUnavailable(run, reason) {
    for (const step of run.steps) {
      if (step.status === "pending") step.status = "not_run";
    }
    run.status = "failed";
    run.finishedAt = nowIso(this.now());
    run.errorCode = reason;
    const finished = this.runs.update(run.id, run);
    this.#audit("automation_run_failed", finished, { reason });
  }

  async #executeAction(rule, run, step, action, context) {
    switch (action.type) {
      case "room.message":
        return this.#executeRoomMessage(rule, run, step, action, context);
      case "task.create":
        return this.#executeTaskCreate(rule, run, step, action, context);
      case "task.dispatch":
        return this.#executeTaskDispatch(rule, run, step, action, context);
      case "agent.wake":
        return this.#executeAgentWake(rule, run, step, action, context);
      case "webhook.post":
        return this.#executeWebhookPost(rule, run, step, action, context);
      default:
        throw Object.assign(new Error(`unsupported action: ${action.type}`), {
          code: "unsupported_action",
        });
    }
  }

  async #executeRoomMessage(rule, run, step, action, context) {
    if (typeof this.sendRoom !== "function" || typeof this.resolveRoom !== "function") {
      throw Object.assign(new Error("room.message adapter unavailable"), {
        code: "adapter_unavailable",
      });
    }
    const room = await this.resolveRoom(rule, action.config.roomId);
    if (!room) {
      throw Object.assign(new Error("target room not found"), { code: "target_not_found" });
    }
    if (room.paused) {
      throw Object.assign(new Error("target room is paused"), { code: "target_paused" });
    }
    const text = renderAutomationTemplate(action.config.textTemplate, context);
    if (!text.trim() || text.length > 8192) {
      throw Object.assign(new Error("rendered message is empty or too long"), {
        code: "template_output_invalid",
      });
    }
    let mentions = [...(action.config.mentions ?? [])];
    if (typeof this.resolveMentions === "function") {
      mentions = await this.resolveMentions(text, room, mentions);
    }
    if (!Array.isArray(mentions)) {
      throw Object.assign(new Error("mention resolver returned invalid data"), {
        code: "unresolved_mention",
      });
    }
    const payload = {
      text,
      mentions: [...new Set(mentions)],
      intent: "chat",
      txnId: `automation-${run.id}-${step.index}`,
      automation: {
        id: rule.id,
        runId: run.id,
        rootRunId: run.rootRunId,
        chainDepth: run.chainDepth,
      },
    };
    if (action.config.threadId) payload.threadId = action.config.threadId;
    await this.sendRoom(room.id, payload, { rule, run, step });
    return { targetSummary: `room:${room.id}` };
  }

  async #executeTaskCreate(rule, run, step, action, context) {
    if (typeof this.createTask !== "function") {
      throw Object.assign(new Error("task.create adapter unavailable"), {
        code: "adapter_unavailable",
      });
    }
    const config = action.config;
    const title = renderAutomationTemplate(config.titleTemplate, context).trim();
    if (!title || title.length > 200) {
      throw Object.assign(new Error("rendered task title is empty or too long"), {
        code: "template_output_invalid",
      });
    }
    const description = config.descriptionTemplate
      ? renderAutomationTemplate(config.descriptionTemplate, context)
      : "";
    const acceptance = config.acceptanceTemplate
      ? renderAutomationTemplate(config.acceptanceTemplate, context)
      : "";
    if (description.length > 8000 || acceptance.length > 2000) {
      throw Object.assign(new Error("rendered task fields are too long"), {
        code: "template_output_invalid",
      });
    }
    const dueText = config.dueAtTemplate
      ? renderAutomationTemplate(config.dueAtTemplate, context).trim()
      : "";
    let dueAt = null;
    if (dueText) {
      const parsed = Date.parse(dueText);
      if (!Number.isFinite(parsed)) {
        throw Object.assign(new Error("rendered task dueAt is invalid"), {
          code: "template_output_invalid",
        });
      }
      dueAt = new Date(parsed).toISOString();
    }
    const result = await this.createTask(rule, run, step, {
      title,
      description,
      acceptance,
      roomId: config.roomId,
      owner: config.ownerId,
      goalId: config.goalId,
      priority: config.priority,
      dueAt,
      dispatchNow: config.dispatchNow,
      automation: this.#effectAutomation(rule, run, step),
    });
    if (!result?.taskId) {
      throw Object.assign(new Error("task.create returned no task"), {
        code: "task_create_failed",
      });
    }
    return { targetSummary: `task:${result.taskId}` };
  }

  async #executeTaskDispatch(rule, run, step, action, context) {
    if (typeof this.dispatchTask !== "function") {
      throw Object.assign(new Error("task.dispatch adapter unavailable"), {
        code: "adapter_unavailable",
      });
    }
    const taskId = String(
      action.config.taskId ?? (run.trigger.type === "task" ? run.trigger.data?.task?.id : "") ?? "",
    ).trim();
    if (!taskId) {
      throw Object.assign(new Error("task.dispatch taskId required"), {
        code: "target_required",
      });
    }
    const result = await this.dispatchTask(rule, run, step, {
      taskId,
      agentId: action.config.agentId,
      context,
      automation: this.#effectAutomation(rule, run, step),
    });
    return {
      targetSummary: `task:${taskId}${result?.status ? `:${result.status}` : ""}`,
    };
  }

  async #executeAgentWake(rule, run, step, action, context) {
    if (typeof this.wakeAgent !== "function") {
      throw Object.assign(new Error("agent.wake adapter unavailable"), {
        code: "adapter_unavailable",
      });
    }
    const prompt = action.config.promptTemplate
      ? renderAutomationTemplate(action.config.promptTemplate, context)
      : `[automation] 仅你可见的内部提示（sender=system 不是房间成员，不要 @system）。规则「${rule.name}」触发，请根据上下文处理。`;
    if (!prompt.trim() || prompt.length > 4096) {
      throw Object.assign(new Error("rendered wake prompt is empty or too long"), {
        code: "template_output_invalid",
      });
    }
    await this.wakeAgent(rule, run, step, {
      agentId: action.config.agentId,
      roomId: action.config.roomId,
      threadId: action.config.threadId ?? "main",
      prompt,
      automation: {
        id: rule.id,
        ruleId: rule.id,
        runId: run.id,
        parentRunId: run.id,
        rootRunId: run.rootRunId,
        actionIndex: step.index,
        chainDepth: run.chainDepth,
      },
    });
    return {
      targetSummary: `agent:${action.config.agentId}@room:${action.config.roomId}`,
    };
  }

  async #executeWebhookPost(rule, run, step, action, context) {
    if (typeof this.postWebhook !== "function") {
      throw Object.assign(new Error("webhook.post adapter unavailable"), {
        code: "adapter_unavailable",
      });
    }
    const sensitivePaths = new Set([
      "trigger.task.title",
      "trigger.task.description",
      "trigger.message.text",
      "trigger.attachment.filename",
    ]);
    const denyPath = action.config.allowSensitivePayload ? null : (path) => sensitivePaths.has(path);
    const url = renderAutomationTemplate(action.config.urlTemplate, context, {
      denyPath,
    }).trim();
    const bodyText = renderAutomationTemplate(action.config.bodyTemplate ?? "{}", context, { denyPath });
    if (!url || url.length > 2048 || bodyText.length > 65_536) {
      throw Object.assign(new Error("rendered webhook request is empty or too long"), {
        code: "template_output_invalid",
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw Object.assign(new Error("rendered webhook body is not valid JSON"), {
        code: "template_output_invalid",
      });
    }
    const result = await this.postWebhook(rule, run, step, {
      url,
      body: JSON.stringify(parsed),
      allowSensitivePayload: action.config.allowSensitivePayload,
    });
    if (!result?.ok) {
      throw Object.assign(new Error(`webhook returned HTTP ${result?.status ?? 0}`), {
        code: `webhook_status_${result?.status ?? 0}`,
      });
    }
    return {
      targetSummary: `webhook:${result?.targetSummary ?? "sent"}`,
    };
  }

  #effectAutomation(rule, run, step) {
    return {
      id: rule.id,
      ruleId: rule.id,
      runId: run.id,
      parentRunId: run.id,
      rootRunId: run.rootRunId,
      actionIndex: step.index,
      chainDepth: Math.max(0, Number(run.chainDepth) || 0) + 1,
    };
  }

  #audit(kind, run, extra = {}) {
    this.audit({
      kind,
      tenantId: run.tenantId,
      ruleId: run.ruleId,
      runId: run.id,
      triggerType: run.trigger.type,
      status: run.status,
      ...extra,
    });
  }
}
