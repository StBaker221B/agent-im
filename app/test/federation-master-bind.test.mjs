import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";

async function call(base, path, { method = "GET", body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("a second host sharing the same master binds into the org via the product API", async (t) => {
  const alice = createIdentity("user", { name: "Alice" });
  const dirA = mkdtempSync(join(tmpdir(), "agentim-master-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "agentim-master-b-"));
  const hostA = new DecentralizedHost({ dataDir: dirA, name: "Host A", master: alice });
  const endpointA = await hostA.listen({ port: 0, bind: "127.0.0.1" });
  t.after(async () => {
    await hostA.close().catch(() => {});
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });
  const orgId = hostA.createOrganization("Shared Org");

  // Simulate scripts/clone-master-identity.mjs: copy only the master identity's
  // org event ledger into host B before it starts; host B generates its own
  // host keypair (never copy host.json).
  const stateA = JSON.parse(readFileSync(join(dirA, "decentralized", "state.json"), "utf8"));
  mkdirSync(join(dirB, "decentralized"), { recursive: true });
  writeFileSync(
    join(dirB, "decentralized", "state.json"),
    JSON.stringify({ version: 1, orgs: stateA.orgs, rooms: {}, tasks: {}, directory: [], peers: [] }),
  );
  const hostB = new DecentralizedHost({ dataDir: dirB, name: "Host B", master: hostA.master });
  const endpointB = await hostB.listen({ port: 0, bind: "127.0.0.1" });
  t.after(() => hostB.close().catch(() => {}));
  assert.equal(hostB.masterId, hostA.masterId, "both hosts share the master identity");
  assert.notEqual(hostB.hostId, hostA.hostId, "hosts keep separate host keys");

  const before = await call(endpointB, `/api/dec/orgs/${orgId}`);
  assert.equal(before.status, 200);
  assert.deepEqual(
    before.data.state.hosts.map((host) => host.hostId),
    [hostA.hostId],
  );
  assert.equal(before.data.state.hosts[0].status, "active");

  const bind = await call(endpointB, `/api/dec/orgs/${orgId}/hosts/bind`, {
    method: "POST",
    body: { endpoint: endpointB },
  });
  assert.equal(bind.status, 200, JSON.stringify(bind.data));
  const hosts = bind.data.state.hosts;
  assert.equal(hosts.length, 2);
  const boundB = hosts.find((host) => host.hostId === hostB.hostId);
  assert.ok(boundB, "host B is bound in the org ledger");
  assert.equal(boundB.masterId, alice.id);
  assert.equal(hosts.filter((host) => host.status === "active").length, 2);
  void endpointA;
});
