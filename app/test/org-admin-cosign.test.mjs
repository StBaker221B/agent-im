import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createIdentity, publicIdentity } from "../../engine/src/decentralized/crypto.mjs";

async function startHost(name, master) {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-admin-cosign-"));
  const host = new DecentralizedHost({ dataDir: dir, name, master });
  const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
  return { host, dir, endpoint };
}

test("org admin changes require peer co-signature once there are two admins", async (t) => {
  const alice = createIdentity("user", { name: "Alice" });
  const bob = createIdentity("user", { name: "Bob" });
  const a = await startHost("Alice Host", alice);
  const b = await startHost("Bob Host", bob);
  t.after(async () => {
    await Promise.all([a.host.close(), b.host.close()]);
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });
  });

  const orgId = a.host.createOrganization("Acme");
  const invite = a.host.createInvite(orgId, bob, { code: "123456" });
  await b.host.joinOrganization({
    orgId,
    inviteId: invite.inviteId,
    code: "123456",
    endpoint: a.endpoint,
  });
  await b.host.syncWithPeer(a.endpoint);

  // Single admin: promoting a second admin finalizes immediately.
  const promoted = await a.host.initiateAdminChange(
    orgId,
    [publicIdentity(alice), publicIdentity(bob)],
    "add Bob",
  );
  assert.equal(promoted.pending, false);
  assert.equal(Object.keys(a.host.orgState(orgId).admins).length, 2);
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(Object.keys(b.host.orgState(orgId).admins).length, 2);

  // Demoting Bob now needs both admins: Alice's request stays pending and is
  // delivered to Bob's host for approval.
  const requested = await a.host.initiateAdminChange(orgId, [publicIdentity(alice)], "remove Bob");
  assert.equal(requested.pending, true);
  assert.equal(requested.threshold, 2);
  assert.equal(Object.keys(a.host.orgState(orgId).admins).length, 2);
  const pendingBob = b.host.listPendingAdminChanges(orgId);
  assert.equal(pendingBob.length, 1);
  assert.equal(pendingBob[0].requestId, requested.request.requestId);
  assert.equal(pendingBob[0].canApprove, true);

  // Bob approves; both hosts finalize the same multi-signature event.
  const approved = await b.host.approveAdminChange(orgId, requested.request.requestId);
  assert.equal(approved.finalized, true);
  assert.deepEqual(Object.keys(b.host.orgState(orgId).admins), [alice.id]);
  assert.deepEqual(Object.keys(a.host.orgState(orgId).admins), [alice.id]);
  assert.equal(a.host.listPendingAdminChanges(orgId).length, 0);
  assert.equal(b.host.listPendingAdminChanges(orgId).length, 0);

  // Reject flow: promote Bob again (immediate), then Alice proposes demoting
  // Bob and Bob rejects; the pending change is cleared on both sides.
  const promotedAgain = await a.host.initiateAdminChange(
    orgId,
    [publicIdentity(alice), publicIdentity(bob)],
    "re-add Bob",
  );
  assert.equal(promotedAgain.pending, false);
  await b.host.syncWithPeer(a.endpoint);
  const second = await a.host.initiateAdminChange(orgId, [publicIdentity(alice)], "remove Bob again");
  assert.equal(second.pending, true);
  assert.equal(b.host.listPendingAdminChanges(orgId).length, 1);
  const rejected = await b.host.rejectAdminChange(orgId, second.request.requestId);
  assert.equal(rejected.ok, true);
  assert.equal(b.host.listPendingAdminChanges(orgId).length, 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(a.host.listPendingAdminChanges(orgId).length, 0);
  assert.equal(Object.keys(a.host.orgState(orgId).admins).length, 2);
});
