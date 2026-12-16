import test from "node:test";
import assert from "node:assert/strict";
import { budgetStatus } from "../budget.mjs";

test("agent budget wins before room budget and zero means unlimited", () => {
  assert.equal(budgetStatus({ agentSpent: 1, agentCap: 0, roomSpent: 99, roomCap: 0 }), null);
  assert.deepEqual(budgetStatus({ agentSpent: 2, agentCap: 2, roomSpent: 0, roomCap: 10 }), {
    exceeded: true,
    spent: 2,
    cap: 2,
    scope: "agent",
  });
  assert.deepEqual(budgetStatus({ agentSpent: 0, agentCap: 10, roomSpent: 3, roomCap: 3 }), {
    exceeded: true,
    spent: 3,
    cap: 3,
    scope: "room",
  });
  assert.equal(budgetStatus({ agentSpent: 1, agentCap: 10, roomSpent: 1, roomCap: 10 }), null);
});
