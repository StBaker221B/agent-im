import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecentralizedHost } from "../decentralized/host.mjs";
import {
  createIdentity,
  publicIdentity,
  sealEvent,
  sha256Hex,
  signText,
} from "../../engine/src/decentralized/crypto.mjs";
import {
  createRoomGenesis,
  createRoomJoinEvent,
  createRoomSettingsEvent,
  reduceRoom,
} from "../../engine/src/decentralized/room-log.mjs";

function descriptor(identity) {
  return { ...publicIdentity(identity), kind: "human" };
}

async function startHost({ name, master = null, dataDir = null, apiToken = null, now = undefined } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "agent-im-dec-hardening-"));
  const host = new DecentralizedHost({ dataDir: dir, name, master, apiToken, ...(now ? { now } : {}) });
  const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
  return { host, dir, endpoint, ownedDir: !dataDir };
}

function cleanupHost(ctx) {
  return ctx.host.close().finally(() => {
    if (ctx.ownedDir) rmSync(ctx.dir, { recursive: true, force: true });
  });
}

test("corrupted decentralized state fails closed and preserves the damaged file", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-dec-corrupt-"));
  try {
    const stateDir = join(dir, "decentralized");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "state.json"), "{broken json", "utf8");
    assert.throws(
      () => new DecentralizedHost({ dataDir: dir, name: "Corrupt Host" }),
      /corrupted state file.*preserved at/,
    );
    const preserved = readdirSync(stateDir).filter((name) => name.startsWith("state.json.corrupt-"));
    assert.equal(preserved.length, 1);
    assert.equal(existsSync(join(stateDir, "state.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("open-room join cannot impersonate another member and invitePolicy is validated", () => {
  const alice = createIdentity("user", { name: "Alice" });
  const attacker = createIdentity("user", { name: "Attacker" });
  const victim = createIdentity("user", { name: "Victim" });
  const genesis = createRoomGenesis(alice, {
    name: "Open room",
    kind: "group",
    tenantId: "org_x",
    settings: { invitePolicy: "open" },
  });
  // Attacker signs a join that claims the victim's actor id but carries the
  // attacker's own descriptor (old vulnerability).
  const forged = sealEvent(attacker, {
    type: "room.member.join",
    roomId: genesis.id,
    actor: victim.id,
    parents: [genesis.id],
    data: { member: descriptor(attacker) },
  });
  const bad = reduceRoom([genesis, forged]);
  assert.ok(bad.rejected.some((item) => /must match actor/.test(item.error ?? "")));
  assert.equal(bad.members[victim.id], undefined);

  // Legitimate self-join in an open room still works.
  const okJoin = sealEvent(victim, {
    type: "room.member.join",
    roomId: genesis.id,
    parents: [genesis.id],
    data: { member: descriptor(victim) },
  });
  const good = reduceRoom([genesis, okJoin]);
  assert.equal(good.members[victim.id]?.status, "active");

  // Invalid invitePolicy values are rejected.
  const badPolicy = createRoomSettingsEvent(alice, reduceRoom([genesis]), { invitePolicy: "everyone" });
  const rejected = reduceRoom([genesis, badPolicy]);
  assert.ok(rejected.rejected.some((item) => /invalid invitePolicy/.test(item.error ?? "")));
  // A valid join without matching actor is still rejected by createRoomJoinEvent guard.
  const wrongActor = sealEvent(attacker, {
    type: "room.member.join",
    roomId: genesis.id,
    actor: victim.id,
    parents: [genesis.id],
    data: { member: { ...descriptor(attacker), id: victim.id } },
  });
  assert.ok(reduceRoom([genesis, wrongActor]).rejected.length > 0);
  // Self-join helper matches descriptor id/actor.
  const selfJoin = createRoomJoinEvent(victim, reduceRoom([genesis]), {
    member: descriptor(victim),
  });
  assert.equal(selfJoin.actor, victim.id);
});

test("standalone API token protects product/legacy APIs, export redacts private keys, guest challenge stays public", async (t) => {
  const master = createIdentity("user", { name: "Token Master" });
  const hostCtx = await startHost({ name: "Token Host", master, apiToken: "top-secret-token" });
  t.after(() => cleanupHost(hostCtx));
  const base = hostCtx.endpoint;
  const unauth = await fetch(`${base}/api/dec/bootstrap`);
  assert.equal(unauth.status, 401);
  const legacyUnauth = await fetch(`${base}/api/agents`);
  assert.equal(legacyUnauth.status, 401);
  const auth = await fetch(`${base}/api/dec/bootstrap`, {
    headers: { Authorization: "Bearer top-secret-token" },
  });
  assert.equal(auth.status, 200);
  const guestChallenge = await fetch(`${base}/api/dec/guest/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(guestChallenge.status, 200);
  const exportedRes = await fetch(`${base}/api/dec/export?identities=1`, {
    headers: { Authorization: "Bearer top-secret-token" },
  });
  assert.equal(exportedRes.status, 200);
  const exported = await exportedRes.json();
  assert.equal(exported.identities, undefined);
  assert.equal(JSON.stringify(exported).includes("PRIVATE KEY"), false);
});

test("guest grants can derive user_ id from publicKey (static UI form fix)", async (t) => {
  const master = createIdentity("user", { name: "Guest Master" });
  const hostCtx = await startHost({ name: "Guest Host", master });
  t.after(() => cleanupHost(hostCtx));
  const guest = createIdentity("user", { name: "Guest User" });
  const grant = hostCtx.host.grantGuest({
    publicKey: guest.publicKey,
    displayName: "Guest",
  });
  assert.equal(grant.userId, guest.id);
  assert.equal("scope" in grant, false, "guest grants no longer store scope");
  assert.throws(
    () => hostCtx.host.grantGuest({ publicKey: guest.publicKey, scope: { orgIds: ["org_x"] } }),
    /scope is not supported/,
    "non-empty scope is rejected",
  );
});

test("removed org host's published agents are pruned from directory", async (t) => {
  const alice = createIdentity("user", { name: "Alice" });
  const carol = createIdentity("user", { name: "Carol" });
  const a = await startHost({ name: "Alice Host", master: alice });
  const c = await startHost({ name: "Carol Host", master: carol });
  t.after(async () => {
    await Promise.all([cleanupHost(a), cleanupHost(c)]);
  });
  const orgId = a.host.createOrganization("Prune Org");
  const invite = a.host.createInvite(orgId, carol, { code: "111111" });
  await c.host.joinOrganization({ orgId, inviteId: invite.inviteId, code: "111111", endpoint: a.endpoint });
  const agent = createIdentity("agent", { name: "Ghost Agent" });
  c.host.registerAgent({
    identity: agent,
    name: "ghost",
    orgId,
    runtime: "script",
    visibility: "public",
  });
  c.host.publishDirectory(orgId, [
    { agentId: agent.id, name: "ghost", displayName: "Ghost", ownerId: carol.id, visibility: "public" },
  ]);
  await a.host.syncWithPeer(c.endpoint);
  assert.ok(a.host.directoryAgents(orgId).some((card) => card.agentId === agent.id));
  a.host.removeHost(orgId, c.host.hostId);
  assert.equal(
    a.host.directoryAgents(orgId).some((card) => card.agentId === agent.id),
    false,
    "removed host snapshot must be pruned",
  );
});

test("removed room host stops receiving post-removal messages; export filters non-members", async (t) => {
  const alice = createIdentity("user", { name: "Alice" });
  const bob = createIdentity("user", { name: "Bob" });
  const a = await startHost({ name: "Alice Host", master: alice });
  const b = await startHost({ name: "Bob Host", master: bob });
  t.after(async () => {
    await Promise.all([cleanupHost(a), cleanupHost(b)]);
  });
  const orgId = a.host.createOrganization("Secret Org");
  const invite = a.host.createInvite(orgId, bob, { code: "222222" });
  await b.host.joinOrganization({ orgId, inviteId: invite.inviteId, code: "222222", endpoint: a.endpoint });
  const { roomId } = a.host.createRoom({
    name: "Secret room",
    tenantId: orgId,
    members: [descriptor(alice), descriptor(bob)],
  });
  a.host.sendRoomMessage(roomId, "before-removal");
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(b.host.roomState(roomId).messages.length, 1);
  a.host.removeFromRoom(roomId, bob.id);
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(b.host.roomState(roomId).members[bob.id].status, "removed");
  a.host.sendRoomMessage(roomId, "post-removal-secret");
  await b.host.syncWithPeer(a.endpoint);
  assert.equal(
    b.host.roomState(roomId).messages.some((message) => message.text === "post-removal-secret"),
    false,
    "removed host must not receive post-removal messages",
  );
  // Unknown (non shared-org) endpoint is skipped client-side and receives nothing.
  const outsider = await startHost({ name: "Outsider Host" });
  t.after(() => cleanupHost(outsider));
  const skipped = await a.host.syncWithPeer(outsider.endpoint);
  assert.equal(skipped.skipped, true);
  // Unsigned invitations are rejected.
  assert.throws(
    () => b.host.receiveInvitation({ orgId: "x", inviteId: "y", inviter: { hostId: "host_x" } }),
    /signed invitation required/,
  );
});

test("standalone tasks default createdBy to master (UI auto-run) and failed runs release claims", async (t) => {
  let clock = 1_800_000_000_000;
  const master = createIdentity("user", { name: "Task Master" });
  const reviewer = createIdentity("agent", { name: "Task Reviewer" });
  const broken = createIdentity("agent", { name: "Broken Agent" });
  const ctx = await startHost({
    name: "Task Host",
    master,
    now: () => clock,
  });
  t.after(() => cleanupHost(ctx));
  const host = ctx.host;
  const orgId = host.createOrganization("Task Org");
  const { roomId } = host.createRoom({
    name: "Task room",
    tenantId: orgId,
    members: [descriptor(master)],
  });
  host.registerAgent({
    identity: reviewer,
    name: "task-reviewer",
    orgId,
    runtime: "script",
    script: "reviewer",
    visibility: "private",
  });
  host.registerAgent({
    identity: broken,
    name: "broken-agent",
    orgId,
    runtime: "unsupported-runtime",
    visibility: "private",
  });
  host.inviteToRoom(roomId, { ...publicIdentity(reviewer), kind: "agent", homeHost: host.hostId });
  host.inviteToRoom(roomId, { ...publicIdentity(broken), kind: "agent", homeHost: host.hostId });
  // Invited local agents auto-join on the next processAgents pass.
  await host.processAgents();
  const goodTask = host.createTask(roomId, { title: "Auto task", owner: reviewer.id });
  assert.equal(host.taskState(roomId).tasks[goodTask.id].createdBy, master.id);
  const goodRun = await host.processAgents();
  assert.ok(goodRun.some((item) => item.kind === "task_done" && item.taskId === goodTask.id));
  assert.equal(host.taskState(roomId).tasks[goodTask.id].status, "done");

  const badTask = host.createTask(roomId, { title: "Broken task", owner: broken.id });
  const firstRun = await host.processAgents();
  assert.ok(firstRun.some((item) => item.kind === "task_error" && item.taskId === badTask.id));
  const afterError = host.taskState(roomId).tasks[badTask.id];
  assert.equal(afterError.claim, null, "failed run must release its claim");
  assert.equal(afterError.status, "pending", "failed run returns to pending for bounded retry");
  // Exhaust bounded retries -> failed.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    clock += 20_000;
    await host.processAgents();
  }
  assert.equal(host.taskState(roomId).tasks[badTask.id].status, "failed");
});

test("signed host requests are rejected on replay after a host restart", async (t) => {
  const dirA = mkdtempSync(join(tmpdir(), "agent-im-replay-a-"));
  const alice = createIdentity("user", { name: "Alice" });
  const bob = createIdentity("user", { name: "Bob" });
  const b = await startHost({ name: "Bob Host", master: bob });
  t.after(() => cleanupHost(b));
  let a = await startHost({ name: "Alice Host", master: alice, dataDir: dirA });
  let a2 = null;
  try {
    const orgId = a.host.createOrganization("Replay Org");
    const invite = a.host.createInvite(orgId, bob, { code: "333333" });
    await b.host.joinOrganization({
      orgId,
      inviteId: invite.inviteId,
      code: "333333",
      endpoint: a.endpoint,
    });

    const signRequest = (nonce) => {
      const ts = String(Date.now());
      const body = "{}";
      const path = "/api/net/sync";
      const sig = signText(b.host.host.privateKey, `POST\n${path}\n${ts}\n${nonce}\n${sha256Hex(body)}`);
      return {
        path,
        body,
        headers: {
          "Content-Type": "application/json",
          "X-AgentIM-Host": b.host.hostId,
          "X-AgentIM-Ts": ts,
          "X-AgentIM-Nonce": nonce,
          "X-AgentIM-Sig": sig,
        },
      };
    };

    const captured = signRequest("0123456789abcdef01234567");
    const first = await fetch(`${a.endpoint}${captured.path}`, {
      method: "POST",
      headers: captured.headers,
      body: captured.body,
    });
    assert.equal(first.status, 200);

    // Simulate a process restart: same dataDir, fresh in-memory state.
    await a.host.close();
    a = null;
    a2 = await startHost({ name: "Alice Host", dataDir: dirA });
    const replayed = await fetch(`${a2.endpoint}${captured.path}`, {
      method: "POST",
      headers: captured.headers,
      body: captured.body,
    });
    assert.equal(replayed.status, 401, "captured signed request must not replay after restart");
    assert.match(String((await replayed.json().catch(() => ({}))).error ?? ""), /replayed/);

    // A fresh nonce from the same host still works after the restart.
    const fresh = signRequest("fedcba9876543210fedcba98");
    const ok = await fetch(`${a2.endpoint}${fresh.path}`, {
      method: "POST",
      headers: fresh.headers,
      body: fresh.body,
    });
    assert.equal(ok.status, 200);
  } finally {
    await a2?.host.close().catch(() => {});
    await a?.host.close().catch(() => {});
    rmSync(dirA, { recursive: true, force: true });
  }
});
