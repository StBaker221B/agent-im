import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  agentWorkspacePath,
  ensureNodeWorkspaceDir,
  safeWorkspaceName,
  taskWorkspacePath,
  workspaceRootFromEnv,
} from "../node-workspaces.mjs";
import { resolveHostAgentCwd } from "../../scripts/host-adapters.mjs";

test("workspaceRootFromEnv resolves configured roots and ignores blank values", () => {
  assert.equal(workspaceRootFromEnv({}), null);
  assert.equal(workspaceRootFromEnv({ AGENT_IM_WORKSPACE_ROOT: "   " }), null);
  assert.equal(
    workspaceRootFromEnv({ AGENT_IM_WORKSPACE_ROOT: "D:/agent-im-work" }),
    resolve("D:/agent-im-work"),
  );
});

test("node workspace layout creates agent and task subspaces under the root", () => {
  const root = resolve("agent-im-node-test-root");
  assert.equal(agentWorkspacePath(root, "claude-general-hp"), join(root, "agents", "claude-general-hp"));
  assert.equal(taskWorkspacePath(root, "task-abc123"), join(root, "tasks", "task-abc123"));

  assert.equal(safeWorkspaceName(".."), "workspace");
  assert.equal(safeWorkspaceName(""), "workspace");
  assert.equal(safeWorkspaceName("a/b\\c"), "a-b-c");
  const escaped = agentWorkspacePath(root, "../../evil");
  assert.equal(relative(root, escaped).startsWith(".."), false);
});

test("ensureNodeWorkspaceDir creates nested directories", (t) => {
  const base = mkdtempSync(join(tmpdir(), "agentim-node-workspace-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const target = join(base, "agents", "helper");
  assert.equal(ensureNodeWorkspaceDir(target), target);
  assert.equal(existsSync(target), true);
});

test("remote host workspace resolves from the node root, then cwd, then hostData", () => {
  const hostData = resolve("agent-im-host-data-test");
  assert.equal(
    resolveHostAgentCwd({
      agentName: "claude-general-hp",
      workspaceRoot: resolve("agent-im-node-work-test"),
      hostData,
      cwd: resolve("legacy-control-plane-path"),
    }),
    join(resolve("agent-im-node-work-test"), "agents", "claude-general-hp"),
  );
  assert.equal(
    resolveHostAgentCwd({ agentName: "helper", hostData, cwd: resolve("shared-path") }),
    resolve("shared-path"),
  );
  assert.equal(
    resolveHostAgentCwd({ agentName: "helper", hostData }),
    join(hostData, "agents", "helper", "workspace"),
  );
  assert.equal(
    resolveHostAgentCwd({
      agentName: "helper",
      workspaceRoot: resolve("agent-im-node-work-test"),
      hostData,
      taskId: "task-123",
    }),
    join(resolve("agent-im-node-work-test"), "tasks", "task-123"),
  );
  assert.equal(
    resolveHostAgentCwd({ agentName: "helper", hostData, taskId: "task-123" }),
    join(hostData, "tasks", "task-123"),
  );
});
