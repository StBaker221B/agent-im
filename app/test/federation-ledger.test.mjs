import test from "node:test";
import assert from "node:assert/strict";
import { createIdentity, publicIdentity, sealEvent } from "../../engine/src/decentralized/crypto.mjs";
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

test("org ledger host records carry only validated systemMatrixId values", () => {
  const alice = createIdentity("user", { name: "alice" });
  const hostA = createIdentity("host", { name: "host-a" });
  const bob = createIdentity("user", { name: "bob" });
  const hostB = createIdentity("host", { name: "host-b" });
  const carol = createIdentity("user", { name: "carol" });
  const hostC = createIdentity("host", { name: "host-c" });
  const hostJoin = createIdentity("host", { name: "host-join" });
  const hostBadJoin = createIdentity("host", { name: "host-bad-join" });
  const genesis = createOrgGenesis(alice, { name: "Lan Org" });
  let state = reduceOrg([genesis]);

  const bindValid = createBindHostEvent(alice, state, hostA, {
    endpoint: "http://192.168.1.10:8790",
    matrixServerName: "node-a.agentim.lan",
    systemMatrixId: "@agentim-system-node-a:node-a.agentim.lan",
  });
  state = reduceOrg([genesis, bindValid]);
  assert.equal(state.hosts[hostA.id].systemMatrixId, "@agentim-system-node-a:node-a.agentim.lan");
  assert.equal(
    publicOrgState(state).hosts.find((host) => host.hostId === hostA.id).systemMatrixId,
    "@agentim-system-node-a:node-a.agentim.lan",
  );

  const bindWrongDomain = createBindHostEvent(alice, state, hostB, {
    endpoint: "http://192.168.1.20:8790",
    matrixServerName: "node-b.agentim.lan",
    systemMatrixId: "@agentim-system-node-b:node-other.agentim.lan",
  });
  let next = reduceOrg([genesis, bindValid, bindWrongDomain]);
  assert.equal(next.hosts[hostB.id].systemMatrixId, undefined);

  const bindNonReserved = createBindHostEvent(alice, next, hostC, {
    endpoint: "http://192.168.1.30:8790",
    matrixServerName: "node-c.agentim.lan",
    systemMatrixId: "@notifications:node-c.agentim.lan",
  });
  next = reduceOrg([genesis, bindValid, bindWrongDomain, bindNonReserved]);
  assert.equal(next.hosts[hostC.id].systemMatrixId, undefined);

  const invite = createInviteEvent(alice, next, publicIdentity(bob));
  let joined = reduceOrg([genesis, bindValid, bindWrongDomain, bindNonReserved, invite]);
  const joinValid = createJoinEvent(bob, joined, {
    inviteId: invite.id,
    host: hostJoin,
    endpoint: "http://192.168.1.21:8790",
    matrixServerName: "node-join.agentim.lan",
    systemMatrixId: "@agentim-system-node-join:node-join.agentim.lan",
  });
  joined = reduceOrg([genesis, bindValid, bindWrongDomain, bindNonReserved, invite, joinValid]);
  assert.equal(joined.hosts[hostJoin.id].systemMatrixId, "@agentim-system-node-join:node-join.agentim.lan");

  const invite2 = createInviteEvent(alice, joined, publicIdentity(carol));
  let joinedBad = reduceOrg([
    genesis,
    bindValid,
    bindWrongDomain,
    bindNonReserved,
    invite,
    joinValid,
    invite2,
  ]);
  const joinBad = createJoinEvent(carol, joinedBad, {
    inviteId: invite2.id,
    host: hostBadJoin,
    endpoint: "http://192.168.1.31:8790",
    matrixServerName: "node-bad-join.agentim.lan",
    systemMatrixId: "@agentim-system-node-c:node-bad-join.agentim.lan:extra",
  });
  joinedBad = reduceOrg([
    genesis,
    bindValid,
    bindWrongDomain,
    bindNonReserved,
    invite,
    joinValid,
    invite2,
    joinBad,
  ]);
  assert.equal(joinedBad.hosts[hostBadJoin.id].systemMatrixId, undefined);

  // A legacy/hand-built signed host event can still carry invalid metadata;
  // the reducer drops it and reports the rejection for audit.
  const hostAudit = createIdentity("host", { name: "host-audit" });
  const baseState = state;
  const validAuditEvent = createBindHostEvent(alice, baseState, hostAudit, {
    endpoint: "http://192.168.1.40:8790",
    hostName: "host-audit",
    matrixServerName: "node-audit.agentim.lan",
    systemMatrixId: "@agentim-system-audit:node-audit.agentim.lan",
  });
  const forgedEvent = sealEvent(
    alice,
    {
      orgId: baseState.orgId,
      type: "org.host.bind",
      epoch: baseState.epoch ?? 0,
      lamport: Number(baseState.lamport ?? 0) + 1,
      parents: baseState.heads ?? [],
      data: {
        ...validAuditEvent.data,
        host: {
          ...validAuditEvent.data.host,
          systemMatrixId: "@agentim-system-audit:node-other.agentim.lan",
        },
      },
    },
    { ts: Date.now() },
  );
  const rejectedLedger = [];
  const audited = reduceOrg([genesis, bindValid, forgedEvent], {
    onHostSystemMatrixRejected: (entry) => rejectedLedger.push(entry),
  });
  assert.equal(audited.hosts[hostAudit.id].systemMatrixId, undefined);
  assert.deepEqual(rejectedLedger, [
    {
      hostId: hostAudit.id,
      systemMatrixId: "@agentim-system-audit:node-other.agentim.lan",
      reason: "domain_mismatch",
    },
  ]);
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
