import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ancestorsOf,
  buildTaskGraph,
  buildVisibleTaskGraph,
  claimBlockers,
  claimTask,
  completeTask,
  completionPlan,
  isClaimActive,
  planTaskClaim,
  planTaskRelease,
  releaseClaim,
  taskDepth,
  taskEligibility,
} from "../task-graph.mjs";

const now = Date.UTC(2026, 11, 9, 12, 0, 0);

function task(id, overrides = {}) {
  return { id, title: id, status: "pending", dependsOn: [], ...overrides };
}

const agent = { id: "a", status: "active" };

test("ready tasks require all dependencies to be done", () => {
  const graph = buildTaskGraph(
    [
      task("a"),
      task("b", { dependsOn: ["a"] }),
      task("c", { dependsOn: ["a", "b"] }),
      task("done", { status: "done" }),
      task("d", { dependsOn: ["done"] }),
    ],
    now,
  );
  assert.deepEqual(graph.ready.sort(), ["a", "d"]);
  assert.deepEqual(graph.blocked, [
    { taskId: "b", waitingOn: ["a"] },
    { taskId: "c", waitingOn: ["a", "b"] },
  ]);
  assert.deepEqual(graph.roots.sort(), ["a", "done"]);
  assert.deepEqual(graph.cycles, []);
  assert.deepEqual(graph.missingDeps, []);
});

test("cancelled dependencies do not satisfy the graph", () => {
  const graph = buildTaskGraph([task("a", { status: "cancelled" }), task("b", { dependsOn: ["a"] })], now);
  assert.deepEqual(graph.ready, []);
  assert.deepEqual(graph.blocked, [{ taskId: "b", waitingOn: ["a"] }]);
});

test("missing dependencies and cycles are reported, not thrown", () => {
  const graph = buildTaskGraph(
    [task("a", { dependsOn: ["missing"] }), task("b", { dependsOn: ["c"] }), task("c", { dependsOn: ["b"] })],
    now,
  );
  assert.deepEqual(graph.missingDeps, [{ taskId: "a", dependsOn: "missing" }]);
  assert.equal(graph.cycles.length, 1);
  assert.deepEqual(new Set(graph.cycles[0]), new Set(["b", "c"]));
  assert.deepEqual(graph.blocked, [
    { taskId: "a", waitingOn: ["missing"] },
    { taskId: "b", waitingOn: ["c"] },
    { taskId: "c", waitingOn: ["b"] },
  ]);
});

test("an active claim hides a task until its lease expires", () => {
  const claimed = task("a", {
    claim: { agentId: "@bot:hs", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  assert.equal(isClaimActive(claimed.claim, now), true);
  assert.deepEqual(buildTaskGraph([claimed], now).ready, []);
  assert.deepEqual(buildTaskGraph([claimed], now + 60_000).ready, ["a"]);
});

test("claiming is exclusive, renewable by the same agent, and non-mutating", () => {
  const original = task("a");
  const first = claimTask(original, "@a:hs", { now, ttlMs: 60_000 });
  assert.equal(first.error, undefined);
  assert.equal(first.task.assignee, "@a:hs");
  assert.equal(first.task.claim.leaseUntil, now + 60_000);
  assert.equal(original.assignee, undefined);
  assert.equal(original.claim, undefined);

  const conflict = claimTask(first.task, "@b:hs", { now, ttlMs: 60_000 });
  assert.match(conflict.error, /claimed by @a:hs/);

  const renewed = claimTask(first.task, "@a:hs", { now: now + 30_000, ttlMs: 60_000 });
  assert.equal(renewed.task.claim.leaseUntil, now + 90_000);

  const expired = claimTask(first.task, "@b:hs", { now: now + 60_000, ttlMs: 60_000 });
  assert.equal(expired.error, undefined);
  assert.equal(expired.task.assignee, "@b:hs");
});

test("the same agent renews an active claim; other agents stay blocked", () => {
  const active = task("a", {
    status: "active",
    roomId: "!room:hs",
    claim: { agentId: "@a:hs", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  const graph = buildTaskGraph([active], now);
  assert.deepEqual(claimBlockers(active, graph, { now, allowAgentId: "@a:hs" }), []);
  const other = claimBlockers(active, graph, { now, allowAgentId: "@b:hs" });
  assert.equal(
    other.some((item) => item.code === "status"),
    true,
  );
  const renewed = claimTask(active, "@a:hs", { now, ttlMs: 60_000, allowRenew: true });
  assert.equal(renewed.error, undefined);
  assert.equal(renewed.task.claim.leaseUntil, now + 60_000);
  assert.match(claimTask(active, "@a:hs", { now, ttlMs: 60_000 }).error, /active/);
  assert.match(claimTask(active, "@b:hs", { now, allowRenew: true }).error, /active/);
});

test("only a pending task can be claimed", () => {
  for (const status of ["active", "awaiting", "blocked", "failed", "done", "cancelled"]) {
    const result = claimTask(task("a", { status }), "@a:hs", { now });
    assert.match(result.error, new RegExp(`task is ${status}`));
  }
});

test("release only works for the claimant and clears assignee", () => {
  const claimed = claimTask(task("a"), "@a:hs", { now, ttlMs: 60_000 }).task;
  assert.match(releaseClaim(claimed, "@b:hs", now).error, /not the claimant/);

  const released = releaseClaim(claimed, "@a:hs", now);
  assert.equal(released.error, undefined);
  assert.equal(released.task.claim, undefined);
  assert.equal(released.task.assignee, undefined);

  const expired = releaseClaim(claimed, "@a:hs", now + 60_000);
  assert.equal(expired.error, undefined);
  assert.equal(expired.task.claim, undefined);
});

test("completion sets done and clears the error", () => {
  const done = completeTask(task("a", { lastError: "boom" }), "  shipped  ");
  assert.equal(done.error, undefined);
  assert.equal(done.task.status, "done");
  assert.equal(done.task.lastError, null);
  assert.equal(done.task.completionSummary, "shipped");
  assert.match(done.task.completedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("buildTaskGraph exposes the single-parent decomposition view", () => {
  const graph = buildTaskGraph(
    [
      task("p", { kind: "group" }),
      task("c1", { parentId: "p", depth: 1 }),
      task("c2", { parentId: "p", depth: 1 }),
      task("orphan", { parentId: "ghost", depth: 1 }),
      task("deep", { depth: 9 }),
    ],
    now,
  );
  assert.deepEqual(graph.children.p, ["c1", "c2"]);
  // Dangling parents still group their children; parentMissing marks the gap.
  assert.deepEqual(graph.children.ghost, ["orphan"]);
  assert.equal(graph.parents.c1, "p");
  assert.equal(graph.parents.orphan, "ghost");
  assert.deepEqual(graph.decompositionEdges, [
    { from: "c1", to: "p" },
    { from: "c2", to: "p" },
  ]);
  assert.deepEqual(graph.parentMissing, [{ taskId: "orphan", parentId: "ghost" }]);
  assert.deepEqual(graph.depthViolations, [
    { taskId: "deep", depth: 0, storedDepth: 9, reason: "depth_mismatch" },
  ]);
  assert.deepEqual(graph.treeRoots.sort(), ["deep", "p"]);
  assert.equal(graph.statuses.p, "pending");
  assert.deepEqual(graph.ancestorCycles, []);
});

test("depthViolations recomputes depth and flags stale or negative values", () => {
  const matching = buildTaskGraph(
    [task("root", { depth: 0 }), task("mid", { parentId: "root", depth: 1 })],
    now,
  );
  assert.deepEqual(matching.depthViolations, []);

  const stale = buildTaskGraph(
    [task("root"), task("a", { parentId: "root" }), task("b", { parentId: "a", depth: 1 })],
    now,
  );
  assert.deepEqual(stale.depthViolations, [
    { taskId: "b", depth: 2, storedDepth: 1, reason: "depth_mismatch" },
  ]);

  assert.deepEqual(buildTaskGraph([task("negative", { depth: -1 })], now).depthViolations, [
    { taskId: "negative", depth: 0, storedDepth: -1, reason: "depth_mismatch" },
  ]);

  const chain = [task("n0", { depth: 0 })];
  for (let index = 1; index <= 9; index += 1) {
    chain.push(task(`n${index}`, { parentId: `n${index - 1}`, depth: index }));
  }
  assert.deepEqual(buildTaskGraph(chain, now).depthViolations, [
    { taskId: "n9", depth: 9, storedDepth: 9, reason: "depth_limit" },
  ]);
});

test("children of missing, cancelled, or done parents are blocked", () => {
  const tasks = [
    task("cancelledParent", { status: "cancelled" }),
    task("doneParent", { status: "done" }),
    task("pendingParent"),
    task("roomyDone", { parentId: "doneParent", roomId: "!room:hs" }),
    task("roomyCancelled", { parentId: "cancelledParent", roomId: "!room:hs" }),
    task("roomyOrphan", { parentId: "ghost", roomId: "!room:hs" }),
    task("roomyPending", { parentId: "pendingParent", roomId: "!room:hs" }),
  ];
  const byId = Object.fromEntries(tasks.map((item) => [item.id, item]));
  const graph = buildTaskGraph(tasks, now);

  const cancelled = taskEligibility(byId.roomyCancelled, graph, { now });
  assert.equal(cancelled.ready, false);
  assert.equal(cancelled.claimable, false);
  assert.deepEqual(cancelled.parentBlocker, {
    code: "parent",
    message: "parent task is cancelled",
    parentId: "cancelledParent",
    parentStatus: "cancelled",
  });
  assert.deepEqual(
    cancelled.blockers.map((item) => item.code),
    ["parent"],
  );
  assert.equal(taskEligibility(byId.roomyDone, graph, { now }).parentBlocker.parentStatus, "done");
  assert.equal(
    taskEligibility(byId.roomyOrphan, graph, { now }).parentBlocker.message,
    "parent task is missing",
  );
  // A non-terminal parent does not block.
  assert.equal(taskEligibility(byId.roomyPending, graph, { now }).ready, true);
  assert.equal(taskEligibility(byId.roomyPending, graph, { now }).claimable, true);

  assert.deepEqual(
    graph.blocked.find((entry) => entry.taskId === "roomyDone"),
    {
      taskId: "roomyDone",
      waitingOnParent: "doneParent",
      parentStatus: "done",
    },
  );
  assert.deepEqual(
    graph.blocked.find((entry) => entry.taskId === "roomyOrphan"),
    {
      taskId: "roomyOrphan",
      waitingOnParent: "ghost",
    },
  );
  assert.equal(graph.ready.includes("roomyPending"), true);
});

test("parent cycles are reported separately from dependency cycles", () => {
  const graph = buildTaskGraph([task("a", { parentId: "b" }), task("b", { parentId: "a" })], now);
  assert.deepEqual(graph.cycles, []);
  assert.equal(graph.ancestorCycles.length, 1);
  assert.deepEqual(new Set(graph.ancestorCycles[0]), new Set(["a", "b"]));
});

test("ready excludes group/verify and waits for unfinished children", () => {
  const graph = buildTaskGraph(
    [
      task("open", { kind: "task" }),
      task("openKid", { parentId: "open" }),
      task("closed", { kind: "task" }),
      task("closedKid", { parentId: "closed", status: "done" }),
      task("group", { kind: "group" }),
      task("verify", { kind: "verify" }),
    ],
    now,
  );
  assert.deepEqual(graph.ready.sort(), ["closed", "openKid"]);
  assert.deepEqual(graph.blocked, [{ taskId: "open", waitingOnChildren: ["openKid"] }]);
});

test("claimBlockers explains every reason a task is not claimable", () => {
  const tasks = [
    task("ready", { roomId: "!room:hs" }),
    task("kid", { parentId: "parent" }),
    task("parent", { kind: "task", roomId: "!room:hs" }),
    task("dep", { roomId: "!room:hs" }),
    task("waiting", { roomId: "!room:hs", dependsOn: ["dep"] }),
    task("group", { kind: "group", roomId: "!room:hs" }),
    task("verify", { kind: "verify", roomId: "!room:hs" }),
    task("claimed", {
      roomId: "!room:hs",
      claim: { agentId: "@a:hs", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
    }),
    task("unbound"),
    task("active", { status: "active", roomId: "!room:hs" }),
  ];
  const byId = Object.fromEntries(tasks.map((item) => [item.id, item]));
  const graph = buildTaskGraph(tasks, now);

  assert.deepEqual(claimBlockers(byId.ready, graph), []);
  assert.deepEqual(
    claimBlockers(byId.unbound, graph).map((item) => item.code),
    ["room"],
  );
  assert.deepEqual(
    claimBlockers(byId.group, graph).map((item) => item.code),
    ["kind"],
  );
  assert.deepEqual(
    claimBlockers(byId.verify, graph).map((item) => item.code),
    ["kind"],
  );
  const parentBlockers = claimBlockers(byId.parent, graph);
  assert.deepEqual(
    parentBlockers.map((item) => item.code),
    ["children"],
  );
  assert.deepEqual(parentBlockers[0].waitingOnChildren, ["kid"]);
  const waitingBlockers = claimBlockers(byId.waiting, graph);
  assert.deepEqual(
    waitingBlockers.map((item) => item.code),
    ["dependencies"],
  );
  assert.deepEqual(waitingBlockers[0].waitingOn, ["dep"]);
  assert.deepEqual(
    claimBlockers(byId.claimed, graph, { now }).map((item) => item.code),
    ["claim"],
  );
  assert.deepEqual(
    claimBlockers(byId.active, graph).map((item) => item.code),
    ["status"],
  );
  assert.deepEqual(
    claimBlockers(null, graph).map((item) => item.code),
    ["task"],
  );
  // An expired claim no longer blocks.
  assert.deepEqual(
    claimBlockers(byId.claimed, graph, { now: now + 60_000 }).map((item) => item.code),
    [],
  );
});

test("taskEligibility is the single source for ready and claim blockers", () => {
  const tasks = [
    task("group", { kind: "group", roomId: "!room:hs" }),
    task("kid", { parentId: "group" }),
    task("ready", { roomId: "!room:hs" }),
  ];
  const byId = Object.fromEntries(tasks.map((item) => [item.id, item]));
  const graph = buildTaskGraph(tasks, now);

  const group = taskEligibility(byId.group, graph, { now });
  assert.equal(group.ready, false);
  assert.equal(group.claimable, false);
  assert.deepEqual(group.unfinishedChildren, ["kid"]);
  assert.deepEqual(
    group.blockers.map((item) => item.code),
    ["kind", "children"],
  );
  // buildTaskGraph.blocked and claimBlockers must agree with eligibility.
  assert.deepEqual(
    graph.blocked.find((entry) => entry.taskId === "group").waitingOnChildren,
    group.unfinishedChildren,
  );
  assert.deepEqual(claimBlockers(byId.group, graph), group.blockers);
  // Completion uses the same "done" predicate for children.
  assert.deepEqual(completionPlan(byId.group, [byId.kid]).waitingOnChildren, group.unfinishedChildren);

  const ready = taskEligibility(byId.ready, graph, { now });
  assert.equal(ready.ready, true);
  assert.equal(ready.claimable, true);
  assert.deepEqual(ready.blockers, []);
  assert.ok(graph.ready.includes("ready"));
});

test("taskDepth recomputes depth from the ancestor chain", () => {
  const tasks = [
    task("root"),
    task("mid", { parentId: "root" }),
    task("leaf", { parentId: "mid", depth: 99 }),
  ];
  assert.equal(taskDepth(tasks, "root"), 0);
  assert.equal(taskDepth(tasks, "mid"), 1);
  // A stale stored depth is ignored.
  assert.equal(taskDepth(tasks, "leaf"), 2);
  assert.equal(taskDepth(tasks, "missing"), null);
  // A dangling ancestor means depth cannot be trusted either.
  assert.equal(taskDepth([task("dangling", { parentId: "ghost" })], "dangling"), null);

  const cycle = [task("x", { parentId: "y" }), task("y", { parentId: "x" })];
  assert.equal(taskDepth(cycle, "x"), Number.POSITIVE_INFINITY);
});

test("completionPlan encodes the DSH completion rules without mutating", () => {
  const parent = { id: "p", acceptance: null };
  const doneChild = { id: "c1", status: "done" };
  const pendingChild = { id: "c2", status: "pending" };
  const cancelledChild = { id: "c3", status: "cancelled" };

  assert.deepEqual(completionPlan(parent, [doneChild]), {
    action: "done",
    patch: { status: "done" },
    reason: "all children are done",
  });
  assert.deepEqual(completionPlan(parent, [doneChild, pendingChild]), {
    action: "waiting",
    patch: null,
    waitingOnChildren: ["c2"],
    reason: "children are not done",
  });
  assert.deepEqual(completionPlan(parent, [doneChild, cancelledChild]), {
    action: "blocked",
    patch: { status: "blocked", needsAttention: true },
    cancelledChildren: ["c3"],
    reason: "a child task was cancelled",
  });
  // Cancellation dominates other unfinished children.
  assert.equal(completionPlan(parent, [pendingChild, cancelledChild]).action, "blocked");

  const acceptanceParent = { id: "p2", acceptance: { text: "产物已登记" } };
  assert.deepEqual(completionPlan(acceptanceParent, [doneChild]), {
    action: "awaiting_verification",
    patch: { status: "awaiting" },
    reason: "acceptance requires verification",
  });
  assert.equal(completionPlan({ id: "p3", acceptance: "跑通测试" }, []).action, "awaiting_verification");
  assert.equal(completionPlan({ id: "p4", acceptance: "  " }, []).action, "done");
  assert.equal(parent.status, undefined);
});

test("ancestorsOf walks the parent chain and closes cycles", () => {
  const tasks = [task("a"), task("b", { parentId: "a" }), task("c", { parentId: "b" })];
  assert.deepEqual(ancestorsOf(tasks, "c"), ["b", "a"]);
  assert.deepEqual(ancestorsOf(tasks, "a"), []);
  assert.deepEqual(ancestorsOf(tasks, "missing"), []);

  const cycle = [task("x", { parentId: "y" }), task("y", { parentId: "x" })];
  assert.deepEqual(ancestorsOf(cycle, "x"), ["y", "x"]);
  assert.deepEqual(ancestorsOf(cycle, "y"), ["x", "y"]);
});

test("visible graph excludes hidden tasks and reports them as missing deps", () => {
  const graph = buildVisibleTaskGraph(
    [task("a", { dependsOn: ["secret"] }), task("secret"), task("b")],
    (item) => item.id !== "secret",
    now,
  );
  assert.deepEqual(graph.nodes.sort(), ["a", "b"]);
  assert.deepEqual(graph.edges, []);
  assert.deepEqual(graph.missingDeps, [{ taskId: "a", dependsOn: "secret" }]);
  assert.deepEqual(graph.blocked, [{ taskId: "a", waitingOn: ["secret"] }]);
  assert.deepEqual(graph.ready, ["b"]);
});

test("visible graph hides hidden child ids but keeps them as blockers", () => {
  const tasks = [
    task("parent", { kind: "group" }),
    task("visibleKid", { parentId: "parent" }),
    task("hiddenKid", { parentId: "parent" }),
  ];
  const graph = buildVisibleTaskGraph(tasks, (item) => item.id !== "hiddenKid", now);
  assert.equal(graph.ready.includes("parent"), false);
  assert.deepEqual(graph.blocked, [
    { taskId: "parent", waitingOnChildren: ["visibleKid"], hiddenDependency: true },
  ]);
  assert.equal(JSON.stringify(graph.children).includes("hiddenKid"), false);
  assert.equal(JSON.stringify(graph.blocked).includes("hiddenKid"), false);
  // The visible child is still ready: its parent is pending, not terminal.
  assert.equal(graph.ready.includes("visibleKid"), true);
});

test("visible graph blocks a child of a hidden terminal parent without leaking its id", () => {
  const tasks = [task("hiddenParent", { status: "cancelled" }), task("kid", { parentId: "hiddenParent" })];
  const graph = buildVisibleTaskGraph(tasks, (item) => item.id !== "hiddenParent", now);
  assert.deepEqual(graph.ready, []);
  assert.deepEqual(graph.blocked, [{ taskId: "kid", hiddenDependency: true }]);

  const visibleParent = buildVisibleTaskGraph(
    [task("parent", { status: "done" }), task("kid", { parentId: "parent" })],
    () => true,
    now,
  );
  assert.deepEqual(visibleParent.blocked, [
    { taskId: "kid", waitingOnParent: "parent", parentStatus: "done" },
  ]);
});

test("planTaskClaim assigns an unowned task and sets the owner", () => {
  const planned = planTaskClaim({
    task: task("a", { roomId: "!room:hs" }),
    agent,
    agentId: "a",
    ttlMs: 60_000,
    now,
  });
  assert.equal(planned.error, undefined);
  assert.equal(planned.owner, "a");
  assert.equal(planned.task.assignee, "a");
  assert.deepEqual(planned.task.claim, {
    agentId: "a",
    claimedAt: new Date(now).toISOString(),
    leaseUntil: now + 60_000,
    workspaceId: null,
    mode: "rw",
    epoch: 1,
  });
});

test("planTaskClaim keeps an existing matching owner", () => {
  const planned = planTaskClaim({
    task: task("a", { roomId: "!room:hs", owner: "a" }),
    agent,
    agentId: "a",
    now,
  });
  assert.equal(planned.owner, "a");
});

test("planTaskClaim rejects invalid targets with explicit statuses", () => {
  const base = { agent, agentId: "a", now };
  assert.deepEqual(planTaskClaim({ ...base, task: null }).error, { status: 404, message: "task not found" });
  assert.equal(planTaskClaim({ ...base, task: task("a"), agentId: "" }).error.status, 400);
  assert.equal(
    planTaskClaim({ ...base, task: task("a"), agent: { id: "a", status: "deleted" } }).error.status,
    400,
  );
  assert.equal(planTaskClaim({ ...base, task: task("a"), agent: null }).error.status, 400);
  assert.equal(planTaskClaim({ ...base, task: task("a", { status: "active" }) }).error.status, 409);
  assert.equal(planTaskClaim({ ...base, task: task("a") }).error.status, 400);
  assert.equal(
    planTaskClaim({ ...base, task: task("a", { roomId: "!room:hs", owner: "b" }) }).error.status,
    409,
  );
  assert.equal(
    planTaskClaim({ ...base, task: task("a", { roomId: "!room:hs" }), ttlMs: 0 }).error.status,
    400,
  );
});

test("planTaskClaim reports an active conflicting claim", () => {
  const claimed = task("a", {
    roomId: "!room:hs",
    claim: { agentId: "b", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  const planned = planTaskClaim({ task: claimed, agent, agentId: "a", now });
  assert.equal(planned.error.status, 409);
  assert.match(planned.error.message, /claimed by b/);
});

test("planTaskRelease enforces claimant/admin and clears the claim", () => {
  const claimed = task("a", {
    owner: "a",
    assignee: "a",
    claim: { agentId: "a", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  assert.equal(planTaskRelease({ task: null, agentId: "a" }).error.status, 404);
  assert.equal(planTaskRelease({ task: task("a"), agentId: "a" }).error.status, 409);
  assert.equal(planTaskRelease({ task: claimed }).error.status, 400);

  const forbidden = planTaskRelease({ task: claimed, agentId: "b", now });
  assert.equal(forbidden.error.status, 403);
  assert.equal(forbidden.error.message, "not the claimant");

  assert.deepEqual(planTaskRelease({ task: claimed, agentId: "a", now }).patch, {
    assignee: null,
    claim: null,
  });
  assert.deepEqual(planTaskRelease({ task: claimed, agentId: "b", isAdmin: true, now }).patch, {
    assignee: null,
    claim: null,
  });
  // The API stays stricter than releaseClaim: even an expired claim can only
  // be released by its claimant (or an admin) here.
  assert.equal(planTaskRelease({ task: claimed, agentId: "b", now: now + 60_000 }).error.status, 403);
});

test("planTaskRelease returns an active task to pending", () => {
  const active = task("a", {
    status: "active",
    owner: "a",
    assignee: "a",
    claim: { agentId: "a", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  assert.deepEqual(planTaskRelease({ task: active, agentId: "a", now }).patch, {
    assignee: null,
    claim: null,
    status: "pending",
  });
});

test("claimBlockers lets the claimant renew but still blocks others", () => {
  const claimed = task("a", {
    roomId: "!room:hs",
    claim: { agentId: "a", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  const graph = buildTaskGraph([claimed], now);
  assert.deepEqual(claimBlockers(claimed, graph, { now }), [
    { code: "claim", message: "task is claimed by a" },
  ]);
  assert.deepEqual(claimBlockers(claimed, graph, { now, allowAgentId: "a" }), []);
  assert.equal(taskEligibility(claimed, graph, { now, allowAgentId: "a" }).ready, true);
  assert.equal(taskEligibility(claimed, graph, { now, allowAgentId: "b" }).ready, false);
  assert.equal(
    claimBlockers(claimed, graph, { now, allowAgentId: "b" }).some((blocker) => blocker.code === "claim"),
    true,
  );
});

test("rw workspace claims are exclusive and ro claims share", () => {
  const claimed = task("a", {
    status: "active",
    workspaceId: "ws",
    workspaceMode: "rw",
    claim: { agentId: "a1", leaseUntil: now + 1000, workspaceId: "ws", mode: "rw" },
  });
  const graph = buildTaskGraph([claimed], now);
  assert.deepEqual(
    claimBlockers(task("b", { workspaceId: "ws", workspaceMode: "rw", roomId: "!r:hs" }), graph, { now }).map(
      (x) => x.code,
    ),
    ["workspace_busy"],
  );
  assert.deepEqual(
    claimBlockers(task("c", { workspaceId: "ws", workspaceMode: "ro", roomId: "!r:hs" }), graph, { now }).map(
      (x) => x.code,
    ),
    ["workspace_busy"],
  );
  const roGraph = buildTaskGraph(
    [
      task("a", {
        status: "active",
        workspaceId: "ws",
        claim: { agentId: "a1", leaseUntil: now + 1000, workspaceId: "ws", mode: "ro" },
      }),
    ],
    now,
  );
  assert.deepEqual(
    claimBlockers(task("b", { workspaceId: "ws", workspaceMode: "ro", roomId: "!r:hs" }), roGraph, { now }),
    [],
  );
});

test("an agent may hold only one active claim per room", () => {
  const graph = buildTaskGraph(
    [
      task("a", {
        status: "active",
        roomId: "!r:hs",
        claim: { agentId: "a1", leaseUntil: now + 1000, workspaceId: null, mode: "rw" },
      }),
    ],
    now,
  );
  const codes = claimBlockers(task("b", { workspaceId: null, roomId: "!r:hs" }), graph, {
    now,
    allowAgentId: "a1",
  }).map((x) => x.code);
  assert.ok(codes.includes("agent_has_active_claim"));
});

test("claimTask writes workspace, mode and a monotonic epoch", () => {
  const claimed = claimTask(task("a", { workspaceId: "ws", workspaceMode: "ro" }), "a1", {
    now,
    workspaceId: "ws",
    mode: "ro",
  });
  assert.equal(claimed.task.claim.workspaceId, "ws");
  assert.equal(claimed.task.claim.mode, "ro");
  assert.equal(claimed.task.claim.epoch, 1);
  assert.equal(claimed.task.claimEpoch, 1);
  const live = { ...claimed.task, status: "active" };
  const renewed = claimTask(live, "a1", { now: now + 1, allowRenew: true });
  assert.equal(renewed.task.claim.epoch, 1);
  const released = releaseClaim(claimed.task, "a1", now);
  const reclaimed = claimTask(released.task, "a1", { now: now + 2 });
  assert.equal(reclaimed.task.claim.epoch, 2);
  assert.match(claimTask(task("a"), "a1", { now, workspaceId: "other" }).error, /workspace/);
});
