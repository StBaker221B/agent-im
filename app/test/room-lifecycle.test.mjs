import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hasOtherHuman,
  nextRoomOwner,
  resolveRoomInitiator,
  roomAfterHumanLeave,
  roomRequestMembers,
  roomRequestReason,
  dmSeedText,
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

test("agent-requested room always includes the acting agent as leader", () => {
  // Even when a human message triggered the turn, REQUEST_ROOM is the agent's
  // own action: the agent must be in the room it asks for.
  assert.deepEqual(
    roomRequestMembers({
      agentId: "@hermes:localhost",
      targets: ["@codex:localhost"],
    }),
    { ids: ["@hermes:localhost", "@codex:localhost"], leaderId: "@hermes:localhost" },
  );
});

test("room request members dedupe targets and tolerate no targets", () => {
  assert.deepEqual(
    roomRequestMembers({
      agentId: "@hermes:localhost",
      targets: ["@codex:localhost", "@hermes:localhost", "@codex:localhost"],
    }),
    { ids: ["@hermes:localhost", "@codex:localhost"], leaderId: "@hermes:localhost" },
  );
  assert.deepEqual(roomRequestMembers({ agentId: "@hermes:localhost" }), {
    ids: ["@hermes:localhost"],
    leaderId: "@hermes:localhost",
  });
});

test("DM seed text starts with a visible @target and keeps the reason", () => {
  const text = dmSeedText({
    targetName: "codex-general",
    body: "dm @codex-general 验证已有私聊的唤醒",
    targetNames: ["codex-general"],
  });
  assert.ok(text.startsWith("@codex-general "), `seed should start with @target: ${text}`);
  assert.equal(text, "@codex-general 验证已有私聊的唤醒");
  const fallback = dmSeedText({
    targetName: "codex-general",
    body: "dm @codex-general",
    targetNames: ["codex-general"],
  });
  assert.equal(fallback, "@codex-general 想和你私下讨论一下（codex-general）。");
});
test("room request reason strips marker keywords, group names and mentions", () => {
  assert.equal(
    roomRequestReason({
      body: "dm @codex-general:wdpc00066.agentim.lan 一起核对一下 DM 通路",
      kind: "dm",
      targetNames: ["codex-general"],
    }),
    "一起核对一下 DM 通路",
  );
  assert.equal(
    roomRequestReason({
      body: 'group "sync room" @helper @helper2 discuss plan',
      kind: "group",
      targetNames: ["helper", "helper2"],
    }),
    "discuss plan",
  );
  assert.equal(
    roomRequestReason({ body: "dm @codex-general", kind: "dm", targetNames: ["codex-general"] }),
    "想和你私下讨论一下（codex-general）。",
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
