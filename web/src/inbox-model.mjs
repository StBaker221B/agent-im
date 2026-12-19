import { needsMeItems } from "./workbench-data.js";

export const INBOX_TYPES = [
  { id: "all", label: "全部" },
  { id: "mention", label: "@" },
  { id: "approval", label: "审批" },
  { id: "request", label: "请求" },
  { id: "task_acceptance", label: "任务验收" },
  { id: "alert", label: "告警" },
  { id: "system", label: "系统问题" },
  { id: "need", label: "需要我" },
];

const VALID_TYPES = new Set(INBOX_TYPES.map((item) => item.id));

export function normalizeInboxFilter(value) {
  const id = String(value ?? "").trim();
  return VALID_TYPES.has(id) ? id : "all";
}

function stamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function localpartOf(id) {
  return (
    String(id ?? "")
      .replace(/^@/, "")
      .split(":")[0] || "agent"
  );
}

/**
 * Merge every AlertsView source, every NeedsMePanel kind and the MentionsView
 * list into one time-sorted inbox item list. `source` tells InboxView which
 * inline actions to render; every source is kept (no silent drops).
 */
export function buildInboxItems({ alerts = {}, mentions = [] } = {}) {
  const items = [];
  const push = (item) => {
    items.push({
      timestamp: 0,
      roomId: null,
      taskId: null,
      detail: "",
      ...item,
      timestamp: stamp(item.timestamp),
    });
  };

  for (const approval of alerts.pendingApprovals ?? []) {
    push({
      key: `approval:${approval.id}`,
      type: "approval",
      source: "approval",
      timestamp: approval.createdAt,
      title: `执行前审批 · ${approval.tool ?? "工具"}`,
      detail: `${localpartOf(approval.agentId)} · 风险 ${approval.risk ?? "—"}`,
      roomId: approval.roomId ?? null,
      taskId: approval.taskId ?? null,
      payload: { approval, paused: false },
    });
  }
  for (const approval of alerts.pausedApprovals ?? []) {
    push({
      key: `approval:${approval.id}`,
      type: "approval",
      source: "approval",
      timestamp: approval.createdAt,
      title: `执行前审批 · ${approval.tool ?? "工具"}（已暂停）`,
      detail: `${localpartOf(approval.agentId)} · 风险 ${approval.risk ?? "—"} · 超时，仍需人工决定`,
      roomId: approval.roomId ?? null,
      taskId: approval.taskId ?? null,
      payload: { approval, paused: true },
    });
  }
  for (const grant of alerts.grants ?? []) {
    push({
      key: `grant:${grant.agentId}:${grant.roomId}:${grant.tool}`,
      type: "approval",
      source: "grant",
      timestamp: grant.createdAt,
      title: `房间内 always-allow · ${grant.tool}`,
      detail: `${localpartOf(grant.agentId)} · 到期 ${grant.expiresAt ?? "—"}`,
      roomId: grant.roomId ?? null,
      payload: { grant },
    });
  }
  for (const item of alerts.approvals ?? []) {
    const message = item.message ?? {};
    const intent = message.intent;
    push({
      key: `request:${message.id ?? item.room?.id ?? "room-request"}`,
      type: "request",
      source: "request",
      timestamp: message.createdAt,
      title:
        intent === "tool_request"
          ? `工具请求 · ${message.displayName || message.senderName || localpartOf(message.sender)}`
          : intent === "room_request"
            ? `房间请求 · ${message.displayName || message.senderName || localpartOf(message.sender)}`
            : `审批 / 请求 · ${message.displayName || message.senderName || localpartOf(message.sender)}`,
      detail: String(message.text ?? "").slice(0, 220),
      roomId: item.room?.id ?? message.roomId ?? null,
      payload: { item },
    });
  }
  for (const task of alerts.tasks ?? []) {
    const acceptance = Boolean(task.acceptance);
    const type = task.status === "awaiting" ? "task_acceptance" : "alert";
    push({
      key: `task:${task.id}`,
      type,
      source: "task",
      timestamp: task.updatedAt ?? task.createdAt,
      title: task.title ?? task.id,
      detail: `${task.status ?? ""}${task.lastError ? ` · ${task.lastError}` : ""}${
        task.retryCount > 0 ? ` · 重试 ${task.retryCount}/${task.maxRetries ?? "?"}` : ""
      }${acceptance && task.status === "awaiting" ? " · 待验收" : ""}`,
      roomId: task.roomId ?? null,
      taskId: task.id,
      payload: { task },
    });
  }
  for (const turn of alerts.turns ?? []) {
    push({
      key: `turn:${turn.id}`,
      type: "alert",
      source: "turn",
      timestamp: turn.updatedAt ?? turn.createdAt,
      title: `未知 turn · ${turn.agentName || turn.agentId || "agent"}`,
      detail: `${turn.roomName || turn.roomId || "—"} · ${turn.threadId ?? ""} · ${turn.error || turn.status || ""}`,
      roomId: turn.roomId ?? null,
      payload: { turn },
    });
  }
  for (const turn of alerts.revisions ?? []) {
    push({
      key: `revision:${turn.id}`,
      type: "alert",
      source: "revision",
      timestamp: turn.updatedAt ?? turn.createdAt,
      title: `编辑后上下文过期 · ${turn.agentName || turn.agentId || "agent"}`,
      detail: `${turn.roomName || turn.roomId || "—"} · ${turn.status ?? ""} · ${
        turn.revisionKind || "revision"
      }${turn.revisedTargetId ? ` · ${turn.revisedTargetId}` : ""}`,
      roomId: turn.roomId ?? null,
      payload: { turn },
    });
  }
  for (const row of [...(alerts.context ?? []), ...(alerts.contextWarn ?? [])]) {
    push({
      key: `context:${row.id}`,
      type: "alert",
      source: "context",
      timestamp: row.updatedAt ?? row.lastActivityAt ?? 0,
      title: `上下文接近上限 · ${row.displayName || row.name || row.id}`,
      detail: `上次输入 ${row.lastInputTokens ?? "?"} / 窗口 ${row.contextWindow ?? "?"} tokens（约 ${Math.round(
        (row.contextPercent ?? 0) * 100,
      )}%）· 到 Agent 设置页重置会话`,
      payload: { row },
    });
  }
  for (const row of alerts.budget ?? []) {
    push({
      key: `budget:${row.id}`,
      type: "alert",
      source: "budget",
      timestamp: row.updatedAt ?? row.lastActivityAt ?? 0,
      title: `超预算 · ${row.displayName || row.id}`,
      detail: `今天 ${row.todayTurns ?? 0} turns；达到/超过每日预算`,
      payload: { row },
    });
  }
  for (const item of alerts.inbox ?? []) {
    push({
      key: `inbox:${item.agentId}:${item.eventId}`,
      type: "alert",
      source: "inbox",
      timestamp: item.updatedAt ?? item.createdAt,
      title: `未投递 / 待重放 · ${item.agentName || localpartOf(item.agentId)}`,
      detail: `${item.status ?? ""} · ${item.reason ?? "—"} · ${item.eventId ?? ""}`,
      payload: { item },
    });
  }
  for (const issue of alerts.issues ?? []) {
    push({
      key: `issue:${issue.id}`,
      type: "system",
      source: "issue",
      timestamp: issue.lastSeen,
      title: issue.message ?? issue.id,
      detail: `${issue.severity ?? ""} · 出现 ${issue.count ?? 1} 次 · 来源 ${issue.source ?? "—"} · ${issue.id ?? ""}`,
      payload: { issue },
    });
  }
  for (const item of mentions ?? []) {
    const message = item.message ?? {};
    push({
      key: `mention:${message.id ?? `${item.room?.id ?? "room"}:${item.index ?? ""}`}`,
      type: "mention",
      source: "mention",
      timestamp: message.createdAt,
      title: `${message.displayName || message.senderName || localpartOf(message.sender)} · @我`,
      detail: message.text ?? "",
      roomId: item.room?.id ?? null,
      payload: { item },
    });
  }
  for (const item of needsMeItems(alerts)) {
    push({
      key: `need:${item.kind}:${item.id}`,
      type: "need",
      source: "need",
      timestamp: item.timestamp,
      title: item.title ?? item.kind,
      detail: item.detail ?? "",
      roomId: item.roomId ?? null,
      taskId: item.taskId ?? null,
      payload: { item },
    });
  }

  return items.sort((left, right) => right.timestamp - left.timestamp || left.key.localeCompare(right.key));
}

export function filterInboxItems(items, type) {
  const filter = normalizeInboxFilter(type);
  if (filter === "all") return items;
  return items.filter((item) => item.type === filter);
}

export function inboxTypeCounts(items) {
  const counts = Object.fromEntries(INBOX_TYPES.map((type) => [type.id, 0]));
  counts.all = items.length;
  for (const item of items) {
    if (counts[item.type] !== undefined) counts[item.type] += 1;
  }
  return counts;
}
