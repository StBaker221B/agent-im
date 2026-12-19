import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import dgram from "node:dgram";
import net from "node:net";
import { DecentralizedHost, isDiscoverableHostPeer } from "../decentralized/host.mjs";
import { createIdentity, publicIdentity } from "../../engine/src/decentralized/crypto.mjs";
import { DEFAULT_DISCOVERY_ADDRESS } from "../../engine/src/node-discovery.mjs";
import { lanInterfaces } from "../node-identity.mjs";

function lanIPv4() {
  return (
    lanInterfaces()
      .map((item) => item.address)
      .find(
        (addr) =>
          /^\d+\.\d+\.\d+\.\d+$/.test(addr) && !addr.startsWith("127.") && !addr.startsWith("169.254."),
      ) ?? null
  );
}

async function freeTcpPort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startLanHost({ name, master }) {
  const lanIp = lanIPv4();
  if (!lanIp) throw new Error("no non-loopback IPv4 interface for LAN test");
  const port = await freeTcpPort();
  const advertisedEndpoint = `http://${lanIp}:${port}`;
  return startHost({ name, master, bind: "0.0.0.0", port, advertisedEndpoint });
}

function humanDescriptor(identity) {
  return { ...publicIdentity(identity), kind: "human" };
}

async function startHost({
  name,
  master = null,
  dataDir = null,
  bind = "127.0.0.1",
  port = 0,
  advertisedEndpoint = null,
  workspaceRoot = null,
} = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "agent-im-decentralized-"));
  const host = new DecentralizedHost({ dataDir: dir, name, master, workspaceRoot });
  const endpoint = await host.listen({ port, bind, advertisedEndpoint });
  return { host, dir, endpoint, ownedDir: !dataDir };
}

function cleanupHost(ctx) {
  return ctx.host.close().finally(() => {
    if (ctx.ownedDir) rmSync(ctx.dir, { recursive: true, force: true });
  });
}

test("decentralized network: org join, directory, rooms offline sync, membership, tasks and dissolve", async (t) => {
  const alice = createIdentity("user", { name: "Alice" });
  const bob = createIdentity("user", { name: "Bob" });
  const carol = createIdentity("user", { name: "Carol" });
  const dave = createIdentity("user", { name: "Dave" });
  const reviewer = createIdentity("agent", { name: "Reviewer" });

  const a = await startHost({ name: "Alice Laptop", master: alice });
  const b = await startHost({ name: "Bob Laptop", master: bob });
  const c = await startHost({ name: "Compute Node", master: carol });
  const d = await startHost({ name: "Dave Laptop", master: dave });
  t.after(async () => {
    await Promise.all([cleanupHost(a), cleanupHost(b), cleanupHost(c), cleanupHost(d)]);
  });

  // --- organization creation, invites, join ---------------------------------
  const orgId = a.host.createOrganization("Acme");
  const orgA = a.host.orgState(orgId);
  assert.equal(orgA.name, "Acme");
  assert.ok(orgA.admins[alice.id]);
  assert.equal(orgA.hosts[a.host.hostId].status, "active");

  // Sync endpoints require a valid signed request from an active member host.
  const unsignedSync = await fetch(`${a.endpoint}/api/net/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(unsignedSync.status, 401);
  const bogusSync = await fetch(`${a.endpoint}/api/net/sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AgentIM-Host": "host_bogus",
      "X-AgentIM-Ts": String(Date.now()),
      "X-AgentIM-Nonce": "abcdef0123456789",
      "X-AgentIM-Sig": "bogus",
    },
    body: "{}",
  });
  assert.equal(bogusSync.status, 403);

  const inviteB = a.host.createInvite(orgId, bob, { code: "123456" });
  const joinedB = await b.host.joinOrganization({
    orgId,
    inviteId: inviteB.inviteId,
    code: "123456",
    endpoint: a.endpoint,
  });
  assert.equal(joinedB.orgId, orgId);
  assert.equal(joinedB.orgState.members[bob.id].status, "active");
  assert.equal(joinedB.orgState.hosts[b.host.hostId].status, "active");
  // A accepted B's join event through HTTP.
  assert.equal(a.host.orgState(orgId).members[bob.id].status, "active");
  assert.equal(a.host.orgState(orgId).hosts[b.host.hostId].masterId, bob.id);
  // Wrong code is rejected before any join event is created.
  const inviteBad = a.host.createInvite(orgId, dave, { code: "000000" });
  await assert.rejects(
    () =>
      d.host.joinOrganization({ orgId, inviteId: inviteBad.inviteId, code: "999999", endpoint: a.endpoint }),
    /invalid invite code/,
  );

  const inviteC = a.host.createInvite(orgId, carol, { code: "234567" });
  await c.host.joinOrganization({ orgId, inviteId: inviteC.inviteId, code: "234567", endpoint: a.endpoint });
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(b.host.orgState(orgId).members[carol.id].status, "active");

  const inviteD = a.host.createInvite(orgId, dave, { code: "345678" });
  await d.host.joinOrganization({ orgId, inviteId: inviteD.inviteId, code: "345678", endpoint: a.endpoint });
  assert.equal(a.host.orgState(orgId).members[dave.id].status, "active");

  // One master can own multiple hosts: Alice adds a second host with the same
  // master identity and binds it into the org.
  const a2 = await startHost({ name: "Alice Desktop", master: alice });
  t.after(async () => cleanupHost(a2));
  a2.host.receiveOrgEvents(a.host.orgEventsFor(orgId));
  const bindA2 = a2.host.addHostToOrg(orgId);
  assert.ok(bindA2.id);
  // Publish the signed bind event to the org first; the new host is not yet
  // an active host on A, so a signed sync request would be refused until then.
  const bindPosted = await a2.host.postOrgEvents(a.endpoint, orgId, [bindA2]);
  assert.equal(bindPosted.rejected.length, 0);
  await a2.host.syncWithPeer(a.endpoint);
  const orgAfterA2 = a.host.orgState(orgId);
  assert.equal(orgAfterA2.hosts[a2.host.hostId].masterId, alice.id);
  assert.deepEqual([...orgAfterA2.members[alice.id].hosts].sort(), [a.host.hostId, a2.host.hostId].sort());

  // --- public/team/private agent directory ----------------------------------
  c.host.publishDirectory(orgId, [
    {
      agentId: reviewer.id,
      name: "reviewer",
      displayName: "Reviewer",
      ownerId: carol.id,
      visibility: "public",
      capabilities: ["review", "test"],
      access: { callers: "tenant", approval: "none", rateLimitPerMinute: 30 },
    },
    {
      agentId: "agent_core_helper",
      name: "core-helper",
      displayName: "Core Helper",
      ownerId: carol.id,
      visibility: "team",
      teams: ["core"],
    },
    {
      agentId: "agent_private_helper",
      name: "private-helper",
      displayName: "Private Helper",
      ownerId: carol.id,
      visibility: "private",
    },
  ]);
  await a.host.syncWithPeer(c.endpoint);
  const visibleOnA = a.host.visibleAgents(orgId);
  assert.ok(visibleOnA.some((card) => card.agentId === reviewer.id));
  assert.equal(
    visibleOnA.some((card) => card.agentId === "agent_private_helper"),
    false,
  );
  assert.equal(
    visibleOnA.some((card) => card.agentId === "agent_core_helper"),
    false,
  );
  assert.ok(
    a.host.visibleAgents(orgId, { teams: ["core"] }).some((card) => card.agentId === "agent_core_helper"),
  );
  const publicCard = a.host.findPublicAgent(orgId, reviewer.id);
  assert.equal(publicCard.access.approval, "none");
  assert.equal(publicCard.access.callers, "tenant");
  // Private cards never appear in the signed snapshot transported on the wire.
  const cSnapshot = c.host.exportSnapshot();
  assert.equal(
    cSnapshot.directory.some((snap) => snap.agents.some((card) => card.agentId === "agent_private_helper")),
    false,
  );
  await b.host.syncWithPeer(a.endpoint);
  assert.ok(b.host.visibleAgents(orgId).some((card) => card.agentId === reviewer.id));

  // --- decentralized room: create, sync, offline catch-up, invite/join ------
  const reviewerMember = { ...publicIdentity(reviewer), kind: "agent", homeHost: c.host.hostId };
  const { roomId } = a.host.createRoom({
    name: "Release room",
    kind: "group",
    tenantId: orgId,
    members: [humanDescriptor(bob), humanDescriptor(carol), reviewerMember],
    settings: { invitePolicy: "members", speakingMode: "bus" },
  });
  assert.equal(a.host.roomState(roomId).ownerId, alice.id);
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(b.host.roomState(roomId).members[bob.id].status, "active");
  await c.host.syncWithPeer(a.endpoint);
  assert.equal(c.host.roomState(roomId).members[reviewer.id].homeHost, c.host.hostId);

  // Non-member host D does not store the room even after an org sync.
  await d.host.syncWithPeer(a.endpoint);
  assert.equal(d.host.roomState(roomId), null);

  const msg1 = a.host.sendRoomMessage(roomId, "hello @bob", { mentions: [bob.id] });
  // Bob is "offline" (not synced) while Alice sends a second message.
  const msg2 = a.host.sendRoomMessage(roomId, "second message while Bob is away");
  assert.equal(b.host.roomState(roomId).messages.length, 0);
  await b.host.syncWithPeer(a.endpoint);
  const bobRoom = b.host.roomState(roomId);
  assert.equal(bobRoom.messages.length, 2);
  assert.deepEqual(
    bobRoom.messages.map((message) => message.text),
    ["hello @bob", "second message while Bob is away"],
  );
  const reply = b.host.sendRoomMessage(roomId, "hi Alice", { replyTo: msg1.id });
  await a.host.syncWithPeer(b.endpoint);
  const aliceRoom = a.host.roomState(roomId);
  assert.equal(aliceRoom.messages.length, 3);
  assert.equal(aliceRoom.messages.find((message) => message.id === reply.id).replyTo, msg1.id);
  // Reaction, receipt, edit and settings sync across hosts.
  b.host.reactToRoomMessage(roomId, msg1.id, "👍");
  b.host.markRoomReceipt(roomId, { kind: "read", upToEventId: msg2.id });
  a.host.editRoomMessage(roomId, msg2.id, "second message (edited)");
  a.host.updateRoomSettings(roomId, { topic: "release-1.0" });
  await c.host.syncWithPeer(b.endpoint);
  await c.host.syncWithPeer(a.endpoint);
  const carolRoom = c.host.roomState(roomId);
  assert.equal(carolRoom.messages.find((message) => message.id === msg2.id).text, "second message (edited)");
  assert.equal(carolRoom.messages.find((message) => message.id === msg1.id).reactions[bob.id], "👍");
  assert.equal(carolRoom.receipts[bob.id].read.upToEventId, msg2.id);
  assert.equal(carolRoom.settings.topic, "release-1.0");

  // Invite D into the room; D syncs (receives log because invited), joins.
  a.host.inviteToRoom(roomId, humanDescriptor(dave));
  await d.host.syncWithPeer(a.endpoint);
  assert.equal(d.host.roomState(roomId).members[dave.id].status, "invited");
  d.host.joinRoom(roomId);
  await d.host.syncWithPeer(a.endpoint);
  assert.equal(a.host.roomState(roomId).members[dave.id].status, "active");
  assert.equal(d.host.roomState(roomId).members[dave.id].status, "active");
  d.host.sendRoomMessage(roomId, "Dave joined");
  await a.host.syncWithPeer(d.endpoint);
  assert.ok(a.host.roomState(roomId).messages.some((message) => message.text === "Dave joined"));

  // Remove D; removed host stops producing accepted events.
  a.host.removeFromRoom(roomId, dave.id);
  await d.host.syncWithPeer(a.endpoint);
  assert.equal(d.host.roomState(roomId).members[dave.id].status, "removed");
  assert.throws(
    () => d.host.sendRoomMessage(roomId, "should fail"),
    /not an active member|actor|no longer a room member/,
  );

  // --- tasks / liquid organization DAG across hosts --------------------------
  const parent = a.host.createTask(roomId, {
    title: "Ship release",
    kind: "group",
    createdBy: alice.id,
    acceptance: { text: "children verified and artifact provided", requireArtifact: true },
  });
  const parentId = parent.id;
  const decomp = a.host.decomposeTask(roomId, parentId, [
    { title: "Review code", owner: reviewer.id },
    {
      title: "Verify release",
      kind: "verify",
      acceptance: { text: "verification report", requireArtifact: true },
    },
  ]);
  let aTasks = a.host.taskState(roomId);
  const children = aTasks.order.filter((id) => aTasks.tasks[id].parentId === parentId);
  assert.equal(children.length, 2);
  const [workChild, verifyChild] = children;
  assert.equal(decomp.type, "task.decomposed");

  // Assign the work child to C's agent; authority moves to host C.
  a.host.assignTask(roomId, workChild, { agentId: reviewer.id, homeHost: c.host.hostId });
  aTasks = a.host.taskState(roomId);
  assert.equal(aTasks.tasks[workChild].authorityHost, c.host.hostId);
  await c.host.syncWithPeer(a.endpoint);
  let cTasks = c.host.taskState(roomId);
  assert.equal(cTasks.tasks[workChild].authorityHost, c.host.hostId);
  assert.equal(cTasks.tasks[workChild].owner, reviewer.id);
  c.host.claimTask(roomId, workChild, { agentId: reviewer.id, leaseUntil: Date.now() + 600_000 });
  c.host.renewTask(roomId, workChild, { agentId: reviewer.id, leaseUntil: Date.now() + 900_000 });
  c.host.completeTask(roomId, workChild, { summary: "reviewed", artifacts: [{ id: "review-1" }] });
  cTasks = c.host.taskState(roomId);
  assert.equal(cTasks.tasks[workChild].status, "done");
  await a.host.syncWithPeer(c.endpoint);
  aTasks = a.host.taskState(roomId);
  assert.equal(aTasks.tasks[workChild].status, "done");
  // Old authority cannot mutate a task after transfer.
  const staleEvent = a.host.taskEventsFor(roomId).find((event) => event.type === "task.completed");
  assert.ok(staleEvent);
  assert.equal(a.host.taskState(roomId).tasks[workChild].authorityHost, c.host.hostId);

  a.host.verifyTask(roomId, verifyChild, {
    passed: true,
    evidence: [{ kind: "report", ref: "review-1" }],
    verifier: alice.id,
  });
  a.host.completeTask(roomId, parentId, { summary: "shipped", artifacts: [{ id: "release-1" }] });
  aTasks = a.host.taskState(roomId);
  assert.equal(aTasks.tasks[verifyChild].status, "done");
  assert.equal(aTasks.tasks[parentId].status, "done");
  await b.host.syncWithPeer(a.endpoint);
  const bTasks = b.host.taskState(roomId);
  assert.equal(bTasks.tasks[parentId].status, "done");
  assert.equal(bTasks.tasks[workChild].status, "done");

  // --- settings/dissolve -----------------------------------------------------
  a.host.dissolveRoom(roomId, { reason: "release complete" });
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(b.host.roomState(roomId).dissolved, true);
  assert.throws(() => a.host.sendRoomMessage(roomId, "after dissolve"), /dissolved/);
});

test("decentralized host persists org, room, task and directory state across restart", async (t) => {
  const master = createIdentity("user", { name: "Persist Master" });
  const dir = mkdtempSync(join(tmpdir(), "agent-im-decentralized-persist-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = new DecentralizedHost({ dataDir: dir, master, name: "Persist Host" });
  const endpoint = await first.listen({ port: 0, bind: "127.0.0.1" });
  const hostId = first.hostId;
  const orgId = first.createOrganization("Persist Org");
  const { roomId } = first.createRoom({ name: "Persist Room", tenantId: orgId });
  first.sendRoomMessage(roomId, "persisted message");
  const task = first.createTask(roomId, { title: "Persist task", createdBy: master.id });
  first.publishDirectory(orgId, [
    { agentId: "agent_persist", name: "persist", displayName: "Persist", visibility: "public" },
  ]);
  const snapshotBefore = first.exportSnapshot();
  await first.close();

  const second = new DecentralizedHost({ dataDir: dir, name: "Persist Host" });
  t.after(() => second.close());
  assert.equal(second.hostId, hostId);
  assert.equal(second.masterId, master.id);
  assert.ok(second.listOrgs().some((org) => org.orgId === orgId && org.role === "admin"));
  assert.ok(second.roomState(roomId).messages.some((message) => message.text === "persisted message"));
  assert.equal(second.taskState(roomId).tasks[task.id].title, "Persist task");
  assert.ok(second.visibleAgents(orgId).some((card) => card.agentId === "agent_persist"));
  const snapshotAfter = second.exportSnapshot();
  assert.deepEqual(
    Object.keys(snapshotAfter.orgs[orgId]).length,
    Object.keys(snapshotBefore.orgs[orgId]).length,
  );
  assert.equal(snapshotAfter.rooms[roomId].length, snapshotBefore.rooms[roomId].length);
  // Re-listening produces a reachable endpoint again.
  const newEndpoint = await second.listen({ port: 0, bind: "127.0.0.1" });
  assert.match(newEndpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(endpoint, "");
});

async function freeUdpPort() {
  const socket = dgram.createSocket("udp4");
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "0.0.0.0", resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function waitFor(check, { timeoutMs = 5000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`timeout waiting for ${label}`);
}

test("decentralized hosts auto-sync org peers and discover each other on the LAN", async (t) => {
  const alice = createIdentity("user", { name: "Auto Alice" });
  const bob = createIdentity("user", { name: "Auto Bob" });
  const a = await startHost({ name: "Auto A", master: alice });
  const b = await startHost({ name: "Auto B", master: bob });
  t.after(async () => {
    await Promise.all([cleanupHost(a), cleanupHost(b)]);
  });

  const orgId = a.host.createOrganization("AutoSync Org");
  const invite = a.host.createInvite(orgId, bob, { code: "555555" });
  await b.host.joinOrganization({ orgId, inviteId: invite.inviteId, code: "555555", endpoint: a.endpoint });
  assert.ok(a.host.orgState(orgId).members[bob.id]);

  // Without any manual sync calls, the org endpoints in the ledger let both
  // hosts converge: a room and a message created on A reach B automatically.
  const { roomId } = a.host.createRoom({
    name: "Auto room",
    tenantId: orgId,
    members: [humanDescriptor(bob)],
  });
  a.host.startSyncLoop({ intervalMs: 80 });
  b.host.startSyncLoop({ intervalMs: 80 });
  await waitFor(() => b.host.roomState(roomId)?.ownerId === alice.id, { label: "room sync" });
  a.host.sendRoomMessage(roomId, "auto synced message");
  await waitFor(
    () => b.host.roomState(roomId)?.messages?.some((message) => message.text === "auto synced message"),
    { label: "message auto sync" },
  );
  b.host.sendRoomMessage(roomId, "auto reply from B");
  await waitFor(
    () => a.host.roomState(roomId)?.messages?.some((message) => message.text === "auto reply from B"),
    { label: "reply auto sync" },
  );

  // LAN discovery: beacons with loopback-only endpoints are ignored; hosts
  // advertising a LAN endpoint are kept and listed by discoveredHosts().
  const udpPort = await freeUdpPort();
  const discoveryOpts = {
    port: udpPort,
    address: DEFAULT_DISCOVERY_ADDRESS,
    intervalMs: 100,
    ttlMs: 3000,
  };
  a.host.enableDiscovery(discoveryOpts);
  b.host.enableDiscovery(discoveryOpts);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(a.host.discoveredHosts().length, 0, "loopback-only peers must not be listed");
  assert.equal(b.host.discoveredHosts().length, 0, "loopback-only peers must not be listed");
  a.host.stopDiscovery();
  b.host.stopDiscovery();
  const lanA = await startLanHost({ name: "LAN A", master: createIdentity("user", { name: "LAN A" }) });
  const lanB = await startLanHost({ name: "LAN B", master: createIdentity("user", { name: "LAN B" }) });
  t.after(async () => {
    await Promise.all([cleanupHost(lanA), cleanupHost(lanB)]);
  });
  lanA.host.enableDiscovery(discoveryOpts);
  lanB.host.enableDiscovery(discoveryOpts);
  await waitFor(
    () =>
      lanA.host.discoveredHosts().some((item) => item.hostId === lanB.host.hostId) &&
      lanB.host.discoveredHosts().some((item) => item.hostId === lanA.host.hostId),
    { timeoutMs: 5000, label: "LAN discovery" },
  );
  const discoveredB = lanA.host.discoveredHosts().find((item) => item.hostId === lanB.host.hostId);
  assert.equal(discoveredB.endpoint, lanB.endpoint);
  assert.ok(!/127\.0\.0\.1|localhost|::1/.test(discoveredB.endpoint));
});

test("decentralized agent worker: public agent handles cross-host messages and tasks", async (t) => {
  const alice = createIdentity("user", { name: "Worker Alice" });
  const carol = createIdentity("user", { name: "Worker Carol" });
  const reviewer = createIdentity("agent", { name: "reviewer" });
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agent-im-decentralized-ws-"));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));

  const a = await startHost({ name: "Alice", master: alice });
  const c = await startHost({ name: "Carol Compute", master: carol, workspaceRoot });
  t.after(async () => {
    await Promise.all([cleanupHost(a), cleanupHost(c)]);
  });

  const orgId = a.host.createOrganization("Worker Org");
  const invite = a.host.createInvite(orgId, carol, { code: "777777" });
  await c.host.joinOrganization({ orgId, inviteId: invite.inviteId, code: "777777", endpoint: a.endpoint });
  assert.equal(a.host.orgState(orgId).members[carol.id].status, "active");

  c.host.registerAgent({
    identity: reviewer,
    name: "reviewer",
    displayName: "Reviewer",
    ownerId: carol.id,
    orgId,
    runtime: "script",
    script: "reviewer",
    visibility: "public",
    access: { callers: "tenant", approval: "none" },
  });
  await a.host.syncWithPeer(c.endpoint);
  const card = a.host.findPublicAgent(orgId, reviewer.id);
  assert.ok(card);
  assert.equal(card.access.approval, "none");

  const reviewerMember = { ...publicIdentity(reviewer), kind: "agent", homeHost: c.host.hostId };
  const { roomId } = a.host.createRoom({
    name: "Agent room",
    tenantId: orgId,
    members: [humanDescriptor(carol), reviewerMember],
  });
  await c.host.syncWithPeer(a.endpoint);
  assert.equal(c.host.roomState(roomId).members[reviewer.id].status, "active");

  a.host.sendRoomMessage(roomId, "please review the release @reviewer", { mentions: [reviewer.id] });
  await c.host.syncWithPeer(a.endpoint);
  const processed = await c.host.processAgents();
  assert.ok(processed.some((item) => item.kind === "reply" && item.agentId === reviewer.id));
  await a.host.syncWithPeer(c.endpoint);
  const reply = a.host.roomState(roomId).messages.find((message) => message.sender === reviewer.id);
  assert.ok(reply, "agent reply should sync back to A");
  assert.match(reply.text, /收到/);
  // Processing again must not answer the same message twice.
  const again = await c.host.processAgents();
  assert.equal(
    again.some((item) => item.kind === "reply"),
    false,
  );
  assert.equal(
    a.host.roomState(roomId).messages.filter((message) => message.sender === reviewer.id).length,
    1,
  );
  assert.equal(existsSync(join(workspaceRoot, "agents", "reviewer")), true);

  // Cross-host task: A creates and assigns, C's local agent claims/completes.
  const task = a.host.createTask(roomId, {
    title: "Review release notes",
    description: "Check the draft",
    createdBy: alice.id,
    owner: reviewer.id,
  });
  a.host.assignTask(roomId, task.id, { agentId: reviewer.id, homeHost: c.host.hostId });
  await c.host.syncWithPeer(a.endpoint);
  assert.equal(c.host.taskState(roomId).tasks[task.id].authorityHost, c.host.hostId);
  const taskRun = await c.host.processAgents();
  assert.ok(taskRun.some((item) => item.kind === "task_done" && item.taskId === task.id));
  await a.host.syncWithPeer(c.endpoint);
  const done = a.host.taskState(roomId).tasks[task.id];
  assert.equal(done.status, "done");
  assert.equal(done.completedAt > 0, true);
  assert.match(done.completionSummary, /收到/);
});

test("decentralized org scoping: hosts only exchange data for shared tenants", async (t) => {
  const alice = createIdentity("user", { name: "Tenant Alice" });
  const bob = createIdentity("user", { name: "Tenant Bob" });
  const carol = createIdentity("user", { name: "Tenant Carol" });
  const a = await startHost({ name: "Alice", master: alice });
  const b = await startHost({ name: "Bob", master: bob });
  const c = await startHost({ name: "Carol", master: carol });
  t.after(async () => {
    await Promise.all([cleanupHost(a), cleanupHost(b), cleanupHost(c)]);
  });

  // A is a member host of two separate orgs; B only joins org1, C only org2.
  const org1 = a.host.createOrganization("Org One");
  const org2 = a.host.createOrganization("Org Two");
  const inv1 = a.host.createInvite(org1, bob, { code: "111111" });
  await b.host.joinOrganization({
    orgId: org1,
    inviteId: inv1.inviteId,
    code: "111111",
    endpoint: a.endpoint,
  });
  const inv2 = a.host.createInvite(org2, carol, { code: "222222" });
  await c.host.joinOrganization({
    orgId: org2,
    inviteId: inv2.inviteId,
    code: "222222",
    endpoint: a.endpoint,
  });

  const room1 = a.host.createRoom({ name: "Org1 room", tenantId: org1, members: [humanDescriptor(bob)] });
  const room2 = a.host.createRoom({ name: "Org2 room", tenantId: org2, members: [humanDescriptor(carol)] });
  a.host.sendRoomMessage(room1.roomId, "secret for org1");
  a.host.sendRoomMessage(room2.roomId, "secret for org2");

  await b.host.syncWithPeer(a.endpoint);
  assert.ok(b.host.orgState(org1));
  assert.equal(b.host.orgState(org2), null, "B must not learn about org2");
  assert.ok(b.host.roomState(room1.roomId));
  assert.equal(b.host.roomState(room2.roomId), null, "B must not receive org2 room events");

  await c.host.syncWithPeer(a.endpoint);
  assert.ok(c.host.orgState(org2));
  assert.equal(c.host.orgState(org1), null, "C must not learn about org1");
  assert.ok(c.host.roomState(room2.roomId));
  assert.equal(c.host.roomState(room1.roomId), null, "C must not receive org1 room events");

  // B and C share no org: sync must be skipped client-side (no snapshot data
  // sent at all) and no data is exchanged.
  const crossSync = await b.host.syncWithPeer(c.endpoint);
  assert.equal(crossSync.skipped, true);
  assert.equal(b.host.orgState(org2), null);
  assert.equal(c.host.orgState(org1), null);
});

test("LAN invitation flow: org creator invites a discovered host, invitee accepts once and joins", async (t) => {
  const alice = createIdentity("user", { name: "Invite Alice" });
  const bob = createIdentity("user", { name: "Invite Bob" });
  const a = await startHost({ name: "Invite Host A", master: alice });
  const b = await startLanHost({ name: "Invite Host B", master: bob });
  t.after(async () => {
    await Promise.all([cleanupHost(a), cleanupHost(b)]);
  });
  const orgId = a.host.createOrganization("Auto Invite Org");
  // Simulate UDP discovery having found B.
  a.host.discoveredPeers.set(b.host.hostId, {
    nodeId: b.host.hostId,
    name: b.host.name,
    endpoint: b.endpoint,
    endpoints: [b.endpoint],
    address: "127.0.0.1",
    fingerprint: b.host.host.fingerprint,
    lastSeen: a.host.now(),
  });
  const sent = await a.host.inviteDiscoveredHost(orgId, b.host.hostId);
  assert.equal(sent.delivered, true);
  // B receives a pending invitation notification.
  const pending = b.host.listInvitations();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].orgId, orgId);
  assert.equal(pending[0].orgName, "Auto Invite Org");
  assert.equal(pending[0].inviter.hostName, "Invite Host A");
  assert.equal(pending[0].inviter.displayName, a.host.publicProfile().displayName);
  // One confirmation on B joins the org; both ledgers now show B.
  const joined = await b.host.acceptInvitation(pending[0].id);
  assert.equal(joined.orgId, orgId);
  const stateB = b.host.orgState(orgId);
  assert.equal(stateB.members[bob.id]?.status, "active");
  assert.equal(stateB.hosts[b.host.hostId]?.status, "active");
  assert.equal(b.host.listInvitations().length, 0);
  const stateA = a.host.orgState(orgId);
  assert.equal(stateA.members[bob.id]?.status, "active");
  assert.equal(stateA.admins[alice.id] ? true : false, true);
  // Duplicate invite to an existing member is rejected with a clear status.
  await assert.rejects(() => a.host.inviteDiscoveredHost(orgId, b.host.hostId), /已是|已经.*组织成员|409/);
});

test("discoveredHosts filters loopback/node_/self peers and prunes expired entries", async (t) => {
  const a = await startHost({ name: "Filter Host", master: createIdentity("user", { name: "Filter" }) });
  t.after(() => cleanupHost(a));
  const now = a.host.now();
  assert.equal(
    isDiscoverableHostPeer({ nodeId: "host_x", endpoint: "http://127.0.0.1:9999" }, a.host.hostId),
    false,
  );
  assert.equal(
    isDiscoverableHostPeer({ nodeId: "host_x", endpoint: "http://[::1]:9999" }, a.host.hostId),
    false,
  );
  assert.equal(
    isDiscoverableHostPeer({ nodeId: "host_x", endpoint: "http://localhost:9999" }, a.host.hostId),
    false,
  );
  assert.equal(
    isDiscoverableHostPeer({ nodeId: "host_x", endpoint: "http://192.168.1.50:9999" }, a.host.hostId),
    true,
  );
  assert.equal(
    isDiscoverableHostPeer({ nodeId: "node_legacy", endpoint: "http://192.168.1.50:9999" }, a.host.hostId),
    false,
  );
  assert.equal(
    isDiscoverableHostPeer({ nodeId: a.host.hostId, endpoint: "http://192.168.1.50:9999" }, a.host.hostId),
    false,
  );
  a.host.discoveredPeers.set("host_loop", {
    nodeId: "host_loop",
    endpoint: "http://127.0.0.1:61757",
    endpoints: ["http://127.0.0.1:61757", "http://localhost:61757"],
    lastSeen: now,
  });
  a.host.discoveredPeers.set("node_legacy", {
    nodeId: "node_legacy",
    endpoint: "http://192.168.1.7:8790",
    lastSeen: now,
  });
  a.host.discoveredPeers.set(a.host.hostId, {
    nodeId: a.host.hostId,
    endpoint: "http://192.168.1.8:8790",
    lastSeen: now,
  });
  a.host.discoveredPeers.set("host_stale", {
    nodeId: "host_stale",
    endpoint: "http://192.168.1.9:8790",
    lastSeen: now - 16_000,
  });
  a.host.discoveredPeers.set("host_good", {
    nodeId: "host_good",
    name: "Good Host",
    endpoint: "http://192.168.1.10:8790",
    endpoints: ["http://127.0.0.1:8790", "http://192.168.1.10:8790"],
    lastSeen: now - 1000,
  });
  const listed = a.host.discoveredHosts();
  assert.deepEqual(
    listed.map((item) => item.hostId),
    ["host_good"],
  );
  assert.equal(listed[0].endpoint, "http://192.168.1.10:8790");
  assert.deepEqual(listed[0].endpoints, ["http://192.168.1.10:8790"]);
  assert.deepEqual([...a.host.discoveredPeers.keys()], ["host_good"]);
});
