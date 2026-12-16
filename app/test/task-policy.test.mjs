import test from "node:test";
import assert from "node:assert/strict";
import { canManageTask } from "../task-policy.mjs";

const task = { createdBy: "usr_creator" };
const agent = { ownerId: "usr_owner" };
const room = { ownerId: "usr_room" };

test("admin, creator, agent owner and room owner can manage a task", () => {
  const base = { task, agent, room };
  assert.equal(canManageTask({ ...base, user: { id: "usr_a", role: "admin" } }), true);
  assert.equal(canManageTask({ ...base, user: { id: "usr_creator", role: "member" } }), true);
  assert.equal(canManageTask({ ...base, user: { id: "usr_owner", role: "member" } }), true);
  assert.equal(canManageTask({ ...base, user: { id: "usr_room", role: "member" } }), true);
  assert.equal(canManageTask({ ...base, user: { id: "usr_other", role: "member" } }), false);
});

test("auth disabled permits local operation; missing user/task does not", () => {
  assert.equal(canManageTask({ user: null, task, authEnabled: false }), true);
  assert.equal(canManageTask({ user: null, task, authEnabled: true }), false);
  assert.equal(canManageTask({ user: { id: "u", role: "member" }, task: null }), false);
});
