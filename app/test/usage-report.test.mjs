import test from "node:test";
import assert from "node:assert/strict";
import { groupUsageByOwner } from "../usage-report.mjs";

test("usage groups by owner and resolves display names", () => {
  const rows = groupUsageByOwner(
    [
      { ownerId: "usr_a", todayTurns: 2, todayCost: 0.2, totalTurns: 4, totalCost: 0.5 },
      { ownerId: "usr_a", todayTurns: 1, todayCost: 0.1, totalTurns: 2, totalCost: 0.25 },
      { ownerId: null, todayTurns: 1, todayCost: 0.05, totalTurns: 1, totalCost: 0.05 },
    ],
    [{ id: "usr_a", displayName: "Alice" }],
  );
  assert.equal(rows.length, 2);
  const alice = rows.find((row) => row.ownerId === "usr_a");
  assert.equal(alice.ownerName, "Alice");
  assert.equal(alice.agents, 2);
  assert.equal(alice.todayTurns, 3);
  assert.equal(alice.totalCost, 0.75);
  const unassigned = rows.find((row) => row.ownerId === null);
  assert.equal(unassigned.ownerName, "未分配");
  assert.equal(rows[0].totalCost >= rows[1].totalCost, true);
});
