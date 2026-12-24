import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalStore } from "../goals.mjs";
import { applyGoalTurn, goalLoopPrompt, parseGoalControl, selectDueGoalLoops } from "../goal-loop.mjs";

test("goal loop: parse control markers and build prompt", () => {
  const ctl = parseGoalControl(
    "work\nGOAL_CHECKPOINT: done part 1\nGOAL_NEXT: run tests\nGOAL_WAIT: 5000\nGOAL_DONE: all green",
  );
  assert.equal(ctl.checkpoint, "done part 1");
  assert.equal(ctl.next, "run tests");
  assert.equal(ctl.waitMs, 5000);
  assert.equal(ctl.done, "all green");
  const prompt = goalLoopPrompt({
    title: "fix bug",
    acceptance: "tests pass",
    iteration: 1,
    loop: { enabled: true },
    lastCheckpoint: "step1",
  });
  assert.match(prompt, /自主目标迭代/);
  assert.match(prompt, /tests pass/);
  assert.match(prompt, /GOAL_CHECKPOINT/);
});

test("goal loop: progress, verification, guardrails and persistence", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-goal-loop-"));
  try {
    const store = new GoalStore(join(dir, "goals.json"), { now: () => 1000 });
    const g = store.create({
      title: "Ship feature",
      acceptance: "tests pass",
      scope: "agent",
      agentId: "@a:host",
      loop: { enabled: true, maxNoProgressRounds: 2, maxIterations: 5 },
    });
    assert.equal(g.scope, "agent");
    assert.equal(g.loop.enabled, true);
    const due = selectDueGoalLoops(store.list({ status: "active" }), 2000);
    assert.equal(due.length, 1);
    // step 1 progress
    let res = applyGoalTurn(g, "GOAL_CHECKPOINT: implemented\nGOAL_NEXT: test", { now: 2000, tokens: 100 });
    assert.equal(res.goal.state, "executing");
    assert.equal(res.goal.noProgressRounds, 0);
    store.update(g.id, res.goal);
    // no progress twice -> waiting_human
    res = applyGoalTurn(store.get(g.id), "nothing new", { now: 3000 });
    store.update(g.id, res.goal);
    res = applyGoalTurn(store.get(g.id), "still nothing", { now: 4000 });
    assert.equal(res.goal.state, "waiting_human");
    assert.equal(res.goal.stopReason, "no_progress");
    // GOAL_DONE requires self verification
    store.update(g.id, { state: "executing", status: "active", stopReason: null });
    res = applyGoalTurn(store.get(g.id), "GOAL_DONE: tests pass", { now: 5000 });
    assert.equal(res.goal.state, "verifying");
    store.update(g.id, res.goal);
    res = applyGoalTurn(store.get(g.id), "GOAL_DONE: verified", { now: 6000 });
    assert.equal(res.goal.state, "done");
    assert.equal(res.goal.status, "done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("goal loop: room goals never enter autonomous loop", () => {
  const due = selectDueGoalLoops(
    [{ id: "g1", scope: "room", status: "active", loop: { enabled: true }, agentId: "@a", state: "idle" }],
    9999,
  );
  assert.equal(due.length, 0);
});
