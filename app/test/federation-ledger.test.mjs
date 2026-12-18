import test from "node:test";
import assert from "node:assert/strict";
import { createIdentity, publicIdentity } from "../../engine/src/decentralized/crypto.mjs";
import {
  createBindHostEvent,
  createInviteEvent,
  createJoinEvent,
  createMemberUpdateEvent,
  createOrgEvent,
  createOrgGenesis,
  publicOrgState,
  reduceOrg,
} from "../../engine/src/decentralized/org-ledger.mjs";

const CA_A = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
const CA_B = "-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----\n";

test("org ledger host bind/join carry Matrix federation metadata", () => {
  const alice = createIdentity("user", { name: "alice" });
  const hostA = createIdentity("host", { name: "host-a" });
  const bob = createIdentity("user", { name: "bob" });
  const hostB = createIdentity("host", { name: "host-b" });

  const genesis = createOrgGenesis(alice, { name: "Lan Org" });
  let state = reduceOrg([genesis]);
  const bind = createBindHostEvent(alice, state, hostA, {
    endpoint: "http://192.168.1.10:8790",
    hostName: "host-a",
    matrixServerName: "Node-A.AgentIM.LAN",
    matrixPort: 8448,
    matrixCaCert: CA_A,
    masterMatrixId: "@alice:node-a.agentim.lan",
  });
  state = reduceOrg([genesis, bind]);
  assert.equal(state.hosts[hostA.id].matrixServerName, "node-a.agentim.lan");
  assert.equal(state.hosts[hostA.id].matrixPort, 8448);
  assert.equal(state.hosts[hostA.id].matrixCaCert, CA_A.trim());
  assert.equal(state.hosts[hostA.id].masterMatrixId, "@alice:node-a.agentim.lan");
  assert.equal(
    publicOrgState(state).hosts.find((h) => h.hostId === hostA.id).matrixServerName,
    "node-a.agentim.lan",
  );

  const invite = createInviteEvent(alice, state, publicIdentity(bob));
  state = reduceOrg([genesis, bind, invite]);
  const join = createJoinEvent(bob, state, {
    inviteId: invite.id,
    host: hostB,
    endpoint: "http://192.168.1.20:8790",
    hostName: "host-b",
    matrixServerName: "node-b.agentim.lan",
    matrixPort: 8448,
    matrixCaCert: CA_B,
    masterMatrixId: "@bob:node-b.agentim.lan",
  });
  state = reduceOrg([genesis, bind, invite, join]);
  assert.equal(state.hosts[hostB.id].matrixServerName, "node-b.agentim.lan");
  assert.equal(state.hosts[hostB.id].matrixCaCert, CA_B.trim());
  assert.equal(state.hosts[hostB.id].masterMatrixId, "@bob:node-b.agentim.lan");
});

test("invalid Matrix metadata is dropped from host records", () => {
  const alice = createIdentity("user", { name: "alice" });
  const hostA = createIdentity("host", { name: "host-a" });
  const genesis = createOrgGenesis(alice, { name: "Org" });
  let state = reduceOrg([genesis]);
  const bind = createBindHostEvent(alice, state, hostA, {
    endpoint: "http://192.168.1.10:8790",
    matrixServerName: "bad name!",
    matrixPort: -1,
    matrixCaCert: "not a cert",
    masterMatrixId: "not-a-matrix-id",
  });
  state = reduceOrg([genesis, bind]);
  const host = state.hosts[hostA.id];
  assert.equal(host.matrixServerName, undefined);
  assert.equal(host.matrixPort, undefined);
  assert.equal(host.matrixCaCert, undefined);
  assert.equal(host.masterMatrixId, undefined);
});

test("member profile update event updates name/displayName for self only", () => {
  const alice = createIdentity("user", { name: "alice" });
  const hostA = createIdentity("host", { name: "host-a" });
  const bob = createIdentity("user", { name: "bob" });
  const hostB = createIdentity("host", { name: "host-b" });
  const genesis = createOrgGenesis(alice, { name: "Org" });
  let state = reduceOrg([genesis]);
  const bind = createBindHostEvent(alice, state, hostA, { endpoint: "http://192.168.1.10:8790" });
  state = reduceOrg([genesis, bind]);
  const invite = createInviteEvent(alice, state, publicIdentity(bob));
  state = reduceOrg([genesis, bind, invite]);
  const join = createJoinEvent(bob, state, {
    inviteId: invite.id,
    host: hostB,
    endpoint: "http://192.168.1.20:8790",
    name: "bob",
  });
  state = reduceOrg([genesis, bind, invite, join]);

  const update = createMemberUpdateEvent(bob, state, { displayName: "Bob Builder", name: "bobby" });
  const after = reduceOrg([genesis, bind, invite, join, update]);
  const publicMember = publicOrgState(after).members.find((m) => m.id === bob.id);
  assert.equal(publicMember.displayName, "Bob Builder");
  assert.equal(publicMember.name, "bobby");

  const forged = createOrgEvent(alice, state, "org.member.update", {
    memberId: bob.id,
    displayName: "Hacked",
  });
  const forgedState = reduceOrg([genesis, bind, invite, join, update, forged]);
  assert.equal(forgedState.rejected.length, 1);
  assert.match(forgedState.rejected[0].error, /own profile/);
  assert.equal(forgedState.members[bob.id].displayName, "Bob Builder");
});
