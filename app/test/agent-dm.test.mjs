import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DM_POLICY,
  dmMemberState,
  dmRoomName,
  dmSendBlock,
  effectiveDmPolicy,
  findActiveDmRoom,
  normalizeBlockedPeers,
  normalizeDmPolicy,
  agentBlockedPeer,
} from "../agent-dm.mjs";

test("effectiveDmPolicy defaults missing/invalid values to whitelist/off", () => {
  assert.deepEqual(effectiveDmPolicy(null), { mode: "whitelist", allowlist: [], notify: "off" });
  assert.deepEqual(effectiveDmPolicy({}), DEFAULT_DM_POLICY);
  assert.deepEqual(
    effectiveDmPolicy({ dmPolicy: { mode: "bogus", notify: "digest", allowlist: [" a ", "a", ""] } }),
    {
      mode: "whitelist",
      allowlist: ["a"],
      notify: "off",
    },
  );
});

test("normalizeDmPolicy validates modes, notify and allowlist", () => {
  assert.deepEqual(
    normalizeDmPolicy({ mode: "open", notify: "all", allowlist: ["@b:localhost", "@b:localhost"] }),
    {
      mode: "open",
      allowlist: ["@b:localhost"],
      notify: "all",
    },
  );
  assert.deepEqual(normalizeDmPolicy({}), { mode: "whitelist", allowlist: [], notify: "off" });
  assert.throws(
    () => normalizeDmPolicy({ mode: "approval" }),
    (err) => err.status === 400 && err.code === "invalid_dm_policy",
  );
  assert.throws(
    () => normalizeDmPolicy({ mode: "open", notify: "digest" }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => normalizeDmPolicy({ mode: "open", allowlist: "x" }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => normalizeDmPolicy(null),
    (err) => err.status === 400,
  );
});

test("blockedPeers validation and lookup", () => {
  assert.deepEqual(normalizeBlockedPeers(["@x:localhost", " @x:localhost ", ""]), ["@x:localhost"]);
  assert.throws(
    () => normalizeBlockedPeers("x"),
    (err) => err.code === "invalid_blocked_peers",
  );
  assert.equal(agentBlockedPeer({ blockedPeers: ["@x:localhost"] }, "@x:localhost"), true);
  assert.equal(agentBlockedPeer({ blockedPeers: [] }, "@x:localhost"), false);
  assert.equal(agentBlockedPeer(null, "@x:localhost"), false);
});

test("dmMemberState defaults to active", () => {
  assert.equal(dmMemberState({}, "@a:localhost"), "active");
  assert.equal(
    dmMemberState({ dmStates: { "@a:localhost": { state: "paused" } } }, "@a:localhost"),
    "paused",
  );
  assert.equal(dmMemberState({ dmStates: { "@a:localhost": { state: "weird" } } }, "@a:localhost"), "active");
});

test("findActiveDmRoom matches by member set and skips closed/group rooms", () => {
  const a = "@a:localhost";
  const b = "@b:localhost";
  const active = { id: "!1", kind: "dm", memberIds: [b, a], createdAt: "1" };
  const closed = { id: "!2", kind: "dm", memberIds: [a, b], closedAt: "2026-12-25T00:00:00Z" };
  const group = { id: "!3", kind: "group", memberIds: [a, b] };
  assert.equal(findActiveDmRoom([closed, group, active], a, b), active);
  assert.equal(findActiveDmRoom([closed, group], a, b), null);
  assert.equal(findActiveDmRoom([active], a, a), null);
});

test("dmSendBlock reports closed, paused and symmetric blocked states", () => {
  const a = "@a:localhost";
  const b = "@b:localhost";
  assert.equal(
    dmSendBlock({ kind: "group" }, a, () => null),
    null,
  );
  assert.equal(
    dmSendBlock({ kind: "dm", memberIds: [a, b] }, a, () => null),
    null,
  );
  assert.equal(
    dmSendBlock({ kind: "dm", memberIds: [a, b], closedAt: "x" }, a, () => null).code,
    "room_closed",
  );
  assert.equal(
    dmSendBlock({ kind: "dm", memberIds: [a, b], dmStates: { [b]: { state: "paused" } } }, a, () => null)
      .code,
    "dm_member_paused",
  );
  const agents = new Map([
    [a, { blockedPeers: [b] }],
    [b, {}],
  ]);
  const blocked = dmSendBlock({ kind: "dm", memberIds: [a, b] }, b, (id) => agents.get(id));
  assert.equal(blocked.code, "peer_blocked");
  assert.equal(blocked.status, 409);
});

test("dmRoomName builds readable name", () => {
  assert.equal(dmRoomName("Alpha", "Beta"), "DM · Alpha ↔ Beta");
  assert.equal(dmRoomName("", null), "DM · ? ↔ ?");
});
