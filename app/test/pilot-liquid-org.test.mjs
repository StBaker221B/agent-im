import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PILOT_AGENTS,
  outcomeOf,
  parentAndChildren,
  pickAgents,
  pickRoom,
  roomHasUnselectedAgents,
  subtreeOf,
  summarizeTaskState,
} from "../../scripts/pilot-liquid-org-lib.mjs";

function agent(id, role, extra = {}) {
  return {
    id,
    name: id.replace(/^@|:.*$/g, ""),
    displayName: id.replace(/^@|:.*$/g, ""),
    role,
    templateId: role,
    roles: [role],
    status: "idle",
    hostStatus: "local",
    paused: false,
    ...extra,
  };
}

const LEAD = agent("@lead:localhost", "lead");
const CODER = agent("@coder:localhost", "coder");
const VERIFIER = agent("@verifier:localhost", "verifier");
const GENERIC = agent("@generic:localhost", "generic");
const OFFLINE = agent("@offline:localhost", "coder", { status: "offline" });

test("pickAgents selects lead/worker/verifier, caps at 3 and skips offline", () => {
  const picked = pickAgents([LEAD, CODER, VERIFIER, GENERIC, OFFLINE]);
  assert.deepEqual(
    picked.map((item) => item.id),
    [LEAD.id, CODER.id, VERIFIER.id],
  );
  assert.ok(picked.length <= MAX_PILOT_AGENTS);
});

test("pickAgents honors overrides and dedupes them", () => {
  const picked = pickAgents([LEAD, CODER, VERIFIER], {
    lead: VERIFIER.id,
    worker: CODER.id,
    verifier: VERIFIER.id,
  });
  assert.deepEqual(
    picked.map((item) => item.id),
    [VERIFIER.id, CODER.id],
  );
});

test("pickAgents allows paused agents (live unpauses them)", () => {
  const pausedLead = agent("@paused-lead:localhost", "lead", { paused: true, status: "paused" });
  const picked = pickAgents([pausedLead, CODER]);
  assert.equal(picked[0]?.id, pausedLead.id);
});

test("pickRoom requires a non-paused group containing every selected agent", () => {
  const roomAll = {
    id: "!all",
    kind: "group",
    paused: false,
    memberIds: [LEAD.id, CODER.id, VERIFIER.id, "@admin:localhost"],
  };
  const roomPartial = { id: "!partial", kind: "group", paused: false, memberIds: [LEAD.id] };
  const roomPaused = { id: "!paused", kind: "group", paused: true, memberIds: roomAll.memberIds };
  const roomDm = { id: "!dm", kind: "dm", paused: false, memberIds: roomAll.memberIds };
  assert.equal(pickRoom([roomPartial, roomPaused, roomDm, roomAll], [LEAD, CODER])?.id, roomAll.id);
  assert.equal(pickRoom([roomPartial], [LEAD, CODER]), null);
  assert.equal(pickRoom([], [LEAD]), null);
});

test("roomHasUnselectedAgents detects extra agent members", () => {
  const room = { memberIds: [LEAD.id, CODER.id, "@admin:localhost"] };
  const all = [LEAD, CODER, VERIFIER, GENERIC];
  assert.equal(roomHasUnselectedAgents(room, all, [LEAD, CODER]), false);
  assert.equal(roomHasUnselectedAgents(room, all, [LEAD]), true);
  // Unknown (human) member ids do not count as unselected agents.
  assert.equal(roomHasUnselectedAgents({ memberIds: ["@human:localhost"] }, all, [LEAD]), false);
});

test("subtreeOf returns the root and nested descendants without loops", () => {
  const tasks = [
    { id: "p", parentId: null },
    { id: "a", parentId: "p" },
    { id: "b", parentId: "p" },
    { id: "a1", parentId: "a" },
    { id: "other", parentId: null },
    // Corrupt cycle must not hang or duplicate.
    { id: "c", parentId: "c1" },
    { id: "c1", parentId: "c" },
  ];
  assert.deepEqual(
    subtreeOf(tasks, "p")
      .map((task) => task.id)
      .sort(),
    ["a", "a1", "b", "p"],
  );
  assert.equal(subtreeOf(tasks, "missing").length, 0);
  assert.deepEqual(
    parentAndChildren(tasks, "p")
      .children.map((task) => task.id)
      .sort(),
    ["a", "b"],
  );
});

test("summarizeTaskState combines current claims with task_claim audit and verification", () => {
  const parent = {
    id: "p",
    parentId: null,
    status: "awaiting",
    acceptance: { text: "goal" },
    verifiedAt: null,
    claim: null,
  };
  const done = { id: "a", parentId: "p", status: "done", verifiedAt: "2026-12-09T00:00:00Z", claim: null };
  const blocked = { id: "b", parentId: "p", status: "blocked", claim: { agentId: "@w:localhost" } };
  const summary = summarizeTaskState([parent, done, blocked], "p", [
    { kind: "task_claim", taskId: "b", agentId: "@w:localhost" },
    { kind: "task_verify_pass", taskId: "a" },
    { kind: "task_claim", taskId: "outside", agentId: "@other:localhost" },
  ]);
  assert.equal(summary.children.length, 2);
  assert.equal(summary.parentVerified, false);
  assert.deepEqual([...summary.claimers], ["@w:localhost"]);
  assert.equal(summary.claimEvents.length, 1);
  assert.deepEqual([...summary.verifiedIds], ["a"]);
  assert.deepEqual(
    summary.blockedTasks.map((task) => task.id),
    ["b"],
  );
  assert.deepEqual(
    summary.doneTasks.map((task) => task.id),
    ["a"],
  );
});

test("outcomeOf requires a verified parent goal for PASS", () => {
  assert.equal(
    outcomeOf({
      childCount: 2,
      claims: 1,
      verified: 1,
      parentVerified: true,
      blockedFailed: 0,
      interventions: 0,
      subtreeSize: 3,
      done: 2,
    }),
    "PASS",
  );
  // Same progress but the parent is still awaiting verification -> PARTIAL.
  assert.equal(
    outcomeOf({
      childCount: 2,
      claims: 1,
      verified: 1,
      parentVerified: false,
      blockedFailed: 0,
      interventions: 0,
      subtreeSize: 3,
      done: 1,
    }),
    "PARTIAL",
  );
  // Human dependency or blocked/failed work also prevents PASS.
  assert.equal(
    outcomeOf({
      childCount: 1,
      claims: 1,
      verified: 1,
      parentVerified: true,
      blockedFailed: 1,
      interventions: 0,
      subtreeSize: 2,
      done: 1,
    }),
    "PARTIAL",
  );
  assert.equal(
    outcomeOf({
      childCount: 1,
      claims: 1,
      verified: 1,
      parentVerified: true,
      blockedFailed: 0,
      interventions: 1,
      subtreeSize: 2,
      done: 1,
    }),
    "PARTIAL",
  );
  assert.equal(outcomeOf({ subtreeSize: 1, childCount: 0 }), "FAIL");
  assert.equal(outcomeOf(), "FAIL");
});
