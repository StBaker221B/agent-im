import test from "node:test";
import assert from "node:assert/strict";
import { migrateAgentConfig } from "../../scripts/migrate-agent-config.mjs";

test("migrateAgentConfig upgrades legacy non-script agents but preserves general test agents", () => {
  const state = {
    agents: [
      {
        id: "a1",
        name: "worker-a",
        runtime: "claude",
        status: "paused",
        contextWindow: 0,
        autoHandoff: false,
        autoHandoffPercent: 0.9,
      },
      {
        id: "a2",
        name: "claude-general",
        runtime: "claude",
        status: "paused",
        contextWindow: 0,
        autoHandoff: false,
        autoHandoffPercent: 0.9,
      },
      {
        id: "a3",
        name: "scripter",
        runtime: "script",
        status: "paused",
        contextWindow: 0,
        autoHandoff: false,
        autoHandoffPercent: 0.9,
      },
      { id: "a4", name: "gone", runtime: "claude", status: "deleted", contextWindow: 0, autoHandoff: false },
    ],
  };
  const { changes } = migrateAgentConfig(state, { resumePaused: true });
  const a1 = state.agents.find((a) => a.id === "a1");
  assert.equal(a1.contextWindow, 200_000);
  assert.equal(a1.autoHandoff, true);
  assert.equal(a1.autoHandoffPercent, 0.75);
  assert.equal(a1.status, "active");
  const general = state.agents.find((a) => a.id === "a2");
  assert.equal(general.contextWindow, 0);
  assert.equal(general.autoHandoff, false);
  assert.equal(general.status, "active");
  assert.equal(state.agents.find((a) => a.id === "a3").contextWindow, 0);
  assert.equal(state.agents.find((a) => a.id === "a4").status, "deleted");
  assert.ok(changes.some((c) => c.id === "a1" && c.field === "contextWindow"));
});
