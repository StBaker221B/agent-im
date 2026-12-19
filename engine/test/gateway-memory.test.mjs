import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBus } from "./helpers/fake-bus.mjs";
import { createGatewayFromConfig } from "./helpers/supervisor.mjs";
import { TurnStore } from "../../app/turns.mjs";
import { MemoryBroker } from "../../app/agent-shared-memory.mjs";
import { buildAgentPrompt } from "../src/reply.mjs";

const HUMAN = "@admin:fake";
const AGENT = "@agent:fake";
const ROOM_A = "!a:fake";
const ROOM_B = "!b:fake";
const ROOM_C = "!c:fake";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${typeof label === "function" ? label() : label}`);
}

class MemoryMockRuntime {
  constructor({ block = false } = {}) {
    this.calls = [];
    this.ensured = [];
    this.capabilityOverrides = {};
    this.block = block;
    this.gates = [];
    this.active = 0;
    this.maxConcurrent = 0;
  }

  capabilities() {
    return {
      streaming: false,
      interrupt: true,
      resume: true,
      approval: false,
      tools: false,
      multi_session: true,
      ...this.capabilityOverrides,
    };
  }

  async ensureSession(ctx) {
    const session = {
      key: `${ctx.laneKey ?? `${ctx.roomId}/${ctx.threadId}`}`,
      agentId: AGENT,
      instance: this.ensured.length + 1,
    };
    this.ensured.push({ ...ctx, instance: session.instance });
    return session;
  }

  async *send(session, envelope) {
    const prompt = buildAgentPrompt(envelope);
    this.calls.push({
      eventId: envelope.message.id,
      roomId: envelope.message.roomId,
      text: envelope.message.text,
      prompt,
      sharedMemory: envelope.sharedMemory ?? null,
      sessionInstance: session.instance,
    });
    this.active += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.active);
    try {
      if (this.block) await new Promise((resolve) => this.gates.push(resolve));
      const message = String(envelope.message.text ?? "");
      let reply = "收到。";
      if (message.includes("info1")) {
        reply = "已记录 info1\nMEMORY: fact | info1 | info1 payload";
      } else if (message.includes("info2")) {
        reply = "已记录 info2\nMEMORY: fact | info2 | info2 payload";
      } else if (message.includes("改名")) {
        reply = "已更新身份\nMEMORY: profile | displayName | 研究助手";
      }
      yield { type: "message", text: reply };
      yield { type: "turn_end", text: reply, sessionId: session.key };
    } finally {
      this.active -= 1;
    }
  }

  async interrupt() {}

  releaseAll() {
    this.gates.splice(0).forEach((resolve) => resolve());
  }
}

async function setup(t, { mode = "mock", parallelism = 2, nodeParallelism = 2, block = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-memory-gateway-"));
  const agentHome = join(dir, "agent-home");
  const auditEvents = [];
  const broker = new MemoryBroker({
    agentHomeFor: (agentId) => (agentId === AGENT ? agentHome : null),
    audit: { write: (event) => auditEvents.push(event) },
    autoRetry: false,
  });
  const bus = new FakeBus({
    users: [
      { id: HUMAN, kind: "human" },
      { id: AGENT, kind: "agent" },
    ],
    rooms: [ROOM_A, ROOM_B, ROOM_C].map((id) => ({ id, members: [HUMAN, AGENT] })),
  });
  const runtime = new MemoryMockRuntime({ block });
  const turnStore = new TurnStore(join(dir, "turns.json"));
  const config = {
    transport: "fake",
    rooms: [ROOM_A, ROOM_B, ROOM_C],
    humans: [HUMAN],
    quietWindowMs: 20,
    maxTurnMs: 2000,
    syncTimeoutMs: 20,
    tickMs: 20,
    statePath: join(dir, "gateway-state.json"),
    auditPath: join(dir, "audit.jsonl"),
    agents: [
      {
        id: AGENT,
        runtime: "claude",
        roles: ["coder"],
        wakePolicy: "mention_or_reply",
      },
    ],
  };
  const built = await createGatewayFromConfig(config, {
    bus,
    runtimes: new Map([[AGENT, runtime]]),
    busMode: true,
    turnStore,
    laneSchedulerMode: mode,
    agentParallelismProvider: () => parallelism,
    nodeParallelism,
    sharedMemory: broker,
    audit: {
      write(event) {
        auditEvents.push(event);
      },
    },
  });
  await built.gateway.start();
  t.after(async () => {
    broker.close();
    await built.gateway.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = async (roomId, text) => {
    const result = await bus.clientFor(HUMAN).send(roomId, {
      text,
      mentions: [AGENT],
    });
    return result.eventId;
  };
  return { ...built, bus, runtime, broker, agentHome, auditEvents, send, dir, turnStore };
}

test("memory-parallel-ac-publish", async (t) => {
  const { runtime, broker, send, gateway } = await setup(t);
  const rawA = "raw-a-only 请记住 info1";
  const rawB = "raw-b-only 请记住 info2";
  await send(ROOM_A, rawA);
  await send(ROOM_B, rawB);
  await waitFor(async () => {
    const snap = await broker.snapshot(AGENT);
    return snap.memoryVersion === 2 && gateway.laneScheduler.snapshot().activeSlots === 0;
  }, "both lane memories committed");
  const firstA = runtime.calls.find((call) => call.roomId === ROOM_A);
  const firstB = runtime.calls.find((call) => call.roomId === ROOM_B);
  assert.ok(firstA && firstB);
  // The two lanes used independent sessions and neither prompt has the other's raw transcript.
  assert.notEqual(firstA.sessionInstance, firstB.sessionInstance);
  assert.equal(firstA.prompt.includes("raw-b-only"), false);
  assert.equal(firstB.prompt.includes("raw-a-only"), false);

  await send(ROOM_A, "A 后续汇总");
  await waitFor(
    () => runtime.calls.filter((call) => call.roomId === ROOM_A).length === 2,
    "A follow-up call",
  );
  await send(ROOM_B, "B 后续汇总");
  await waitFor(
    () => runtime.calls.filter((call) => call.roomId === ROOM_B).length === 2,
    "B follow-up call",
  );
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "lanes idle");
  const followA = runtime.calls.filter((call) => call.roomId === ROOM_A)[1];
  const followB = runtime.calls.filter((call) => call.roomId === ROOM_B)[1];
  for (const follow of [followA, followB]) {
    assert.ok(follow.sharedMemory.memoryVersion >= 2);
    assert.equal(
      follow.sharedMemory.entries.some((entry) => entry.summary.includes("info1")),
      true,
    );
    assert.equal(
      follow.sharedMemory.entries.some((entry) => entry.summary.includes("info2")),
      true,
    );
    assert.equal(follow.prompt.includes("Shared memory"), true);
    assert.equal(follow.prompt.includes("info1 payload"), true);
    assert.equal(follow.prompt.includes("info2 payload"), true);
  }
  assert.equal(followA.prompt.includes("raw-b-only"), false);
  assert.equal(followB.prompt.includes("raw-a-only"), false);
  const auditCommits = broker
    .storeFor(AGENT)
    .entries.filter((entry) => entry.seq <= 2)
    .map((entry) => entry.turnId);
  assert.equal(auditCommits.length, 2);
  assert.equal(new Set(auditCommits).size, 2);
});

test("memory-profile-visible-next-turn", async (t) => {
  const { runtime, broker, send, gateway } = await setup(t);
  await send(ROOM_A, "请改名");
  await waitFor(async () => {
    const snap = await broker.snapshot(AGENT);
    return snap.memoryVersion === 1 && gateway.laneScheduler.snapshot().activeSlots === 0;
  }, "profile memory committed");
  const first = runtime.calls[0];
  assert.equal(first.sharedMemory.memoryVersion, 0);
  assert.equal(first.sharedMemory.entries.length, 0);
  await send(ROOM_A, "第二轮：你的名字是什么");
  await waitFor(
    () => runtime.calls.filter((call) => call.roomId === ROOM_A).length === 2,
    "second turn call",
  );
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "lanes idle");
  const second = runtime.calls.filter((call) => call.roomId === ROOM_A)[1];
  assert.equal(second.sharedMemory.profile.displayName, "研究助手");
  assert.ok(second.sharedMemory.memoryVersion >= 1);
  assert.equal(second.prompt.includes("displayName: 研究助手"), true);
});

test("memory-serial-mode-uses-same-broker", async (t) => {
  const { runtime, broker, send, gateway } = await setup(t, { mode: "off", parallelism: 1 });
  assert.equal(gateway.laneScheduler, null);
  await send(ROOM_A, "请改名");
  await waitFor(async () => (await broker.snapshot(AGENT)).memoryVersion === 1, "serial profile commit");
  await send(ROOM_A, "第二轮：你的名字是什么");
  await waitFor(
    () => runtime.calls.filter((call) => call.roomId === ROOM_A).length === 2,
    "serial second turn",
  );
  const second = runtime.calls.filter((call) => call.roomId === ROOM_A)[1];
  assert.equal(second.sharedMemory.profile.displayName, "研究助手");
  assert.equal(second.prompt.includes("displayName: 研究助手"), true);
});

test("memory-commit-failure-does-not-duplicate-reply", async (t) => {
  const { runtime, broker, send, gateway, bus } = await setup(t);
  const store = broker.storeFor(AGENT);
  const originalCommit = store.commit.bind(store);
  let failures = 1;
  store.commit = (payload) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("simulated commit failure");
    }
    return originalCommit(payload);
  };
  await send(ROOM_A, "请记住 info1");
  await waitFor(
    () =>
      broker.pendingCount() === 1 &&
      runtime.calls.length === 1 &&
      gateway.laneScheduler.snapshot().activeSlots === 0,
    "turn completed with pending commit",
  );
  assert.equal(runtime.calls.length, 1);
  assert.equal(broker.pendingCount(), 1);
  const agentRepliesBefore = bus.events.filter((ev) => ev.sender === AGENT).length;
  assert.equal(agentRepliesBefore, 1);
  const flushed = await broker.flushPending();
  assert.equal(flushed[0].status, "committed");
  assert.equal(broker.pendingCount(), 0);
  await sleep(50);
  assert.equal(runtime.calls.length, 1);
  assert.equal(bus.events.filter((ev) => ev.sender === AGENT).length, agentRepliesBefore);
  const snap = await broker.snapshot(AGENT);
  assert.equal(snap.memoryVersion, 1);
  assert.equal(snap.entries.length, 1);
  assert.equal(snap.entries[0].summary.includes("info1"), true);
});

test("memory-broker-close-forces-effective-1-and-skips-commit", async (t) => {
  const { runtime, broker, send, gateway, auditEvents } = await setup(t, {
    block: true,
    parallelism: 2,
    nodeParallelism: 2,
  });
  broker.close();
  assert.equal(broker.isClosed(), true);
  const gate = gateway.parallelismGateState();
  assert.equal(gate.effectiveParallelism, 1);
  assert.equal(gate.blockedReason, "memory_broker_closed");
  assert.equal(gate.missing.includes("shared_memory"), true);
  await send(ROOM_A, "info1 after close");
  await send(ROOM_B, "info2 after close");
  await waitFor(() => runtime.calls.length === 1, "first serialized call");
  await sleep(80);
  assert.equal(runtime.calls.length, 1, "second lane must wait when broker is closed");
  assert.equal(runtime.maxConcurrent, 1);
  assert.equal(
    auditEvents.some(
      (event) =>
        event.kind === "parallel_degraded" &&
        event.agentId === AGENT &&
        event.reason === "memory_broker_closed" &&
        event.effectiveParallelism === 1,
    ),
    true,
  );
  runtime.releaseAll();
  await waitFor(() => runtime.calls.length === 2, "second call after first completes");
  runtime.releaseAll();
  await waitFor(
    () =>
      gateway.laneScheduler.snapshot().activeSlots === 0 &&
      gateway.laneScheduler.snapshot().lanes.every((lane) => !lane.waiting && !lane.coalesced),
    "serialized lanes idle",
  );
  const store = broker.storeFor(AGENT);
  assert.equal(store.entries.length, 0, "closed broker must not append memory logs");
});

test("memory-base-version-captured-and-committed", async (t) => {
  const { runtime, broker, send, gateway, turnStore, auditEvents } = await setup(t, {
    block: true,
    parallelism: 2,
    nodeParallelism: 2,
  });
  await send(ROOM_A, "info1");
  await send(ROOM_B, "info2");
  await waitFor(() => runtime.calls.length === 2, "two lanes injected at baseVersion 0");
  runtime.releaseAll();
  await waitFor(async () => {
    const snap = await broker.snapshot(AGENT);
    return snap.memoryVersion === 2 && gateway.laneScheduler.snapshot().activeSlots === 0;
  }, "both concurrent turns committed");
  const turns = turnStore.turns.filter((turn) => turn.status === "sent");
  assert.equal(turns.length, 2);
  assert.equal(
    turns.every((turn) => turn.baseVersion === 0),
    true,
  );
  const store = broker.storeFor(AGENT);
  assert.equal(store.entries.length, 2);
  assert.equal(
    store.entries.every((entry) => entry.baseVersion === 0),
    true,
  );
  const commitRecords = [...store.commits.values()];
  assert.equal(
    commitRecords.every((record) => record.baseVersion === 0),
    true,
  );
  const committedAudits = auditEvents.filter((event) => event.kind === "memory_committed");
  assert.equal(committedAudits.length >= 2, true);
  assert.equal(
    committedAudits.some((event) => event.baseVersionStale === true && event.baseVersion === 0),
    true,
  );

  await send(ROOM_A, "A 后续汇总");
  await waitFor(
    () => runtime.calls.filter((call) => call.roomId === ROOM_A).length === 2,
    "follow-up injected at advanced memoryVersion",
  );
  runtime.releaseAll();
  await waitFor(async () => {
    const snap = await broker.snapshot(AGENT);
    return snap.memoryVersion >= 3;
  }, "follow-up turn committed");
  const followTurn = turnStore.turns.find(
    (turn) => turn.agentId === AGENT && turn.status === "sent" && turn.baseVersion === 2,
  );
  assert.ok(followTurn, "follow-up turn records captured baseVersion=2");
  const followEntry = store.entries.at(-1);
  assert.equal(followEntry.baseVersion, 2);
});
