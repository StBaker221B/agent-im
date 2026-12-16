import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OVERSIGHT_DEFAULT_LIMIT,
  OVERSIGHT_MAX_LIMIT,
  clearedAtFor,
  oversightAuditEvent,
  oversightBefore,
  oversightLimit,
  oversightNextCursor,
  oversightPageMeta,
  oversightScope,
} from "../admin-oversight.mjs";
import { canAdminAccessRoom } from "../admin-room-actions.mjs";

const CODER = { id: "@coder:localhost", name: "coder", status: "active" };
const PAUSED = { id: "@paused:localhost", name: "paused", status: "paused" };
const GONE = { id: "@gone:localhost", name: "gone", status: "deleted" };

const AGENTS = new Map([CODER, PAUSED, GONE].map((agent) => [agent.id, agent]));
const agentOf = (id) => AGENTS.get(id) ?? null;

const GROUP = {
  id: "!ops:localhost",
  kind: "group",
  memberIds: ["@alice:localhost", "@coder:localhost"],
};

const HUMAN_GROUP = {
  ...GROUP,
  memberIds: ["@alice:localhost", "@bob:localhost"],
};

const DM = {
  ...GROUP,
  kind: "dm",
  memberIds: ["@alice:localhost", "@coder:localhost"],
};

test("group rooms with a live agent are in Oversight scope", () => {
  assert.deepEqual(oversightScope(GROUP, agentOf), { allowed: true, reason: null });
  // A paused agent is still a participant; only deleted agents are gone.
  assert.deepEqual(oversightScope({ ...GROUP, memberIds: ["@paused:localhost"] }, agentOf), {
    allowed: true,
    reason: null,
  });
  // The decision never inspects message content.
  const roomWithMessages = {
    ...GROUP,
    messages: [{ text: "secret body", token: "syt_secret" }],
  };
  assert.deepEqual(oversightScope(roomWithMessages, agentOf), { allowed: true, reason: null });
});

test("human-only groups are denied", () => {
  assert.deepEqual(oversightScope(HUMAN_GROUP, agentOf), {
    allowed: false,
    reason: "no_agent_participant",
  });
  assert.equal(oversightScope({ ...HUMAN_GROUP, memberIds: [] }, agentOf).allowed, false);
  assert.equal(
    oversightScope({ ...HUMAN_GROUP, memberIds: undefined }, agentOf).reason,
    "no_agent_participant",
  );
});

test("DMs stay metadata-only even when an agent is a member", () => {
  assert.deepEqual(oversightScope(DM, agentOf), {
    allowed: false,
    reason: "dm_metadata_only",
  });
});

test("deleted agents do not count as participants", () => {
  assert.deepEqual(
    oversightScope({ ...GROUP, memberIds: ["@alice:localhost", "@gone:localhost"] }, agentOf),
    {
      allowed: false,
      reason: "no_agent_participant",
    },
  );
  assert.equal(oversightScope({ ...GROUP, memberIds: ["@gone:localhost"] }, agentOf).allowed, false);
  // An unknown member id is not treated as an agent either.
  assert.equal(oversightScope({ ...GROUP, memberIds: ["@ghost:localhost"] }, agentOf).allowed, false);
});

test("oversight paging inputs are normalized", () => {
  assert.equal(oversightLimit(undefined), OVERSIGHT_DEFAULT_LIMIT);
  assert.equal(oversightLimit(null), 50);
  assert.equal(oversightLimit("0"), 1);
  assert.equal(oversightLimit(-10), 1);
  assert.equal(oversightLimit("1000"), OVERSIGHT_MAX_LIMIT);
  assert.equal(oversightLimit("25"), 25);
  assert.equal(oversightLimit("abc"), OVERSIGHT_DEFAULT_LIMIT);
  assert.equal(oversightBefore("  tok  "), "tok");
  assert.equal(oversightBefore(""), null);
  assert.equal(oversightBefore("   "), null);
  assert.equal(oversightBefore(null), null);
});

test("oversight ignores the reader's clear-history watermark", () => {
  const viewer = { id: "@alice:localhost" };
  assert.equal(clearedAtFor({ viewer, roomPref: { clearedAt: 1234 } }), 1234);
  // Oversight passes ignoreRoomPrefs so audit history is complete.
  assert.equal(clearedAtFor({ viewer, roomPref: { clearedAt: 1234 }, ignoreRoomPrefs: true }), 0);
  assert.equal(clearedAtFor({ viewer, roomPref: null }), 0);
  assert.equal(clearedAtFor({ viewer: null, roomPref: { clearedAt: 1234 } }), 0);
  assert.equal(clearedAtFor({ viewer: { matrixId: "@bob:localhost" }, roomPref: { clearedAt: "9" } }), 9);
  assert.equal(clearedAtFor({ viewer, roomPref: { clearedAt: "bad" } }), 0);
});

test("oversight pagination stops on repeated cursors or empty pages", () => {
  assert.equal(oversightNextCursor({ pageEnd: "p2", before: "p1", rawCount: 5 }), "p2");
  assert.equal(oversightNextCursor({ pageEnd: "p2", before: null, rawCount: 5 }), "p2");
  assert.equal(oversightNextCursor({ pageEnd: "p1", before: "p1", rawCount: 5 }), null);
  assert.equal(oversightNextCursor({ pageEnd: " p1 ", before: "p1", rawCount: 5 }), null);
  assert.equal(oversightNextCursor({ pageEnd: "p2", before: "p1", rawCount: 0 }), null);
  assert.equal(oversightNextCursor({ pageEnd: null, before: "p1", rawCount: 5 }), null);
  assert.equal(oversightNextCursor({ pageEnd: "   ", before: null, rawCount: 5 }), null);
  assert.equal(oversightNextCursor({ pageEnd: "p2", before: "p1", rawCount: "bad" }), null);
});

test("oversight page metadata counts raw, visible and thread events", () => {
  assert.deepEqual(oversightPageMeta({ rawCount: 12, visibleCount: 7, threadCount: 3 }), {
    rawCount: 12,
    visibleCount: 7,
    threadCount: 3,
    hasThreads: true,
  });
  // A page with only filtered-out thread replies still reports threads.
  assert.deepEqual(oversightPageMeta({ rawCount: 2, visibleCount: 0, threadCount: 2 }), {
    rawCount: 2,
    visibleCount: 0,
    threadCount: 2,
    hasThreads: true,
  });
  assert.deepEqual(oversightPageMeta(), {
    rawCount: 0,
    visibleCount: 0,
    threadCount: 0,
    hasThreads: false,
  });
  assert.deepEqual(oversightPageMeta({ rawCount: "5", visibleCount: "x", threadCount: -1 }), {
    rawCount: 5,
    visibleCount: 0,
    threadCount: 0,
    hasThreads: false,
  });
});

test("Oversight relies on the admin route's same-tenant room gate", () => {
  const room = { ...GROUP, tenantId: "acme" };
  const admin = { id: "usr_admin", role: "admin", tenantId: "acme" };
  const otherAdmin = { id: "usr_other", role: "admin", tenantId: "other" };
  assert.equal(canAdminAccessRoom({ room, user: admin, authEnabled: true }), true);
  // Cross-tenant rooms are treated as missing (404) by visibleAdminRoom.
  assert.equal(canAdminAccessRoom({ room, user: otherAdmin, authEnabled: true }), false);
  assert.equal(canAdminAccessRoom({ room, user: null, authEnabled: true }), false);
  // Local (auth off) mode keeps the existing behavior.
  assert.equal(canAdminAccessRoom({ room, user: null, authEnabled: false }), true);
  // Scope itself is tenant-free; the route applies the tenant gate first.
  assert.equal(oversightScope(room, agentOf).allowed, true);
});

test("oversight audit events keep a stable shape and never carry secrets", () => {
  const entries = [];
  const audit = { write: (entry) => entries.push(entry) };
  audit.write(
    oversightAuditEvent({
      actorId: "usr_admin",
      roomId: GROUP.id,
      limit: 500,
      before: "matrix-page-token",
      source: "owner",
      scope: oversightScope(GROUP, agentOf),
    }),
  );
  assert.deepEqual(entries[0], {
    kind: "admin_room_messages_view",
    by: "usr_admin",
    roomId: GROUP.id,
    source: "owner",
    scope: "agent_group",
    limit: OVERSIGHT_MAX_LIMIT,
    // Matrix pagination cursor, deliberately kept (not an access token).
    before: "matrix-page-token",
  });
  assert.equal("token" in entries[0], false);
  assert.equal("accessToken" in entries[0], false);
  assert.equal("secret" in entries[0], false);

  const denied = oversightAuditEvent({
    actorId: "usr_admin",
    roomId: HUMAN_GROUP.id,
    limit: 20,
    before: "  ",
    scope: oversightScope(HUMAN_GROUP, agentOf),
  });
  assert.equal(denied.scope, "no_agent_participant");
  assert.equal(denied.before, null);
  assert.equal(denied.source, null);

  // A string scope is kept as-is; missing actor falls back to local.
  const minimal = oversightAuditEvent({ roomId: GROUP.id, scope: "agent_group" });
  assert.equal(minimal.by, "local");
  assert.equal(minimal.limit, OVERSIGHT_DEFAULT_LIMIT);
  assert.equal(minimal.scope, "agent_group");
  assert.equal(minimal.source, null);
});
