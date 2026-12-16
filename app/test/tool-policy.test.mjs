import { test } from "node:test";
import assert from "node:assert/strict";
import { readOnlyToolArgs, toolArgsFor } from "../tool-policy.mjs";
import { getTemplate } from "../role-templates.mjs";

test("read-only roles never get Edit/Write, even with full mode or approvals", () => {
  const verifier = getTemplate("verifier");
  for (const mode of ["template", "full"]) {
    const args = toolArgsFor(verifier, mode, "claude", []);
    const tools = args[args.indexOf("--tools") + 1].split(",");
    assert.ok(tools.includes("Read"));
    assert.ok(!tools.includes("Edit"));
    assert.ok(!tools.includes("Write"));
  }

  const approved = toolArgsFor(verifier, "template", "claude", ["Edit", "Write"]);
  const approvedTools = approved[approved.indexOf("--tools") + 1].split(",");
  assert.ok(!approvedTools.includes("Edit"));
  assert.ok(!approvedTools.includes("Write"));
});

test("a coder role exposes Edit/Write without a full override", () => {
  const coder = getTemplate("coder");
  const args = toolArgsFor(coder, "template", "claude", []);
  const tools = args[args.indexOf("--tools") + 1].split(",");
  assert.ok(tools.includes("Edit"));
  assert.ok(tools.includes("Write"));
});

test("off mode disables tools", () => {
  const args = toolArgsFor(getTemplate("coder"), "off", "claude", []);
  assert.deepEqual(args, ["--tools", "", "--permission-mode", "dontAsk"]);
});

test("readOnlyToolArgs returns a Claude-only read-only set", () => {
  const args = readOnlyToolArgs("claude");
  assert.ok(args.includes("--tools"));
  const tools = args[args.indexOf("--tools") + 1].split(",");
  assert.ok(tools.includes("Read"));
  assert.ok(!tools.includes("Edit"));
  assert.ok(!tools.includes("Write"));
  assert.deepEqual(readOnlyToolArgs("dsh"), []);
});
