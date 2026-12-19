import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBus } from "./helpers/fake-bus.mjs";
import { createGatewayFromConfig } from "./helpers/supervisor.mjs";
import { TurnStore } from "../../app/turns.mjs";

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

async function waitPoolIdle(gateway, timeoutMs = 5000) {
  await waitFor(
    () => {
      const pool = gateway.lanePools.get(AGENT);
      if (!pool) return true;
      return pool.snapshot().slots.every((slot) => slot.activeJobs === 0);
    },
    "lane pool idle",
    timeoutMs,
  );
}

class LaneMockRuntime {
  constructor({ block = false, reply = () => "PASS", capabilities = {} } = {}) {
    this.block = block;
    this.reply = reply;
    this.capabilityOverrides = capabilities;
    this.calls = [];
    this.gates = [];
    this.interrupted = [];
    this.ensured = [];
    this.failNext = false;
    this.blockEnsure = false;
    this.ensureGates = [];
    this.sessionsBySlot = new Map();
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
    const cacheKey = ctx.slotId ?? `${ctx.roomId}/${ctx.threadId}`;
    let session = this.sessionsBySlot.get(cacheKey);
    if (!session) {
      session = {
        key: `${ctx.roomId}/${ctx.threadId}`,
        agentId: AGENT,
        instance: this.ensured.length + 1,
      };
      this.sessionsBySlot.set(cacheKey, session);
    }
    this.ensured.push({ ...ctx, instance: session.instance });
    if (this.blockEnsure) {
      await new Promise((resolve) => this.ensureGates.push(resolve));
    }
    return session;
  }

  async *send(session, envelope) {
    const call = {
      eventId: envelope.message.id,
      roomId: envelope.message.roomId,
      threadId: envelope.message.threadId ?? "main",
      intent: envelope.message.intent ?? null,
      automation: envelope.message.automation ?? null,
      text: envelope.message.text ?? "",
      session: session.key,
      sessionInstance: session.instance,
      pendingDirectMentions: (envelope.pendingDirectMentions ?? []).map((item) => item.id),
    };
    this.calls.push(call);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("mock runtime failed");
    }
    if (this.block) {
      await new Promise((resolve) => this.gates.push(resolve));
    }
    const text = this.reply(envelope, this.calls.length);
    yield { type: "message", text };
    yield { type: "turn_end", text, sessionId: session.key };
  }

  async interrupt(session) {
    this.interrupted.push(session?.key ?? null);
  }

  releaseAll() {
    this.gates.splice(0).forEach((resolve) => resolve());
  }

  releaseEnsure() {
    this.ensureGates.splice(0).forEach((resolve) => resolve());
  }
}

async function setup(
  t,
  {
    block = true,
    parallelism = 2,
    nodeParallelism = 2,
    mode = "mock",
    capabilities = {},
    auditEvents = null,
    toolGateEndEvents = null,
    runtimeDrainTimeoutMs = 5_000,
    parallelismConfig = null,
    featureState = null,
    sharedMemory = null,
    requireToolGate = false,
    budgetCheck = null,
    extraRooms = [],
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-lanes-"));
  const bus = new FakeBus({
    users: [
      { id: HUMAN, kind: "human" },
      { id: AGENT, kind: "agent" },
    ],
    rooms: [
      { id: ROOM_A, members: [HUMAN, AGENT] },
      { id: ROOM_B, members: [HUMAN, AGENT] },
      ...extraRooms.map((id) => ({ id, members: [HUMAN, AGENT] })),
    ],
  });
  const runtime = new LaneMockRuntime({ block, capabilities });
  const turnStore = new TurnStore(join(dir, "turns.json"));
  const config = {
    transport: "fake",
    rooms: [ROOM_A, ROOM_B, ...extraRooms],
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
    runtimeDrainTimeoutMs,
    parallelismConfig,
    featureState,
    sharedMemory,
    requireToolGate,
    budgetCheck,
    onToolGateTurnEnd: toolGateEndEvents ? (payload) => toolGateEndEvents.push(payload) : null,
    audit: auditEvents
      ? {
          write(event) {
            auditEvents.push(event);
          },
        }
      : null,
  });
  await built.gateway.start();
  t.after(async () => {
    await built.gateway.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = async (roomId, text, extra = {}) => {
    const result = await bus.clientFor(HUMAN).send(roomId, {
      text,
      mentions: [AGENT],
      ...extra,
    });
    return result.eventId;
  };
  return { ...built, bus, runtime, turnStore, send, dir };
}

function productionMemoryBroker() {
  const turns = [];
  return {
    turns,
    async snapshot() {
      return {
        memoryVersion: 0,
        profile: {},
        entries: [],
        topics: {},
        readOnly: false,
        mode: "ok",
      };
    },
    async ingestTurn(payload) {
      turns.push(payload);
      return {
        status: "committed",
        turnId: payload.turnId,
        seqs: [turns.length],
        memoryVersion: turns.length,
      };
    },
    async commitTurn(payload) {
      return this.ingestTurn(payload);
    },
  };
}

test("MockRuntime lanes overlap across rooms", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send, turnStore } = await setup(t, {
    auditEvents,
    sharedMemory: productionMemoryBroker(),
  });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 2, "two concurrent lane calls");
  const snapshot = gateway.laneScheduler.snapshot();
  assert.equal(snapshot.activeSlots, 2);
  assert.equal(snapshot.nodeActive, 2);
  runtime.releaseAll();
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "lanes idle");
  const started = auditEvents.filter((event) => event.kind === "turn_started");
  const finished = auditEvents.filter((event) => event.kind === "turn_finished");
  assert.equal(started.length, 2);
  assert.equal(finished.length, 2);
  for (const event of [...started, ...finished]) {
    assert.equal(event.parallelism, 2);
    assert.equal(Boolean(event.laneKey), true);
    assert.equal(Boolean(event.slotId), true);
    assert.equal("text" in event, false);
    assert.equal("prompt" in event, false);
  }
  assert.equal(
    finished.every((event) => event.status === "sent"),
    true,
  );
  assert.equal(
    turnStore.list({ agentId: AGENT, limit: 10 }).every((turn) => turn.parallelism === 2),
    true,
  );
});

test("memory-disabled-forces-parallelism-1", async (t) => {
  const auditEvents = [];
  const disabled = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    sharedMemory: null,
    auditEvents,
  });
  const disabledGate = disabled.gateway.parallelismGateState();
  assert.equal(disabledGate.effectiveParallelism, 1);
  assert.equal(disabledGate.missing.includes("shared_memory"), true);
  assert.equal(disabledGate.blockedReason, "shared_memory_disabled");
  assert.equal(disabledGate.memoryGateReason, "memory_disabled");
  await disabled.send(ROOM_A, "first disabled");
  await disabled.send(ROOM_B, "second disabled");
  await waitFor(() => disabled.runtime.calls.length === 1, "first serialized disabled-memory lane");
  await sleep(80);
  assert.equal(disabled.runtime.calls.length, 1);
  assert.equal(
    auditEvents.some(
      (event) =>
        event.kind === "parallel_degraded" &&
        event.reason === "memory_disabled" &&
        event.missing.includes("shared_memory") &&
        event.effectiveParallelism === 1,
    ),
    true,
  );
  disabled.runtime.releaseAll();
  await waitFor(() => disabled.runtime.calls.length === 2, "second disabled-memory lane after first");
  disabled.runtime.releaseAll();
  await waitFor(() => disabled.gateway.laneScheduler.snapshot().activeSlots === 0, "disabled lanes idle");

  const unavailableAudit = [];
  const unavailable = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    sharedMemory: { enabled: true },
    auditEvents: unavailableAudit,
  });
  const unavailableGate = unavailable.gateway.parallelismGateState();
  assert.equal(unavailableGate.effectiveParallelism, 1);
  assert.equal(unavailableGate.missing.includes("shared_memory"), true);
  assert.equal(unavailableGate.blockedReason, "shared_memory_unavailable");
  assert.equal(unavailableGate.memoryGateReason, "memory_unavailable");
  await unavailable.send(ROOM_A, "first unavailable");
  await unavailable.send(ROOM_B, "second unavailable");
  await waitFor(() => unavailable.runtime.calls.length === 1, "first unavailable-memory lane");
  await sleep(60);
  assert.equal(unavailable.runtime.calls.length, 1);
  assert.equal(
    unavailableAudit.some(
      (event) =>
        event.kind === "parallel_degraded" &&
        event.reason === "memory_unavailable" &&
        event.missing.includes("shared_memory"),
    ),
    true,
  );
  unavailable.runtime.releaseAll();
  await waitFor(() => unavailable.runtime.calls.length === 2, "second unavailable-memory lane");
  unavailable.runtime.releaseAll();

  const productionAudit = [];
  const production = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    mode: "production",
    featureState: "p3_production",
    requireToolGate: true,
    budgetCheck: () => ({ exceeded: false }),
    sharedMemory: null,
    auditEvents: productionAudit,
  });
  const productionGate = production.gateway.parallelismGateState();
  assert.equal(productionGate.effectiveMode, "off");
  assert.equal(productionGate.effectiveParallelism, 1);
  assert.equal(productionGate.missing.includes("shared_memory"), true);
  assert.equal(productionGate.blockedReason, "shared_memory");
  await production.send(ROOM_A, "first production");
  await production.send(ROOM_B, "second production");
  await waitFor(() => production.runtime.calls.length === 1, "first serialized production lane");
  await sleep(60);
  assert.equal(production.runtime.calls.length, 1);
  assert.equal(
    productionAudit.some(
      (event) =>
        event.kind === "parallel_degraded" &&
        event.reason === "memory_disabled" &&
        event.missing.includes("shared_memory"),
    ),
    true,
  );
  production.runtime.releaseAll();
  await waitFor(() => production.runtime.calls.length === 2, "second production lane");
  production.runtime.releaseAll();
});

test("same lane coalesces while another lane runs", async (t) => {
  const { gateway, runtime, send } = await setup(t);
  const firstId = await send(ROOM_A, "first");
  await waitFor(() => runtime.calls.length === 1, "first lane call");
  const secondId = await send(ROOM_A, "second");
  await waitFor(
    () => gateway.laneScheduler.snapshot().lanes.some((lane) => lane.coalesced?.eventIds.includes(secondId)),
    "same lane coalesced",
  );
  runtime.releaseAll();
  await waitFor(() => runtime.calls.length === 2, "coalesced replay");
  const replay = runtime.calls[1];
  assert.equal(replay.eventId, secondId);
  assert.equal(replay.pendingDirectMentions.includes(firstId), true);
  assert.equal(replay.pendingDirectMentions.includes(secondId), true);
  runtime.releaseAll();
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "lanes idle");
});

test("parallelism-1-full-regression limits the same agent to one active lane", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 1,
    nodeParallelism: 2,
  });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 1, "first serialized lane");
  await sleep(60);
  assert.equal(runtime.calls.length, 1);
  runtime.releaseAll();
  await waitFor(() => runtime.calls.length === 2, "second serialized lane");
  runtime.releaseAll();
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "lanes idle");
});

test("capability-gate-requires-interrupt degrades mock parallelism to one", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    capabilities: { interrupt: false },
    auditEvents,
  });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 1, "capability-gated lane");
  const pool = gateway.lanePools.get(AGENT);
  assert.equal(pool.capability.parallelEligible, false);
  assert.deepEqual(pool.capability.reasons, ["interrupt"]);
  assert.equal(
    auditEvents.some((event) => event.kind === "parallel_unsupported"),
    true,
  );
  await sleep(60);
  assert.equal(runtime.calls.length, 1);
  runtime.releaseAll();
  await waitFor(() => runtime.calls.length === 2, "second capability-gated lane");
  runtime.releaseAll();
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "lanes idle");
});

test("mock runtime errors discard only the failed lane session", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send } = await setup(t, {
    block: false,
    parallelism: 2,
    nodeParallelism: 2,
    auditEvents,
  });
  runtime.failNext = true;
  await send(ROOM_A, "first");
  await waitFor(
    () => runtime.calls.length === 1 && gateway.laneScheduler.snapshot().activeSlots === 0,
    "failed mock lane completed",
  );
  await waitPoolIdle(gateway);
  assert.equal(gateway.lanePools.get(AGENT)?.snapshot().slots.length, 0);
  const failedAudit = auditEvents.find((event) => event.kind === "bus_turn_error");
  assert.equal(failedAudit.errorCode, "turn_error");
  assert.equal("error" in failedAudit, false);
  assert.equal("text" in failedAudit, false);

  await send(ROOM_A, "second");
  await waitFor(
    () => runtime.calls.length === 2 && gateway.laneScheduler.snapshot().activeSlots === 0,
    "rebuilt mock lane completed",
  );
  assert.notEqual(runtime.calls[1].sessionInstance, runtime.calls[0].sessionInstance);
});

test("interrupt during ensureSession prevents send and discards the late session", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    block: false,
    parallelism: 1,
    nodeParallelism: 1,
  });
  runtime.blockEnsure = true;
  await send(ROOM_A, "first");
  await waitFor(() => runtime.ensureGates.length === 1, "ensureSession blocked");
  const result = await gateway.interruptAgent({
    scope: "lane",
    agentId: AGENT,
    roomId: ROOM_A,
    threadId: "main",
    by: HUMAN,
  });
  assert.equal(result.ok, true);
  runtime.blockEnsure = false;
  runtime.releaseEnsure();
  await waitFor(
    () => runtime.calls.length === 1 && gateway.laneScheduler.snapshot().activeSlots === 0,
    "protected replay after cancelled ensureSession",
  );
  assert.equal(runtime.calls[0].sessionInstance, 2);
  assert.equal(runtime.ensured[0].instance, 1);
});

test("parallel-gate-blocks-before-p2 keeps production mode serial", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    mode: "production",
  });
  assert.equal(gateway.laneScheduler, null);
  assert.equal(gateway.laneSchedulerEffectiveMode, "off");
  assert.deepEqual(gateway.resolveToolGateTurn({ agentId: AGENT }), {
    ok: true,
    laneScoped: false,
    agentId: AGENT,
  });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 1, "serial production lane");
  await sleep(60);
  assert.equal(runtime.calls.length, 1);
  runtime.releaseAll();
  await waitFor(() => runtime.calls.length === 2, "second production lane");
  runtime.releaseAll();
  await waitFor(() => runtime.gates.length === 0, "production queue drained");
});

test("production gate rejects mode without explicit p3_production feature state", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    mode: "production",
    featureState: "p0_config_only",
    sharedMemory: productionMemoryBroker(),
    requireToolGate: true,
    budgetCheck: () => ({ exceeded: false }),
  });
  const gate = gateway.parallelismGateState();
  assert.equal(gate.effectiveMode, "off");
  assert.equal(gate.effectiveParallelism, 1);
  assert.equal(gate.missing.includes("feature_state"), true);
  assert.equal(gateway.laneScheduler, null);
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 1, "serial fallback");
  await sleep(40);
  assert.equal(runtime.calls.length, 1);
  runtime.releaseAll();
  await waitFor(() => runtime.calls.length === 2, "second serial turn");
  runtime.releaseAll();
});

test("production-gate-blocks-missing-memory-toolgate-and-cost-guard", async (t) => {
  const { gateway } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    mode: "production",
    featureState: "p3_production",
  });
  const gate = gateway.parallelismGateState();
  assert.equal(gate.effectiveMode, "off");
  assert.equal(gate.effectiveParallelism, 1);
  assert.equal(gate.featureState, "p2_sessions_memory");
  assert.equal(gate.missing.includes("shared_memory"), true);
  assert.equal(gate.missing.includes("tool_gate"), true);
  assert.equal(gate.missing.includes("cost_guard"), true);
  assert.equal(gateway.laneScheduler, null);
});

test("production gate enables two overlapping lanes with cost guard active", async (t) => {
  const memory = productionMemoryBroker();
  const budgetCalls = [];
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    mode: "production",
    featureState: "p3_production",
    sharedMemory: memory,
    requireToolGate: true,
    budgetCheck: (agentId, roomId) => {
      budgetCalls.push([agentId, roomId]);
      return { exceeded: false };
    },
  });
  const gate = gateway.parallelismGateState();
  assert.equal(gate.effectiveMode, "production");
  assert.equal(gate.featureState, "p3_production");
  assert.equal(gate.effectiveParallelism, 2);
  assert.equal(gate.protection.costGuard, true);
  const health = await gateway.health();
  assert.equal(health.laneScheduler.effectiveMode, "production");
  assert.equal(health.laneScheduler.featureState, "p3_production");
  assert.equal(health.laneScheduler.effectiveParallelism, 2);
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 2, "two production lanes overlap");
  assert.equal(gateway.laneScheduler.snapshot().activeSlots, 2);
  assert.equal(budgetCalls.length >= 2, true);
  runtime.releaseAll();
});

test("production gate applies node cap and degrades unsupported runtimes", async (t) => {
  const capped = await setup(t, {
    parallelism: 2,
    nodeParallelism: 1,
    mode: "production",
    featureState: "p3_production",
    sharedMemory: productionMemoryBroker(),
    requireToolGate: true,
    budgetCheck: () => ({ exceeded: false }),
  });
  await capped.send(ROOM_A, "first");
  await capped.send(ROOM_B, "second");
  await waitFor(() => capped.runtime.calls.length === 1, "single node slot");
  await sleep(40);
  assert.equal(capped.runtime.calls.length, 1);
  assert.equal(capped.gateway.laneScheduler.snapshot().nodeActive, 1);
  assert.equal(capped.gateway.laneScheduler.nodeParallelism, 1);
  capped.runtime.releaseAll();
  await waitFor(() => capped.runtime.calls.length === 2, "waiting lane starts after cap frees");
  capped.runtime.releaseAll();

  const auditEvents = [];
  const unsupported = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    mode: "production",
    featureState: "p3_production",
    sharedMemory: productionMemoryBroker(),
    requireToolGate: true,
    budgetCheck: () => ({ exceeded: false }),
    capabilities: { multi_session: false, interrupt: true },
    auditEvents,
  });
  assert.equal(unsupported.gateway.parallelismGateState().effectiveMode, "production");
  await unsupported.send(ROOM_A, "first");
  await unsupported.send(ROOM_B, "second");
  await waitFor(() => unsupported.runtime.calls.length === 1, "unsupported runtime stays serial");
  await sleep(40);
  assert.equal(unsupported.runtime.calls.length, 1);
  assert.equal(
    auditEvents.some(
      (event) => event.kind === "parallel_unsupported" && event.featureState === "p3_production",
    ),
    true,
  );
  unsupported.runtime.releaseAll();
  await waitFor(() => unsupported.runtime.calls.length === 2, "unsupported runtime continues serial");
  unsupported.runtime.releaseAll();
});

test("production rollback drains and keeps waiting/coalesced/inbox work", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    mode: "production",
    featureState: "p3_production",
    sharedMemory: productionMemoryBroker(),
    requireToolGate: true,
    budgetCheck: () => ({ exceeded: false }),
    auditEvents,
  });
  await send(ROOM_A, "a active");
  await send(ROOM_B, "b active");
  await waitFor(() => runtime.calls.length === 2, "two production lanes");
  const aNext = await send(ROOM_A, "a coalesced");
  const bNext = await send(ROOM_B, "b coalesced");
  await waitFor(
    () => gateway.laneScheduler.snapshot().lanes.filter((lane) => lane.coalesced).length === 2,
    "both production lanes coalesced",
  );
  const rollback = gateway.drainForFallback({ reason: "p3 rollback", timeoutMs: 25 });
  setTimeout(() => {
    runtime.block = false;
    runtime.releaseAll();
  }, 35);
  const result = await rollback;
  assert.equal(result.featureState, "rollback");
  assert.equal(result.effectiveParallelism, 1);
  assert.equal(gateway.parallelismGateState().effectiveMode, "off");
  assert.equal(gateway.parallelismGateState().featureState, "rollback");
  assert.equal(gateway.laneScheduler.snapshot().lanes.filter((lane) => lane.coalesced).length, 2);
  const health = await gateway.health();
  assert.equal(health.laneScheduler.featureState, "rollback");
  assert.equal(health.laneScheduler.effectiveMode, "off");
  assert.equal(health.laneScheduler.effectiveParallelism, 1);
  const pending = gateway
    .inboxList({ agentId: AGENT, status: "pending", limit: 50 })
    .map((entry) => entry.eventId);
  assert.equal(pending.includes(aNext), true);
  assert.equal(pending.includes(bNext), true);
  assert.equal(
    auditEvents.some(
      (event) =>
        event.kind === "parallel_rollback_drain" &&
        event.featureState === "rollback" &&
        event.coalesced === 2,
    ),
    true,
  );
});

test("production rollback restart configuration stays serial with rollback feature state", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    mode: "rollback",
    featureState: "rollback",
    parallelism: 2,
    nodeParallelism: 2,
  });
  const gate = gateway.parallelismGateState();
  assert.equal(gate.featureState, "rollback");
  assert.equal(gate.effectiveMode, "off");
  assert.equal(gate.effectiveParallelism, 1);
  assert.equal(gateway.laneScheduler, null);
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 1, "rollback stays serial");
  await sleep(40);
  assert.equal(runtime.calls.length, 1);
  runtime.releaseAll();
  await waitFor(() => runtime.calls.length === 2, "second rollback turn starts serially");
  runtime.releaseAll();
});

test("rollback restart replays preserved pending inbox serially exactly once", async (t) => {
  const { gateway, runtime, send, bus, config } = await setup(t, {
    block: false,
    extraRooms: [ROOM_C],
    mode: "rollback",
    featureState: "rollback",
    parallelism: 2,
    nodeParallelism: 2,
  });
  gateway.runtimes.delete(AGENT);
  const eventIds = [
    await send(ROOM_A, "rollback pending A"),
    await send(ROOM_B, "rollback pending B"),
    await send(ROOM_C, "rollback pending C"),
  ];
  await waitFor(
    () =>
      gateway
        .inboxList({ agentId: AGENT, status: "pending", limit: 20 })
        .filter((record) => eventIds.includes(record.eventId)).length === eventIds.length,
    "rollback pending inbox persisted",
  );
  assert.equal(runtime.calls.length, 0);
  await gateway.stop();

  const replacement = new LaneMockRuntime({ block: false });
  const restarted = await createGatewayFromConfig(config, {
    bus,
    runtimes: new Map([[AGENT, replacement]]),
    busMode: true,
    laneSchedulerMode: "rollback",
    featureState: "rollback",
    agentParallelismProvider: () => 2,
    nodeParallelism: 2,
  });
  try {
    await restarted.gateway.start();
    await waitFor(
      () =>
        replacement.calls.length === eventIds.length &&
        eventIds.every(
          (eventId) =>
            restarted.gateway
              .inboxList({ agentId: AGENT, limit: 20 })
              .find((record) => record.eventId === eventId)?.status === "processed",
        ),
      "rollback inbox replayed once in serial mode",
    );
    assert.deepEqual(replacement.calls.map((call) => call.eventId).sort(), [...eventIds].sort());
    assert.equal(restarted.gateway.laneScheduler, null);

    const nextId = await send(ROOM_A, "serial after rollback replay");
    await waitFor(
      () =>
        replacement.calls.some((call) => call.eventId === nextId) &&
        restarted.gateway.inboxList({ agentId: AGENT, limit: 20 }).find((record) => record.eventId === nextId)
          ?.status === "processed",
      "new serial message after rollback replay",
    );
    await sleep(40);
    assert.equal(replacement.calls.length, eventIds.length + 1);
    assert.equal(new Set(replacement.calls.map((call) => call.eventId)).size, replacement.calls.length);
  } finally {
    await restarted.gateway.stop();
  }
});

test("interrupt lane and interrupt agent target only matching mock slots", async (t) => {
  const { gateway, runtime, send } = await setup(t, { sharedMemory: productionMemoryBroker() });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 2, "two active slots");

  const laneResult = await gateway.interruptAgent({
    scope: "lane",
    agentId: AGENT,
    roomId: ROOM_A,
    threadId: "main",
    by: HUMAN,
  });
  assert.equal(laneResult.ok, true);
  assert.equal(gateway.laneScheduler.snapshot().activeSlots, 1);
  assert.equal(runtime.interrupted.includes(`${ROOM_A}/main`), true);

  const agentResult = await gateway.interruptAgent({
    scope: "agent",
    agentId: AGENT,
    by: HUMAN,
  });
  assert.equal(agentResult.ok, true);
  assert.equal(gateway.laneScheduler.snapshot().activeSlots, 0);
  assert.equal(runtime.interrupted.includes(`${ROOM_B}/main`), true);
  runtime.block = false;
  runtime.releaseAll();
  await waitFor(
    () => gateway.laneScheduler.snapshot().activeSlots === 0 && runtime.calls.length === 4,
    () =>
      `interrupted lane replay finished with a new session: calls=${JSON.stringify(runtime.calls)} ` +
      `gates=${runtime.gates.length} scheduler=${JSON.stringify(gateway.laneScheduler.snapshot())} ` +
      `pool=${JSON.stringify(gateway.lanePools.get(AGENT)?.snapshot())}`,
  );
  const replaysA = runtime.calls.filter((call) => call.roomId === ROOM_A);
  const replaysB = runtime.calls.filter((call) => call.roomId === ROOM_B);
  assert.equal(replaysA.length, 2);
  assert.equal(replaysB.length, 2);
  assert.notEqual(replaysA[1].sessionInstance, replaysA[0].sessionInstance);
  assert.notEqual(replaysB[1].sessionInstance, replaysB[0].sessionInstance);
});

test("agent-scope cancellation waits for lane cleanup before protected replay", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    auditEvents,
    sharedMemory: productionMemoryBroker(),
  });
  const eventA = await send(ROOM_A, "first protected A");
  const eventB = await send(ROOM_B, "first protected B");
  const coalescedB = await send(ROOM_B, "queued protected B");
  await waitFor(
    () =>
      runtime.calls.length === 2 &&
      runtime.gates.length === 2 &&
      gateway.laneScheduler
        .snapshot()
        .lanes.some((lane) => lane.laneKey === `${AGENT}|${ROOM_B}|main` && lane.coalesced),
    "two active lanes and protected coalesced work",
  );

  const result = await gateway.interruptAgent({
    scope: "agent",
    agentId: AGENT,
    by: HUMAN,
    reason: "agent scope race regression",
  });
  assert.equal(result.ok, true);
  assert.equal(gateway.mockInterruptDrainingSlots.size, 2);

  // Let A's old runtime task finish first. It must not pump B's protected
  // replay while B still owns its old lane-pool session.
  runtime.gates.shift()();
  await waitFor(() => gateway.mockSlotTasks.size === 1, "A old slot cleanup finished");
  await sleep(40);
  assert.equal(runtime.calls.length, 2, "no replay starts before all cancelled slots clean up");
  assert.equal(
    auditEvents.some(
      (event) =>
        String(event.error ?? "").includes("lane session is already active") ||
        event.kind === "session_error",
    ),
    false,
  );

  runtime.gates.shift()();
  await waitFor(
    () =>
      runtime.calls.length === 4 &&
      runtime.gates.length === 2 &&
      gateway.mockInterruptDrainingSlots.size === 0,
    "protected replays start after both old lane sessions release",
  );
  runtime.releaseAll();
  await waitFor(
    () =>
      gateway.mockSlotTasks.size === 0 &&
      gateway.laneScheduler.snapshot().activeSlots === 0 &&
      gateway.inboxList({ agentId: AGENT, status: "pending", limit: 20 }).length === 0,
    "protected replays completed",
  );

  assert.deepEqual(runtime.calls.map((call) => call.roomId).sort(), [ROOM_A, ROOM_A, ROOM_B, ROOM_B].sort());
  const records = gateway.inboxList({ agentId: AGENT, limit: 20 });
  for (const eventId of [eventA, eventB, coalescedB]) {
    assert.equal(records.find((record) => record.eventId === eventId)?.status, "processed");
  }
  assert.equal(
    auditEvents.some(
      (event) =>
        event.kind === "bus_turn_error" ||
        event.kind === "session_error" ||
        String(event.error ?? "").includes("lane session is already active"),
    ),
    false,
  );
});

test("room pause interrupts target room slots and leaves other rooms running", async (t) => {
  const { gateway, runtime, send } = await setup(t, { sharedMemory: productionMemoryBroker() });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 2, "two active slots");
  const paused = await gateway.setRoomPaused({ roomId: ROOM_A, paused: true, by: HUMAN });
  assert.equal(paused.ok, true);
  assert.equal(gateway.laneScheduler.snapshot().activeSlots, 1);
  assert.equal(runtime.interrupted.includes(`${ROOM_A}/main`), true);
  assert.equal(runtime.interrupted.includes(`${ROOM_B}/main`), false);
  runtime.block = false;
  runtime.releaseAll();
  await waitPoolIdle(gateway);
  assert.equal(runtime.calls.length, 2);
  await gateway.setRoomPaused({ roomId: ROOM_A, paused: false, by: HUMAN });
  await waitFor(
    () => runtime.calls.length === 3 && gateway.laneScheduler.snapshot().activeSlots === 0,
    () =>
      `paused protected lane resumes once: calls=${JSON.stringify(runtime.calls)} ` +
      `scheduler=${JSON.stringify(gateway.laneScheduler.snapshot())}`,
  );
  const callsA = runtime.calls.filter((call) => call.roomId === ROOM_A);
  assert.equal(callsA.length, 2);
  assert.notEqual(callsA[1].sessionInstance, callsA[0].sessionInstance);
  await sleep(50);
  assert.equal(runtime.calls.length, 3);
});

test("toolgate-two-lanes-same-tool resolves each lane to its own active turn", async (t) => {
  const { gateway, runtime, send, turnStore } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    sharedMemory: productionMemoryBroker(),
  });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 2, "two active tool gate lanes");
  const ctxA = runtime.ensured.find((item) => item.roomId === ROOM_A);
  const ctxB = runtime.ensured.find((item) => item.roomId === ROOM_B);
  const activeA = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: ctxA.laneKey,
    slotId: ctxA.slotId,
  });
  const activeB = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: ctxB.laneKey,
    slotId: ctxB.slotId,
  });
  assert.equal(activeA.ok, true);
  assert.equal(activeB.ok, true);
  assert.equal(activeA.laneScoped, true);
  assert.equal(activeA.roomId, ROOM_A);
  assert.equal(activeB.roomId, ROOM_B);
  assert.notEqual(activeA.turnId, activeB.turnId);
  assert.notEqual(activeA.epoch, activeB.epoch);
  const turnA = turnStore.get(activeA.turnId);
  assert.equal(turnA.laneKey, ctxA.laneKey);
  assert.equal(turnA.slotId, ctxA.slotId);
  assert.equal(turnA.epoch, activeA.epoch);

  runtime.block = false;
  runtime.releaseAll();
  await waitFor(
    () => gateway.laneScheduler.snapshot().activeSlots === 0 && gateway.activeTurnByLane.size === 0,
    "tool gate lanes completed",
  );
  const stale = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: ctxA.laneKey,
    slotId: ctxA.slotId,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "tool_gate_lane_stale");
});

test("toolgate-persistent-session-two-turns refreshes turnId and epoch on the same lane slot", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 1,
    nodeParallelism: 1,
  });
  await send(ROOM_A, "first");
  await waitFor(() => runtime.calls.length === 1, "first persistent lane turn");
  const firstCtx = runtime.ensured.at(-1);
  const first = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: firstCtx.laneKey,
    slotId: firstCtx.slotId,
  });
  assert.equal(first.ok, true);
  runtime.releaseAll();
  await waitFor(
    () => gateway.laneScheduler.snapshot().activeSlots === 0 && gateway.activeTurnByLane.size === 0,
    "first persistent lane turn completed",
  );

  await send(ROOM_A, "second");
  await waitFor(() => runtime.calls.length === 2, "second persistent lane turn");
  const secondCtx = runtime.ensured.at(-1);
  const second = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: secondCtx.laneKey,
    slotId: secondCtx.slotId,
  });
  assert.equal(second.ok, true);
  assert.equal(secondCtx.laneKey, firstCtx.laneKey);
  assert.equal(secondCtx.slotId, firstCtx.slotId);
  assert.equal(secondCtx.instance, firstCtx.instance);
  assert.equal(runtime.calls[1].sessionInstance, runtime.calls[0].sessionInstance);
  assert.notEqual(second.turnId, first.turnId);
  assert.notEqual(second.epoch, first.epoch);
  runtime.block = false;
  runtime.releaseAll();
});

test("toolgate-missing-or-ambiguous-lane-fail-closed", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    sharedMemory: productionMemoryBroker(),
  });
  await send(ROOM_A, "first");
  await send(ROOM_B, "second");
  await waitFor(() => runtime.calls.length === 2, "two lanes before identity checks");
  const ctxA = runtime.ensured.find((item) => item.roomId === ROOM_A);
  const ctxB = runtime.ensured.find((item) => item.roomId === ROOM_B);
  const missing = gateway.resolveToolGateTurn({ agentId: AGENT });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "tool_gate_lane_missing");
  const ambiguous = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: ctxA.laneKey,
    slotId: ctxB.slotId,
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "tool_gate_lane_ambiguous");
  const wrongAgent = gateway.resolveToolGateTurn({
    agentId: "@other:fake",
    laneKey: ctxA.laneKey,
    slotId: ctxA.slotId,
  });
  assert.equal(wrongAgent.ok, false);
  assert.equal(wrongAgent.code, "tool_gate_lane_mismatch");
  const liveEntry = [...gateway.activeTurnByLane.values()].find((entry) => entry.laneKey === ctxA.laneKey);
  liveEntry.leaseId = "foreign-lease";
  const leaseStale = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: ctxA.laneKey,
    slotId: ctxA.slotId,
  });
  assert.equal(leaseStale.ok, false);
  assert.equal(leaseStale.code, "tool_gate_lane_stale");
  assert.match(leaseStale.message, /lease/i);
  runtime.block = false;
  runtime.releaseAll();
});

test("toolgate-stale-after-cancel invalidates the lane and emits turn-end callback", async (t) => {
  const toolGateEndEvents = [];
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 1,
    nodeParallelism: 1,
    toolGateEndEvents,
  });
  await send(ROOM_A, "first");
  await waitFor(() => runtime.calls.length === 1, "active lane before cancel");
  const ctx = runtime.ensured.at(-1);
  const active = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: ctx.laneKey,
    slotId: ctx.slotId,
  });
  assert.equal(active.ok, true);
  const interrupted = await gateway.interruptAgent({
    scope: "lane",
    agentId: AGENT,
    roomId: ROOM_A,
    threadId: "main",
    by: HUMAN,
  });
  assert.equal(interrupted.ok, true);
  const stale = gateway.resolveToolGateTurn({
    agentId: AGENT,
    laneKey: ctx.laneKey,
    slotId: ctx.slotId,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "tool_gate_lane_stale");
  assert.equal(
    toolGateEndEvents.some((event) => event.turnId === active.turnId && event.reason === "turn_stale"),
    true,
  );
  runtime.block = false;
  runtime.releaseAll();
  await waitFor(
    () => runtime.calls.length === 2 && gateway.laneScheduler.snapshot().activeSlots === 0,
    "protected replay after cancelled gate turn",
  );
});

test("self-check waits for all lanes idle while automation wake targets its room once", async (t) => {
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    sharedMemory: productionMemoryBroker(),
  });
  await send(ROOM_A, "busy lane");
  await waitFor(() => runtime.calls.length === 1, "busy lane before self-check");
  gateway.engine.post({
    id: "$replay-while-busy",
    roomId: ROOM_B,
    threadId: "main",
    sender: HUMAN,
    senderKind: "human",
    text: "missed mention while busy",
    intent: "chat",
    mentions: [AGENT],
    createdAt: Date.now(),
  });
  const skipped = await gateway.selfCheckReplay(AGENT, {
    eventId: "$replay-while-busy",
    roomId: ROOM_B,
    threadId: "main",
    reason: "addressed_signal",
  });
  assert.equal(skipped.replayed, false);
  assert.equal(skipped.reason, "agent_busy");

  const automation = {
    id: "rule-1",
    runId: "run-1",
    rootRunId: "run-1",
    chainDepth: 0,
    actionIndex: 0,
  };
  const wakeOptions = {
    roomId: ROOM_B,
    reason: "automation",
    prompt: "[automation] internal only",
    intent: "automation",
    wakeKey: "run-1:0",
    automation,
  };
  const first = await gateway.selfCheck(AGENT, wakeOptions);
  assert.equal(first.woken, true);
  assert.equal(first.roomId, ROOM_B);
  const duplicate = await gateway.selfCheck(AGENT, wakeOptions);
  assert.equal(duplicate.woken, false);
  assert.equal(duplicate.reason, "duplicate");
  await waitFor(() => runtime.calls.length === 2, "automation wake lane started");
  const automated = runtime.calls.find((call) => call.intent === "automation");
  assert.equal(automated.roomId, ROOM_B);
  assert.equal(automated.automation.actionIndex, 0);
  assert.equal(runtime.calls.filter((call) => call.eventId === first.eventId).length, 1);
  runtime.block = false;
  runtime.releaseAll();
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "automation lanes idle");
});

test("automation internal prompts are not self-check unread signals", async (t) => {
  const { gateway, runtime, bus } = await setup(t, {
    parallelism: 1,
    nodeParallelism: 1,
  });
  const automation = {
    id: "rule-internal",
    runId: "run-internal",
    rootRunId: "run-internal",
    chainDepth: 0,
    actionIndex: 0,
  };
  const wake = await gateway.selfCheck(AGENT, {
    roomId: ROOM_A,
    reason: "automation",
    prompt: "[automation] internal only",
    intent: "automation",
    wakeKey: "run-internal:0",
    automation,
  });
  assert.equal(wake.woken, true);
  await waitFor(() => runtime.calls.length === 1, "automation turn started");
  assert.equal(gateway.selfCheckSignals(AGENT, { since: 0 }).count, 0);
  runtime.block = false;
  runtime.releaseAll();
  await waitFor(() => gateway.laneScheduler.snapshot().activeSlots === 0, "automation turn idle");
  assert.equal(gateway.selfCheckSignals(AGENT, { since: 0 }).count, 0);
  const deprecated = await gateway.selfCheck(AGENT, { reason: "unread_messages" });
  assert.equal(deprecated.woken, false);
  assert.equal(deprecated.reason, "deprecated");

  await bus.clientFor(HUMAN).send(ROOM_A, {
    text: "real unread human message",
    mentions: [AGENT],
  });
  await waitFor(
    () => gateway.selfCheckSignals(AGENT, { since: 0 }).addressedCount === 1,
    "real human addressed signal",
  );
  const realSignals = gateway.selfCheckSignals(AGENT, { since: 0 });
  assert.equal(realSignals.count, 1);
  assert.equal(realSignals.actionableCount, 1);
  assert.equal(realSignals.addressedCount, 1);
  assert.equal(realSignals.ambiguousCount, 0);
  await waitFor(
    () => runtime.calls.length === 2 && gateway.laneScheduler.snapshot().activeSlots === 0,
    "human message turn completed",
  );
  const target = realSignals.addressedMessages[0];
  const duplicate = await gateway.selfCheckReplay(AGENT, {
    eventId: target.id,
    roomId: ROOM_A,
    threadId: "main",
    reason: "addressed_signal",
  });
  assert.equal(duplicate.replayed, false);
  assert.equal(duplicate.reason, "turn_sent");
  assert.equal(runtime.calls.length, 2, "sent turn is not replayed again");
});

test("room-pause-all-threads and turnId interrupt target exactly the requested slot", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send, turnStore } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    auditEvents,
    sharedMemory: productionMemoryBroker(),
  });
  const mainEvent = await send(ROOM_A, "main thread");
  const sideEvent = await send(ROOM_A, "side thread", { threadId: "side" });
  await waitFor(() => runtime.calls.length === 2, "two threads active");
  await waitFor(
    () =>
      turnStore.list({ agentId: AGENT, limit: 10 }).filter((turn) => turn.status === "running").length === 2,
    "two running turns",
  );
  const mainTurn = turnStore.findByTrigger({
    roomId: ROOM_A,
    threadId: "main",
    triggerEventId: mainEvent,
    agentId: AGENT,
  });
  const sideTurn = turnStore.findByTrigger({
    roomId: ROOM_A,
    threadId: "side",
    triggerEventId: sideEvent,
    agentId: AGENT,
  });
  const exact = await gateway.interruptAgent({
    scope: "lane",
    roomId: ROOM_A,
    threadId: "main",
    agentId: AGENT,
    turnId: mainTurn.id,
    by: HUMAN,
  });
  assert.equal(exact.ok, true);
  assert.deepEqual(exact.turnIds, [mainTurn.id]);
  assert.equal(gateway.laneScheduler.snapshot().activeSlots, 1);
  assert.equal(runtime.interrupted.includes(`${ROOM_A}/main`), true);
  assert.equal(runtime.interrupted.includes(`${ROOM_A}/side`), false);
  assert.equal(turnStore.get(mainTurn.id).errorCode, "interrupted");
  assert.equal(turnStore.get(sideTurn.id).status, "running");

  const paused = await gateway.setRoomPaused({
    roomId: ROOM_A,
    paused: true,
    by: HUMAN,
  });
  assert.equal(paused.ok, true);
  assert.equal(gateway.laneScheduler.snapshot().activeSlots, 0);
  assert.equal(runtime.interrupted.includes(`${ROOM_A}/side`), true);
  assert.equal(turnStore.get(sideTurn.id).errorCode, "interrupted");
  const interruptedAudit = auditEvents.filter((event) => event.kind === "turn_interrupted");
  assert.equal(interruptedAudit.length, 2);
  assert.equal(
    interruptedAudit.every((event) => event.errorCode === "interrupted"),
    true,
  );
  assert.equal(
    interruptedAudit.every((event) => Boolean(event.laneKey && event.slotId)),
    true,
  );
  assert.equal(
    interruptedAudit.every((event) => !("text" in event) && !("prompt" in event)),
    true,
  );
  runtime.block = false;
  runtime.releaseAll();
});

test("runtime-replace-drains-two-lanes and preserves work queued during drain", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, runtimes, send, auditPath, turnStore } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    auditEvents,
    sharedMemory: productionMemoryBroker(),
  });
  await send(ROOM_A, "lane a");
  await send(ROOM_B, "lane b");
  await waitFor(() => runtime.calls.length === 2, "two lanes before runtime replacement");
  const replacement = new LaneMockRuntime({ block: false });
  runtimes.set(AGENT, replacement);
  const replacing = gateway.replaceRuntime(AGENT, replacement, runtime, {
    drainTimeoutMs: 250,
  });
  await sleep(20);
  await send(ROOM_A, "queued during replacement");
  runtime.block = false;
  runtime.releaseAll();
  assert.equal(await replacing, true);
  assert.equal(turnStore.turns.filter((turn) => turn.errorCode === "interrupted").length, 0);
  assert.equal(gateway.runtimes.get(AGENT), replacement);
  await waitFor(
    () => replacement.calls.length === 1 && gateway.laneScheduler.snapshot().activeSlots === 0,
    "queued work replayed on replacement runtime",
  );
  assert.equal(replacement.calls[0].roomId, ROOM_A);
  assert.equal(auditPath.endsWith("audit.jsonl"), true);
  assert.equal(
    auditEvents.some(
      (event) =>
        event.kind === "runtime_replaced" &&
        event.agentId === AGENT &&
        event.drained === true &&
        event.cancelled === 0,
    ),
    true,
  );
});

test("replace-runtime replays waiting triggers once under node cap", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, runtimes, send, turnStore } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 1,
    extraRooms: [ROOM_C],
    auditEvents,
  });
  const eventA = await send(ROOM_A, "lane a");
  const eventB = await send(ROOM_B, "lane b");
  const eventC = await send(ROOM_C, "lane c");
  await waitFor(
    () =>
      runtime.calls.length === 1 &&
      gateway.laneScheduler.snapshot().lanes.reduce((sum, lane) => sum + lane.waiting, 0) === 2,
    "one active and two waiting lanes",
  );

  const replacement = new LaneMockRuntime({ block: false });
  runtimes.set(AGENT, replacement);
  const replacing = gateway.replaceRuntime(AGENT, replacement, runtime, {
    drainTimeoutMs: 250,
  });
  await sleep(20);
  runtime.block = false;
  runtime.releaseAll();
  assert.equal(await replacing, true);
  await waitFor(
    () =>
      replacement.calls.length === 2 &&
      gateway.laneScheduler.snapshot().activeSlots === 0 &&
      gateway.inboxList({ agentId: AGENT, limit: 20 }).filter((entry) => entry.status === "pending")
        .length === 0,
    "waiting lanes replayed on replacement",
  );
  await sleep(50);
  assert.deepEqual(replacement.calls.map((call) => call.roomId).sort(), [ROOM_B, ROOM_C].sort());
  assert.equal(new Set(replacement.calls.map((call) => call.eventId)).size, 2);
  assert.equal(
    auditEvents.some((event) => event.kind === "bus_turn_error"),
    false,
  );
  const records = gateway.inboxList({ agentId: AGENT, limit: 20 });
  for (const eventId of [eventA, eventB, eventC]) {
    assert.equal(records.find((record) => record.eventId === eventId)?.status, "processed");
    assert.equal(
      turnStore.list({ agentId: AGENT, limit: 20 }).filter((turn) => turn.triggerEventId === eventId).length,
      1,
    );
  }
});

test("reset-after-kill preserves queued triggers and resume skips duplicate jobs", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, runtimes, send } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 1,
    extraRooms: [ROOM_C],
    auditEvents,
  });
  await send(ROOM_A, "active before kill");
  const eventB = await send(ROOM_B, "waiting before kill");
  const eventC = await send(ROOM_C, "waiting before kill 2");
  await waitFor(
    () =>
      runtime.calls.length === 1 &&
      gateway.laneScheduler.snapshot().lanes.reduce((sum, lane) => sum + lane.waiting, 0) === 2,
    "one active and two waiting before kill",
  );

  await gateway.stop();
  gateway.resetAfterKill();
  runtime.block = false;
  runtime.releaseAll();
  await waitFor(() => gateway.mockSlotTasks.size === 0, "killed slot cleanup");
  const queuedBefore = gateway.laneScheduler.snapshot().lanes.reduce((sum, lane) => sum + lane.waiting, 0);
  assert.equal(queuedBefore, 2);
  const replay = await gateway.replayInbox({
    agentId: AGENT,
    statuses: ["pending"],
    reason: "resume",
  });
  assert.equal(replay.replayed, 0);
  assert.equal(
    gateway.laneScheduler.snapshot().lanes.reduce((sum, lane) => sum + lane.waiting, 0),
    queuedBefore,
  );
  assert.equal(gateway.laneScheduler.coversTrigger(AGENT, eventB), true);
  assert.equal(gateway.laneScheduler.coversTrigger(AGENT, eventC), true);

  const replacement = new LaneMockRuntime({ block: false });
  runtimes.set(AGENT, replacement);
  await gateway.replaceRuntime(AGENT, replacement, runtime, { drainTimeoutMs: 0 });
  await gateway.start();
  await waitFor(
    () =>
      replacement.calls.length === 2 &&
      gateway.laneScheduler.snapshot().activeSlots === 0 &&
      gateway.laneScheduler.snapshot().lanes.reduce((sum, lane) => sum + lane.waiting, 0) === 0,
    "preserved lanes resume exactly once",
  );
  assert.deepEqual(replacement.calls.map((call) => call.roomId).sort(), [ROOM_B, ROOM_C].sort());
  assert.equal(new Set(replacement.calls.map((call) => call.eventId)).size, 2);
  assert.equal(
    auditEvents.some((event) => event.kind === "bus_turn_error"),
    false,
  );
});

test("rollback-drains-preserves-queue and coalesced inbox work", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send, turnStore } = await setup(t, {
    parallelism: 2,
    nodeParallelism: 2,
    auditEvents,
    sharedMemory: productionMemoryBroker(),
    parallelismConfig: {
      defaultParallelism: 2,
      maxParallelism: 4,
      protectionMax: 64,
      nodeParallelism: 2,
      nodeProtectionMax: 1024,
      featureState: "p0_config_only",
    },
  });
  await send(ROOM_A, "a active");
  await send(ROOM_B, "b active");
  await waitFor(() => runtime.calls.length === 2, "two lanes before fallback");
  const aNext = await send(ROOM_A, "a coalesced");
  const bNext = await send(ROOM_B, "b coalesced");
  await waitFor(
    () => gateway.laneScheduler.snapshot().lanes.filter((lane) => lane.coalesced).length === 2,
    "both lanes coalesced before fallback",
  );
  const draining = gateway.drainForFallback({ timeoutMs: 25 });
  setTimeout(() => {
    runtime.block = false;
    runtime.releaseAll();
  }, 35);
  const result = await draining;
  assert.equal(result.ok, true);
  assert.equal(result.cancelled, 2);
  assert.equal(result.effectiveParallelism, 1);
  assert.equal(result.coalesced, 2);
  assert.equal(result.pendingInbox >= 2, true);
  const rollbackAudit = auditEvents.find((event) => event.kind === "parallel_rollback_drain");
  assert.equal(rollbackAudit.effectiveParallelism, 1);
  assert.equal(rollbackAudit.featureState, "p0_config_only");
  assert.equal(rollbackAudit.coalesced, 2);
  const snapshot = gateway.laneScheduler.snapshot();
  assert.equal(snapshot.activeSlots, 0);
  assert.equal(snapshot.lanes.filter((lane) => lane.coalesced).length, 2);
  const pendingIds = gateway
    .inboxList({ agentId: AGENT, status: "pending", limit: 50 })
    .map((r) => r.eventId);
  assert.equal(pendingIds.includes(aNext), true);
  assert.equal(pendingIds.includes(bNext), true);
  assert.equal(
    turnStore
      .list({ agentId: AGENT, limit: 10 })
      .filter((turn) => turn.status === "failed" && turn.errorCode === "interrupted").length >= 2,
    true,
  );
});

test("restart-recovery-keeps-pending and preserves coalesced/waiting lanes", async (t) => {
  const { gateway, runtime, send, turnStore } = await setup(t, {
    parallelism: 1,
    nodeParallelism: 1,
  });
  await send(ROOM_A, "active");
  await waitFor(() => runtime.calls.length === 1, "active lane before restart");
  const coalescedId = await send(ROOM_A, "coalesced for restart");
  const waitingId = await send(ROOM_B, "waiting for restart");
  await waitFor(() => {
    const snapshot = gateway.laneScheduler.snapshot();
    return snapshot.lanes.some((lane) => lane.coalesced) && snapshot.lanes.some((lane) => lane.waiting > 0);
  }, "coalesced and waiting lanes present");
  const activeTurn = turnStore.list({ agentId: AGENT, limit: 10 }).find((turn) => turn.status === "running");
  await gateway.stop();
  gateway.resetAfterKill();
  assert.equal(turnStore.get(activeTurn.id).status, "unknown");
  assert.equal(turnStore.get(activeTurn.id).errorCode, "gateway_reset");
  const snapshot = gateway.laneScheduler.snapshot();
  assert.equal(snapshot.activeSlots, 0);
  assert.equal(snapshot.lanes.filter((lane) => lane.coalesced).length, 1);
  assert.equal(
    snapshot.lanes.reduce((sum, lane) => sum + lane.waiting, 0),
    1,
  );
  const pendingIds = gateway
    .inboxList({ agentId: AGENT, status: "pending", limit: 20 })
    .map((r) => r.eventId);
  assert.equal(pendingIds.includes(coalescedId), true);
  assert.equal(pendingIds.includes(waitingId), true);
  runtime.block = false;
  runtime.releaseAll();
  await waitFor(
    () => gateway.mockSlotTasks.size === 0 && gateway.activeTurnByLane.size === 0,
    "interrupted task cleanup before temp cleanup",
  );
});

test("agent-stop-cleans-all-slots and failed queued inbox entries", async (t) => {
  const auditEvents = [];
  const { gateway, runtime, send } = await setup(t, {
    parallelism: 1,
    nodeParallelism: 1,
    auditEvents,
  });
  await send(ROOM_A, "active before stop");
  await waitFor(() => runtime.calls.length === 1, "active lane before agent stop");
  const queuedA = await send(ROOM_A, "coalesced before stop");
  const queuedB = await send(ROOM_B, "waiting before stop");
  await waitFor(() => {
    const snapshot = gateway.laneScheduler.snapshot();
    return (
      snapshot.lanes.some((lane) => lane.coalesced || lane.waiting > 0) &&
      gateway
        .inboxList({ agentId: AGENT, status: "pending", limit: 20 })
        .some((record) => record.eventId === queuedB)
    );
  }, "queued work before agent stop");
  const removed = await gateway.removeAgent(AGENT);
  assert.equal(removed, true);
  assert.equal(gateway.runtimes.has(AGENT), false);
  assert.equal(gateway.lanePools.has(AGENT), false);
  assert.equal(
    gateway.laneScheduler.snapshot().lanes.some((lane) => lane.laneKey.startsWith(`${AGENT}|`)),
    false,
  );
  const records = gateway.inboxList({ agentId: AGENT, limit: 20 });
  assert.equal(
    records.some((record) => record.eventId === queuedA && record.status === "failed"),
    true,
  );
  assert.equal(
    records.some((record) => record.eventId === queuedB && record.status === "failed"),
    true,
  );
  assert.equal(
    records
      .filter((record) => [queuedA, queuedB].includes(record.eventId))
      .every((record) => record.reason === "agent_removed"),
    true,
  );
  assert.equal(
    auditEvents.some((event) => event.kind === "agent_stop" && event.agentId === AGENT),
    true,
  );
  runtime.block = false;
  runtime.releaseAll();
  await waitFor(() => gateway.mockSlotTasks.size === 0, "stopped agent task cleanup");
});
