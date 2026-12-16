import test from "node:test";
import assert from "node:assert/strict";
import { canInviteInRoom, normalizeInvitePolicy } from "../room-invite-policy.mjs";

const owner = { id: "usr_owner", matrixId: "@owner:localhost", role: "member" };
const member = { id: "usr_member", matrixId: "@member:localhost", role: "member" };
const outsider = { id: "usr_out", matrixId: "@out:localhost", role: "member" };
const admin = { id: "usr_admin", role: "admin" };
const room = {
  ownerId: "usr_owner",
  memberIds: ["@owner:localhost", "@member:localhost"],
  invitePolicy: "members",
};

test("members policy allows current members, owner, and admin", () => {
  assert.equal(canInviteInRoom({ room, user: member }), true);
  assert.equal(canInviteInRoom({ room, user: owner }), true);
  assert.equal(canInviteInRoom({ room, user: admin }), true);
  assert.equal(canInviteInRoom({ room, user: outsider }), false);
});

test("owner policy allows only owner/admin", () => {
  const strict = { ...room, invitePolicy: "owner" };
  assert.equal(canInviteInRoom({ room: strict, user: owner }), true);
  assert.equal(canInviteInRoom({ room: strict, user: admin }), true);
  assert.equal(canInviteInRoom({ room: strict, user: member }), false);
  assert.equal(canInviteInRoom({ room: strict, user: outsider }), false);
});

test("legacy rooms default to members and unknown values normalize safely", () => {
  assert.equal(canInviteInRoom({ room: { ...room, invitePolicy: undefined }, user: member }), true);
  assert.equal(normalizeInvitePolicy("owner"), "owner");
  assert.equal(normalizeInvitePolicy("anything"), "members");
  assert.equal(canInviteInRoom({ room, user: null, authEnabled: false }), true);
});
