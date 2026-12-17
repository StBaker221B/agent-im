import test from "node:test";
import assert from "node:assert/strict";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";

function fakeRuntime(replyText) {
  return {
    async ensureSession(ctx) {
      return { key: `${ctx.roomId}/${ctx.threadId}` };
    },
    async *send(session, envelope) {
      const text = typeof replyText === "function" ? replyText(envelope) : replyText;
      yield { type: "message", text };
      yield { type: "turn_end", text };
    },
    async close() {},
  };
}

test("agents can create their own DM/group rooms and invite other agents", async () => {
  const host = new DecentralizedHost({
    name: "Agent Rooms Host",
    master: createIdentity("user", { name: "Owner" }),
  });
  const lead = createIdentity("agent", { name: "lead" });
  const helper = createIdentity("agent", { name: "helper" });
  const helper2 = createIdentity("agent", { name: "helper2" });
  for (const [identity, name] of [
    [lead, "lead"],
    [helper, "helper"],
    [helper2, "helper2"],
  ]) {
    host.registerAgent({
      identity,
      name,
      displayName: name,
      orgId: null,
      runtime: "script",
      visibility: "public",
      access: { callers: "tenant", approval: "none" },
    });
  }
  const leadRuntime = fakeRuntime((envelope) => {
    if (envelope.message.roomId === baseRoomId) {
      return "REQUEST_ROOM: dm @helper hello helper";
    }
    return "ok";
  });
  const helperRuntime = fakeRuntime((envelope) =>
    envelope.message.roomId === baseRoomId ? "REQUEST_ROOM: dm @helper2 nested" : "hi @lead",
  );
  host.runtimes.set(lead.id, leadRuntime);
  host.runtimes.set(helper.id, helperRuntime);
  host.runtimes.set(helper2.id, fakeRuntime("hi all"));

  // The owner first opens a DM with the lead agent, then asks it to DM helper.
  const base = host.createRoom({ name: "Owner-lead", kind: "dm", tenantId: null, members: [lead] });
  const baseRoomId = base.roomId;
  host.sendRoomMessage(baseRoomId, "please coordinate with helper", { mentions: [lead.id] });
  await host.processAgents();

  const rooms = host.listRooms();
  const agentDm = rooms.find(
    (room) => room.kind === "dm" && room.roomId !== baseRoomId && room.name === "私聊-helper",
  );
  assert.ok(agentDm, `agent-created DM should exist: ${JSON.stringify(rooms)}`);
  const dmState = host.roomState(agentDm.roomId);
  assert.equal(dmState.members[lead.id].status, "active");
  assert.equal(dmState.members[helper.id].status, "active");
  assert.ok(
    dmState.messages.some((message) => message.sender === lead.id && message.text.includes("hello helper")),
  );
  assert.ok(
    host
      .roomState(baseRoomId)
      .messages.some((message) => message.sender === lead.id && message.text.includes("已创建私聊")),
    "receipt should be posted in the original room",
  );

  // Lead invites helper2 into a group it is in.
  const group = host.createRoom({ name: "Lead group", kind: "group", tenantId: null, members: [lead] });
  host.runtimes.set(lead.id, fakeRuntime("INVITE: @helper2 join us"));
  host.sendRoomMessage(group.roomId, "invite helper2", { mentions: [lead.id] });
  await host.processAgents();
  let groupState = host.roomState(group.roomId);
  assert.equal(groupState.members[helper2.id]?.status, "active", "invited local agent should join");
  assert.ok(
    groupState.messages.some((message) => message.sender === lead.id && message.text.includes("已邀请")),
  );

  // Lead creates a group with both helpers and an opening message.
  host.runtimes.set(lead.id, fakeRuntime('REQUEST_ROOM: group "sync-room" @helper @helper2 discuss plan'));
  host.sendRoomMessage(baseRoomId, "make a group", { mentions: [lead.id] });
  await host.processAgents();
  const createdGroup = host.listRooms().find((room) => room.kind === "group" && room.name === "sync-room");
  assert.ok(createdGroup, `agent-created group should exist: ${JSON.stringify(host.listRooms())}`);
  const createdState = host.roomState(createdGroup.roomId);
  assert.equal(createdState.ownerId, lead.id);
  assert.equal(createdState.members[lead.id].status, "active");
  assert.equal(createdState.members[helper.id].status, "active");
  assert.equal(createdState.members[helper2.id].status, "active");
  assert.ok(
    createdState.messages.some(
      (message) => message.sender === lead.id && message.text.includes("discuss plan"),
    ),
  );
});
