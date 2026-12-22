import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionHighlightNames, mentionTokenFor } from "../../web/src/lib/mention-handles.js";
import { parseMentionIds } from "../../engine/src/mentions.mjs";

const winAdmin = {
  id: "@admin:wdpc00066.agentim.lan",
  name: "admin",
  displayName: "win-user1",
  kind: "human",
};
const ubuntuAdmin = {
  id: "@admin:ubuntu-server.agentim.lan",
  name: "admin",
  displayName: "ubuntu-user",
  kind: "human",
};
const agent = {
  id: "@rsi-lead:wdpc00066.agentim.lan",
  name: "rsi-lead",
  displayName: "RSI 领航",
  kind: "agent",
};

test("unique localparts keep @username; colliding localparts use unique display names", () => {
  const members = [winAdmin, ubuntuAdmin, agent];
  assert.equal(mentionTokenFor(agent, members), "@rsi-lead");
  assert.equal(mentionTokenFor(winAdmin, members), "@win-user1");
  assert.equal(mentionTokenFor(ubuntuAdmin, members), "@ubuntu-user");
});

test("colliding localparts and duplicate display names fall back to the explicit Matrix ID", () => {
  const a = { id: "@admin:a.test", name: "admin", displayName: "same" };
  const b = { id: "@admin:b.test", name: "admin", displayName: "same" };
  assert.equal(mentionTokenFor(a, [a, b]), "@admin:a.test");
  assert.equal(mentionTokenFor(b, [a, b]), "@admin:b.test");
});

test("a display name that collides with some localpart is not used as a handle", () => {
  const a = { id: "@admin:a.test", name: "admin", displayName: "one" };
  const b = { id: "@admin:b.test", name: "admin", displayName: "bob" };
  const c = { id: "@bob:a.test", name: "bob", displayName: "Bob Two" };
  assert.equal(mentionTokenFor(b, [a, b, c]), "@admin:b.test");
});

test("@all candidate keeps the @all token", () => {
  const all = { id: "__all__", name: "all", displayName: "全员", kind: "mention-all" };
  assert.equal(mentionTokenFor(all, [winAdmin, ubuntuAdmin]), "@all");
});

test("a real member whose localpart or display name triggers @all never emits the reserved @all", () => {
  const other = { id: "@bob:a.test", name: "bob", displayName: "Bob" };
  const localAll = { id: "@all:a.test", name: "all", displayName: "All Person" };
  assert.equal(mentionTokenFor(localAll, [localAll, other]), "@all:a.test");
  const displayAll = { id: "@all:a.test", name: "all", displayName: "all" };
  assert.equal(mentionTokenFor(displayAll, [displayAll, other]), "@all:a.test");
  const allHands = { id: "@admin:a.test", name: "admin", displayName: "all-hands" };
  const otherAdmin = { id: "@admin:b.test", name: "admin", displayName: "Other" };
  const bob = { id: "@bob:a.test", name: "bob", displayName: "Bob" };
  assert.equal(mentionTokenFor(allHands, [allHands, otherAdmin, bob]), "@admin:a.test");
});

test("partial MXID-shaped display names fall back to the real MXID; exact ones still work", () => {
  const other = { id: "@admin:b.test", name: "admin", displayName: "Other" };
  const spaced = { id: "@admin:a.test", name: "admin", displayName: "foo:bar baz" };
  const bang = { id: "@admin:a.test", name: "admin", displayName: "foo:bar!" };
  const exact = { id: "@admin:a.test", name: "admin", displayName: "foo:bar" };
  assert.equal(mentionTokenFor(spaced, [spaced, other]), "@admin:a.test");
  assert.equal(mentionTokenFor(bang, [bang, other]), "@admin:a.test");
  assert.equal(mentionTokenFor(exact, [exact, other]), "@foo:bar");
});

test("generated tokens resolve through the engine with includeAll semantics", () => {
  const localpartOf = (id) => String(id).replace(/^@/, "").split(":")[0];
  const allMember = { id: "@all:a.test", name: "all", displayName: "All Person" };
  const bob = { id: "@bob:a.test", name: "bob", displayName: "Bob" };
  const members = [allMember, bob];
  const names = new Map(members.map((item) => [item.id, item.displayName]));
  const opts = {
    localpartOf,
    displayNameOf: (id) => names.get(id) ?? localpartOf(id),
    agentOf: () => null,
    includeAll: true,
  };
  const allToken = mentionTokenFor(allMember, members);
  assert.deepEqual(parseMentionIds(allToken, [allMember.id, bob.id], opts), [allMember.id]);

  const spaced = { id: "@admin:a.test", name: "admin", displayName: "foo:bar baz" };
  const otherAdmin = { id: "@admin:b.test", name: "admin", displayName: "other" };
  const spacedToken = mentionTokenFor(spaced, [spaced, otherAdmin]);
  assert.deepEqual(parseMentionIds(spacedToken, [spaced.id, otherAdmin.id], { ...opts, includeAll: false }), [
    spaced.id,
  ]);
});

test("display name colliding with another member's role alias falls back to the Matrix ID", () => {
  const a = { id: "@admin:a.test", name: "admin", displayName: "one" };
  const b = { id: "@admin:b.test", name: "admin", displayName: "reviewer" };
  const c = { id: "@rev:a.test", name: "rev", displayName: "Rev", role: "reviewer" };
  assert.equal(mentionTokenFor(b, [a, b, c]), "@admin:b.test");
});

test("highlight names include the id-derived localpart, display name and roles", () => {
  const names = mentionHighlightNames([
    { id: "@alice:a.test", name: "Alice", displayName: "Alice W", role: "coder", roles: ["reviewer"] },
  ]);
  for (const expected of ["Alice", "Alice W", "coder", "reviewer", "alice", "alice:a.test"]) {
    assert.ok(names.includes(expected), expected);
  }
});

test("an MXID-shaped unique display name is emitted and can be resolved as an alias", () => {
  const a = { id: "@admin:a.test", name: "admin", displayName: "foo:bar" };
  const b = { id: "@admin:b.test", name: "admin", displayName: "other" };
  assert.equal(mentionTokenFor(a, [a, b]), "@foo:bar");
});
