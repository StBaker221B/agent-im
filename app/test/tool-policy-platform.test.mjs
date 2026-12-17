import test from "node:test";
import assert from "node:assert/strict";
import { allowedToolsFor, normalizeApprovedTools, platformShellTool, toolArgsFor } from "../tool-policy.mjs";
import { getTemplate, FULL_TOOL_LIST } from "../role-templates.mjs";
import { isReadOnlyBash, isReadOnlyShell } from "../tool-gate.mjs";

test("shell tool names follow the host platform across templates and approvals", () => {
  const shell = platformShellTool();
  assert.ok(["Bash", "PowerShell"].includes(shell));
  assert.ok(FULL_TOOL_LIST.includes("Bash") && FULL_TOOL_LIST.includes("PowerShell"));
  assert.deepEqual(normalizeApprovedTools(["Bash", "PowerShell", "Bogus"]), [shell]);
  const tools = allowedToolsFor(getTemplate("generic"), "template", ["Bash", "PowerShell"], false);
  assert.ok(tools.includes(shell));
  assert.equal(tools.filter((tool) => tool === "Bash" || tool === "PowerShell").length, 1);
  const args = toolArgsFor(getTemplate("generic"), "template", "claude", ["Bash"], false);
  const allowList = args[args.indexOf("--allowedTools") + 1].split(",");
  assert.ok(allowList.includes(shell));
  assert.equal(allowList.filter((tool) => tool === "Bash" || tool === "PowerShell").length, 1);
  // fullAccess expands to the whole platform-normalized tool list
  const full = allowedToolsFor(getTemplate("generic"), "full", [], true);
  assert.ok(full.includes(shell) && full.includes("Edit") && full.includes("Write"));
});

test("read-only shell checks stay allowlisted", () => {
  assert.equal(isReadOnlyBash({ command: "ls -la /tmp" }), true);
  assert.equal(isReadOnlyBash({ command: "rm -rf /" }), false);
  assert.equal(isReadOnlyBash({ command: "cat a; rm -rf b" }), false);
  assert.equal(isReadOnlyShell("Bash", { command: "ls" }), true);
  assert.equal(isReadOnlyShell("Bash", { command: "ls | sh" }), false);
});
