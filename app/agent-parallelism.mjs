// Configuration and status helpers for per-agent conversation parallelism.
// Static config stays at effective=1 unless Gateway supplies an open P3 gate.

export const P0_FEATURE_STATE = "p0_config_only";
export const PARALLELISM_PROTECTION_MAX = 64;
export const NODE_PARALLELISM_PROTECTION_MAX = 1024;

function badConfig(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function envInteger(env, name, fallback, { min = 1, max }) {
  const raw = String(env?.[name] ?? "").trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw badConfig(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw badConfig(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

export function readParallelismConfig(env = process.env) {
  const defaultParallelism = envInteger(env, "AGENT_IM_AGENT_PARALLELISM", 2, {
    min: 1,
    max: PARALLELISM_PROTECTION_MAX,
  });
  const maxParallelism = envInteger(env, "AGENT_IM_AGENT_PARALLELISM_MAX", 4, {
    min: 1,
    max: PARALLELISM_PROTECTION_MAX,
  });
  if (defaultParallelism > maxParallelism) {
    throw badConfig(
      "AGENT_IM_AGENT_PARALLELISM must be less than or equal to AGENT_IM_AGENT_PARALLELISM_MAX",
    );
  }
  const nodeParallelism = envInteger(env, "AGENT_IM_NODE_PARALLELISM", 4, {
    min: 1,
    max: NODE_PARALLELISM_PROTECTION_MAX,
  });
  return Object.freeze({
    defaultParallelism,
    maxParallelism,
    nodeParallelism,
    protectionMax: PARALLELISM_PROTECTION_MAX,
    nodeProtectionMax: NODE_PARALLELISM_PROTECTION_MAX,
    featureState: P0_FEATURE_STATE,
    effectiveParallelism: 1,
  });
}

export function coerceAgentParallelism(
  input,
  { runtime, config, missingDefault = true, invalidStatus = 400 } = {},
) {
  if (!config) throw new Error("parallelism config is required");
  const missing = input === undefined || input === null || input === "";
  if (missing) {
    if (!missingDefault) throw badConfig("parallelism is required");
    return runtime === "script" ? 1 : config.defaultParallelism;
  }
  const value =
    typeof input === "number"
      ? input
      : typeof input === "string" && /^\d+$/.test(input.trim())
        ? Number(input.trim())
        : Number.NaN;
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > config.maxParallelism ||
    !Number.isInteger(value)
  ) {
    throw Object.assign(new Error(`parallelism must be an integer between 1 and ${config.maxParallelism}`), {
      status: invalidStatus,
    });
  }
  return runtime === "script" ? 1 : value;
}

export function normalizeStoredAgentParallelism(agent, config) {
  try {
    return coerceAgentParallelism(agent?.parallelism, {
      runtime: agent?.runtime,
      config,
      missingDefault: true,
      invalidStatus: 500,
    });
  } catch (err) {
    throw new Error(
      `invalid stored parallelism for agent ${agent?.name ?? agent?.id ?? "unknown"}: ${err.message}`,
      { cause: err },
    );
  }
}

export function runtimeCapabilitiesFor(runtime, runtimeName = null) {
  let raw;
  try {
    raw = runtime?.capabilities?.() ?? null;
  } catch {
    raw = null;
  }
  if (!raw) {
    return {
      available: false,
      streaming: false,
      interrupt: false,
      resume: false,
      approval: false,
      tools: false,
      multi_session: false,
      parallelEligible: false,
      unsupportedReasons: ["runtime_unavailable"],
    };
  }
  const multiSession = Boolean(raw.multi_session);
  const interrupt = Boolean(raw.interrupt);
  const unsupportedReasons = [];
  if (runtimeName === "script") unsupportedReasons.push("script_runtime");
  if (!multiSession) unsupportedReasons.push("multi_session");
  if (!interrupt) unsupportedReasons.push("interrupt");
  return {
    available: true,
    streaming: Boolean(raw.streaming),
    interrupt,
    resume: Boolean(raw.resume),
    approval: Boolean(raw.approval),
    tools: Boolean(raw.tools),
    multi_session: multiSession,
    parallelEligible: runtimeName !== "script" && multiSession && interrupt,
    unsupportedReasons,
  };
}

function effectiveParallelism(configuredParallelism, runtimeCapabilities, config, gate) {
  if (!gate || !["mock", "production"].includes(gate.effectiveMode)) {
    return {
      effectiveParallelism: 1,
      blockedReason:
        configuredParallelism > 1 ? (gate?.blockedReason ?? gate?.featureState ?? config.featureState) : null,
    };
  }
  if (!runtimeCapabilities.parallelEligible) {
    return {
      effectiveParallelism: 1,
      blockedReason: runtimeCapabilities.unsupportedReasons[0] ?? "runtime_unsupported",
    };
  }
  const nodeCap =
    gate.effectiveMode === "production"
      ? Number(gate.effectiveParallelism) || Number(gate.nodeParallelism) || config.nodeParallelism
      : Number(gate.nodeParallelism) || config.nodeParallelism;
  return {
    effectiveParallelism: Math.max(1, Math.min(configuredParallelism, nodeCap)),
    blockedReason: null,
  };
}

export function parallelismState(agent, runtime, config, gate = null) {
  const configuredParallelism = normalizeStoredAgentParallelism(agent, config);
  const runtimeCapabilities = runtimeCapabilitiesFor(runtime, agent.runtime);
  const effective = effectiveParallelism(configuredParallelism, runtimeCapabilities, config, gate);
  return {
    configuredParallelism,
    effectiveParallelism: effective.effectiveParallelism,
    featureState: gate?.featureState ?? config.featureState,
    nodeParallelism: config.nodeParallelism,
    runtimeCapabilities,
    parallelismBlockedReason: effective.blockedReason,
    parallelismMissing: Array.isArray(gate?.missing) ? [...gate.missing] : [],
  };
}

export function parallelismAuditEntries(agent, runtime, config, gate = null) {
  const state = parallelismState(agent, runtime, config, gate);
  if (state.configuredParallelism <= 1) return [];
  const base = {
    agentId: agent.id,
    configuredParallelism: state.configuredParallelism,
    effectiveParallelism: state.effectiveParallelism,
    featureState: state.featureState,
    nodeParallelism: state.nodeParallelism,
  };
  if (state.effectiveParallelism > 1) {
    return [
      {
        kind: "parallel_enabled",
        ...base,
      },
    ];
  }
  const entries = [
    {
      kind: "parallel_gate_blocked",
      ...base,
      reason: state.parallelismBlockedReason,
    },
  ];
  if (!state.runtimeCapabilities.parallelEligible) {
    entries.push({
      kind: state.runtimeCapabilities.available ? "parallel_unsupported" : "parallel_degraded",
      ...base,
      missing: [...state.runtimeCapabilities.unsupportedReasons],
    });
  }
  return entries;
}

export function globalParallelismState(config, gate = null) {
  const effectiveParallelism =
    gate?.effectiveMode === "production" ? Number(gate.effectiveParallelism) || 1 : 1;
  return {
    featureState: gate?.featureState ?? config.featureState,
    configuredDefault: config.defaultParallelism,
    configuredMax: config.maxParallelism,
    protectionMax: config.protectionMax,
    nodeParallelism: config.nodeParallelism,
    nodeProtectionMax: config.nodeProtectionMax,
    effectiveParallelism,
    rollback: {
      available: true,
      strategy: "drain_to_serial",
      effectiveParallelism: 1,
    },
  };
}
