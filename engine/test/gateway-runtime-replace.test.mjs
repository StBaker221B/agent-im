import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Gateway } from "../src/gateway.mjs";

function makeRuntime() {
  return {
    closed: 0,
    async close() {
      this.closed += 1;
    },
  };
}

test("replaceRuntime closes the previous runtime only, even when the shared Map already points at the new one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-gw-replace-"));
  try {
    const shared = new Map();
    const oldRuntime = makeRuntime();
    const newRuntime = makeRuntime();
    shared.set("@a:localhost", oldRuntime);
    const gateway = new Gateway({
      engine: null,
      clients: new Map([["@a:localhost", {}]]),
      runtimes: shared,
      rooms: [],
      statePath: join(dir, "state.json"),
      auditPath: join(dir, "audit.jsonl"),
      now: () => 1,
      log: () => {},
    });
    // Simulate host.updateAgent: the shared Map already holds the new runtime.
    shared.set("@a:localhost", newRuntime);
    const attached = await gateway.replaceRuntime("@a:localhost", newRuntime, oldRuntime);
    assert.equal(attached, true);
    assert.equal(shared.get("@a:localhost"), newRuntime);
    assert.equal(oldRuntime.closed, 1);
    assert.equal(newRuntime.closed, 0, "the incoming runtime must never be closed");
    // Calling again without an explicit old ref must not close the new runtime either.
    await gateway.replaceRuntime("@a:localhost", newRuntime);
    assert.equal(newRuntime.closed, 0);
    // Deep-closing the old runtime twice is avoided; unknown agent returns false
    assert.equal(await gateway.replaceRuntime("@missing:localhost", makeRuntime(), oldRuntime), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
