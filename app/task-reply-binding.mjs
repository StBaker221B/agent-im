// Bind ordinary agent DONE/BLOCK/FAIL room reports to the agent's current task
// when the triggering message does not carry an explicit taskId.
//
// Rules:
// - explicit taskId always wins (caller handles it before consulting this);
// - candidates must be owned by the reporting agent and bound to the same room;
// - statuses must be compatible: DONE accepts active/blocked, BLOCK/FAIL only active;
// - latest activity wins: max(lastDispatchedAt, updatedAt, createdAt), then
//   updatedAt/createdAt desc, then id asc for deterministic tie-breaking.

const MARKER_STATUSES = {
  done: new Set(["active", "blocked"]),
  block: new Set(["active"]),
  fail: new Set(["active"]),
};

function parseTs(value) {
  if (!value) return 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function taskReplyRecency(task) {
  return Math.max(parseTs(task?.lastDispatchedAt), parseTs(task?.updatedAt), parseTs(task?.createdAt));
}

export function resolveReplyTaskId({
  tasks = [],
  taskId = null,
  agentId = null,
  roomId = null,
  marker = null,
} = {}) {
  if (taskId !== null && taskId !== undefined && String(taskId).trim()) return String(taskId);
  const allowed = MARKER_STATUSES[String(marker ?? "").toLowerCase()];
  if (!allowed || !agentId || !roomId) return null;
  const list = Array.isArray(tasks) ? tasks : (tasks?.list?.() ?? []);
  const candidates = list.filter(
    (task) => task && task.owner === agentId && task.roomId === roomId && allowed.has(task.status),
  );
  if (!candidates.length) return null;
  candidates.sort(
    (left, right) =>
      taskReplyRecency(right) - taskReplyRecency(left) ||
      parseTs(right.updatedAt) - parseTs(left.updatedAt) ||
      parseTs(right.createdAt) - parseTs(left.createdAt) ||
      String(left.id).localeCompare(String(right.id)),
  );
  return candidates[0].id ?? null;
}
