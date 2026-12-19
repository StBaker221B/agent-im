// Pure data shaping for the workbench. No React imports; unit-tested from
// app/test so the UI tasks can stay about rendering.

const TERMINAL = new Set(["done", "cancelled"]);

export function taskStage(task) {
  if (!task) return "pending";
  if (task.status === "done") return "done";
  if (task.status === "cancelled") return "cancelled";
  if (task.status === "active" && task.claim?.agentId) return "working";
  if (task.status === "blocked" || task.status === "failed") return "blocked";
  if (task.status === "awaiting") return "awaiting";
  if (task.status === "pending" && task.needsAttention) return "blocked";
  if (task.status === "pending") return "ready";
  return "pending";
}

function lookup(map, id) {
  if (!id) return null;
  if (map instanceof Map) return map.get(id) ?? null;
  if (map && typeof map === "object") return map[id] ?? null;
  return null;
}

function shortId(id) {
  return String(id ?? "")
    .replace(/^@/, "")
    .split(":")[0];
}

/** Parent-before-child rows; orphans and cycles still render. */
export function buildWorkGraph(tasks = [], graph = {}) {
  const byId = new Map();
  for (const task of tasks) {
    if (task?.id) byId.set(task.id, task);
  }
  const graphChildren = graph?.children && typeof graph.children === "object" ? graph.children : {};
  const rows = [];
  const seen = new Set();

  const childIdsOf = (id) => {
    const fromGraph = Array.isArray(graphChildren[id]) ? graphChildren[id] : [];
    const fromTasks = tasks.filter((task) => task?.parentId === id).map((task) => task.id);
    return [...new Set([...fromGraph, ...fromTasks])].filter((childId) => byId.has(childId));
  };

  const walk = (task, depth) => {
    if (!task || seen.has(task.id)) return;
    seen.add(task.id);
    const childIds = childIdsOf(task.id);
    rows.push({ task, depth, childIds });
    for (const childId of childIds) walk(byId.get(childId), depth + 1);
  };

  for (const task of tasks) {
    if (task?.id && !task.parentId) walk(task, 0);
  }
  for (const task of tasks) {
    if (task?.id && !seen.has(task.id)) walk(task, 0);
  }
  return rows;
}

export function workspaceForTask(task, workspacesById) {
  if (!task?.workspaceId) return null;
  return lookup(workspacesById, task.workspaceId);
}

export function leaseRows(tasks = [], workspacesById, agentsById, now = Date.now()) {
  const rows = [];
  for (const task of tasks) {
    const claim = task?.claim;
    if (!claim?.agentId || TERMINAL.has(task.status)) continue;
    const agent = lookup(agentsById, claim.agentId);
    const workspace = workspaceForTask(task, workspacesById);
    const leaseUntil = Number(claim.leaseUntil) || 0;
    rows.push({
      agentId: claim.agentId,
      agentName: agent?.displayName ?? agent?.name ?? shortId(claim.agentId),
      taskId: task.id,
      taskTitle: task.title ?? task.id,
      workspace,
      mode: claim.mode ?? task.workspaceMode ?? "rw",
      leaseUntil: leaseUntil || null,
      expired: !leaseUntil || leaseUntil <= now,
      claimEpoch: Number.isInteger(claim.epoch) ? claim.epoch : 0,
    });
  }
  return rows.sort((a, b) => (a.leaseUntil ?? 0) - (b.leaseUntil ?? 0));
}

/** Everything that needs a human: approvals, room requests, workspace issues,
 * attention tasks and unknown turns. Deduplicated by kind+id. */
export function needsMeItems(alerts = {}) {
  const items = [];
  const push = (item) => {
    if (!item) return;
    if (items.some((existing) => existing.kind === item.kind && existing.id === item.id)) return;
    items.push(item);
  };

  for (const approval of [...(alerts.pendingApprovals ?? []), ...(alerts.pausedApprovals ?? [])]) {
    push({
      kind: "approval",
      id: approval.id,
      title: approval.tool ? `批准工具 ${approval.tool}` : "等待审批",
      detail: approval.agentId ? `agent ${shortId(approval.agentId)}` : (approval.status ?? ""),
      taskId: approval.taskId ?? null,
      roomId: approval.roomId ?? null,
      approvalId: approval.id,
      timestamp: approval.createdAt ?? approval.updatedAt ?? 0,
    });
  }

  for (const request of alerts.approvals ?? []) {
    const message = request.message ?? {};
    push({
      kind: "request",
      id: message.id ?? request.room?.id ?? "room-request",
      title: request.room?.name ?? "房间请求",
      detail: String(message.text ?? "").slice(0, 160),
      taskId: message.taskId ?? null,
      roomId: request.room?.id ?? message.roomId ?? null,
      timestamp: message.createdAt ?? 0,
    });
  }

  for (const issue of alerts.workspaceIssues ?? []) {
    push({
      kind: issue.kind,
      id: `ws-${issue.taskId}-${issue.kind}`,
      title: issue.title ?? issue.taskId,
      detail: issue.status ?? "",
      taskId: issue.taskId ?? null,
      roomId: issue.roomId ?? null,
      timestamp: issue.createdAt ?? issue.updatedAt ?? 0,
    });
  }

  for (const task of alerts.tasks ?? []) {
    const openQuestions = (task.questions ?? []).filter(
      (question) => !question.answeredAt && !question.resolvedAt,
    );
    if (openQuestions.length) {
      for (const [index, question] of openQuestions.entries()) {
        push({
          kind: "question",
          id: `${task.id}-q${index}`,
          title: `问题：${String(question.text ?? question.question ?? "等待回答").slice(0, 160)}`,
          detail: task.title ?? task.id,
          taskId: task.id,
          roomId: task.roomId ?? null,
          timestamp: question.createdAt ?? task.updatedAt ?? task.createdAt ?? 0,
        });
      }
      continue;
    }
    push({
      kind: "task",
      id: task.id,
      title: task.title ?? task.id,
      detail: task.blockedReason ?? task.status ?? "",
      taskId: task.id,
      roomId: task.roomId ?? null,
      timestamp: task.updatedAt ?? task.createdAt ?? 0,
    });
  }

  for (const turn of alerts.turns ?? []) {
    push({
      kind: "turn",
      id: turn.id,
      title: "未完成的 turn",
      detail: turn.agentName ?? turn.agentId ?? "",
      taskId: turn.taskId ?? null,
      roomId: turn.roomId ?? null,
      timestamp: turn.updatedAt ?? turn.createdAt ?? 0,
    });
  }

  return items;
}

export function selectDefaultTask(tasks = []) {
  const open = tasks.filter((task) => task?.id && !TERMINAL.has(task.status));
  if (!open.length) return null;
  return [...open].sort((a, b) => {
    const priority = (Number(b.priority) || 0) - (Number(a.priority) || 0);
    if (priority) return priority;
    return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
  })[0];
}
