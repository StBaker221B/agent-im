import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createIdentity } from "../../engine/src/decentralized/crypto.mjs";

async function call(base, path, { method = "GET", body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

test("legacy compatibility API backs the original React UI with decentralized rooms/agents/tasks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-dec-legacy-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agent-im-dec-legacy-ws-"));
  const webDir = resolve("web/dist");
  const host = new DecentralizedHost({
    dataDir: dir,
    name: "Legacy Host",
    master: createIdentity("user", { name: "Legacy Master" }),
    workspaceRoot,
    webDir: existsSync(webDir) ? webDir : resolve("web/decentralized"),
  });
  const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
  t.after(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  const page = await fetch(`${endpoint}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Agent IM/);

  let me = await call(endpoint, "/api/auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.data.enabled, false);
  let boot = await call(endpoint, "/api/bootstrap");
  assert.equal(boot.status, 200);
  assert.equal(boot.data.human.role, "admin");
  assert.deepEqual(boot.data.rooms, []);
  assert.deepEqual(boot.data.agents, []);

  const patchedMe = await call(endpoint, "/api/auth/me", {
    method: "PATCH",
    body: { displayName: "Legacy Master 2", username: "legacy-master" },
  });
  assert.equal(patchedMe.status, 200, JSON.stringify(patchedMe.data));
  assert.equal(patchedMe.data.user.username, "legacy-master");
  assert.equal(patchedMe.data.user.displayName, "Legacy Master 2");
  boot = await call(endpoint, "/api/bootstrap");
  assert.equal(boot.data.human.username, "legacy-master");
  assert.equal(boot.data.human.displayName, "Legacy Master 2");
  const badMe = await call(endpoint, "/api/auth/me", { method: "PATCH", body: { username: "bad name!" } });
  assert.equal(badMe.status, 400);

  const templates = await call(endpoint, "/api/role-templates");
  assert.equal(templates.status, 200);
  assert.ok(templates.data.templates.length > 10);

  // Create agent with the original NewAgentModal payload fields.
  const created = await call(endpoint, "/api/agents", {
    method: "POST",
    body: {
      username: "legacy-helper",
      displayName: "Legacy Helper",
      templateId: "coder",
      roles: "frontend",
      runtime: "script",
      model: "",
      visibility: "public",
      hostId: "local",
      toolsMode: "template",
      systemPrompt: "be helpful",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const agentId = created.data.id;
  assert.equal(created.data.name, "legacy-helper");
  assert.equal(created.data.templateId, "coder");
  boot = await call(endpoint, "/api/bootstrap");
  assert.equal(boot.data.agents.length, 1);
  assert.equal(boot.data.agents[0].displayName, "Legacy Helper");
  assert.equal(boot.data.agents[0].fullAccess, true);

  // Update via AgentSettings PATCH shape.
  const patched = await call(endpoint, `/api/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    body: {
      displayName: "Legacy Helper 2",
      templateId: "reviewer",
      roles: "review",
      wakePolicy: "mention_only",
      toolsMode: "template",
      toolGate: false,
      fullAccess: false,
      model: "deepseek-flash",
      sessionScope: "room",
      visibility: "private",
      status: "active",
      systemPrompt: "review carefully",
    },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  boot = await call(endpoint, "/api/bootstrap");
  assert.equal(boot.data.agents[0].displayName, "Legacy Helper 2");
  assert.equal(boot.data.agents[0].fullAccess, false);
  assert.equal(boot.data.agents[0].visibility, "private");
  assert.equal(boot.data.agents[0].model, "deepseek-flash");

  // Create DM like the original UI and send a message.
  const dm = await call(endpoint, "/api/rooms", {
    method: "POST",
    body: { kind: "dm", agentId },
  });
  assert.equal(dm.status, 200, JSON.stringify(dm.data));
  const roomId = dm.data.room.id;
  const sent = await call(endpoint, `/api/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    body: { text: "hello @legacy-helper", replyTo: null, threadId: "main" },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.message.text, "hello @legacy-helper");
  await host.processAgents();
  await new Promise((r) => setTimeout(r, 40));
  const pageMsgs = await call(endpoint, `/api/rooms/${encodeURIComponent(roomId)}/messages`);
  assert.equal(pageMsgs.status, 200);
  assert.ok(pageMsgs.data.messages.length >= 2, JSON.stringify(pageMsgs.data.messages));
  assert.ok(pageMsgs.data.messages.some((message) => message.sender === agentId));

  const reacted = await call(endpoint, `/api/rooms/${encodeURIComponent(roomId)}/reactions`, {
    method: "POST",
    body: { messageId: sent.data.message.id, key: "👍" },
  });
  assert.equal(reacted.status, 200);
  const afterReact = await call(endpoint, `/api/rooms/${encodeURIComponent(roomId)}/messages`);
  assert.equal(afterReact.data.reactions[sent.data.message.id]?.[0]?.key, "👍");

  const patchedRoom = await call(endpoint, `/api/rooms/${encodeURIComponent(roomId)}`, {
    method: "PATCH",
    body: { invitePolicy: "owner", speakingMode: "classic" },
  });
  assert.equal(patchedRoom.status, 200);
  assert.equal(patchedRoom.data.room.invitePolicy, "owner");

  // Group + invite flow.
  const group = await call(endpoint, "/api/rooms", {
    method: "POST",
    body: { kind: "group", name: "Legacy Group", agentIds: [agentId], userIds: [] },
  });
  assert.equal(group.status, 200, JSON.stringify(group.data));
  const groupId = group.data.room.id;
  assert.ok(group.data.room.members.some((member) => member.id === agentId));

  // Tasks: original endpoints and graph.
  const task = await call(endpoint, "/api/tasks", {
    method: "POST",
    body: { title: "Legacy task", description: "do it", roomId, owner: agentId },
  });
  assert.equal(task.status, 200, JSON.stringify(task.data));
  const taskId = task.data.task.id;
  const tasks = await call(endpoint, "/api/tasks");
  assert.ok(tasks.data.tasks.some((item) => item.id === taskId && item.title === "Legacy task"));
  const graph = await call(endpoint, "/api/tasks/graph");
  assert.equal(graph.status, 200);
  assert.ok(graph.data.graph);
  const updatedTask = await call(endpoint, `/api/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    body: { status: "done" },
  });
  assert.equal(updatedTask.status, 200, JSON.stringify(updatedTask.data));
  assert.equal(updatedTask.data.task.status, "done");

  const alerts = await call(endpoint, "/api/alerts");
  assert.equal(alerts.status, 200);
  assert.ok(Array.isArray(alerts.data.tasks));
  const node = await call(endpoint, "/api/node");
  assert.equal(node.status, 200);
  assert.ok(node.data.node.endpoints.length >= 1);
  const settings = await call(endpoint, "/api/settings", { method: "PATCH", body: { policy: {} } });
  assert.equal(settings.status, 200);
  assert.ok(groupId);
});

test("legacy UI can create an agent on another paired org host", async (t) => {
  const dirs = [];
  const hosts = [];
  for (const name of ["A", "B"]) {
    const dir = mkdtempSync(join(tmpdir(), `agent-im-legacy-remote-${name}-`));
    dirs.push(dir);
    const host = new DecentralizedHost({
      dataDir: dir,
      name: `Host ${name}`,
      master: createIdentity("user", { name: `Master ${name}` }),
    });
    const endpoint = await host.listen({ port: 0, bind: "127.0.0.1" });
    hosts.push({ host, endpoint });
  }
  t.after(async () => {
    await Promise.all(hosts.map((item) => item.host.close()));
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const [a, b] = hosts;
  const bootB = await call(b.endpoint, "/api/dec/bootstrap");
  const orgRes = await call(a.endpoint, "/api/dec/orgs", { method: "POST", body: { name: "Remote Org" } });
  const orgId = orgRes.data.orgId;
  const inviteRes = await call(a.endpoint, `/api/dec/orgs/${encodeURIComponent(orgId)}/invite`, {
    method: "POST",
    body: { inviteePublicKey: bootB.data.master.publicKey, code: "135790" },
  });
  const joined = await call(b.endpoint, "/api/dec/orgs/join", {
    method: "POST",
    body: { orgId, inviteId: inviteRes.data.invite.inviteId, code: "135790", endpoint: a.endpoint },
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  await call(a.endpoint, "/api/dec/sync", { method: "POST", body: {} });
  await call(b.endpoint, "/api/dec/sync", { method: "POST", body: {} });

  const bootA = await call(a.endpoint, "/api/bootstrap");
  assert.ok(bootA.data.nodePeers.some((peer) => peer.nodeId === b.host.hostId));
  const created = await call(a.endpoint, "/api/agents", {
    method: "POST",
    body: {
      username: "remote-helper",
      displayName: "Remote Helper",
      templateId: "generic",
      runtime: "script",
      visibility: "public",
      hostId: `peer:${b.host.hostId}`,
      toolsMode: "template",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.hostId, `peer:${b.host.hostId}`);
  assert.ok(b.host.agents.has(created.data.id), "agent should be registered on the selected remote host");
  assert.equal(a.host.agents.has(created.data.id), false);
  const bootAfter = await call(a.endpoint, "/api/bootstrap");
  assert.ok(
    bootAfter.data.agents.some((agent) => agent.id === created.data.id && agent.name === "remote-helper"),
  );
  const dm = await call(a.endpoint, "/api/rooms", {
    method: "POST",
    body: { kind: "dm", agentId: created.data.id },
  });
  assert.equal(dm.status, 200, JSON.stringify(dm.data));
  assert.equal(dm.data.room.kind, "dm");
});
