import test from "node:test";
import assert from "node:assert/strict";
import { AgentLanePool, runtimeParallelCapability } from "../src/agent-lane-pool.mjs";

class PoolRuntime {
  constructor({
    capabilities = {
      multi_session: true,
      interrupt: true,
    },
    cleanupError = false,
    failEnsureOnce = false,
  } = {}) {
    this.caps = capabilities;
    this.cleanupError = cleanupError;
    this.ensured = [];
    this.interrupted = [];
    this.released = [];
    this.sessions = new Map();
    this.failEnsureOnce = failEnsureOnce;
  }

  capabilities() {
    return this.caps;
  }

  async ensureSession(ctx) {
    this.ensured.push({ ...ctx });
    if (this.failEnsureOnce) {
      this.failEnsureOnce = false;
      throw new Error("ensure failed");
    }
    const key = ctx.forceLaneSession ? ctx.laneKey : `agent:${ctx.agentId}`;
    if (!this.sessions.has(key)) this.sessions.set(key, { key, laneKey: ctx.laneKey, slotId: ctx.slotId });
    return this.sessions.get(key);
  }

  async interrupt(session) {
    this.interrupted.push(session?.laneKey ?? session?.key ?? null);
    if (this.cleanupError) throw new Error("cleanup failed");
  }

  async releaseSession(session) {
    this.released.push(session?.laneKey ?? session?.key ?? null);
    if (session?.key) this.sessions.delete(session.key);
  }
}

test("capability-gate-requires-interrupt", () => {
  const noInterrupt = runtimeParallelCapability(
    { capabilities: () => ({ multi_session: true, interrupt: false }) },
    { runtimeName: "remote" },
  );
  assert.equal(noInterrupt.parallelEligible, false);
  assert.deepEqual(noInterrupt.reasons, ["interrupt"]);
  const noMulti = runtimeParallelCapability(
    { capabilities: () => ({ multi_session: false, interrupt: true }) },
    { runtimeName: "legacy" },
  );
  assert.equal(noMulti.parallelEligible, false);
  assert.deepEqual(noMulti.reasons, ["multi_session"]);
  const script = runtimeParallelCapability(new PoolRuntime(), { runtimeName: "script" });
  assert.equal(script.parallelEligible, false);
  assert.equal(script.reasons.includes("script_runtime"), true);
});

test("session-scope-agent-parallel-rebuilds-session", async () => {
  const runtime = new PoolRuntime();
  const pool = new AgentLanePool({
    agentId: "@agent",
    runtime,
    runtimeName: "claude",
    sessionScope: "agent",
  });
  const a = await pool.acquire({
    jobSlotId: "job-a",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  const b = await pool.acquire({
    jobSlotId: "job-b",
    laneKey: "@agent|!b|main",
    ctx: { roomId: "!b", threadId: "main" },
  });
  assert.notEqual(a.slotId, b.slotId);
  assert.notEqual(a.sessionRef.key, b.sessionRef.key);
  assert.equal(runtime.ensured[0].forceLaneSession, true);
  assert.equal(runtime.ensured[0].laneKey, "@agent|!a|main");
  assert.equal(runtime.ensured[1].forceLaneSession, true);
  assert.equal(pool.snapshot().activeSlots, 2);
});

test("lane sessionRefs interrupt independently and discard cleans only the failed lane", async () => {
  const runtime = new PoolRuntime();
  const pool = new AgentLanePool({ agentId: "@agent", runtime, runtimeName: "claude" });
  const a = await pool.acquire({
    jobSlotId: "job-a",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  const b = await pool.acquire({
    jobSlotId: "job-b",
    laneKey: "@agent|!b|main",
    ctx: { roomId: "!b", threadId: "main" },
  });

  const interrupted = await pool.interruptJob("job-a");
  assert.equal(interrupted, a.sessionRef);
  assert.deepEqual(runtime.interrupted, ["@agent|!a|main"]);
  assert.equal(pool.sessionForJob("job-b"), b.sessionRef);
  assert.equal(pool.activeCount(), 2);

  await pool.release("job-a");
  assert.equal(pool.sessionForJob("job-a"), null);
  assert.equal(pool.activeCount(), 1);
  assert.equal(pool.sessionForJob("job-b"), b.sessionRef);
  assert.deepEqual(runtime.interrupted, ["@agent|!a|main"]);
  const nextA = await pool.acquire({
    jobSlotId: "job-a2",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  assert.notEqual(nextA.slotId, a.slotId);
  assert.equal(nextA.laneKey, "@agent|!a|main");
});

test("normal release reuses the lane session and idle TTL closes it", async () => {
  let clock = 1000;
  const runtime = new PoolRuntime();
  const events = [];
  const pool = new AgentLanePool({
    agentId: "@agent",
    runtime,
    runtimeName: "claude",
    idleTtlMs: 100,
    now: () => clock,
    onEvent: (event) => events.push(event),
  });
  const first = await pool.acquire({
    jobSlotId: "job-1",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  await pool.release("job-1");
  clock += 50;
  const second = await pool.acquire({
    jobSlotId: "job-2",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  assert.equal(second.slotId, first.slotId);
  assert.equal(second.sessionRef, first.sessionRef);
  await pool.release("job-2");
  clock += 101;
  const evicted = await pool.prune();
  assert.deepEqual(evicted, [first.slotId]);
  assert.deepEqual(runtime.interrupted, ["@agent|!a|main"]);
  assert.deepEqual(events, []);
});

test("capacity prune evicts one idle lane and releases its adapter session", async () => {
  const runtime = new PoolRuntime();
  const pool = new AgentLanePool({
    agentId: "@agent",
    runtime,
    runtimeName: "claude",
    maxSessions: 2,
  });
  const idle = await pool.acquire({
    jobSlotId: "job-idle",
    laneKey: "@agent|!idle|main",
    ctx: { roomId: "!idle", threadId: "main" },
  });
  await pool.release("job-idle");
  const active = await pool.acquire({
    jobSlotId: "job-active",
    laneKey: "@agent|!active|main",
    ctx: { roomId: "!active", threadId: "main" },
  });
  const replacement = await pool.acquire({
    jobSlotId: "job-new",
    laneKey: "@agent|!new|main",
    ctx: { roomId: "!new", threadId: "main" },
  });

  assert.deepEqual(runtime.interrupted, ["@agent|!idle|main"]);
  assert.deepEqual(runtime.released, ["@agent|!idle|main"]);
  assert.equal(runtime.sessions.has(idle.sessionRef.key), false);
  assert.equal(runtime.sessions.has(active.sessionRef.key), true);
  assert.deepEqual(
    pool
      .snapshot()
      .slots.map((slot) => slot.laneKey)
      .sort(),
    ["@agent|!active|main", "@agent|!new|main"],
  );
  assert.equal(replacement.laneKey, "@agent|!new|main");
});

test("slot rebind closes the old lane process before acquiring the new lane", async () => {
  const runtime = new PoolRuntime();
  const pool = new AgentLanePool({ agentId: "@agent", runtime, runtimeName: "claude" });
  const first = await pool.acquire({
    jobSlotId: "shared-job-slot",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  const rebound = await pool.acquire({
    jobSlotId: "shared-job-slot",
    laneKey: "@agent|!b|main",
    ctx: { roomId: "!b", threadId: "main" },
  });
  assert.notEqual(rebound.slotId, first.slotId);
  assert.equal(runtime.interrupted.includes("@agent|!a|main"), true);
  assert.equal(pool.sessionForJob("shared-job-slot"), rebound.sessionRef);
  assert.equal(pool.activeCount(), 1);
});

test("failed session acquisition removes the empty lane slot", async () => {
  const runtime = new PoolRuntime({ failEnsureOnce: true });
  const pool = new AgentLanePool({ agentId: "@agent", runtime, runtimeName: "claude" });
  await assert.rejects(
    () =>
      pool.acquire({
        jobSlotId: "job-a",
        laneKey: "@agent|!a|main",
        ctx: { roomId: "!a", threadId: "main" },
      }),
    /ensure failed/,
  );
  assert.equal(pool.snapshot().slots.length, 0);
  const retry = await pool.acquire({
    jobSlotId: "job-a",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  assert.equal(retry.laneKey, "@agent|!a|main");
  assert.equal(pool.snapshot().activeSlots, 1);
});

test("agent-stop-cleans-all-slots: capacity, cleanup errors and closeAll are observable", async () => {
  const runtime = new PoolRuntime({ cleanupError: true });
  const events = [];
  const pool = new AgentLanePool({
    agentId: "@agent",
    runtime,
    runtimeName: "claude",
    maxSessions: 1,
    onEvent: (event) => events.push(event),
  });
  const a = await pool.acquire({
    jobSlotId: "job-a",
    laneKey: "@agent|!a|main",
    ctx: { roomId: "!a", threadId: "main" },
  });
  await assert.rejects(
    () =>
      pool.acquire({
        jobSlotId: "job-b",
        laneKey: "@agent|!b|main",
        ctx: { roomId: "!b", threadId: "main" },
      }),
    /capacity reached/,
  );
  await pool.release("job-a", { discard: true, reason: "turn_error" });
  assert.equal(
    events.some((event) => event.type === "slot_cleanup_error"),
    true,
  );
  assert.equal(
    pool.snapshot().slots.some((slot) => slot.slotId === a.slotId),
    false,
  );

  const b = await pool.acquire({
    jobSlotId: "job-b2",
    laneKey: "@agent|!b|main",
    ctx: { roomId: "!b", threadId: "main" },
  });
  await pool.close();
  assert.equal(pool.closed, true);
  assert.equal(pool.snapshot().activeSlots, 0);
  assert.equal(pool.snapshot().slots.length, 0);
  await assert.rejects(
    () =>
      pool.acquire({
        jobSlotId: "job-c",
        laneKey: "@agent|!c|main",
        ctx: { roomId: "!c", threadId: "main" },
      }),
    /closed/,
  );
});
