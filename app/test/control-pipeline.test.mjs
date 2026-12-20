import test from "node:test";
import assert from "node:assert/strict";
import { createControlPipeline } from "../control-pipeline.mjs";
import { SYSTEM_EVENT_TYPES } from "../system-identity.mjs";

const SYSTEM = "@agentim-system:test";
const ADMIN = "@admin:test";
const AGENT = "@agent:test";
const ROOM = "!r:test";

function fixture({ room = {}, mode = "system", inviteError = null } = {}) {
  const rooms = new Map([
    [
      ROOM,
      {
        id: ROOM,
        kind: "group",
        memberIds: [ADMIN, AGENT],
        ownerId: ADMIN,
        leaderId: AGENT,
        ...room,
      },
    ],
  ]);
  const agents = new Map([[AGENT, { id: AGENT, name: "agent", accessToken: "agent-tok" }]]);
  const users = [{ id: ADMIN, matrixId: ADMIN, username: "admin", displayName: "Admin", status: "active" }];
  const human = {
    id: ADMIN,
    matrixId: ADMIN,
    username: "admin",
    displayName: "Admin",
    accessToken: "human-tok",
  };
  const matrixMembers = new Map([[ROOM, new Set([ADMIN, AGENT])]]);
  const calls = { invite: [], join: [], send: [], member: [], audit: [], legacy: [] };
  const systemIdentity = { id: SYSTEM, localpart: "agentim-system", accessToken: "system-tok" };
  const admin = {
    async members(token, roomId) {
      calls.member.push({ token, roomId });
      return [...(matrixMembers.get(roomId) ?? [])];
    },
    async invite(token, roomId, userId) {
      calls.invite.push({ token, roomId, userId });
      if (inviteError) throw inviteError;
    },
    async join(token, roomId) {
      calls.join.push({ token, roomId });
      if (token === "system-tok") matrixMembers.get(roomId)?.add(SYSTEM);
    },
  };
  const systemClient = {
    userId: SYSTEM,
    async send(roomId, payload) {
      if (!matrixMembers.get(roomId)?.has(SYSTEM)) {
        throw Object.assign(new Error("M_FORBIDDEN: not in room"), { status: 403 });
      }
      calls.send.push({ roomId, payload });
      return { eventId: `$sys-${calls.send.length}` };
    },
  };
  const legacyClient = {
    userId: ADMIN,
    async send(roomId, payload) {
      calls.legacy.push({ roomId, payload });
      return { eventId: `$legacy-${calls.legacy.length}` };
    },
  };
  const pipeline = createControlPipeline({
    store: {
      room: (id) => rooms.get(id),
      agent: (id) => agents.get(id),
      agents: [...agents.values()],
    },
    admin,
    auth: {
      listUsers: () => users,
    },
    human,
    clientForUser: async (user) => ({
      accessToken: user?.id === ADMIN || user === human ? human.accessToken : "admin-tok",
    }),
    legacyClientForRoom: async () => legacyClient,
    matrixTokenFor: async (user) => (user.id === ADMIN ? human.accessToken : "user-tok"),
    getSystemIdentity: () => systemIdentity,
    getSystemClient: () => (mode === "system" ? systemClient : null),
    getMode: () => mode,
    writeAudit: (entry) => calls.audit.push(entry),
  });
  return { pipeline, calls, matrixMembers, systemIdentity, admin, systemClient, legacyClient };
}

test("ensureSystemInRoom joins once, dedupes concurrent callers, caches and supports forced rejoin", async () => {
  const { pipeline, calls, matrixMembers } = fixture();
  const [a, b] = await Promise.all([pipeline.ensureSystemInRoom(ROOM), pipeline.ensureSystemInRoom(ROOM)]);
  assert.equal(a, b);
  assert.equal(calls.invite.length, 1);
  assert.equal(calls.join.length, 1);
  assert.equal(calls.invite[0].token, "human-tok");
  assert.equal(calls.join[0].token, "system-tok");
  assert.equal(matrixMembers.get(ROOM).has(SYSTEM), true);
  assert.equal(calls.audit.filter((e) => e.kind === "control_identity_joined").length, 1);

  await pipeline.ensureSystemInRoom(ROOM);
  assert.equal(calls.invite.length, 1, "cache hit must not invite again");

  matrixMembers.get(ROOM).delete(SYSTEM);
  const before = calls.invite.length;
  await pipeline.ensureSystemInRoom(ROOM, { force: true });
  assert.equal(calls.invite.length, before + 1, "force must realtime probe and rejoin");
  assert.equal(matrixMembers.get(ROOM).has(SYSTEM), true);
  assert.equal(calls.audit.filter((e) => e.kind === "control_identity_joined").length, 2);
});

test("sendControlMessage sends with closed metadata, audits, and uses cached membership on repeat", async () => {
  const { pipeline, calls } = fixture();
  const actor = { id: AGENT, kind: "agent", name: "Agent", ownerId: "drop" };
  const first = await pipeline.sendControlMessage(
    ROOM,
    { text: "task", mentions: [AGENT], taskId: "t1", systemEvent: "task_dispatch", actor },
    { event: "task_dispatch", actor },
  );
  assert.equal(first.eventId, "$sys-1");
  assert.equal(first.senderKind, "system");
  assert.equal(first.fallback, false);
  assert.deepEqual(calls.send[0].payload.actor, { id: AGENT, kind: "agent", name: "Agent" });
  assert.equal(calls.send[0].payload.systemEvent, "task_dispatch");
  assert.equal(Object.hasOwn(calls.send[0].payload, "event"), false);
  const sentAudit = calls.audit.find((e) => e.kind === "control_message_sent");
  assert.equal(sentAudit.senderId, SYSTEM);
  assert.equal(sentAudit.senderKind, "system");
  assert.equal(sentAudit.fallback, false);
  assert.equal(sentAudit.taskId, "t1");
  assert.equal(sentAudit.event, "task_dispatch");

  await pipeline.sendControlMessage(ROOM, { text: "again" }, { event: "task_notify" });
  assert.equal(calls.send.length, 2);
  assert.equal(calls.invite.length, 1);
  assert.equal(calls.join.length, 1);
});

test("sendControlMessage retries a kicked system client once and audits rejoined", async () => {
  const { pipeline, calls, matrixMembers } = fixture();
  await pipeline.ensureSystemInRoom(ROOM);
  matrixMembers.get(ROOM).delete(SYSTEM);
  const sent = await pipeline.sendControlMessage(ROOM, { text: "after kick" }, { event: "room_notice" });
  assert.equal(sent.eventId, "$sys-1");
  assert.equal(calls.invite.length, 2);
  assert.equal(calls.join.length, 2);
  assert.equal(
    calls.audit.some((e) => e.kind === "control_identity_rejoined"),
    true,
  );
  assert.equal(calls.legacy.length, 0);
});

test("sendControlMessage fails closed when system join/send fails (no legacy fallback)", async () => {
  const { pipeline, calls } = fixture({ inviteError: new Error("M_FORBIDDEN invite") });
  await assert.rejects(
    () => pipeline.sendControlMessage(ROOM, { text: "blocked" }, { event: "operator_notify" }),
    (err) => err.code === "control_message_failed",
  );
  assert.equal(calls.legacy.length, 0);
  assert.equal(
    calls.audit.some((e) => e.kind === "control_identity_join_failed"),
    true,
  );
  assert.equal(
    calls.audit.some((e) => e.kind === "control_message_failed"),
    true,
  );
});

test("sendControlMessage legacy mode routes through human client and strips metadata", async () => {
  const { pipeline, calls } = fixture({ mode: "legacy" });
  const sent = await pipeline.sendControlMessage(
    ROOM,
    {
      text: "legacy",
      mentions: [AGENT],
      systemEvent: "task_dispatch",
      actor: { id: AGENT, kind: "agent", name: "Agent" },
    },
    { event: "task_dispatch" },
  );
  assert.equal(sent.senderKind, "legacy");
  assert.equal(sent.fallback, true);
  assert.equal(calls.legacy.length, 1);
  assert.equal(calls.send.length, 0);
  assert.equal(calls.legacy[0].payload.text, "legacy");
  assert.equal(Object.hasOwn(calls.legacy[0].payload, "systemEvent"), false);
  assert.equal(Object.hasOwn(calls.legacy[0].payload, "actor"), false);
  const audit = calls.audit.find((e) => e.kind === "control_message_sent");
  assert.equal(audit.senderKind, "legacy");
  assert.equal(audit.fallback, true);
  assert.equal(audit.senderId, ADMIN);
});

test("C1-C10 event catalog sends closed metadata and audit through production pipeline", async () => {
  assert.equal(SYSTEM_EVENT_TYPES.length, 10);
  const actors = {
    task_dispatch: { id: AGENT, kind: "agent", name: "Agent", extra: "drop" },
    task_notify: { id: AGENT, kind: "agent", name: "Agent" },
    tool_approved: { id: ADMIN, kind: "human", name: "Admin" },
    room_seed: { id: AGENT, kind: "agent", name: "Agent" },
    invite_nudge: { id: AGENT, kind: "agent", name: "Agent" },
    goal_attention: { id: "scheduler", kind: "system", name: "scheduler" },
    operator_notify: { id: ADMIN, kind: "human", name: "Admin" },
    automation_message: { id: "automation:r1", kind: "automation", name: "Rule" },
    room_notice: { id: ADMIN, kind: "human", name: "Admin" },
    intake_prompt: { id: ADMIN, kind: "human", name: "Admin" },
  };
  const { pipeline, calls } = fixture();
  for (const event of SYSTEM_EVENT_TYPES) {
    const sent = await pipeline.sendControlMessage(
      ROOM,
      { text: `${event} text`, mentions: [AGENT], intent: "chat" },
      { event, actor: actors[event] },
    );
    assert.equal(sent.event, event);
    const payload = calls.send.find((item) => item.payload.text === `${event} text`).payload;
    assert.equal(payload.systemEvent, event);
    assert.deepEqual(Object.keys(payload.actor).sort(), ["id", "kind", "name"]);
    assert.equal(Object.hasOwn(payload.actor, "extra"), false);
  }
  assert.equal(calls.audit.filter((e) => e.kind === "control_message_sent").length, 10);
  assert.equal(calls.invite.length, 1, "all control events reuse the joined room cache");
});

test("ensureSystemInRoom prefers an explicit inviter and uses fallback agent inviter", async () => {
  const { pipeline, calls, matrixMembers } = fixture({
    room: { ownerId: "@missing:test", memberIds: ["@other:test", AGENT] },
  });
  matrixMembers.get(ROOM).clear();
  matrixMembers.get(ROOM).add("@other:test");
  matrixMembers.get(ROOM).add(AGENT);
  await pipeline.ensureSystemInRoom(ROOM, {
    inviterPreference: [{ id: "@other:test", token: "other-tok" }],
  });
  assert.equal(calls.invite[0].token, "other-tok");
  assert.equal(calls.invite[0].userId, SYSTEM);
});
