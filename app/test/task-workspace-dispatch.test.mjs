import { test } from "node:test";
import assert from "node:assert/strict";
import { planTaskDispatch } from "../task-wiring.mjs";

const now = Date.UTC(2026, 11, 9, 12, 0, 0);
const agent = { id: "@a:hs", status: "active" };

function task(id, overrides = {}) {
  return {
    id,
    title: id,
    status: "pending",
    kind: "task",
    roomId: "!r:hs",
    dependsOn: [],
    ...overrides,
  };
}

test("busy workspace leaves dispatch pending with a retryable reason", () => {
  const held = task("held", {
    status: "active",
    workspaceId: "ws",
    workspaceMode: "rw",
    claim: { agentId: "other", leaseUntil: now + 1000, workspaceId: "ws", mode: "rw" },
  });
  const planned = planTaskDispatch({
    task: task("next", { workspaceId: "ws", workspaceMode: "rw", owner: agent.id }),
    ownerAgent: agent,
    workspace: { id: "ws", path: "/tmp/ws" },
    tasks: [held],
    now,
  });
  assert.equal(planned.blocker.code, "workspace_busy");
});

test("free workspace dispatch returns a claim", () => {
  const planned = planTaskDispatch({
    task: task("next", { workspaceId: "ws", workspaceMode: "rw", owner: agent.id }),
    ownerAgent: agent,
    workspace: { id: "ws", path: "/tmp/ws" },
    tasks: [],
    now,
  });
  assert.equal(planned.claim.agentId, agent.id);
  assert.equal(planned.claim.workspaceId, "ws");
  assert.equal(planned.claim.mode, "rw");
  assert.equal(planned.claimEpoch, 1);
});

test("a missing workspace or read-only rw owner is a terminal blocker", () => {
  const base = task("next", { workspaceId: "ws", workspaceMode: "rw", owner: agent.id });
  assert.equal(
    planTaskDispatch({ task: base, ownerAgent: agent, workspace: null, tasks: [], now }).blocker.code,
    "workspace_missing",
  );
  assert.equal(
    planTaskDispatch({
      task: base,
      ownerAgent: agent,
      ownerReadOnly: true,
      workspace: { id: "ws", path: "/tmp/ws" },
      tasks: [],
      now,
    }).blocker.code,
    "agent_read_only",
  );
});

test("a workspace task needs a local owner before dispatch", () => {
  const base = task("next", { workspaceId: "ws", workspaceMode: "rw", owner: agent.id });
  assert.equal(
    planTaskDispatch({
      task: base,
      ownerAgent: null,
      workspace: { id: "ws", path: "/tmp/ws" },
      tasks: [],
      now,
    }).blocker.code,
    "owner_missing",
  );
  assert.equal(
    planTaskDispatch({
      task: base,
      ownerAgent: { ...agent, hostId: "remote-1" },
      ownerHostId: "remote-1",
      workspace: { id: "ws", path: "/tmp/ws" },
      tasks: [],
      now,
    }).blocker.code,
    "remote_host_unsupported",
  );
});
