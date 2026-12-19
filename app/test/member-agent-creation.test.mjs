import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import dgram from "node:dgram";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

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

async function startFakeMatrix() {
  let roomSeq = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname.endsWith("/register")) {
      const body = JSON.parse(raw || "{}");
      res.end(
        JSON.stringify({
          user_id: `@${body.username}:localhost`,
          access_token: `token-${body.username}`,
          device_id: "TESTDEVICE",
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/login")) {
      const body = JSON.parse(raw || "{}");
      const username = body.identifier?.user ?? body.user ?? "user";
      res.end(JSON.stringify({ user_id: `@${username}:localhost`, access_token: `token-${username}` }));
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) {
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      await new Promise((r) => setTimeout(r, 200));
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/createRoom")) {
      roomSeq += 1;
      res.end(JSON.stringify({ room_id: `!room${roomSeq}:localhost` }));
      return;
    }
    if (req.method === "POST" && url.pathname.includes("/join/")) {
      res.end(JSON.stringify({ room_id: `!joined${Date.now()}:localhost` }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ errcode: "M_NOT_FOUND", error: "not found" }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

async function apiJson(base, path, { method = "GET", token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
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

async function startTestApp(t, { workspaceRoot = null, discoveryPort = null } = {}) {
  const matrix = await startFakeMatrix();
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-member-create-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((resolveExit) => {
        child.once("exit", resolveExit);
        setTimeout(resolveExit, 2000);
      });
    }
    matrix.server.closeAllConnections?.();
    await new Promise((resolveClose) => matrix.server.close(resolveClose));
    rmSync(dataDir, { recursive: true, force: true });
    if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  });

  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      homeserver: `http://127.0.0.1:${matrix.port}`,
      serverName: "localhost",
      human: {
        id: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "admin-token",
      },
      registrationToken: "test-registration-token",
      agents: [],
      rooms: [],
    }),
  );
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
  const auth = new AuthStore({ dataDir });
  auth.ensureAdmin({
    id: "@admin:localhost",
    username: "admin",
    password: "admin-password",
    displayName: "Admin",
    tenantId: "default",
  });
  const { user: alice } = auth.createUser({
    username: "alice",
    password: "alice-password",
    displayName: "Alice",
    role: "member",
    tenantId: "default",
  });
  const { user: bob } = auth.createUser({
    username: "bob",
    password: "bob-password",
    displayName: "Bob",
    role: "member",
    tenantId: "default",
  });

  let logs = "";
  child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_IM_HOST: "127.0.0.1",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: "enabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_BUS: "1",
      AGENT_IM_WRITE_RATE_LIMIT: "1000",
      AGENT_IM_NODE_DISCOVERY: discoveryPort ? "enabled" : "disabled",
      AGENT_IM_NODE_ENDPOINT: base,
      AGENT_IM_PEER_PING_MS: "0",
      ...(discoveryPort
        ? {
            AGENT_IM_DISCOVERY_PORT: String(discoveryPort),
            AGENT_IM_DISCOVERY_INTERVAL_MS: "100",
            AGENT_IM_DISCOVERY_TTL_MS: "3000",
          }
        : {}),
      ...(workspaceRoot ? { AGENT_IM_WORKSPACE_ROOT: workspaceRoot } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));

  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // server not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, `test server failed to start:\n${logs}`);

  return { base, dataDir, logs: () => logs, alice, bob, admin: { id: "@admin:localhost" } };
}

async function login(base, username, password) {
  const res = await apiJson(base, "/api/auth/login", { method: "POST", body: { username, password } });
  assert.equal(res.status, 200, `login failed for ${username}: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

test("member can create a public agent owned by themselves and same-tenant members can access it", async (t) => {
  const app = await startTestApp(t);
  const aliceToken = await login(app.base, "alice", "alice-password");
  const bobToken = await login(app.base, "bob", "bob-password");

  const anonymous = await apiJson(app.base, "/api/agents", {
    method: "POST",
    body: { username: "anon-helper", runtime: "script" },
  });
  assert.equal(anonymous.status, 401, "unauthenticated callers cannot create agents");

  const created = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: aliceToken,
    body: {
      username: "shared-helper",
      displayName: "Shared Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "public",
      tenantId: "other-tenant",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.id, "@shared-helper:localhost");
  assert.equal(created.data.ownerId, app.alice.id);
  assert.equal(created.data.tenantId, "default");
  assert.equal(created.data.visibility, "public");

  const bobBoot = await apiJson(app.base, "/api/bootstrap", { token: bobToken });
  const bobSees = bobBoot.data.agents.find((agent) => agent.id === "@shared-helper:localhost");
  assert.ok(bobSees, "same-tenant member should see the public agent");
  assert.equal(bobSees.ownerId, app.alice.id);
  assert.equal(bobSees.visibility, "public");
  assert.equal(bobSees.tenantId, "default");
  const bobCard = await apiJson(app.base, `/api/agents/${encodeURIComponent(created.data.id)}/card`, {
    token: bobToken,
  });
  assert.equal(bobCard.status, 200, "same-tenant member can view the public agent card");
  assert.equal(bobCard.data.card?.onboarding?.status, "pending");
  assert.equal(bobCard.data.card?.onboarding?.templateId, "generic");
  assert.ok(bobCard.data.card?.onboarding?.installedSkills.some((skill) => skill.id === "privacy-redaction"));
  assert.deepEqual(bobCard.data.card?.onboarding?.missingSkills, []);

  const onboardingRes = await apiJson(
    app.base,
    `/api/agents/${encodeURIComponent(created.data.id)}/onboarding`,
    { token: aliceToken },
  );
  assert.equal(onboardingRes.status, 200, JSON.stringify(onboardingRes.data));
  const onboarding = onboardingRes.data.onboarding;
  assert.equal(onboarding.status, "pending");
  assert.equal(onboarding.templateId, "generic");
  assert.ok(onboarding.templateVersion);
  assert.ok(onboarding.installedSkills.some((skill) => skill.id === "privacy-redaction"));
  assert.deepEqual(onboarding.missingSkills, []);

  const listedAgents = await apiJson(app.base, "/api/agents", { token: bobToken });
  const listed = listedAgents.data.agents.find((agent) => agent.id === created.data.id);
  assert.equal(listed?.onboarding?.status, "pending");
  assert.equal(listed?.onboarding?.templateId, "generic");
  assert.equal(listed?.onboarding?.templateVersion, onboarding.templateVersion);
  assert.ok(listed?.onboarding?.installedSkills.some((skill) => skill.id === "privacy-redaction"));
  assert.deepEqual(listed?.onboarding?.missingSkills, []);

  const bobBootOnboarding = await apiJson(app.base, "/api/bootstrap", { token: bobToken });
  const bootAgent = bobBootOnboarding.data.agents.find((agent) => agent.id === created.data.id);
  assert.equal(bootAgent?.onboarding?.status, "pending");
  assert.equal(bootAgent?.onboarding?.templateId, "generic");
  assert.equal(bootAgent?.onboarding?.templateVersion, onboarding.templateVersion);
  assert.ok(bootAgent?.onboarding?.installedSkills.some((skill) => skill.id === "privacy-redaction"));
  assert.deepEqual(bootAgent?.onboarding?.missingSkills, []);

  const completedOnboarding = await apiJson(
    app.base,
    `/api/agents/${encodeURIComponent(created.data.id)}/onboarding/complete`,
    { method: "POST", token: aliceToken },
  );
  assert.equal(completedOnboarding.status, 200, JSON.stringify(completedOnboarding.data));
  assert.equal(completedOnboarding.data.onboarding?.status, "completed");
  const listedAfterComplete = await apiJson(app.base, "/api/agents", { token: bobToken });
  assert.equal(
    listedAfterComplete.data.agents.find((agent) => agent.id === created.data.id)?.onboarding?.status,
    "completed",
  );
  const bobBootAfterComplete = await apiJson(app.base, "/api/bootstrap", { token: bobToken });
  assert.equal(
    bobBootAfterComplete.data.agents.find((agent) => agent.id === created.data.id)?.onboarding?.status,
    "completed",
  );

  const bobPatch = await apiJson(app.base, `/api/agents/${encodeURIComponent(created.data.id)}`, {
    method: "PATCH",
    token: bobToken,
    body: { displayName: "Hijacked" },
  });
  assert.equal(bobPatch.status, 403, "another member must not manage someone else's public agent");

  const alicePatch = await apiJson(app.base, `/api/agents/${encodeURIComponent(created.data.id)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { displayName: "Shared Helper v2" },
  });
  assert.equal(alicePatch.status, 200, "creator should manage their own agent");

  const privateCreated = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: aliceToken,
    body: {
      username: "private-helper",
      displayName: "Private Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "private",
    },
  });
  assert.equal(privateCreated.status, 200, JSON.stringify(privateCreated.data));
  const bobBootAfter = await apiJson(app.base, "/api/bootstrap", { token: bobToken });
  assert.equal(
    bobBootAfter.data.agents.some((agent) => agent.id === "@private-helper:localhost"),
    false,
    "private agent stays hidden from other members",
  );

  const hermes = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: aliceToken,
    body: {
      username: "hermes-helper",
      runtime: "hermes",
      templateId: "generic",
      hermesProfile: "Consultant",
    },
  });
  assert.equal(hermes.status, 200, JSON.stringify(hermes.data));
  assert.equal(hermes.data.hermesProfile, "consultant");
  const badHermesProfile = await apiJson(app.base, `/api/agents/${encodeURIComponent(hermes.data.id)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { hermesProfile: "bad profile!" },
  });
  assert.equal(badHermesProfile.status, 400);
  const patchedHermesProfile = await apiJson(app.base, `/api/agents/${encodeURIComponent(hermes.data.id)}`, {
    method: "PATCH",
    token: aliceToken,
    body: { hermesProfile: "default" },
  });
  assert.equal(patchedHermesProfile.status, 200, JSON.stringify(patchedHermesProfile.data));
  assert.equal(patchedHermesProfile.data.hermesProfile, "default");
  const hermesBoot = await apiJson(app.base, "/api/bootstrap", { token: aliceToken });
  assert.equal(hermesBoot.data.agents.find((agent) => agent.id === hermes.data.id)?.hermesProfile, "default");

  const stored = JSON.parse(readFileSync(join(app.dataDir, "state.json"), "utf8"));
  const storedAgent = stored.agents.find((agent) => agent.id === "@shared-helper:localhost");
  assert.equal(storedAgent.ownerId, app.alice.id);
  assert.equal(storedAgent.tenantId, "default");
  assert.equal(storedAgent.visibility, "public");

  const auditLines = readFileSync(join(app.dataDir, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const audit = auditLines.find(
    (entry) => entry.kind === "agent_created" && entry.agentId === created.data.id,
  );
  assert.ok(audit, "agent creation should be audited");
  assert.equal(audit.by, app.alice.id);
  assert.equal(audit.visibility, "public");
  assert.equal(audit.tenantId, "default");
});

test("admin agent creation keeps admin ownership and private visibility", async (t) => {
  const app = await startTestApp(t);
  const adminToken = await login(app.base, "admin", "admin-password");
  const created = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "admin-helper",
      displayName: "Admin Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "private",
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.ownerId, app.admin.id);
  assert.equal(created.data.tenantId, "default");
  assert.equal(created.data.visibility, "private");
});

test("node workspace root provisions agent and task subspaces", async (t) => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agentim-ws-root-"));
  const app = await startTestApp(t, { workspaceRoot });
  const adminToken = await login(app.base, "admin", "admin-password");

  const agentRes = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: { username: "ws-helper", displayName: "WS Helper", runtime: "script", templateId: "generic" },
  });
  assert.equal(agentRes.status, 200, JSON.stringify(agentRes.data));
  const agentDir = join(workspaceRoot, "agents", "ws-helper");
  assert.equal(existsSync(agentDir), true, "agent default workspace should be created under the node root");
  const state = JSON.parse(readFileSync(join(app.dataDir, "state.json"), "utf8"));
  assert.equal(state.agents.find((agent) => agent.id === agentRes.data.id)?.cwd, agentDir);

  const taskRes = await apiJson(app.base, "/api/tasks", {
    method: "POST",
    token: adminToken,
    body: { title: "workspace root task" },
  });
  assert.equal(taskRes.status, 200, JSON.stringify(taskRes.data));
  assert.ok(taskRes.data.workspace, "task should get an auto-provisioned workspace");
  const taskDir = join(workspaceRoot, "tasks", taskRes.data.id);
  assert.equal(taskRes.data.workspace.path, taskDir);
  assert.equal(taskRes.data.workspace.provider, "folder");
  assert.equal(taskRes.data.workspace.taskId, taskRes.data.id);
  assert.equal(existsSync(taskDir), true, "task workspace should be created under the node root");

  const recurringRes = await apiJson(app.base, "/api/tasks", {
    method: "POST",
    token: adminToken,
    body: { title: "recurring task", intervalMinutes: 60 },
  });
  assert.equal(recurringRes.status, 200, JSON.stringify(recurringRes.data));
  assert.equal(recurringRes.data.workspace, null, "recurring tasks do not bind a workspace");
  assert.equal(existsSync(join(workspaceRoot, "tasks", recurringRes.data.id)), false);

  const explicitDir = join(workspaceRoot, "explicit-agent");
  mkdirSync(explicitDir, { recursive: true });
  const explicitRes = await apiJson(app.base, "/api/agents", {
    method: "POST",
    token: adminToken,
    body: {
      username: "ws-explicit",
      runtime: "script",
      templateId: "generic",
      cwd: explicitDir,
    },
  });
  assert.equal(explicitRes.status, 200, JSON.stringify(explicitRes.data));
  const after = JSON.parse(readFileSync(join(app.dataDir, "state.json"), "utf8"));
  assert.equal(after.agents.find((agent) => agent.id === explicitRes.data.id)?.cwd, explicitDir);
  assert.equal(existsSync(join(workspaceRoot, "agents", "ws-explicit")), false);
});

test("paired nodes exchange node info, run peer turns, and host peer agents", async (t) => {
  const discoveryPort = await freeUdpPort();
  const rootA = mkdtempSync(join(tmpdir(), "agentim-ws-node-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "agentim-ws-node-b-"));
  const appA = await startTestApp(t, { discoveryPort, workspaceRoot: rootA });
  const appB = await startTestApp(t, { discoveryPort, workspaceRoot: rootB });
  const adminA = await login(appA.base, "admin", "admin-password");
  const adminB = await login(appB.base, "admin", "admin-password");

  const infoA = await apiJson(appA.base, "/api/node", { token: adminA });
  const infoB = await apiJson(appB.base, "/api/node", { token: adminB });
  assert.equal(infoA.status, 200);
  assert.equal(infoB.status, 200);
  assert.match(infoA.data.node.nodeId, /^node_/);
  assert.match(infoB.data.node.nodeId, /^node_/);
  assert.notEqual(infoA.data.node.nodeId, infoB.data.node.nodeId);

  let discoveredBoth = false;
  const discoveryDeadline = Date.now() + 5000;
  while (Date.now() < discoveryDeadline) {
    const [aNow, bNow] = await Promise.all([
      apiJson(appA.base, "/api/node", { token: adminA }),
      apiJson(appB.base, "/api/node", { token: adminB }),
    ]);
    if (
      aNow.data.discovered?.some((item) => item.nodeId === infoB.data.node.nodeId) &&
      bNow.data.discovered?.some((item) => item.nodeId === infoA.data.node.nodeId)
    ) {
      discoveredBoth = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(discoveredBoth, true, "nodes should discover each other over UDP multicast");

  const pairing = await apiJson(appB.base, "/api/node/pairing-code", {
    method: "POST",
    token: adminB,
    body: {},
  });
  assert.equal(pairing.status, 200);
  assert.match(pairing.data.code, /^\d{6}$/);

  const badPair = await apiJson(appA.base, "/api/peers/pair", {
    method: "POST",
    token: adminA,
    body: { endpoint: appB.base, code: "000000" },
  });
  assert.equal(badPair.status, 403);

  const paired = await apiJson(appA.base, "/api/peers/pair", {
    method: "POST",
    token: adminA,
    body: { endpoint: appB.base, code: pairing.data.code },
  });
  assert.equal(paired.status, 200, JSON.stringify(paired.data));
  assert.equal(paired.data.peer.nodeId, infoB.data.node.nodeId);

  const aNodeAfter = await apiJson(appA.base, "/api/node", { token: adminA });
  assert.ok(aNodeAfter.data.peers.some((peer) => peer.nodeId === infoB.data.node.nodeId));
  const bNodeAfter = await apiJson(appB.base, "/api/node", { token: adminB });
  assert.ok(bNodeAfter.data.peers.some((peer) => peer.nodeId === infoA.data.node.nodeId));

  const peerRecordOnA = JSON.parse(readFileSync(join(appA.dataDir, "peers.json"), "utf8")).peers.find(
    (peer) => peer.nodeId === infoB.data.node.nodeId,
  );
  assert.ok(peerRecordOnA?.outboundToken);
  const peerHeaders = { "X-AgentIM-Node": infoA.data.node.nodeId };
  const ping = await apiJson(appB.base, "/api/peer/ping", {
    method: "POST",
    token: peerRecordOnA.outboundToken,
    headers: peerHeaders,
    body: {},
  });
  assert.equal(ping.status, 200);
  assert.equal(ping.data.node.nodeId, infoB.data.node.nodeId);

  const badGateRuntime = await apiJson(appB.base, "/api/peer/turn", {
    method: "POST",
    token: peerRecordOnA.outboundToken,
    headers: peerHeaders,
    body: {
      agentId: "@gate-helper:localhost",
      agentConfig: { id: "@gate-helper:localhost", name: "gate-helper", runtime: "script", toolGate: true },
      toolGate: { url: "http://127.0.0.1:9999/api/agent-tools/gate", token: "gate-token" },
      envelope: {},
    },
  });
  assert.equal(badGateRuntime.status, 400);
  const missingGate = await apiJson(appB.base, "/api/peer/turn", {
    method: "POST",
    token: peerRecordOnA.outboundToken,
    headers: peerHeaders,
    body: {
      agentId: "@gate-helper:localhost",
      agentConfig: { id: "@gate-helper:localhost", name: "gate-helper", runtime: "claude", toolGate: true },
      envelope: {},
    },
  });
  assert.equal(missingGate.status, 400);

  const turn = await apiJson(appB.base, "/api/peer/turn", {
    method: "POST",
    token: peerRecordOnA.outboundToken,
    headers: peerHeaders,
    body: {
      turnId: "peer-turn-1",
      agentId: "@remote-helper:localhost",
      sessionKey: "peer:session",
      taskId: "task-peer-1",
      agentConfig: {
        id: "@remote-helper:localhost",
        name: "remote-helper",
        runtime: "script",
        script: "reviewer",
      },
      envelope: {
        message: {
          id: "$m1",
          roomId: "!r:localhost",
          threadId: "main",
          sender: "@alice:localhost",
          senderKind: "human",
          text: "hello peer",
          createdAt: Date.now(),
        },
        recentMessages: [],
        attention: "direct_mention",
      },
    },
  });
  assert.equal(turn.status, 200, typeof turn.data === "string" ? turn.data : JSON.stringify(turn.data));
  assert.equal(typeof turn.data, "string");
  const events = turn.data
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.type === "message" && event.text.includes("@alice")));
  assert.ok(events.some((event) => event.type === "turn_end"));
  assert.equal(
    existsSync(join(rootB, "peers", infoA.data.node.nodeId, "tasks", "task-peer-1")),
    true,
    "peer task workspace should be created under the executing node's root",
  );

  const peerHostId = `peer:${infoB.data.node.nodeId}`;
  const created = await apiJson(appA.base, "/api/agents", {
    method: "POST",
    token: adminA,
    body: {
      username: "peer-helper",
      displayName: "Peer Helper",
      runtime: "script",
      templateId: "generic",
      visibility: "public",
      hostId: peerHostId,
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.hostId, peerHostId);
  const stateA = JSON.parse(readFileSync(join(appA.dataDir, "state.json"), "utf8"));
  assert.equal(stateA.agents.find((agent) => agent.id === created.data.id)?.hostId, peerHostId);
  const bootA = await apiJson(appA.base, "/api/bootstrap", { token: adminA });
  const bootAgent = bootA.data.agents.find((agent) => agent.id === created.data.id);
  assert.equal(bootAgent?.hostId, peerHostId);
  assert.equal(bootAgent?.hostStatus, "online");
  assert.ok(bootA.data.nodePeers.some((peer) => peer.nodeId === infoB.data.node.nodeId));
  assert.equal(
    existsSync(join(rootA, "agents", "peer-helper")),
    false,
    "peer-hosted agent should not create a local workspace on the control plane node",
  );

  const approval = await apiJson(appA.base, "/api/approvals", {
    method: "POST",
    token: adminA,
    body: {
      agentId: created.data.id,
      tool: "peer-tool",
      risk: "high",
      options: ["allow", "deny"],
    },
  });
  assert.equal(approval.status, 200, JSON.stringify(approval.data));
  let mirroredRequest = null;
  for (let i = 0; i < 30 && !mirroredRequest; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const inbox = await apiJson(appB.base, "/api/peer/events", { token: adminB });
    mirroredRequest = inbox.data.events?.find(
      (event) => event.kind === "approval_request" && event.payload?.agentId === created.data.id,
    );
  }
  assert.ok(mirroredRequest, "approval_request should be mirrored to the peer inbox");
  assert.equal(mirroredRequest.fromNode, infoA.data.node.nodeId);

  const decided = await apiJson(
    appA.base,
    `/api/approvals/${encodeURIComponent(approval.data.approval.id)}/decide`,
    {
      method: "POST",
      token: adminA,
      body: { action: "allow", choice: "allow", reason: "peer check" },
    },
  );
  assert.equal(decided.status, 200, JSON.stringify(decided.data));
  let mirroredDecision = null;
  for (let i = 0; i < 30 && !mirroredDecision; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const inbox = await apiJson(appB.base, "/api/peer/events", { token: adminB });
    mirroredDecision = inbox.data.events?.find(
      (event) =>
        event.kind === "approval_decision" && event.payload?.approvalId === approval.data.approval.id,
    );
  }
  assert.ok(mirroredDecision, "approval_decision should be mirrored to the peer inbox");

  const movedBack = await apiJson(appA.base, `/api/agents/${encodeURIComponent(created.data.id)}`, {
    method: "PATCH",
    token: adminA,
    body: { hostId: "local" },
  });
  assert.equal(movedBack.status, 200, JSON.stringify(movedBack.data));
  assert.equal(movedBack.data.hostId, "local");

  const badHost = await apiJson(appA.base, "/api/agents", {
    method: "POST",
    token: adminA,
    body: { username: "bad-peer-host", runtime: "script", hostId: "peer:node_missing" },
  });
  assert.equal(badHost.status, 400);

  const removedPeer = await apiJson(appA.base, `/api/peers/${encodeURIComponent(infoB.data.node.nodeId)}`, {
    method: "DELETE",
    token: adminA,
  });
  assert.equal(removedPeer.status, 200, JSON.stringify(removedPeer.data));
  const bAfterUnpair = await apiJson(appB.base, "/api/node", { token: adminB });
  assert.equal(
    bAfterUnpair.data.peers.some((peer) => peer.nodeId === infoA.data.node.nodeId),
    false,
    "removing a peer should unpair both sides",
  );
});
