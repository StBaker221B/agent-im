// Pure planners for the self-growing task graph (liquid organization).
//
// The ledger (app/tasks.mjs) persists tasks and the scheduler dispatches them;
// app/task-graph.mjs projects dependencies and claims. This module only decides
// what the wiring layer should create or archive. It performs no I/O, never
// mutates its inputs, and does not own agent turns, so the same plans can be
// reused by the API, the gateway, or a future scheduler.
//
// Errors use the same { error: { status, message } } shape as
// app/task-graph.mjs so a later route can return err.status directly.

import { TASK_MAX_DEPTH } from "./task-graph.mjs";

const MAX_CHILDREN = 20;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 8000;
const MAX_ACCEPTANCE = 2000;
const MAX_ROOM_NAME = 80;
const TERMINAL_STATUSES = new Set(["done", "cancelled"]);

function error(status, message) {
  return { error: { status, message } };
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function normalizeKind(value) {
  return cleanText(value).toLowerCase() === "verify" ? "verify" : "work";
}

function acceptanceText(value) {
  if (value && typeof value === "object") return cleanText(value.text ?? value.acceptance ?? "");
  return cleanText(value);
}

function acceptanceSpec(value) {
  if (value && typeof value === "object") {
    return {
      text: acceptanceText(value),
      // Strict: only true / "true" requires an artifact. "false", 1, "yes"
      // and other truthy-looking values do not.
      requireArtifact: value.requireArtifact === true || value.requireArtifact === "true",
    };
  }
  return { text: acceptanceText(value), requireArtifact: false };
}

/**
 * Child specs keep a plain string as text but preserve a structured
 * acceptance object (text/requireArtifact/verifier) so the ledger can store
 * the strict form. Invalid shapes degrade to null rather than throwing.
 */
function normalizeChildAcceptance(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string") return value.trim().slice(0, MAX_ACCEPTANCE) || null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const text = acceptanceText(value).slice(0, MAX_ACCEPTANCE);
  if (!text) return null;
  const acceptance = { text };
  if (value.requireArtifact === true || value.requireArtifact === "true") {
    acceptance.requireArtifact = true;
  }
  if (typeof value.verifier === "string" && value.verifier.trim()) {
    acceptance.verifier = value.verifier.trim().slice(0, 200);
  }
  return acceptance;
}

function nowMs(now) {
  const value = typeof now === "number" ? now : Date.parse(now);
  return Number.isFinite(value) ? value : Date.now();
}

function depthOf(parent, override) {
  const raw = override ?? parent?.depth ?? 0;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/** One rule for TASK and decompose: a lease mode can only tighten, never
 * widen. No inherited workspace means rw is irrelevant. */
export function inheritWorkspaceMode({
  parentWorkspaceId = null,
  parentWorkspaceMode = "rw",
  requestedMode = null,
} = {}) {
  if (!parentWorkspaceId) return "rw";
  return String(parentWorkspaceMode ?? "rw").toLowerCase() === "ro" ||
    String(requestedMode ?? "").toLowerCase() === "ro"
    ? "ro"
    : "rw";
}

function normalizeChildSpec(child, parent, fallbackRoomId, depth) {
  return {
    title: cleanText(child.title).slice(0, MAX_TITLE),
    description: String(child.description ?? "").slice(0, MAX_DESCRIPTION),
    owner: cleanText(child.owner) || null,
    acceptance: normalizeChildAcceptance(child.acceptance),
    kind: normalizeKind(child.kind),
    // Children live in the parent's task room. When the parent is unbound,
    // fall back to the room the decomposition was requested from (if any) so
    // the children are still claimable; the caller may override this.
    roomId: cleanText(parent.roomId) || cleanText(fallbackRoomId) || null,
    workspaceId: cleanText(child.workspaceId) || cleanText(parent.workspaceId) || null,
    workspaceMode:
      parent.workspaceMode === "ro"
        ? "ro"
        : cleanText(child.workspaceMode) === "ro" || cleanText(child.workspaceMode) === "rw"
          ? cleanText(child.workspaceMode)
          : "rw",
    parentId: cleanText(parent.id),
    depth,
    createdBy: cleanText(parent.createdBy) || null,
  };
}

/**
 * Plan a parent -> children decomposition.
 *
 * Validation: the parent must exist and carry an id, must not be done,
 * cancelled, or a verify task; it must be within the depth limit and must not
 * appear in its own ancestor chain. An `active` parent (a dispatched goal) is
 * rejected unless the caller passes `allowActive` after authorizing the actor;
 * its live claim is rejected unless `allowActiveClaim` is set as well. There
 * must be 1-20 children with non-empty titles.
 *
 * Depth is recomputed when the caller passes `ancestors` (direct parent first,
 * e.g. from `ancestorsOf(tasks, parent.id)`); a stored/API `parent.depth` is
 * then ignored. Without `ancestors`, `depth` / `parent.depth` is the legacy
 * fallback. D2 must pass the ledger-derived chain on every write. Child specs
 * always carry `depth = parentDepth + 1`, so the ledger records the real depth
 * instead of defaulting to 0 and silently disabling the depth limit.
 *
 * The parent is deliberately not marked done: it waits for its children. The
 * returned `parentPatch` turns the parent into a group (ownership, not
 * ordering) and bumps updatedAt; it never invents a status. `waitingOnChildren`
 * is the hint the wiring layer must honor: group tasks are not claimable, and
 * the parent must not complete or dispatch while any child is still open.
 *
 * `now` is used for the operation timestamp and the active-claim check.
 */
export function planDecompose({
  parent,
  children,
  room = null,
  depth = null,
  ancestors = null,
  allowActive = false,
  allowActiveClaim = false,
  now = Date.now(),
} = {}) {
  if (!parent) return error(404, "parent task not found");
  const parentId = cleanText(parent.id);
  if (!parentId) return error(400, "parent task id required");
  if (TERMINAL_STATUSES.has(parent.status)) {
    return error(409, `parent task is ${parent.status}`);
  }
  // A dispatched (active) goal may still be decomposed by an authorized
  // caller (owner/assignee/creator/admin/manager); the route/planner layer
  // owns that authorization. The same applies to its live claim.
  if (cleanText(parent.status) === "active" && !allowActive) {
    return error(409, "parent task is active");
  }
  if (cleanText(parent.kind) === "verify") {
    return error(409, "verify task cannot be decomposed");
  }
  if (cleanText(parent.parentId) === parentId) {
    return error(409, "parent task cannot be its own parent");
  }
  const hasAncestors = Array.isArray(ancestors);
  const ancestorIds = (hasAncestors ? ancestors : []).map(cleanText).filter(Boolean);
  const seenAncestors = new Set();
  for (const ancestorId of ancestorIds) {
    if (ancestorId === parentId) return error(409, "parent task is its own ancestor");
    if (seenAncestors.has(ancestorId)) return error(409, "ancestor chain contains a cycle");
    seenAncestors.add(ancestorId);
  }
  // When the caller supplies the ancestor chain (D2 should, from the ledger),
  // depth is recomputed from it and any stored/API depth is ignored. The
  // explicit depth argument is only a fallback for legacy pure callers.
  const parentDepth = hasAncestors ? ancestorIds.length : depthOf(parent, depth);
  if (parentDepth >= TASK_MAX_DEPTH) {
    return error(409, `task depth limit ${TASK_MAX_DEPTH} reached`);
  }
  const childDepth = parentDepth + 1;
  const at = nowMs(now);
  const leaseUntil = Number(parent.claim?.leaseUntil);
  if (
    !allowActiveClaim &&
    cleanText(parent.claim?.agentId) &&
    Number.isFinite(leaseUntil) &&
    leaseUntil > at
  ) {
    return error(409, "parent task has an active claim");
  }
  if (!Array.isArray(children)) return error(400, "children must be an array");
  if (children.length < 1 || children.length > MAX_CHILDREN) {
    return error(400, `decompose requires 1-${MAX_CHILDREN} children`);
  }
  const specs = [];
  for (const [index, child] of children.entries()) {
    if (!child || !cleanText(child.title)) {
      return error(400, `child ${index + 1} requires a title`);
    }
    specs.push(normalizeChildSpec(child, parent, room?.id ?? null, childDepth));
  }
  return {
    children: specs,
    parentPatch: { kind: "group", updatedAt: new Date(at).toISOString() },
    waitingOnChildren: true,
  };
}

/**
 * Decide whether a task needs a room projection.
 *
 * - done/cancelled task -> none (planArchiveRoom handles cleanup)
 * - bound to a room that still exists -> reuse
 * - bound to a missing room -> none; reconcile the stale binding first
 * - unbound but a project room is supplied -> reuse it (preferred: a stable
 *   project room plus task threads avoids room/session fragmentation)
 * - unbound, no project room, and owned/assigned -> create a temporary room
 *
 * This module cannot tell agents from humans, so the caller passes the
 * `members` it wants (typically the room where the task was created). The
 * owner/assignee are always included, deduplicated. `now` is accepted for
 * signature symmetry but the decision is clock-free.
 */
export function planTaskRoom({ task, existingRoom = null, projectRoom = null, members = [] } = {}) {
  if (!task) return { action: "none", reason: "task required" };
  if (TERMINAL_STATUSES.has(task.status)) {
    return { action: "none", reason: `task is ${task.status}` };
  }
  if (cleanText(task.roomId)) {
    const boundRoomId = cleanText(task.roomId);
    if (existingRoom) {
      if (cleanText(existingRoom.id) === boundRoomId) {
        return { action: "reuse", reason: "task already has a room", roomId: boundRoomId };
      }
      return { action: "none", reason: "existing room does not match the task binding" };
    }
    return { action: "none", reason: "task room is missing; reconcile the binding" };
  }
  const projectRoomId = cleanText(projectRoom?.id);
  if (projectRoomId) {
    return { action: "reuse", reason: "reuse the project room", roomId: projectRoomId };
  }
  const owner = cleanText(task.owner) || cleanText(task.assignee);
  if (!owner) return { action: "none", reason: "task has no owner or assignee" };
  const title = cleanText(task.title) || cleanText(task.id) || "未命名";
  const memberIds = [
    ...new Set(
      [task.assignee, task.owner, ...(Array.isArray(members) ? members : [])].map(cleanText).filter(Boolean),
    ),
  ];
  return {
    action: "create",
    reason: "task is unbound and has an owner",
    name: `任务：${title}`.slice(0, MAX_ROOM_NAME),
    memberIds,
    // The caller persists this so planArchiveRoom only ever archives rooms
    // this task created, never a shared project room.
    roomProvisioned: true,
  };
}

/**
 * Decide whether a task's room should be archived.
 *
 * Archive means pause + read-only + detach, never delete: identity, history,
 * and audit stay in the platform layer. Only a terminal task whose binding
 * points at this exact room is archived, and only when the room is dedicated
 * to this task (`task.roomProvisioned === true` or the room records
 * `createdByTaskId === task.id`). Shared project rooms are never archived, so
 * one finished task cannot freeze a room other tasks still use. `now` is
 * accepted for signature symmetry but the decision is clock-free.
 */
export function planArchiveRoom({ task, room } = {}) {
  if (!task) return { action: "none", reason: "task required" };
  if (!room?.id) return { action: "none", reason: "room required" };
  if (!TERMINAL_STATUSES.has(task.status)) {
    return { action: "none", reason: `task is ${task.status}` };
  }
  const roomId = cleanText(room.id);
  if (cleanText(task.roomId) !== roomId) {
    return { action: "none", reason: "task is bound to a different room" };
  }
  const dedicated = task.roomProvisioned === true || cleanText(room.createdByTaskId) === cleanText(task.id);
  if (!dedicated) {
    return { action: "none", reason: "room is shared; only task-provisioned rooms are archived" };
  }
  return {
    action: "archive",
    reason: `task is ${task.status}`,
    roomId,
    intent: { pause: true, readOnly: true, detach: true, delete: false },
  };
}

function hasEntry(value) {
  // Artifact ids and evidence pointers are strings; 0/false/{} are not proof.
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Minimal acceptance gate. `task.acceptance` may be the marker's free text or
 * a store object `{ text, requireArtifact?, verifier? }`.
 *
 * - no acceptance -> met
 * - requireArtifact -> at least one artifact pointer is required
 * - otherwise -> at least one artifact or evidence entry is required
 *
 * This is intentionally shallow: artifact ids are pointers, no content is
 * fetched. Independent verification (verifier != claimant/admin) and the
 * awaiting -> done transition belong to the wiring layer, not this planner.
 */
export function planAcceptance({ task, artifactIds = [], evidence = [] } = {}) {
  if (!task) return { met: false, missing: ["task"], reason: "task not found" };
  const acceptance = acceptanceSpec(task.acceptance);
  if (!acceptance.text) return { met: true, missing: [] };
  const artifacts = (Array.isArray(artifactIds) ? artifactIds : []).filter(hasEntry);
  const proofs = (Array.isArray(evidence) ? evidence : []).filter(hasEntry);
  if (acceptance.requireArtifact) {
    if (artifacts.length) return { met: true, missing: [] };
    return {
      met: false,
      missing: ["artifact"],
      reason: "acceptance requires an artifact",
    };
  }
  if (artifacts.length || proofs.length) return { met: true, missing: [] };
  return {
    met: false,
    missing: ["artifact-or-evidence"],
    reason: "acceptance is set but no artifact or evidence was provided",
  };
}
