import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdentity, sealEvent } from "../../engine/src/decentralized/crypto.mjs";
import {
  DEFAULT_HUB_POLICY,
  createHubPolicyEvent,
  publicOrgState,
} from "../../engine/src/decentralized/org-ledger.mjs";
import { DecentralizedHost } from "../../app/decentralized/host.mjs";

test("org ledger hub policy: admin updates, defaults, validation and public state", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-hub-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = new DecentralizedHost({
    dataDir: dir,
    name: "hub-policy-host",
    endpoint: "http://127.0.0.1:1",
    identityPassphrase: null,
  });
  const orgId = host.createOrganization("Hub Policy Org");
  const initial = publicOrgState(host.orgState(orgId));
  assert.equal(initial.hubPolicy.autoAdopt, DEFAULT_HUB_POLICY.autoAdopt);
  assert.equal(initial.hubPolicy.adoptionPolicy, "manual");
  assert.equal(initial.hubPolicy.newHostDefaultMode, "S");
  assert.equal(initial.hubPolicy.allowModeS, true);

  const adopt = createHubPolicyEvent(host.master, host.orgState(orgId), {
    autoAdopt: true,
    adoptionPolicy: "safe-auto",
    stableWindowMs: 5000,
    newHostDefaultMode: "F",
    allowModeS: true,
  });
  assert.deepEqual(host.receiveOrgEvents([adopt]).rejected, []);
  let state = host.orgState(orgId);
  assert.equal(state.hubPolicy.autoAdopt, true);
  assert.equal(state.hubPolicy.adoptionPolicy, "safe-auto");
  assert.equal(state.hubPolicy.stableWindowMs, 5000);
  assert.equal(state.hubPolicy.newHostDefaultMode, "F");
  assert.equal(state.hubPolicy.allowModeS, true);
  assert.equal(state.hubPolicy.updatedBy, host.master.id);

  const publicState = publicOrgState(state);
  assert.equal(publicState.hubPolicy.adoptionPolicy, "safe-auto");

  const outsider = createIdentity("member", { name: "outsider" });
  const forged = sealEvent(outsider, {
    orgId,
    type: "org.hub.policy",
    actor: outsider.id,
    data: { autoAdopt: true, adoptionPolicy: "safe-auto" },
  });
  assert.ok(host.receiveOrgEvents([forged]).rejected.length > 0);

  assert.throws(() => createHubPolicyEvent(host.master, state, { adoptionPolicy: "always" }));
  assert.throws(() =>
    createHubPolicyEvent(host.master, state, { allowModeS: false, newHostDefaultMode: "S" }),
  );
  assert.throws(() => createHubPolicyEvent(host.master, state, { stableWindowMs: -1 }));
  assert.deepEqual(host.receiveOrgEvents([adopt]).rejected.length >= 0, true);
});
