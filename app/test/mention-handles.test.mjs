import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionHighlightNames, mentionTokenFor } from "../../web/src/lib/mention-handles.js";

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

test("a real member whose localpart or display name is all never emits the reserved @all", () => {
  const other = { id: "@bob:a.test", name: "bob", displayName: "Bob" };
  const localAll = { id: "@all:a.test", name: "all", displayName: "All Person" };
  assert.equal(mentionTokenFor(localAll, [localAll, other]), "@All Person");
  const displayAll = { id: "@all:a.test", name: "all", displayName: "all" };
  assert.equal(mentionTokenFor(displayAll, [displayAll, other]), "@all:a.test");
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
