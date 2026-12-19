import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-room-prefs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 1,
      homeserver: "http://127.0.0.1:8008",
      serverName: "localhost",
      human: {
        id: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        password: "human-password",
        accessToken: "human-token",
        tenantId: "default",
      },
      agents: [],
      rooms: [
        {
          id: "!r:localhost",
          kind: "group",
          mode: "discussion",
          name: "Room",
          memberIds: ["@admin:localhost", "@alice:localhost"],
          createdAt: new Date().toISOString(),
        },
      ],
      policy: {},
    }),
  );
  return { dir, store: new Store({ dataDir: dir }) };
}

test("room pin and folder are per user and survive restart", (t) => {
  const { dir, store } = tempStore(t);
  assert.equal(store.roomPref("@admin:localhost", "!r:localhost"), null);

  const pref = store.updateRoomPref("@admin:localhost", "!r:localhost", {
    pinned: true,
    folder: "  工作  ",
  });
  assert.ok(pref.pinnedAt > 0);
  assert.equal(pref.folder, "工作");
  assert.equal(store.updateRoomPref("@admin:localhost", "!r:localhost", { folder: "" }).folder, null);

  store.updateRoomPref("@alice:localhost", "!r:localhost", { pinned: true });
  assert.equal(store.roomPref("@alice:localhost", "!r:localhost").pinnedAt > 0, true);
  assert.equal(store.roomPref("@alice:localhost", "!r:localhost").folder, null);

  store.updateRoomPref("@admin:localhost", "!r:localhost", { pinned: false, folder: "工作" });
  assert.equal(store.roomPref("@admin:localhost", "!r:localhost").pinnedAt, null);

  const reopened = new Store({ dataDir: dir });
  assert.equal(reopened.roomPref("@admin:localhost", "!r:localhost").folder, "工作");
  assert.equal(reopened.roomPref("@alice:localhost", "!r:localhost").pinnedAt > 0, true);
});

test("room prefs reject unknown rooms", (t) => {
  const { store } = tempStore(t);
  assert.equal(store.updateRoomPref("@admin:localhost", "!missing:localhost", { pinned: true }), null);
});

test("rooms default to lead speaking mode and keep explicit values", (t) => {
  const { dir, store } = tempStore(t);
  assert.equal(
    store.room("!r:localhost").speakingMode,
    "lead",
    "legacy room without speakingMode normalizes to lead",
  );
  store.addRoom({ id: "!new:localhost", kind: "group", name: "New", memberIds: [] });
  assert.equal(store.room("!new:localhost").speakingMode, "lead");
  assert.equal(new Store({ dataDir: dir }).room("!new:localhost").speakingMode, "lead");
  store.updateRoom("!new:localhost", { speakingMode: "all" });
  assert.equal(
    new Store({ dataDir: dir }).room("!new:localhost").speakingMode,
    "all",
    "an explicit speakingMode survives reload",
  );
});

test("dismissed decision cards persist per user and cap the stored list", (t) => {
  const { dir, store } = tempStore(t);
  const first = store.updateRoomPref("@admin:localhost", "!r:localhost", { dismissDecision: "$m1" });
  assert.deepEqual(first.dismissedDecisions, ["$m1"]);
  const second = store.updateRoomPref("@admin:localhost", "!r:localhost", { dismissDecision: "$m1" });
  assert.deepEqual(second.dismissedDecisions, ["$m1"]);
  store.updateRoomPref("@admin:localhost", "!r:localhost", { dismissDecision: "$m2" });
  assert.deepEqual(store.roomPref("@admin:localhost", "!r:localhost").dismissedDecisions, ["$m1", "$m2"]);
  assert.equal(store.roomPref("@alice:localhost", "!r:localhost"), null);
  const reopened = new Store({ dataDir: dir });
  assert.deepEqual(reopened.roomPref("@admin:localhost", "!r:localhost").dismissedDecisions, ["$m1", "$m2"]);
});

test("T-F11 batch dismiss appends/dedupes, keeps all ids across 500 and persists", (t) => {
  const { dir, store } = tempStore(t);
  const pref = store.updateRoomPref("@admin:localhost", "!r:localhost", {
    dismissDecisions: ["$m1", "$m2", "$m1"],
  });
  assert.deepEqual(pref.dismissedDecisions, ["$m1", "$m2"]);
  store.updateRoomPref("@admin:localhost", "!r:localhost", {
    dismissDecisions: ["$m2", "$m3", "$m3"],
  });
  assert.deepEqual(store.roomPref("@admin:localhost", "!r:localhost").dismissedDecisions, [
    "$m1",
    "$m2",
    "$m3",
  ]);
  const many = Array.from({ length: 505 }, (_, index) => `$bulk-${index}`);
  store.updateRoomPref("@admin:localhost", "!r:localhost", { dismissDecisions: many });
  const retained = store.roomPref("@admin:localhost", "!r:localhost").dismissedDecisions;
  assert.equal(retained.length, 508);
  assert.equal(retained[0], "$m1");
  assert.equal(retained[3], "$bulk-0");
  assert.equal(retained.at(-1), "$bulk-504");
  assert.equal(store.roomPref("@alice:localhost", "!r:localhost"), null);
  const reopened = new Store({ dataDir: dir });
  assert.deepEqual(reopened.roomPref("@admin:localhost", "!r:localhost").dismissedDecisions, retained);
});

test("T-F12 restore supports subset/all, missing ids and repeated idempotent calls", (t) => {
  const { dir, store } = tempStore(t);
  store.updateRoomPref("@admin:localhost", "!r:localhost", {
    dismissDecisions: ["$m1", "$m2", "$m3"],
  });
  const subset = store.updateRoomPref("@admin:localhost", "!r:localhost", {
    restoreDecisions: ["$m2"],
  });
  assert.deepEqual(subset.dismissedDecisions, ["$m1", "$m3"]);
  const missing = store.updateRoomPref("@admin:localhost", "!r:localhost", {
    restoreDecisions: ["$missing"],
  });
  assert.deepEqual(missing.dismissedDecisions, ["$m1", "$m3"]);
  const all = store.updateRoomPref("@admin:localhost", "!r:localhost", {
    restoreDecisions: "all",
  });
  assert.deepEqual(all.dismissedDecisions, []);
  const repeated = store.updateRoomPref("@admin:localhost", "!r:localhost", {
    restoreDecisions: "all",
  });
  assert.deepEqual(repeated.dismissedDecisions, []);
  store.updateRoomPref("@admin:localhost", "!r:localhost", { dismissDecisions: ["$m4", "$m5"] });
  const subsetAgain = store.updateRoomPref("@admin:localhost", "!r:localhost", {
    restoreDecisions: ["$m4", "$m4"],
  });
  assert.deepEqual(subsetAgain.dismissedDecisions, ["$m5"]);
  const reopened = new Store({ dataDir: dir });
  assert.deepEqual(reopened.roomPref("@admin:localhost", "!r:localhost").dismissedDecisions, ["$m5"]);
});
