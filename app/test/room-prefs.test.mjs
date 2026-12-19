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
