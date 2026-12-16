import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adminRoomSettings,
  buildAdminRoomDetail,
  classifyRoomMember,
  humanRoster,
} from "../admin-room-detail.mjs";

const ROOM = {
  id: "!ops:localhost",
  name: "Ops",
  kind: "group",
  ownerId: "usr_alice",
  memberIds: ["@alice:localhost", "@coder:localhost", "@ghost:localhost"],
  visibility: "private",
  invitePolicy: "owner",
  speakingMode: "lead",
  mode: "brief",
  leaderId: "@coder:localhost",
  paused: true,
  pausedReason: "manual",
  tenantId: "acme",
  createdAt: "2026-12-01T00:00:00.000Z",
  dailyBudgetUsd: 7,
};

const ALICE = {
  id: "usr_alice",
  username: "alice",
  displayName: "Alice",
  role: "admin",
  status: "active",
  matrixId: "@alice:localhost",
};

const CODER = {
  id: "@coder:localhost",
  name: "coder",
  displayName: "Coder",
  templateId: "coder",
  status: "active",
  ownerId: "usr_alice",
  hostId: "local",
};

const AGENTS = new Map([[CODER.id, CODER]]);
const agentOf = (id) => AGENTS.get(id) ?? null;

test("classifies human members by auth id or matrixId", () => {
  const byMatrixId = classifyRoomMember("@alice:localhost", {
    ownerId: ROOM.ownerId,
    humans: [ALICE],
  });
  assert.deepEqual(byMatrixId, {
    kind: "human",
    id: "usr_alice",
    matrixId: "@alice:localhost",
    name: "alice",
    displayName: "Alice",
    role: "admin",
    status: "active",
    isOwner: true,
  });

  const byUserId = classifyRoomMember("usr_alice", { ownerId: ROOM.ownerId, humans: [ALICE] });
  assert.equal(byUserId.kind, "human");
  assert.equal(byUserId.isOwner, true);

  const nonOwner = classifyRoomMember("@alice:localhost", {
    ownerId: "usr_someone_else",
    humans: [ALICE],
  });
  assert.equal(nonOwner.isOwner, false);
});

test("classifies agent members with agent metadata and owner flag", () => {
  const member = classifyRoomMember("@coder:localhost", {
    ownerId: ROOM.ownerId,
    humans: [ALICE],
    agentOf,
  });
  assert.deepEqual(member, {
    kind: "agent",
    id: "@coder:localhost",
    name: "coder",
    displayName: "Coder",
    templateId: "coder",
    status: "active",
    ownerId: "usr_alice",
    hostId: "local",
    isOwner: false,
  });

  const owned = classifyRoomMember("@coder:localhost", {
    ownerId: "@coder:localhost",
    humans: [],
    agentOf,
  });
  assert.equal(owned.isOwner, true);
});

test("unknown members stay visible and are not treated as humans", () => {
  const member = classifyRoomMember("@ghost:localhost", {
    ownerId: ROOM.ownerId,
    humans: [ALICE],
    agentOf,
  });
  assert.deepEqual(member, { kind: "unknown", id: "@ghost:localhost", isOwner: false });

  const owner = classifyRoomMember("@ghost:localhost", {
    ownerId: "@ghost:localhost",
    humans: [],
  });
  assert.equal(owner.isOwner, true);
});

test("humanRoster appends the service human once", () => {
  const serviceHuman = { id: "@admin:localhost", name: "admin", displayName: "Admin" };
  assert.deepEqual(
    humanRoster([ALICE], serviceHuman).map((user) => user.id),
    ["usr_alice", "@admin:localhost"],
  );
  assert.equal(humanRoster([serviceHuman], serviceHuman).length, 1);
  assert.deepEqual(humanRoster(null, null), []);

  // Dedupe by id AND matrixId: an auth user with the same Matrix id but a
  // different auth id is the same service human.
  const authAdmin = { id: "usr_admin", matrixId: "@admin:localhost" };
  const serviceWithMatrix = { id: "@admin:localhost", matrixId: "@admin:localhost" };
  assert.deepEqual(
    humanRoster([authAdmin], serviceWithMatrix).map((user) => user.id),
    ["usr_admin"],
  );
  const serviceById = { id: "usr_admin", matrixId: "@admin:localhost" };
  assert.deepEqual(
    humanRoster([{ id: "usr_admin" }], serviceById).map((user) => user.id),
    ["usr_admin"],
  );
});

test("settings expose room metadata without message content", () => {
  assert.deepEqual(adminRoomSettings(ROOM), {
    visibility: "private",
    invitePolicy: "owner",
    speakingMode: "lead",
    mode: "brief",
    leaderId: "@coder:localhost",
    paused: true,
    pausedReason: "manual",
    tenantId: "acme",
    createdAt: "2026-12-01T00:00:00.000Z",
    memberCount: 3,
    dailyBudgetUsd: 7,
  });
});

test("detail assembles members, settings, room tasks and audit events", () => {
  const tasks = Array.from({ length: 60 }, (_, index) => ({
    id: `task-${index}`,
    roomId: "!ops:localhost",
    title: `Task ${index}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  }));
  const otherRoom = { id: "task-other", roomId: "!elsewhere:localhost", title: "Other" };
  const events = [{ ts: "2026-12-09T00:00:00.000Z", kind: "admin_room_pause", roomId: ROOM.id }];
  const detail = buildAdminRoomDetail({
    room: ROOM,
    users: [ALICE],
    agentOf,
    tasks: [...tasks, otherRoom],
    taskView: (task) => ({ id: task.id, title: task.title, ownerName: null }),
    events,
  });

  assert.deepEqual(Object.keys(detail), ["members", "settings", "tasks", "activity", "candidates"]);
  assert.deepEqual(detail.candidates, { humans: [], agents: [] });
  assert.equal(detail.members.length, 3);
  assert.deepEqual(
    detail.members.map((member) => member.kind),
    ["human", "agent", "unknown"],
  );
  assert.equal(detail.tasks.length, 50);
  assert.equal(detail.tasks[0].id, "task-59");
  assert.equal(detail.tasks.at(-1).id, "task-10");
  assert.ok(detail.tasks.every((task) => task.id !== "task-other"));
  assert.deepEqual(detail.activity.events, [
    {
      ts: "2026-12-09T00:00:00.000Z",
      kind: "admin_room_pause",
      agentId: null,
      roomId: ROOM.id,
      turnId: null,
      taskId: null,
      type: null,
      name: null,
      costUsd: null,
    },
  ]);
  assert.equal("messages" in detail, false);
  assert.equal("message" in detail, false);
});

test("detail activity drops message-bearing audit fields", () => {
  const detail = buildAdminRoomDetail({
    room: ROOM,
    users: [ALICE],
    agentOf,
    events: [
      {
        ts: "2026-12-09T00:00:00.000Z",
        kind: "tool_result",
        roomId: ROOM.id,
        detail: "SECRET MESSAGE BODY",
        text: "SECRET MESSAGE BODY",
        input: { command: "SECRET MESSAGE BODY" },
        error: "SECRET MESSAGE BODY",
        reason: "SECRET MESSAGE BODY",
      },
    ],
  });
  assert.equal(detail.activity.events.length, 1);
  assert.equal(JSON.stringify(detail.activity).includes("SECRET"), false);
  assert.equal(JSON.stringify(detail.activity).includes("message"), false);
  assert.equal(detail.activity.events[0].kind, "tool_result");
});

test("DM detail exposes members and settings but no activity", () => {
  const detail = buildAdminRoomDetail({
    room: { ...ROOM, id: "!dm:localhost", kind: "dm", memberIds: ["@alice:localhost"] },
    users: [ALICE],
    events: [{ ts: "2026-12-09T00:00:00.000Z", kind: "room_message", detail: "SECRET" }],
  });
  assert.deepEqual(detail.activity.events, []);
  assert.equal(detail.members.length, 1);
  assert.deepEqual(detail.settings.visibility, "private");
});

test("detail includes the service human when auth has no user record", () => {
  const serviceHuman = { id: "@admin:localhost", name: "admin", displayName: "Admin" };
  const detail = buildAdminRoomDetail({
    room: { ...ROOM, ownerId: "@admin:localhost", memberIds: ["@admin:localhost"] },
    users: [],
    serviceHuman,
  });
  assert.equal(detail.members.length, 1);
  assert.equal(detail.members[0].kind, "human");
  assert.equal(detail.members[0].displayName, "Admin");
  assert.equal(detail.members[0].isOwner, true);
});
