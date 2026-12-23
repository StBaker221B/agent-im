import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExecution } from "../execution-context.mjs";
import { allowedToolsFor, toolArgsFor } from "../tool-policy.mjs";
import { getTemplate } from "../role-templates.mjs";

const now = Date.UTC(2026, 11, 14, 12, 0, 0);

test("fullAccess overrides a read-only role and a ro lease", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-full-access-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const task = {
    id: "t1",
    status: "active",
    roomId: "!r:hs",
    workspaceId: "ws",
    claim: { agentId: "a1", leaseUntil: now + 1000, workspaceId: "ws", mode: "ro", epoch: 1 },
  };
  const resolved = resolveExecution({
    agentId: "a1",
    roomId: "!r:hs",
    taskId: "t1",
    tasks: [task],
    store: { workspace: () => ({ id: "ws", path: dir }) },
    now,
    agentReadOnly: true,
    runtime: "claude",
    fullAccess: true,
  });
  assert.equal(resolved.execution.readOnly, false);
  assert.deepEqual(resolved.execution.extraArgs, []);
  assert.equal(resolved.execution.fullAccess, true);
});

test("fullAccess gives a reviewer every Claude tool", () => {
  const reviewer = getTemplate("reviewer");
  const args = toolArgsFor(reviewer, "template", "claude", [], true);
  const tools = args[args.indexOf("--tools") + 1].split(",");
  assert.ok(tools.includes("Read"));
  assert.ok(tools.includes("Edit"));
  assert.ok(tools.includes("Write"));
  const allowed = allowedToolsFor(reviewer, "template", [], true);
  assert.ok(allowed.includes("Edit"));
  assert.ok(allowed.includes("Write"));
  assert.ok(allowed.includes("Task"));
  const approved = allowedToolsFor(reviewer, "template", ["Task"], false);
  assert.ok(!approved.includes("Task"));
  const coderApproved = allowedToolsFor(getTemplate("coder"), "template", ["Task"], false);
  assert.ok(coderApproved.includes("Task"));
});

test("without fullAccess the reviewer remains read-only", () => {
  const reviewer = getTemplate("reviewer");
  const tools = allowedToolsFor(reviewer, "template");
  assert.ok(tools.includes("Read"));
  assert.ok(!tools.includes("Edit"));
  assert.ok(!tools.includes("Write"));
});
