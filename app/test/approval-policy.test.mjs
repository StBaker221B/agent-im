import test from "node:test";
import assert from "node:assert/strict";
import { canDecideApproval, resolveRequesterApprover } from "../approval-policy.mjs";

const USERS = [
  { id: "usr_admin", role: "admin", status: "active" },
  { id: "usr_owner", role: "member", status: "active" },
  { id: "usr_room", role: "member", status: "active", matrixId: "@room:localhost" },
  { id: "usr_leader", role: "member", status: "active", matrixId: "@leader:localhost" },
  { id: "usr_requester", role: "member", status: "active", matrixId: "@requester:localhost" },
  { id: "usr_other", role: "member", status: "active", matrixId: "@other:localhost" },
  { id: "usr_disabled", role: "member", status: "disabled" },
];
const agent = { ownerId: "usr_owner" };
const room = { ownerId: "usr_room", leaderId: "usr_leader" };
const policy = (patch = {}) => ({
  highRiskApprover: "human",
  requesterFallback: "leader",
  ...patch,
});
const approval = (patch = {}) => ({ id: "apr_1", risk: "high", requestedBy: null, ...patch });
const user = (id) => USERS.find((item) => item.id === id);

function decide(userId, { approval: current = approval(), policy: currentPolicy = policy() } = {}) {
  return canDecideApproval({
    user: user(userId),
    approval: current,
    agent,
    room,
    policy: currentPolicy,
    users: USERS,
  });
}

test("non-high approvals keep owner, room owner, human leader and admin", () => {
  for (const highRiskApprover of ["human", "requester", "leader", "admin"]) {
    const currentPolicy = policy({ highRiskApprover, requesterFallback: "admin" });
    for (const id of ["usr_admin", "usr_owner", "usr_room", "usr_leader"]) {
      assert.equal(
        decide(id, { approval: approval({ risk: "medium" }), policy: currentPolicy }),
        true,
        `${highRiskApprover}: ${id}`,
      );
    }
    assert.equal(
      decide("usr_other", { approval: approval({ risk: "medium" }), policy: currentPolicy }),
      false,
    );
  }
});

test("highRiskApprover=human allows the human decider set and admin", () => {
  for (const id of ["usr_admin", "usr_owner", "usr_room", "usr_leader"]) {
    assert.equal(decide(id), true, id);
  }
  assert.equal(decide("usr_other"), false);
  assert.equal(decide("usr_requester"), false);
});

test("highRiskApprover=requester restricts high-risk approvals to requestedBy", () => {
  const currentPolicy = policy({ highRiskApprover: "requester" });
  const requested = approval({ requestedBy: "usr_requester" });
  assert.equal(decide("usr_requester", { approval: requested, policy: currentPolicy }), true);
  for (const id of ["usr_owner", "usr_room", "usr_leader", "usr_other"]) {
    assert.equal(decide(id, { approval: requested, policy: currentPolicy }), false, id);
  }
  assert.equal(decide("usr_admin", { approval: requested, policy: currentPolicy }), true);
});

test("requester fallback resolves leader, human and admin when requestedBy is absent", () => {
  const currentApproval = approval({ requestedBy: null });
  assert.equal(
    resolveRequesterApprover({ approval: currentApproval, agent, room, policy: policy(), users: USERS }),
    "usr_leader",
  );
  assert.equal(
    resolveRequesterApprover({
      approval: currentApproval,
      agent,
      room,
      policy: policy({ requesterFallback: "human" }),
      users: USERS,
    }),
    "usr_room",
  );
  assert.equal(
    resolveRequesterApprover({
      approval: currentApproval,
      agent,
      room,
      policy: policy({ requesterFallback: "admin" }),
      users: USERS,
    }),
    null,
  );

  const leaderFallback = policy({ highRiskApprover: "requester", requesterFallback: "leader" });
  assert.equal(decide("usr_leader", { approval: currentApproval, policy: leaderFallback }), true);
  assert.equal(decide("usr_room", { approval: currentApproval, policy: leaderFallback }), false);
  assert.equal(decide("usr_owner", { approval: currentApproval, policy: leaderFallback }), false);

  const humanFallback = policy({ highRiskApprover: "requester", requesterFallback: "human" });
  assert.equal(decide("usr_room", { approval: currentApproval, policy: humanFallback }), true);
  assert.equal(decide("usr_owner", { approval: currentApproval, policy: humanFallback }), false);

  const adminFallback = policy({ highRiskApprover: "requester", requesterFallback: "admin" });
  assert.equal(decide("usr_admin", { approval: currentApproval, policy: adminFallback }), true);
  assert.equal(decide("usr_owner", { approval: currentApproval, policy: adminFallback }), false);
});

test("inactive or agent requesters fall back; matrix ids resolve to user ids", () => {
  const currentPolicy = policy({ highRiskApprover: "requester", requesterFallback: "leader" });
  assert.equal(
    decide("usr_leader", {
      approval: approval({ requestedBy: "usr_disabled" }),
      policy: currentPolicy,
    }),
    true,
  );
  assert.equal(
    decide("usr_requester", {
      approval: approval({ requestedBy: "@requester:localhost" }),
      policy: currentPolicy,
    }),
    true,
  );
  assert.equal(
    decide("usr_leader", {
      approval: approval({ requestedBy: "@agent:localhost" }),
      policy: currentPolicy,
    }),
    true,
  );
});

test("highRiskApprover=leader only allows the human room leader; agent leaders cannot decide", () => {
  const currentPolicy = policy({ highRiskApprover: "leader" });
  assert.equal(decide("usr_leader", { policy: currentPolicy }), true);
  assert.equal(decide("usr_room", { policy: currentPolicy }), false);
  assert.equal(decide("usr_owner", { policy: currentPolicy }), false);

  const agentLeaderRoom = { ownerId: "usr_room", leaderId: "@leader-agent:localhost" };
  const agentLeaderUser = { id: "@leader-agent:localhost", role: "member", status: "active" };
  assert.equal(
    canDecideApproval({
      user: agentLeaderUser,
      approval: approval(),
      agent,
      room: agentLeaderRoom,
      policy: currentPolicy,
      users: USERS,
    }),
    false,
  );
  assert.equal(
    resolveRequesterApprover({
      approval: approval(),
      agent,
      room: agentLeaderRoom,
      policy: policy({ requesterFallback: "leader" }),
      users: USERS,
    }),
    "usr_room",
  );
  // The human room owner is the explicit proxy for an agent leader.
  assert.equal(
    canDecideApproval({
      user: user("usr_room"),
      approval: approval(),
      agent,
      room: agentLeaderRoom,
      policy: currentPolicy,
      users: USERS,
    }),
    true,
  );
});

test("highRiskApprover=admin allows only admins; admin override always applies", () => {
  const currentPolicy = policy({ highRiskApprover: "admin" });
  assert.equal(decide("usr_admin", { policy: currentPolicy }), true);
  for (const id of ["usr_owner", "usr_room", "usr_leader", "usr_requester", "usr_other"]) {
    assert.equal(decide(id, { policy: currentPolicy }), false, id);
  }
});

test("unknown legacy requesterFallback=agent degrades to leader instead of locking", () => {
  const currentPolicy = policy({ highRiskApprover: "requester", requesterFallback: "agent" });
  assert.equal(decide("usr_leader", { policy: currentPolicy }), true);
  assert.equal(decide("usr_owner", { policy: currentPolicy }), false);
});

test("auth disabled permits local operation; missing user does not", () => {
  assert.equal(canDecideApproval({ user: null, approval: approval(), authEnabled: false }), true);
  assert.equal(canDecideApproval({ user: null, approval: approval(), authEnabled: true }), false);
  assert.equal(
    canDecideApproval({ user: user("usr_owner"), approval: null, agent, room, users: USERS }),
    false,
  );
});
