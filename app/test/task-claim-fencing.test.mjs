import { test } from "node:test";
import assert from "node:assert/strict";
import { planClaimSubmit } from "../task-wiring.mjs";

const now = Date.now();
const active = {
  id: "t1",
  status: "active",
  claim: {
    agentId: "@a:hs",
    claimedAt: new Date(now - 1000).toISOString(),
    leaseUntil: now + 60_000,
    workspaceId: "ws",
    mode: "rw",
    epoch: 2,
  },
};

test("the live epoch is accepted", () => {
  assert.deepEqual(planClaimSubmit({ task: active, agentId: "@a:hs", claimEpoch: 2 }), {
    ok: true,
  });
});

test("a stale epoch or another agent is rejected", () => {
  assert.equal(planClaimSubmit({ task: active, agentId: "@a:hs", claimEpoch: 1 }).stale, true);
  assert.equal(planClaimSubmit({ task: active, agentId: "@b:hs", claimEpoch: 2 }).stale, true);
});

test("a missing claim is stale only when the turn carries an epoch", () => {
  assert.equal(
    planClaimSubmit({ task: { id: "t2", status: "active", claim: null }, agentId: "@a:hs", claimEpoch: 1 })
      .stale,
    true,
  );
  assert.deepEqual(planClaimSubmit({ task: { id: "t2", status: "active", claim: null }, agentId: "@a:hs" }), {
    ok: true,
  });
});

test("an expired lease is stale even with the matching epoch", () => {
  const expired = {
    ...active,
    claim: { ...active.claim, leaseUntil: now - 1 },
  };
  assert.equal(planClaimSubmit({ task: expired, agentId: "@a:hs", claimEpoch: 2 }).stale, true);
});
