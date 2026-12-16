import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_ACTIVITY_FIELDS,
  ADMIN_ROOM_SETTING_KEYS,
  MAX_ADMIN_MEMBER_ADD,
  adminRoomAuditEvent,
  canAdminAccessRoom,
  candidateLists,
  inviteActorCandidates,
  planAdminJoin,
  planAdminMemberAdd,
  planAdminRoomGate,
  planOwnerTransfer,
  planRoomDelete,
  planRoomSettingsUpdate,
  sanitizeRoomActivity,
} from "../admin-room-actions.mjs";

const ROOM = {
  id: "!ops:localhost",
  kind: "group",
  tenantId: "acme",
  ownerId: "usr_alice",
  memberIds: ["@alice:localhost", "@coder:localhost"],
  visibility: "private",
  invitePolicy: "members",
  speakingMode: "all",
  mode: "brief",
  leaderId: null,
  dailyBudgetUsd: 5,
};

const ALICE = {
  id: "usr_alice",
  username: "alice",
  displayName: "Alice",
  role: "admin",
  status: "active",
  matrixId: "@alice:localhost",
  tenantId: "acme",
};

const ADMIN = {
  id: "usr_admin",
  username: "admin",
  displayName: "Admin",
  role: "admin",
  status: "active",
  matrixId: "@admin:localhost",
  tenantId: "acme",
};

const BOB = {
  id: "usr_bob",
  username: "bob",
  displayName: "Bob",
  role: "member",
  status: "active",
  matrixId: "@bob:localhost",
  tenantId: "acme",
};

const CAROL = {
  id: "usr_carol",
  username: "carol",
  displayName: "Carol",
  role: "member",
  status: "disabled",
  matrixId: "@carol:localhost",
  tenantId: "acme",
};

const DAVE = {
  id: "usr_dave",
  username: "dave",
  displayName: "Dave",
  role: "member",
  status: "active",
  matrixId: "@dave:localhost",
  tenantId: "other",
};

const SERVICE_HUMAN = {
  id: "@service:localhost",
  name: "service",
  displayName: "Service",
  tenantId: "acme",
};

const CODER = {
  id: "@coder:localhost",
  name: "coder",
  displayName: "Coder",
  templateId: "coder",
  status: "active",
  ownerId: "usr_alice",
  tenantId: "acme",
};

const REVIEWER = {
  id: "@reviewer:localhost",
  name: "reviewer",
  displayName: "Reviewer",
  templateId: "reviewer",
  status: "active",
  ownerId: "usr_admin",
  tenantId: "acme",
};

const PAUSED = {
  id: "@paused:localhost",
  name: "paused",
  displayName: "Paused",
  templateId: "generic",
  status: "paused",
  ownerId: "usr_admin",
  tenantId: "acme",
};

const GONE = {
  id: "@gone:localhost",
  name: "gone",
  displayName: "Gone",
  templateId: "generic",
  status: "deleted",
  ownerId: "usr_admin",
  tenantId: "acme",
};

const FOREIGN = {
  id: "@foreign:localhost",
  name: "foreign",
  displayName: "Foreign",
  templateId: "generic",
  status: "active",
  ownerId: "usr_someone",
  tenantId: "other",
};

const AGENTS = new Map([
  [CODER.id, CODER],
  [REVIEWER.id, REVIEWER],
  [PAUSED.id, PAUSED],
  [GONE.id, GONE],
  [FOREIGN.id, FOREIGN],
]);
const agentOf = (id) => AGENTS.get(id) ?? null;

test("planRoomSettingsUpdate validates everything before producing a patch", () => {
  const noop = planRoomSettingsUpdate({
    room: ROOM,
    body: {
      visibility: "private",
      invitePolicy: "members",
      speakingMode: "all",
      mode: "brief",
      leaderId: null,
      dailyBudgetUsd: "5",
    },
    users: [ALICE],
    agentOf,
  });
  assert.equal(noop.ok, true);
  assert.deepEqual(noop.changed, []);
  assert.deepEqual(noop.patch, {});

  const ignored = planRoomSettingsUpdate({
    room: ROOM,
    body: { name: "renamed", paused: true },
    users: [ALICE],
    agentOf,
  });
  assert.deepEqual(ignored.changed, []);

  const memberRoom = { ...ROOM, memberIds: [...ROOM.memberIds, "@bob:localhost"] };
  const plan = planRoomSettingsUpdate({
    room: memberRoom,
    body: {
      visibility: "public",
      invitePolicy: "owner",
      speakingMode: "lead",
      mode: "discussion",
      leaderId: "usr_bob",
      dailyBudgetUsd: 8,
    },
    users: [ALICE, BOB],
    agentOf,
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.changed, [...ADMIN_ROOM_SETTING_KEYS]);
  assert.deepEqual(plan.patch, {
    visibility: "public",
    invitePolicy: "owner",
    speakingMode: "lead",
    mode: "discussion",
    leaderId: "usr_bob",
    dailyBudgetUsd: 8,
  });
  assert.equal(plan.before.visibility, "private");
  assert.equal(plan.after.visibility, "public");

  const agentLeader = planRoomSettingsUpdate({
    room: ROOM,
    body: { leaderId: "@coder:localhost" },
    users: [ALICE],
    agentOf,
  });
  assert.equal(agentLeader.ok, true);
  assert.deepEqual(agentLeader.patch, { leaderId: "@coder:localhost" });

  for (const body of [
    { visibility: "secret" },
    { invitePolicy: "everyone" },
    { speakingMode: "shout" },
    { dailyBudgetUsd: -1 },
    { dailyBudgetUsd: "NaN" },
    { leaderId: "@nobody:localhost" },
  ]) {
    const bad = planRoomSettingsUpdate({ room: ROOM, body, users: [ALICE, BOB], agentOf });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    assert.equal("patch" in bad, false);
  }

  // A valid key plus an invalid key applies nothing (no patch is returned).
  const mixed = planRoomSettingsUpdate({
    room: ROOM,
    body: { visibility: "public", dailyBudgetUsd: -1 },
    users: [ALICE],
    agentOf,
  });
  assert.equal(mixed.ok, false);
  assert.equal("patch" in mixed, false);
});

test("owner transfer requires an active same-tenant member with a Matrix identity", () => {
  assert.equal(planOwnerTransfer({ room: ROOM, target: null }).status, 404);
  assert.equal(planOwnerTransfer({ room: { ...ROOM, kind: "dm" }, target: BOB }).status, 400);
  assert.equal(planOwnerTransfer({ room: ROOM, target: { ...BOB, status: "disabled" } }).status, 400);
  assert.equal(planOwnerTransfer({ room: ROOM, target: { ...BOB, matrixId: null } }).status, 400);
  assert.equal(planOwnerTransfer({ room: ROOM, target: { ...BOB, tenantId: "other" } }).status, 400);
  assert.equal(planOwnerTransfer({ room: ROOM, target: BOB }).status, 400);
  assert.match(planOwnerTransfer({ room: ROOM, target: BOB }).error, /member/);

  const memberRoom = { ...ROOM, memberIds: [...ROOM.memberIds, "@bob:localhost"] };
  assert.deepEqual(planOwnerTransfer({ room: memberRoom, target: BOB }), {
    ok: true,
    ownerId: "usr_bob",
    matrixId: "@bob:localhost",
    alreadyOwner: false,
  });

  // Legacy rooms may store the auth id in memberIds instead of the Matrix id.
  const legacyRoom = { ...ROOM, memberIds: [...ROOM.memberIds, "usr_bob"] };
  assert.equal(planOwnerTransfer({ room: legacyRoom, target: BOB }).ok, true);

  assert.equal(planOwnerTransfer({ room: memberRoom, target: ALICE }).alreadyOwner, true);
  const matrixOwnerRoom = { ...ROOM, ownerId: "@alice:localhost" };
  assert.equal(planOwnerTransfer({ room: matrixOwnerRoom, target: ALICE }).alreadyOwner, true);
});

test("admin join requires a Matrix identity and stays out of DMs", () => {
  assert.equal(planAdminJoin({ room: ROOM, admin: { id: "usr_admin" } }).status, 400);
  assert.equal(planAdminJoin({ room: ROOM, admin: null }).status, 400);
  assert.equal(planAdminJoin({ room: null, admin: ADMIN }).status, 404);
  assert.equal(planAdminJoin({ room: { ...ROOM, kind: "dm" }, admin: ADMIN }).status, 400);

  const plan = planAdminJoin({ room: ROOM, admin: ADMIN });
  assert.deepEqual(plan, { ok: true, matrixId: "@admin:localhost", alreadyMember: false });

  // The service human uses its Matrix id as `id` and has no matrixId field.
  assert.deepEqual(planAdminJoin({ room: ROOM, admin: SERVICE_HUMAN }), {
    ok: true,
    matrixId: "@service:localhost",
    alreadyMember: false,
  });
  assert.equal(
    planAdminJoin({ room: { ...ROOM, memberIds: [...ROOM.memberIds, "@admin:localhost"] }, admin: ADMIN })
      .alreadyMember,
    true,
  );
});

test("invite actors are ordered self, owner, service, active and members only", () => {
  const owner = ALICE;
  assert.deepEqual(
    inviteActorCandidates({ room: ROOM, admin: ALICE, owner, serviceHuman: SERVICE_HUMAN }).map(
      (candidate) => candidate.source,
    ),
    ["self"],
  );

  const nonMemberAdminRoom = { ...ROOM, memberIds: ["@alice:localhost"] };
  assert.deepEqual(
    inviteActorCandidates({
      room: nonMemberAdminRoom,
      admin: ADMIN,
      owner,
      serviceHuman: SERVICE_HUMAN,
    }).map((candidate) => candidate.source),
    ["owner"],
  );
  assert.deepEqual(
    inviteActorCandidates({
      room: { ...nonMemberAdminRoom, memberIds: ["@alice:localhost", "@service:localhost"] },
      admin: ADMIN,
      owner,
      serviceHuman: SERVICE_HUMAN,
    }).map((candidate) => candidate.source),
    ["owner", "service"],
  );

  // Disabled users are not valid actors even when they are members.
  const inactiveOwner = { ...ALICE, status: "disabled" };
  assert.deepEqual(
    inviteActorCandidates({
      room: { ...ROOM, memberIds: ["@alice:localhost", "@service:localhost"] },
      admin: ADMIN,
      owner: inactiveOwner,
      serviceHuman: SERVICE_HUMAN,
    }).map((candidate) => candidate.source),
    ["service"],
  );

  // No member has an identity: fail closed (server turns this into 409).
  assert.deepEqual(
    inviteActorCandidates({
      room: { ...ROOM, memberIds: ["@ghost:localhost"] },
      admin: ADMIN,
      owner,
      serviceHuman: SERVICE_HUMAN,
    }),
    [],
  );

  const twoHumans = {
    ...ROOM,
    memberIds: ["@alice:localhost", "@admin:localhost"],
  };
  assert.deepEqual(
    inviteActorCandidates({ room: twoHumans, admin: ADMIN, owner, serviceHuman: SERVICE_HUMAN }).map(
      (candidate) => candidate.source,
    ),
    ["self", "owner"],
  );
});

test("candidateLists excludes members, inactive and cross-tenant entries", () => {
  const { humans, agents } = candidateLists({
    room: ROOM,
    users: [ALICE, BOB, CAROL, DAVE],
    serviceHuman: SERVICE_HUMAN,
    agents: [CODER, REVIEWER, PAUSED, GONE, FOREIGN],
  });

  assert.deepEqual(
    humans.map((user) => user.id),
    ["usr_bob", "@service:localhost"],
  );
  // The service human has no matrixId field; expose its Matrix id explicitly.
  assert.equal(humans[1].matrixId, "@service:localhost");
  assert.deepEqual(humans[0], {
    id: "usr_bob",
    matrixId: "@bob:localhost",
    displayName: "Bob",
    role: "member",
    status: "active",
  });
  assert.deepEqual(Object.keys(humans[0]), ["id", "matrixId", "displayName", "role", "status"]);

  assert.deepEqual(
    agents.map((agent) => agent.id),
    ["@reviewer:localhost", "@paused:localhost"],
  );
  assert.deepEqual(agents[0], {
    id: "@reviewer:localhost",
    name: "reviewer",
    displayName: "Reviewer",
    templateId: "reviewer",
    status: "active",
    ownerId: "usr_admin",
  });
  assert.deepEqual(Object.keys(agents[0]), ["id", "name", "displayName", "templateId", "status", "ownerId"]);
  assert.ok(agents.every((agent) => !("accessToken" in agent)));

  // Dedupe by id AND matrixId: an auth user sharing the service human's
  // Matrix id must not produce a duplicate candidate.
  const deduped = candidateLists({
    room: ROOM,
    users: [{ ...BOB, matrixId: "@service:localhost" }],
    serviceHuman: SERVICE_HUMAN,
  });
  assert.deepEqual(
    deduped.humans.map((user) => user.id),
    ["usr_bob"],
  );
});

test("candidateLists caps each list at 50 entries", () => {
  const users = Array.from({ length: 60 }, (_, index) => ({
    id: `usr_${index}`,
    username: `user${index}`,
    displayName: `User ${index}`,
    role: "member",
    status: "active",
    matrixId: `@user${index}:localhost`,
    tenantId: "acme",
  }));
  const agents = Array.from({ length: 60 }, (_, index) => ({
    id: `@agent${index}:localhost`,
    name: `agent${index}`,
    displayName: `Agent ${index}`,
    templateId: "generic",
    status: "active",
    ownerId: "usr_admin",
    tenantId: "acme",
  }));
  const lists = candidateLists({ room: ROOM, users, agents });
  assert.equal(lists.humans.length, 50);
  assert.equal(lists.agents.length, 50);

  const capped = candidateLists({ room: ROOM, users, agents, limit: 3 });
  assert.equal(capped.humans.length, 3);
  assert.equal(capped.agents.length, 3);
  const over = candidateLists({ room: ROOM, users, agents, limit: 999 });
  assert.equal(over.humans.length, 50);
  assert.equal(over.agents.length, 50);
});

test("planAdminMemberAdd rejects the whole batch on unknown or invalid targets", () => {
  assert.equal(planAdminMemberAdd({ room: { ...ROOM, kind: "dm" }, body: { agentIds: [] } }).status, 400);
  assert.equal(planAdminMemberAdd({ room: ROOM, body: {} }).status, 400);
  assert.equal(
    planAdminMemberAdd({ room: ROOM, body: { agentIds: ["@nobody:localhost"] }, agentOf }).status,
    404,
  );
  assert.equal(planAdminMemberAdd({ room: ROOM, body: { agentIds: [GONE.id] }, agentOf }).status, 404);
  assert.equal(planAdminMemberAdd({ room: ROOM, body: { agentIds: [FOREIGN.id] }, agentOf }).status, 400);
  assert.equal(
    planAdminMemberAdd({ room: ROOM, body: { userIds: ["usr_nobody"] }, users: [ALICE] }).status,
    404,
  );
  assert.equal(planAdminMemberAdd({ room: ROOM, body: { userIds: [CAROL.id] }, users: [CAROL] }).status, 400);
  assert.equal(
    planAdminMemberAdd({
      room: ROOM,
      body: { userIds: [BOB.id] },
      users: [{ ...BOB, matrixId: null }],
    }).status,
    400,
  );
  assert.equal(planAdminMemberAdd({ room: ROOM, body: { userIds: [DAVE.id] }, users: [DAVE] }).status, 400);

  const tooMany = Array.from({ length: MAX_ADMIN_MEMBER_ADD + 1 }, (_, index) => `@a${index}:localhost`);
  assert.equal(planAdminMemberAdd({ room: ROOM, body: { agentIds: tooMany }, agentOf }).status, 400);
});

test("planAdminMemberAdd resolves targets and reports already-members as skipped", () => {
  const plan = planAdminMemberAdd({
    room: ROOM,
    body: { agentIds: [REVIEWER.id, CODER.id], userIds: [BOB.id, ALICE.id] },
    users: [ALICE, BOB],
    agentOf,
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.agents.map((agent) => agent.id),
    [REVIEWER.id],
  );
  assert.deepEqual(
    plan.humans.map((user) => user.id),
    [BOB.id],
  );
  assert.deepEqual(plan.skipped, [
    { kind: "agent", id: CODER.id, reason: "already_member" },
    { kind: "human", id: ALICE.id, reason: "already_member" },
  ]);
});

test("planAdminMemberAdd accepts Matrix ids and the service human", () => {
  // An auth user can be addressed by matrixId as well as auth id.
  const byMatrix = planAdminMemberAdd({
    room: ROOM,
    body: { userIds: [BOB.matrixId] },
    users: [ALICE, BOB],
  });
  assert.equal(byMatrix.ok, true);
  assert.equal(byMatrix.humans[0].id, BOB.id);
  assert.equal(byMatrix.humans[0].matrixId, BOB.matrixId);

  // The service human has id=@service:... and no matrixId field.
  const service = planAdminMemberAdd({
    room: ROOM,
    body: { userIds: [SERVICE_HUMAN.id] },
    users: [ALICE, SERVICE_HUMAN],
  });
  assert.equal(service.ok, true);
  assert.equal(service.humans[0].id, SERVICE_HUMAN.id);
  assert.equal(service.humans[0].matrixId, SERVICE_HUMAN.id);
});

test("sanitizeRoomActivity strips message-bearing fields and empties DMs", () => {
  const events = [
    {
      ts: "2026-12-09T00:00:00.000Z",
      kind: "admin_room_update",
      agentId: "@coder:localhost",
      roomId: ROOM.id,
      turnId: "turn-1",
      taskId: "task-1",
      type: "tool_use",
      name: "Read",
      costUsd: 0.01,
      detail: "SECRET MESSAGE BODY",
      text: "SECRET MESSAGE BODY",
      input: { command: "SECRET MESSAGE BODY" },
      error: "SECRET MESSAGE BODY",
      reason: "SECRET MESSAGE BODY",
      extra: "SECRET MESSAGE BODY",
    },
  ];
  const safe = sanitizeRoomActivity(ROOM, events);
  assert.equal(safe.length, 1);
  assert.deepEqual(Object.keys(safe[0]), [...ADMIN_ACTIVITY_FIELDS]);
  assert.equal(JSON.stringify(safe[0]).includes("SECRET"), false);
  assert.equal(safe[0].detail, undefined);
  assert.equal(safe[0].text, undefined);
  assert.equal(safe[0].input, undefined);
  assert.equal(safe[0].error, undefined);
  assert.equal(safe[0].reason, undefined);
  assert.equal(safe[0].kind, "admin_room_update");
  assert.equal(safe[0].costUsd, 0.01);

  // DMs are metadata/members only.
  assert.deepEqual(sanitizeRoomActivity({ ...ROOM, kind: "dm" }, events), []);

  const many = Array.from({ length: 30 }, (_, index) => ({ ts: `t${index}`, kind: "x" }));
  assert.equal(sanitizeRoomActivity(ROOM, many).length, 20);
  assert.equal(sanitizeRoomActivity(ROOM, many, 5).length, 5);
});

test("ordinary room delete is tenant-scoped for admins", () => {
  assert.deepEqual(planRoomDelete({ room: ROOM, user: ADMIN }), { ok: true });
  assert.deepEqual(planRoomDelete({ room: { ...ROOM, tenantId: "other" }, user: ADMIN }), {
    ok: false,
    status: 404,
    error: "room not found",
  });
  assert.deepEqual(planRoomDelete({ room: ROOM, user: { ...ALICE, role: "member" } }), {
    ok: true,
  });
  assert.equal(planRoomDelete({ room: ROOM, user: BOB }).status, 403);
  assert.equal(planRoomDelete({ room: null, user: ADMIN }).status, 404);
  // Auth off is the local single-tenant mode.
  assert.deepEqual(planRoomDelete({ room: ROOM, user: null, authEnabled: false }), { ok: true });
});

test("planAdminRoomGate allows local/admin and audits non-admin denial once", () => {
  // Auth off: local single-tenant mode, even with no user or room.
  assert.deepEqual(planAdminRoomGate({ authEnabled: false, user: null, room: null }), { action: "allow" });

  // Anonymous is handled by the global auth layer (defensive 401 here).
  assert.deepEqual(planAdminRoomGate({ authEnabled: true, user: null, room: ROOM }), {
    action: "unauthorized",
  });

  // A non-admin always gets one audited 403 action, before room visibility is
  // considered (no room-existence oracle).
  assert.deepEqual(planAdminRoomGate({ authEnabled: true, user: BOB, room: ROOM }), {
    action: "deny",
    reason: "admin_only",
  });
  assert.deepEqual(planAdminRoomGate({ authEnabled: true, user: BOB, room: null }), {
    action: "deny",
    reason: "admin_only",
  });
  assert.deepEqual(
    planAdminRoomGate({ authEnabled: true, user: BOB, room: { ...ROOM, tenantId: "other" } }),
    { action: "deny", reason: "admin_only" },
  );

  // Admin + missing/cross-tenant room is a 404 action with no audit.
  assert.deepEqual(planAdminRoomGate({ authEnabled: true, user: ADMIN, room: null }), {
    action: "not_found",
  });
  assert.deepEqual(
    planAdminRoomGate({ authEnabled: true, user: ADMIN, room: { ...ROOM, tenantId: "other" } }),
    { action: "not_found" },
  );
  assert.deepEqual(planAdminRoomGate({ authEnabled: true, user: ADMIN, room: ROOM }), {
    action: "allow",
  });
  // The list route has no single room and is allow-only for admins.
  assert.deepEqual(planAdminRoomGate({ authEnabled: true, user: ADMIN, room: null, roomRequired: false }), {
    action: "allow",
  });
});

test("canAdminAccessRoom enforces the tenant boundary", () => {
  assert.equal(canAdminAccessRoom({ room: ROOM, user: ADMIN, authEnabled: true }), true);
  assert.equal(canAdminAccessRoom({ room: ROOM, user: DAVE, authEnabled: true }), false);
  assert.equal(canAdminAccessRoom({ room: ROOM, user: null, authEnabled: true }), false);
  assert.equal(canAdminAccessRoom({ room: null, user: ADMIN, authEnabled: true }), false);
  // Auth off is the historical single-human loopback mode.
  assert.equal(canAdminAccessRoom({ room: ROOM, user: null, authEnabled: false }), true);
  assert.equal(
    canAdminAccessRoom({ room: { ...ROOM, tenantId: undefined }, user: { tenantId: undefined } }),
    true,
  );
});

test("admin audit events keep a stable shape and never carry tokens", () => {
  const entries = [];
  const audit = { write: (entry) => entries.push(entry) };
  audit.write(
    adminRoomAuditEvent("admin_room_update", {
      roomId: ROOM.id,
      by: ADMIN.id,
      changed: ["visibility"],
      before: { visibility: "private" },
      after: { visibility: "public" },
    }),
  );
  assert.deepEqual(entries[0], {
    kind: "admin_room_update",
    roomId: ROOM.id,
    by: ADMIN.id,
    changed: ["visibility"],
    before: { visibility: "private" },
    after: { visibility: "public" },
  });
  assert.equal("token" in entries[0], false);

  const addEvent = adminRoomAuditEvent("admin_room_member_add", {
    roomId: ROOM.id,
    by: ADMIN.id,
    memberId: REVIEWER.id,
    memberKind: "agent",
    tokenSource: "owner",
  });
  assert.equal(addEvent.tokenSource, "owner");
  assert.equal(addEvent.memberId, REVIEWER.id);
  assert.equal("token" in addEvent, false);

  const defaults = adminRoomAuditEvent("admin_room_join", {
    roomId: ROOM.id,
    matrixId: "@admin:localhost",
  });
  assert.equal(defaults.by, "local");

  // Detail fields cannot override the audit action or target.
  const guarded = adminRoomAuditEvent("admin_room_join", {
    roomId: ROOM.id,
    by: ADMIN.id,
    kind: "evil",
    matrixId: "@admin:localhost",
  });
  assert.equal(guarded.kind, "admin_room_join");
  assert.equal(guarded.roomId, ROOM.id);
  assert.equal(guarded.by, ADMIN.id);
  assert.throws(() => adminRoomAuditEvent(""), /kind/);
});
