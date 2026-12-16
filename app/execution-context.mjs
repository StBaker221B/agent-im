// Resolve the execution context for one agent turn.
//
// Only the active claimant of a task may use its workspace. A turn without a
// taskId sticks to the agent's active claim in that room (V1 allows one claim
// per agent per room). The function is pure apart from store.workspace and the
// filesystem check; it never mutates the task ledger.

import { isClaimActive } from "./task-graph.mjs";
import { readOnlyToolArgs } from "./tool-policy.mjs";
import { workspaceBindBlocker } from "./workspaces.mjs";

function claimantOf(task) {
  return task?.claim?.agentId ?? null;
}

function claimTime(task) {
  const value = task?.claim?.claimedAt;
  return value ? String(value) : "";
}

export function resolveExecution({
  agentId,
  roomId,
  taskId = null,
  tasks = [],
  store = null,
  agentReadOnly = false,
  fullAccess = false,
  runtime = null,
  now = Date.now(),
} = {}) {
  const id = String(agentId ?? "").trim();
  if (!id) return { execution: null, claimantAgentId: null, blocker: null };
  const list = Array.isArray(tasks) ? tasks : [];

  let task;
  if (taskId) {
    task = list.find((item) => item?.id === taskId) ?? null;
    if (!task) return { execution: null, claimantAgentId: null, blocker: null };
  } else {
    const claimed = list.filter(
      (item) =>
        item?.roomId === roomId &&
        item?.workspaceId &&
        item?.claim?.agentId === id &&
        isClaimActive(item.claim, now),
    );
    if (!claimed.length) return { execution: null, claimantAgentId: null, blocker: null };
    claimed.sort((a, b) => claimTime(b).localeCompare(claimTime(a)));
    task = claimed[0];
  }

  const claimantAgentId = claimantOf(task);
  if (!task.workspaceId) {
    return { execution: null, claimantAgentId, blocker: null };
  }
  if (claimantAgentId !== id || !isClaimActive(task.claim, now)) {
    return { execution: null, claimantAgentId, blocker: null };
  }

  const workspace = store?.workspace ? store.workspace(task.workspaceId) : null;
  const bindError = workspaceBindBlocker({
    workspace,
    dataDir: store?.dataDir,
    tenantId: store?.human?.tenantId ?? null,
  });
  if (bindError) {
    return {
      execution: null,
      claimantAgentId,
      blocker: {
        code: "workspace_missing",
        message: `workspace ${task.workspaceId}: ${bindError}`,
      },
    };
  }

  const mode = task.claim.mode === "ro" ? "ro" : "rw";
  // fullAccess is an explicit operator choice: it overrides the role and the
  // lease read-only flag. The lease still records the workspace mode for
  // auditing and concurrency bookkeeping.
  const readOnly = fullAccess ? false : Boolean(agentReadOnly) || mode === "ro";
  return {
    execution: {
      taskId: task.id,
      workspaceId: task.workspaceId,
      cwd: workspace.path,
      mode,
      claimEpoch: Number.isInteger(task.claim.epoch) ? task.claim.epoch : 0,
      readOnly,
      fullAccess: Boolean(fullAccess),
      extraArgs: readOnly ? readOnlyToolArgs(runtime) : [],
    },
    claimantAgentId,
    blocker: null,
  };
}
