import test from "node:test";
import assert from "node:assert/strict";
import {
  initialToolsMode,
  toolGateRuntimeSupported,
  toolsModeRuntimeSupported,
} from "../../web/src/agent-settings-model.mjs";
import { toolGateSupported } from "../runtime-security.mjs";
import { CLI_RUNTIME_NAMES } from "../../engine/src/cli-runtimes.mjs";

test("AgentSettings preserves the stored toolsMode, including legacy full", () => {
  // Saving an unrelated field must not silently downgrade full -> template.
  assert.equal(initialToolsMode({ toolsMode: "full" }), "full");
  assert.equal(initialToolsMode({ toolsMode: "off" }), "off");
  assert.equal(initialToolsMode({ toolsMode: "template" }), "template");
  // Older state only had toolsEnabled.
  assert.equal(initialToolsMode({ toolsEnabled: false }), "off");
  assert.equal(initialToolsMode({ toolsEnabled: true }), "template");
  assert.equal(initialToolsMode({}), "template");
  assert.equal(initialToolsMode({ toolsMode: "bogus" }), "template");
});

test("AgentSettings enables toolGate exactly for runtimes the control plane supports", () => {
  const runtimes = ["claude", "codex", "hermes", "openclaw", "dsh", "script", "mystery", undefined];
  for (const runtime of runtimes) {
    assert.equal(
      toolGateRuntimeSupported(runtime),
      toolGateSupported(runtime),
      `UI/backend toolGate support drifted for runtime ${String(runtime)}`,
    );
  }
  assert.equal(toolGateRuntimeSupported("claude"), true);
  assert.equal(toolGateRuntimeSupported("codex"), true);
  assert.equal(toolGateRuntimeSupported("hermes"), false);
  assert.equal(toolGateRuntimeSupported("dsh"), false);
});

test("AgentSettings allows toolsMode for Claude and every CLI runtime, not script", () => {
  const runtimes = ["claude", ...CLI_RUNTIME_NAMES, "script", "mystery", undefined];
  for (const runtime of runtimes) {
    assert.equal(
      toolsModeRuntimeSupported(runtime),
      runtime === "claude" || CLI_RUNTIME_NAMES.includes(runtime),
      `UI/backend toolsMode support drifted for runtime ${String(runtime)}`,
    );
  }
  assert.equal(toolsModeRuntimeSupported("codex"), true);
  assert.equal(toolsModeRuntimeSupported("dsh"), true);
  assert.equal(toolsModeRuntimeSupported("script"), false);
});
