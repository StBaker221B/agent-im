import test from "node:test";
import assert from "node:assert/strict";
import { runtimeSecurity, toolGateSupported } from "../runtime-security.mjs";

test("runtime security only marks gated or tools-off agents protected", () => {
  const claude = runtimeSecurity("claude", { toolGate: true, toolsMode: "template" });
  assert.equal(claude.preToolGate, "enforced");
  assert.equal(claude.toolGate, true);
  assert.equal(claude.protectedBy, "tool_gate");
  assert.equal(claude.protected, true);

  const codex = runtimeSecurity("codex", { toolGate: true, toolsMode: "full" });
  assert.equal(codex.toolGate, true);
  assert.equal(codex.protected, true);

  const hermes = runtimeSecurity("hermes", { toolGate: true, toolsMode: "template" });
  assert.equal(hermes.preToolGate, "unsupported");
  assert.equal(hermes.toolGate, false);
  assert.equal(hermes.protected, false);
  assert.equal(hermes.protectedBy, null);
  assert.match(hermes.warning, /prompt-only/);

  const toolsOff = runtimeSecurity("dsh", { toolsMode: "off" });
  assert.equal(toolsOff.protected, true);
  assert.equal(toolsOff.protectedBy, "tools_off");
  assert.equal(toolsOff.warning, null);

  const unknown = runtimeSecurity("mystery", { toolsMode: "template" });
  assert.equal(unknown.preToolGate, "unknown");
  assert.equal(unknown.protected, false);
});

test("fullAccess reports an unrestricted posture", () => {
  const full = runtimeSecurity("codex", { toolGate: true, fullAccess: true });
  assert.equal(full.fullAccess, true);
  assert.equal(full.sandbox, "none");
  assert.equal(full.toolGate, false);
  assert.equal(full.protected, false);
  assert.match(full.warning, /full access/);
});

test("toolGateSupported is limited to enforced/wired runtimes", () => {
  assert.equal(toolGateSupported("claude"), true);
  assert.equal(toolGateSupported("codex"), true);
  assert.equal(toolGateSupported("hermes"), false);
  assert.equal(toolGateSupported("dsh"), false);
  assert.equal(toolGateSupported("mystery"), false);
});
