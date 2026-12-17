import test from "node:test";
import assert from "node:assert/strict";
import {
  createIdentity,
  publicIdentity,
  sealEvent,
  sealMultisigEvent,
  verifyEvent,
  verifyMultisigEvent,
  eventDigest,
} from "../../engine/src/decentralized/crypto.mjs";
import {
  createAdminSetEvent,
  createBindHostEvent,
  createHostCert,
  createInviteEvent,
  createJoinEvent,
  createOrgGenesis,
  createPolicyEvent,
  createTeamEvent,
  publicOrgState,
  reduceOrg,
  verifyHostCert,
} from "../../engine/src/decentralized/org-ledger.mjs";
import {
  createRoomDissolveEvent,
  createRoomGenesis,
  createRoomInviteEvent,
  createRoomJoinEvent,
  createRoomMessageEditEvent,
  createRoomMessageEvent,
  createRoomMessageRedactEvent,
  createRoomReactionEvent,
  createRoomReceiptEvent,
  createRoomRemoveEvent,
  createRoomSettingsEvent,
  publicRoomState,
  reduceRoom,
} from "../../engine/src/decentralized/room-log.mjs";
import {
  createTaskAssignEvent,
  createTaskAuthorityTransferEvent,
  createTaskCancelEvent,
  createTaskClaimEvent,
  createTaskCompleteEvent,
  createTaskCreatedEvent,
  createTaskDecomposeEvent,
  createTaskReleaseEvent,
  createTaskRenewEvent,
  createTaskUpdateEvent,
  createTaskVerifiedEvent,
  publicTaskState,
  reduceTasks,
  taskEligibility,
} from "../../engine/src/decentralized/task-ledger.mjs";
import {
  DirectoryStore,
  acceptsAgentCard,
  signDirectorySnapshot,
  verifyDirectorySnapshot,
} from "../../engine/src/decentralized/directory.mjs";

test("decentralized crypto: signed events and tamper detection", () => {
  const alice = createIdentity("user", { name: "Alice" });
  const bob = createIdentity("user", { name: "Bob" });
  const event = sealEvent(alice, { type: "test.event", data: { b: 1, a: 2 } }, { ts: 100 });
  assert.equal(verifyEvent(event, alice.publicKey), true);
  assert.equal(verifyEvent(event, bob.publicKey), false);
  assert.equal(verifyEvent({ ...event, data: { a: 2, b: 99 } }, alice.publicKey), false);
  assert.equal(eventDigest(event), event.id);

  const multi = sealMultisigEvent([alice, bob], { type: "test.multi", data: { ok: true } }, { ts: 200 });
  const signers = verifyMultisigEvent(multi, { [alice.id]: alice.publicKey, [bob.id]: bob.publicKey });
  assert.deepEqual(signers, [alice.id, bob.id]);
  assert.equal(verifyMultisigEvent(multi, { [alice.id]: alice.publicKey }), null);
});

function setupOrg() {
  const founder = createIdentity("user", { name: "Founder" });
  const alice = createIdentity("user", { name: "Alice" });
  const hostA = createIdentity("host", { name: "Alice Laptop" });
  const hostA2 = createIdentity("host", { name: "Alice Desktop" });
  const genesis = createOrgGenesis(founder, { name: "Acme", ts: 1000 });
  const initial = reduceOrg([genesis]);
  return { founder, alice, hostA, hostA2, genesis, initial };
}

test("org ledger: create org, invite, join, host bind, teams and quorum admin changes", () => {
  const { founder, alice, hostA, hostA2, genesis } = setupOrg();
  let events = [genesis];
  let state = reduceOrg(events);
  assert.equal(state.orgId, genesis.id);
  assert.equal(state.epoch, 0);
  assert.ok(state.admins[founder.id]);
  assert.ok(state.members[founder.id]);
  assert.equal(verifyHostCert(createHostCert(founder, hostA), founder.publicKey), true);

  const invite = createInviteEvent(founder, state, alice, { expiresAt: 99999, ts: 1100 });
  events = [...events, invite];
  state = reduceOrg(events);
  assert.equal(state.invites[invite.id].inviteeId, alice.id);

  const join = createJoinEvent(alice, state, {
    inviteId: invite.id,
    host: hostA,
    endpoint: "http://10.0.0.11:8790",
    hostName: "Alice Laptop",
    ts: 1200,
  });
  events = [...events, join];
  state = reduceOrg(events);
  assert.equal(state.members[alice.id].status, "active");
  assert.equal(state.hosts[hostA.id].masterId, alice.id);
  assert.equal(state.invites[invite.id].used, true);
  assert.equal(state.rejected.length, 0);

  const bindSecond = createBindHostEvent(alice, state, hostA2, {
    endpoint: "http://10.0.0.12:8790",
    ts: 1300,
  });
  events = [...events, bindSecond];
  state = reduceOrg(events);
  assert.equal(state.hosts[hostA2.id].masterId, alice.id);
  assert.equal(state.members[alice.id].hosts.length, 2);

  const team = createTeamEvent(
    founder,
    state,
    "org.team.create",
    { teamId: "core", name: "Core" },
    { ts: 1400 },
  );
  const addToTeam = createTeamEvent(
    founder,
    state,
    "org.team.member.add",
    { teamId: "core", memberId: alice.id },
    { ts: 1450 },
  );
  const policy = createPolicyEvent(founder, state, { registration: "invite", maxAgents: 20 }, { ts: 1460 });
  events = [...events, team, addToTeam, policy];
  state = reduceOrg(events);
  assert.deepEqual(state.teams.core.members, [alice.id]);
  assert.equal(state.policy.maxAgents, 20);

  const members = [publicIdentity(founder), publicIdentity(alice)];
  const grantCoAdmin = createAdminSetEvent([founder], state, members, { reason: "add Alice", ts: 1500 });
  events = [...events, grantCoAdmin];
  state = reduceOrg(events);
  assert.equal(state.epoch, 1);
  assert.equal(Object.keys(state.admins).length, 2);
  assert.throws(
    () => createAdminSetEvent([founder], state, [publicIdentity(founder)], { ts: 1600 }),
    /needs 2/,
  );
  const removeFounder = createAdminSetEvent([founder, alice], state, [publicIdentity(alice)], {
    reason: "handoff",
    ts: 1700,
  });
  events = [...events, removeFounder];
  state = reduceOrg(events);
  assert.equal(state.epoch, 2);
  assert.deepEqual(Object.keys(state.admins), [alice.id]);
  assert.equal(publicOrgState(state).members.length, 2);
});

test("org ledger: rejects forged, expired, replayed and unauthorized events", () => {
  const { founder, alice, hostA, genesis } = setupOrg();
  const state0 = reduceOrg([genesis]);
  const forged = sealEvent(alice, {
    orgId: state0.orgId,
    type: "org.invite",
    epoch: 0,
    lamport: 2,
    parents: state0.heads,
    data: {
      invitee: publicIdentity(createIdentity("user", { name: "Mallory" })),
      expiresAt: 999999,
    },
  });
  let state = reduceOrg([genesis, forged]);
  assert.equal(state.rejected.length, 1);
  assert.match(state.rejected[0].error, /not an active member|only an admin/);

  const invite = createInviteEvent(founder, state, alice, { expiresAt: 2000, ts: 1000 });
  state = reduceOrg([genesis, invite]);
  const join = createJoinEvent(alice, state, { inviteId: invite.id, host: hostA, ts: 3000 });
  state = reduceOrg([genesis, invite, join]);
  assert.equal(state.members[alice.id], undefined);
  assert.ok(state.rejected.some((item) => /expired/.test(item.error)));

  const invite2 = createInviteEvent(founder, state, alice, { expiresAt: 9000, ts: 4000 });
  state = reduceOrg([genesis, invite, invite2]);
  const join2 = createJoinEvent(alice, state, { inviteId: invite2.id, host: hostA, ts: 4100 });
  state = reduceOrg([genesis, invite, invite2, join2]);
  const replay = sealEvent(alice, {
    orgId: state.orgId,
    type: "org.member.join",
    epoch: 0,
    lamport: 99,
    parents: state.heads,
    data: join2.data,
  });
  state = reduceOrg([genesis, invite, invite2, join2, replay]);
  assert.ok(state.rejected.some((item) => /invite already used|already active/.test(item.error)));
  assert.throws(
    () => createJoinEvent(alice, state, { inviteId: invite2.id, host: hostA, ts: 5000 }),
    /already used/,
  );
});

test("room log: genesis, messages, edits, reactions, receipts, membership and dissolve", () => {
  const alice = createIdentity("user", { name: "Alice" });
  const bob = createIdentity("user", { name: "Bob" });
  const carol = createIdentity("user", { name: "Carol" });
  const agent = createIdentity("agent", { name: "Reviewer" });
  const genesis = createRoomGenesis(alice, {
    name: "Release room",
    kind: "group",
    tenantId: "org-1",
    members: [bob, agent],
    settings: { invitePolicy: "members" },
    ts: 100,
  });
  let events = [genesis];
  let state = reduceRoom(events);
  assert.equal(state.roomId, genesis.id);
  assert.equal(state.ownerId, alice.id);
  assert.equal(Object.values(state.members).filter((m) => m.status === "active").length, 3);

  const msg1 = createRoomMessageEvent(alice, state, { text: "hello @bob", mentions: [bob.id] }, { ts: 110 });
  const msg2 = createRoomMessageEvent(bob, state, { text: "hi Alice", replyTo: msg1.id }, { ts: 120 });
  const react = createRoomReactionEvent(bob, state, msg1.id, "👍", { ts: 130 });
  const receipt = createRoomReceiptEvent(bob, state, { kind: "read", upToEventId: msg2.id, ts: 140 });
  const edit = createRoomMessageEditEvent(alice, state, msg1.id, "hello @bob (edited)", { ts: 150 });
  const redact = createRoomMessageRedactEvent(alice, state, msg2.id, { reason: "typo", ts: 160 });
  events = [...events, msg1, msg2, react, receipt, edit, redact];
  state = reduceRoom(events);
  assert.equal(state.rejected.length, 0);
  assert.equal(state.messages.length, 2);
  const first = state.messages.find((m) => m.id === msg1.id);
  assert.equal(first.text, "hello @bob (edited)");
  assert.equal(first.edited, true);
  assert.equal(first.reactions[bob.id], "👍");
  const second = state.messages.find((m) => m.id === msg2.id);
  assert.equal(second.redacted, true);
  assert.equal(second.text, "");
  assert.equal(state.receipts[bob.id].read.upToEventId, msg2.id);

  const inviteCarol = createRoomInviteEvent(alice, state, carol, { ts: 170 });
  events.push(inviteCarol);
  state = reduceRoom(events);
  assert.equal(state.members[carol.id].status, "invited");
  const joinCarol = createRoomJoinEvent(carol, state, { ts: 180 });
  events.push(joinCarol);
  state = reduceRoom(events);
  assert.equal(state.members[carol.id].status, "active");
  const removeBob = createRoomRemoveEvent(alice, state, bob.id, { ts: 190 });
  events.push(removeBob);
  state = reduceRoom(events);
  assert.equal(state.members[bob.id].status, "removed");
  assert.equal(state.settings.admins.includes(bob.id), false);

  const lateByBob = createRoomMessageEvent(bob, state, { text: "should be rejected" }, { ts: 200 });
  events.push(lateByBob);
  state = reduceRoom(events);
  assert.ok(state.rejected.some((item) => item.id === lateByBob.id));

  const settings = createRoomSettingsEvent(alice, state, { topic: "release", leader: bob.id }, { ts: 210 });
  events.push(settings);
  state = reduceRoom(events);
  assert.equal(state.settings.topic, "release");

  const dissolve = createRoomDissolveEvent(alice, state, { reason: "done", ts: 220 });
  events.push(dissolve);
  state = reduceRoom(events);
  assert.equal(state.dissolved, true);
  const afterDissolve = createRoomMessageEvent(alice, state, { text: "after" }, { ts: 230 });
  state = reduceRoom([...events, afterDissolve]);
  assert.ok(state.rejected.some((item) => item.id === afterDissolve.id));
  assert.equal(publicRoomState(state).dissolved, true);
});

test("room log: out-of-order events stay pending until parents arrive", () => {
  const alice = createIdentity("user", { name: "Alice" });
  const genesis = createRoomGenesis(alice, { name: "P", ts: 10 });
  const state0 = reduceRoom([genesis]);
  const msg1 = createRoomMessageEvent(alice, state0, { text: "one" }, { ts: 11 });
  const state1 = reduceRoom([genesis, msg1]);
  const msg2 = createRoomMessageEvent(alice, state1, { text: "two" }, { ts: 12, parents: [msg1.id] });
  const partial = reduceRoom([genesis, msg2]);
  assert.equal(partial.pending.includes(msg2.id), true);
  const full = reduceRoom([genesis, msg1, msg2]);
  assert.equal(full.pending.length, 0);
  assert.equal(full.messages.length, 2);
});

test("task ledger: liquid org DAG, decomposition, dependencies, claim/lease and verification", () => {
  const alice = createIdentity("user", { name: "Alice" });
  const hostA = createIdentity("host", { name: "A" });
  const hostB = createIdentity("host", { name: "B" });
  const agent1 = createIdentity("agent", { name: "Worker 1" });
  const agent2 = createIdentity("agent", { name: "Worker 2" });
  const roomGenesis = createRoomGenesis(alice, { name: "Sprint", tenantId: "org", ts: 10 });
  const roomId = roomGenesis.id;
  const hostKeys = { [hostA.id]: hostA.publicKey, [hostB.id]: hostB.publicKey };
  let events = [];

  const parent = createTaskCreatedEvent(
    hostA,
    roomId,
    {
      title: "Ship release",
      kind: "group",
      acceptance: { text: "all children verified", requireArtifact: true },
      createdBy: alice.id,
    },
    { ts: 100, state: { lamport: 0, heads: [] } },
  );
  events.push(parent);
  let state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[parent.id].kind, "group");
  assert.equal(state.tasks[parent.id].status, "pending");
  assert.equal(taskEligibility(state, parent.id).ready, false);

  const decomp = createTaskDecomposeEvent(
    hostA,
    state,
    parent.id,
    [
      { title: "Write code", owner: agent1.id },
      { title: "Write tests", owner: agent1.id, dependsOn: [] },
      { title: "Verify", kind: "verify", acceptance: { text: "tests pass", requireArtifact: true } },
    ],
    { ts: 110 },
  );
  events.push(decomp);
  state = reduceTasks(roomId, events, { hostKeys });
  const children = Object.values(state.tasks).filter((task) => task.parentId === parent.id);
  assert.equal(children.length, 3);
  assert.equal(children[0].depth, 1);
  assert.equal(children[2].kind, "verify");
  const [child1, child2, verifyChild] = children;

  // Claim requires pending + eligibility.
  const claim1 = createTaskClaimEvent(hostA, state, child1.id, {
    agentId: agent1.id,
    leaseUntil: 5000,
    ts: 120,
  });
  events.push(claim1);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[child1.id].status, "active");
  assert.equal(state.tasks[child1.id].claim.agentId, agent1.id);
  assert.equal(state.tasks[child1.id].claim.epoch, 1);

  const release = createTaskReleaseEvent(hostA, state, child1.id, {
    agentId: agent1.id,
    reason: "pause",
    ts: 130,
  });
  events.push(release);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[child1.id].status, "pending");
  assert.equal(state.tasks[child1.id].claim, null);

  const reclaim = createTaskClaimEvent(hostA, state, child1.id, {
    agentId: agent1.id,
    leaseUntil: 6000,
    ts: 140,
  });
  events.push(reclaim);
  state = reduceTasks(roomId, events, { hostKeys });
  const renew = createTaskRenewEvent(hostA, state, child1.id, {
    agentId: agent1.id,
    leaseUntil: 9000,
    ts: 150,
  });
  events.push(renew);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[child1.id].claim.leaseUntil, 9000);

  // Parent cannot complete while children are unfinished.
  const badComplete = createTaskCompleteEvent(hostA, state, parent.id, { summary: "too early", ts: 160 });
  events.push(badComplete);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.ok(state.rejected.some((item) => item.id === badComplete.id));

  const done1 = createTaskCompleteEvent(hostA, state, child1.id, { summary: "code done", ts: 170 });
  events.push(done1);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[child1.id].status, "done");

  // Cross-host assignment: authority moves to agent2's home host B.
  const assign2 = createTaskAssignEvent(hostA, state, child2.id, {
    agentId: agent2.id,
    homeHost: hostB.id,
    ts: 180,
  });
  events.push(assign2);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[child2.id].authorityHost, hostB.id);
  assert.equal(state.tasks[child2.id].owner, agent2.id);
  // Old authority event is rejected after transfer.
  const staleClaim = sealEvent(
    hostA,
    {
      roomId,
      authorityHost: hostA.id,
      type: "task.claimed",
      lamport: state.lamport + 1,
      parents: state.heads,
      data: { taskId: child2.id, agentId: agent2.id, leaseUntil: 7000 },
    },
    { ts: 190 },
  );
  events.push(staleClaim);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.ok(state.rejected.some((item) => item.id === staleClaim.id));
  const claimByB = createTaskClaimEvent(hostB, state, child2.id, {
    agentId: agent2.id,
    leaseUntil: 8000,
    ts: 200,
  });
  const completeByB = createTaskCompleteEvent(
    hostB,
    { ...state, lamport: state.lamport + 1, heads: [claimByB.id], tasks: state.tasks },
    child2.id,
    {
      summary: "tests done",
      ts: 210,
    },
  );
  events.push(claimByB, completeByB);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[child2.id].status, "done", JSON.stringify(state.rejected));

  // Verify task: non-claimable, verified passed -> done.
  assert.equal(
    taskEligibility(state, verifyChild.id).blockers.some((b) => b.code === "kind"),
    true,
  );
  const verified = createTaskVerifiedEvent(hostA, state, verifyChild.id, {
    passed: true,
    evidence: [{ kind: "report", ref: "artifact-1" }],
    verifier: alice.id,
    ts: 220,
  });
  events.push(verified);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[verifyChild.id].status, "done");
  assert.equal(state.tasks[verifyChild.id].verification.passed, true);

  const completeParent = createTaskCompleteEvent(hostA, state, parent.id, {
    summary: "release shipped",
    artifacts: [{ id: "artifact-1" }],
    ts: 230,
  });
  events.push(completeParent);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[parent.id].status, "done", JSON.stringify(state.rejected));
  assert.equal(publicTaskState(state).tasks.find((task) => task.id === parent.id).status, "done");

  // Dependency blocks readiness until upstream is done; cancel releases.
  const a = createTaskCreatedEvent(
    hostA,
    roomId,
    { title: "A" },
    { ts: 300, state: { lamport: 0, heads: [] } },
  );
  events.push(a);
  reduceTasks(roomId, events, { hostKeys });
  const b = createTaskCreatedEvent(
    hostA,
    roomId,
    { title: "B", dependsOn: [a.id] },
    { ts: 310, state: { lamport: 1, heads: [a.id] } },
  );
  events.push(b);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(taskEligibility(state, b.id).ready, false);
  assert.ok(taskEligibility(state, b.id).blockers.some((block) => block.code === "dependencies"));
  const cancelA = createTaskCancelEvent(hostA, state, a.id, { reason: "not needed", ts: 320 });
  events.push(cancelA);
  state = reduceTasks(roomId, events, { hostKeys });
  assert.equal(state.tasks[a.id].status, "cancelled");
  assert.equal(taskEligibility(state, b.id).ready, false);
});

test("task ledger: authority transfer event fences the old host", () => {
  const alice = createIdentity("user", { name: "Alice" });
  const hostA = createIdentity("host", { name: "A" });
  const hostB = createIdentity("host", { name: "B" });
  const roomId = createRoomGenesis(alice, { name: "R" }).id;
  const hostKeys = { [hostA.id]: hostA.publicKey, [hostB.id]: hostB.publicKey };
  const created = createTaskCreatedEvent(
    hostA,
    roomId,
    { title: "T" },
    { ts: 10, state: { lamport: 0, heads: [] } },
  );
  let state = reduceTasks(roomId, [created], { hostKeys });
  const transfer = createTaskAuthorityTransferEvent(hostA, state, created.id, hostB.id, { ts: 20 });
  state = reduceTasks(roomId, [created, transfer], { hostKeys });
  assert.equal(state.tasks[created.id].authorityHost, hostB.id);
  assert.equal(state.tasks[created.id].authorityEpoch, 1);
  const updateByOld = createTaskUpdateEvent(
    hostA,
    {
      ...state,
      tasks: { ...state.tasks, [created.id]: { ...state.tasks[created.id], authorityHost: hostA.id } },
    },
    created.id,
    { title: "hijack" },
    { ts: 30 },
  );
  state = reduceTasks(roomId, [created, transfer, updateByOld], { hostKeys });
  assert.ok(state.rejected.some((item) => item.id === updateByOld.id));
});

test("directory: signed host snapshots sync public/team agents, hide private ones and reject stale/wrong keys", () => {
  const founder = createIdentity("user", { name: "Founder" });
  const masterB = createIdentity("user", { name: "Bob" });
  const hostB = createIdentity("host", { name: "B" });
  const genesis = createOrgGenesis(founder, { name: "Org", ts: 1 });
  let state = reduceOrg([genesis]);
  const invite = createInviteEvent(founder, state, masterB, { expiresAt: 99999, ts: 2 });
  state = reduceOrg([genesis, invite]);
  const join = createJoinEvent(masterB, state, {
    inviteId: invite.id,
    host: hostB,
    endpoint: "http://b:8790",
    ts: 3,
  });
  state = reduceOrg([genesis, invite, join]);
  const orgId = state.orgId;

  const snapshot = signDirectorySnapshot(hostB, {
    orgId,
    masterId: masterB.id,
    endpoint: "http://b:8790",
    name: "B",
    seq: 1,
    updatedAt: 100,
    agents: [
      {
        agentId: "agent_public",
        name: "Helper",
        displayName: "Helper",
        ownerId: masterB.id,
        visibility: "public",
        capabilities: ["review"],
        access: { callers: "tenant", approval: "none", rateLimitPerMinute: 5 },
      },
      {
        agentId: "agent_team",
        name: "Core Helper",
        visibility: "team",
        teams: ["core"],
      },
      { agentId: "agent_private", name: "Secret", visibility: "private" },
    ],
  });
  assert.equal(verifyDirectorySnapshot(snapshot, hostB.publicKey), true);
  assert.equal(snapshot.agents.length, 2, "private agent must not be serialized");

  const directory = new DirectoryStore({ orgId });
  const applied = directory.applySnapshot(snapshot, { hostPublicKey: hostB.publicKey, orgState: state });
  assert.equal(applied.ok, true);
  assert.equal(directory.findAgent("agent_public", { orgId })?.name, "Helper");
  assert.equal(directory.findAgent("agent_private", { orgId }), null);
  assert.equal(directory.findAgent("agent_team", { orgId, teams: ["core"] })?.agentId, "agent_team");
  assert.equal(directory.findAgent("agent_team", { orgId, teams: ["other"] }), null);
  assert.equal(acceptsAgentCard({ visibility: "public", access: { callers: "tenant" } }, { orgId }), true);

  const stale = signDirectorySnapshot(hostB, { ...snapshot, seq: 1, updatedAt: 50, agents: [] });
  const staleResult = directory.applySnapshot(stale, { hostPublicKey: hostB.publicKey, orgState: state });
  assert.equal(staleResult.ok, false);
  assert.match(staleResult.error, /stale/);

  const wrongKey = signDirectorySnapshot(createIdentity("host"), { orgId, masterId: masterB.id, agents: [] });
  assert.equal(
    directory.applySnapshot(wrongKey, { hostPublicKey: hostB.publicKey, orgState: state }).ok,
    false,
  );

  // Updating the snapshot replaces that host's cards.
  const updated = signDirectorySnapshot(hostB, {
    orgId,
    masterId: masterB.id,
    seq: 2,
    updatedAt: 200,
    agents: [],
  });
  assert.equal(
    directory.applySnapshot(updated, { hostPublicKey: hostB.publicKey, orgState: state }).ok,
    true,
  );
  assert.equal(directory.agents({ orgId }).length, 0);
});
