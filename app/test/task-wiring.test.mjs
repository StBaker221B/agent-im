import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assignedTaskDueAt,
  planAgentClaim,
  planAgentLeaseRelease,
  planAgentRelease,
  planAncestorRollup,
  planChildOwner,
  planIdleTaskHeartbeat,
  planManualDone,
  planParentAuthorization,
  planParentLink,
  planRoomArchiveSafety,
  planTaskDone,
  planTaskDeleteBlockers,
  planTaskOwnerChange,
  planTaskPatch,
  planTaskRetryReset,
  planTaskTenantAccess,
  planTaskVerify,
  sanitizeTaskAuditEntry,
  stableDecomposeKey,
} from "../task-wiring.mjs";
import { tenantAuditWriter } from "../gateway-host.mjs";
import { buildTaskGraph } from "../task-graph.mjs";
import { canSeeTask } from "../visibility.mjs";

function task(id, overrides = {}) {
  return {
    id,
    title: id,
    status: "pending",
    kind: "task",
    parentId: null,
    roomId: "!room:hs",
    ...overrides,
  };
}

const agent = { id: "@verifier:hs", status: "active" };
const room = { id: "!room:hs", memberIds: ["@verifier:hs", "@owner:hs"] };

test("planParentLink validates room, tenant, status, kind, cycle, and depth", () => {
  const parent = task("p");
  const ok = planParentLink({
    parent,
    chainDepth: 0,
    roomId: "!room:hs",
    parentTenant: "default",
    roomTenant: "default",
    kind: "work",
  });
  assert.deepEqual(ok, { parentId: "p", depth: 1, kind: "task" });

  assert.equal(planParentLink({ parent: null, chainDepth: 0 }).error.status, 404);
  assert.equal(planParentLink({ parent: task("p", { status: "done" }), chainDepth: 0 }).error.status, 409);
  // An active parent may still grow (liquid-org flow), but only for an
  // authorized actor; another agent's live claim is the 409 case (D2a.1).
  const activeParent = task("p", { status: "active", owner: "@owner:hs" });
  assert.equal(planParentLink({ parent: activeParent, chainDepth: 0 }).error.status, 403);
  const claimedAt = Date.now();
  const claimedActive = planParentLink({
    parent: {
      ...activeParent,
      claim: {
        agentId: "@other:hs",
        claimedAt: new Date(claimedAt).toISOString(),
        leaseUntil: claimedAt + 60_000,
      },
    },
    chainDepth: 0,
    actorAgentId: "@owner:hs",
    now: claimedAt,
  });
  assert.equal(claimedActive.error.status, 409);
  assert.match(claimedActive.error.message, /claimed by @other:hs/);
  assert.equal(planParentLink({ parent: task("p", { kind: "verify" }), chainDepth: 0 }).error.status, 409);
  assert.equal(
    planParentLink({ parent: task("p", { roomId: "!other:hs" }), chainDepth: 0, roomId: "!room:hs" }).error
      .status,
    409,
  );
  assert.equal(
    planParentLink({ parent, chainDepth: 0, parentTenant: "a", roomTenant: "b" }).error.status,
    409,
  );
  assert.equal(planParentLink({ parent, chainDepth: Number.POSITIVE_INFINITY }).error.status, 409);
  assert.equal(planParentLink({ parent, chainDepth: null }).error.status, 409);
  assert.equal(planParentLink({ parent, chainDepth: 8 }).error.status, 409);
  assert.equal(planParentLink({ parent, chainDepth: 0, kind: "group" }).error.status, 400);

  const self = planParentLink({ parent, childId: "p", chainDepth: 0 });
  assert.equal(self.error.status, 409);
  const cycle = planParentLink({ parent, childId: "c", ancestors: ["p", "c"], chainDepth: 1 });
  assert.equal(cycle.error.status, 409);
  // Ambiguous tenant context fails closed instead of allowing a link.
  assert.equal(planParentLink({ parent, chainDepth: 0 }).error.message, "parent task tenant is unknown");
  assert.equal(
    planParentLink({ parent, chainDepth: 0, parentTenant: "default" }).error.message,
    "parent task tenant is unknown",
  );
});

test("planTaskDone follows completionPlan for leaves and parents", () => {
  assert.equal(planTaskDone({ task: task("leaf") }).action, "done");
  const awaiting = planTaskDone({
    task: task("leaf", { acceptance: { text: "evidence" }, status: "active" }),
  });
  assert.equal(awaiting.action, "awaiting_verification");
  assert.deepEqual(awaiting.patch, {
    status: "awaiting",
    claim: null,
    assignee: null,
    verificationFailed: false,
  });

  const waiting = planTaskDone({
    task: task("parent", { status: "active" }),
    children: [task("c1", { status: "active" }), task("c2", { status: "done" })],
  });
  assert.equal(waiting.action, "waiting");
  assert.equal(waiting.patch, null);
  assert.deepEqual(waiting.waitingOnChildren, ["c1"]);

  const blocked = planTaskDone({
    task: task("parent", { status: "active" }),
    children: [task("c1", { status: "cancelled" })],
  });
  assert.equal(blocked.action, "blocked");
  assert.deepEqual(blocked.patch, { status: "blocked", needsAttention: true });

  const parentAwaiting = planTaskDone({
    task: task("parent", { acceptance: "verify me" }),
    children: [task("c1", { status: "done" })],
  });
  assert.equal(parentAwaiting.action, "awaiting_verification");
});

test("planTaskVerify requires an awaiting task or children and creates a pass record", () => {
  const pending = planTaskVerify({
    task: task("t"),
    verdict: "pass",
    agent,
    room,
    verifierId: agent.id,
  });
  assert.equal(pending.error.status, 409);

  const awaiting = planTaskVerify({
    task: task("t", { status: "awaiting" }),
    verdict: "pass",
    agent,
    room,
    verifierId: agent.id,
  });
  assert.equal(awaiting.action, "pass");
  assert.equal(awaiting.patch.status, "done");
  assert.equal(awaiting.patch.claim, null);
  assert.equal(awaiting.patch.verifiedBy, agent.id);
  assert.equal(awaiting.patch.verification.verdict, "pass");
  assert.equal(awaiting.patch.verificationHistory.length, 1);
  assert.equal(awaiting.patch.assignee, null);
});

test("planTaskVerify enforces independence, room membership, and named verifiers", () => {
  const base = task("t", { status: "awaiting", owner: "@owner:hs" });
  assert.equal(
    planTaskVerify({ task: base, verdict: "pass", agent, room, verifierId: "@owner:hs" }).error.status,
    409,
  );
  const claimant = task("t", {
    status: "awaiting",
    claim: { agentId: agent.id, leaseUntil: Date.now() + 1 },
  });
  assert.equal(
    planTaskVerify({ task: claimant, verdict: "pass", agent, room, verifierId: agent.id }).error.status,
    409,
  );
  assert.equal(
    planTaskVerify({
      task: task("t", { status: "awaiting" }),
      verdict: "pass",
      agent,
      room: { id: "!room:hs", memberIds: ["@owner:hs"] },
      verifierId: agent.id,
    }).error.status,
    403,
  );
  assert.equal(
    planTaskVerify({
      task: task("t", { status: "awaiting", roomId: null }),
      verdict: "pass",
      agent,
      room: null,
      verifierId: agent.id,
    }).error.status,
    409,
  );
  assert.equal(
    planTaskVerify({
      task: task("t", { status: "awaiting", acceptance: { text: "x", verifier: "@named:hs" } }),
      verdict: "pass",
      agent,
      room,
      verifierId: agent.id,
      isAdmin: true,
    }).error.status,
    409,
  );
});

test("planTaskVerify enforces acceptance and escalates two failures", () => {
  const strict = task("t", {
    status: "awaiting",
    acceptance: { text: "artifact required", requireArtifact: true },
    artifactIds: [],
  });
  const missing = planTaskVerify({ task: strict, verdict: "pass", agent, room, verifierId: agent.id });
  assert.equal(missing.error.status, 400);
  assert.deepEqual(missing.error.missing, ["artifact"]);

  const withArtifact = { ...strict, artifactIds: ["art_1"] };
  assert.equal(
    planTaskVerify({ task: withArtifact, verdict: "pass", agent, room, verifierId: agent.id }).action,
    "pass",
  );

  const first = planTaskVerify({ task: strict, verdict: "fail", agent, room, verifierId: agent.id });
  assert.equal(first.action, "fail");
  assert.equal(first.failures, 1);
  assert.equal(first.patch.status, "pending");
  assert.equal(first.patch.claim, null);
  assert.equal(first.patch.assignee, null);
  assert.equal(first.patch.verificationFailed, false);
  assert.equal(first.patch.verification.failures.length, 1);

  const prior = {
    ...strict,
    verificationFailures: 1,
    verification: { verdict: "fail", failures: [{ at: "2026-01-01T00:00:00.000Z", by: agent.id }] },
  };
  const second = planTaskVerify({ task: prior, verdict: "fail", agent, room, verifierId: agent.id });
  assert.equal(second.failures, 2);
  assert.equal(second.blocked, true);
  assert.equal(second.patch.status, "blocked");
  assert.equal(second.patch.needsAttention, true);
  assert.equal(second.patch.verificationFailed, true);
  assert.equal(second.patch.assignee, null);
  assert.equal(second.patch.verification.failures.length, 2);
});

test("planTaskVerify supports an admin human verifier and parent verification", () => {
  const human = planTaskVerify({
    task: task("t", { status: "awaiting" }),
    verdict: "pass",
    agent: null,
    room: null,
    verifierId: "user-1",
    isAdmin: true,
  });
  assert.equal(human.action, "pass");
  assert.equal(human.patch.verifiedBy, "user-1");

  const parent = planTaskVerify({
    task: task("p", { status: "pending" }),
    children: [task("c1", { status: "done" }), task("c2", { status: "done" })],
    verdict: "pass",
    agent,
    room,
    verifierId: agent.id,
  });
  assert.equal(parent.action, "pass");

  const unfinished = planTaskVerify({
    task: task("p", { status: "pending" }),
    children: [task("c1", { status: "active" })],
    verdict: "pass",
    agent,
    room,
    verifierId: agent.id,
  });
  assert.equal(unfinished.error.status, 409);

  // A named verifier binds admins too.
  const named = task("t", {
    status: "awaiting",
    acceptance: { text: "sign-off", verifier: "@named:hs" },
  });
  const wrongAdmin = planTaskVerify({
    task: named,
    verdict: "pass",
    agent: null,
    room: null,
    verifierId: "admin-1",
    isAdmin: true,
    evidence: ["log"],
  });
  assert.equal(wrongAdmin.error.status, 409);
  const namedAdmin = planTaskVerify({
    task: named,
    verdict: "pass",
    agent: null,
    room: null,
    verifierId: "@named:hs",
    isAdmin: true,
    evidence: ["log"],
  });
  assert.equal(namedAdmin.action, "pass");
});

test("planAncestorRollup recomputes parents bottom-up without touching terminals", () => {
  const tasks = [
    task("p", { status: "blocked", needsAttention: true }),
    task("c1", { parentId: "p", status: "done" }),
    task("c2", { parentId: "p", status: "done" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks, childId: "c1" }), [
    { taskId: "p", patch: { status: "pending", needsAttention: false }, action: "pending" },
  ]);

  const accepting = [
    task("p", { acceptance: "looks good", status: "blocked" }),
    task("c1", { parentId: "p", status: "done" }),
  ];
  assert.equal(planAncestorRollup({ tasks: accepting, childId: "c1" })[0].patch.status, "awaiting");

  const cancelled = [
    task("p", { status: "active" }),
    task("c1", { parentId: "p", status: "done" }),
    task("c2", { parentId: "p", status: "cancelled" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: cancelled, childId: "c1" })[0].patch, {
    status: "blocked",
    needsAttention: true,
  });

  const reopened = [task("p", { status: "awaiting" }), task("c1", { parentId: "p", status: "pending" })];
  assert.deepEqual(planAncestorRollup({ tasks: reopened, childId: "c1" })[0].patch, {
    status: "pending",
  });

  const terminal = [
    task("g", { status: "active" }),
    task("p", { parentId: "g", status: "done" }),
    task("c1", { parentId: "p", status: "done" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: terminal, childId: "c1" }), []);
});

test("planAncestorRollup un-blocks a child-derived blocked parent after reopening", () => {
  const reopened = [
    task("p", { status: "blocked", needsAttention: true, lastError: null }),
    task("c", { parentId: "p", status: "pending" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: reopened, childId: "c" }), [
    { taskId: "p", patch: { status: "pending", needsAttention: false }, action: "pending" },
  ]);
  // A block that carries lastError (agent BLOCK / owner paused) is not ours.
  const external = [
    task("p", { status: "blocked", needsAttention: true, lastError: "owner paused" }),
    task("c", { parentId: "p", status: "pending" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: external, childId: "c" }), []);
});

test("planAncestorRollup recomputes a parent that lost its last child", () => {
  // Without includeSelf the walk starts at the parent's parent, so the empty
  // parent itself is untouched.
  const childless = [task("p", { status: "blocked", needsAttention: true })];
  assert.deepEqual(planAncestorRollup({ tasks: childless, childId: "p" }), []);
  assert.deepEqual(planAncestorRollup({ tasks: childless, childId: "p", includeSelf: true }), [
    { taskId: "p", patch: { status: "pending", needsAttention: false }, action: "pending" },
  ]);
  // The walk still continues to the grandparent after the empty parent.
  const chain = [
    task("g", { status: "awaiting" }),
    task("p", { parentId: "g", status: "pending", kind: "group" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: chain, childId: "p", includeSelf: true }), [
    { taskId: "g", patch: { status: "pending" }, action: "pending" },
  ]);
});

test("planAncestorRollup preserves verification and external blocks", () => {
  const verifiedBlocked = [
    task("p", { status: "blocked", needsAttention: true, verificationFailed: true }),
    task("c", { parentId: "p", status: "done" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: verifiedBlocked, childId: "c" }), []);

  const verifiedPendingChild = [
    task("p", { status: "blocked", needsAttention: true, verificationFailed: true }),
    task("c", { parentId: "p", status: "pending" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: verifiedPendingChild, childId: "c" }), []);

  // All children done must not clear an agent/owner block either.
  const externalDone = [
    task("p", { status: "blocked", needsAttention: true, lastError: "owner paused" }),
    task("c", { parentId: "p", status: "done" }),
  ];
  assert.deepEqual(planAncestorRollup({ tasks: externalDone, childId: "c" }), []);
});

test("planAncestorRollup never crosses a tenant boundary", () => {
  const tasks = [task("p", { status: "active" }), task("c", { parentId: "p", status: "done" })];
  const split = (item) => (item.id === "p" ? "tenant-a" : "tenant-b");
  assert.deepEqual(planAncestorRollup({ tasks, childId: "c", tenantOf: split, childTenant: "tenant-b" }), []);
  assert.deepEqual(planAncestorRollup({ tasks, childId: "c", tenantOf: split, childTenant: null }), []);
  const same = () => "tenant-a";
  assert.equal(
    planAncestorRollup({ tasks, childId: "c", tenantOf: same, childTenant: "tenant-a" }).length,
    1,
  );
});

test("planParentAuthorization requires direct or human-manager ownership", () => {
  const parent = task("p", { owner: "@owner:hs", createdBy: "usr_creator" });
  assert.equal(planParentAuthorization({ parent, agentId: "@owner:hs" }).allowed, true);
  assert.equal(
    planParentAuthorization({ parent: task("p", { assignee: "@a:hs" }), agentId: "@a:hs" }).allowed,
    true,
  );
  assert.equal(planParentAuthorization({ parent, agentId: "@other:hs" }).allowed, false);
  assert.equal(
    planParentAuthorization({
      parent,
      agentId: "@other:hs",
      actorUser: { id: "usr_creator", role: "member" },
    }).allowed,
    true,
  );
  assert.equal(
    planParentAuthorization({
      parent,
      agentId: "@other:hs",
      actorUser: { id: "usr_admin", role: "admin" },
    }).allowed,
    true,
  );
  assert.equal(
    planParentAuthorization({ parent, agentId: "@other:hs", actorUser: { id: "usr_x", role: "member" } })
      .allowed,
    false,
  );
  assert.equal(planParentAuthorization({ parent, agentId: null, authEnabled: false }).allowed, true);
  assert.equal(
    planParentAuthorization({ parent, agentId: null, actorUser: { id: "usr_creator", role: "member" } })
      .allowed,
    true,
  );
  assert.equal(
    planParentAuthorization({ parent, agentId: null, actorUser: { id: "usr_x", role: "member" } }).allowed,
    false,
  );
});

test("planParentLink allows the owner or a human manager to link under an active parent", () => {
  const activeParent = task("p", {
    status: "active",
    owner: "@owner:hs",
    createdBy: "usr_creator",
    roomId: "!room:hs",
  });
  const base = {
    parent: activeParent,
    chainDepth: 0,
    roomId: "!room:hs",
    parentTenant: "default",
    roomTenant: "default",
  };
  assert.equal(
    planParentLink({ ...base, actorAgentId: "@owner:hs", authEnabled: true }).error?.status,
    undefined,
  );
  assert.equal(
    planParentLink({ ...base, actorUser: { id: "usr_creator", role: "member" }, authEnabled: true }).error
      ?.status,
    undefined,
  );
  assert.equal(planParentLink({ ...base, actorAgentId: "@other:hs", authEnabled: true }).error?.status, 403);
});

test("planChildOwner requires same-tenant room membership", () => {
  const coder = { id: "@coder:hs", status: "active", tenantId: "acme" };
  const room = { id: "!r:hs", memberIds: ["@coder:hs"] };
  assert.deepEqual(planChildOwner({ ownerId: null }), { owner: null });
  assert.equal(planChildOwner({ ownerId: "@x:hs", agent: null }).error.status, 400);
  assert.equal(
    planChildOwner({ ownerId: coder.id, agent: { ...coder, status: "deleted" } }).error.status,
    400,
  );
  assert.equal(planChildOwner({ ownerId: coder.id, agent: coder, tenantId: "other" }).error.status, 409);
  assert.equal(
    planChildOwner({
      ownerId: coder.id,
      agent: coder,
      room: { id: "!r:hs", memberIds: [] },
      tenantId: "acme",
    }).error.status,
    400,
  );
  assert.equal(
    planChildOwner({ ownerId: coder.id, agent: coder, room, tenantId: "acme" }).owner.id,
    coder.id,
  );
});

test("planAgentClaim uses the claim blockers source and persists without dispatch", () => {
  const now = 1_700_000_000_000;
  const worker = { id: "@worker:hs", status: "active", tenantId: "acme" };
  const other = { id: "@other:hs", status: "active", tenantId: "acme" };
  const room = { id: "!room:hs", memberIds: [worker.id, other.id], tenantId: "acme" };
  const base = {
    task: task("t"),
    agent: worker,
    room,
    turnRoomId: room.id,
    graph: buildTaskGraph([task("t")]),
    agentTenant: "acme",
    roomTenant: "acme",
    taskTenant: "acme",
    now,
  };

  const ok = planAgentClaim(base);
  assert.equal(ok.error, undefined);
  assert.equal(ok.taskId, "t");
  assert.equal(ok.agentId, worker.id);
  // Claiming is persistence-only: no dispatch/wake field is planned.
  assert.deepEqual(Object.keys(ok.patch).sort(), ["assignee", "claim", "claimEpoch", "owner"]);
  assert.equal(ok.patch.assignee, worker.id);
  assert.equal(ok.patch.owner, worker.id);
  assert.equal(ok.patch.claim.agentId, worker.id);
  assert.equal(ok.patch.claim.claimedAt, new Date(now).toISOString());
  assert.equal(ok.patch.claim.leaseUntil, now + 15 * 60_000);

  // An owned task keeps its owner; only the claim/assignee are set.
  const owned = planAgentClaim({ ...base, task: task("t", { owner: worker.id }) });
  assert.deepEqual(Object.keys(owned.patch).sort(), ["assignee", "claim", "claimEpoch"]);

  // The same agent may renew its own live lease; a different agent may not.
  const ownClaim = task("t", {
    owner: worker.id,
    assignee: worker.id,
    claim: {
      agentId: worker.id,
      claimedAt: new Date(now - 60_000).toISOString(),
      leaseUntil: now + 60_000,
    },
  });
  const renewed = planAgentClaim({
    ...base,
    task: ownClaim,
    graph: buildTaskGraph([ownClaim], now),
  });
  assert.equal(renewed.error, undefined);
  assert.equal(renewed.patch.claim.claimedAt, new Date(now).toISOString());
  assert.equal(renewed.patch.claim.leaseUntil, now + 15 * 60_000);

  // A dispatched (active) task can be renewed by the same claimant only.
  const activeOwn = task("t", {
    status: "active",
    owner: worker.id,
    assignee: worker.id,
    claim: {
      agentId: worker.id,
      claimedAt: new Date(now - 60_000).toISOString(),
      leaseUntil: now + 60_000,
    },
  });
  const activeRenewed = planAgentClaim({
    ...base,
    task: activeOwn,
    graph: buildTaskGraph([activeOwn], now),
  });
  assert.equal(activeRenewed.error, undefined);
  assert.equal(activeRenewed.patch.claim.leaseUntil, now + 15 * 60_000);
  const otherActive = planAgentClaim({
    ...base,
    agent: other,
    task: activeOwn,
    graph: buildTaskGraph([activeOwn], now),
  });
  assert.equal(otherActive.error.status, 409);

  assert.equal(planAgentClaim({ ...base, task: null }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, agent: { ...worker, status: "paused" } }).error.status, 409);
  assert.equal(planAgentClaim({ ...base, agent: { ...worker, status: "deleted" } }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, turnRoomId: "!other:hs" }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, room: null }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, task: task("t", { roomId: null }) }).error.status, 409);
  assert.equal(planAgentClaim({ ...base, room: { ...room, memberIds: [other.id] } }).error.status, 403);
  // Tenant mismatch or unknown tenant is indistinguishable from a missing task.
  assert.equal(planAgentClaim({ ...base, agentTenant: "other" }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, taskTenant: "other" }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, taskTenant: null }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, roomTenant: null }).error.status, 404);
  assert.equal(planAgentClaim({ ...base, task: task("t", { owner: other.id }) }).error.status, 409);

  // Status/kind/claim/dependency blockers come from claimBlockers.
  const active = task("t", { status: "active" });
  assert.equal(planAgentClaim({ ...base, task: active, graph: buildTaskGraph([active]) }).error.status, 409);
  const group = task("t", { kind: "group" });
  assert.equal(planAgentClaim({ ...base, task: group, graph: buildTaskGraph([group]) }).error.status, 409);
  const blocked = task("t", {
    claim: { agentId: other.id, claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  assert.equal(
    planAgentClaim({ ...base, task: blocked, graph: buildTaskGraph([blocked]) }).error.status,
    409,
  );
  const waiting = task("t", { dependsOn: ["dep"] });
  const dep = task("dep");
  const deps = planAgentClaim({ ...base, task: waiting, graph: buildTaskGraph([waiting, dep]) });
  assert.equal(deps.error.status, 409);
  assert.equal(deps.error.blockers[0].code, "dependencies");
});

test("planAgentRelease only lets the claimant release and leaves status/owner alone", () => {
  const now = 1_700_000_000_000;
  const worker = { id: "@worker:hs", status: "active", tenantId: "acme" };
  const other = { id: "@other:hs", status: "active", tenantId: "acme" };
  const room = { id: "!room:hs", memberIds: [worker.id, other.id], tenantId: "acme" };
  const claimed = task("t", {
    owner: worker.id,
    assignee: worker.id,
    claim: { agentId: worker.id, claimedAt: new Date(now).toISOString(), leaseUntil: now + 60_000 },
  });
  const base = {
    task: claimed,
    agent: worker,
    room,
    turnRoomId: room.id,
    agentTenant: "acme",
    roomTenant: "acme",
    taskTenant: "acme",
    now,
  };

  const ok = planAgentRelease(base);
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.patch, { assignee: null, claim: null });
  // Release never rewrites status/owner.
  assert.deepEqual(Object.keys(ok.patch).sort(), ["assignee", "claim"]);
  assert.equal(claimed.status, "pending");
  assert.equal(claimed.owner, worker.id);

  assert.equal(planAgentRelease({ ...base, agent: other }).error.status, 403);
  assert.equal(planAgentRelease({ ...base, task: task("t", { owner: worker.id }) }).error.status, 409);
  assert.equal(planAgentRelease({ ...base, turnRoomId: "!other:hs" }).error.status, 404);
  assert.equal(planAgentRelease({ ...base, task: task("t", { roomId: null }) }).error.status, 409);
  assert.equal(planAgentRelease({ ...base, room: { ...room, memberIds: [other.id] } }).error.status, 403);
  assert.equal(planAgentRelease({ ...base, agentTenant: "other" }).error.status, 404);
  assert.equal(planAgentRelease({ ...base, taskTenant: "other" }).error.status, 404);
  assert.equal(planAgentRelease({ ...base, task: null }).error.status, 404);

  // An expired claim is still claimant-only on the agent path (no admin bypass).
  const expired = task("t", {
    owner: worker.id,
    claim: { agentId: worker.id, claimedAt: new Date(now).toISOString(), leaseUntil: now - 1 },
  });
  assert.equal(planAgentRelease({ ...base, task: expired, agent: other }).error.status, 403);
  const ownExpired = planAgentRelease({ ...base, task: expired });
  assert.deepEqual(ownExpired.patch, { assignee: null, claim: null });
});

test("planTaskOwnerChange clears a stale claim/assignee", () => {
  const claimed = task("t", {
    owner: "@old:hs",
    assignee: "@old:hs",
    claim: { agentId: "@old:hs", claimedAt: new Date(0).toISOString(), leaseUntil: 1 },
  });
  assert.deepEqual(planTaskOwnerChange({ task: claimed, ownerId: "@old:hs" }), {
    changed: false,
    patch: {},
  });
  assert.deepEqual(planTaskOwnerChange({ task: claimed, ownerId: "@new:hs" }), {
    changed: true,
    patch: { claim: null, assignee: null },
  });
  // The new owner is already the claimant: the claim stays coherent.
  const newOwnerClaim = task("t", {
    owner: "@old:hs",
    assignee: "@new:hs",
    claim: { agentId: "@new:hs", claimedAt: new Date(0).toISOString(), leaseUntil: 1 },
  });
  assert.deepEqual(planTaskOwnerChange({ task: newOwnerClaim, ownerId: "@new:hs" }), {
    changed: true,
    patch: {},
  });
  // An assignee without a claim is stale after an owner change.
  const assigned = task("t", { owner: "@old:hs", assignee: "@old:hs" });
  assert.deepEqual(planTaskOwnerChange({ task: assigned, ownerId: "@new:hs" }), {
    changed: true,
    patch: { assignee: null },
  });
  assert.equal(planTaskOwnerChange({ task: null, ownerId: "@new:hs" }).error.status, 404);

  // null/"" must not silently clear the owner while keeping claim/assignee.
  assert.deepEqual(planTaskOwnerChange({ task: claimed, ownerId: null }), {
    error: { status: 400, message: "owner cannot be cleared" },
  });
  assert.equal(planTaskOwnerChange({ task: claimed, ownerId: "" }).error.status, 400);
  // No owner + null is a no-op; undefined means the field was not patched.
  assert.deepEqual(planTaskOwnerChange({ task: task("t"), ownerId: null }), {
    changed: false,
    patch: {},
  });
  assert.deepEqual(planTaskOwnerChange({ task: claimed, ownerId: undefined }), {
    changed: false,
    patch: {},
  });
});

test("planTaskRetryReset clears verification blocks and stale errors", () => {
  const now = Date.UTC(2026, 11, 9, 12, 0, 0);
  assert.deepEqual(planTaskRetryReset(now), {
    status: "pending",
    dueAt: new Date(now).toISOString(),
    retryCount: 0,
    needsAttention: false,
    lastError: null,
    verificationFailures: 0,
    verificationFailed: false,
  });
});

test("planTaskDeleteBlockers gives an explicit awaiting-verification hint", () => {
  assert.deepEqual(planTaskDeleteBlockers({ rows: [task("waiting", { status: "awaiting" })] }), [
    "waiting is awaiting verification; verify it or cancel it first",
  ]);
  assert.deepEqual(planTaskDeleteBlockers({ rows: [task("running", { status: "active" })] }), [
    "running is active; cancel it first",
  ]);
  assert.deepEqual(
    planTaskDeleteBlockers({
      rows: [
        task("claimed", {
          status: "pending",
          claim: { agentId: "@owner:hs", leaseUntil: Date.now() + 60_000 },
        }),
      ],
    }),
    ["claimed is claimed; release or cancel it first"],
  );
});

test("task write routes reject cross-tenant task/room/agent as 404", () => {
  const user = { id: "usr_b", role: "admin", tenantId: "tenant-b" };
  const room = { id: "!a:hs", tenantId: "tenant-a", memberIds: ["@worker:hs"] };
  const agent = {
    id: "@worker:hs",
    tenantId: "tenant-a",
    ownerId: "usr_a",
    status: "active",
    visibility: "private",
  };
  const task = { id: "t", owner: "@worker:hs", roomId: room.id };
  // The same checks used by claim/dispatch/retry/checkpoints: visibility and
  // tenant mismatch are both 404 (never 403) so task ids cannot be probed.
  assert.equal(canSeeTask(user, task, { agent, room }), false);
  assert.equal(planTaskTenantAccess({ user, room, owner: agent, taskTenant: "tenant-a" }).error.status, 404);
  assert.equal(planTaskTenantAccess({ user: null, room, owner: agent, taskTenant: "tenant-a" }).ok, true);

  const sameTenant = { ...user, tenantId: "tenant-a" };
  const memberRoom = { ...room, memberIds: ["usr_b"] };
  assert.equal(canSeeTask(sameTenant, task, { agent, room: memberRoom }), true);
  assert.equal(planTaskTenantAccess({ user: sameTenant, room: memberRoom, taskTenant: "tenant-a" }).ok, true);
});

test("stableDecomposeKey is deterministic across key order and retries", () => {
  const children = [
    { title: "a", owner: "@x:hs", acceptance: { text: "ok", requireArtifact: true } },
    { title: "b" },
  ];
  const reordered = [
    { acceptance: { requireArtifact: true, text: "ok" }, owner: "@x:hs", title: "a" },
    { title: "b" },
  ];
  const key = stableDecomposeKey({ parentId: "task-p", children });
  assert.match(key, /^auto-[0-9a-f]{32}$/);
  assert.equal(stableDecomposeKey({ parentId: "task-p", children: reordered }), key);
  assert.equal(stableDecomposeKey({ parentId: "task-p", children }), key);
  assert.notEqual(stableDecomposeKey({ parentId: "task-q", children }), key);
  assert.notEqual(stableDecomposeKey({ parentId: "task-p", children: [{ title: "changed" }] }), key);
  // Order still defines the batch.
  assert.notEqual(stableDecomposeKey({ parentId: "task-p", children: [children[1], children[0]] }), key);
});

test("planTaskPatch rejects internal and state fields", () => {
  const ok = planTaskPatch({
    body: { title: "x", status: "pending", parentId: null, needsAttention: false },
  });
  assert.deepEqual(ok.patch, { title: "x", status: "pending", parentId: null, needsAttention: false });
  for (const body of [
    { roomProvisioned: true },
    { verifiedAt: "x" },
    { verifiedBy: "x" },
    { verification: {} },
    { claim: {} },
    { assignee: "x" },
    { archivedAt: "x" },
    { artifactIds: [] },
    { kind: "task" },
    { depth: 1 },
  ]) {
    assert.equal(planTaskPatch({ body }).error.status, 400, JSON.stringify(body));
  }
});

test("planTaskTenantAccess is 404 on any cross-tenant reference", () => {
  const user = { id: "u", tenantId: "acme" };
  assert.equal(planTaskTenantAccess({ user }).ok, true);
  assert.equal(planTaskTenantAccess({ user, room: { tenantId: "acme" } }).ok, true);
  assert.equal(planTaskTenantAccess({ user, room: { tenantId: "other" } }).error.status, 404);
  assert.equal(planTaskTenantAccess({ user, owner: { tenantId: "other" } }).error.status, 404);
  assert.equal(planTaskTenantAccess({ user, taskTenant: "other" }).error.status, 404);
  assert.equal(planTaskTenantAccess({ user, taskTenant: "acme" }).ok, true);
  assert.equal(planTaskTenantAccess({ user: null, room: { tenantId: "other" } }).ok, true);
  assert.equal(
    planTaskTenantAccess({ user: { tenantId: undefined }, room: { tenantId: undefined } }).ok,
    true,
  );
});

test("planRoomArchiveSafety refuses rooms with other open tasks", () => {
  const taskA = task("a", { status: "done", roomId: "!r:hs" });
  assert.equal(planRoomArchiveSafety({ task: taskA, room: { id: "!r:hs" }, tasks: [taskA] }).ok, true);
  const other = planRoomArchiveSafety({
    task: taskA,
    room: { id: "!r:hs" },
    tasks: [taskA, task("b", { status: "pending", roomId: "!r:hs" })],
  });
  assert.equal(other.error.status, 409);
  assert.deepEqual(other.error.openTaskIds, ["b"]);
  assert.equal(
    planRoomArchiveSafety({
      task: taskA,
      room: { id: "!r:hs" },
      tasks: [taskA, task("b", { status: "done", roomId: "!r:hs" })],
    }).ok,
    true,
  );
});

test("planManualDone enforces children and acceptance", () => {
  assert.deepEqual(planManualDone({ task: task("t") }), { status: "done" });
  assert.deepEqual(
    planManualDone({ task: task("t", { acceptance: { text: "x" }, verifiedAt: "2026-01-01" }) }),
    { status: "done" },
  );
  assert.equal(planManualDone({ task: task("t", { acceptance: { text: "x" } }) }).error.status, 409);
  assert.equal(
    planManualDone({ task: task("p"), children: [task("c", { status: "cancelled" })] }).error.status,
    409,
  );
  assert.equal(
    planManualDone({ task: task("p"), children: [task("c", { status: "pending" })] }).error.status,
    409,
  );
});

test("sanitizeTaskAuditEntry strips decomposition bookkeeping", () => {
  assert.deepEqual(
    sanitizeTaskAuditEntry({
      kind: "task_decompose",
      taskId: "p",
      childIds: ["c"],
      idempotencyKey: "k",
      decompositionKeys: {},
      roomId: "!r:hs",
    }),
    { kind: "task_decompose", taskId: "p", roomId: "!r:hs" },
  );
});

test("tenantAuditWriter persists explicit, resolved, and default tenants", () => {
  const written = [];
  const writer = tenantAuditWriter({
    resolveTenant: (entry) => (entry.roomId === "!r" ? "tenant-a" : null),
    write: (entry) => written.push(entry),
  });
  writer.write({ kind: "inbound", roomId: "!r", text: "hi" });
  writer.write({ kind: "tool_use", agentId: "@a", tenantId: "tenant-b" });
  writer.write({ kind: "system" });
  const throwing = tenantAuditWriter({
    resolveTenant: () => {
      throw new Error("boom");
    },
    write: (entry) => written.push(entry),
  });
  throwing.write({ kind: "triage_skip" });

  assert.deepEqual(
    written.map((entry) => entry.tenantId),
    ["tenant-a", "tenant-b", "default", "default"],
  );
  assert.equal(written[0].text, "hi");
  assert.equal(written[0].kind, "inbound");
});

test("read-only agents cannot claim rw workspace work", () => {
  const base = task("t", { workspaceId: "ws", workspaceMode: "rw" });
  const planned = planAgentClaim({
    task: base,
    agent,
    room,
    turnRoomId: room.id,
    graph: buildTaskGraph([base]),
    agentTenant: "default",
    roomTenant: "default",
    taskTenant: "default",
    workspace: { id: "ws", path: "/tmp/ws" },
    agentReadOnly: true,
  });
  assert.equal(planned.error.status, 409);
  assert.match(planned.error.message, /read-only/);
});

test("agent claim carries the workspace mode", () => {
  const base = task("t", { workspaceId: "ws", workspaceMode: "ro" });
  const planned = planAgentClaim({
    task: base,
    agent,
    room,
    turnRoomId: room.id,
    graph: buildTaskGraph([base]),
    agentTenant: "default",
    roomTenant: "default",
    taskTenant: "default",
    workspace: { id: "ws", path: "/tmp/ws" },
  });
  assert.equal(planned.patch.claim.workspaceId, "ws");
  assert.equal(planned.patch.claim.mode, "ro");
  assert.equal(planned.patch.claimEpoch, 1);
});

test("PATCH allows workspace fields and rejects an active claim", () => {
  assert.deepEqual(planTaskPatch({ body: { workspaceId: "ws", workspaceMode: "ro" } }), {
    patch: { workspaceId: "ws", workspaceMode: "ro" },
  });
  const claimed = task("t", {
    claim: { agentId: "@verifier:hs", leaseUntil: Date.now() + 1000 },
  });
  assert.equal(planTaskPatch({ body: { workspaceId: "ws" }, task: claimed }).error.status, 409);
});

test("planAgentLeaseRelease blocks active work and clears only that agent's claims", () => {
  const now = Date.now();
  const tasks = [
    { id: "t1", status: "active", claim: { agentId: "a1", leaseUntil: now + 1000 } },
    { id: "t2", status: "pending", claim: { agentId: "a2", leaseUntil: now + 1000 } },
    { id: "t3", status: "done", claim: { agentId: "a1", leaseUntil: now + 1000 } },
  ];
  const released = planAgentLeaseRelease({ tasks, agentId: "a1", now, reason: "agent_paused" });
  assert.equal(released.length, 1);
  assert.equal(released[0].taskId, "t1");
  assert.equal(released[0].patch.claim, null);
  assert.equal(released[0].patch.assignee, null);
  assert.equal(released[0].patch.status, "blocked");
  assert.equal(released[0].patch.blockedReason, "agent_paused");
  assert.equal(released[0].patch.needsAttention, true);
});

test("reassigning an active claimed task returns it to the queue", () => {
  const now = Date.now();
  const active = task("t", {
    status: "active",
    owner: "old",
    claim: { agentId: "old", leaseUntil: now + 1000 },
  });
  const planned = planTaskOwnerChange({ task: active, ownerId: "new", now });
  assert.equal(planned.patch.claim, null);
  assert.equal(planned.patch.status, "pending");
  assert.ok(planned.patch.dueAt);
});

test("agent ASSIGN starts immediately even when the marker carries a future due", () => {
  const now = Date.UTC(2026, 11, 14, 6, 49, 0);
  assert.equal(assignedTaskDueAt(now), new Date(now).toISOString());
});

test("idle task heartbeat chooses one unscheduled task per idle owner by priority", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const tasks = [
    task("low", { owner: "a1", priority: 1, createdAt: "2026-12-18T11:00:00.000Z" }),
    task("high", { owner: "a1", priority: 9, createdAt: "2026-12-18T11:05:00.000Z" }),
    task("second-agent", { owner: "a2", priority: 2 }),
    task("scheduled", {
      owner: "a2",
      priority: 99,
      dueAt: "2026-12-18T13:00:00.000Z",
    }),
    task("claimed", {
      owner: "a2",
      claim: { agentId: "a2", leaseUntil: now + 60_000 },
    }),
    task("attention", { owner: "a2", needsAttention: true }),
    task("offline", { owner: "a3" }),
  ];
  const selected = planIdleTaskHeartbeat({
    tasks,
    idleAgentIds: ["a1", "a2"],
    now,
    cooldownMs: 5_000,
  });
  assert.deepEqual(
    selected.map((item) => item.id),
    ["high", "second-agent"],
  );
});

test("idle task heartbeat respects per-agent cooldown across scheduler ticks", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const tasks = [task("t1", { owner: "a1" }), task("t2", { owner: "a1", priority: -1 })];
  const beats = new Map([["a1", now - 4_000]]);
  assert.deepEqual(
    planIdleTaskHeartbeat({
      tasks,
      idleAgentIds: ["a1"],
      lastHeartbeatAt: beats,
      now,
      cooldownMs: 5_000,
    }),
    [],
  );
  assert.deepEqual(
    planIdleTaskHeartbeat({
      tasks,
      idleAgentIds: ["a1"],
      lastHeartbeatAt: beats,
      now: now + 1_000,
      cooldownMs: 5_000,
    }).map((item) => item.id),
    ["t1"],
  );
});
