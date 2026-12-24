import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubInviteStore } from "../hub-invites.mjs";

test("hub invites: one-time create/verify/accept/revoke/expiry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-hub-inv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const store = new HubInviteStore({ dataDir: dir, now: () => now });
  const inv = store.create({ orgId: "org-1", orgName: "Org", endpoint: "http://edge:8790", ttlMs: 120000 });
  assert.ok(inv.inviteId.startsWith("hbi_"));
  assert.ok(inv.code);
  assert.equal(JSON.stringify(store.list()).includes(inv.code), false);
  assert.equal(store.verify({ inviteId: inv.inviteId, code: "wrong", orgId: "org-1" }).ok, false);
  assert.equal(store.verify({ inviteId: inv.inviteId, code: inv.code, orgId: "other" }).ok, false);
  assert.equal(
    store.accept({ inviteId: inv.inviteId, code: inv.code, orgId: "org-1", hubId: "hub-1" }).ok,
    true,
  );
  assert.equal(store.verify({ inviteId: inv.inviteId, code: inv.code, orgId: "org-1" }).code, "invite_used");
  const inv2 = store.create({ orgId: "org-1", ttlMs: 60000 });
  assert.equal(store.revoke(inv2.inviteId).revokedAt, 1000);
  assert.equal(
    store.verify({ inviteId: inv2.inviteId, code: inv2.code, orgId: "org-1" }).code,
    "invite_revoked",
  );
  const inv3 = store.create({ orgId: "org-1", ttlMs: 60000 });
  now += 70000;
  assert.equal(
    store.verify({ inviteId: inv3.inviteId, code: inv3.code, orgId: "org-1" }).code,
    "invite_expired",
  );
});
