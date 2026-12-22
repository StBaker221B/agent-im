import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";
import { createRuntimeSyncQueue } from "../runtime-sync.mjs";

const AGENT_A = "@a:localhost";
const AGENT_B = "@b:localhost";
const ROOM = "!r:localhost";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeStore(t, { agents = [AGENT_A, AGENT_B] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-runtime-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 1,
      homeserver: "http://127.0.0.1:1",
      serverName: "localhost",
      human: {
        id: "@admin:localhost",
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "human-token",
      },
      agents: agents.map((id) => ({
        id,
        name: id.split(":")[0].replace("@", ""),
        displayName: id,
        runtime: "script",
        templateId: "generic",
        accessToken: "t",
        status: "active",
        approvedTools: [],
      })),
      rooms: [
        {
          id: ROOM,
          kind: "group",
          mode: "discussion",
          name: "Room",
          memberIds: ["@admin:localhost", ...agents],
          createdAt: new Date().toISOString(),
        },
      ],
      policy: {},
    }),
  );
  mkdirSync(join(dir, "agents"), { recursive: true });
  return new Store({ dataDir: dir });
}

function commitRuntime(store, agentId, mutate, options = {}) {
  const agent = store.agent(agentId);
  mutate(agent);
  return store.bumpAgentRuntime(agentId, { save: false, ...options });
}

function makeHost(handler = null) {
  let inFlight = 0;
  let maxInFlight = 0;
  const perAgentInFlight = new Map();
  const perAgentMax = new Map();
  const snapshots = [];
  const host = {
    snapshots,
    get maxInFlight() {
      return maxInFlight;
    },
    get inFlight() {
      return inFlight;
    },
    perAgentMax,
    async updateAgent(agent) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const current = (perAgentInFlight.get(agent.id) ?? 0) + 1;
      perAgentInFlight.set(agent.id, current);
      perAgentMax.set(agent.id, Math.max(perAgentMax.get(agent.id) ?? 0, current));
      snapshots.push(structuredClone(agent));
      try {
        if (handler) await handler(agent, snapshots.length);
      } finally {
        inFlight -= 1;
        perAgentInFlight.set(agent.id, (perAgentInFlight.get(agent.id) ?? 1) - 1);
      }
    },
  };
  return host;
}

test("T-DI-30 (1) revoke interleaving: queued resync converges to latest revoke, host ends empty", async (t) => {
  const store = makeStore(t);
  const gate = deferred();
  const started = deferred();
  const host = makeHost(async () => {
    if (host.snapshots.length === 1) {
      started.resolve();
      await gate.promise;
    }
  });
  const queue = createRuntimeSyncQueue({ store, host, maxRounds: 8 });
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["T"];
    },
    { reason: "approve_tool", tool: "T", roomId: ROOM, messageId: "$m1" },
  );
  const first = queue.schedule(AGENT_A, { source: "approve_tool" });
  await started.promise;
  assert.equal(store.decisionOutbox.runtimeSync.length, 1);

  // Admin revokes T while the first host.updateAgent is still in flight.
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = [];
    },
    { reason: "agent_patch", tool: "T" },
  );
  const second = queue.schedule(AGENT_A, { source: "agent_patch" });
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.state, "converged");
  assert.equal(firstResult.revision, 2);
  assert.equal(secondResult.state, "converged");
  assert.equal(host.maxInFlight, 1);
  assert.deepEqual(host.snapshots.at(-1).approvedTools, []);
  assert.equal(host.snapshots.at(-1).approvedTools.includes("T"), false);
  assert.equal(store.agent(AGENT_A).approvedTools.includes("T"), false);
  assert.equal(store.decisionOutbox.runtimeSync.length, 0);
  assert.equal(store.agent(AGENT_A).runtimeRevision, 2);
});

test("T-DI-30 (2) consecutive grants T1/T2 never overlap and both land on host", async (t) => {
  const store = makeStore(t);
  const host = makeHost(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
  const queue = createRuntimeSyncQueue({ store, host, maxRounds: 8 });
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["T1"];
    },
    { reason: "approve_tool", tool: "T1" },
  );
  const first = queue.schedule(AGENT_A, { source: "approve_tool" });
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["T1", "T2"];
    },
    { reason: "approve_tool", tool: "T2" },
  );
  const second = queue.schedule(AGENT_A, { source: "approve_tool" });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.state, "converged");
  assert.equal(r2.state, "converged");
  assert.equal(host.maxInFlight, 1);
  assert.deepEqual(host.snapshots.at(-1).approvedTools, ["T1", "T2"]);
  assert.equal(store.decisionOutbox.runtimeSync.length, 0);
});

test("T-DI-30 (3) host error keeps outbox; next schedule converges and clears", async (t) => {
  const store = makeStore(t);
  let failNext = true;
  const audits = [];
  const host = makeHost(async () => {
    if (failNext) {
      failNext = false;
      throw new Error("host offline");
    }
  });
  const queue = createRuntimeSyncQueue({
    store,
    host,
    maxRounds: 8,
    writeAudit: (entry) => audits.push(entry),
  });
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["Bash"];
    },
    { reason: "approve_tool", tool: "Bash", roomId: ROOM, messageId: "$m1" },
  );
  const failed = await queue.schedule(AGENT_A, { source: "approve_tool" });
  assert.equal(failed.state, "error");
  assert.equal(store.decisionOutbox.runtimeSync.length, 1);
  assert.equal(store.decisionOutbox.runtimeSync[0].minRevision, 1);
  const failedAudit = audits.find((entry) => entry.kind === "decision_outbox_apply_failed");
  assert.equal(failedAudit.op, "runtime_sync");
  assert.equal(failedAudit.agentId, AGENT_A);
  assert.equal(failedAudit.tool, "Bash");
  assert.match(failedAudit.error, /host offline/);

  const converged = await queue.schedule(AGENT_A, { source: "retry" });
  assert.equal(converged.state, "converged");
  assert.equal(converged.revision, 1);
  assert.equal(store.decisionOutbox.runtimeSync.length, 0);
  assert.deepEqual(host.snapshots.at(-1).approvedTools, ["Bash"]);
});

test("T-DI-30 (4) agents do not block each other", async (t) => {
  const store = makeStore(t);
  const gate = deferred();
  const aStarted = deferred();
  const host = makeHost(async (agent) => {
    if (agent.id === AGENT_A) {
      aStarted.resolve();
      await gate.promise;
    }
  });
  const queue = createRuntimeSyncQueue({ store, host, maxRounds: 8 });
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["Bash"];
    },
    { reason: "approve_tool", tool: "Bash" },
  );
  commitRuntime(
    store,
    AGENT_B,
    (agent) => {
      agent.approvedTools = ["Write"];
    },
    { reason: "approve_tool", tool: "Write" },
  );
  const pendingA = queue.schedule(AGENT_A, { source: "approve_tool" });
  await aStarted.promise;
  const resultB = await queue.schedule(AGENT_B, { source: "approve_tool" });
  assert.equal(resultB.state, "converged");
  assert.equal(queue.pending(AGENT_B), 0);
  gate.resolve();
  const resultA = await pendingA;
  assert.equal(resultA.state, "converged");
  assert.equal(host.perAgentMax.get(AGENT_A) ?? 0, 1);
  assert.equal(host.perAgentMax.get(AGENT_B) ?? 0, 1);
  assert.equal(
    store.decisionOutbox.runtimeSync.some((entry) => entry.agentId === AGENT_A || entry.agentId === AGENT_B),
    false,
  );
});

test("T-DI-30 (5) snapshots are deep copies isolated from in-place store mutation", async (t) => {
  const store = makeStore(t);
  const gate = deferred();
  const started = deferred();
  const host = makeHost(async () => {
    if (host.snapshots.length === 1) {
      started.resolve();
      await gate.promise;
    }
  });
  const queue = createRuntimeSyncQueue({ store, host, maxRounds: 8 });
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["T1"];
    },
    { reason: "approve_tool", tool: "T1" },
  );
  const running = queue.schedule(AGENT_A, { source: "approve_tool" });
  await started.promise;
  // Mutate the live store agent in place while the first snapshot is in flight.
  const live = store.agent(AGENT_A);
  live.approvedTools.push("LIVE");
  live.runtimeRevision += 1;
  assert.deepEqual(host.snapshots[0].approvedTools, ["T1"]);
  gate.resolve();
  const result = await running;
  assert.equal(result.state, "converged");
  assert.equal(result.revision, 2);
  assert.deepEqual(host.snapshots.at(-1).approvedTools, ["T1", "LIVE"]);
});

test("T-DI-28 runtimeSync: revoked tool skip, missing agent cleanup, still-dirty and drainPending", async (t) => {
  const store = makeStore(t);
  const audits = [];
  const host = makeHost();
  const queue = createRuntimeSyncQueue({
    store,
    host,
    maxRounds: 2,
    writeAudit: (entry) => audits.push(entry),
  });

  // Revoked tool: approval entry cleared after latest host state has [] and audited as skipped.
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["Bash"];
    },
    { reason: "approve_tool", tool: "Bash", roomId: ROOM, messageId: "$m1" },
  );
  commitRuntime(
    store,
    AGENT_A,
    (agent) => {
      agent.approvedTools = [];
    },
    { reason: "agent_patch", tool: "Bash" },
  );
  const revoked = await queue.schedule(AGENT_A, { source: "drain" });
  assert.equal(revoked.state, "converged");
  assert.deepEqual(host.snapshots.at(-1).approvedTools, []);
  assert.equal(store.decisionOutbox.runtimeSync.length, 0);
  const skipped = audits.find(
    (entry) => entry.kind === "decision_runtime_sync_skipped" && entry.reason === "tool_revoked",
  );
  assert.equal(skipped.agentId, AGENT_A);
  assert.equal(skipped.tool, "Bash");
  assert.equal(skipped.messageId, "$m1");

  // Missing agent clears its entries and audits agent_missing.
  commitRuntime(
    store,
    AGENT_B,
    (agent) => {
      agent.approvedTools = ["Write"];
    },
    { reason: "approve_tool", tool: "Write", roomId: ROOM, messageId: "$m2" },
  );
  store.agent(AGENT_B).status = "deleted";
  const missing = await queue.schedule(AGENT_B, { source: "drain" });
  assert.equal(missing.state, "agent_missing");
  assert.equal(store.decisionOutbox.runtimeSync.length, 0);
  const missingAudit = audits.find(
    (entry) => entry.kind === "decision_runtime_sync_skipped" && entry.reason === "agent_missing",
  );
  assert.equal(missingAudit.agentId, AGENT_B);

  // still_dirty: concurrent changes never settle within maxRounds -> entries retained.
  const dirtyStore = makeStore(t, { agents: [AGENT_A] });
  const dirtyAudits = [];
  const dirtyHost = makeHost(async () => {
    dirtyStore.agent(AGENT_A).runtimeRevision += 1;
  });
  const dirtyQueue = createRuntimeSyncQueue({
    store: dirtyStore,
    host: dirtyHost,
    maxRounds: 2,
    writeAudit: (entry) => dirtyAudits.push(entry),
  });
  commitRuntime(
    dirtyStore,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["Bash"];
    },
    { reason: "agent_patch", tool: "Bash" },
  );
  const dirty = await dirtyQueue.schedule(AGENT_A, { source: "bootstrap" });
  assert.equal(dirty.state, "still_dirty");
  assert.equal(dirtyStore.decisionOutbox.runtimeSync.length, 1);
  const dirtyAudit = dirtyAudits.find((entry) => entry.kind === "decision_runtime_sync_still_dirty");
  assert.equal(dirtyAudit.agentId, AGENT_A);
  assert.equal(dirtyAudit.rounds, 2);
  assert.equal(dirtyHost.maxInFlight, 1);

  // drainPending syncs every agent with pending runtimeSync entries.
  const drainStore = makeStore(t);
  const drainHost = makeHost();
  const drainQueue = createRuntimeSyncQueue({ store: drainStore, host: drainHost, maxRounds: 8 });
  commitRuntime(
    drainStore,
    AGENT_A,
    (agent) => {
      agent.approvedTools = ["Bash"];
    },
    { reason: "agent_patch", tool: "Bash" },
  );
  commitRuntime(
    drainStore,
    AGENT_B,
    (agent) => {
      agent.approvedTools = ["Write"];
    },
    { reason: "agent_patch", tool: "Write" },
  );
  const drained = await drainQueue.drainPending();
  assert.equal(drained.pending, false);
  assert.equal(drained.agents[AGENT_A].state, "converged");
  assert.equal(drained.agents[AGENT_B].state, "converged");
  assert.equal(drainStore.decisionOutbox.runtimeSync.length, 0);
});
