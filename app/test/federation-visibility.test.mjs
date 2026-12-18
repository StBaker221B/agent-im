import test from "node:test";
import assert from "node:assert/strict";
import { canSeeTask } from "../visibility.mjs";

test("federated tasks owned by a remote agent stay visible to same-tenant admins and room members", () => {
  const admin = { id: "usr_admin", matrixId: "@admin:node-a.agentim.lan", role: "admin", tenantId: "acme" };
  const member = {
    id: "usr_member",
    matrixId: "@member:node-a.agentim.lan",
    role: "member",
    tenantId: "acme",
  };
  const stranger = {
    id: "usr_other",
    matrixId: "@other:node-b.agentim.lan",
    role: "member",
    tenantId: "other",
  };
  const room = {
    id: "!fed:node-a.agentim.lan",
    tenantId: "acme",
    memberIds: [admin.matrixId, member.matrixId],
  };
  const task = { owner: "@worker:node-b.agentim.lan", roomId: room.id, tenantId: "acme" };

  assert.equal(canSeeTask(admin, task, { agent: null, room }), true);
  assert.equal(canSeeTask(member, task, { agent: null, room }), true);
  assert.equal(canSeeTask(stranger, task, { agent: null, room }), false);
  // A user outside the room cannot see the task even in the same tenant.
  const outsider = { id: "usr_out", matrixId: "@out:node-a.agentim.lan", role: "member", tenantId: "acme" };
  assert.equal(canSeeTask(outsider, task, { agent: null, room }), false);
});
