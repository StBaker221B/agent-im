import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayClient } from "../gateway-client.mjs";
import { createMemoryTransportPair } from "../gateway-ipc.mjs";
import { startGatewayProcess } from "../gateway-process.mjs";
import { TurnStore } from "../turns.mjs";

const HUMAN_ID = "@human:local";
const AGENT_ID = "@agent:local";
const ROOM_ID = "!room:local";

function makeLease({ ok = true } = {}) {
  return {
    acquired: 0,
    released: 0,
    heartbeats: 0,
    acquire() {
      this.acquired += 1;
      return ok ? { ok: true } : { ok: false, holder: { pid: 999, hostname: "test-host" } };
    },
    heartbeat() {
      this.heartbeats += 1;
      return true;
    },
    release() {
      this.released += 1;
      return true;
    },
  };
}

function makeFakeHost({ dataDir }) {
  const engineAgent = {
    id: AGENT_ID,
    paused: false,
    displayName: "Agent",
    roles: ["reviewer"],
    wakePolicy: "human_all",
    role: "generic",
  };
  const engine = { agents: new Map([[AGENT_ID, engineAgent]]) };
  const runtimes = new Map([[AGENT_ID, { capabilities: () => ({ streaming: true, tools: true }) }]]);
  const audit = {
    writes: [],
    write(entry) {
      this.writes.push(structuredClone(entry));
    },
  };
  const gateway = {
    running: false,
    rooms: [ROOM_ID],
    audit,
    async health() {
      return { running: this.running, rooms: [...this.rooms], since: {}, agents: {} };
    },
    parallelismGateState() {
      return {
        configuredMode: "production",
        effectiveMode: "production",
        featureState: "p3_production",
        effectiveParallelism: 2,
      };
    },
    drainForFallback(params) {
      return {
        ok: true,
        featureState: "rollback",
        effectiveParallelism: 1,
        reason: params.reason,
      };
    },
    resolveToolGateTurn(params) {
      calls.push(["resolveToolGateTurn", params]);
      return {
        ok: true,
        laneScoped: true,
        turnId: "turn-ipc",
        laneKey: params.laneKey,
        slotId: params.slotId,
      };
    },
    async externalSend(agentId, params) {
      calls.push(["externalSend", agentId, params]);
      return { action: "message", sent: true, eventId: "$ext1", roomId: params.roomId };
    },
    async externalSendMedia(agentId, params) {
      calls.push(["externalSendMedia", agentId, params]);
      return {
        eventId: "$media1",
        roomId: params.roomId,
        threadId: "main",
        msgtype: "m.image",
        url: "mxc://localhost/m1",
        fileInfo: { mimetype: params.contentType, size: params.bytes.length, name: params.filename },
        mentions: params.mentions ?? [],
        createdAt: 123,
      };
    },
  };
  const calls = [];
  const host = {
    engine,
    runtimes,
    gateway,
    calls,
    turnStore: new TurnStore(join(dataDir, "turns.json")),
    async start() {
      gateway.running = true;
      calls.push(["start"]);
    },
    async stop() {
      gateway.running = false;
      calls.push(["stop"]);
    },
    async kill() {
      calls.push(["kill"]);
    },
    async resume() {
      calls.push(["resume"]);
    },
    async attachAgent(agent) {
      calls.push(["attachAgent", agent.id]);
      engine.agents.set(agent.id, {
        id: agent.id,
        paused: agent.status === "paused",
        displayName: agent.displayName,
        roles: agent.roles ?? [],
        wakePolicy: agent.wakePolicy ?? "human_all",
        role: agent.role ?? "generic",
      });
      runtimes.set(agent.id, { capabilities: () => ({ streaming: true, tools: true }) });
    },
    async updateAgent(agent) {
      calls.push(["updateAgent", agent.id]);
      const entry = engine.agents.get(agent.id);
      if (entry) entry.displayName = agent.displayName;
    },
    async removeAgent(agentId) {
      calls.push(["removeAgent", agentId]);
      engine.agents.delete(agentId);
      runtimes.delete(agentId);
    },
    async attachRoom(roomId, mode) {
      calls.push(["attachRoom", roomId, mode]);
      if (!gateway.rooms.includes(roomId)) gateway.rooms.push(roomId);
    },
    async syncRoom(roomId) {
      calls.push(["syncRoom", roomId]);
    },
    async removeRoomMember(roomId, agentId) {
      calls.push(["removeRoomMember", roomId, agentId]);
    },
    async removeRoom(roomId) {
      calls.push(["removeRoom", roomId]);
      gateway.rooms = gateway.rooms.filter((id) => id !== roomId);
    },
    async resetAgentSession(agentId) {
      calls.push(["resetAgentSession", agentId]);
      return true;
    },
    setRoomMode(roomId, mode) {
      calls.push(["setRoomMode", roomId, mode]);
    },
    setKind(id, kind) {
      calls.push(["setKind", id, kind]);
    },
    agentStatus(agentId) {
      return agentId === AGENT_ID || engine.agents.has(agentId) ? "idle" : "offline";
    },
    roomActivity(roomId) {
      if (roomId !== ROOM_ID) return { floor: null, queued: [], states: {} };
      return { floor: HUMAN_ID, queued: [], states: { [AGENT_ID]: "idle" } };
    },
  };
  return host;
}

function fakeStore() {
  return {
    state: { agents: [], rooms: [] },
    agent: () => null,
    room: () => null,
  };
}

async function setup(t, { lease = makeLease() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-gateway-ipc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pair = createMemoryTransportPair();
  t.after(() => pair.a.close());
  const seen = {
    audits: [],
    events: [],
    turnEnds: [],
    toolGateEnds: [],
  };
  const handlers = {
    onEvent: (payload) => seen.events.push(payload),
    onAudit: (entry) => seen.audits.push(entry),
    onTurnEnd: async (payload) => {
      seen.turnEnds.push(payload);
    },
    onToolGateTurnEnd: async (payload) => {
      seen.toolGateEnds.push(payload);
    },
    onTaskCreate: async (payload) => ({ id: "task-1", title: payload.title }),
    onTaskDone: async (payload) => ({ id: payload.taskId, status: "done" }),
    onTaskBlocked: async (payload) => ({ id: payload.taskId, status: "blocked" }),
    onTaskFailed: async (payload) => ({ id: payload.taskId, status: "failed" }),
    onTaskAwaiting: async () => {
      throw Object.assign(new Error("awaiting boom"), { code: "boom" });
    },
    onTaskClaim: async (payload) => ({
      task: { id: payload.taskId, assignee: payload.agentId },
    }),
    onTaskRelease: async (payload) => ({ task: { id: payload.taskId, claim: null } }),
    onRoomRequest: async (payload) => ({ room: { id: "!new:local" }, name: payload.roomName }),
    onArtifact: async (payload) => ({ artifact: { id: "art-1", kind: payload.kind } }),
    resolveExecution: async (payload) => ({
      execution: {
        taskId: payload.taskId,
        workspaceId: "ws",
        cwd: "/tmp/ws",
        mode: "rw",
        claimEpoch: 1,
        readOnly: false,
        extraArgs: [],
      },
      claimantAgentId: payload.agentId,
      blocker: null,
    }),
    renewLease: async (payload) => ({ ok: true, taskId: payload.taskId }),
    releaseLease: async (payload) => ({ ok: true, taskId: payload.taskId }),
  };
  const client = createGatewayClient({
    transport: pair.a,
    dataDir: dir,
    handlers,
    log: () => {},
    readyTimeoutMs: 2_000,
    requestTimeoutMs: 2_000,
  });
  let fake = null;
  let hostOptions = null;
  const createHostFn = async (options) => {
    hostOptions = options;
    fake = makeFakeHost({ dataDir: dir });
    return fake;
  };
  const server = await startGatewayProcess({
    transport: pair.b,
    createStoreFn: fakeStore,
    createHostFn,
    createLease: () => lease,
    statusIntervalMs: 0,
    callbackTimeoutMs: 2_000,
    log: () => {},
  });
  return { dir, pair, client, server, fake, hostOptions, lease, seen };
}

test("facade starts the child, mirrors status and forwards events/audit", async (t) => {
  const ctx = await setup(t);
  await ctx.client.start();

  assert.deepEqual(ctx.fake.calls, [["start"]]);
  assert.equal(ctx.client.gateway.running, true);
  assert.equal(ctx.client.agentStatus(AGENT_ID), "idle");
  assert.deepEqual(ctx.client.runtimes.get(AGENT_ID).capabilities(), { streaming: true, tools: true });
  assert.deepEqual(ctx.client.roomActivity(ROOM_ID).states, { [AGENT_ID]: "idle" });
  assert.equal(ctx.client.roomActivity("!other:local").floor, null);
  assert.equal(ctx.lease.acquired, 1);
  assert.equal(ctx.lease.released, 0);

  const engineAgent = ctx.client.engine.agents.get(AGENT_ID);
  assert.equal(engineAgent.paused, false);
  assert.equal(engineAgent.displayName, "Agent");

  ctx.hostOptions.onEvent({ type: "text_delta", agentId: AGENT_ID, text: "hi" });
  await ctx.client.request("host.snapshot");
  assert.equal(ctx.seen.events.length, 1);
  assert.equal(ctx.seen.events[0].type, "text_delta");

  ctx.fake.gateway.audit.write({ kind: "child_audit" });
  await ctx.client.request("host.snapshot");
  assert.ok(ctx.seen.audits.some((entry) => entry.kind === "child_audit"));

  ctx.client.gateway.audit.write({ kind: "parent_audit" });
  await ctx.client.request("host.snapshot");
  assert.ok(ctx.fake.gateway.audit.writes.some((entry) => entry.kind === "parent_audit"));
  assert.ok(ctx.seen.audits.some((entry) => entry.kind === "parent_audit"));

  const health = await ctx.client.gateway.health();
  assert.equal(health.running, true);
  assert.deepEqual(health.rooms, [ROOM_ID]);
  const parallelismGate = await ctx.client.gateway.parallelismGateState();
  assert.equal(parallelismGate.featureState, "p3_production");
  assert.equal(parallelismGate.effectiveParallelism, 2);
  const rollback = await ctx.client.gateway.drainForFallback({ reason: "ipc rollback" });
  assert.equal(rollback.featureState, "rollback");
  assert.equal(rollback.reason, "ipc rollback");
  const resolved = await ctx.client.gateway.resolveToolGateTurn({
    agentId: AGENT_ID,
    laneKey: `${AGENT_ID}|${ROOM_ID}|main`,
    slotId: "lane-session-1",
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.turnId, "turn-ipc");
  await ctx.hostOptions.onToolGateTurnEnd({ agentId: AGENT_ID, turnId: "turn-ipc" });
  assert.equal(ctx.seen.toolGateEnds[0].turnId, "turn-ipc");

  await ctx.client.stop();
  assert.equal(ctx.client.gateway.running, false);
  assert.equal(ctx.lease.released, 0);
  assert.ok(ctx.fake.calls.some(([name]) => name === "stop"));
  assert.equal(await ctx.client.close(), true);
  assert.equal(ctx.lease.released, 1);
});

test("facade mirrors agent/room mutations and forwards engine property writes", async (t) => {
  const ctx = await setup(t);
  await ctx.client.start();

  const newAgent = {
    id: "@new:local",
    name: "new",
    displayName: "New",
    status: "active",
    roles: ["coder"],
    wakePolicy: "human_all",
    role: "coder",
  };
  await ctx.client.attachAgent(newAgent);
  const newMirror = ctx.client.engine.agents.get(newAgent.id);
  assert.equal(newMirror.paused, false);
  assert.equal(newMirror.displayName, "New");
  assert.equal(ctx.client.agentStatus(newAgent.id), "idle");

  newMirror.displayName = "New2";
  newMirror.paused = true;
  await ctx.client.request("host.snapshot");
  assert.equal(ctx.fake.engine.agents.get(newAgent.id).displayName, "New2");
  assert.equal(ctx.fake.engine.agents.get(newAgent.id).paused, true);
  assert.equal(ctx.client.engine.agents.get(newAgent.id).paused, true);

  await ctx.client.updateAgent({ ...newAgent, displayName: "New3" });
  assert.equal(ctx.fake.engine.agents.get(newAgent.id).displayName, "New3");

  await ctx.client.attachRoom("!room2:local", "discussion", { id: "!room2:local", dailyBudgetUsd: 5 });
  assert.ok(
    ctx.fake.calls.some(
      ([name, id, mode]) => name === "attachRoom" && id === "!room2:local" && mode === "discussion",
    ),
  );
  await ctx.client.syncRoom("!room2:local");
  await ctx.client.setRoomMode("!room2:local", "brief");
  await ctx.client.setKind("@user:local", "human");
  await ctx.client.removeRoomMember("!room2:local", newAgent.id);
  assert.equal(await ctx.client.resetAgentSession(newAgent.id), true);

  await ctx.client.removeAgent(newAgent.id);
  assert.equal(ctx.client.engine.agents.has(newAgent.id), false);

  await ctx.client.removeRoom("!room2:local");
  assert.ok(ctx.fake.calls.some(([name, id]) => name === "removeRoom" && id === "!room2:local"));

  await ctx.client.kill();
  await ctx.client.resume();
  assert.ok(ctx.fake.calls.some(([name]) => name === "kill"));
  assert.ok(ctx.fake.calls.some(([name]) => name === "resume"));

  await ctx.client.stop();
  await ctx.client.close();
});

test("turn store reads the child snapshot and mutations round-trip", async (t) => {
  const ctx = await setup(t);
  await ctx.client.start();

  const created = ctx.fake.turnStore.create({
    roomId: ROOM_ID,
    triggerEventId: "$event-1",
    agentId: AGENT_ID,
  });
  await ctx.client.request("host.snapshot");
  assert.equal(ctx.client.turnStore.turns.length, 1);
  assert.equal(ctx.client.turnStore.get(created.id).status, "received");

  const granted = await ctx.client.turnStore.update(created.id, { status: "granted" });
  assert.equal(granted.status, "granted");
  assert.equal(ctx.client.turnStore.get(created.id).status, "granted");
  assert.equal(ctx.client.turnStore.findActive({ roomId: ROOM_ID, agentId: AGENT_ID }), null);

  await assert.rejects(
    ctx.client.turnStore.update(created.id, { status: "received" }),
    /bad turn transition/,
  );

  const second = await ctx.client.turnStore.create({
    roomId: ROOM_ID,
    triggerEventId: "$event-2",
    agentId: AGENT_ID,
  });
  assert.ok(second.id.startsWith("turn-"));
  assert.equal(ctx.fake.turnStore.get(second.id).status, "received");

  ctx.fake.turnStore.update(second.id, { status: "running" });
  await ctx.client.request("host.snapshot");
  assert.equal(ctx.client.turnStore.get(second.id).status, "running");

  assert.equal(await ctx.client.turnStore.markStale({ olderThanMs: 3_600_000 }), 0);

  await ctx.client.stop();
  await ctx.client.close();
});

test("gateway callbacks round-trip results and errors through the parent", async (t) => {
  const ctx = await setup(t);
  await ctx.client.start();

  const made = await ctx.hostOptions.onTaskCreate({ agentId: AGENT_ID, title: "Investigate" });
  assert.deepEqual(made, { id: "task-1", title: "Investigate" });

  const done = await ctx.hostOptions.onTaskDone({ taskId: made.id, agentId: AGENT_ID, summary: "ok" });
  assert.deepEqual(done, { id: made.id, status: "done" });

  const claimed = await ctx.hostOptions.onTaskClaim({
    agentId: AGENT_ID,
    roomId: ROOM_ID,
    threadId: "main",
    taskId: made.id,
  });
  assert.deepEqual(claimed, { task: { id: made.id, assignee: AGENT_ID } });
  const released = await ctx.hostOptions.onTaskRelease({
    agentId: AGENT_ID,
    roomId: ROOM_ID,
    threadId: "main",
    taskId: made.id,
  });
  assert.deepEqual(released, { task: { id: made.id, claim: null } });

  const room = await ctx.hostOptions.onRoomRequest({
    agentId: AGENT_ID,
    roomKind: "group",
    roomName: "new room",
    targets: [HUMAN_ID],
  });
  assert.deepEqual(room, { room: { id: "!new:local" }, name: "new room" });

  const artifact = await ctx.hostOptions.onArtifact({
    agentId: AGENT_ID,
    roomId: ROOM_ID,
    taskId: made.id,
    kind: "file",
    ref: "x",
    title: "x",
  });
  assert.deepEqual(artifact, { artifact: { id: "art-1", kind: "file" } });

  await ctx.hostOptions.onTurnEnd({ agentId: AGENT_ID, roomId: ROOM_ID });
  assert.equal(ctx.seen.turnEnds.length, 1);

  await assert.rejects(
    ctx.hostOptions.onTaskAwaiting({ taskId: made.id, agentId: AGENT_ID, summary: "?" }),
    /awaiting boom/,
  );

  await ctx.client.stop();
  await ctx.client.close();
});

test("lease conflict makes the child fail before createHost and rejects start", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-gateway-lease-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pair = createMemoryTransportPair();
  t.after(() => pair.a.close());
  const client = createGatewayClient({
    transport: pair.a,
    dataDir: dir,
    log: () => {},
    readyTimeoutMs: 2_000,
    requestTimeoutMs: 2_000,
  });
  let hostCreated = false;
  const lease = makeLease({ ok: false });
  const server = startGatewayProcess({
    transport: pair.b,
    createStoreFn: fakeStore,
    createHostFn: async () => {
      hostCreated = true;
      return makeFakeHost({ dataDir: dir });
    },
    createLease: () => lease,
    statusIntervalMs: 0,
    log: () => {},
  });
  await assert.rejects(server, /lease/);
  assert.equal(hostCreated, false);
  await assert.rejects(client.start(), /lease/);
  assert.equal(lease.acquired, 1);
  assert.equal(lease.released, 0);
});

test("child exit rejects pending requests and later starts", async (t) => {
  const ctx = await setup(t);
  await ctx.client.start();

  const pending = ctx.client.request("host.snapshot");
  ctx.pair.b.close();
  await assert.rejects(pending, /exited/);
  await assert.rejects(ctx.client.start(), /not running|exited/);
  assert.equal(await ctx.client.stop(), false);
  await waitFor(() => ctx.lease.released === 1);
});

async function waitFor(check, timeoutMs = 1_000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met before timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("auto-restarts the child and reattaches after an unexpected exit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-gateway-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pairs = [];
  let spawns = 0;
  const spawn = () => {
    spawns += 1;
    const pair = createMemoryTransportPair();
    pairs.push(pair);
    void startGatewayProcess({
      transport: pair.b,
      createStoreFn: fakeStore,
      createHostFn: async () => makeFakeHost({ dataDir: dir }),
      createLease: () => makeLease(),
      statusIntervalMs: 0,
      log: () => {},
    });
    return pair.a;
  };
  const first = spawn();
  const restarts = [];
  const client = createGatewayClient({
    transport: first,
    transportFactory: async () => spawn(),
    autoRestart: true,
    restartDelayMs: 20,
    dataDir: dir,
    log: () => {},
    readyTimeoutMs: 2_000,
    requestTimeoutMs: 2_000,
    handlers: { onRestart: (info) => restarts.push(info) },
  });
  t.after(() => client.close());
  await client.start();
  assert.equal(client.gateway.running, true);
  assert.equal(spawns, 1);

  pairs[0].b.close();
  await waitFor(() => spawns === 2 && client.gateway.running, 2_000);
  assert.deepEqual(restarts, [{ count: 1 }]);
  await client.close();
});

test("child execution and lease callbacks round-trip through the parent", async (t) => {
  const ctx = await setup(t);
  await ctx.client.start();

  const resolved = await ctx.hostOptions.executionProvider({
    agentId: AGENT_ID,
    roomId: ROOM_ID,
    taskId: "task-1",
  });
  assert.equal(resolved.execution.cwd, "/tmp/ws");
  assert.equal(resolved.claimantAgentId, AGENT_ID);
  assert.equal(resolved.blocker, null);

  assert.deepEqual(
    await ctx.hostOptions.onLeaseRenew({ taskId: "task-1", agentId: AGENT_ID, claimEpoch: 1 }),
    { ok: true, taskId: "task-1" },
  );
  assert.deepEqual(
    await ctx.hostOptions.onLeaseRelease({
      taskId: "task-1",
      agentId: AGENT_ID,
      claimEpoch: 1,
      reason: "done",
    }),
    { ok: true, taskId: "task-1" },
  );

  await ctx.client.close();
});

test("facade bridges external send and media upload over IPC with base64 bytes", async (t) => {
  const ctx = await setup(t);
  await ctx.client.start();
  const sent = await ctx.client.gateway.externalSend(AGENT_ID, {
    roomId: ROOM_ID,
    threadId: "main",
    text: "hello",
    taskId: null,
    correlationId: "c1",
  });
  assert.equal(sent.eventId, "$ext1");
  const media = await ctx.client.gateway.externalSendMedia(AGENT_ID, {
    roomId: ROOM_ID,
    filename: "a.txt",
    contentType: "text/plain",
    bytes: Buffer.from([0, 1, 2, 255, 254]),
    caption: "hi @human",
    mentions: [HUMAN_ID],
    correlationId: "c2",
  });
  assert.equal(media.eventId, "$media1");
  assert.equal(media.fileInfo.size, 5);
  const sendCalls = ctx.fake.calls.filter(([name]) => name === "externalSend");
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0][2].text, "hello");
  const mediaCalls = ctx.fake.calls.filter(([name]) => name === "externalSendMedia");
  assert.equal(mediaCalls.length, 1);
  assert.equal(Buffer.isBuffer(mediaCalls[0][2].bytes), true);
  assert.deepEqual([...mediaCalls[0][2].bytes], [0, 1, 2, 255, 254]);
  assert.equal(mediaCalls[0][2].caption, "hi @human");
  assert.deepEqual(mediaCalls[0][2].mentions, [HUMAN_ID]);
  await ctx.client.close();
});
