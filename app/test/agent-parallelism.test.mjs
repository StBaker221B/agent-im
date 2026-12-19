import test from "node:test";
import assert from "node:assert/strict";
import {
  PARALLELISM_PROTECTION_MAX,
  P0_FEATURE_STATE,
  coerceAgentParallelism,
  globalParallelismState,
  normalizeStoredAgentParallelism,
  parallelismAuditEntries,
  parallelismState,
  readParallelismConfig,
  runtimeCapabilitiesFor,
} from "../agent-parallelism.mjs";

const claude = {
  capabilities: () => ({
    streaming: true,
    interrupt: true,
    resume: true,
    approval: true,
    tools: true,
    multi_session: true,
  }),
};
const remoteNoInterrupt = {
  capabilities: () => ({
    streaming: true,
    interrupt: false,
    resume: false,
    approval: false,
    tools: false,
    multi_session: true,
  }),
};

test("config-parallelism-default-2-cap-4-raise-8-16-node-cap", () => {
  const defaults = readParallelismConfig({});
  assert.equal(defaults.defaultParallelism, 2);
  assert.equal(defaults.maxParallelism, 4);
  assert.equal(defaults.nodeParallelism, 4);
  assert.equal(defaults.protectionMax, 64);
  assert.equal(defaults.featureState, P0_FEATURE_STATE);
  assert.equal(defaults.effectiveParallelism, 1);

  const raised = readParallelismConfig({
    AGENT_IM_AGENT_PARALLELISM: "3",
    AGENT_IM_AGENT_PARALLELISM_MAX: "16",
    AGENT_IM_NODE_PARALLELISM: "8",
  });
  assert.equal(raised.defaultParallelism, 3);
  assert.equal(raised.maxParallelism, 16);
  assert.equal(raised.nodeParallelism, 8);
  assert.equal(coerceAgentParallelism(16, { runtime: "claude", config: raised }), 16);
  assert.throws(
    () => coerceAgentParallelism(17, { runtime: "claude", config: raised }),
    (err) => err.status === 400,
  );
  assert.throws(
    () =>
      readParallelismConfig({
        AGENT_IM_AGENT_PARALLELISM_MAX: String(PARALLELISM_PROTECTION_MAX + 1),
      }),
    /between 1 and 64/,
  );
  assert.throws(
    () => readParallelismConfig({ AGENT_IM_AGENT_PARALLELISM: "5" }),
    /must be less than or equal/,
  );
  assert.throws(() => readParallelismConfig({ AGENT_IM_AGENT_PARALLELISM: "2.5" }), /integer/);
});

test("parallelism coercion defaults, validates and forces script runtime to 1", () => {
  const config = readParallelismConfig({});
  assert.equal(coerceAgentParallelism(undefined, { runtime: "claude", config }), 2);
  assert.equal(coerceAgentParallelism(undefined, { runtime: "script", config }), 1);
  assert.equal(
    coerceAgentParallelism(9, {
      runtime: "script",
      config: readParallelismConfig({
        AGENT_IM_AGENT_PARALLELISM_MAX: "16",
      }),
    }),
    1,
  );
  assert.equal(normalizeStoredAgentParallelism({ id: "old", runtime: "claude" }, config), 2);
  assert.equal(normalizeStoredAgentParallelism({ id: "old-script", runtime: "script" }, config), 1);
  assert.throws(
    () => coerceAgentParallelism(0, { runtime: "claude", config }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => coerceAgentParallelism("2.5", { runtime: "claude", config }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => coerceAgentParallelism(5, { runtime: "claude", config }),
    (err) => err.status === 400,
  );
  assert.throws(
    () => normalizeStoredAgentParallelism({ id: "bad", parallelism: 99 }, config),
    /invalid stored parallelism/,
  );
});

test("parallel-gate-p0-effective-1 exposes capabilities and audit placeholders", () => {
  const config = readParallelismConfig({});
  const agent = { id: "@a:localhost", runtime: "claude", parallelism: 2 };
  const state = parallelismState(agent, claude, config);
  assert.equal(state.configuredParallelism, 2);
  assert.equal(state.effectiveParallelism, 1);
  assert.equal(state.featureState, "p0_config_only");
  assert.equal(state.nodeParallelism, 4);
  assert.equal(state.parallelismBlockedReason, "p0_config_only");
  assert.equal(state.runtimeCapabilities.parallelEligible, true);
  assert.deepEqual(state.runtimeCapabilities.unsupportedReasons, []);

  const remoteState = parallelismState({ ...agent, runtime: "host_remote" }, remoteNoInterrupt, config);
  assert.equal(remoteState.runtimeCapabilities.parallelEligible, false);
  assert.deepEqual(remoteState.runtimeCapabilities.unsupportedReasons, ["interrupt"]);
  const entries = parallelismAuditEntries({ ...agent, runtime: "host_remote" }, remoteNoInterrupt, config);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["parallel_gate_blocked", "parallel_unsupported"],
  );
  assert.equal(
    entries.every((entry) => entry.effectiveParallelism === 1),
    true,
  );

  const degraded = parallelismAuditEntries({ ...agent, runtime: "unknown" }, null, config);
  assert.deepEqual(
    degraded.map((entry) => entry.kind),
    ["parallel_gate_blocked", "parallel_degraded"],
  );
  assert.deepEqual(runtimeCapabilitiesFor(null, "script").unsupportedReasons, ["runtime_unavailable"]);
  assert.equal(globalParallelismState(config).effectiveParallelism, 1);
});

test("parallelism gates expose production effective only after the engine gate opens", () => {
  const config = readParallelismConfig({ AGENT_IM_NODE_PARALLELISM: "3" });
  const agent = { id: "@a:localhost", runtime: "claude", parallelism: 4 };
  const activeGate = {
    effectiveMode: "production",
    featureState: "p3_production",
    effectiveParallelism: 3,
    nodeParallelism: 3,
    blockedReason: null,
    missing: [],
  };
  const active = parallelismState(agent, claude, config, activeGate);
  assert.equal(active.configuredParallelism, 4);
  assert.equal(active.effectiveParallelism, 3);
  assert.equal(active.featureState, "p3_production");
  assert.equal(active.parallelismBlockedReason, null);
  assert.deepEqual(active.parallelismMissing, []);
  assert.equal(globalParallelismState(config, activeGate).effectiveParallelism, 3);
  assert.equal(parallelismAuditEntries(agent, claude, config, activeGate)[0].kind, "parallel_enabled");

  const unsupported = parallelismState(
    { ...agent, runtime: "host_remote" },
    remoteNoInterrupt,
    config,
    activeGate,
  );
  assert.equal(unsupported.effectiveParallelism, 1);
  assert.equal(unsupported.parallelismBlockedReason, "interrupt");

  const blockedGate = {
    ...activeGate,
    effectiveMode: "off",
    featureState: "p2_sessions_memory",
    effectiveParallelism: 1,
    blockedReason: "shared_memory",
    missing: ["shared_memory"],
  };
  const blocked = parallelismState(agent, claude, config, blockedGate);
  assert.equal(blocked.effectiveParallelism, 1);
  assert.equal(blocked.featureState, "p2_sessions_memory");
  assert.equal(blocked.parallelismBlockedReason, "shared_memory");
  assert.deepEqual(blocked.parallelismMissing, ["shared_memory"]);
  assert.equal(globalParallelismState(config, blockedGate).effectiveParallelism, 1);
});
