import { test } from "node:test";
import assert from "node:assert/strict";
import { roomStateForTask } from "../tasks.mjs";

test("roomStateForTask distinguishes bound, missing and unbound", () => {
  assert.equal(roomStateForTask({ roomId: "!r:localhost" }, { id: "!r:localhost" }), "bound");
  assert.equal(roomStateForTask({ roomId: "!r:localhost" }, null), "missing");
  assert.equal(roomStateForTask({ roomId: null }, null), "unbound");
  assert.equal(roomStateForTask(null, null), "unbound");
});
