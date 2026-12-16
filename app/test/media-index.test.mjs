import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaIndex } from "../media-index.mjs";

function make(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-media-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "media-index.json");
  return { path, index: new MediaIndex({ path, ...options }) };
}

test("media index records room mappings and reloads", (t) => {
  const { path, index } = make(t);
  assert.equal(index.add("mxc://localhost/a", "!r1:localhost"), true);
  index.add("mxc://localhost/a", "!r2:localhost");
  assert.deepEqual(index.roomsFor("mxc://localhost/a"), ["!r1:localhost", "!r2:localhost"]);
  assert.deepEqual(index.roomsFor("mxc://localhost/missing"), []);
  const reloaded = new MediaIndex({ path });
  assert.deepEqual(reloaded.roomsFor("mxc://localhost/a"), ["!r1:localhost", "!r2:localhost"]);
  assert.equal(index.add("bad", "!r1:localhost"), false);
});

test("media index prunes to the newest entries", (t) => {
  let clock = Date.now();
  const { index } = make(t, { now: () => clock, maxEntries: 100 });
  for (let i = 0; i < 110; i += 1) {
    clock += 1;
    index.add(`mxc://localhost/${i}`, "!r:localhost");
  }
  assert.equal(Object.keys(index.data.items).length, 100);
  assert.deepEqual(index.roomsFor("mxc://localhost/0"), []);
  assert.deepEqual(index.roomsFor("mxc://localhost/109"), ["!r:localhost"]);
});
