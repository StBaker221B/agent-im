// Persistent Goals ledger. Goals describe outcomes; tasks remain the execution
// ledger. Progress is always derived from linked tasks and is never persisted.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";

export const GOAL_STATUSES = ["active", "paused", "done", "abandoned"];
const STATUS_SET = new Set(GOAL_STATUSES);
const TERMINAL_TASK_STATUSES = new Set(["done", "cancelled"]);

function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

function cleanText(value, max) {
  return String(value ?? "")
    .trim()
    .slice(0, max);
}

function normalizeOptionalId(value) {
  if (value === null || value === undefined || value === "") return null;
  return String(value).trim().slice(0, 200) || null;
}

function normalizeDueAt(value) {
  if (value === null || value === undefined || value === "") return null;
  const time = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time)) throw new Error("bad goal dueAt");
  return new Date(time).toISOString();
}

function normalizePriority(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(-1000, Math.min(1000, Math.trunc(number)));
}

function normalizeTaskIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => cleanText(item, 200)).filter(Boolean))].slice(0, 500);
}

function normalizeCheckpoints(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => ({
      ts: normalizeDueAt(item?.ts) ?? nowIso(),
      by: normalizeOptionalId(item?.by),
      text: cleanText(item?.text, 4000),
    }))
    .filter((item) => item.text)
    .slice(-500);
}

const LOOP_VERIFIERS = new Set(["self", "owner"]);
const GOAL_LOOP_STATES = new Set([
  "idle",
  "planning",
  "executing",
  "verifying",
  "waiting_human",
  "paused",
  "blocked",
  "done",
  "failed",
]);

export function normalizeGoalLoop(raw = {}) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const int = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(n)));
  };
  return {
    enabled: input.enabled === true,
    maxIterations: int(input.maxIterations, 6, 1, 100),
    maxDurationMs: int(input.maxDurationMs, 30 * 60_000, 10_000, 24 * 60 * 60_000),
    maxTokens: int(input.maxTokens, 100_000, 1000, 10_000_000),
    minIntervalMs: int(input.minIntervalMs, 2000, 500, 60 * 60_000),
    maxIntervalMs: int(input.maxIntervalMs, 120_000, 500, 24 * 60 * 60_000),
    maxNoProgressRounds: int(input.maxNoProgressRounds, 2, 1, 20),
    requireVerification: input.requireVerification !== false,
    verifier: LOOP_VERIFIERS.has(input.verifier) ? input.verifier : "self",
  };
}

function normalizeGoalState(value, status) {
  if (GOAL_LOOP_STATES.has(value)) return value;
  if (status === "done") return "done";
  if (status === "paused") return "paused";
  if (status === "abandoned") return "failed";
  return "idle";
}

function normalizeTimeOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const t = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function normalizeGoal(goal) {
  return {
    id: cleanText(goal.id, 200),
    tenantId: cleanText(goal.tenantId, 200) || "default",
    title: cleanText(goal.title, 200),
    description: String(goal.description ?? "").slice(0, 8000),
    acceptance: cleanText(goal.acceptance, 2000),
    ownerId: normalizeOptionalId(goal.ownerId),
    status: STATUS_SET.has(goal.status) ? goal.status : "active",
    roomId: normalizeOptionalId(goal.roomId),
    priority: normalizePriority(goal.priority),
    dueAt: normalizeDueAt(goal.dueAt),
    createdBy: normalizeOptionalId(goal.createdBy),
    taskIds: normalizeTaskIds(goal.taskIds),
    checkpoints: normalizeCheckpoints(goal.checkpoints),
    needsAttention: goal.needsAttention === true,
    lastActivityAt: normalizeDueAt(goal.lastActivityAt) ?? nowIso(),
    scope: goal.scope === "room" ? "room" : "agent",
    agentId: normalizeOptionalId(goal.agentId),
    loop: normalizeGoalLoop(goal.loop),
    state: normalizeGoalState(goal.state, STATUS_SET.has(goal.status) ? goal.status : "active"),
    iteration: Math.max(0, Math.trunc(Number(goal.iteration) || 0)),
    nextWakeAt: normalizeTimeOrNull(goal.nextWakeAt),
    lastIterationAt: normalizeTimeOrNull(goal.lastIterationAt),
    lastProgressAt: normalizeTimeOrNull(goal.lastProgressAt),
    noProgressRounds: Math.max(0, Math.trunc(Number(goal.noProgressRounds) || 0)),
    stallReason: cleanText(goal.stallReason, 500) || null,
    stopReason: cleanText(goal.stopReason, 200) || null,
    lastCheckpoint: cleanText(goal.lastCheckpoint, 4000) || null,
    lastEvidence: normalizeTaskIds(goal.lastEvidence).slice(0, 50),
    createdAt: normalizeDueAt(goal.createdAt) ?? nowIso(),
    updatedAt: normalizeDueAt(goal.updatedAt) ?? nowIso(),
  };
}

export function goalTasksFor(goal, tasks = []) {
  const linked = new Set(goal?.taskIds ?? []);
  for (const task of tasks) {
    if (task?.goalId === goal?.id) linked.add(task.id);
  }
  // Compatibility for callers that list root tasks in taskIds: include their
  // unowned descendants without pulling in a subtree assigned elsewhere.
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const task of tasks) {
      if (!task?.parentId || !linked.has(task.parentId) || linked.has(task.id)) continue;
      if (task.goalId && task.goalId !== goal.id) continue;
      linked.add(task.id);
      expanded = true;
    }
  }
  return tasks.filter((task) => linked.has(task.id));
}

export function goalProgress(goal, tasks = []) {
  const linked = goalTasksFor(goal, tasks);
  const count = (status) => linked.filter((task) => task.status === status).length;
  const cancelled = count("cancelled");
  const total = linked.length - cancelled;
  const done = count("done");
  return {
    total,
    done,
    active: linked.filter((task) => ["active", "awaiting"].includes(task.status)).length,
    pending: count("pending"),
    failed: count("failed"),
    blocked: count("blocked"),
    cancelled,
    ratio: total > 0 ? done / total : 0,
  };
}

export function goalAttentionReason(goal, now = Date.now(), stallMs = 24 * 60 * 60_000) {
  if (!goal || goal.status !== "active" || goal.needsAttention) return null;
  const current = Number(now) || Date.now();
  const created = Date.parse(goal.createdAt ?? "");
  const last = Date.parse(goal.lastActivityAt ?? goal.createdAt ?? "");
  const due = goal.dueAt ? Date.parse(goal.dueAt) : Number.NaN;
  const hasRecordedActivity = Number.isFinite(last) && (Number.isFinite(created) ? last > created : true);
  if (Number.isFinite(due) && due <= current && (!hasRecordedActivity || last < due)) return "due";
  if (Number.isFinite(last) && current - last >= Math.max(60_000, Number(stallMs) || 0)) {
    return "stalled";
  }
  return null;
}

export class GoalStore {
  constructor(path, { now = Date.now, onChange = null } = {}) {
    this.path = path;
    this.now = now;
    this.onChange = typeof onChange === "function" ? onChange : null;
    this.goals = [];
    mkdirSync(dirname(path), { recursive: true });
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        const backup = `${path}.corrupt-${Date.now()}`;
        try {
          renameSync(path, backup);
        } catch {
          // Preserve the original error below.
        }
        throw new Error(`invalid goal store: ${path}`, { cause: error });
      }
      this.save();
      return;
    }
    if (!raw || !Array.isArray(raw.goals)) {
      const backup = `${path}.corrupt-${Date.now()}`;
      try {
        renameSync(path, backup);
      } catch {
        // Preserve the validation error below.
      }
      throw new Error(`invalid goal store: ${path}`);
    }
    this.goals = raw.goals.map(normalizeGoal);
    this.save();
  }

  save() {
    writeFileAtomic(this.path, `${JSON.stringify({ version: 1, goals: this.goals }, null, 2)}\n`);
  }

  list({ tenantId = null, status = null, ownerId = null, shouldInclude = null } = {}) {
    return this.goals
      .filter((goal) => (tenantId ? goal.tenantId === tenantId : true))
      .filter((goal) => (status ? goal.status === status : true))
      .filter((goal) => (ownerId ? goal.ownerId === ownerId : true))
      .filter((goal) => (shouldInclude ? shouldInclude(goal) : true))
      .sort(
        (left, right) =>
          Number(right.status === "active") - Number(left.status === "active") ||
          Number(right.priority) - Number(left.priority) ||
          String(right.updatedAt).localeCompare(String(left.updatedAt)),
      );
  }

  get(id) {
    return this.goals.find((goal) => goal.id === id) ?? null;
  }

  create(input = {}) {
    const title = cleanText(input.title, 200);
    if (!title) throw new Error("goal title required");
    const now = nowIso(this.now());
    const goal = normalizeGoal({
      ...input,
      id: `goal-${this.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      title,
      status: input.status,
      createdBy: input.createdBy ?? input.ownerId ?? null,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      checkpoints: input.checkpoints ?? [],
    });
    this.goals.push(goal);
    this.save();
    this.onChange?.(goal, "create");
    return goal;
  }

  update(id, patch = {}) {
    const goal = this.get(id);
    if (!goal) return null;
    if (patch.title !== undefined) {
      const title = cleanText(patch.title, 200);
      if (!title) throw new Error("goal title required");
      goal.title = title;
    }
    if (patch.description !== undefined) goal.description = String(patch.description).slice(0, 8000);
    if (patch.acceptance !== undefined) goal.acceptance = cleanText(patch.acceptance, 2000);
    if (patch.ownerId !== undefined) goal.ownerId = normalizeOptionalId(patch.ownerId);
    if (patch.status !== undefined) {
      if (!STATUS_SET.has(patch.status)) throw new Error("bad goal status");
      goal.status = patch.status;
    }
    if (patch.roomId !== undefined) goal.roomId = normalizeOptionalId(patch.roomId);
    if (patch.priority !== undefined) goal.priority = normalizePriority(patch.priority);
    if (patch.dueAt !== undefined) goal.dueAt = normalizeDueAt(patch.dueAt);
    if (patch.taskIds !== undefined) goal.taskIds = normalizeTaskIds(patch.taskIds);
    if (patch.needsAttention !== undefined) {
      goal.needsAttention = patch.needsAttention === true;
      if (!goal.needsAttention) goal.lastActivityAt = nowIso(this.now());
    }
    if (patch.scope !== undefined) goal.scope = patch.scope === "room" ? "room" : "agent";
    if (patch.agentId !== undefined) goal.agentId = normalizeOptionalId(patch.agentId);
    if (patch.loop !== undefined) goal.loop = normalizeGoalLoop({ ...goal.loop, ...(patch.loop ?? {}) });
    if (patch.state !== undefined) goal.state = normalizeGoalState(patch.state, goal.status);
    if (patch.iteration !== undefined) goal.iteration = Math.max(0, Math.trunc(Number(patch.iteration) || 0));
    if (patch.nextWakeAt !== undefined) goal.nextWakeAt = normalizeTimeOrNull(patch.nextWakeAt);
    if (patch.lastIterationAt !== undefined)
      goal.lastIterationAt = normalizeTimeOrNull(patch.lastIterationAt);
    if (patch.lastProgressAt !== undefined) goal.lastProgressAt = normalizeTimeOrNull(patch.lastProgressAt);
    if (patch.noProgressRounds !== undefined)
      goal.noProgressRounds = Math.max(0, Math.trunc(Number(patch.noProgressRounds) || 0));
    if (patch.stallReason !== undefined) goal.stallReason = cleanText(patch.stallReason, 500) || null;
    if (patch.stopReason !== undefined) goal.stopReason = cleanText(patch.stopReason, 200) || null;
    if (patch.lastCheckpoint !== undefined)
      goal.lastCheckpoint = cleanText(patch.lastCheckpoint, 4000) || null;
    if (patch.lastEvidence !== undefined)
      goal.lastEvidence = normalizeTaskIds(patch.lastEvidence).slice(0, 50);
    goal.updatedAt = nowIso(this.now());
    this.save();
    this.onChange?.(goal, "update");
    return goal;
  }

  addCheckpoint(id, text, by = null) {
    const goal = this.get(id);
    if (!goal) return null;
    const clean = cleanText(text, 4000);
    if (!clean) throw new Error("checkpoint text required");
    goal.checkpoints.push({ ts: nowIso(this.now()), by: normalizeOptionalId(by), text: clean });
    goal.checkpoints = goal.checkpoints.slice(-500);
    goal.lastActivityAt = nowIso(this.now());
    goal.updatedAt = goal.lastActivityAt;
    this.save();
    this.onChange?.(goal, "checkpoint");
    return goal;
  }

  noteTaskActivity(id, tasks = [], { needsAttention = false } = {}) {
    const goal = this.get(id);
    if (!goal) return null;
    const taskAttention = goalTasksFor(goal, tasks).some(
      (task) => !TERMINAL_TASK_STATUSES.has(task.status) && (task.status === "failed" || task.needsAttention),
    );
    const now = nowIso(this.now());
    goal.lastActivityAt = now;
    goal.updatedAt = now;
    goal.needsAttention = Boolean(needsAttention || taskAttention);
    this.save();
    return goal;
  }

  remove(id) {
    const index = this.goals.findIndex((goal) => goal.id === id);
    if (index < 0) return false;
    const [removed] = this.goals.splice(index, 1);
    this.save();
    this.onChange?.(removed, "remove");
    return true;
  }
}
