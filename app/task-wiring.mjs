// Pure decision helpers for the task-writing routes (D2a).
//
// The ledger (app/tasks.mjs) persists, the graph (app/task-graph.mjs) projects
// readiness/claims, and the planners (app/task-projection.mjs) decide what to
// create. This module holds the remaining route decisions that must be pure so
// they can be tested without Matrix: parent link validation, DONE transitions,
// independent verification, and bottom-up ancestor roll-up.
//
// Errors use the same { error: { status, message } } shape as the planners.

import { createHash } from "node:crypto";
import {
  buildTaskGraph,
  claimBlockers,
  claimTask,
  completionPlan,
  isClaimActive,
  planTaskRelease,
  TASK_MAX_DEPTH,
} from "./task-graph.mjs";
import { canManageTask } from "./task-policy.mjs";
import { planAcceptance } from "./task-projection.mjs";
import { resolvePrincipal } from "./experience-policy.mjs";

function error(status, message, detail = {}) {
  return { error: { status, message, ...detail } };
}

function cleanId(value) {
  return String(value ?? "").trim();
}

function hasAcceptance(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "object" && !Array.isArray(value)) {
    return String(value.text ?? "").trim().length > 0;
  }
  return false;
}

function evidenceList(value) {
  const list = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  return list
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 20);
}

/**
 * Validate a new or changed parent link. The caller loads the parent from the
 * ledger and computes `chainDepth` with `taskDepth(tasks, parentId)`; stored
 * depth fields are never trusted.
 *
 * Rejections: unknown parent (404), verify/terminal parent, a parent in another
 * room or tenant, a broken/cyclic ancestor chain, and a chain already at the
 * depth limit (409). A dispatched (`active`) parent is normally the goal being
 * worked on; its owner/assignee/creator or a human manager may still link a
 * child (the liquid-org flow), but another agent's active claim blocks it.
 */
export function planParentLink({
  parent = null,
  childId = null,
  ancestors = [],
  chainDepth = null,
  roomId = null,
  parentTenant = null,
  roomTenant = null,
  kind = "task",
  actorAgentId = null,
  actorUser = null,
  parentAgent = null,
  room = null,
  authEnabled = true,
  now = Date.now(),
} = {}) {
  const requestedKind = cleanId(kind).toLowerCase() || "task";
  if (!["task", "work", "verify"].includes(requestedKind)) {
    return error(400, `bad task kind: ${kind}`);
  }
  if (!parent) return error(404, "parent task not found");
  const parentId = cleanId(parent.id);
  if (!parentId) return error(400, "parent task id required");
  const child = cleanId(childId);
  if (child && parentId === child) return error(409, "parent task cannot be the task itself");
  if (child && (Array.isArray(ancestors) ? ancestors : []).map(cleanId).includes(child)) {
    return error(409, "parent link would create an ancestor cycle");
  }
  if (cleanId(parent.kind) === "verify") return error(409, "verify task cannot have children");
  if (parent.status === "done" || parent.status === "cancelled") {
    return error(409, `parent task is ${parent.status}`);
  }
  if (parent.status === "active") {
    const access = planParentAuthorization({
      parent,
      agentId: actorAgentId,
      actorUser,
      parentAgent,
      room,
      authEnabled,
    });
    if (!access.allowed) {
      return error(access.status ?? 403, access.reason ?? "parent task is active");
    }
    const authAgentId = cleanId(actorAgentId);
    const claimAgentId = cleanId(parent.claim?.agentId);
    if (authAgentId && claimAgentId && claimAgentId !== authAgentId && isClaimActive(parent.claim, now)) {
      return error(409, `parent task is claimed by ${claimAgentId}`);
    }
  }
  const parentRoom = cleanId(parent.roomId);
  if (parentRoom && roomId && parentRoom !== cleanId(roomId)) {
    return error(409, "parent task is in a different room");
  }
  const parentTenantId = cleanId(parentTenant);
  const roomTenantId = cleanId(roomTenant);
  if (!parentTenantId || !roomTenantId) {
    return error(409, "parent task tenant is unknown");
  }
  if (parentTenantId !== roomTenantId) {
    return error(409, "parent task is in a different tenant");
  }
  if (chainDepth === Number.POSITIVE_INFINITY) {
    return error(409, "ancestor chain contains a cycle");
  }
  if (chainDepth === null || chainDepth === undefined) {
    return error(409, "parent task has a broken ancestor chain");
  }
  const depth = Number(chainDepth);
  if (!Number.isInteger(depth) || depth < 0) return error(409, "parent depth is invalid");
  if (depth >= TASK_MAX_DEPTH) return error(409, `task depth limit ${TASK_MAX_DEPTH} reached`);
  return {
    parentId,
    depth: depth + 1,
    kind: requestedKind === "verify" ? "verify" : "task",
  };
}

/**
 * Authorization for linking a child under an existing parent. The acting agent
 * may link under a parent it owns, is assigned, or created; its human owner
 * may link when canManageTask allows (admin, parent creator, parent agent
 * owner, room owner). Auth-off local mode is allowed. Decompose already uses
 * canManageTask on the parent; TASK markers use this helper.
 */
export function planParentAuthorization({
  parent = null,
  agentId = null,
  actorUser = null,
  parentAgent = null,
  room = null,
  authEnabled = true,
} = {}) {
  if (!parent) return error(404, "parent task not found");
  if (!authEnabled) return { allowed: true };
  const id = cleanId(agentId);
  if (id && (parent.owner === id || parent.assignee === id || parent.createdBy === id)) {
    return { allowed: true };
  }
  if (canManageTask({ user: actorUser, task: parent, agent: parentAgent, room, authEnabled })) {
    return { allowed: true };
  }
  if (!id) return { allowed: false, status: 403, reason: "agent required to link a parent" };
  return { allowed: false, status: 403, reason: "parent task is managed by another owner" };
}

/**
 * Resolve and validate a child owner: must be a live agent, same tenant, and
 * (when a task room is known) a member of that room. A null owner is allowed.
 */
export function planChildOwner({ ownerId = null, room = null, agent = null, tenantId = null } = {}) {
  const id = cleanId(ownerId);
  if (!id) return { owner: null };
  if (!agent || agent.status === "deleted") return error(400, `owner not found: ${id}`);
  const tenant = cleanId(tenantId);
  if (tenant && (agent.tenantId ?? "default") !== tenant) {
    return error(409, `owner is in another tenant: ${id}`);
  }
  if (room) {
    const members = Array.isArray(room.memberIds) ? room.memberIds : [];
    if (!members.includes(agent.id)) {
      return error(400, `owner is not a member of the task room: ${id}`);
    }
  }
  return { owner: agent };
}

/**
 * Shared identity/room gate for agent-originated task actions. The agent acts
 * from inside a turn in `turnRoomId`; the task must be bound to that same room
 * (an id from another room is indistinguishable from a missing task), the
 * agent must be a member, and agent/room/task tenants must all be known and
 * equal. Unknown tenants fail closed.
 */
function planAgentTaskContext({
  task = null,
  agent = null,
  room = null,
  turnRoomId = null,
  agentTenant = null,
  roomTenant = null,
  taskTenant = null,
} = {}) {
  if (!task) return error(404, "task not found");
  if (!agent || agent.status === "deleted") return error(404, "agent not found");
  const id = cleanId(agent.id);
  if (!id) return error(404, "agent not found");
  if (!cleanId(task.roomId)) return error(409, "task is not bound to a room");
  if (cleanId(task.roomId) !== cleanId(turnRoomId)) return error(404, "task not found");
  if (!room) return error(404, "room not found");
  const members = Array.isArray(room.memberIds) ? room.memberIds : [];
  if (!members.includes(id)) return error(403, "agent is not a member of the task room");
  const agentTenantId = cleanId(agentTenant);
  const roomTenantId = cleanId(roomTenant);
  const taskTenantId = cleanId(taskTenant);
  if (!agentTenantId || !roomTenantId || !taskTenantId) return error(404, "task not found");
  if (agentTenantId !== roomTenantId || taskTenantId !== roomTenantId) {
    return error(404, "task not found");
  }
  return { agentId: id };
}

/**
 * Decide an agent's CLAIM marker. Pure: the caller loads the task, agent, room
 * and full-ledger graph, then persists the returned patch. Claiming never
 * dispatches a turn: the agent is already running the turn that emitted the
 * marker, so the persistence plan is the whole effect.
 *
 * Rejections mirror the HTTP claim route: unknown/mis-room task (404), missing
 * or deleted agent (404), non-member (403), tenant mismatch/unknown (404),
 * unbound task/owner conflict/blockers (409), same agent renews its lease.
 */
export function planAgentClaim({
  task = null,
  agent = null,
  room = null,
  turnRoomId = null,
  graph = null,
  agentTenant = null,
  roomTenant = null,
  taskTenant = null,
  workspace = null,
  agentReadOnly = false,
  now = Date.now(),
} = {}) {
  const context = planAgentTaskContext({
    task,
    agent,
    room,
    turnRoomId,
    agentTenant,
    roomTenant,
    taskTenant,
  });
  if (context.error) return context;
  const id = context.agentId;
  if (agent.status === "paused") return error(409, "agent is paused");
  if (task.owner && task.owner !== id) {
    return error(409, `task is owned by ${task.owner}`);
  }
  if (task.workspaceId) {
    if (!workspace) return error(409, "workspace not found");
    if (task.workspaceMode === "rw" && agentReadOnly) {
      return error(409, "read-only agents cannot claim rw work");
    }
  }
  // Same single eligibility source as the HTTP claim route, scheduler and
  // dispatch. The acting agent may renew its own live lease.
  const blockers = claimBlockers(task, graph ?? {}, { now, allowAgentId: id });
  if (blockers.length) return error(409, blockers[0].message, { blockers });
  const claimed = claimTask(task, id, {
    now,
    allowRenew: true,
    workspaceId: task.workspaceId ?? null,
    mode: task.workspaceMode,
  });
  if (claimed.error) return error(409, claimed.error);
  const patch = {
    assignee: claimed.task.assignee,
    claim: claimed.task.claim,
    claimEpoch: claimed.task.claimEpoch,
  };
  if (!task.owner) patch.owner = id;
  return { taskId: cleanId(task.id), agentId: id, patch };
}

/**
 * Pre-claim a workspace-bound task for its owner at dispatch time. Legacy
 * tasks (no workspace) and unowned tasks dispatch without a lease, exactly as
 * before. A workspace task is dispatched only when its lease can be acquired;
 * a busy workspace is a transient blocker, a missing workspace/read-only owner
 * is a terminal blocker.
 */
export function planTaskDispatch({
  task = null,
  ownerAgent = null,
  ownerReadOnly = false,
  ownerHostId = "local",
  workspace = null,
  tasks = [],
  now = Date.now(),
} = {}) {
  if (!task) return error(404, "task not found");
  if (!task.workspaceId) return { claim: null };
  if (!ownerAgent?.id) {
    return {
      blocker: { code: "owner_missing", message: "workspace task needs an owner before dispatch" },
    };
  }
  if (ownerHostId && ownerHostId !== "local") {
    return {
      blocker: {
        code: "remote_host_unsupported",
        message: "workspace tasks require a local runtime host in V1",
      },
    };
  }

  if (!workspace) {
    return { blocker: { code: "workspace_missing", message: "workspace not found" } };
  }
  const mode = task.workspaceMode === "ro" ? "ro" : "rw";
  if (mode === "rw" && ownerReadOnly) {
    return { blocker: { code: "agent_read_only", message: "read-only agents cannot run rw work" } };
  }

  const graph = buildTaskGraph(tasks, now);
  const blockers = claimBlockers(task, graph, { now, allowAgentId: ownerAgent.id }).filter(
    (blocker) => blocker.code !== "status",
  );
  if (blockers.length) {
    return { blocker: blockers[0], blockers };
  }

  const live = task.claim;
  if (live?.agentId === ownerAgent.id && isClaimActive(live, now)) {
    return {
      claim: live,
      assignee: ownerAgent.id,
      claimEpoch: Number.isInteger(task.claimEpoch) ? task.claimEpoch : (live.epoch ?? 0),
    };
  }

  const claimed = claimTask(task, ownerAgent.id, {
    now,
    workspaceId: task.workspaceId,
    mode,
  });
  if (claimed.error) {
    return { blocker: { code: "claim_failed", message: claimed.error } };
  }
  return {
    claim: claimed.task.claim,
    assignee: claimed.task.assignee,
    claimEpoch: claimed.task.claimEpoch,
  };
}

/** Extend a live lease for the claimant only; a stale epoch fails closed. */
export function planLeaseRenew({
  task = null,
  agentId = null,
  claimEpoch = null,
  now = Date.now(),
  ttlMs = 15 * 60_000,
} = {}) {
  if (!task) return error(404, "task not found");
  const claim = task.claim;
  if (!claim?.agentId) return error(409, "task is not claimed");
  const id = cleanId(agentId);
  if (!id || claim.agentId !== id) return error(403, "not the claimant");
  if (claimEpoch !== null && claimEpoch !== undefined) {
    const current = Number.isInteger(claim.epoch) ? claim.epoch : 0;
    if (current !== Number(claimEpoch)) return error(409, "stale claim");
  }
  if (!isClaimActive(claim, now)) return error(409, "lease expired");
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) return error(400, "ttlMs must be positive");
  return { patch: { claim: { ...claim, leaseUntil: now + ttl } } };
}

/**
 * Clear a lease after a turn/failure. Idempotent when already clear. The
 * claimant (and epoch, when supplied) must match; status is left to the task
 * callbacks so a concurrent block is not undone.
 */
export function planLeaseRelease({ task = null, agentId = null, claimEpoch = null } = {}) {
  if (!task) return error(404, "task not found");
  const claim = task.claim;
  if (!claim?.agentId) return { patch: { claim: null, assignee: null } };
  const id = cleanId(agentId);
  if (!id || claim.agentId !== id) return error(403, "not the claimant");
  if (claimEpoch !== null && claimEpoch !== undefined) {
    const current = Number.isInteger(claim.epoch) ? claim.epoch : 0;
    if (current !== Number(claimEpoch)) return error(409, "stale claim");
  }
  return { patch: { claim: null, assignee: null } };
}

/** Release every live claim held by an agent (pause/delete). Active work
 * becomes blocked with an explicit reason so the human can reassign/retry;
 * a silently active task with no claim is not dispatchable. */
export function planAgentLeaseRelease({ tasks = [], agentId = null, now = Date.now(), reason = null } = {}) {
  const id = cleanId(agentId);
  if (!id) return [];
  const patches = [];
  for (const task of tasks) {
    if (task?.claim?.agentId !== id) continue;
    if (["done", "cancelled"].includes(task.status)) continue;
    if (!isClaimActive(task.claim, now)) continue;
    const patch = { claim: null, assignee: null };
    if (task.status === "active") {
      patch.status = "blocked";
      patch.needsAttention = true;
      patch.blockedReason = cleanId(reason) || "agent_unavailable";
      patch.lastError = reason ? `agent unavailable: ${reason}` : "agent unavailable";
    }
    patches.push({ taskId: task.id, patch });
  }
  return patches;
}

/** The claim patch a terminal agent action applies alongside its status. */
export function planTerminalClaimRelease(task = null) {
  return task?.claim ? { claim: null, assignee: null } : {};
}

/**
 * Expire a stale lease. Active work returns to pending with needsAttention;
 * awaiting keeps its question; blocked/failed/pending keep their status and
 * only lose the stale claim. Terminal tasks are untouched.
 */
export function planLeaseExpiry({ task = null, now = Date.now() } = {}) {
  if (!task?.claim?.agentId) return null;
  if (["done", "cancelled"].includes(task.status)) return null;
  if (isClaimActive(task.claim, now)) return null;
  const patch = { claim: null, assignee: null };
  if (task.status === "active") {
    return {
      patch: {
        ...patch,
        status: "pending",
        needsAttention: true,
        blockedReason: "lease_expired",
        lastError: "lease expired",
      },
    };
  }
  if (task.status === "awaiting") {
    return { patch: { ...patch, needsAttention: true, blockedReason: "lease_expired" } };
  }
  return { patch };
}

/**
 * Reject a task action submitted by a turn whose claim epoch no longer matches
 * the live claim. A missing claimEpoch is a legacy turn and stays allowed.
 * CLAIM is not fenced (it creates the next epoch).
 */
export function planClaimSubmit({ task = null, agentId = null, claimEpoch = null } = {}) {
  if (!task) return { ok: true };
  if (claimEpoch === null || claimEpoch === undefined || claimEpoch === "") return { ok: true };
  const claim = task.claim;
  if (!claim?.agentId) return { stale: true, reason: "no active claim" };
  const id = cleanId(agentId);
  if (!id || claim.agentId !== id) return { stale: true, reason: "not the claimant" };
  const current = Number.isInteger(claim.epoch) ? claim.epoch : 0;
  if (current !== Number(claimEpoch)) return { stale: true, reason: "stale claim epoch" };
  if (!isClaimActive(claim)) return { stale: true, reason: "lease expired" };
  return { ok: true };
}

/**
 * Decide an agent's RELEASE marker. Only the live claimant may release (no
 * admin bypass on the agent path); status/owner are untouched.
 */
export function planAgentRelease({
  task = null,
  agent = null,
  room = null,
  turnRoomId = null,
  agentTenant = null,
  roomTenant = null,
  taskTenant = null,
  now = Date.now(),
} = {}) {
  const context = planAgentTaskContext({
    task,
    agent,
    room,
    turnRoomId,
    agentTenant,
    roomTenant,
    taskTenant,
  });
  if (context.error) return context;
  const planned = planTaskRelease({ task, agentId: context.agentId, isAdmin: false, now });
  if (planned.error) return planned;
  return { taskId: cleanId(task.id), agentId: context.agentId, patch: planned.patch };
}

/**
 * Changing the owner invalidates a live claim/assignee held by somebody else.
 * Returns the internal patch fragment the PATCH route should merge. A claim
 * that already belongs to the new owner is coherent and stays.
 */
function interruptedTaskRecovery(task, now) {
  if (
    task.status === "active" ||
    (task.status === "blocked" && ["agent_paused", "agent_deleted"].includes(task.blockedReason))
  ) {
    return {
      status: "pending",
      dueAt: new Date(now).toISOString(),
      needsAttention: false,
      blockedReason: null,
      lastError: null,
    };
  }
  return {};
}

export function planTaskOwnerChange({ task = null, ownerId, now = Date.now() } = {}) {
  if (!task) return error(404, "task not found");
  // null/"" would clear the owner while the old claim/assignee stays behind.
  // Reject it the same way the route rejects an empty owner.
  if (ownerId === null || ownerId === "") {
    if (cleanId(task.owner)) return error(400, "owner cannot be cleared");
    return { changed: false, patch: {} };
  }
  const next = cleanId(ownerId);
  if (!next || next === cleanId(task.owner)) return { changed: false, patch: {} };
  const claimant = cleanId(task.claim?.agentId);
  if (claimant && claimant !== next) {
    return {
      changed: true,
      patch: { claim: null, assignee: null, ...interruptedTaskRecovery(task, now) },
    };
  }
  if (!claimant && cleanId(task.assignee) && cleanId(task.assignee) !== next) {
    return { changed: true, patch: { assignee: null, ...interruptedTaskRecovery(task, now) } };
  }
  return { changed: true, patch: {} };
}

/**
 * Reset patch for retrying a failed/blocked task. A retry must clear the
 * cumulative verification failure count; otherwise a previously verify-blocked
 * task would block again on its next single failure.
 */
export function planTaskRetryReset(now = Date.now()) {
  return {
    status: "pending",
    dueAt: new Date(now).toISOString(),
    retryCount: 0,
    needsAttention: false,
    lastError: null,
    verificationFailures: 0,
    verificationFailed: false,
  };
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

/**
 * Deterministic auto idempotency key for decompose when the caller omits one.
 * The key covers the parent and the (canonicalized) child specs, so a retry
 * after a lost response replays the recorded batch instead of creating
 * duplicates. Array order is preserved because it defines the batch.
 */
export function stableDecomposeKey({ parentId = null, children = [] } = {}) {
  const payload = canonicalValue({
    parentId: cleanId(parentId),
    children: Array.isArray(children) ? children : [],
  });
  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
  return `auto-${digest}`;
}

const TASK_AUDIT_PRIVATE_FIELDS = ["childIds", "idempotencyKey", "decompositionKeys"];

/** Task event payloads must not expose internal decomposition bookkeeping. */
export function sanitizeTaskAuditEntry(entry = {}) {
  const safe = { ...entry };
  for (const field of TASK_AUDIT_PRIVATE_FIELDS) delete safe[field];
  return safe;
}

/**
 * Fields a human PATCH may edit. State/verification/claim/artifact/provenance
 * fields are deliberately absent: DONE/verify/claim/release/room/archive/
 * artifacts have dedicated routes, and internal bookkeeping must never be
 * writable through the generic task PATCH.
 */
export const TASK_PATCH_FIELDS = Object.freeze([
  "title",
  "description",
  "owner",
  "roomId",
  "dueAt",
  "intervalMinutes",
  "cron",
  "timezone",
  "maxRetries",
  "retryBackoffMinutes",
  "priority",
  "dependsOn",
  "needsAttention",
  "status",
  "parentId",
  "goalId",
  "workspaceId",
  "workspaceMode",
]);

export function planTaskPatch({ body = {}, task = null } = {}) {
  const input = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const allowed = new Set(TASK_PATCH_FIELDS);
  const unknown = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknown.length) {
    return error(400, `task field(s) cannot be patched: ${unknown.join(", ")}`);
  }
  if (input.workspaceMode !== undefined && !["rw", "ro"].includes(String(input.workspaceMode))) {
    return error(400, 'workspaceMode must be "rw" or "ro"');
  }
  if (
    (input.workspaceId !== undefined || input.workspaceMode !== undefined) &&
    task?.claim &&
    isClaimActive(task.claim)
  ) {
    return error(409, "cannot change a workspace while the task has an active claim");
  }
  const patch = {};
  for (const key of TASK_PATCH_FIELDS) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  return { patch };
}

/**
 * Human-facing delete blockers for a task subtree. Awaiting work must be
 * verified or cancelled explicitly; only active work is described as active.
 */
export function planTaskDeleteBlockers({ rows = [] } = {}) {
  const blockers = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    if (row.claim) blockers.push(`${row.id} is claimed; release or cancel it first`);
    if (row.status === "awaiting") {
      blockers.push(`${row.id} is awaiting verification; verify it or cancel it first`);
    } else if (row.status === "active") {
      blockers.push(`${row.id} is active; cancel it first`);
    }
  }
  return blockers;
}

/** Caller tenant must match every referenced room/agent/task tenant. */
export function planTaskTenantAccess({
  user = null,
  room = null,
  owner = null,
  taskTenant = null,
  authEnabled = true,
} = {}) {
  if (!authEnabled || !user) return { ok: true };
  const tenant = cleanId(user.tenantId) || "default";
  if (room && (cleanId(room.tenantId) || "default") !== tenant) return error(404, "room not found");
  if (owner && (cleanId(owner.tenantId) || "default") !== tenant) return error(404, "agent not found");
  if (taskTenant && cleanId(taskTenant) !== tenant) return error(404, "task not found");
  return { ok: true };
}

/** Archive only when no other task in the same room is still open. */
export function planRoomArchiveSafety({ task = null, room = null, tasks = [] } = {}) {
  if (!task || !room) return { ok: true };
  const openTaskIds = (Array.isArray(tasks) ? tasks : [])
    .filter(
      (item) =>
        item &&
        item.id !== task.id &&
        item.roomId === room.id &&
        !["done", "cancelled"].includes(item.status),
    )
    .map((item) => cleanId(item.id))
    .filter(Boolean);
  if (openTaskIds.length) {
    return error(409, "room still has open tasks", { openTaskIds });
  }
  return { ok: true };
}

/**
 * Manual PATCH status=done rules. This is an admin/manager override, but it
 * still must not close a parent with cancelled/unfinished children, and it
 * cannot bypass an unverified acceptance gate.
 */
export function planManualDone({ task = null, children = [] } = {}) {
  if (!task) return error(404, "task not found");
  const list = (Array.isArray(children) ? children : []).filter(Boolean);
  const cancelled = list.filter((child) => child.status === "cancelled").map((child) => cleanId(child.id));
  if (cancelled.length) {
    return error(409, "a child task was cancelled", { cancelledChildren: cancelled });
  }
  const unfinished = list.filter((child) => child.status !== "done").map((child) => cleanId(child.id));
  if (unfinished.length) {
    return error(409, "task has unfinished children", { waitingOnChildren: unfinished });
  }
  if (hasAcceptance(task.acceptance) && !cleanId(task.verifiedAt)) {
    return error(409, "task acceptance requires verification");
  }
  return { status: "done" };
}

/**
 * DONE/completion transition for a leaf or parent. `completionPlan` is the
 * single rule set: a cancelled child blocks the parent, unfinished children
 * defer the DONE, acceptance leads to awaiting verification, and only a clean
 * subtree closes as done. A parent with unfinished children is never closed.
 */
export function planTaskDone({ task = null, children = [] } = {}) {
  if (!task) return error(404, "task not found");
  const plan = completionPlan(task, children);
  if (plan.action === "blocked") {
    return {
      action: "blocked",
      patch: plan.patch,
      cancelledChildren: plan.cancelledChildren,
      reason: plan.reason,
    };
  }
  if (plan.action === "waiting") {
    return {
      action: "waiting",
      patch: null,
      waitingOnChildren: plan.waitingOnChildren,
      reason: plan.reason,
    };
  }
  if (plan.action === "awaiting_verification") {
    // Entering verification ends the worker's lease; the verifier is somebody
    // else and the owner check in planTaskVerify keys off owner, not assignee.
    // A previous verification block no longer applies to the new cycle.
    return {
      action: "awaiting_verification",
      patch: { ...plan.patch, claim: null, assignee: null, verificationFailed: false },
      reason: plan.reason,
    };
  }
  return { action: "done", patch: { ...plan.patch, verificationFailed: false }, reason: plan.reason };
}

/**
 * Decide a verification request. Only an awaiting task (acceptance) or a task
 * with children may be verified. The verifier must be a real room member and
 * must not be the owner, assignee, or active claimant; a human admin may
 * verify without an agent identity.
 *
 * pass: acceptance must be met (planAcceptance + evidence/artifacts); status
 *       becomes done with verifiedAt/verifiedBy/verification.
 * fail: the claim is cleared, the task returns to pending, and two cumulative
 *       failures block it and raise needsAttention.
 *
 * The verification record carries `failures` (array of failure entries) so the
 * task UI can show fail history without a second field.
 */
export function planTaskVerify({
  task = null,
  children = [],
  verdict = null,
  agent = null,
  room = null,
  verifierId = null,
  isAdmin = false,
  evidence = [],
  now = Date.now(),
} = {}) {
  if (!task) return error(404, "task not found");
  const cleanVerdict = cleanId(verdict).toLowerCase();
  if (cleanVerdict !== "pass" && cleanVerdict !== "fail") {
    return error(400, "verdict must be pass or fail");
  }
  if (task.status === "done" || task.status === "cancelled") {
    return error(409, `task is ${task.status}`);
  }
  const childList = (Array.isArray(children) ? children : []).filter(Boolean);
  const hasChildren = childList.length > 0;
  if (!hasChildren && task.status !== "awaiting") {
    return error(409, "task is not awaiting verification");
  }
  if (hasChildren) {
    const cancelled = childList.filter((child) => child.status === "cancelled").map((child) => child.id);
    if (cancelled.length) {
      return error(409, "a child task was cancelled; the parent cannot be verified", {
        cancelledChildren: cancelled,
      });
    }
    const unfinished = childList.filter((child) => child.status !== "done").map((child) => child.id);
    if (unfinished.length) {
      return error(409, "task has unfinished children", { waitingOnChildren: unfinished });
    }
  }
  const id = cleanId(verifierId);
  if (!id) return error(400, "verifier required");
  if (agent) {
    if (agent.status === "deleted") return error(400, "verifier agent not found");
    if (!cleanId(task.roomId)) return error(409, "task is not bound to a room");
    if (!room) return error(409, "task room is missing");
    const members = Array.isArray(room.memberIds) ? room.memberIds : [];
    if (!members.includes(agent.id)) {
      return error(403, "verifier is not a member of the task room");
    }
  } else if (!isAdmin) {
    return error(403, "admin required to verify without an agent");
  }
  const forbidden = new Set([task.owner, task.assignee, task.claim?.agentId].map(cleanId).filter(Boolean));
  if (forbidden.has(id)) {
    return error(409, "verifier must be independent of the task owner/claimant");
  }
  const namedVerifier = cleanId(task.acceptance?.verifier);
  // The acceptance constraint applies to human admins too: an explicit named
  // verifier must be the one to sign off.
  if (namedVerifier && namedVerifier !== id) {
    return error(409, `acceptance names a different verifier: ${namedVerifier}`);
  }
  const at = new Date(now).toISOString();
  const proofs = evidenceList(evidence);
  const history = Array.isArray(task.verificationHistory) ? task.verificationHistory.slice(-49) : [];

  if (cleanVerdict === "pass") {
    const acceptance = planAcceptance({
      task,
      artifactIds: task.artifactIds ?? [],
      evidence: proofs,
    });
    if (!acceptance.met) {
      return error(400, `acceptance not met: ${acceptance.reason}`, { missing: acceptance.missing });
    }
    const verification = {
      verdict: "pass",
      evidence: proofs.length ? proofs : null,
      at,
      by: id,
    };
    return {
      action: "pass",
      failures: 0,
      verification,
      patch: {
        status: "done",
        verifiedAt: at,
        verifiedBy: id,
        verification,
        verificationHistory: [...history, verification],
        verificationFailures: 0,
        verificationFailed: false,
        claim: null,
        assignee: null,
        needsAttention: false,
      },
    };
  }

  const previousFailures = Array.isArray(task.verification?.failures) ? task.verification.failures : [];
  const failure = { at, by: id, evidence: proofs.length ? proofs : null };
  const failures = [...previousFailures, failure].slice(-20);
  const failureCount = (Number(task.verificationFailures) || 0) + 1;
  const blocked = failureCount >= 2;
  const verification = { verdict: "fail", evidence: proofs.length ? proofs : null, at, by: id, failures };
  return {
    action: "fail",
    failures: failureCount,
    blocked,
    verification,
    patch: {
      status: blocked ? "blocked" : "pending",
      claim: null,
      assignee: null,
      needsAttention: blocked,
      // Mark the block source explicitly: verification blocks carry no
      // lastError and must not be treated as child-derived by roll-up.
      verificationFailed: blocked,
      verificationFailures: failureCount,
      verification,
      verificationHistory: [...history, verification],
    },
  };
}

/**
 * Recompute ancestors after a child changed. Walk parent links bottom-up and
 * return the patches the caller should persist:
 * - any cancelled child -> blocked + needsAttention
 * - all children done -> pending (or awaiting when the parent has acceptance)
 * - a child reopened under an awaiting parent -> back to pending
 * Terminal parents (done/cancelled) are never rewritten or walked past.
 *
 * `includeSelf` starts the walk at `childId` itself instead of its parent. A
 * re-parented child needs this to recompute the old parent that just lost its
 * last child (the moved task is no longer in that parent's children list).
 *
 * Blocks with an explicit source are never cleared here: `lastError` marks an
 * agent/owner block and `verificationFailed` marks two failed verifications.
 * Only child-derived blocks (no source) are lifted.
 */
export function planAncestorRollup({
  tasks = [],
  childId = null,
  includeSelf = false,
  tenantOf = null,
  childTenant = null,
} = {}) {
  const byId = new Map();
  const childrenOf = new Map();
  for (const task of tasks) {
    if (!task || !task.id) continue;
    byId.set(cleanId(task.id), task);
    const parentId = cleanId(task.parentId);
    if (!parentId) continue;
    if (!childrenOf.has(parentId)) childrenOf.set(parentId, []);
    childrenOf.get(parentId).push(task);
  }
  const startId = cleanId(childId);
  if (!startId || !byId.has(startId)) return [];
  const overrides = new Map();
  const patches = [];
  // Without includeSelf the start task is never its own ancestor; with it, the
  // start id is added while processing so a cycle cannot revisit it.
  const seen = new Set(includeSelf ? [] : [startId]);
  const statusOf = (taskId) =>
    overrides.has(cleanId(taskId)) ? overrides.get(cleanId(taskId)) : byId.get(cleanId(taskId))?.status;
  let node = byId.get(startId);
  let processSelf = includeSelf;
  while (node) {
    const parentId = processSelf ? cleanId(node.id) : cleanId(node.parentId);
    processSelf = false;
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    if (typeof tenantOf === "function") {
      const parentTenant = cleanId(tenantOf(parent));
      const currentTenant = cleanId(childTenant);
      // Never patch across a tenant boundary, and fail closed when either side
      // cannot prove its tenant.
      if (!parentTenant || !currentTenant || parentTenant !== currentTenant) break;
    }
    if (parent.status === "done" || parent.status === "cancelled") break;
    // A parent that lost its last child has an empty list; it still needs a
    // recompute (the "all children done" branch below treats it as finished).
    const kids = childrenOf.get(parentId) ?? [];
    const statuses = kids.map((kid) => statusOf(kid.id));
    const sourceBlocked =
      parent.status === "blocked" &&
      (parent.verificationFailed === true || Boolean(cleanId(parent.lastError)));
    let patch = null;
    if (statuses.includes("cancelled")) {
      if (parent.status !== "blocked" || parent.needsAttention !== true) {
        patch = { status: "blocked", needsAttention: true };
      }
    } else if (statuses.every((status) => status === "done")) {
      if (!sourceBlocked) {
        const next = hasAcceptance(parent.acceptance) ? "awaiting" : "pending";
        if (parent.status !== next || parent.needsAttention) {
          patch = { status: next, needsAttention: false };
        }
      }
    } else if (parent.status === "awaiting") {
      // A child was reopened (verification failed); the parent is no longer
      // awaiting verification.
      patch = { status: "pending" };
    } else if (
      parent.status === "blocked" &&
      parent.needsAttention === true &&
      parent.verificationFailed !== true &&
      !cleanId(parent.lastError)
    ) {
      // A child-derived block (cancelled child) can be lifted once no child is
      // cancelled. An agent/owner block carries lastError, a verification block
      // carries verificationFailed; neither is ours to clear.
      patch = { status: "pending", needsAttention: false };
    }
    if (patch) {
      patches.push({ taskId: parent.id, patch, action: patch.status });
      overrides.set(parentId, patch.status);
    }
    node = parent;
  }
  return patches;
}

/**
 * ASSIGN is a live agent-to-agent handoff: it starts now. A due time in the
 * marker is informational only and must not park the task until later.
 */
export function assignedTaskDueAt(now = Date.now()) {
  return new Date(now).toISOString();
}

/**
 * Pick at most one unscheduled pending task for each currently idle agent.
 * Scheduler-owned dueAt/retry windows remain authoritative; this heartbeat only
 * recovers work that otherwise has no future trigger.
 */
export function planIdleTaskHeartbeat({
  tasks = [],
  idleAgentIds = [],
  lastHeartbeatAt = new Map(),
  now = Date.now(),
  cooldownMs = 5 * 60_000,
} = {}) {
  const idle = new Set(idleAgentIds.map(String));
  const last = lastHeartbeatAt instanceof Map ? lastHeartbeatAt : new Map(Object.entries(lastHeartbeatAt));
  const cooldown = Math.max(0, Number(cooldownMs) || 0);
  const byOwner = new Map();
  const candidates = (Array.isArray(tasks) ? tasks : [])
    .filter(
      (task) =>
        task?.status === "pending" &&
        task.owner &&
        !task.dueAt &&
        !task.claim &&
        !task.needsAttention &&
        idle.has(String(task.owner)),
    )
    .filter((task) => now - Number(last.get(task.owner) ?? 0) >= cooldown)
    .sort(
      (left, right) =>
        Number(right.priority ?? 0) - Number(left.priority ?? 0) ||
        String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? "")) ||
        String(left.id).localeCompare(String(right.id)),
    );
  for (const task of candidates) {
    if (!byOwner.has(task.owner)) byOwner.set(task.owner, task);
  }
  return [...byOwner.values()];
}

// ---------------------------------------------------------------------------
// R-KNOWLEDGE-01 S2: deterministic task/verification -> experience candidates.
// Pure helpers shared by real-time hooks and the handoff catch-up scanner.
// ---------------------------------------------------------------------------

const EXPERIENCE_OUTCOME_MARKER = { done: "DONE", blocked: "BLOCK", failed: "FAIL" };

function experienceSummaryText(value, max = 240) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function latestTaskVerification(task) {
  const history = Array.isArray(task?.verificationHistory) ? task.verificationHistory : [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry && ["pass", "fail"].includes(entry.verdict) && entry.at) return entry;
  }
  const current = task?.verification;
  if (current && ["pass", "fail"].includes(current.verdict) && current.at) return current;
  return null;
}

export function latestAgentOutcomeCheckpoint(task, outcome) {
  const marker = EXPERIENCE_OUTCOME_MARKER[outcome];
  if (!marker) return null;
  const checkpoints = Array.isArray(task?.checkpoints) ? task.checkpoints : [];
  for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
    const checkpoint = checkpoints[index];
    const match = /^agent (DONE|BLOCK|FAIL):\s*([\s\S]*)$/.exec(String(checkpoint?.text ?? "").trim());
    if (!match || match[1] !== marker) continue;
    const summary = experienceSummaryText(match[2]);
    if (!summary) return null;
    return { summary, ts: checkpoint.ts ?? null };
  }
  return null;
}

export function deriveTaskOutcomeCandidate({
  task,
  agentId,
  summary,
  outcome = null,
  now = Date.now(),
  roomId = null,
} = {}) {
  if (!task || !agentId || task.owner !== agentId) return null;
  if (task.intervalMinutes > 0 || task.cron) return null;
  const resolvedOutcome = outcome ?? task.status;
  if (!["done", "blocked", "failed"].includes(resolvedOutcome)) return null;
  if (task.status !== resolvedOutcome) return null;
  const cleanSummary = experienceSummaryText(summary);
  if (!cleanSummary) return null;
  const title = experienceSummaryText(task.title || task.id, 200) || task.id;
  const template =
    resolvedOutcome === "done"
      ? `任务「${title}」完成（未验收）：${cleanSummary}`
      : resolvedOutcome === "blocked"
        ? `任务「${title}」阻塞：${cleanSummary}`
        : `任务「${title}」失败：${cleanSummary}`;
  const sourceAt = task.updatedAt || new Date(now).toISOString();
  const raw = {
    kind: "lesson",
    key: resolvedOutcome === "done" ? `task:${task.id}:outcome` : `task:${task.id}:failure`,
    summary: template,
    origin: "task_outcome",
    sources: [
      {
        type: "task",
        id: `task:${task.id}`,
        principal: `agent:${agentId}`,
        at: sourceAt,
      },
    ],
  };
  const scopeRoomId = roomId ?? task.roomId ?? null;
  if (scopeRoomId) raw.roomId = scopeRoomId;
  return raw;
}

export function deriveTaskVerificationCandidate({
  task,
  agentId,
  verification = null,
  failures = null,
  blocked = null,
  by = null,
  agents = null,
  now = Date.now(),
  roomId = null,
} = {}) {
  if (!task || !agentId || task.owner !== agentId) return null;
  const record = verification ?? latestTaskVerification(task);
  if (!record || !["pass", "fail"].includes(record.verdict) || !record.at) return null;
  const rawBy = String(record.by ?? by ?? "").trim();
  const verifierPrincipal = resolvePrincipal(rawBy, { agents });
  const byLabel = rawBy || "unknown";
  const title = experienceSummaryText(task.title || task.id, 200) || task.id;
  const historyFailures = Array.isArray(task.verificationHistory)
    ? task.verificationHistory.filter((entry) => entry?.verdict === "fail").length
    : 0;
  const failCount = Number(failures) || Number(task.verificationFailures) || historyFailures || 1;
  const isBlocked = Boolean(blocked ?? task.verificationFailed ?? false);
  const summary =
    record.verdict === "pass"
      ? `任务「${title}」验收通过（验收人 ${byLabel}）：已完成`
      : `任务「${title}」验收失败（第 ${failCount} 次${isBlocked ? "，已阻断" : ""}）：验收未通过`;
  const sourceAt = task.updatedAt || new Date(now).toISOString();
  const raw = {
    kind: "lesson",
    key: `task:${task.id}:verify`,
    summary,
    origin: "verified_outcome",
    verifierPrincipal,
    sources: [
      {
        type: "task",
        id: `task:${task.id}`,
        principal: `agent:${agentId}`,
        at: sourceAt,
      },
      {
        type: "verify",
        id: `verify:${task.id}:${record.at}`,
        principal: verifierPrincipal,
        at: record.at,
      },
    ],
  };
  const scopeRoomId = roomId ?? task.roomId ?? null;
  if (scopeRoomId) raw.roomId = scopeRoomId;
  return raw;
}

export function deriveCatchupTaskEntries({
  task,
  agentId,
  agents = null,
  now = Date.now(),
  roomId = null,
} = {}) {
  if (!task || !agentId || task.owner !== agentId) return { outcome: null, verification: null };
  if (task.intervalMinutes > 0 || task.cron) return { outcome: null, verification: null };
  if (!["done", "blocked", "failed"].includes(task.status)) {
    return { outcome: null, verification: null };
  }
  const verification = latestTaskVerification(task);
  let verificationCandidate = null;
  if (verification) {
    verificationCandidate = deriveTaskVerificationCandidate({
      task,
      agentId,
      verification,
      failures:
        task.verificationFailures ||
        (Array.isArray(task.verificationHistory)
          ? task.verificationHistory.filter((entry) => entry?.verdict === "fail").length
          : 0),
      blocked: task.verificationFailed,
      agents,
      now,
      roomId,
    });
  }
  let outcomeCandidate = null;
  const checkpoint = latestAgentOutcomeCheckpoint(task, task.status);
  if (checkpoint?.summary) {
    const verificationAt = verification?.at ? Date.parse(verification.at) : NaN;
    const checkpointAt = checkpoint.ts ? Date.parse(checkpoint.ts) : NaN;
    const verificationCoversOutcome =
      Boolean(verification) &&
      Number.isFinite(verificationAt) &&
      Number.isFinite(checkpointAt) &&
      verificationAt >= checkpointAt;
    if (!verificationCoversOutcome) {
      outcomeCandidate = deriveTaskOutcomeCandidate({
        task,
        agentId,
        summary: checkpoint.summary,
        outcome: task.status,
        now,
        roomId,
      });
    }
  }
  return { outcome: outcomeCandidate, verification: verificationCandidate };
}
