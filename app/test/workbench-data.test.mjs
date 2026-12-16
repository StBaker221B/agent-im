import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkGraph,
  leaseRows,
  needsMeItems,
  selectDefaultTask,
  taskStage,
  workspaceForTask,
} from "../../web/src/workbench-data.js";

test("taskStage derives the workbench stage from status/claim/lease", () => {
  assert.equal(taskStage({ status: "done" }), "done");
  assert.equal(taskStage({ status: "cancelled" }), "cancelled");
  assert.equal(taskStage({ status: "active", claim: { agentId: "a" } }), "working");
  assert.equal(taskStage({ status: "blocked", blockedReason: "workspace_busy" }), "blocked");
  assert.equal(taskStage({ status: "pending", needsAttention: true }), "blocked");
  assert.equal(taskStage({ status: "awaiting" }), "awaiting");
  assert.equal(taskStage({ status: "pending" }), "ready");
});

test("buildWorkGraph puts parents before children and keeps orphans", () => {
  const rows = buildWorkGraph([{ id: "child", parentId: "root" }, { id: "root" }, { id: "orphan" }], {
    children: { root: ["child"] },
  });
  assert.deepEqual(
    rows.map((row) => [row.task.id, row.depth]),
    [
      ["root", 0],
      ["child", 1],
      ["orphan", 0],
    ],
  );
});

test("workspaceForTask joins the record and reports a missing one", () => {
  const ws = { id: "ws", path: "D:/w", provider: "git" };
  assert.equal(workspaceForTask({ workspaceId: "ws" }, new Map([["ws", ws]])), ws);
  assert.equal(workspaceForTask({ workspaceId: "missing" }, new Map()), null);
  assert.equal(workspaceForTask({}, new Map()), null);
});

test("leaseRows joins agent/task/workspace and marks expiry", () => {
  const now = Date.now();
  const rows = leaseRows(
    [
      {
        id: "t1",
        title: "fix",
        status: "active",
        workspaceId: "ws",
        claim: {
          agentId: "@a:hs",
          leaseUntil: now + 60_000,
          workspaceId: "ws",
          mode: "rw",
          epoch: 2,
        },
      },
      {
        id: "t2",
        title: "old",
        status: "active",
        claim: { agentId: "@b:hs", leaseUntil: now - 1, mode: "ro" },
      },
    ],
    new Map([["ws", { id: "ws", name: "wt", path: "D:/w" }]]),
    new Map([["@a:hs", { id: "@a:hs", displayName: "Agent A" }]]),
  );
  assert.equal(rows.length, 2);
  const current = rows.find((row) => row.taskId === "t1");
  assert.equal(current.agentName, "Agent A");
  assert.equal(current.workspace.name, "wt");
  assert.equal(current.expired, false);
  assert.equal(rows.find((row) => row.taskId === "t2").expired, true);
});

test("needsMeItems keeps workspace issues alongside approvals", () => {
  const items = needsMeItems({
    pendingApprovals: [{ id: "ap1", tool: "Write", agentId: "@a" }],
    workspaceIssues: [{ taskId: "t1", kind: "workspace_busy", title: "busy", status: "pending" }],
  });
  assert.equal(items.length, 2);
  assert.ok(items.some((item) => item.kind === "workspace_busy" && item.taskId === "t1"));
  assert.ok(items.some((item) => item.kind === "approval" && item.id === "ap1"));
});

test("selectDefaultTask prefers open work and respects priority", () => {
  const selected = selectDefaultTask([
    { id: "done", status: "done", priority: 99 },
    { id: "low", status: "pending", priority: 1, updatedAt: "2026-12-14T00:00:00.000Z" },
    { id: "high", status: "pending", priority: 5, updatedAt: "2026-12-14T00:00:00.000Z" },
  ]);
  assert.equal(selected.id, "high");
  assert.equal(selectDefaultTask([{ id: "done", status: "done" }]), null);
});

test("open task questions surface as question items", () => {
  const items = needsMeItems({
    tasks: [
      {
        id: "t1",
        title: "deploy",
        questions: [
          { text: "which branch?", at: "2026-12-14T00:00:00.000Z" },
          {
            text: "already answered",
            at: "2026-12-14T00:00:00.000Z",
            answeredAt: "2026-12-14T00:01:00.000Z",
          },
        ],
      },
    ],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "question");
  assert.match(items[0].title, /which branch/);
  assert.equal(items[0].taskId, "t1");
});
