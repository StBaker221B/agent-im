import test from "node:test";
import assert from "node:assert/strict";
import { parseMentionIds, resolveMentionAliases } from "../src/mentions.mjs";

const localpartOf = (id) => String(id).replace(/^@/, "").split(":")[0];

function agents(map) {
  return (id) => map[id] ?? null;
}

test("@username is the unique handle and wins over a colliding display name", () => {
  const members = ["@alice:a.test", "@bob:a.test"];
  const agentsMap = {
    "@alice:a.test": { displayName: "bob", role: "reviewer" },
    "@bob:a.test": { displayName: "Bob", role: "reviewer" },
  };
  const map = resolveMentionAliases(members, {
    localpartOf,
    displayNameOf: (id) => agentsMap[id].displayName,
    agentOf: agents(agentsMap),
  });
  assert.equal(map.get("alice"), "@alice:a.test");
  assert.equal(map.get("bob"), "@bob:a.test");
  const ids = parseMentionIds("@bob please check", members, {
    localpartOf,
    displayNameOf: (id) => agentsMap[id].displayName,
    agentOf: agents(agentsMap),
  });
  assert.deepEqual(ids, ["@bob:a.test"], "the localpart owner is pinged, not the display-name squatter");
});

test("duplicate display names and role aliases are dropped instead of first-wins", () => {
  const members = ["@admin:a.test", "@helper:a.test", "@rev:a.test"];
  const agentsMap = {
    "@helper:a.test": { displayName: "admin", role: "reviewer" },
    "@rev:a.test": { displayName: "Alice", role: "reviewer" },
  };
  const opts = {
    localpartOf,
    displayNameOf: (id) => agentsMap[id]?.displayName ?? "admin",
    agentOf: agents(agentsMap),
  };
  // Both "@admin:a.test" and "@helper:a.test" display as "admin".
  assert.deepEqual(parseMentionIds("@admin hello", members, opts), ["@admin:a.test"]);
  // "@helper" and "@rev" share the role "reviewer": ambiguous role is not resolved.
  assert.deepEqual(parseMentionIds("@reviewer please", members, opts), []);
  // Unique display name resolves case-insensitively.
  assert.deepEqual(parseMentionIds("@alice ping", members, opts), ["@rev:a.test"]);
});

test("unique display names with spaces match longest-first, duplicate names stay unmapped", () => {
  const members = ["@m1:a.test", "@m2:a.test", "@m3:a.test"];
  const names = {
    "@m1:a.test": "Pilot Verifier",
    "@m2:a.test": "Pilot",
    "@m3:a.test": "Pilot",
  };
  const opts = {
    localpartOf,
    displayNameOf: (id) => names[id],
    agentOf: () => null,
  };
  assert.deepEqual(parseMentionIds("@Pilot Verifier check this", members, opts), ["@m1:a.test"]);
  assert.deepEqual(parseMentionIds("@Pilot check this", members, opts), [], "duplicate 'Pilot' is ambiguous");
});

test("@all, includeAll and explicit Matrix IDs", () => {
  const members = ["@a:a.test", "@b:a.test", "@gone:a.test"];
  const agentsMap = { "@gone:a.test": { displayName: "Gone", status: "deleted" } };
  const opts = {
    localpartOf,
    displayNameOf: (id) => agentsMap[id]?.displayName ?? localpartOf(id),
    agentOf: agents(agentsMap),
  };
  assert.deepEqual(parseMentionIds("@all hi", members, { ...opts, includeAll: true }), [
    "@a:a.test",
    "@b:a.test",
  ]);
  assert.deepEqual(parseMentionIds("@all hi", members, opts), [], "includeAll is opt-in");
  assert.deepEqual(
    parseMentionIds("hey @a:a.test and @stranger:b.test", members, { ...opts, excludeId: "@a:a.test" }),
    [],
    "self is excluded and non-members are ignored",
  );
  assert.deepEqual(parseMentionIds("hey @b:a.test", members, opts), ["@b:a.test"]);
});

test("duplicate localparts across hosts are ambiguous; unique display names and explicit MXIDs resolve exactly", () => {
  const members = [
    "@admin:ubuntu-server.agentim.lan",
    "@admin:wdpc00066.agentim.lan",
    "@rsi-lead:wdpc00066.agentim.lan",
  ];
  const names = {
    "@admin:ubuntu-server.agentim.lan": "ubuntu-user",
    "@admin:wdpc00066.agentim.lan": "win-user1",
    "@rsi-lead:wdpc00066.agentim.lan": "RSI 领航",
  };
  const opts = {
    localpartOf,
    displayNameOf: (id) => names[id] ?? localpartOf(id),
    agentOf: () => null,
  };
  const map = resolveMentionAliases(members, opts);
  assert.equal(map.has("admin"), false);
  assert.equal(map.get("win-user1"), "@admin:wdpc00066.agentim.lan");
  assert.deepEqual(parseMentionIds("@admin hi", members, opts), [], "duplicate localpart is not first-wins");
  assert.deepEqual(parseMentionIds("@win-user1 hi", members, opts), ["@admin:wdpc00066.agentim.lan"]);
  assert.deepEqual(parseMentionIds("@ubuntu-user hi", members, opts), ["@admin:ubuntu-server.agentim.lan"]);
  assert.deepEqual(
    parseMentionIds("@admin:wdpc00066.agentim.lan hi", members, opts),
    ["@admin:wdpc00066.agentim.lan"],
    "explicit MXID is not polluted by the duplicated localpart alias",
  );
  assert.deepEqual(parseMentionIds("@admin:ubuntu-server.agentim.lan hi", members, opts), [
    "@admin:ubuntu-server.agentim.lan",
  ]);
});

test("display names colliding with a duplicated localpart are ambiguous too", () => {
  const members = ["@admin:a.test", "@admin:b.test", "@helper:a.test"];
  const names = {
    "@admin:a.test": "one",
    "@admin:b.test": "two",
    "@helper:a.test": "admin",
  };
  const opts = { localpartOf, displayNameOf: (id) => names[id], agentOf: () => null };
  assert.deepEqual(parseMentionIds("@admin hi", members, opts), []);
  assert.deepEqual(parseMentionIds("@one hi", members, opts), ["@admin:a.test"]);
});

test("explicit-shaped tokens do not leak a bare-alias prefix and can still resolve a colon display name", () => {
  const members = ["@alice:a.test", "@bob:a.test", "@admin:x.test", "@admin:y.test"];
  const names = {
    "@alice:a.test": "Alice",
    "@bob:a.test": "Bob",
    "@admin:x.test": "foo:bar",
    "@admin:y.test": "other",
  };
  const opts = { localpartOf, displayNameOf: (id) => names[id] ?? localpartOf(id), agentOf: () => null };
  assert.deepEqual(
    parseMentionIds("@alice:stranger.test hi", members, opts),
    [],
    "non-member explicit token must not hit the bare @alice alias",
  );
  assert.deepEqual(parseMentionIds("@foo:bar hi", members, opts), ["@admin:x.test"]);
  assert.deepEqual(parseMentionIds("@all:stranger.test hi", members, { ...opts, includeAll: true }), []);
  assert.deepEqual(
    parseMentionIds("@all:x.test hey", ["@all:x.test", "@bob:a.test"], {
      localpartOf,
      displayNameOf: localpartOf,
      agentOf: () => null,
      includeAll: true,
    }),
    ["@all:x.test"],
    "an explicit member called all:server is not a broadcast",
  );
});
