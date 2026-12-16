import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planLeaseExpiry,
  planLeaseRelease,
  planLeaseRenew,
  planTerminalClaimRelease,
} from "../task-wiring.mjs";

const now = 10_000;
const base = {
  id: "t1",
  status: "active",
  claim: {
    agentId: "a1",
    claimedAt: "2026-12-14T00:00:00.000Z",
    leaseUntil: now + 1000,
    workspaceId: "ws",
    mode: "rw",
    epoch: 2,
  },
};

test("planLeaseRenew extends the claimant's lease only", () => {
  const renewed = planLeaseRenew({ task: base, agentId: "a1", claimEpoch: 2, now });
  assert.ok(renewed.patch.claim.leaseUntil > now);
  assert.equal(renewed.patch.claim.epoch, 2);
  assert.equal(planLeaseRenew({ task: base, agentId: "a1", claimEpoch: 1, now }).error.status, 409);
  assert.equal(planLeaseRenew({ task: base, agentId: "a2", claimEpoch: 2, now }).error.status, 403);
  const expired = { ...base, claim: { ...base.claim, leaseUntil: now - 1 } };
  assert.equal(planLeaseRenew({ task: expired, agentId: "a1", claimEpoch: 2, now }).error.status, 409);
});

test("planLeaseRelease clears the claimant's lease and is idempotent", () => {
  const released = planLeaseRelease({ task: base, agentId: "a1", claimEpoch: 2 });
  assert.equal(released.patch.claim, null);
  assert.equal(released.patch.assignee, null);
  assert.equal(planLeaseRelease({ task: base, agentId: "a1", claimEpoch: 1 }).error.status, 409);
  const clear = planLeaseRelease({ task: { id: "t2", status: "pending", claim: null }, agentId: "a1" });
  assert.equal(clear.patch.claim, null);
});

test("planLeaseExpiry requeues active work and preserves other statuses", () => {
  const expired = { ...base, claim: { ...base.claim, leaseUntil: now - 1 } };
  const active = planLeaseExpiry({ task: expired, now });
  assert.equal(active.patch.status, "pending");
  assert.equal(active.patch.needsAttention, true);
  assert.equal(active.patch.claim, null);

  const awaiting = planLeaseExpiry({ task: { ...expired, status: "awaiting" }, now });
  assert.equal(awaiting.patch.status, undefined);
  assert.equal(awaiting.patch.claim, null);

  const blocked = planLeaseExpiry({ task: { ...expired, status: "blocked" }, now });
  assert.equal(blocked.patch.status, undefined);
  assert.equal(blocked.patch.claim, null);

  assert.equal(planLeaseExpiry({ task: base, now }), null);
});

test("planLeaseExpiry leaves terminal tasks untouched", () => {
  const expired = { ...base, claim: { ...base.claim, leaseUntil: now - 1 } };
  assert.equal(planLeaseExpiry({ task: { ...expired, status: "done" }, now }), null);
  assert.equal(planLeaseExpiry({ task: { ...expired, status: "cancelled" }, now }), null);
});

test("planTerminalClaimRelease clears a live claim only", () => {
  assert.deepEqual(planTerminalClaimRelease(base), { claim: null, assignee: null });
  assert.deepEqual(planTerminalClaimRelease({ id: "x", claim: null }), {});
});
