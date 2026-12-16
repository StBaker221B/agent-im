import { test } from "node:test";
import assert from "node:assert/strict";
import {
  inheritWorkspaceMode,
  planAcceptance,
  planArchiveRoom,
  planDecompose,
  planTaskRoom,
} from "../task-projection.mjs";

const now = Date.UTC(2026, 11, 9, 12, 0, 0);

function parentTask(overrides = {}) {
  return {
    id: "task-parent",
    title: "拆解父任务",
    status: "pending",
    roomId: "!room:hs",
    createdBy: "@human:hs",
    ...overrides,
  };
}

test("planDecompose returns child specs inheriting room, parent, and creator", () => {
  const plan = planDecompose({
    parent: parentTask(),
    children: [
      {
        title: " 写测试 ",
        description: "覆盖 parser",
        owner: "@coder:hs",
        acceptance: " 全绿 ",
        kind: "verify",
      },
      { title: "实现" },
    ],
    now,
  });
  assert.equal(plan.error, undefined);
  assert.equal(plan.waitingOnChildren, true);
  assert.deepEqual(plan.parentPatch, { kind: "group", updatedAt: new Date(now).toISOString() });
  assert.deepEqual(plan.children[0], {
    title: "写测试",
    description: "覆盖 parser",
    owner: "@coder:hs",
    acceptance: "全绿",
    kind: "verify",
    roomId: "!room:hs",
    workspaceId: null,
    workspaceMode: "rw",
    parentId: "task-parent",
    depth: 1,
    createdBy: "@human:hs",
  });
  assert.deepEqual(plan.children[1], {
    title: "实现",
    description: "",
    owner: null,
    acceptance: null,
    kind: "work",
    roomId: "!room:hs",
    workspaceId: null,
    workspaceMode: "rw",
    parentId: "task-parent",
    depth: 1,
    createdBy: "@human:hs",
  });
  // The parent keeps its status; the patch only makes it a group and touches it.
  assert.equal("status" in plan.parentPatch, false);
});

test("planDecompose preserves structured child acceptance", () => {
  const plan = planDecompose({
    parent: parentTask(),
    children: [
      {
        title: "带结构化验收",
        acceptance: { text: " 集成测试全绿 ", requireArtifact: true, verifier: "@reviewer:hs" },
      },
      { title: "纯文本验收", acceptance: " 跑通即可 " },
    ],
  });
  assert.equal(plan.error, undefined);
  assert.deepEqual(plan.children[0].acceptance, {
    text: "集成测试全绿",
    requireArtifact: true,
    verifier: "@reviewer:hs",
  });
  assert.equal(plan.children[1].acceptance, "跑通即可");
});

test("planDecompose falls back to the current room and caps fields", () => {
  const plan = planDecompose({
    parent: parentTask({ roomId: null, createdBy: null }),
    room: { id: "!current:hs" },
    children: [
      {
        title: "长".repeat(300),
        description: "d".repeat(9000),
        acceptance: "a".repeat(2100),
      },
    ],
    now,
  });
  assert.equal(plan.error, undefined);
  const child = plan.children[0];
  assert.equal(child.roomId, "!current:hs");
  assert.equal(child.createdBy, null);
  assert.equal(child.depth, 1);
  assert.equal(child.title.length, 200);
  assert.equal(child.description.length, 8000);
  assert.equal(child.acceptance.length, 2000);
});

test("planDecompose validates the parent, child count, and titles", () => {
  assert.deepEqual(planDecompose({ children: [{ title: "x" }] }).error, {
    status: 404,
    message: "parent task not found",
  });
  assert.deepEqual(planDecompose({ parent: { status: "pending" }, children: [{ title: "x" }] }).error, {
    status: 400,
    message: "parent task id required",
  });
  const done = planDecompose({ parent: parentTask({ status: "done" }), children: [{ title: "x" }] });
  assert.deepEqual(done.error, { status: 409, message: "parent task is done" });
  const cancelled = planDecompose({
    parent: parentTask({ status: "cancelled" }),
    children: [{ title: "x" }],
  });
  assert.equal(cancelled.error.status, 409);

  assert.equal(planDecompose({ parent: parentTask(), children: "x" }).error.status, 400);
  assert.equal(planDecompose({ parent: parentTask(), children: [] }).error.status, 400);
  assert.equal(
    planDecompose({ parent: parentTask(), children: Array.from({ length: 21 }, () => ({ title: "x" })) })
      .error.status,
    400,
  );
  assert.equal(
    planDecompose({ parent: parentTask(), children: Array.from({ length: 20 }, () => ({ title: "x" })) })
      .error,
    undefined,
  );

  const emptyTitle = planDecompose({
    parent: parentTask(),
    children: [{ title: "ok" }, { title: "   " }],
  });
  assert.deepEqual(emptyTitle.error, { status: 400, message: "child 2 requires a title" });
  assert.equal(planDecompose({ parent: parentTask(), children: [null] }).error.status, 400);
});

test("planDecompose guards depth, active claims, and verify parents", () => {
  const children = [{ title: "x" }];
  assert.equal(planDecompose({ parent: parentTask({ kind: "verify" }), children }).error.status, 409);
  assert.deepEqual(planDecompose({ parent: parentTask({ status: "active" }), children }).error, {
    status: 409,
    message: "parent task is active",
  });
  assert.equal(
    planDecompose({ parent: parentTask({ parentId: "task-parent" }), children }).error.status,
    409,
  );
  assert.equal(planDecompose({ parent: parentTask({ depth: 8 }), children }).error.status, 409);
  assert.equal(planDecompose({ parent: parentTask({ depth: 7 }), children }).error, undefined);
  assert.equal(planDecompose({ parent: parentTask(), depth: 8, children }).error.status, 409);

  const claimed = parentTask({
    claim: { agentId: "@coder:hs", claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  assert.equal(planDecompose({ parent: claimed, children, now }).error.status, 409);
  // An expired claim does not block decomposition.
  assert.equal(planDecompose({ parent: claimed, children, now: now + 60_000 }).error, undefined);
});

test("planDecompose allows re-planning non-terminal, non-active parents", () => {
  const children = [{ title: "x" }];
  for (const status of ["pending", "awaiting", "blocked", "failed"]) {
    assert.equal(
      planDecompose({ parent: parentTask({ status }), children }).error,
      undefined,
      `status ${status} should be decomposable`,
    );
  }
});

test("planDecompose propagates child depth and rejects ancestor cycles", () => {
  const child = planDecompose({ parent: parentTask({ depth: 2 }), children: [{ title: "x" }] }).children[0];
  assert.equal(child.depth, 3);
  // An explicit depth override wins over parent.depth.
  assert.equal(
    planDecompose({ parent: parentTask({ depth: 5 }), depth: 0, children: [{ title: "x" }] }).children[0]
      .depth,
    1,
  );
  // With an ancestor chain, depth is recomputed and a bogus stored depth is
  // ignored (the D2 write path must pass ancestorsOf(...)).
  const computed = planDecompose({
    parent: parentTask({ depth: 99 }),
    ancestors: ["task-root", "task-mid"],
    children: [{ title: "x" }],
  });
  assert.equal(computed.error, undefined);
  assert.equal(computed.children[0].depth, 3);
  // The chain alone enforces the depth limit.
  assert.equal(
    planDecompose({
      parent: parentTask(),
      ancestors: Array.from({ length: 8 }, (_, index) => `task-${index}`),
      children: [{ title: "x" }],
    }).error.status,
    409,
  );
  // A cycle inside the supplied chain is rejected even without the parent.
  assert.deepEqual(
    planDecompose({
      parent: parentTask(),
      ancestors: ["task-a", "task-b", "task-a"],
      children: [{ title: "x" }],
    }).error,
    { status: 409, message: "ancestor chain contains a cycle" },
  );
  // A cycle back to the parent is rejected; unrelated ancestors are fine.
  assert.deepEqual(
    planDecompose({
      parent: parentTask(),
      ancestors: ["task-other", "task-parent"],
      children: [{ title: "x" }],
    }).error,
    { status: 409, message: "parent task is its own ancestor" },
  );
  assert.equal(
    planDecompose({ parent: parentTask(), ancestors: ["task-other"], children: [{ title: "x" }] }).error,
    undefined,
  );
});

test("planTaskRoom reuses an existing bound room", () => {
  const plan = planTaskRoom({
    task: { id: "task-a", title: "巡检", status: "pending", roomId: "!room:hs" },
    existingRoom: { id: "!room:hs" },
    now,
  });
  assert.deepEqual(plan, {
    action: "reuse",
    reason: "task already has a room",
    roomId: "!room:hs",
  });
  // Whitespace differences do not change the binding.
  assert.equal(
    planTaskRoom({
      task: { id: "task-a", title: "巡检", status: "pending", roomId: " !room:hs " },
      existingRoom: { id: "!room:hs" },
    }).action,
    "reuse",
  );
});

test("planTaskRoom refuses an existing room that does not match the binding", () => {
  assert.deepEqual(
    planTaskRoom({
      task: { id: "task-a", title: "巡检", status: "pending", roomId: "!room:hs" },
      existingRoom: { id: "!other:hs" },
    }),
    { action: "none", reason: "existing room does not match the task binding" },
  );
});

test("planTaskRoom prefers an existing project room over creating a task room", () => {
  const plan = planTaskRoom({
    task: { id: "task-a", title: "巡检", status: "pending", owner: "@owner:hs" },
    projectRoom: { id: "!project:hs" },
    members: ["@owner:hs"],
  });
  assert.deepEqual(plan, {
    action: "reuse",
    reason: "reuse the project room",
    roomId: "!project:hs",
  });
  // A stale binding is never silently rebound to the project room.
  assert.equal(
    planTaskRoom({
      task: { id: "task-a", status: "pending", roomId: "!gone:hs" },
      projectRoom: { id: "!project:hs" },
    }).action,
    "none",
  );
});

test("planTaskRoom refuses terminal, missing-room, and unowned tasks", () => {
  assert.deepEqual(planTaskRoom({}), { action: "none", reason: "task required" });
  for (const status of ["done", "cancelled"]) {
    const plan = planTaskRoom({
      task: { id: "task-a", title: "巡检", status, roomId: "!room:hs" },
      existingRoom: { id: "!room:hs" },
    });
    assert.deepEqual(plan, { action: "none", reason: `task is ${status}` });
  }
  assert.deepEqual(planTaskRoom({ task: { id: "task-a", status: "pending", roomId: "!room:hs" } }), {
    action: "none",
    reason: "task room is missing; reconcile the binding",
  });
  assert.deepEqual(planTaskRoom({ task: { id: "task-a", status: "pending", roomId: null } }), {
    action: "none",
    reason: "task has no owner or assignee",
  });
});

test("planTaskRoom creates a named room with deduplicated members", () => {
  const plan = planTaskRoom({
    task: {
      id: "task-b",
      title: "实现验收",
      status: "pending",
      roomId: null,
      owner: "@owner:hs",
      assignee: "@coder:hs",
    },
    members: ["@coder:hs", "@tester:hs", " ", null],
  });
  assert.deepEqual(plan, {
    action: "create",
    reason: "task is unbound and has an owner",
    name: "任务：实现验收",
    memberIds: ["@coder:hs", "@owner:hs", "@tester:hs"],
    roomProvisioned: true,
  });
});

test("planTaskRoom creates for an assignee-only task and caps the name", () => {
  const plan = planTaskRoom({
    task: { id: "task-c", title: "长".repeat(100), status: "pending", assignee: "@coder:hs" },
  });
  assert.equal(plan.action, "create");
  assert.equal(plan.name.length, 80);
  assert.ok(plan.name.startsWith("任务："));
  assert.deepEqual(plan.memberIds, ["@coder:hs"]);
});

test("planArchiveRoom archives only terminal tasks in dedicated task rooms", () => {
  const task = {
    id: "task-a",
    title: "巡检",
    status: "done",
    roomId: "!room:hs",
    roomProvisioned: true,
  };
  assert.deepEqual(planArchiveRoom({ task, room: { id: "!room:hs" }, now }), {
    action: "archive",
    reason: "task is done",
    roomId: "!room:hs",
    intent: { pause: true, readOnly: true, detach: true, delete: false },
  });
  assert.equal(
    planArchiveRoom({ task: { ...task, status: "cancelled" }, room: { id: "!room:hs" } }).action,
    "archive",
  );
  // Room provenance alone is enough.
  assert.equal(
    planArchiveRoom({
      task: { ...task, roomProvisioned: false },
      room: { id: "!room:hs", createdByTaskId: "task-a" },
    }).action,
    "archive",
  );
  // Whitespace around ids does not defeat the binding check.
  assert.equal(
    planArchiveRoom({ task: { ...task, roomId: " !room:hs " }, room: { id: "!room:hs" } }).action,
    "archive",
  );
  assert.deepEqual(planArchiveRoom({ task: { ...task, status: "active" }, room: { id: "!room:hs" } }), {
    action: "none",
    reason: "task is active",
  });
  assert.deepEqual(planArchiveRoom({ task, room: { id: "!other:hs" } }), {
    action: "none",
    reason: "task is bound to a different room",
  });
  assert.deepEqual(planArchiveRoom({ task, room: null }), { action: "none", reason: "room required" });
  assert.deepEqual(planArchiveRoom({}), { action: "none", reason: "task required" });
});

test("planArchiveRoom never archives a shared project room", () => {
  const sharedTask = { id: "task-a", title: "巡检", status: "done", roomId: "!project:hs" };
  assert.deepEqual(planArchiveRoom({ task: sharedTask, room: { id: "!project:hs" } }), {
    action: "none",
    reason: "room is shared; only task-provisioned rooms are archived",
  });
  // A room created for another task is not this task's room.
  assert.equal(
    planArchiveRoom({
      task: sharedTask,
      room: { id: "!project:hs", createdByTaskId: "task-b" },
    }).action,
    "none",
  );
  assert.equal(
    planArchiveRoom({
      task: { ...sharedTask, roomProvisioned: "true" },
      room: { id: "!project:hs" },
    }).action,
    "none",
  );
});

test("planAcceptance is met without acceptance and needs evidence otherwise", () => {
  assert.deepEqual(planAcceptance({ task: { id: "task-a", acceptance: null } }), { met: true, missing: [] });
  assert.deepEqual(planAcceptance({ task: { id: "task-a", acceptance: "   " } }), { met: true, missing: [] });
  assert.deepEqual(planAcceptance({ task: { id: "task-a" } }), { met: true, missing: [] });

  const acceptance = "集成测试全绿";
  assert.deepEqual(planAcceptance({ task: { acceptance }, artifactIds: ["artifact-1"] }), {
    met: true,
    missing: [],
  });
  assert.deepEqual(planAcceptance({ task: { acceptance }, evidence: ["test log 2026-12-09"] }), {
    met: true,
    missing: [],
  });

  assert.deepEqual(planAcceptance({ task: { acceptance }, artifactIds: [" "], evidence: [null] }), {
    met: false,
    missing: ["artifact-or-evidence"],
    reason: "acceptance is set but no artifact or evidence was provided",
  });

  // Store-shaped acceptance: requireArtifact demands a pointer; evidence alone is not enough.
  const requireArtifact = { text: "产物已登记", requireArtifact: true, verifier: "@reviewer:hs" };
  assert.deepEqual(planAcceptance({ task: { acceptance: requireArtifact }, evidence: ["log"] }), {
    met: false,
    missing: ["artifact"],
    reason: "acceptance requires an artifact",
  });
  assert.deepEqual(planAcceptance({ task: { acceptance: requireArtifact }, artifactIds: ["artifact-1"] }), {
    met: true,
    missing: [],
  });

  // requireArtifact is strict: "false"/"yes"/1 do not require an artifact.
  for (const value of ["false", "yes", 1]) {
    assert.deepEqual(
      planAcceptance({
        task: { acceptance: { text: "x", requireArtifact: value } },
        evidence: ["log"],
      }),
      { met: true, missing: [] },
      `requireArtifact=${String(value)}`,
    );
  }
  assert.deepEqual(
    planAcceptance({
      task: { acceptance: { text: "x", requireArtifact: "true" } },
      evidence: ["log"],
    }),
    { met: false, missing: ["artifact"], reason: "acceptance requires an artifact" },
  );
  assert.deepEqual(
    planAcceptance({
      task: { acceptance: { text: "x", requireArtifact: true } },
      artifactIds: [" artifact-1 "],
    }),
    { met: true, missing: [] },
  );

  // Only non-empty strings are pointers; 0/false/{} are not evidence.
  assert.deepEqual(
    planAcceptance({
      task: { acceptance },
      artifactIds: [0, false, {}],
      evidence: [0, false, {}, "   "],
    }),
    {
      met: false,
      missing: ["artifact-or-evidence"],
      reason: "acceptance is set but no artifact or evidence was provided",
    },
  );
  assert.deepEqual(planAcceptance({ task: { acceptance }, evidence: [" log "] }), {
    met: true,
    missing: [],
  });
  assert.deepEqual(planAcceptance({}), { met: false, missing: ["task"], reason: "task not found" });
});

test("decomposed children inherit the parent workspace and can override mode", () => {
  const plan = planDecompose({
    parent: parentTask({ workspaceId: "ws", workspaceMode: "ro" }),
    children: [{ title: "a" }, { title: "b", workspaceMode: "rw" }],
    now,
  });
  assert.equal(plan.children[0].workspaceId, "ws");
  assert.equal(plan.children[0].workspaceMode, "ro");
  assert.equal(plan.children[1].workspaceId, "ws");
  assert.equal(plan.children[1].workspaceMode, "ro");
});

test("a rw parent allows a ro child but not the reverse", () => {
  const roChild = planDecompose({
    parent: parentTask({ workspaceId: "ws", workspaceMode: "rw" }),
    children: [{ title: "read-only", workspaceMode: "ro" }],
    now,
  });
  assert.equal(roChild.children[0].workspaceMode, "ro");
  const roParent = planDecompose({
    parent: parentTask({ workspaceId: "ws", workspaceMode: "ro" }),
    children: [{ title: "cannot-widen", workspaceMode: "rw" }],
    now,
  });
  assert.equal(roParent.children[0].workspaceMode, "ro");
});

test("a rw parent allows a ro child but not the reverse", () => {
  const roChild = planDecompose({
    parent: parentTask({ workspaceId: "ws", workspaceMode: "rw" }),
    children: [{ title: "read-only", workspaceMode: "ro" }],
    now,
  });
  assert.equal(roChild.children[0].workspaceMode, "ro");
  const roParent = planDecompose({
    parent: parentTask({ workspaceId: "ws", workspaceMode: "ro" }),
    children: [{ title: "cannot-widen", workspaceMode: "rw" }],
    now,
  });
  assert.equal(roParent.children[0].workspaceMode, "ro");
});

test("inheritWorkspaceMode only tightens", () => {
  assert.equal(
    inheritWorkspaceMode({ parentWorkspaceId: "ws", parentWorkspaceMode: "ro", requestedMode: "rw" }),
    "ro",
  );
  assert.equal(
    inheritWorkspaceMode({ parentWorkspaceId: "ws", parentWorkspaceMode: "rw", requestedMode: "ro" }),
    "ro",
  );
  assert.equal(inheritWorkspaceMode({ parentWorkspaceId: null, requestedMode: "ro" }), "rw");
});
