import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionTokenFor } from "../../web/src/lib/mention-handles.js";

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
