import test from "node:test";
import assert from "node:assert/strict";
import {
  INBOX_TYPES,
  buildInboxItems,
  filterInboxItems,
  inboxTypeCounts,
  normalizeInboxFilter,
} from "../../web/src/inbox-model.mjs";

const alerts = {
  pendingApprovals: [
    { id: "ap1", tool: "PowerShell", risk: "high", agentId: "@a:x", createdAt: "2026-12-18T10:00:00Z" },
  ],
  pausedApprovals: [
    { id: "ap2", tool: "Write", risk: "medium", agentId: "@b:x", createdAt: "2026-12-18T09:00:00Z" },
  ],
  grants: [
    {
      agentId: "@a:x",
      roomId: "!r:x",
      tool: "Edit",
      createdAt: "2026-12-18T08:00:00Z",
      expiresAt: "2026-12-19T08:00:00Z",
    },
  ],
  approvals: [
    {
      room: { id: "!r:x", name: "room" },
      message: {
        id: "m1",
        intent: "room_request",
        sender: "@a:x",
        displayName: "A",
        text: "create room",
        createdAt: "2026-12-18T10:30:00Z",
      },
    },
    {
      room: { id: "!r:x", name: "room" },
      message: {
        id: "m2",
        intent: "tool_request",
        sender: "@a:x",
        displayName: "A",
        tool: "Bash",
        text: "need bash",
        createdAt: "2026-12-18T10:20:00Z",
      },
    },
  ],
  tasks: [
    {
      id: "t1",
      title: "awaiting task",
      status: "awaiting",
      acceptance: "must pass",
      roomId: "!r:x",
      updatedAt: "2026-12-18T11:00:00Z",
      questions: [{ text: "which option?", createdAt: "2026-12-18T11:00:00Z" }],
    },
    {
      id: "t2",
      title: "failed task",
      status: "failed",
      lastError: "boom",
      roomId: "!r:x",
      updatedAt: "2026-12-18T10:50:00Z",
    },
  ],
  turns: [
    {
      id: "u1",
      agentId: "@a:x",
      agentName: "A",
      roomId: "!r:x",
      status: "unknown",
      updatedAt: "2026-12-18T10:40:00Z",
    },
  ],
  revisions: [
    { id: "rev1", agentId: "@a:x", roomId: "!r:x", status: "stale", updatedAt: "2026-12-18T10:35:00Z" },
  ],
  context: [{ id: "c1", name: "A", lastInputTokens: 900, contextWindow: 1000, contextPercent: 0.9 }],
  budget: [{ id: "b1", displayName: "A", todayTurns: 4, todayCost: 1, dailyBudgetUsd: 1 }],
  inbox: [
    { agentId: "@a:x", eventId: "$e", status: "queued", reason: "retry", updatedAt: "2026-12-18T10:10:00Z" },
  ],
  issues: [
    {
      id: "i1",
      severity: "error",
      message: "gateway down",
      count: 2,
      source: "gateway",
      lastSeen: "2026-12-18T10:05:00Z",
    },
  ],
  workspaceIssues: [
    {
      taskId: "t2",
      kind: "workspace_missing",
      title: "workspace missing",
      status: "missing",
      roomId: "!r:x",
    },
  ],
};
const mentions = [
  {
    unread: true,
    room: { id: "!r:x", name: "room", kind: "group" },
    message: { id: "m3", senderName: "B", text: "@me look", createdAt: "2026-12-18T11:10:00Z" },
  },
];

test("inbox merges AlertsView, NeedsMePanel and Mentions with no uncovered source", () => {
  const items = buildInboxItems({ alerts, mentions });
  const sources = new Set(items.map((item) => item.source));
  for (const source of [
    "approval",
    "grant",
    "request",
    "task",
    "turn",
    "revision",
    "context",
    "budget",
    "inbox",
    "issue",
    "mention",
    "need",
  ]) {
    assert.equal(sources.has(source), true, `missing source ${source}`);
  }
  assert.equal(
    items.some((item) => item.type === "task_acceptance" && item.taskId === "t1"),
    true,
  );
  assert.equal(
    items.some((item) => item.type === "approval" && item.source === "grant"),
    true,
  );
  assert.equal(
    items.some((item) => item.type === "need" && item.title === "workspace missing"),
    true,
  );
  assert.equal(items[0].source, "mention", "newest timestamp first");
  const times = items.map((item) => item.timestamp);
  assert.deepEqual(
    times,
    [...times].sort((a, b) => b - a),
  );

  const counts = inboxTypeCounts(items);
  assert.equal(counts.all, items.length);
  assert.equal(counts.mention, 1);
  assert.equal(counts.request, 2);
  assert.equal(counts.system, 1);
  assert.ok(counts.approval >= 3);
  assert.ok(counts.need >= 2);
});

test("inbox filter chips and normalization cover all documented types", () => {
  const items = buildInboxItems({ alerts, mentions });
  assert.deepEqual(
    INBOX_TYPES.map((type) => type.id),
    ["all", "mention", "approval", "request", "task_acceptance", "alert", "system", "need"],
  );
  assert.equal(
    filterInboxItems(items, "mention").every((item) => item.type === "mention"),
    true,
  );
  assert.equal(filterInboxItems(items, "mention").length, 1);
  assert.equal(filterInboxItems(items, "all").length, items.length);
  assert.equal(filterInboxItems(items, "unknown").length, items.length);
  assert.equal(normalizeInboxFilter("@"), "all");
  assert.equal(normalizeInboxFilter("need"), "need");
});
