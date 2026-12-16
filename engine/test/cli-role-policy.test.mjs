import test from "node:test";
import assert from "node:assert/strict";
import { cliRuntimeProfile } from "../src/cli-runtimes.mjs";

test("codex sandbox mode follows the role", () => {
  const codex = cliRuntimeProfile("codex");
  const writable = codex.buildArgs({ role: { readOnly: false } }).join(" ");
  const readonly = codex.buildArgs({ role: { readOnly: true } }).join(" ");
  assert.match(writable, /sandbox_mode=workspace-write/);
  assert.match(readonly, /sandbox_mode=read-only/);
});

test("dsh permission mode follows the role", () => {
  const dsh = cliRuntimeProfile("dsh");
  const writable = dsh.buildArgs({ role: { readOnly: false }, profileName: "headless" }).join(" ");
  const readonly = dsh.buildArgs({ role: { readOnly: true }, profileName: "headless" }).join(" ");
  assert.match(writable, /--permission-mode workspace-write/);
  assert.match(readonly, /--permission-mode read-only/);
});
