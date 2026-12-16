import test from "node:test";
import assert from "node:assert/strict";
import { LiveEventBuffer } from "../live-events.mjs";

test("live event buffer assigns ids and replays only newer events", () => {
  const buffer = new LiveEventBuffer({ limit: 2 });
  assert.equal(buffer.push({ type: "a" }), 1);
  assert.equal(buffer.push({ type: "b" }), 2);
  assert.equal(buffer.push({ type: "c" }), 3);
  assert.deepEqual(
    buffer.since(1).map((item) => item.event.type),
    ["b", "c"],
  );
  assert.deepEqual(buffer.since(3), []);
  assert.equal(buffer.events.length, 2);
});
