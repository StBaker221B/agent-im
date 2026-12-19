// Persistent task ledger for long-running work.
//
// Tasks survive app restarts. The scheduler dispatches a due task once by
// sending a human message into its room; it does not own the agent turn.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../engine/src/atomic-write.mjs";
import { TASK_MAX_DEPTH } from "./task-graph.mjs";

export const TASK_STATUSES = ["pending", "active", "awaiting", "blocked", "failed", "done", "cancelled"];
const STATUS_SET = new Set(TASK_STATUSES);

/** "bound" | "missing" (roomId set but the room is gone) | "unbound". */
export function roomStateForTask(task, room) {
  if (!task?.roomId) return "unbound";
  return room ? "bound" : "missing";
}

function nowIso() {
  return new Date().toISOString();
}

function bumpRevision(task) {
  task.revision = Math.max(0, Math.trunc(Number(task.revision) || 0)) + 1;
  return task.revision;
}

function normalizeDueAt(value) {
  if (value === null || value === undefined || value === "") return null;
  const time = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time)) throw new Error("bad dueAt");
  return new Date(time).toISOString();
}

function normalizeInterval(value) {
  if (value === null || value === undefined || value === "") return 0;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 10_080) throw new Error("bad intervalMinutes");
  return minutes;
}

function normalizeDependsOn(value) {
  if (value === null || value === undefined || value === "") return [];
  if (!Array.isArray(value)) throw new Error("dependsOn must be an array");
  return [...new Set(value.map((id) => String(id).trim()).filter(Boolean))].slice(0, 20);
}

function normalizeAssignee(value) {
  if (value === null || value === undefined) return null;
  const id = typeof value === "string" ? value.trim() : "";
  if (!id) throw new Error("assignee must be a non-empty string or null");
  return id;
}

function normalizeWorkspaceId(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Error("workspaceId must be a string or null");
  const id = value.trim();
  return id ? id.slice(0, 200) : null;
}

function normalizeWorkspaceMode(value) {
  if (value === null || value === undefined || value === "") return "rw";
  const mode = String(value).trim().toLowerCase();
  if (mode !== "rw" && mode !== "ro") throw new Error('workspaceMode must be "rw" or "ro"');
  return mode;
}

function normalizeClaimEpoch(value) {
  const epoch = Number(value);
  if (!Number.isInteger(epoch) || epoch < 0) throw new Error("bad claimEpoch");
  return epoch;
}

function recurringWithoutWorkspace(intervalMinutes, cron, workspaceId) {
  if (workspaceId && (intervalMinutes > 0 || cron)) {
    throw new Error("recurring tasks cannot bind a workspace");
  }
}

function normalizeClaim(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("claim must be an object or null");
  const agentId = typeof value.agentId === "string" ? value.agentId.trim() : "";
  if (!agentId) throw new Error("claim.agentId must be a non-empty string");
  if (typeof value.leaseUntil !== "number" || !Number.isFinite(value.leaseUntil)) {
    throw new Error("claim.leaseUntil must be a number");
  }
  if (value.claimedAt !== undefined && typeof value.claimedAt !== "string") {
    throw new Error("claim.claimedAt must be an ISO timestamp");
  }
  return {
    agentId,
    claimedAt: value.claimedAt ?? nowIso(),
    leaseUntil: value.leaseUntil,
    workspaceId: normalizeWorkspaceId(value.workspaceId),
    mode: normalizeWorkspaceMode(value.mode),
    epoch: normalizeClaimEpoch(value.epoch ?? 0),
  };
}

export const TASK_KINDS = ["task", "group", "verify"];
const TASK_KIND_SET = new Set(TASK_KINDS);
const TASK_MAX_ARTIFACTS = 50;
const TASK_MAX_ACCEPTANCE = 2000;

function normalizeParentId(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Error("parentId must be a string or null");
  const id = value.trim();
  return id ? id.slice(0, 200) : null;
}

function normalizeGoalId(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Error("goalId must be a string or null");
  const id = value.trim();
  return id ? id.slice(0, 200) : null;
}

function normalizeTaskOrigin(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value) || value.kind !== "automation") {
    throw new Error("bad task origin");
  }
  const clean = (entry, max = 200) => {
    const text = String(entry ?? "").trim();
    return text ? text.slice(0, max) : null;
  };
  const chainDepth = Math.max(0, Math.trunc(Number(value.chainDepth) || 0));
  const actionIndex =
    value.actionIndex === null || value.actionIndex === undefined
      ? null
      : Math.max(0, Math.trunc(Number(value.actionIndex) || 0));
  return {
    kind: "automation",
    ruleId: clean(value.ruleId),
    runId: clean(value.runId),
    rootRunId: clean(value.rootRunId ?? value.runId),
    actionIndex,
    chainDepth,
    createdAt: normalizeIso(value.createdAt, "origin.createdAt") ?? nowIso(),
  };
}

function normalizeDepth(value) {
  if (value === null || value === undefined || value === "") return 0;
  const depth = Number(value);
  if (!Number.isInteger(depth) || depth < 0 || depth > TASK_MAX_DEPTH) throw new Error("bad depth");
  return depth;
}

function normalizeAcceptance(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const text = value.trim().slice(0, TASK_MAX_ACCEPTANCE);
    return text ? { text } : null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("acceptance must be a string, object, or null");
  }
  const text = String(value.text ?? "")
    .trim()
    .slice(0, TASK_MAX_ACCEPTANCE);
  if (!text) throw new Error("acceptance.text required");
  const acceptance = { text };
  if (value.requireArtifact === true || value.requireArtifact === "true") {
    acceptance.requireArtifact = true;
  }
  if (value.verifier !== null && value.verifier !== undefined) {
    const verifier = typeof value.verifier === "string" ? value.verifier.trim() : "";
    if (!verifier) throw new Error("acceptance.verifier must be a non-empty string");
    acceptance.verifier = verifier.slice(0, 200);
  }
  return acceptance;
}

function normalizeArtifactIds(value) {
  if (value === null || value === undefined || value === "") return [];
  if (!Array.isArray(value)) throw new Error("artifactIds must be an array");
  const ids = value.map((id) => {
    if (typeof id !== "string") throw new Error("artifactIds must be strings");
    return id.trim();
  });
  return [...new Set(ids.filter(Boolean))].slice(0, TASK_MAX_ARTIFACTS);
}

function normalizeTaskKind(value) {
  if (value === null || value === undefined || value === "") return "task";
  const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
  // "work" is the marker/planner legacy alias for a normal task.
  if (kind === "work") return "task";
  if (!TASK_KIND_SET.has(kind)) throw new Error("bad kind");
  return kind;
}

function normalizeRoomProvisioned(value) {
  // Strict on purpose: Boolean("false") is true and would let archive logic
  // treat a shared room as task-provisioned.
  return value === true || value === "true";
}

const TASK_MAX_DECOMPOSITION_KEYS = 100;
const TASK_MAX_VERIFICATION_FAILURES = 1000;
const TASK_MAX_VERIFICATION_HISTORY = 50;

function normalizeDecompositionKeys(value) {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("decompositionKeys must be an object");
  }
  const keys = {};
  for (const [rawKey, rawIds] of Object.entries(value)) {
    const key = String(rawKey).trim().slice(0, 200);
    if (!key) continue;
    if (!Array.isArray(rawIds)) throw new Error("decompositionKeys values must be arrays");
    const ids = rawIds
      .map((id) => {
        if (typeof id !== "string") throw new Error("decompositionKeys ids must be strings");
        return id.trim();
      })
      .filter(Boolean);
    keys[key] = [...new Set(ids)].slice(0, 20);
  }
  const entries = Object.entries(keys);
  if (entries.length > TASK_MAX_DECOMPOSITION_KEYS) {
    return Object.fromEntries(entries.slice(-TASK_MAX_DECOMPOSITION_KEYS));
  }
  return keys;
}

function normalizeVerificationFailures(value) {
  if (value === null || value === undefined || value === "") return 0;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 0 || count > TASK_MAX_VERIFICATION_FAILURES) {
    throw new Error("bad verificationFailures");
  }
  return count;
}

function normalizeVerificationHistory(value) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("verificationHistory must be an array");
  const history = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("verificationHistory entries must be objects");
    }
    history.push({ ...entry });
  }
  return history.slice(-TASK_MAX_VERIFICATION_HISTORY);
}

function parentDepthOf(parent) {
  const depth = Number(parent?.depth);
  return Number.isInteger(depth) && depth >= 0 ? depth : 0;
}

function parentRefOf(task) {
  return typeof task?.parentId === "string" ? task.parentId.trim() : "";
}

function normalizeIso(value, field) {
  if (value === null || value === undefined || value === "") return null;
  const time = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time)) throw new Error(`bad ${field}`);
  return new Date(time).toISOString();
}

function normalizeVerifiedBy(value) {
  if (value === null || value === undefined) return null;
  const id = typeof value === "string" ? value.trim() : "";
  if (!id) throw new Error("verifiedBy must be a non-empty string or null");
  return id.slice(0, 200);
}

function normalizeVerification(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("verification must be an object or null");
  }
  return { ...value };
}

function normalizeCount(value, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error("bad count");
  return n;
}

function parseCronField(field, min, max, { weekday = false } = {}) {
  const values = new Set();
  let wildcard = field === "*";
  for (const part of String(field).split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step <= 0) throw new Error("bad cron step");
    let start;
    let end;
    if (range === "*") {
      start = min;
      end = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-").map(Number);
      start = a;
      end = b;
    } else {
      start = Number(range);
      end = start;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start < min || end > max) {
      throw new Error("bad cron range");
    }
    for (let value = start; value <= end; value += step) {
      values.add(weekday && value === 7 ? 0 : value);
    }
  }
  if (!values.size) throw new Error("bad cron field");
  return { values, wildcard };
}

const TZ_FORMATTERS = new Map();

export function normalizeTimezone(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
  } catch {
    throw new Error("bad timezone");
  }
  return raw;
}

function zoneFormatter(timeZone) {
  let formatter = TZ_FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    TZ_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

function zonedParts(ms, formatter) {
  const out = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = part.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
  };
}

/** Convert a wall-clock time in an IANA zone to UTC; null for gaps/nonexistent times. */
function zonedWallToUtc(year, month, day, hour, minute, formatter) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall;
  for (let i = 0; i < 3; i += 1) {
    const parts = zonedParts(guess, formatter);
    const observed = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    const next = wall - (observed - guess);
    if (next === guess) break;
    guess = next;
  }
  const check = zonedParts(guess, formatter);
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute
  ) {
    return null;
  }
  return guess;
}

function nextCronInZone(expression, from, timeZone) {
  const fields = String(expression ?? "")
    .trim()
    .split(/\s+/);
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const month = parseCronField(fields[3], 1, 12);
  const dow = parseCronField(fields[4], 0, 7, { weekday: true });
  const formatter = zoneFormatter(timeZone);
  const start = zonedParts(from, formatter);
  const hours = [...hour.values].sort((a, b) => a - b);
  const minutes = [...minute.values].sort((a, b) => a - b);
  // Ordinary cron is not bottlenecked by 366 days; wildcard-heavy expressions
  // still only examine the first matching day, not every absolute minute.
  for (let offset = 0; offset <= 366; offset += 1) {
    const calendar = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const year = calendar.getUTCFullYear();
    const monthValue = calendar.getUTCMonth() + 1;
    const day = calendar.getUTCDate();
    if (!month.values.has(monthValue)) continue;
    const domOk = dom.values.has(day);
    const dowOk = dow.values.has(calendar.getUTCDay());
    const dayOk =
      dom.wildcard && dow.wildcard ? true : dom.wildcard ? dowOk : dow.wildcard ? domOk : domOk || dowOk;
    if (!dayOk) continue;
    for (const hourValue of hours) {
      for (const minuteValue of minutes) {
        const utc = zonedWallToUtc(year, monthValue, day, hourValue, minuteValue, formatter);
        if (utc !== null && utc > from) return new Date(utc).toISOString();
      }
    }
  }
  return null;
}

/** Next occurrence of a standard 5-field cron expression (local or IANA zone). */
export function nextCronAfter(expression, from = Date.now(), timeZone = null) {
  const fields = String(expression ?? "")
    .trim()
    .split(/\s+/);
  if (fields.length !== 5) throw new Error("cron needs 5 fields");
  if (timeZone) return nextCronInZone(expression, from, timeZone);
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const month = parseCronField(fields[3], 1, 12);
  const dow = parseCronField(fields[4], 0, 7, { weekday: true });
  const start = new Date(from);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const limit = 366 * 24 * 60;
  for (let i = 0; i < limit; i += 1) {
    const date = new Date(start.getTime() + i * 60_000);
    const domOk = dom.values.has(date.getDate());
    const dowOk = dow.values.has(date.getDay());
    const dayOk =
      dom.wildcard && dow.wildcard ? true : dom.wildcard ? dowOk : dow.wildcard ? domOk : domOk || dowOk;
    if (
      dayOk &&
      month.values.has(date.getMonth() + 1) &&
      hour.values.has(date.getHours()) &&
      minute.values.has(date.getMinutes())
    ) {
      return date.toISOString();
    }
  }
  return null;
}

function normalizeCron(value, timeZone = null) {
  if (value === null || value === undefined || value === "") return null;
  const expression = String(value).trim();
  const next = nextCronAfter(expression, Date.now(), timeZone);
  if (!next) throw new Error("cron never matches");
  return expression;
}

export class TaskStore {
  constructor(path, { maxTerminalTasks = 5000, onChange = null } = {}) {
    this.path = path;
    this.maxTerminalTasks = Math.max(0, Number(maxTerminalTasks) || 0);
    this.onChange = typeof onChange === "function" ? onChange : null;
    this.tasks = [];
    mkdirSync(dirname(path), { recursive: true });
    let raw;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      // First run: create an empty ledger. A file that exists but cannot be
      // read or parsed is fatal; never replace it with empty state.
      if (error.code !== "ENOENT") throw new Error(`invalid task store: ${path}`, { cause: error });
      this.save();
      return;
    }
    if (!raw || !Array.isArray(raw.tasks)) throw new Error(`invalid task store: ${path}`);
    this.tasks = raw.tasks;
    let migrated = false;
    for (const task of this.tasks) {
      if (task.maxRetries === undefined) {
        task.maxRetries = 2;
        migrated = true;
      }
      if (task.retryCount === undefined) {
        task.retryCount = 0;
        migrated = true;
      }
      if (task.retryBackoffMinutes === undefined) {
        task.retryBackoffMinutes = 5;
        migrated = true;
      }
      if (task.needsAttention === undefined) {
        task.needsAttention = false;
        migrated = true;
      }
      if (task.blockedReason === undefined) {
        task.blockedReason = null;
        migrated = true;
      }
      if (!Array.isArray(task.dependsOn)) {
        task.dependsOn = [];
        migrated = true;
      }
      if (task.timezone === undefined) {
        task.timezone = null;
        migrated = true;
      }
      if (task.assignee === undefined) {
        task.assignee = null;
        migrated = true;
      }
      if (task.claim === undefined) {
        task.claim = null;
        migrated = true;
      }
      if (task.workspaceId === undefined) {
        task.workspaceId = null;
        migrated = true;
      }
      if (!Number.isInteger(task.revision) || task.revision < 0) {
        task.revision = 0;
        migrated = true;
      }
      if (task.origin === undefined) {
        task.origin = null;
        migrated = true;
      }
      if (task.workspaceMode === undefined) {
        task.workspaceMode = "rw";
        migrated = true;
      }
      if (!Number.isInteger(task.claimEpoch) || task.claimEpoch < 0) {
        task.claimEpoch = 0;
        migrated = true;
      }
      if (task.claim) {
        if (task.claim.workspaceId === undefined) {
          task.claim.workspaceId = null;
          migrated = true;
        }
        if (task.claim.mode === undefined) {
          task.claim.mode = "rw";
          migrated = true;
        }
        if (task.claim.epoch === undefined) {
          task.claim.epoch = 0;
          migrated = true;
        }
      }
      if (task.parentId === undefined) {
        task.parentId = null;
        migrated = true;
      }
      if (task.goalId === undefined) {
        task.goalId = null;
        migrated = true;
      }
      if (task.depth === undefined) {
        task.depth = 0;
        migrated = true;
      }
      if (task.acceptance === undefined) {
        task.acceptance = null;
        migrated = true;
      }
      if (!Array.isArray(task.artifactIds)) {
        task.artifactIds = [];
        migrated = true;
      }
      if (task.kind === undefined) {
        task.kind = "task";
        migrated = true;
      }
      if (task.verifiedAt === undefined) {
        task.verifiedAt = null;
        migrated = true;
      }
      if (task.verifiedBy === undefined) {
        task.verifiedBy = null;
        migrated = true;
      }
      if (task.verification === undefined) {
        task.verification = null;
        migrated = true;
      }
      if (task.archivedAt === undefined) {
        task.archivedAt = null;
        migrated = true;
      }
      if (task.roomProvisioned === undefined) {
        task.roomProvisioned = false;
        migrated = true;
      }
      if (task.decompositionKeys === undefined) {
        task.decompositionKeys = {};
        migrated = true;
      }
      if (task.verificationFailures === undefined) {
        task.verificationFailures = 0;
        migrated = true;
      }
      if (!Array.isArray(task.verificationHistory)) {
        task.verificationHistory = [];
        migrated = true;
      }
      if (task.verificationFailed === undefined) {
        task.verificationFailed = false;
        migrated = true;
      }
    }
    if (migrated) this.save();
  }

  addQuestion(id, text, agentId = null) {
    const task = this.get(id);
    if (!task) return null;
    const clean = String(text ?? "")
      .trim()
      .slice(0, 2000);
    if (!clean) return task;
    task.questions = Array.isArray(task.questions) ? task.questions : [];
    if (!task.questions.some((item) => item.text === clean)) {
      task.questions.push({ text: clean, agentId, at: new Date().toISOString() });
    }
    task.status = "awaiting";
    task.needsAttention = true;
    task.lastError = clean;
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }

  resolveQuestion(id, index, by = null) {
    const task = this.get(id);
    if (!task || !Array.isArray(task.questions)) return null;
    const question = task.questions[Number(index)];
    if (!question || question.answeredAt) return null;
    question.answeredAt = new Date().toISOString();
    question.answeredBy = by;
    const open = task.questions.filter((item) => !item.answeredAt);
    if (open.length) {
      task.lastError = open.at(-1)?.text ?? task.lastError;
    } else {
      task.status = "pending";
      task.needsAttention = false;
      task.lastError = null;
      task.dueAt = new Date().toISOString();
    }
    task.updatedAt = new Date().toISOString();
    this.save();
    return task;
  }

  save() {
    this.#prune();
    writeFileAtomic(this.path, JSON.stringify({ version: 1, tasks: this.tasks }, null, 2) + "\n");
  }

  #prune() {
    if (this.maxTerminalTasks <= 0) return;
    const closed = this.tasks.filter((task) => ["done", "cancelled"].includes(task.status));
    let remove = closed.length - this.maxTerminalTasks;
    if (remove <= 0) return;
    const discard = new Set(closed.slice(0, remove).map((task) => task.id));
    this.tasks = this.tasks.filter((task) => !discard.has(task.id));
  }

  list() {
    return [...this.tasks].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }

  get(id) {
    return this.tasks.find((task) => task.id === id) ?? null;
  }

  #buildRecord({
    title,
    description = "",
    owner = null,
    roomId = null,
    workspaceId = null,
    workspaceMode = "rw",
    dueAt = null,
    intervalMinutes = 0,
    cron = null,
    timezone = null,
    maxRetries = 2,
    retryBackoffMinutes = 5,
    priority = 0,
    createdBy = null,
    dependsOn = [],
    assignee = null,
    claim = null,
    parentId = null,
    goalId = null,
    depth = null,
    acceptance = null,
    artifactIds = [],
    kind = "task",
    verifiedAt = null,
    verifiedBy = null,
    verification = null,
    archivedAt = null,
    roomProvisioned = false,
    decompositionKeys = null,
    verificationFailures = 0,
    verificationHistory = [],
    verificationFailed = false,
    origin = null,
  }) {
    const cleanTitle = String(title ?? "").trim();
    if (!cleanTitle) throw new Error("title required");
    const normalizedInterval = normalizeInterval(intervalMinutes);
    const normalizedTimezone = normalizeTimezone(timezone);
    const normalizedCron = normalizeCron(cron, normalizedTimezone);
    if (normalizedInterval > 0 && normalizedCron) throw new Error("use intervalMinutes or cron, not both");
    const normalizedWorkspaceId = normalizeWorkspaceId(workspaceId);
    const normalizedWorkspaceMode = normalizeWorkspaceMode(workspaceMode);
    recurringWithoutWorkspace(normalizedInterval, normalizedCron, normalizedWorkspaceId);
    const normalizedParentId = normalizeParentId(parentId);
    const parent = normalizedParentId ? this.get(normalizedParentId) : null;
    if (parent?.kind === "verify") throw new Error("verify task cannot have children");
    const expectedDepth = parent ? parentDepthOf(parent) + 1 : 0;
    const normalizedDepth =
      depth === null || depth === undefined || depth === "" ? expectedDepth : normalizeDepth(depth);
    if (parent && normalizedDepth !== expectedDepth) throw new Error("depth must be parent.depth + 1");
    const task = {
      id: `task-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      title: cleanTitle.slice(0, 200),
      description: String(description ?? "").slice(0, 8000),
      owner: owner || null,
      roomId: roomId || null,
      workspaceId: normalizedWorkspaceId,
      workspaceMode: normalizedWorkspaceMode,
      claimEpoch: 0,
      dueAt:
        normalizeDueAt(dueAt) ??
        (normalizedCron ? nextCronAfter(normalizedCron, Date.now(), normalizedTimezone) : null),
      intervalMinutes: normalizedInterval,
      cron: normalizedCron,
      timezone: normalizedTimezone,
      maxRetries: normalizeCount(maxRetries, 0, 20),
      retryCount: 0,
      retryBackoffMinutes: normalizeCount(retryBackoffMinutes, 1, 10_080),
      needsAttention: false,
      blockedReason: null,
      priority: Number(priority) || 0,
      dependsOn: normalizeDependsOn(dependsOn),
      assignee: normalizeAssignee(assignee),
      claim: normalizeClaim(claim),
      parentId: normalizedParentId,
      goalId: normalizeGoalId(goalId),
      depth: normalizedDepth,
      acceptance: normalizeAcceptance(acceptance),
      artifactIds: normalizeArtifactIds(artifactIds),
      kind: normalizeTaskKind(kind),
      verifiedAt: normalizeIso(verifiedAt, "verifiedAt"),
      verifiedBy: normalizeVerifiedBy(verifiedBy),
      verification: normalizeVerification(verification),
      archivedAt: normalizeIso(archivedAt, "archivedAt"),
      roomProvisioned: normalizeRoomProvisioned(roomProvisioned),
      decompositionKeys: normalizeDecompositionKeys(decompositionKeys),
      verificationFailures: normalizeVerificationFailures(verificationFailures),
      verificationHistory: normalizeVerificationHistory(verificationHistory),
      verificationFailed: verificationFailed === true,
      status: "pending",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      lastDispatchedAt: null,
      lastError: null,
      checkpoints: [],
      createdBy,
      origin: normalizeTaskOrigin(origin),
      revision: 1,
    };
    return { task, parent };
  }

  create(spec = {}) {
    const { task, parent } = this.#buildRecord(spec);
    // A task with children is a group. Callers normally apply planDecompose's
    // parentPatch first; promote here so the invariant cannot silently break
    // when a child is created through a lower-level caller.
    if (parent && parent.kind !== "group") {
      parent.kind = "group";
      parent.updatedAt = nowIso();
    }
    // New children invalidate an awaiting parent or a child-derived block;
    // mirror createBatch so single TASK/POST creation cannot leave a parent
    // in a state that the new child has already made untrue.
    if (
      parent &&
      (parent.status === "awaiting" ||
        (parent.status === "blocked" &&
          parent.needsAttention === true &&
          !String(parent.lastError ?? "").trim()))
    ) {
      parent.status = "pending";
      parent.needsAttention = false;
      parent.lastError = null;
      parent.updatedAt = nowIso();
    }
    this.tasks.push(task);
    if (parent) bumpRevision(parent);
    this.save();
    this.onChange?.(task, "create");
    return task;
  }

  /**
   * Create 1-20 tasks and persist them with one save. Every item is normalized
   * before anything is pushed or any parent is promoted, so a bad item leaves
   * the ledger untouched. `decomposition` additionally records the idempotency
   * key on the parent (`decompositionKeys[key] = childIds`) and turns it into a
   * group in the same save; a reused key is rejected before mutation.
   */
  createBatch(items = [], { decomposition = null } = {}) {
    if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
      throw new Error("createBatch requires 1-20 tasks");
    }
    const built = items.map((spec, index) => {
      try {
        return this.#buildRecord(spec ?? {});
      } catch (err) {
        throw new Error(`item ${index + 1}: ${err.message}`, { cause: err });
      }
    });
    const parentRefs = new Set(built.map((entry) => entry.parent).filter(Boolean));
    let decompositionParent = null;
    let decompositionKey = null;
    let childIds = null;
    if (decomposition) {
      decompositionParent = decomposition.parentId ? this.get(String(decomposition.parentId)) : null;
      if (!decompositionParent) throw new Error("decomposition parent not found");
      decompositionKey = String(decomposition.key ?? "")
        .trim()
        .slice(0, 200);
      if (!decompositionKey) throw new Error("decomposition key required");
      if (decompositionParent.decompositionKeys?.[decompositionKey]) {
        throw Object.assign(new Error("decomposition key already recorded"), {
          code: "decomposition_key",
        });
      }
      childIds = built.map((entry) => entry.task.id);
      // The decomposition parent is mutated even when the children link to a
      // different parent (or none), so it must be in the rollback set too.
      parentRefs.add(decompositionParent);
    }
    // Mutate only after every item passed validation. Snapshot parents and the
    // task array so a failed save rolls memory back instead of leaving a
    // half-applied batch that a later unrelated save would persist.
    const parentSnapshots = [...parentRefs].map((parent) => ({
      parent,
      kind: parent.kind,
      updatedAt: parent.updatedAt,
      decompositionKeys: parent.decompositionKeys,
      status: parent.status,
      needsAttention: parent.needsAttention,
      lastError: parent.lastError,
      verificationFailed: parent.verificationFailed,
      revision: parent.revision,
    }));
    const startLength = this.tasks.length;
    try {
      for (const parent of parentRefs) {
        if (parent.kind !== "group") {
          parent.kind = "group";
          parent.updatedAt = nowIso();
        }
      }
      if (decompositionParent) {
        const keys = {
          ...(decompositionParent.decompositionKeys ?? {}),
          [decompositionKey]: childIds,
        };
        // Never evict an old key: replaying an evicted key would create
        // duplicate children. Fail closed once the parent has too many
        // decompositions.
        if (Object.keys(keys).length > TASK_MAX_DECOMPOSITION_KEYS) {
          throw Object.assign(new Error("decomposition key limit reached"), {
            code: "decomposition_key_limit",
          });
        }
        decompositionParent.kind = "group";
        decompositionParent.decompositionKeys = keys;
        // New children invalidate awaiting/child-derived-blocked parents; the
        // parent must be scheduled again instead of staying in a state that is
        // no longer true.
        if (
          decompositionParent.status === "awaiting" ||
          (decompositionParent.status === "blocked" &&
            decompositionParent.needsAttention === true &&
            decompositionParent.verificationFailed !== true &&
            !String(decompositionParent.lastError ?? "").trim())
        ) {
          decompositionParent.status = "pending";
          decompositionParent.needsAttention = false;
          decompositionParent.lastError = null;
          decompositionParent.verificationFailed = false;
        }
        decompositionParent.updatedAt = nowIso();
      }
      this.tasks.push(...built.map((entry) => entry.task));
      for (const parent of parentRefs) bumpRevision(parent);
      this.save();
    } catch (err) {
      this.tasks.length = startLength;
      for (const snap of parentSnapshots) {
        snap.parent.kind = snap.kind;
        snap.parent.updatedAt = snap.updatedAt;
        snap.parent.decompositionKeys = snap.decompositionKeys;
        snap.parent.status = snap.status;
        snap.parent.needsAttention = snap.needsAttention;
        snap.parent.lastError = snap.lastError;
        snap.parent.verificationFailed = snap.verificationFailed;
        snap.parent.revision = snap.revision;
      }
      throw err;
    }
    for (const entry of built) this.onChange?.(entry.task, "create");
    return built.map((entry) => entry.task);
  }

  remove(id) {
    const key = String(id ?? "").trim();
    const index = this.tasks.findIndex((task) => task.id === key);
    if (index < 0) return false;
    const [removed] = this.tasks.splice(index, 1);
    bumpRevision(removed);
    this.save();
    this.onChange?.(removed, "remove");
    return true;
  }

  update(id, patch = {}) {
    const task = this.get(id);
    if (!task) return null;
    const statusBefore = task.status;
    const attentionBefore = task.needsAttention;
    let parentForPromotion = null;
    if (patch.title !== undefined) {
      const title = String(patch.title).trim();
      if (!title) throw new Error("title required");
      task.title = title.slice(0, 200);
    }
    if (patch.description !== undefined) task.description = String(patch.description).slice(0, 8000);
    if (patch.owner !== undefined) task.owner = patch.owner || null;
    if (patch.roomId !== undefined) task.roomId = patch.roomId || null;
    if (patch.dueAt !== undefined) task.dueAt = normalizeDueAt(patch.dueAt);
    if (patch.intervalMinutes !== undefined) {
      const nextInterval = normalizeInterval(patch.intervalMinutes);
      recurringWithoutWorkspace(nextInterval, task.cron, task.workspaceId);
      task.intervalMinutes = nextInterval;
    }
    let scheduleChanged = false;
    if (patch.timezone !== undefined) {
      task.timezone = normalizeTimezone(patch.timezone);
      scheduleChanged = true;
    }
    if (patch.cron !== undefined) {
      const nextCron = normalizeCron(patch.cron, task.timezone);
      if (nextCron && task.intervalMinutes > 0) throw new Error("use intervalMinutes or cron, not both");
      recurringWithoutWorkspace(task.intervalMinutes, nextCron, task.workspaceId);
      task.cron = nextCron;
      scheduleChanged = true;
    }
    if (scheduleChanged && task.cron) {
      task.dueAt = nextCronAfter(task.cron, Date.now(), task.timezone);
    }
    if (task.cron && task.intervalMinutes > 0) throw new Error("use intervalMinutes or cron, not both");
    if (patch.maxRetries !== undefined) task.maxRetries = normalizeCount(patch.maxRetries, 0, 20);
    if (patch.retryBackoffMinutes !== undefined)
      task.retryBackoffMinutes = normalizeCount(patch.retryBackoffMinutes, 1, 10_080);
    if (patch.retryCount !== undefined) {
      task.retryCount = Math.max(0, Number(patch.retryCount) || 0);
    }
    if (patch.needsAttention !== undefined) task.needsAttention = Boolean(patch.needsAttention);
    if (patch.priority !== undefined) task.priority = Number(patch.priority) || 0;
    if (patch.dependsOn !== undefined) task.dependsOn = normalizeDependsOn(patch.dependsOn);
    if (patch.assignee !== undefined) task.assignee = normalizeAssignee(patch.assignee);
    if (patch.claim !== undefined) task.claim = normalizeClaim(patch.claim);
    if (patch.workspaceId !== undefined) {
      const nextWorkspaceId = normalizeWorkspaceId(patch.workspaceId);
      recurringWithoutWorkspace(task.intervalMinutes, task.cron, nextWorkspaceId);
      task.workspaceId = nextWorkspaceId;
    }
    if (patch.workspaceMode !== undefined) task.workspaceMode = normalizeWorkspaceMode(patch.workspaceMode);
    if (patch.claimEpoch !== undefined) task.claimEpoch = normalizeClaimEpoch(patch.claimEpoch);
    if (patch.parentId !== undefined || patch.depth !== undefined) {
      const nextParentId =
        patch.parentId !== undefined ? normalizeParentId(patch.parentId) : normalizeParentId(task.parentId);
      if (nextParentId && nextParentId === task.id) throw new Error("task cannot be its own parent");
      const parent = nextParentId ? this.get(nextParentId) : null;
      if (parent?.kind === "verify") throw new Error("verify task cannot have children");
      const nextDepth = patch.depth !== undefined ? normalizeDepth(patch.depth) : null;
      let resolvedDepth = null;
      if (parent) {
        const expectedDepth = parentDepthOf(parent) + 1;
        if (nextDepth !== null && nextDepth !== expectedDepth) {
          throw new Error("depth must be parent.depth + 1");
        }
        resolvedDepth = nextDepth ?? expectedDepth;
      } else if (nextDepth !== null) {
        resolvedDepth = nextDepth;
      } else if (patch.parentId !== undefined) {
        resolvedDepth = 0;
      }
      // Mutate only after every check passed.
      if (patch.parentId !== undefined) task.parentId = nextParentId;
      if (resolvedDepth !== null) task.depth = resolvedDepth;
      if (patch.parentId !== undefined) parentForPromotion = parent;
    }
    if (patch.acceptance !== undefined) task.acceptance = normalizeAcceptance(patch.acceptance);
    if (patch.artifactIds !== undefined) task.artifactIds = normalizeArtifactIds(patch.artifactIds);
    if (patch.kind !== undefined) {
      const kind = normalizeTaskKind(patch.kind);
      const hasChildren = this.tasks.some((item) => item !== task && parentRefOf(item) === task.id);
      if (kind !== "group" && hasChildren) throw new Error(`task with children cannot be kind ${kind}`);
      task.kind = kind;
    }
    if (patch.verifiedAt !== undefined) task.verifiedAt = normalizeIso(patch.verifiedAt, "verifiedAt");
    if (patch.verifiedBy !== undefined) task.verifiedBy = normalizeVerifiedBy(patch.verifiedBy);
    if (patch.verification !== undefined) task.verification = normalizeVerification(patch.verification);
    if (patch.verificationFailures !== undefined) {
      task.verificationFailures = normalizeVerificationFailures(patch.verificationFailures);
    }
    if (patch.verificationHistory !== undefined) {
      task.verificationHistory = normalizeVerificationHistory(patch.verificationHistory);
    }
    if (patch.verificationFailed !== undefined) {
      task.verificationFailed = patch.verificationFailed === true;
    }
    if (patch.goalId !== undefined) task.goalId = normalizeGoalId(patch.goalId);
    if (patch.origin !== undefined) task.origin = normalizeTaskOrigin(patch.origin);
    if (patch.archivedAt !== undefined) task.archivedAt = normalizeIso(patch.archivedAt, "archivedAt");
    if (patch.roomProvisioned !== undefined) {
      task.roomProvisioned = normalizeRoomProvisioned(patch.roomProvisioned);
    }
    if (patch.status !== undefined) {
      if (!STATUS_SET.has(patch.status)) throw new Error("bad status");
      task.status = patch.status;
      // A cancelled/done task must not keep showing up in the attention inbox.
      if (["done", "cancelled"].includes(patch.status)) task.needsAttention = false;
      // A manual/agent block is not the dependency reconciler's block; clear
      // the marker so reconcileDependencies does not auto-unblock it later.
      if (patch.status !== "blocked" || patch.blockedReason === undefined) {
        task.blockedReason = null;
      }
    }
    if (patch.blockedReason !== undefined) task.blockedReason = patch.blockedReason;
    if (patch.lastError !== undefined) task.lastError = patch.lastError;
    // Keep "has children => group" true even when the caller forgot the
    // planDecompose parentPatch. Cross-tenant/cycle checks stay at the
    // server write entry (D2).
    if (parentForPromotion && parentForPromotion.kind !== "group") {
      parentForPromotion.kind = "group";
      parentForPromotion.updatedAt = nowIso();
    }
    task.updatedAt = nowIso();
    const revision = bumpRevision(task);
    this.save();
    if (task.status !== statusBefore || task.needsAttention !== attentionBefore) {
      this.onChange?.(task, "update", {
        revision,
        previousStatus: statusBefore,
        previousNeedsAttention: attentionBefore,
      });
    }
    return task;
  }

  addCheckpoint(id, text, by = null) {
    const task = this.get(id);
    if (!task) return null;
    const clean = String(text ?? "").trim();
    if (!clean) throw new Error("checkpoint text required");
    task.checkpoints.push({ ts: nowIso(), by, text: clean.slice(0, 4000) });
    task.updatedAt = nowIso();
    bumpRevision(task);
    this.save();
    return task;
  }

  dispatch(id, by = "scheduler") {
    const task = this.get(id);
    if (!task) return null;
    const statusBefore = task.status;
    const attentionBefore = task.needsAttention;
    const now = nowIso();
    task.lastDispatchedAt = now;
    task.lastError = null;
    task.needsAttention = false;
    if (task.cron) {
      task.dueAt = nextCronAfter(task.cron, Date.now(), task.timezone);
      task.status = "pending";
      task.checkpoints.push({ ts: now, by, text: `cron dispatch; next ${task.dueAt}` });
    } else if (task.intervalMinutes > 0) {
      task.dueAt = new Date(Date.now() + task.intervalMinutes * 60_000).toISOString();
      task.status = "pending";
      task.checkpoints.push({
        ts: now,
        by,
        text: `recurring dispatch; next ${task.dueAt}`,
      });
    } else {
      task.status = "active";
      task.checkpoints.push({ ts: now, by, text: `dispatched at ${now}` });
    }
    task.updatedAt = now;
    const revision = bumpRevision(task);
    this.save();
    this.onChange?.(task, "dispatch", {
      revision,
      previousStatus: statusBefore,
      previousNeedsAttention: attentionBefore,
    });
    return task;
  }

  /** Schedule a bounded retry after a failed run; escalate when exhausted. */
  scheduleRetry(id, reason, now = Date.now()) {
    const task = this.get(id);
    if (!task) return null;
    const statusBefore = task.status;
    const attentionBefore = task.needsAttention;
    task.lastError = String(reason ?? "").slice(0, 2000);
    const max = Number(task.maxRetries) || 0;
    const count = Number(task.retryCount) || 0;
    if (count >= max) {
      task.status = task.intervalMinutes > 0 ? "blocked" : "failed";
      task.blockedReason = task.status === "blocked" ? "retry" : null;
      task.needsAttention = true;
      task.checkpoints.push({
        ts: nowIso(),
        by: "scheduler",
        text: `retry exhausted (${count}/${max}); needs attention`,
      });
      task.updatedAt = nowIso();
      const revision = bumpRevision(task);
      this.save();
      this.onChange?.(task, "retry", {
        revision,
        previousStatus: statusBefore,
        previousNeedsAttention: attentionBefore,
      });
      return task;
    }
    const nextCount = count + 1;
    const backoff = Math.max(1, Number(task.retryBackoffMinutes) || 5);
    const delayMs = backoff * 60_000 * 2 ** (nextCount - 1);
    task.retryCount = nextCount;
    task.status = "pending";
    task.blockedReason = null;
    task.dueAt = new Date(now + delayMs).toISOString();
    task.needsAttention = false;
    task.checkpoints.push({
      ts: nowIso(),
      by: "scheduler",
      text: `retry ${nextCount}/${max} scheduled at ${task.dueAt}`,
    });
    task.updatedAt = nowIso();
    const revision = bumpRevision(task);
    this.save();
    this.onChange?.(task, "retry", {
      revision,
      previousStatus: statusBefore,
      previousNeedsAttention: attentionBefore,
    });
    return task;
  }

  /** Mark active tasks that outlived a restart/threshold as needing attention. */
  markStale(now = Date.now(), thresholdMs = 30 * 60_000) {
    let count = 0;
    for (const task of this.tasks) {
      if (task.status !== "active" || task.needsAttention) continue;
      const dispatched = task.lastDispatchedAt ? Date.parse(task.lastDispatchedAt) : 0;
      if (dispatched && now - dispatched <= thresholdMs) continue;
      task.needsAttention = true;
      task.checkpoints.push({
        ts: nowIso(),
        by: "startup",
        text: "active task may have been interrupted; needs attention",
      });
      task.updatedAt = nowIso();
      bumpRevision(task);
      count += 1;
    }
    if (count) this.save();
    return count;
  }

  /**
   * Requeue active tasks whose local turn was lost with the previous process.
   * Remote-host tasks are filtered by the caller because their runtime may
   * survive a control-plane restart. Reuse the normal retry budget so a task
   * that repeatedly crashes the process eventually stops and asks for help.
   */
  recoverInterruptedActive({ now = Date.now(), shouldRecover = () => true } = {}) {
    const recovered = [];
    const failed = [];
    const dueAt = new Date(now).toISOString();
    for (const task of this.tasks) {
      if (task.status !== "active" || !shouldRecover(task)) continue;
      const count = Math.max(0, Number(task.retryCount) || 0);
      const max = Math.max(0, Number(task.maxRetries) || 0);
      task.claim = null;
      task.blockedReason = null;
      task.needsAttention = false;
      if (count >= max) {
        task.status = "failed";
        task.needsAttention = true;
        task.lastError = "retry exhausted after restart";
        task.checkpoints.push({
          ts: new Date(now).toISOString(),
          by: "startup",
          text: "active task interrupted by restart; retry exhausted",
        });
        failed.push(task.id);
      } else {
        task.status = "pending";
        task.retryCount = count + 1;
        task.dueAt = dueAt;
        task.lastError = null;
        task.checkpoints.push({
          ts: new Date(now).toISOString(),
          by: "startup",
          text: `active task interrupted by restart; recovery ${count + 1}/${max}`,
        });
        recovered.push(task.id);
      }
      task.updatedAt = new Date(now).toISOString();
      bumpRevision(task);
    }
    if (recovered.length || failed.length) this.save();
    for (const id of recovered) {
      const task = this.get(id);
      this.onChange?.(task, "recover", {
        revision: task.revision,
        previousStatus: "active",
        previousNeedsAttention: false,
      });
    }
    for (const id of failed) {
      const task = this.get(id);
      this.onChange?.(task, "recover", {
        revision: task.revision,
        previousStatus: "active",
        previousNeedsAttention: false,
      });
    }
    return { recovered, failed };
  }

  /**
   * Keep dependency state consistent: a pending (or dependency-blocked) task
   * whose upstream is failed/blocked/cancelled becomes blocked with
   * `blockedReason="dependency"`; when every upstream is done it is unblocked.
   * Manual/agent blocks (`blockedReason` null/owner/retry) are left alone.
   * Returns the number of tasks changed.
   */
  reconcileDependencies() {
    let changed = 0;
    const changedTasks = [];
    for (const task of this.tasks) {
      if (!Array.isArray(task.dependsOn) || task.dependsOn.length === 0) continue;
      const dependencyBlocked = task.status === "blocked" && task.blockedReason === "dependency";
      if (task.status !== "pending" && !dependencyBlocked) continue;
      const upstream = task.dependsOn.map((id) => ({ id, task: this.get(id) }));
      const missing = upstream.filter((row) => !row.task);
      const failed = upstream.filter(
        (row) => row.task && ["failed", "blocked", "cancelled"].includes(row.task.status),
      );
      const waiting = upstream.filter((row) => row.task && row.task.status !== "done");
      const reason = missing.length
        ? `dependency missing: ${missing[0].id}`
        : failed.length
          ? `dependency ${failed[0].id} is ${failed[0].task.status}`
          : null;
      if (reason) {
        if (task.status !== "blocked" || task.blockedReason !== "dependency" || task.lastError !== reason) {
          const previousStatus = task.status;
          const previousNeedsAttention = task.needsAttention;
          task.status = "blocked";
          task.blockedReason = "dependency";
          task.lastError = reason;
          task.needsAttention = true;
          task.checkpoints.push({ ts: nowIso(), by: "scheduler", text: reason.slice(0, 4000) });
          task.updatedAt = nowIso();
          const revision = bumpRevision(task);
          changedTasks.push({ task, revision, previousStatus, previousNeedsAttention });
          changed += 1;
        }
      } else if (dependencyBlocked && waiting.length === 0) {
        const previousStatus = task.status;
        const previousNeedsAttention = task.needsAttention;
        task.status = "pending";
        task.blockedReason = null;
        task.needsAttention = false;
        task.lastError = null;
        task.checkpoints.push({
          ts: nowIso(),
          by: "scheduler",
          text: "dependencies done; unblocked",
        });
        task.updatedAt = nowIso();
        const revision = bumpRevision(task);
        changedTasks.push({ task, revision, previousStatus, previousNeedsAttention });
        changed += 1;
      }
    }
    if (changed) this.save();
    for (const entry of changedTasks) {
      this.onChange?.(entry.task, "update", {
        revision: entry.revision,
        previousStatus: entry.previousStatus,
        previousNeedsAttention: entry.previousNeedsAttention,
      });
    }
    return changed;
  }

  dependenciesReady(task) {
    if (!task || !Array.isArray(task.dependsOn) || task.dependsOn.length === 0) return true;
    return task.dependsOn.every((id) => this.get(id)?.status === "done");
  }

  due(now = Date.now()) {
    return this.tasks.filter(
      (task) => task.status === "pending" && task.dueAt && Date.parse(task.dueAt) <= now,
    );
  }
}
