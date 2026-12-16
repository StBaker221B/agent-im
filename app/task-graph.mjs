// Task graph projection for liquid organization.
//
// The task ledger stays the execution substrate: it persists tasks and the
// scheduler dispatches them. This module is pure and read-mostly; it turns a
// task list into a dependency graph and answers readiness/claim questions.
// It deliberately does not run tasks, create rooms, or own agent turns.

export const TASK_GRAPH_STATUSES = [
  "pending",
  "active",
  "awaiting",
  "blocked",
  "failed",
  "done",
  "cancelled",
];

const STATUS_SET = new Set(TASK_GRAPH_STATUSES);
const TERMINAL_STATUSES = new Set(["done", "cancelled"]);
const DONE = "done";
export const TASK_MAX_DEPTH = 8;

function taskId(value) {
  return String(value ?? "").trim();
}

function dependsOn(task) {
  return Array.isArray(task?.dependsOn) ? task.dependsOn.map(taskId).filter(Boolean) : [];
}

function parentIdOf(task) {
  return taskId(task?.parentId);
}

function parentLinks(task) {
  const id = parentIdOf(task);
  return id ? [id] : [];
}

function taskKind(task) {
  return taskId(task?.kind).toLowerCase();
}

function doneStatus(status) {
  return status === DONE;
}

/**
 * Depth per task recomputed from parent links, memoized for one graph build.
 * A root is 0, a dangling parent yields null, and a parent cycle yields
 * Infinity (reported separately as ancestorCycles).
 */
function computeDepths(byId) {
  const memo = new Map();
  const visiting = new Set();
  function visit(id) {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return Number.POSITIVE_INFINITY;
    const task = byId.get(id);
    if (!task) return null;
    const parent = parentIdOf(task);
    if (!parent) {
      memo.set(id, 0);
      return 0;
    }
    visiting.add(id);
    const parentDepth = visit(parent);
    visiting.delete(id);
    const depth =
      parentDepth === null
        ? null
        : parentDepth === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : parentDepth + 1;
    memo.set(id, depth);
    return depth;
  }
  for (const id of byId.keys()) visit(id);
  return memo;
}

/**
 * Single evaluation of a task against its graph. This is the source of truth
 * for readiness and claim blockers; the graph projection, the API claim route,
 * the scheduler, and completion code must all consume it instead of
 * re-deriving "group has unfinished children" independently.
 *
 * `graph` is a buildTaskGraph result (`children` + `statuses` are required for
 * child/parent checks). Returns:
 * - ready: may run (pending, no active claim, deps done, children done,
 *   parent not missing/done/cancelled, kind not group/verify)
 * - claimable: ready plus a room binding (claimers need a room to wake)
 * - blockers: explicit reasons the API must reject a claim
 * - unmetDependencies / unfinishedChildren / parentBlocker: raw reasons for
 *   scheduling, claim and UI
 *
 * `allowAgentId` treats a claim held by that agent as non-blocking, so the same
 * agent can renew its own lease, including after dispatch set status active.
 * A different claimant/agent still gets the status and claim blockers.
 */
export function taskEligibility(task, graph = {}, { now = Date.now(), allowAgentId = null } = {}) {
  const id = taskId(task?.id);
  const allowedAgentId = taskId(allowAgentId);
  const statuses = graph?.statuses ?? {};
  const kind = taskKind(task);
  const childIds = graph?.children?.[id] ?? [];
  const unfinishedChildren = childIds.filter((childId) => !doneStatus(statuses[childId]));
  const unmetDependencies = dependsOn(task).filter((dep) => !doneStatus(statuses[dep]));
  const parentId = parentIdOf(task);
  let parentBlocker = null;
  if (parentId) {
    if (!Object.prototype.hasOwnProperty.call(statuses, parentId)) {
      parentBlocker = { code: "parent", message: "parent task is missing", parentId };
    } else {
      const parentStatus = statuses[parentId];
      if (parentStatus === "done" || parentStatus === "cancelled") {
        parentBlocker = {
          code: "parent",
          message: `parent task is ${parentStatus}`,
          parentId,
          parentStatus,
        };
      }
    }
  }
  const activeClaim = isClaimActive(task?.claim, now);
  // A live claim blocks everybody except the claimant itself (renewal).
  const blockingClaim = activeClaim && task.claim.agentId !== allowedAgentId;
  // The acting agent may renew an active task it already holds, even after the
  // scheduler dispatched it (status active). Different agents stay blocked.
  const renewableActive =
    Boolean(allowedAgentId) && task?.status === "active" && task.claim?.agentId === allowedAgentId;
  const missingRoom = !taskId(task?.roomId);
  const blockers = [];
  if (!task) {
    blockers.push({ code: "task", message: "task required" });
  } else {
    if (task.status !== "pending" && !renewableActive) {
      blockers.push({ code: "status", message: `task is ${task.status}` });
    }
    if (blockingClaim) blockers.push({ code: "claim", message: `task is claimed by ${task.claim.agentId}` });
    if (kind === "group") blockers.push({ code: "kind", message: "group tasks cannot be claimed" });
    else if (kind === "verify") blockers.push({ code: "kind", message: "verify tasks cannot be claimed" });
    if (missingRoom) blockers.push({ code: "room", message: "task is not bound to a room" });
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
  }
  const ready =
    Boolean(task) &&
    task.status === "pending" &&
    !blockingClaim &&
    !unfinishedChildren.length &&
    !unmetDependencies.length &&
    !parentBlocker &&
    kind !== "group" &&
    kind !== "verify";
  return {
    id,
    kind,
    ready,
    claimable: Boolean(task) && blockers.length === 0,
    blockers,
    unmetDependencies,
    unfinishedChildren,
    missingRoom,
    parentId,
    parentBlocker,
  };
}

export function isClaimActive(claim, now = Date.now()) {
  if (!claim?.agentId) return false;
  const leaseUntil = Number(claim.leaseUntil);
  return Number.isFinite(leaseUntil) && leaseUntil > now;
}

function findCycles(byId, neighbors = dependsOn) {
  const color = new Map();
  const stack = [];
  const cycles = [];
  const seen = new Set();

  function visit(id) {
    color.set(id, "gray");
    stack.push(id);
    for (const dep of neighbors(byId.get(id))) {
      if (!byId.has(dep)) continue;
      if (color.get(dep) === "gray") {
        const start = stack.indexOf(dep);
        const cycle = [...stack.slice(start), dep];
        const key = [...cycle].sort().join("\u0000");
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cycle);
        }
      } else if (!color.get(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(id, "black");
  }

  for (const id of byId.keys()) {
    if (!color.get(id)) visit(id);
  }
  return cycles;
}

/**
 * Build a dependency and decomposition view over tasks.
 * - ready: pending, all dependencies done, no active claim, not group/verify,
 *   all children done, and the parent not missing/done/cancelled
 * - blocked: pending with unmet/missing dependencies, unfinished children,
 *   and/or a missing/terminal parent (`waitingOn` / `waitingOnChildren` /
 *   `waitingOnParent`)
 * - children/parents/decompositionEdges: single-parent tree (ownership);
 *   `dependsOn` remains the ordering relation
 * - roots = no dependency prerequisites; treeRoots = no parentId
 * - depthViolations recomputes depth from parent links and reports limit
 *   breaches or stored-depth mismatches; ancestorCycles/parentMissing are
 *   reported instead of thrown
 * - cycles/missingDeps are returned so the UI can explain them
 */
export function buildTaskGraph(tasks = [], now = Date.now()) {
  const byId = new Map();
  for (const task of tasks) {
    if (!task || !task.id) continue;
    const id = taskId(task.id);
    if (!STATUS_SET.has(task.status)) continue;
    byId.set(id, task);
  }

  const edges = [];
  const missingDeps = [];
  for (const [id, task] of byId) {
    for (const dep of dependsOn(task)) {
      if (!byId.has(dep)) missingDeps.push({ taskId: task.id, dependsOn: dep });
      else edges.push({ from: dep, to: id });
    }
  }

  const children = Object.create(null);
  const parents = Object.create(null);
  const statuses = Object.create(null);
  const decompositionEdges = [];
  const parentMissing = [];
  for (const [id, task] of byId) {
    statuses[id] = task.status;
    const parent = parentIdOf(task);
    if (!parent) continue;
    parents[id] = parent;
    if (!children[parent]) children[parent] = [];
    children[parent].push(id);
    if (byId.has(parent)) decompositionEdges.push({ from: id, to: parent });
    else parentMissing.push({ taskId: id, parentId: parent });
  }

  // Depth is recomputed from parent links. depthViolations reports both a
  // recomputed depth above the limit and a stored depth that disagrees with
  // the tree, so a stale marker/API depth cannot hide a too-deep chain.
  const depths = computeDepths(byId);
  const depthViolations = [];
  for (const [id, task] of byId) {
    const computed = depths.get(id);
    if (computed === null || computed === undefined || computed === Number.POSITIVE_INFINITY) continue;
    const storedRaw = task.depth;
    const stored = Number(storedRaw);
    if (computed > TASK_MAX_DEPTH) {
      depthViolations.push({
        taskId: id,
        depth: computed,
        storedDepth:
          storedRaw === undefined || storedRaw === null || !Number.isFinite(stored) ? null : stored,
        reason: "depth_limit",
      });
      continue;
    }
    if (storedRaw !== undefined && storedRaw !== null && (!Number.isInteger(stored) || stored !== computed)) {
      depthViolations.push({
        taskId: id,
        depth: computed,
        storedDepth: Number.isFinite(stored) ? stored : null,
        reason: "depth_mismatch",
      });
    }
  }

  // Active claims projected by the resource they hold. Only claims on
  // non-terminal tasks count; an expired lease holds nothing.
  const claimsByWorkspace = Object.create(null);
  const claimsByAgentRoom = Object.create(null);
  for (const task of byId.values()) {
    if (TERMINAL_STATUSES.has(task.status)) continue;
    if (!isClaimActive(task.claim, now)) continue;
    const claim = task.claim;
    const agentId = taskId(claim.agentId);
    if (!agentId) continue;
    const workspaceId = claim.workspaceId ?? task.workspaceId ?? null;
    const mode = claim.mode === "ro" ? "ro" : "rw";
    const roomId = task.roomId ? String(task.roomId) : "";
    if (workspaceId) {
      const key = String(workspaceId);
      (claimsByWorkspace[key] ??= []).push({
        taskId: taskId(task.id),
        agentId,
        roomId,
        mode,
      });
    }
    const key = `${agentId}\u0000${roomId}`;
    (claimsByAgentRoom[key] ??= []).push({
      taskId: taskId(task.id),
      workspaceId: workspaceId ?? null,
      mode,
    });
  }

  const ready = [];
  const blocked = [];
  for (const task of byId.values()) {
    if (task.status !== "pending") continue;
    if (isClaimActive(task.claim, now)) continue;
    const eligibility = taskEligibility(task, { children, statuses }, { now });
    const { unmetDependencies, unfinishedChildren, parentBlocker } = eligibility;
    if (unmetDependencies.length || unfinishedChildren.length || parentBlocker) {
      const entry = { taskId: task.id };
      if (unmetDependencies.length) entry.waitingOn = unmetDependencies;
      if (unfinishedChildren.length) entry.waitingOnChildren = unfinishedChildren;
      if (parentBlocker) {
        entry.waitingOnParent = parentBlocker.parentId;
        if (parentBlocker.parentStatus) entry.parentStatus = parentBlocker.parentStatus;
      }
      blocked.push(entry);
      continue;
    }
    if (eligibility.ready) ready.push(task.id);
  }

  return {
    nodes: [...byId.keys()],
    edges,
    // roots means "no dependency prerequisites"; treeRoots means "no parent".
    roots: [...byId.values()].filter((task) => !dependsOn(task).length).map((task) => task.id),
    treeRoots: [...byId.values()].filter((task) => !parentIdOf(task)).map((task) => task.id),
    ready,
    blocked,
    cycles: findCycles(byId),
    missingDeps,
    children,
    parents,
    decompositionEdges,
    parentMissing,
    depthViolations,
    ancestorCycles: findCycles(byId, parentLinks),
    statuses,
    claimsByWorkspace,
    claimsByAgentRoom,
  };
}

/**
 * Project only the tasks a caller may see. The caller owns the visibility
 * rule. Metadata (nodes/edges/children/parents) is limited to visible tasks,
 * but readiness is computed against the full ledger so hidden children,
 * dependencies, or terminal parents still block visible tasks. Hidden child
 * and parent ids are not added to `blocked`; `hiddenDependency: true` marks
 * the extra blocker. Invisible dependencies still appear in `missingDeps`.
 */
export function buildVisibleTaskGraph(tasks = [], visible = () => true, now = Date.now()) {
  const byId = new Map();
  for (const task of tasks) {
    if (!task || !task.id) continue;
    const id = taskId(task.id);
    if (!STATUS_SET.has(task.status)) continue;
    if (!visible(task)) continue;
    byId.set(id, task);
  }
  const visibleIds = new Set(byId.keys());
  // Metadata is projected to visible tasks, but readiness is evaluated against
  // the full ledger so a hidden child, dependency, or terminal parent still
  // blocks a visible task. Hidden child/parent ids are replaced by a
  // `hiddenDependency: true` marker; only visible ids are exposed.
  const projected = buildTaskGraph([...byId.values()], now);
  const full = buildTaskGraph(tasks, now);
  const ready = [];
  const blocked = [];
  for (const [id, task] of byId) {
    if (task.status !== "pending") continue;
    if (isClaimActive(task.claim, now)) continue;
    const eligibility = taskEligibility(task, full, { now });
    if (eligibility.ready) {
      ready.push(id);
      continue;
    }
    const { unmetDependencies, unfinishedChildren, parentBlocker } = eligibility;
    if (!unmetDependencies.length && !unfinishedChildren.length && !parentBlocker) continue;
    const entry = { taskId: id };
    // Dependency ids keep the historical missingDeps/waitingOn shape.
    if (unmetDependencies.length) entry.waitingOn = unmetDependencies;
    const visibleChildren = unfinishedChildren.filter((childId) => visibleIds.has(childId));
    if (visibleChildren.length) entry.waitingOnChildren = visibleChildren;
    if (visibleChildren.length < unfinishedChildren.length) entry.hiddenDependency = true;
    if (parentBlocker) {
      if (visibleIds.has(parentBlocker.parentId)) {
        entry.waitingOnParent = parentBlocker.parentId;
        if (parentBlocker.parentStatus) entry.parentStatus = parentBlocker.parentStatus;
      } else {
        entry.hiddenDependency = true;
      }
    }
    blocked.push(entry);
  }
  return { ...projected, ready, blocked };
}

/**
 * Ancestor chain of a task in the single-parent tree: direct parent first,
 * excluding the task itself. A cycle is closed by repeating its first id, so
 * callers can detect it with `chain.includes(task.id)`. A missing parent ends
 * the walk.
 */
export function ancestorsOf(tasks = [], startId) {
  const byId = new Map();
  for (const task of tasks) {
    if (!task || !task.id) continue;
    byId.set(taskId(task.id), task);
  }
  const start = taskId(startId);
  if (!start) return [];
  const chain = [];
  const seen = new Set([start]);
  let current = parentIdOf(byId.get(start));
  while (current) {
    chain.push(current);
    if (seen.has(current)) break;
    seen.add(current);
    const parent = byId.get(current);
    if (!parent) break;
    current = parentIdOf(parent);
  }
  return chain;
}

/**
 * Depth recomputed from the ancestor chain, never from a stored/API depth.
 * Returns the ancestor count; null for an unknown task or a dangling ancestor
 * (write paths must reject the parent); Infinity for a cycle (so write paths
 * can reject instead of persisting a broken tree).
 */
export function taskDepth(tasks = [], targetId) {
  const byId = new Map();
  for (const task of tasks) {
    if (!task || !task.id) continue;
    byId.set(taskId(task.id), task);
  }
  const start = taskId(targetId);
  if (!byId.has(start)) return null;
  const chain = ancestorsOf(tasks, start);
  const seen = new Set([start]);
  for (const id of chain) {
    if (seen.has(id)) return Number.POSITIVE_INFINITY;
    if (!byId.has(id)) return null;
    seen.add(id);
  }
  return chain.length;
}

/**
 * Explicit reasons the API must not claim `task`, using a graph produced by
 * buildTaskGraph. Returns [] when the claim may proceed. This is a thin alias
 * for taskEligibility so claim, scheduler, and completion code share one rule
 * set. Owner/assignee is not required: claiming an unowned, room-bound task
 * sets the owner.
 */
export function claimBlockers(task, graph = {}, { now = Date.now(), allowAgentId = null } = {}) {
  const blockers = [...taskEligibility(task, graph, { now, allowAgentId }).blockers];
  const id = taskId(task?.id);

  const workspaceId = task?.workspaceId ? String(task.workspaceId) : null;
  if (workspaceId) {
    const mode = task.workspaceMode === "ro" ? "ro" : "rw";
    const claims = (graph.claimsByWorkspace?.[workspaceId] ?? []).filter((claim) => claim.taskId !== id);
    if (mode === "rw" && claims.length) {
      blockers.push({
        code: "workspace_busy",
        message: `workspace is busy (held by ${claims[0].agentId})`,
      });
    } else if (mode === "ro" && claims.some((claim) => claim.mode === "rw")) {
      blockers.push({
        code: "workspace_busy",
        message: "workspace is write-locked by an active claim",
      });
    }
  }

  const agentId = taskId(allowAgentId ?? task?.assignee ?? task?.owner);
  if (agentId) {
    const roomId = task?.roomId ? String(task.roomId) : "";
    const claims = (graph.claimsByAgentRoom?.[`${agentId}\u0000${roomId}`] ?? []).filter(
      (claim) => claim.taskId !== id,
    );
    if (claims.length) {
      blockers.push({
        code: "agent_has_active_claim",
        message: "agent already has an active claim in this room",
      });
    }
  }
  return blockers;
}

function acceptanceRequired(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "object" && !Array.isArray(value)) {
    return String(value.text ?? "").trim().length > 0;
  }
  return false;
}

/**
 * Completion rules for a parent/leaf task, returned as a patch without
 * mutating anything. `children` are task records, not ids.
 * - any child cancelled -> blocked + needsAttention
 * - children not all done -> waiting
 * - acceptance present -> awaiting verification
 * - otherwise -> done
 */
export function completionPlan(task, children = []) {
  const list = (Array.isArray(children) ? children : []).filter(Boolean);
  const cancelled = list.filter((child) => child.status === "cancelled").map((child) => taskId(child.id));
  if (cancelled.length) {
    return {
      action: "blocked",
      patch: { status: "blocked", needsAttention: true },
      cancelledChildren: cancelled,
      reason: "a child task was cancelled",
    };
  }
  const unfinished = list.filter((child) => !doneStatus(child.status)).map((child) => taskId(child.id));
  if (unfinished.length) {
    return {
      action: "waiting",
      patch: null,
      waitingOnChildren: unfinished,
      reason: "children are not done",
    };
  }
  if (acceptanceRequired(task?.acceptance)) {
    return {
      action: "awaiting_verification",
      patch: { status: "awaiting" },
      reason: "acceptance requires verification",
    };
  }
  return { action: "done", patch: { status: "done" }, reason: "all children are done" };
}

/**
 * Claim a task for an agent. The caller is responsible for checking that the
 * task is ready (buildTaskGraph().ready). Claiming is deliberately separate
 * from starting: the scheduler still decides when to dispatch a turn.
 */
export function claimTask(
  task,
  agentId,
  { now = Date.now(), ttlMs = 15 * 60_000, allowRenew = false, workspaceId = null, mode = null } = {},
) {
  const id = taskId(agentId);
  if (!task?.id) return { error: "task required" };
  if (!id) return { error: "agentId required" };
  // A dispatched task is active; its current claimant may renew/extend the
  // lease. Other agents still fail closed.
  const renewable = allowRenew && task.status === "active" && task.claim?.agentId === id;
  if (task.status !== "pending" && !renewable) return { error: `task is ${task.status}` };
  if (isClaimActive(task.claim, now) && task.claim.agentId !== id) {
    return { error: `task is claimed by ${task.claim.agentId}` };
  }
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) return { error: "ttlMs must be positive" };

  let requestedMode = null;
  if (mode !== null && mode !== undefined && mode !== "") {
    requestedMode = String(mode).trim().toLowerCase();
    if (requestedMode !== "rw" && requestedMode !== "ro") {
      return { error: 'mode must be "rw" or "ro"' };
    }
  }
  const taskWorkspaceId = task.workspaceId ? String(task.workspaceId) : null;
  let requestedWorkspaceId = null;
  if (workspaceId !== null && workspaceId !== undefined && workspaceId !== "") {
    requestedWorkspaceId = String(workspaceId).trim();
  }
  if (requestedWorkspaceId && requestedWorkspaceId !== taskWorkspaceId) {
    return { error: "workspaceId does not match task.workspaceId" };
  }
  if (taskWorkspaceId && requestedMode && task.workspaceMode && requestedMode !== task.workspaceMode) {
    return { error: "mode does not match task.workspaceMode" };
  }

  const previous = task.claim ?? null;
  const effectiveWorkspaceId = requestedWorkspaceId ?? previous?.workspaceId ?? taskWorkspaceId ?? null;
  const effectiveMode = requestedMode ?? previous?.mode ?? (task.workspaceMode === "ro" ? "ro" : "rw");
  const previousEpoch = Number.isInteger(previous?.epoch) && previous.epoch >= 0 ? previous.epoch : 0;
  const counter = Math.max(Number.isInteger(task.claimEpoch) ? task.claimEpoch : 0, previousEpoch);
  const epoch = renewable ? Math.max(previousEpoch, 1) : counter + 1;

  return {
    task: {
      ...task,
      assignee: id,
      claimEpoch: Math.max(counter, epoch),
      claim: {
        agentId: id,
        claimedAt: new Date(now).toISOString(),
        leaseUntil: now + ttl,
        workspaceId: effectiveWorkspaceId,
        mode: effectiveMode,
        epoch,
      },
    },
  };
}

export function releaseClaim(task, agentId, now = Date.now()) {
  if (!task?.id) return { error: "task required" };
  const claim = task.claim;
  if (!claim) return { task: { ...task } };
  if (isClaimActive(claim, now) && claim.agentId !== taskId(agentId)) {
    return { error: "not the claimant" };
  }
  // An expired claim is releasable by anyone; a live one only by its owner.
  const next = { ...task };
  if (next.assignee === claim.agentId) delete next.assignee;
  delete next.claim;
  return { task: next };
}

/**
 * Decide whether the API may claim a task for an agent. Pure: the caller
 * loads the task/agent, enforces visibility and manage permission, then
 * persists the returned assignee/claim/owner through the task ledger.
 */
export function planTaskClaim({
  task,
  agent,
  agentId,
  ttlMs,
  workspace = null,
  agentReadOnly = false,
  now = Date.now(),
} = {}) {
  if (!task) return { error: { status: 404, message: "task not found" } };
  const id = taskId(agentId);
  if (!id) return { error: { status: 400, message: "agentId required" } };
  if (!agent || agent.status === "deleted") {
    return { error: { status: 400, message: "agent not found" } };
  }
  if (task.status !== "pending") {
    return { error: { status: 409, message: `task is ${task.status}` } };
  }
  if (!task.roomId) {
    return { error: { status: 400, message: "task is not bound to a room" } };
  }
  if (task.owner && task.owner !== id) {
    return { error: { status: 409, message: `task is owned by ${task.owner}` } };
  }
  if (task.workspaceId) {
    if (!workspace) return { error: { status: 409, message: "workspace not found" } };
    if (task.workspaceMode === "rw" && agentReadOnly) {
      return { error: { status: 409, message: "read-only agents cannot claim rw work" } };
    }
  }
  let ttl;
  if (ttlMs !== undefined && ttlMs !== null) {
    ttl = Number(ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) {
      return { error: { status: 400, message: "ttlMs must be positive" } };
    }
  }
  const claimed = claimTask(task, id, {
    now,
    workspaceId: task.workspaceId ?? null,
    mode: task.workspaceMode,
    ...(ttl === undefined ? {} : { ttlMs: ttl }),
  });
  if (claimed.error) return { error: { status: 409, message: claimed.error } };
  return { task: claimed.task, owner: task.owner ?? id };
}

/**
 * Decide whether the API may release a claim. Admins may release any claim;
 * otherwise only the claimant may release it. releaseClaim additionally
 * allows anyone to clear an expired claim, so the API permission check stays
 * here instead of relying on that internal rule.
 */
export function planTaskRelease({ task, agentId, isAdmin = false, now = Date.now() } = {}) {
  if (!task) return { error: { status: 404, message: "task not found" } };
  const claim = task.claim;
  if (!claim?.agentId) return { error: { status: 409, message: "task is not claimed" } };
  const id = taskId(agentId);
  if (!isAdmin) {
    if (!id) return { error: { status: 400, message: "agentId required" } };
    if (claim.agentId !== id) return { error: { status: 403, message: "not the claimant" } };
  }
  // An admin is not the claimant, so pass the claimant id through.
  const released = releaseClaim(task, isAdmin ? claim.agentId : id, now);
  if (released.error) return { error: { status: 409, message: released.error } };
  const patch = { assignee: null, claim: null };
  // Releasing mid-turn must not leave an active task without a worker; it
  // returns to the queue so somebody (including the same agent) can claim it.
  if (task.status === "active") patch.status = "pending";
  return { patch };
}

export function completeTask(task, summary = "") {
  if (!task?.id) return { error: "task required" };
  return {
    task: {
      ...task,
      status: "done",
      lastError: null,
      completedAt: new Date().toISOString(),
      completionSummary: String(summary ?? "")
        .trim()
        .slice(0, 4000),
    },
  };
}
