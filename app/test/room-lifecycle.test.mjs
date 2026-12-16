import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hasOtherHuman,
  nextRoomOwner,
  resolveRoomInitiator,
  roomAfterHumanLeave,
  roomRequestMembers,
} from "../room-lifecycle.mjs";

const users = [
  { id: "u1", matrixId: "@erin:localhost", status: "active", role: "member" },
  { id: "u2", matrixId: "@admin:localhost", status: "active", role: "admin" },
  { id: "u3", matrixId: "@gone:localhost", status: "disabled" },
];
const agents = [{ id: "@intake:localhost", ownerId: "u2", status: "active" }];

test("room initiator prefers the human sender", () => {
  assert.equal(resolveRoomInitiator({ requester: "@erin:localhost", users, agents }).id, "u1");
});

test("agent sender resolves to its owner and never the service human", () => {
  assert.equal(resolveRoomInitiator({ requester: "@intake:localhost", users, agents }).id, "u2");
  assert.equal(resolveRoomInitiator({ requester: "@unknown:localhost", users, agents }), null);
});

test("auth off falls back to the service human", () => {
  const service = { id: "local", matrixId: null };
  assert.equal(
    resolveRoomInitiator({
      requester: null,
      users: [],
      agents: [],
      authEnabled: false,
      serviceHuman: service,
    }),
    service,
  );
});

test("owner transfer picks an active human member, not a disabled one", () => {
  const room = { memberIds: ["@erin:localhost", "@gone:localhost"] };
  assert.equal(nextRoomOwner({ room, users, leavingUserId: "u2" }).id, "u1");
  assert.equal(hasOtherHuman({ room, users, leavingMatrixId: "@admin:localhost" }), true);
  assert.equal(
    hasOtherHuman({ room: { memberIds: ["@admin:localhost"] }, users, leavingMatrixId: "@admin:localhost" }),
    false,
  );
});

test("human-requested room excludes the acting agent unless targeted", () => {
  assert.deepEqual(
    roomRequestMembers({
      agentId: "@intake:localhost",
      targets: ["@eng:localhost"],
      requesterKind: "human",
    }),
    { ids: ["@eng:localhost"], leaderId: "@eng:localhost" },
  );
});

test("agent-requested room includes the acting agent as leader", () => {
  assert.deepEqual(
    roomRequestMembers({
      agentId: "@intake:localhost",
      targets: ["@eng:localhost"],
      requesterKind: "agent",
    }),
    { ids: ["@intake:localhost", "@eng:localhost"], leaderId: "@intake:localhost" },
  );
});

test("last human leaving keeps the room but auto-pauses it", () => {
  const room = { memberIds: ["@erin:localhost", "@bot:localhost"], ownerId: "u1" };
  const after = roomAfterHumanLeave({
    room,
    users,
    leavingUserId: "u1",
    leavingMatrixId: "@erin:localhost",
  });
  assert.equal(after.lastHuman, true);
  assert.equal(after.ownerId, null);
  assert.equal(after.paused, true);
  assert.equal(after.pausedReason, "humanless");
  assert.deepEqual(after.memberIds, ["@bot:localhost"]);
});

test("owner leave transfers to another active human and stays unpaused", () => {
  const room = { memberIds: ["@erin:localhost", "@admin:localhost"], ownerId: "u1" };
  const after = roomAfterHumanLeave({
    room,
    users,
    leavingUserId: "u1",
    leavingMatrixId: "@erin:localhost",
  });
  assert.equal(after.lastHuman, false);
  assert.equal(after.ownerId, "u2");
  assert.equal(after.paused, false);
});
