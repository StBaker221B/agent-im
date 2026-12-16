// Pure helpers for the liquid-organization pilot runner (D4.1).
//
// No I/O and no process.env reads; the script validates env overrides and
// passes them in. Keeping these pure lets the pilot's selection/graph/metrics
// rules be unit-tested without a running app or Matrix.

export const MAX_PILOT_AGENTS = 3;

export function roleText(agent) {
  return [
    agent?.role,
    agent?.templateId,
    agent?.templateName,
    ...(agent?.roles ?? []),
    agent?.name,
    agent?.displayName,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function usableAgents(agents) {
  // Skip offline/dead agents; paused agents are usable because live mode
  // unpauses only the selected ones and restores them afterwards.
  return (Array.isArray(agents) ? agents : []).filter(
    (agent) => agent?.id && agent.status !== "offline" && agent.hostStatus !== "offline",
  );
}

/**
 * Select at most MAX_PILOT_AGENTS distinct agents: lead, worker, verifier.
 * Role heuristics first, then fill from the remaining usable agents. Env
 * overrides are applied first by id; invalid ids are ignored here and must be
 * rejected by the script before calling this helper.
 */
export function pickAgents(agents, overrides = {}) {
  const list = (Array.isArray(agents) ? agents : []).filter((agent) => agent?.id);
  const byId = new Map(list.map((agent) => [agent.id, agent]));
  const usable = usableAgents(list);
  const override = (value) => (value ? (byId.get(value) ?? null) : null);
  const wants = (patterns) =>
    usable.filter((agent) => patterns.some((pattern) => roleText(agent).includes(pattern)));
  const lead = override(overrides.lead);
  const worker = override(overrides.worker);
  const verifier = override(overrides.verifier);
  const picked = [];
  const add = (agent) => {
    if (agent && !picked.some((item) => item.id === agent.id)) picked.push(agent);
  };
  add(
    lead ??
      wants(["lead", "conductor", "orchestrator"]).find((agent) => agent.paused !== true) ??
      wants(["lead", "conductor", "orchestrator"])[0] ??
      usable.find((agent) => agent.paused !== true) ??
      usable[0],
  );
  add(
    worker ??
      wants(["coder", "engineer", "worker", "committer"]).find((agent) => agent.id !== picked[0]?.id) ??
      usable.find((agent) => agent.id !== picked[0]?.id),
  );
  add(
    verifier ??
      wants(["verifier", "reviewer", "tester"]).find(
        (agent) => agent.id !== picked[0]?.id && agent.id !== picked[1]?.id,
      ) ??
      usable.find((agent) => agent.id !== picked[0]?.id && agent.id !== picked[1]?.id),
  );
  return picked.slice(0, MAX_PILOT_AGENTS);
}

/**
 * A reusable project room must be a non-paused group containing every
 * selected agent. Dedicated-room creation is preferred by the runner; this
 * helper is only for explicit room overrides and plan output.
 */
export function pickRoom(rooms, agents) {
  const ids = (Array.isArray(agents) ? agents : []).map((agent) => agent?.id).filter(Boolean);
  if (!ids.length) return null;
  return (
    (Array.isArray(rooms) ? rooms : []).find(
      (room) =>
        room?.kind === "group" && room.paused !== true && ids.every((id) => room.memberIds?.includes(id)),
    ) ?? null
  );
}

/**
 * True when a room contains any agent member outside the selected set.
 * Reusing such a room is unsafe: a kickoff could wake unselected agents.
 */
export function roomHasUnselectedAgents(room, allAgents, selected) {
  const knownAgents = new Set(
    (Array.isArray(allAgents) ? allAgents : []).map((agent) => agent?.id).filter(Boolean),
  );
  const selectedIds = new Set(
    (Array.isArray(selected) ? selected : []).map((agent) => agent?.id).filter(Boolean),
  );
  return (room?.memberIds ?? []).some((id) => knownAgents.has(id) && !selectedIds.has(id));
}

/** Parent plus direct children for a task id. */
export function parentAndChildren(tasks, rootId) {
  const list = Array.isArray(tasks) ? tasks : [];
  return {
    parent: list.find((task) => task.id === rootId) ?? null,
    children: list.filter((task) => task.parentId === rootId),
  };
}

/** Parent task and all descendants (deduplicated, cycle-safe). */
export function subtreeOf(tasks, rootId) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(list.map((task) => [task.id, task]));
  const byParent = new Map();
  for (const task of list) {
    if (!task?.parentId) continue;
    if (!byParent.has(task.parentId)) byParent.set(task.parentId, []);
    byParent.get(task.parentId).push(task);
  }
  const out = [];
  const seen = new Set();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const task = byId.get(id);
    if (task) out.push(task);
    for (const child of byParent.get(id) ?? []) stack.push(child.id);
  }
  return out;
}

function verdictOf(task) {
  return String(task?.verification?.verdict ?? task?.verification?.result ?? "")
    .trim()
    .toLowerCase();
}

/**
 * Task/audit-only metric slice for a pilot subtree. Message/usage metrics are
 * added by the script. `audit` entries use the /api/audit shape.
 */
export function summarizeTaskState(tasks, parentId, audit = []) {
  const subtree = subtreeOf(tasks, parentId);
  const subtreeIds = new Set(subtree.map((task) => task.id));
  const { parent, children } = parentAndChildren(tasks, parentId);
  const entries = Array.isArray(audit) ? audit : [];
  const claimEvents = entries.filter((entry) => entry.kind === "task_claim" && subtreeIds.has(entry.taskId));
  const currentClaimers = subtree.map((task) => task.claim?.agentId).filter(Boolean);
  const claimers = new Set([
    ...currentClaimers,
    ...claimEvents.map((entry) => entry.agentId).filter(Boolean),
  ]);
  const verifiedTasks = subtree.filter((task) => Boolean(task.verifiedAt) || verdictOf(task) === "pass");
  const verifiedAudit = entries.filter(
    (entry) => entry.kind === "task_verify_pass" && subtreeIds.has(entry.taskId),
  );
  const verifiedIds = new Set([
    ...verifiedTasks.map((task) => task.id),
    ...verifiedAudit.map((entry) => entry.taskId),
  ]);
  return {
    subtree,
    subtreeIds,
    parent,
    children,
    claimers,
    claimEvents,
    verifiedIds,
    parentVerified: parent ? Boolean(parent.verifiedAt) || verdictOf(parent) === "pass" : false,
    blockedTasks: subtree.filter((task) => task.status === "blocked"),
    failedTasks: subtree.filter((task) => task.status === "failed"),
    doneTasks: subtree.filter((task) => task.status === "done"),
  };
}

/**
 * PASS requires actual liquid-organization evidence AND a verified parent
 * goal; any partial progress is PARTIAL; no progress is FAIL. Partial agent
 * behavior must not be confused with a setup failure (the caller exits 0).
 */
export function outcomeOf({
  childCount = 0,
  claims = 0,
  verified = 0,
  parentVerified = false,
  blockedFailed = 0,
  interventions = 0,
  subtreeSize = 0,
  done = 0,
} = {}) {
  if (
    childCount >= 1 &&
    claims >= 1 &&
    verified >= 1 &&
    parentVerified &&
    blockedFailed === 0 &&
    interventions === 0
  ) {
    return "PASS";
  }
  if (subtreeSize > 1 || claims > 0 || verified > 0 || done > 0) return "PARTIAL";
  return "FAIL";
}
