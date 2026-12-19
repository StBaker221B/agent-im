// Bind ordinary agent DONE/BLOCK/FAIL room reports to the agent's current task
// when the triggering message does not carry an explicit taskId.
//
// Rules:
// - explicit taskId always wins (caller handles it before consulting this);
// - candidates must be owned by the reporting agent and bound to the same room;
// - statuses must be compatible: DONE accepts active/blocked/awaiting,
//   BLOCK/FAIL only active;
// - sort by lastDispatchedAt desc, then updatedAt desc (createdAt is ignored);
// - if the top candidates tie on both timestamps, report ambiguity and do not
//   bind (createdAt/id must not break the tie).

const MARKER_STATUSES = {
  done: new Set(["active", "blocked", "awaiting"]),
  block: new Set(["active"]),
  fail: new Set(["active"]),
};

function parseTs(value) {
  if (!value) return 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareCandidates(left, right) {
  const dispatched = parseTs(right.lastDispatchedAt) - parseTs(left.lastDispatchedAt);
  if (dispatched !== 0) return dispatched;
  return parseTs(right.updatedAt) - parseTs(left.updatedAt);
}

function emptyResult(extra = {}) {
  return { taskId: null, explicit: false, ambiguous: false, candidateIds: [], ...extra };
}

export function resolveReplyTaskBinding({
  tasks = [],
  taskId = null,
  agentId = null,
  roomId = null,
  marker = null,
} = {}) {
  if (taskId !== null && taskId !== undefined && String(taskId).trim()) {
    return { taskId: String(taskId), explicit: true, ambiguous: false, candidateIds: [] };
  }
  const allowed = MARKER_STATUSES[String(marker ?? "").toLowerCase()];
  if (!allowed || !agentId || !roomId) return emptyResult();
  const list = Array.isArray(tasks) ? tasks : (tasks?.list?.() ?? []);
  const candidates = list.filter(
    (task) => task && task.owner === agentId && task.roomId === roomId && allowed.has(task.status),
  );
  if (!candidates.length) return emptyResult();
  const sorted = [...candidates].sort(compareCandidates);
  const top = sorted[0];
  const topDispatched = parseTs(top.lastDispatchedAt);
  const topUpdated = parseTs(top.updatedAt);
  const tied = sorted.filter(
    (task) => parseTs(task.lastDispatchedAt) === topDispatched && parseTs(task.updatedAt) === topUpdated,
  );
  if (tied.length > 1) {
    return {
      taskId: null,
      explicit: false,
      ambiguous: true,
      candidateIds: tied
        .map((task) => task.id)
        .filter(Boolean)
        .sort(),
    };
  }
  return {
    taskId: top.id ?? null,
    explicit: false,
    ambiguous: false,
    candidateIds: top.id ? [top.id] : [],
  };
}

export function resolveReplyTaskId(options = {}) {
  return resolveReplyTaskBinding(options).taskId;
}
