import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";

test("restoreAgent only restores soft-deleted agents and clears deletedAt", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-lifecycle-"));
  try {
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
          accessToken: "test-access-token",
        },
        agents: [],
        rooms: [],
      }),
    );
    const store = new Store({ dataDir: dir });
    const agent = {
      id: "@a:localhost",
      name: "a",
      displayName: "A",
      status: "active",
      role: "coder",
    };
    agent.autoHandoff = false;
    agent.autoHandoffPercent = 0.8;
    agent.toolGate = true;
    store.addAgent(agent);
    const publicAgent = store.publicAgents().find((item) => item.id === agent.id);
    assert.equal(publicAgent.autoHandoff, false);
    assert.equal(publicAgent.autoHandoffPercent, 0.8);
    assert.equal(publicAgent.toolGate, true);
    assert.equal(store.restoreAgent(agent.id), null);
    agent.status = "deleted";
    agent.deletedAt = new Date().toISOString();
    store.save();
    const restored = store.restoreAgent(agent.id);
    assert.equal(restored.status, "active");
    assert.equal(restored.deletedAt, undefined);
    assert.equal(store.restoreAgent("missing"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
