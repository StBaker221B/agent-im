import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExecution } from "../execution-context.mjs";

const now = Date.UTC(2026, 11, 14, 12, 0, 0);

test("only the active claimant gets the workspace", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-exec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const task = {
    id: "t1",
    status: "active",
    roomId: "!r:hs",
    workspaceId: "ws",
    claim: { agentId: "a1", leaseUntil: now + 1000, workspaceId: "ws", mode: "rw", epoch: 3 },
  };
  const store = { workspace: () => ({ id: "ws", path: dir }) };
  const claimant = resolveExecution({
    agentId: "a1",
    roomId: "!r:hs",
    taskId: "t1",
    tasks: [task],
    store,
    now,
  });
  assert.equal(claimant.execution.cwd, dir);
  assert.equal(claimant.execution.claimEpoch, 3);
  assert.equal(claimant.execution.readOnly, false);
  const bystander = resolveExecution({
    agentId: "a2",
    roomId: "!r:hs",
    taskId: "t1",
    tasks: [task],
    store,
    now,
  });
  assert.equal(bystander.execution, null);
});

test("a task-less turn uses the agent's active claim in the room", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-exec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const task = {
    id: "t1",
    status: "active",
    roomId: "!r:hs",
    workspaceId: "ws",
    claim: { agentId: "a1", leaseUntil: now + 1000, workspaceId: "ws", mode: "ro", epoch: 1 },
  };
  const store = { workspace: () => ({ id: "ws", path: dir }) };
  const resolved = resolveExecution({
    agentId: "a1",
    roomId: "!r:hs",
    tasks: [task],
    store,
    now,
    agentReadOnly: true,
    runtime: "claude",
  });
  assert.equal(resolved.execution.mode, "ro");
  assert.equal(resolved.execution.readOnly, true);
  assert.ok(resolved.execution.extraArgs.includes("--tools"));
  assert.ok(!resolved.execution.extraArgs.includes("Edit"));
});

test("a missing workspace is a blocker, a legacy task is a fallback", () => {
  const store = { workspace: () => null };
  const missing = resolveExecution({
    agentId: "a1",
    roomId: "!r:hs",
    taskId: "t1",
    tasks: [
      {
        id: "t1",
        status: "active",
        workspaceId: "ws",
        claim: { agentId: "a1", leaseUntil: now + 1000, workspaceId: "ws", mode: "rw" },
      },
    ],
    store,
    now,
  });
  assert.equal(missing.blocker.code, "workspace_missing");
  const legacy = resolveExecution({
    agentId: "a1",
    roomId: "!r:hs",
    taskId: "t2",
    tasks: [{ id: "t2", status: "active", claim: { agentId: "a1", leaseUntil: now + 1000 } }],
    store,
    now,
  });
  assert.equal(legacy.execution, null);
  assert.equal(legacy.blocker, null);
});
