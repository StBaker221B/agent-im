// Decentralized task ledger / liquid-organization DAG.
//
// Task events are signed by the task's authority host (the creator's host
// until assigned, then the owner agent's home host). Only that host may emit
// state transitions; other hosts replicate the signed event DAG and compute the
// same task graph projection (parent/children, dependsOn, claim/lease,
// decomposition, verification).

import { compareEvents, sealEvent, sha256Hex, verifyEvent } from "./crypto.mjs";

// Keep in sync with app/task-graph.mjs TASK_MAX_DEPTH; the engine library
// intentionally does not import app code.
export const TASK_MAX_DEPTH = 8;

const TASK_KINDS = new Set(["task", "group", "verify"]);
const TERMINAL = new Set(["done", "cancelled"]);
const STATUSES = new Set(["pending", "active", "awaiting", "blocked", "failed", "done", "cancelled"]);

function clean(value, max = 8000) {
  return String(value ?? "").slice(0, max);
}

function acceptanceOf(value) {
  if (value && typeof value === "object") {
    const text = clean(value.text ?? value.acceptance ?? "", 2000).trim();
    return {
      ...(text ? { text } : {}),
      ...(value.requireArtifact === true || value.requireArtifact === "true"
        ? { requireArtifact: true }
        : {}),
      ...(value.verifier ? { verifier: clean(value.verifier, 200) } : {}),
    };
  }
  const text = clean(value, 2000).trim();
  return text ? { text } : null;
}

function normalizeDependsOn(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((id) => String(id).trim()).filter(Boolean))].slice(0, 20);
}

function childTaskId(eventId, index) {
  return `task_${sha256Hex(`${eventId}:${index}`).slice(0, 16)}`;
}

export function createTaskEvent(
  authorityIdentity,
  { roomId, state = null, type, data = {}, ts = Date.now(), parents } = {},
) {
  if (!authorityIdentity?.id || !authorityIdentity.privateKey)
    throw new Error("authority host identity required");
  if (!roomId) throw new Error("roomId required");
  const taskId = data?.taskId ?? data?.parentId;
  const task = taskId && state?.tasks ? state.tasks[taskId] : null;
  const authorityEpoch = type === "task.created" ? 0 : Number(task?.authorityEpoch ?? 0);
  return sealEvent(
    authorityIdentity,
    {
      roomId,
      authorityHost: authorityIdentity.id,
      type,
      lamport: Number(state?.lamport ?? 0) + 1,
      parents: parents ?? state?.heads ?? [],
      authorityEpoch,
      data,
    },
    { ts },
  );
}

export function createTaskCreatedEvent(
  authorityIdentity,
  roomId,
  input = {},
  { ts, parents, state = null } = {},
) {
  const kind = TASK_KINDS.has(String(input.kind ?? "").toLowerCase())
    ? String(input.kind).toLowerCase()
    : "task";
  return createTaskEvent(authorityIdentity, {
    roomId,
    state,
    type: "task.created",
    parents,
    ts,
    data: {
      title: clean(input.title, 200).trim(),
      description: clean(input.description, 8000),
      acceptance: acceptanceOf(input.acceptance),
      kind,
      parentId: input.parentId ?? null,
      dependsOn: normalizeDependsOn(input.dependsOn),
      owner: input.owner ?? null,
      assignee: input.assignee ?? null,
      workspaceMode: input.workspaceMode === "ro" ? "ro" : "rw",
      workspace: input.workspace ?? null,
      createdBy: input.createdBy ?? authorityIdentity.id,
    },
  });
}

export function createTaskDecomposeEvent(authorityIdentity, state, parentId, children = [], { ts } = {}) {
  const parent = state?.tasks?.[parentId];
  if (!parent) throw new Error("parent task not found");
  if (parent.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  const list = (Array.isArray(children) ? children : []).slice(0, 20);
  if (!list.length) throw new Error("children required");
  return createTaskEvent(authorityIdentity, {
    roomId: parent.roomId,
    state,
    type: "task.decomposed",
    ts,
    data: {
      parentId,
      children: list.map((child) => ({
        title: clean(child.title, 200).trim(),
        description: clean(child.description, 8000),
        acceptance: acceptanceOf(child.acceptance),
        kind: TASK_KINDS.has(String(child.kind ?? "").toLowerCase())
          ? String(child.kind).toLowerCase()
          : "task",
        dependsOn: normalizeDependsOn(child.dependsOn),
        owner: child.owner ?? null,
        workspaceMode: child.workspaceMode === "ro" ? "ro" : "rw",
      })),
    },
  });
}

export function createTaskUpdateEvent(authorityIdentity, state, taskId, patch = {}, { ts } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  const allowed = {};
  for (const key of [
    "title",
    "description",
    "acceptance",
    "dependsOn",
    "owner",
    "workspaceMode",
    "assignee",
  ]) {
    if (patch[key] !== undefined) {
      if (key === "acceptance") allowed[key] = acceptanceOf(patch[key]);
      else if (key === "dependsOn") allowed[key] = normalizeDependsOn(patch[key]);
      else if (key === "workspaceMode") allowed[key] = patch[key] === "ro" ? "ro" : "rw";
      else
        allowed[key] =
          typeof patch[key] === "string" ? clean(patch[key], key === "title" ? 200 : 8000) : patch[key];
    }
  }
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.updated",
    data: { taskId, patch: allowed },
    ts,
  });
}

export function createTaskAssignEvent(authorityIdentity, state, taskId, { agentId, homeHost, ts } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  if (!agentId || !homeHost) throw new Error("agentId and homeHost required");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.assigned",
    ts,
    data: { taskId, agentId: String(agentId), homeHost: String(homeHost) },
  });
}

export function createTaskAuthorityTransferEvent(
  authorityIdentity,
  state,
  taskId,
  newAuthorityHost,
  { ts } = {},
) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  if (!newAuthorityHost) throw new Error("newAuthorityHost required");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.authority.transfer",
    ts,
    data: { taskId, newAuthorityHost: String(newAuthorityHost) },
  });
}

export function createTaskClaimEvent(authorityIdentity, state, taskId, { agentId, leaseUntil, ts } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.claimed",
    ts,
    data: {
      taskId,
      agentId: String(agentId ?? ""),
      leaseUntil: Number(leaseUntil) || (ts ?? Date.now()) + 300_000,
    },
  });
}

export function createTaskRenewEvent(authorityIdentity, state, taskId, { agentId, leaseUntil, ts } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.renewed",
    ts,
    data: {
      taskId,
      agentId: String(agentId ?? ""),
      leaseUntil: Number(leaseUntil) || (ts ?? Date.now()) + 300_000,
    },
  });
}

export function createTaskReleaseEvent(authorityIdentity, state, taskId, { agentId, reason = "", ts } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.released",
    ts,
    data: { taskId, agentId: agentId ?? task.claim?.agentId ?? null, reason: clean(reason, 2000) },
  });
}

export function createTaskStatusEvent(authorityIdentity, state, taskId, status, { summary = "", ts } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  if (!["awaiting", "blocked", "failed"].includes(status)) throw new Error("invalid status");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.status",
    ts,
    data: { taskId, status, summary: clean(summary, 4000) },
  });
}

export function createTaskCompleteEvent(
  authorityIdentity,
  state,
  taskId,
  { summary = "", artifacts = [], ts } = {},
) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.completed",
    ts,
    data: {
      taskId,
      summary: clean(summary, 4000),
      artifacts: Array.isArray(artifacts) ? artifacts.slice(0, 50) : [],
    },
  });
}

export function createTaskCancelEvent(authorityIdentity, state, taskId, { reason = "", ts } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.cancelled",
    ts,
    data: { taskId, reason: clean(reason, 2000) },
  });
}

export function createTaskVerifiedEvent(
  authorityIdentity,
  state,
  taskId,
  { passed = false, evidence = [], verifier = null, ts } = {},
) {
  const task = state?.tasks?.[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityIdentity.id) throw new Error("not task authority");
  return createTaskEvent(authorityIdentity, {
    roomId: task.roomId,
    state,
    type: "task.verified",
    ts,
    data: {
      taskId,
      passed: Boolean(passed),
      evidence: Array.isArray(evidence) ? evidence.slice(0, 50) : [],
      verifier: verifier ?? null,
    },
  });
}

function sortTopologically(events) {
  const byId = new Map();
  for (const event of events) if (event?.id) byId.set(event.id, event);
  const marks = new Map();
  const ordered = [];
  function visit(event) {
    const mark = marks.get(event.id);
    if (mark === 2) return true;
    if (mark === 1) return false;
    marks.set(event.id, 1);
    for (const parent of event.parents ?? []) {
      const parentEvent = byId.get(parent);
      if (!parentEvent) return false;
      if (!visit(parentEvent)) return false;
    }
    marks.set(event.id, 2);
    ordered.push(event);
    return true;
  }
  const sorted = [...byId.values()].sort(compareEvents);
  const pending = [];
  for (const event of sorted) {
    if (marks.get(event.id) === 2) continue;
    const before = ordered.length;
    if (!visit(event)) {
      for (let i = before; i < ordered.length; i += 1) marks.set(ordered[i].id, 0);
      ordered.length = before;
      pending.push(event.id);
    }
  }
  let progressed = true;
  while (progressed && pending.length) {
    progressed = false;
    for (let i = 0; i < pending.length;) {
      const event = byId.get(pending[i]);
      const before = ordered.length;
      if (visit(event)) {
        pending.splice(i, 1);
        progressed = true;
      } else {
        for (let j = before; j < ordered.length; j += 1) marks.set(ordered[j].id, 0);
        ordered.length = before;
        i += 1;
      }
    }
  }
  return { ordered, pending };
}

function headsOf(events) {
  const referenced = new Set();
  for (const event of events) for (const parent of event.parents ?? []) referenced.add(parent);
  return events.filter((event) => !referenced.has(event.id)).map((event) => event.id);
}

function childIds(state, taskId) {
  return Object.values(state.tasks)
    .filter((task) => task.parentId === taskId)
    .map((task) => task.id);
}

function isClaimActive(claim, now) {
  return Boolean(claim && Number(claim.leaseUntil) > now && claim.agentId);
}

/**
 * Pure eligibility check matching the existing task-graph semantics: a ready
 * task is pending, has no active claim by someone else, has all dependencies
 * and children done, its parent is not terminal/missing, and it is not a
 * group/verify task. Tasks must be bound to a room.
 */
export function taskEligibility(state, taskId, { now = Date.now(), allowAgentId = null } = {}) {
  const task = state?.tasks?.[taskId];
  if (!task) return { ready: false, blockers: [{ code: "task", message: "task not found" }] };
  const blockers = [];
  const statuses = {};
  for (const [id, item] of Object.entries(state.tasks)) statuses[id] = item.status;
  const children = childIds(state, taskId);
  const unfinishedChildren = children.filter((childId) => state.tasks[childId]?.status !== "done");
  const unmetDependencies = (task.dependsOn ?? []).filter((depId) => state.tasks[depId]?.status !== "done");
  let parentBlocker = null;
  if (task.parentId) {
    const parent = state.tasks[task.parentId];
    if (!parent)
      parentBlocker = { code: "parent", message: "parent task is missing", parentId: task.parentId };
    else if (TERMINAL.has(parent.status)) {
      parentBlocker = {
        code: "parent",
        message: `parent task is ${parent.status}`,
        parentId: task.parentId,
        parentStatus: parent.status,
      };
    }
  }
  const activeClaim = isClaimActive(task.claim, now);
  const blockingClaim = activeClaim && task.claim.agentId !== allowAgentId;
  const renewableActive =
    Boolean(allowAgentId) && task.status === "active" && task.claim?.agentId === allowAgentId;
  if (!task.roomId) blockers.push({ code: "room", message: "task is not bound to a room" });
  if (task.status !== "pending" && !renewableActive)
    blockers.push({ code: "status", message: `task is ${task.status}` });
  if (blockingClaim) blockers.push({ code: "claim", message: `task is claimed by ${task.claim.agentId}` });
  if (task.kind === "group") blockers.push({ code: "kind", message: "group tasks cannot be claimed" });
  else if (task.kind === "verify") blockers.push({ code: "kind", message: "verify tasks cannot be claimed" });
  if (parentBlocker) blockers.push(parentBlocker);
  if (unfinishedChildren.length) {
    blockers.push({
      code: "children",
      message: "task has unfinished children",
      waitingOnChildren: unfinishedChildren,
    });
  }
  if (unmetDependencies.length) {
    blockers.push({
      code: "dependencies",
      message: "dependencies are not done",
      waitingOn: unmetDependencies,
    });
  }
  return {
    ready: blockers.length === 0,
    blockers,
    unmetDependencies,
    unfinishedChildren,
    parentBlocker,
    activeClaim,
  };
}

function applyEvent(state, event, hostKeys) {
  if (!event.type?.startsWith("task.")) throw new Error("not a task event");
  const authorityHost = event.authorityHost;
  const publicKey = hostKeys?.[authorityHost];
  if (!publicKey) throw new Error("unknown authority host");
  if (event.actor !== authorityHost) throw new Error("task event actor must be its authority host");
  if (!verifyEvent(event, publicKey)) throw new Error("invalid task event signature");
  if (event.roomId !== state.roomId) throw new Error("event belongs to another room");

  const type = event.type;
  const data = event.data ?? {};
  if (type === "task.created") {
    if (!clean(data.title, 200).trim()) throw new Error("task title required");
    const id = data.taskId && !state.tasks[data.taskId] ? String(data.taskId) : event.id;
    if (state.tasks[id]) throw new Error("task already exists");
    const parentId = data.parentId ?? null;
    let depth = 0;
    if (parentId) {
      const parent = state.tasks[parentId];
      if (!parent) throw new Error("parent task not found");
      depth = Number(parent.depth ?? 0) + 1;
      if (depth > TASK_MAX_DEPTH) throw new Error("task depth exceeded");
    }
    state.tasks[id] = {
      id,
      roomId: state.roomId,
      title: clean(data.title, 200).trim(),
      description: clean(data.description, 8000),
      acceptance: acceptanceOf(data.acceptance),
      kind: TASK_KINDS.has(data.kind) ? data.kind : "task",
      status: "pending",
      parentId,
      depth,
      dependsOn: normalizeDependsOn(data.dependsOn),
      owner: data.owner ?? null,
      assignee: data.assignee ?? null,
      claim: null,
      claimEpoch: 0,
      workspaceMode: data.workspaceMode === "ro" ? "ro" : "rw",
      workspace: data.workspace ?? null,
      authorityHost,
      authorityEpoch: 0,
      createdBy: data.createdBy ?? null,
      createdAt: event.ts ?? 0,
      updatedAt: event.ts ?? 0,
      completedAt: null,
      completionSummary: "",
      artifacts: [],
      verification: null,
      lastError: null,
    };
    state.order.push(id);
    return;
  }

  const taskId = String(data.taskId ?? data.parentId ?? "");
  const task = state.tasks[taskId];
  if (!task) throw new Error("task not found");
  if (task.authorityHost !== authorityHost) throw new Error("sender is not task authority");
  if (event.authorityEpoch !== undefined && Number(event.authorityEpoch) !== Number(task.authorityEpoch)) {
    throw new Error("stale authority epoch");
  }

  switch (type) {
    case "task.decomposed": {
      if (task.status === "done" || task.status === "cancelled") throw new Error("task is terminal");
      if (!Array.isArray(data.children) || !data.children.length) throw new Error("children required");
      const existingChildren = childIds(state, taskId);
      if (existingChildren.length + data.children.length > 20) throw new Error("too many child tasks");
      const depth = Number(task.depth ?? 0) + 1;
      if (depth > TASK_MAX_DEPTH) throw new Error("task depth exceeded");
      data.children.forEach((child, index) => {
        const id = childTaskId(event.id, index);
        if (state.tasks[id]) return;
        state.tasks[id] = {
          id,
          roomId: state.roomId,
          title: clean(child.title, 200).trim() || "subtask",
          description: clean(child.description, 8000),
          acceptance: acceptanceOf(child.acceptance),
          kind: TASK_KINDS.has(child.kind) ? child.kind : "task",
          status: "pending",
          parentId: taskId,
          depth,
          dependsOn: normalizeDependsOn(child.dependsOn),
          owner: child.owner ?? null,
          assignee: null,
          claim: null,
          claimEpoch: 0,
          workspaceMode: task.workspaceMode === "ro" ? "ro" : child.workspaceMode === "ro" ? "ro" : "rw",
          workspace: task.workspace,
          authorityHost,
          authorityEpoch: 0,
          createdBy: task.createdBy ?? null,
          createdAt: event.ts ?? 0,
          updatedAt: event.ts ?? 0,
          completedAt: null,
          completionSummary: "",
          artifacts: [],
          verification: null,
          lastError: null,
        };
        state.order.push(id);
      });
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.updated": {
      if (TERMINAL.has(task.status)) throw new Error("task is terminal");
      const patch = data.patch ?? {};
      for (const key of [
        "title",
        "description",
        "acceptance",
        "dependsOn",
        "owner",
        "workspaceMode",
        "assignee",
      ]) {
        if (patch[key] === undefined) continue;
        if (key === "dependsOn") {
          if (patch[key].includes(taskId)) throw new Error("task cannot depend on itself");
          task.dependsOn = normalizeDependsOn(patch[key]);
        } else if (key === "acceptance") task.acceptance = acceptanceOf(patch[key]);
        else task[key] = patch[key];
      }
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.assigned": {
      if (!data.agentId || !data.homeHost) throw new Error("agentId and homeHost required");
      if (!hostKeys[data.homeHost]) throw new Error("unknown home host");
      task.owner = String(data.agentId);
      task.assignee = String(data.agentId);
      if (task.claim) {
        task.claim = null;
        task.status = "pending";
      }
      task.authorityHost = String(data.homeHost);
      task.authorityEpoch = Number(task.authorityEpoch ?? 0) + 1;
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.authority.transfer": {
      if (!hostKeys[data.newAuthorityHost]) throw new Error("unknown new authority host");
      task.authorityHost = String(data.newAuthorityHost);
      task.authorityEpoch = Number(task.authorityEpoch ?? 0) + 1;
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.claimed": {
      if (task.kind === "group" || task.kind === "verify") throw new Error("task kind is not claimable");
      const agentId = String(data.agentId ?? "");
      if (!agentId) throw new Error("agentId required");
      if (task.owner && task.owner !== agentId) throw new Error("task is owned by another agent");
      const now = event.ts ?? Date.now();
      const eligibility = taskEligibility(state, taskId, { now, allowAgentId: agentId });
      if (!eligibility.ready) {
        throw new Error(`task not claimable: ${eligibility.blockers.map((b) => b.code).join(",")}`);
      }
      task.claimEpoch = Number(task.claimEpoch ?? 0) + 1;
      task.claim = {
        agentId,
        claimedAt: now,
        leaseUntil: Number(data.leaseUntil) || now + 300_000,
        epoch: task.claimEpoch,
      };
      task.status = "active";
      task.assignee = agentId;
      task.updatedAt = now;
      break;
    }
    case "task.renewed": {
      if (!task.claim) throw new Error("task is not claimed");
      const agentId = String(data.agentId ?? task.claim.agentId);
      if (agentId !== task.claim.agentId) throw new Error("not the claimant");
      task.claim.leaseUntil = Number(data.leaseUntil) || (event.ts ?? Date.now()) + 300_000;
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.released": {
      if (!task.claim) throw new Error("task is not claimed");
      if (data.agentId && data.agentId !== task.claim.agentId) throw new Error("not the claimant");
      task.claim = null;
      if (task.status === "active") task.status = "pending";
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.status": {
      if (!["awaiting", "blocked", "failed"].includes(data.status)) throw new Error("invalid status");
      if (TERMINAL.has(task.status)) throw new Error("task is terminal");
      task.status = data.status;
      task.lastError =
        data.status === "failed" || data.status === "blocked" ? clean(data.summary, 4000) : null;
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.completed": {
      if (TERMINAL.has(task.status)) throw new Error("task is terminal");
      const children = childIds(state, taskId);
      const unfinished = children.filter((childId) => state.tasks[childId]?.status !== "done");
      if (unfinished.length) throw new Error("children are not done");
      for (const dep of task.dependsOn ?? []) {
        if (state.tasks[dep]?.status !== "done") throw new Error("dependencies are not done");
      }
      const artifacts = Array.isArray(data.artifacts) ? data.artifacts.slice(0, 50) : [];
      if (task.kind === "verify" && !artifacts.length && task.acceptance?.requireArtifact) {
        throw new Error("verification task requires artifacts");
      }
      if (task.acceptance?.requireArtifact && !artifacts.length)
        throw new Error("acceptance requires artifact");
      task.status = "done";
      task.completedAt = event.ts ?? 0;
      task.completionSummary = clean(data.summary, 4000);
      task.artifacts = artifacts;
      task.claim = null;
      task.updatedAt = event.ts ?? 0;
      break;
    }
    case "task.cancelled": {
      if (TERMINAL.has(task.status)) throw new Error("task is terminal");
      task.status = "cancelled";
      task.claim = null;
      task.cancelReason = clean(data.reason, 2000);
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    case "task.verified": {
      task.verification = {
        passed: Boolean(data.passed),
        evidence: Array.isArray(data.evidence) ? data.evidence.slice(0, 50) : [],
        verifier: data.verifier ?? null,
        ts: event.ts ?? 0,
        eventId: event.id,
      };
      if (data.passed) {
        if (task.kind === "verify") task.status = "done";
      } else if (!TERMINAL.has(task.status)) {
        task.status = "blocked";
        task.lastError = "verification failed";
      }
      task.updatedAt = event.ts ?? task.updatedAt;
      break;
    }
    default:
      throw new Error(`unsupported task event: ${type}`);
  }
}

/**
 * Reduce signed task events for one room. `hostKeys` maps every authorized
 * authority host id to its public key (from the organization state).
 */
export function reduceTasks(roomId, events = [], { hostKeys = {} } = {}) {
  const state = {
    roomId,
    tasks: {},
    order: [],
    lamport: 0,
    events: [],
    heads: [],
    pending: [],
    rejected: [],
  };
  const relevant = (Array.isArray(events) ? events : []).filter(
    (event) => event && String(event.type ?? "").startsWith("task.") && event.roomId === roomId,
  );
  const { ordered, pending } = sortTopologically(relevant);
  for (const event of ordered) {
    try {
      applyEvent(state, event, hostKeys);
      state.events.push(event);
      state.lamport = Math.max(state.lamport, Number(event.lamport ?? 0));
      state.heads = headsOf(state.events);
    } catch (err) {
      state.rejected.push({ id: event.id, error: String(err?.message ?? err) });
    }
  }
  state.pending = pending;
  state.heads = headsOf(state.events);
  return state;
}

export function publicTaskState(state) {
  if (!state?.roomId) return null;
  return {
    roomId: state.roomId,
    tasks: state.order.map((id) => {
      const task = state.tasks[id];
      return {
        ...task,
        acceptance: task.acceptance ? { ...task.acceptance } : null,
        dependsOn: [...(task.dependsOn ?? [])],
        claim: task.claim ? { ...task.claim } : null,
        artifacts: [...(task.artifacts ?? [])],
        verification: task.verification ? { ...task.verification } : null,
      };
    }),
    eventCount: state.events.length,
    pendingCount: state.pending.length,
    rejectedCount: state.rejected.length,
  };
}
