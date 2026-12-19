import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DecentralizedHost } from "../decentralized/host.mjs";
import {
  createIdentity,
  signText,
  verifyText,
  canonicalJson,
  sha256Hex,
} from "../../engine/src/decentralized/crypto.mjs";

const WEB_DIR = resolve("web/decentralized");

async function startHost({ name, master = null, workspaceRoot = null, webDir = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-dec-product-"));
  const host = new DecentralizedHost({ dataDir: dir, name, master, workspaceRoot, webDir });
  const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
  return { host, dir, endpoint };
}

async function stopHost(ctx) {
  await ctx.host.close();
  rmSync(ctx.dir, { recursive: true, force: true });
}

async function call(base, path, { method = "GET", body, token = null } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function waitFor(check, { timeoutMs = 4000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.fail(`timeout waiting for ${label}`);
}

test("decentralized product API: UI, org join, agents, rooms, tasks, approvals, blobs, guests, audit and backup", async (t) => {
  const alice = createIdentity("user", { name: "Product Alice" });
  const bob = createIdentity("user", { name: "Product Bob" });
  const guestIdentity = createIdentity("user", { name: "Product Guest" });
  const reviewer = createIdentity("agent", { name: "product-reviewer" });
  const approver = createIdentity("agent", { name: "product-approver" });
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agent-im-dec-product-ws-"));
  const a = await startHost({ name: "Product A", master: alice, webDir: WEB_DIR });
  const b = await startHost({ name: "Product B", master: bob, workspaceRoot });
  t.after(async () => {
    await Promise.all([stopHost(a), stopHost(b)]);
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  // The decentralized web UI is served at / when webDir is configured.
  const ui = await fetch(`${a.endpoint}/`);
  assert.equal(ui.status, 200);
  const html = await ui.text();
  assert.match(html, /去中心化主机/);
  const js = await fetch(`${a.endpoint}/app.js`);
  assert.equal(js.status, 200);
  assert.match(await js.text(), /\/api\/dec/);

  let boot = await call(a.endpoint, "/api/dec/bootstrap");
  assert.equal(boot.status, 200);
  assert.equal(boot.data.host.hostId, a.host.hostId);
  assert.equal(boot.data.orgs.length, 0);

  // Create org through the API and invite Bob via master public key.
  const createdOrg = await call(a.endpoint, "/api/dec/orgs", {
    method: "POST",
    body: { name: "Product Org" },
  });
  assert.equal(createdOrg.status, 200, JSON.stringify(createdOrg.data));
  const orgId = createdOrg.data.orgId;
  const invite = await call(a.endpoint, `/api/dec/orgs/${encodeURIComponent(orgId)}/invite`, {
    method: "POST",
    body: { inviteePublicKey: bob.publicKey, name: "Bob", code: "424242" },
  });
  assert.equal(invite.status, 200, JSON.stringify(invite.data));
  const inviteToken = invite.data.invite;
  const joined = await call(b.endpoint, "/api/dec/orgs/join", {
    method: "POST",
    body: { orgId, inviteId: inviteToken.inviteId, code: "424242", endpoint: a.endpoint },
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  assert.equal(joined.data.state.members.length, 2);
  await call(a.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });

  // Register two agents on B: one public auto-approve, one public always-approve.
  const registered = await call(b.endpoint, "/api/dec/agents", {
    method: "POST",
    body: {
      identity: reviewer,
      name: "product-reviewer",
      displayName: "Product Reviewer",
      orgId,
      runtime: "script",
      script: "reviewer",
      visibility: "public",
      access: { callers: "tenant", approval: "none" },
    },
  });
  assert.equal(registered.status, 200, JSON.stringify(registered.data));
  const registered2 = await call(b.endpoint, "/api/dec/agents", {
    method: "POST",
    body: {
      identity: approver,
      name: "product-approver",
      displayName: "Product Approver",
      orgId,
      runtime: "script",
      script: "reviewer",
      visibility: "public",
      access: { callers: "tenant", approval: "always" },
    },
  });
  assert.equal(registered2.status, 200, JSON.stringify(registered2.data));
  await call(a.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  boot = await call(a.endpoint, "/api/dec/bootstrap");
  assert.ok(boot.data.directory[orgId].some((card) => card.agentId === reviewer.id));
  const publicCard = boot.data.directory[orgId].find((card) => card.agentId === reviewer.id);
  assert.ok(publicCard.publicKey);

  // Create a room through the API with Bob, reviewer and approver as members.
  const createdRoom = await call(a.endpoint, "/api/dec/rooms", {
    method: "POST",
    body: {
      name: "Product room",
      tenantId: orgId,
      memberIds: [bob.id, reviewer.id, approver.id],
    },
  });
  assert.equal(createdRoom.status, 200, JSON.stringify(createdRoom.data));
  const roomId = createdRoom.data.roomId;
  assert.equal(createdRoom.data.room.members.find((m) => m.id === approver.id)?.status, "active");
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });

  // Message mention: reviewer replies automatically; approver waits for approval.
  const sent = await call(a.endpoint, `/api/dec/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    body: { text: "review please", mentions: [reviewer.id, approver.id], process: true },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await waitFor(
    async () => {
      const r = await call(b.endpoint, `/api/dec/rooms/${encodeURIComponent(roomId)}`);
      const replies = r.data.room.messages.filter((m) => m.sender === reviewer.id);
      const pending = (await call(b.endpoint, "/api/dec/approvals?status=pending")).data.approvals;
      return replies.length === 1 && pending.some((item) => item.agentId === approver.id);
    },
    { label: "reviewer reply + approver pending approval" },
  );
  let approvals = (await call(b.endpoint, "/api/dec/approvals?status=pending")).data.approvals;
  const approval = approvals.find((item) => item.agentId === approver.id);
  assert.equal(approval.requester, alice.id);
  // Not auto-replied before approval.
  const bRoomBefore = (await call(b.endpoint, `/api/dec/rooms/${encodeURIComponent(roomId)}`)).data.room;
  assert.equal(
    bRoomBefore.messages.some((m) => m.sender === approver.id),
    false,
  );
  const decided = await call(b.endpoint, `/api/dec/approvals/${encodeURIComponent(approval.id)}/decide`, {
    method: "POST",
    body: { approve: true },
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.data));
  await call(a.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await waitFor(
    async () => {
      const r = await call(a.endpoint, `/api/dec/rooms/${encodeURIComponent(roomId)}`);
      return r.data.room.messages.filter((m) => m.sender === approver.id).length === 1;
    },
    { label: "approver reply after approval" },
  );

  // Task via product API: A creates/assigns, B sync auto-claims/completes, A sync sees done.
  const taskRes = await call(a.endpoint, `/api/dec/rooms/${encodeURIComponent(roomId)}/tasks`, {
    method: "POST",
    body: { title: "Product task", owner: reviewer.id, createdBy: alice.id },
  });
  assert.equal(taskRes.status, 200, JSON.stringify(taskRes.data));
  const taskId = taskRes.data.taskId;
  const assigned = await call(
    a.endpoint,
    `/api/dec/rooms/${encodeURIComponent(roomId)}/tasks/${encodeURIComponent(taskId)}/assign`,
    { method: "POST", body: { agentId: reviewer.id } },
  );
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await call(a.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await waitFor(
    async () => {
      const t = await call(a.endpoint, `/api/dec/tasks?roomId=${encodeURIComponent(roomId)}`);
      return t.data.tasks[roomId].tasks.find((item) => item.id === taskId)?.status === "done";
    },
    { label: "task auto completion" },
  );

  // Blob upload/download.
  const blobBytes = Buffer.from("hello decentralized blob");
  const blob = await call(a.endpoint, "/api/dec/blobs", {
    method: "POST",
    body: { data: blobBytes.toString("base64") },
  });
  assert.equal(blob.status, 200, JSON.stringify(blob.data));
  const fetched = await call(a.endpoint, `/api/dec/blobs/${blob.data.hash}`);
  assert.equal(fetched.status, 200);
  assert.equal(Buffer.from(fetched.data.data, "base64").toString(), blobBytes.toString());
  // Attach the blob to a room message; peer sync replicates the content-addressed blob.
  const fileMsg = await call(a.endpoint, `/api/dec/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    body: {
      text: "attached file",
      artifacts: [{ kind: "file", title: "hello.txt", ref: `blob:${blob.data.hash}` }],
    },
  });
  assert.equal(fileMsg.status, 200, JSON.stringify(fileMsg.data));
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  assert.equal(b.host.getBlob(blob.data.hash)?.toString(), blobBytes.toString());

  // Guest: authorized real identity signs challenge; non-authorized/anonymous rejected.
  const badGuest = await call(a.endpoint, "/api/dec/guest/challenge", { method: "POST", body: {} });
  const badLogin = await call(a.endpoint, "/api/dec/guest/login", {
    method: "POST",
    body: { userId: guestIdentity.id, nonce: badGuest.data.nonce, signature: "bogus" },
  });
  assert.equal(badLogin.status, 403);
  const scopedGrant = await call(a.endpoint, "/api/dec/guests", {
    method: "POST",
    body: {
      userId: guestIdentity.id,
      publicKey: guestIdentity.publicKey,
      displayName: "Product Guest",
      scope: { orgIds: [orgId] },
    },
  });
  assert.equal(scopedGrant.status, 400, "guest scope is rejected, not silently stored");
  const granted = await call(a.endpoint, "/api/dec/guests", {
    method: "POST",
    body: {
      userId: guestIdentity.id,
      publicKey: guestIdentity.publicKey,
      displayName: "Product Guest",
    },
  });
  assert.equal(granted.status, 200, JSON.stringify(granted.data));
  assert.equal("scope" in granted.data.guest, false, "guest grant has no scope field");
  const challenge = await call(a.endpoint, "/api/dec/guest/challenge", { method: "POST", body: {} });
  const payload = `agentim-guest-login-v1\n${challenge.data.nonce}\n${guestIdentity.id}`;
  const login = await call(a.endpoint, "/api/dec/guest/login", {
    method: "POST",
    body: {
      userId: guestIdentity.id,
      nonce: challenge.data.nonce,
      signature: signText(guestIdentity.privateKey, payload),
    },
  });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  assert.equal("scope" in login.data.session, false, "guest session has no scope field");
  const token = login.data.session.token;
  const me = await call(a.endpoint, "/api/dec/guest/me", { token });
  assert.equal(me.status, 200);
  assert.equal(me.data.session.userId, guestIdentity.id);
  assert.equal("scope" in me.data.session, false);
  const revoked = await call(a.endpoint, `/api/dec/guests/${encodeURIComponent(guestIdentity.id)}`, {
    method: "DELETE",
  });
  assert.equal(revoked.status, 200);
  const meAfter = await call(a.endpoint, "/api/dec/guest/me", { token });
  assert.equal(meAfter.status, 401);

  // Signed audit summary; export/import backup into a new host with Bob's master identity.
  const summary = await call(a.endpoint, "/api/dec/audit/summary");
  assert.equal(summary.status, 200);
  assert.equal(
    verifyText(
      a.host.host.publicKey,
      `agentim-audit-summary-v1\n${sha256Hex(canonicalJson(summary.data.summary))}`,
      summary.data.sig,
    ),
    true,
  );
  assert.ok(summary.data.summary.messages >= 2);
  const summaryB = await call(b.endpoint, "/api/dec/audit/summary");
  assert.equal(summaryB.status, 200);
  assert.ok(summaryB.data.summary.approvals.approved >= 1);
  assert.equal(
    verifyText(
      b.host.host.publicKey,
      `agentim-audit-summary-v1\n${sha256Hex(canonicalJson(summaryB.data.summary))}`,
      summaryB.data.sig,
    ),
    true,
  );

  const exported = await call(b.endpoint, "/api/dec/export?identities=1");
  assert.equal(exported.status, 200);
  assert.equal(exported.data.version, 1);
  assert.ok(exported.data.snapshot.rooms[roomId]);
  assert.equal(exported.data.identities, undefined);
  assert.equal(
    exported.data.agents.some((agent) => Boolean(agent?.identity?.privateKey)),
    false,
  );
  const c = await startHost({ name: "Product C", master: bob });
  t.after(async () => stopHost(c));
  const imported = await call(c.endpoint, "/api/dec/import", {
    method: "POST",
    body: exported.data,
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.ok(imported.data.result.rooms.accepted.length > 0);
  const cBoot = await call(c.endpoint, "/api/dec/bootstrap");
  assert.ok(cBoot.data.orgs.some((org) => org.orgId === orgId));
  assert.ok(cBoot.data.rooms.some((room) => room.roomId === roomId));
  assert.equal(
    cBoot.data.agents.some((agent) => agent.agentId === reviewer.id),
    false,
  );
});

test("decentralized agent policies: rate limit, first-contact approval and denial", async (t) => {
  const master = createIdentity("user", { name: "Policy Master" });
  const host = new DecentralizedHost({
    name: "Policy Host",
    master,
    workspaceRoot: mkdtempSync(join(tmpdir(), "agent-im-dec-policy-ws-")),
  });
  const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
  t.after(async () => host.close());
  const orgId = host.createOrganization("Policy Org");
  const limited = createIdentity("agent", { name: "limited" });
  const firstAgent = createIdentity("agent", { name: "first-agent" });
  host.registerAgent({
    identity: limited,
    name: "limited",
    orgId,
    runtime: "script",
    script: "reviewer",
    visibility: "public",
    access: { callers: "tenant", approval: "none", rateLimitPerMinute: 1 },
  });
  host.registerAgent({
    identity: firstAgent,
    name: "first-agent",
    orgId,
    runtime: "script",
    script: "reviewer",
    visibility: "public",
    access: { callers: "tenant", approval: "first" },
  });
  const { roomId } = host.createRoom({
    name: "Policy room",
    tenantId: orgId,
    members: [
      {
        id: limited.id,
        kind: "agent",
        publicKey: limited.publicKey,
        displayName: "Limited",
        homeHost: host.hostId,
      },
      {
        id: firstAgent.id,
        kind: "agent",
        publicKey: firstAgent.publicKey,
        displayName: "First",
        homeHost: host.hostId,
      },
    ],
  });
  // Two messages in one pass: only the first passes the per-minute rate limit.
  host.sendRoomMessage(roomId, "one @limited", { mentions: [limited.id] });
  host.sendRoomMessage(roomId, "two @limited", { mentions: [limited.id] });
  host.sendRoomMessage(roomId, "first contact @first-agent", { mentions: [firstAgent.id] });
  await host.processAgents();
  let room = host.roomState(roomId);
  assert.equal(room.messages.filter((m) => m.sender === limited.id).length, 1);
  assert.ok(
    host.auditEvents().some((entry) => entry.kind === "agent_rate_limited" && entry.agentId === limited.id),
  );
  const pending = host.listApprovals({ status: "pending" });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].agentId, firstAgent.id);
  assert.equal(
    room.messages.some((m) => m.sender === firstAgent.id),
    false,
  );
  // Approving first contact lets the agent reply; a later message from the same
  // caller no longer creates a new approval.
  host.decideApproval(pending[0].id, { approve: true });
  await host.processAgents();
  room = host.roomState(roomId);
  assert.equal(room.messages.filter((m) => m.sender === firstAgent.id).length, 1);
  host.sendRoomMessage(roomId, "follow up @first-agent", { mentions: [firstAgent.id] });
  await host.processAgents();
  assert.equal(host.listApprovals({ status: "pending" }).length, 0);
  assert.equal(host.roomState(roomId).messages.filter((m) => m.sender === firstAgent.id).length, 2);
  // Denial blocks a new caller when using approval=always.
  host.updateAgentConfig(firstAgent.id, { access: { approval: "always" } });
  host.sendRoomMessage(roomId, "new request", { mentions: [firstAgent.id] });
  await host.processAgents();
  const pending2 = host.listApprovals({ status: "pending" });
  assert.equal(pending2.length, 1);
  host.decideApproval(pending2[0].id, { approve: false, reason: "no" });
  await host.processAgents();
  assert.equal(host.roomState(roomId).messages.filter((m) => m.sender === firstAgent.id).length, 2);
  assert.equal(host.listApprovals({ status: "denied" }).length, 1);
  assert.ok(endpoint);
});

test("decentralized host encrypts private keys at rest when a passphrase is configured", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-dec-enc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const master = createIdentity("user", { name: "Encrypted Master" });
  const agent = createIdentity("agent", { name: "encrypted-agent" });
  const first = new DecentralizedHost({
    dataDir: dir,
    name: "Encrypted Host",
    master,
    identityPassphrase: "correct horse",
  });
  const orgId = first.createOrganization("Encrypted Org");
  first.registerAgent({
    identity: agent,
    name: "encrypted-agent",
    orgId,
    runtime: "script",
    script: "reviewer",
    visibility: "public",
  });
  await first.close();
  for (const file of ["master.json", "host.json"]) {
    const raw = readFileSync(join(dir, "decentralized", file), "utf8");
    assert.doesNotMatch(raw, /BEGIN PRIVATE KEY/);
    assert.match(raw, /privateKeyEncrypted/);
  }
  const stateRaw = readFileSync(join(dir, "decentralized", "state.json"), "utf8");
  assert.doesNotMatch(stateRaw, /BEGIN PRIVATE KEY/);
  assert.throws(() => new DecentralizedHost({ dataDir: dir, name: "Encrypted Host" }), /passphrase/i);
  const second = new DecentralizedHost({
    dataDir: dir,
    name: "Encrypted Host",
    identityPassphrase: "correct horse",
  });
  t.after(() => second.close());
  assert.equal(second.masterId, master.id);
  assert.ok(second.listAgents().some((item) => item.agentId === agent.id));
  assert.ok(second.orgState(orgId));
});
