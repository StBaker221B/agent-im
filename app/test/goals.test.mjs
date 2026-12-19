import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalStore, goalAttentionReason, goalProgress, goalTasksFor } from "../goals.mjs";
import { TaskStore } from "../tasks.mjs";
import { buildAgentAwareness, formatAgentAwareness } from "../agent-awareness.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-goals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("goal store creates, filters, updates, checkpoints, and reloads goals", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "goals.json");
  let clock = Date.UTC(2026, 11, 18, 12, 0, 0);
  const goals = new GoalStore(path, { now: () => clock });
  const first = goals.create({
    tenantId: "default",
    title: "Ship goals",
    description: "Outcome first",
    acceptance: "Tasks and UI are complete",
    ownerId: "@owner:test",
    roomId: "!room:test",
    priority: 7,
    dueAt: "2026-12-20T00:00:00.000Z",
    createdBy: "admin",
  });
  clock += 1_000;
  const second = goals.create({
    tenantId: "other",
    title: "Other tenant",
    ownerId: "@other:test",
  });
  assert.equal(goals.list({ tenantId: "default" }).length, 1);
  assert.equal(goals.list({ tenantId: "default", ownerId: "@owner:test" })[0].id, first.id);
  clock += 1_000;
  goals.update(first.id, { status: "paused", priority: 9 });
  goals.addCheckpoint(first.id, "scope agreed", "admin");

  const reloaded = new GoalStore(path);
  assert.equal(reloaded.get(first.id).status, "paused");
  assert.equal(reloaded.get(first.id).priority, 9);
  assert.equal(reloaded.get(first.id).checkpoints.at(-1).text, "scope agreed");
  assert.equal(reloaded.get(second.id).tenantId, "other");
});

test("goal progress includes linked descendants and excludes cancelled tasks", () => {
  const goal = { id: "goal-1", taskIds: [], status: "active" };
  const tasks = [
    { id: "root", parentId: null, goalId: "goal-1", status: "done" },
    { id: "child-active", parentId: "root", goalId: null, status: "active" },
    { id: "child-cancelled", parentId: "root", goalId: null, status: "cancelled" },
    { id: "blocked", parentId: null, goalId: "goal-1", status: "blocked" },
    { id: "other", parentId: null, goalId: "goal-2", status: "failed" },
  ];
  assert.deepEqual(
    goalTasksFor(goal, tasks).map((task) => task.id),
    ["root", "child-active", "child-cancelled", "blocked"],
  );
  const progress = goalProgress(goal, tasks);
  assert.equal(progress.total, 3);
  assert.equal(progress.done, 1);
  assert.equal(progress.active, 1);
  assert.equal(progress.blocked, 1);
  assert.equal(progress.cancelled, 1);
  assert.equal(progress.ratio, 1 / 3);
});

test("task status changes touch linked goals and surface failures for attention", (t) => {
  const dir = tempDir(t);
  let clock = 1_800_000_000_000;
  const goals = new GoalStore(join(dir, "goals.json"), { now: () => clock });
  const tasks = new TaskStore(join(dir, "tasks.json"), {
    onChange: (task) => {
      if (task?.goalId) goals.noteTaskActivity(task.goalId, tasks.list());
    },
  });
  const goal = goals.create({ title: "Operate", ownerId: "@agent:test" });
  const task = tasks.create({
    title: "Run",
    owner: "@agent:test",
    roomId: "!room:test",
    goalId: goal.id,
  });
  assert.equal(goals.get(goal.id).lastActivityAt, new Date(clock).toISOString());
  clock += 5_000;
  tasks.dispatch(task.id, "test");
  assert.equal(goals.get(goal.id).lastActivityAt, new Date(clock).toISOString());
  clock += 5_000;
  tasks.update(task.id, { status: "failed", needsAttention: true });
  assert.equal(goals.get(goal.id).needsAttention, true);
});

test("goal reminders distinguish due and stalled active goals", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  assert.equal(
    goalAttentionReason(
      { status: "active", needsAttention: false, dueAt: new Date(now - 1).toISOString() },
      now,
      60_000,
    ),
    "due",
  );
  assert.equal(
    goalAttentionReason(
      { status: "active", needsAttention: false, lastActivityAt: new Date(now - 61_000).toISOString() },
      now,
      60_000,
    ),
    "stalled",
  );
  assert.equal(
    goalAttentionReason(
      {
        status: "active",
        needsAttention: false,
        dueAt: new Date(now - 60_000).toISOString(),
        lastActivityAt: new Date(now).toISOString(),
      },
      now,
      60_000,
    ),
    null,
  );
  assert.equal(
    goalAttentionReason(
      {
        status: "paused",
        needsAttention: false,
        lastActivityAt: new Date(now - 100_000).toISOString(),
      },
      now,
      60_000,
    ),
    null,
  );
});

test("active goals created after their due time are flagged as due", (t) => {
  const dir = tempDir(t);
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const goals = new GoalStore(join(dir, "goals.json"), { now: () => now });
  const goal = goals.create({
    title: "Already overdue",
    ownerId: "@owner:test",
    status: "active",
    dueAt: new Date(now - 60_000).toISOString(),
  });

  assert.equal(goal.lastActivityAt, new Date(now).toISOString());
  assert.equal(goalAttentionReason(goal, now, 60_000), "due");
  goals.noteTaskActivity(goal.id, [], { needsAttention: true });
  assert.equal(goals.get(goal.id).needsAttention, true);
});

test("corrupted goal stores fail closed and preserve the damaged file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "goals.json");
  writeFileSync(path, "{broken", "utf8");
  assert.throws(() => new GoalStore(path), /invalid goal store/);
  assert.equal(existsSync(path), false);
  assert.equal(
    readdirSync(dir).some((name) => name.startsWith("goals.json.corrupt-")),
    true,
  );
});

test("agent awareness includes bounded goal progress and acceptance", () => {
  const context = buildAgentAwareness({
    room: { id: "!room:test", name: "Room", memberIds: ["@a:test"] },
    self: { id: "@a:test", displayName: "Agent A", kind: "agent", status: "active" },
    goals: [
      {
        id: "goal-1",
        title: "Ship version 1",
        status: "active",
        ownerId: "@a:test",
        acceptance: "All tasks done and verified",
        needsAttention: true,
        progress: { total: 4, done: 2, failed: 1, blocked: 0 },
      },
    ],
  });
  assert.equal(context.goals[0].progress.total, 4);
  assert.equal(context.goals[0].progress.done, 2);
  const text = formatAgentAwareness(context);
  assert.match(text, /相关目标/);
  assert.match(text, /Ship version 1/);
  assert.match(text, /2\/4/);
  assert.match(text, /All tasks done and verified/);
});
