// Wires the control-plane state to the protocol engine, Matrix clients and
// runtimes. One process hosts every agent worker.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "../engine/src/config.mjs";
import { Engine } from "../engine/src/scheduler.mjs";
import { ClaudeAdapter } from "../engine/src/claude-adapter.mjs";
import { CliAdapter } from "../engine/src/cli-adapter.mjs";
import { CLI_RUNTIME_NAMES, cliRuntimeProfile } from "../engine/src/cli-runtimes.mjs";
import { ScriptPeer, scripts } from "../engine/src/script-peer.mjs";
import { MatrixClient } from "../engine/src/matrix-transport.mjs";
import { matrixOutboxPath } from "../engine/src/matrix-outbox.mjs";
import { Gateway } from "../engine/src/gateway.mjs";
import { TurnStore } from "./turns.mjs";
import { defaultModelForRuntime, estimateCost } from "./model-pricing.mjs";
import { agentsDir, composeSystemPrompt, localpart } from "./store.mjs";
import { buildAgentAwareness } from "./agent-awareness.mjs";
import { getTemplate } from "./role-templates.mjs";
import { mergeToolArgs, toolArgsFor } from "./tool-policy.mjs";
import { RemoteHostRuntime } from "./remote-runtime.mjs";
import { PeerRuntime } from "./peer-runtime.mjs";
import { OrgHostRuntime } from "./org-host-runtime.mjs";
import { budgetStatus } from "./budget.mjs";
import { readParallelismConfig } from "./agent-parallelism.mjs";
import { MemoryBroker } from "./agent-shared-memory.mjs";
import { createExperienceRuntime } from "./experience-wiring.mjs";
import { isSystemLocalpart, parseMatrixId } from "./system-identity.mjs";
import { agentBlockedPeer } from "./agent-dm.mjs";

/**
 * Wrap an audit sink so every event persists a tenantId at write time. The
 * resolver sees gateway-internal events (inbound/triage_skip/tool_use/...) and
 * may resolve the tenant from roomId/agentId/taskId. A missing/unresolvable
 * tenant falls back to "default"; an explicit entry.tenantId always wins.
 */
export function tenantAuditWriter({ resolveTenant = () => null, write } = {}) {
  if (typeof write !== "function") throw new Error("tenantAuditWriter requires a write sink");
  return {
    write(entry = {}) {
      let tenantId = entry.tenantId;
      if (!tenantId) {
        try {
          tenantId = resolveTenant(entry);
        } catch {
          tenantId = null;
        }
      }
      write({ ...entry, tenantId: tenantId || "default" });
    },
  };
}

function engineProfile(agent, humanId, busMode = false) {
  return {
    id: agent.id,
    name: agent.name,
    displayName: agent.displayName,
    role: agent.role,
    paused: agent.status === "paused",
    driver: agent.driver === "external" ? "external" : "gateway",
    owner: humanId,
    roles: agent.roles ?? [],
    domains: agent.domains ?? [],
    speakMode: "volunteer",
    // Bus mode: force the pointed-address policy without migrating state.
    wakePolicy: busMode ? "mention_only" : (agent.wakePolicy ?? "mention_only"),
    runtime: agent.runtime,
    sessionScope: agent.sessionScope ?? "room",
    parallelism: agent.parallelism ?? 1,
    toolsMode: agent.toolsMode,
    toolsEnabled: Boolean(agent.toolsEnabled),
    fullAccess: Boolean(agent.fullAccess),
    toolGate: Boolean(agent.toolGate && !agent.fullAccess),
    canInvite: "allowlist",
    allowlist: [],
  };
}

function remoteAgentConfig(agent) {
  const config = {
    id: agent.id,
    name: agent.name,
    displayName: agent.displayName,
    runtime: agent.runtime,
    model: agent.model ?? null,
    dshProfile: agent.dshProfile ?? null,
    hermesProfile: agent.hermesProfile ?? null,
    cwd: agent.cwd ? resolve(agent.cwd) : null,
    sessionScope: agent.sessionScope ?? "room",
    fullAccess: Boolean(agent.fullAccess),
    toolGate: Boolean(agent.toolGate && !agent.fullAccess),
  };
  if (agent.runtime === "claude" || CLI_RUNTIME_NAMES.includes(agent.runtime)) {
    const template = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
    const mode = agent.toolsMode ?? (agent.toolsEnabled ? "template" : "off");
    config.systemPrompt = composeSystemPrompt(agent);
    config.extraArgs =
      agent.runtime === "claude"
        ? mergeToolArgs(
            agent.extraArgs ?? [],
            toolArgsFor(
              template,
              agent.fullAccess ? "full" : mode,
              agent.runtime,
              agent.approvedTools ?? [],
              Boolean(agent.fullAccess),
            ),
          )
        : (agent.extraArgs ?? []);
  } else if (agent.runtime === "script") {
    config.script = agent.script ?? "reviewer";
  }
  return config;
}

function memberRecord(store, id) {
  if (store.systemIdentity?.id && id === store.systemIdentity.id) {
    return {
      id,
      displayName: store.systemIdentity.displayName || "系统通知",
      localpart: localpart(id),
      kind: "system",
      role: null,
      status: "active",
    };
  }
  const agent = store.agent(id);
  if (agent && agent.status !== "deleted") {
    return {
      id,
      displayName: agent.displayName,
      localpart: agent.name,
      kind: "agent",
      role: agent.role,
      status: agent.status ?? "active",
    };
  }
  const parsed = parseMatrixId(id);
  if (parsed && isSystemLocalpart(parsed.localpart)) {
    return {
      id,
      displayName: localpart(id),
      localpart: localpart(id),
      kind: "unknown",
      role: null,
      status: "active",
    };
  }
  return {
    id,
    displayName: id === store.human.id ? store.human.displayName : localpart(id),
    localpart: localpart(id),
    kind: "human",
    role: null,
    status: "active",
  };
}

function resolveAwarenessProvider(provider, args, label, log) {
  if (typeof provider !== "function") return null;
  try {
    const value = provider(args);
    return Array.isArray(value) ? value : null;
  } catch (err) {
    log(`[gateway] ${label} awareness provider failed: ${err.message}`);
    return null;
  }
}

function resolveDecisionProvider(provider, args, log) {
  if (typeof provider !== "function") return null;
  try {
    const value = provider(args);
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object" && Array.isArray(value.items)) return value;
    return null;
  } catch (err) {
    log(`[gateway] decision awareness provider failed: ${err.message}`);
    return null;
  }
}

function turnTimeoutMsFor(agent) {
  const perAgent = Number(agent?.turnTimeoutMs);
  if (Number.isFinite(perAgent) && perAgent > 0) return perAgent;
  const env = Number(process.env.AGENT_IM_TURN_TIMEOUT_MS);
  if (Number.isFinite(env) && env > 0) return env;
  // No wall-clock cap by default. Long-running agents may run until the
  // platform stuck-turn watchdog sees no progress; per-agent/env can opt in.
  return 0;
}

function envMemberRefreshMs() {
  const raw = process.env.AGENT_IM_MEMBER_REFRESH_MS;
  // New agents are joined right after room creation, so the gateway's room
  // membership snapshot can be a few seconds stale; refresh frequently enough
  // that newly added agents are woken by mentions without a long delay.
  if (raw === undefined || raw === "") return 4000;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 4000;
}

/**
 * Build one room snapshot from the control-plane store plus the engine's
 * current membership.
 *
 * The engine room is the source of truth for who is in the room. In process
 * mode the child store keeps the room object it received at attachRoom time
 * and is not rewritten by host.syncRoom, so store.memberIds can be stale;
 * scheduler passes the engine member ids explicitly on every turn.
 */
export function buildRoomContext({
  store,
  engine = null,
  roomId,
  agentId,
  memberIds = null,
  membershipChanges = [],
  systemIds = null,
  tasks = null,
  goals = null,
  artifacts = null,
  pendingDecisions = null,
  now = Date.now(),
} = {}) {
  const room = store.room(roomId);
  const self = store.agent(agentId);
  if (!room || !self) return null;
  const engineRoom = engine?.rooms?.get?.(roomId) ?? null;
  let currentMemberIds = Array.isArray(memberIds)
    ? memberIds
    : Array.isArray(engineRoom?.members)
      ? engineRoom.members
      : (room.memberIds ?? []);
  const excluded = new Set(
    [store.systemIdentity?.id, ...(systemIds instanceof Set ? systemIds : (systemIds ?? []))].filter(Boolean),
  );
  currentMemberIds = currentMemberIds.filter((id) => !excluded.has(id));
  const members = currentMemberIds.map((id) => memberRecord(store, id));
  const directory = (store.agents ?? []).filter((agent) => agent && agent.status !== "deleted");
  return buildAgentAwareness({
    room: {
      ...room,
      kind: engineRoom?.kind ?? room.kind,
      // Overwrite the possibly stale store copy so self.isMember is computed
      // from the same membership as the roster and memberCount.
      memberIds: currentMemberIds,
      memberCount: currentMemberIds.length,
      ownerId: room.ownerId ?? store.human.id,
    },
    self: {
      ...self,
      status: self.status ?? "active",
      hostId: self.hostId ?? "local",
    },
    members,
    directory,
    membershipChanges,
    tasks,
    goals,
    artifacts,
    pendingDecisions,
    now,
  });
}

function createUnavailableRuntime(message, peerNodeId = null) {
  return {
    unavailableForPeer: peerNodeId,
    capabilities: () => ({
      streaming: false,
      interrupt: false,
      resume: false,
      approval: false,
      tools: false,
      multi_session: false,
    }),
    async ensureSession(ctx = {}) {
      return { key: `unavailable:${ctx.roomId ?? ""}/${ctx.threadId ?? "main"}` };
    },
    // Rejecting surfaces a normal turn_error in the gateway instead of
    // crashing the host (for example when a peer node is offline/removed on
    // restart). Returning an async iterator avoids generator lint warnings.
    send() {
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              throw new Error(message);
            },
          };
        },
      };
    },
    async resetSessions() {
      return false;
    },
    async health() {
      return [{ key: "unavailable", alive: false, error: message }];
    },
    async close() {},
  };
}

function createRuntime(
  agent,
  {
    log,
    remoteTurnBroker = null,
    hostStore = null,
    toolGate = null,
    peers = null,
    localNodeId = null,
    getOrgHost = null,
  },
) {
  if (agent.hostId && String(agent.hostId).startsWith("peer:")) {
    const peerNodeId = String(agent.hostId).slice("peer:".length);
    const peer = peers?.get?.(peerNodeId) ?? null;
    if (!peer || peer.status !== "active") {
      const message = `peer node unavailable: ${peerNodeId}`;
      log(`[gateway] ${agent.id}: ${message}`);
      return createUnavailableRuntime(message, peerNodeId);
    }
    return new PeerRuntime({
      agentId: agent.id,
      localNodeId,
      peer,
      agentConfig: { ...remoteAgentConfig(agent), cwd: null },
      toolGate: toolGate ? { url: toolGate.peerUrl ?? toolGate.url, token: toolGate.token } : null,
      log,
    });
  }
  if (agent.hostId && String(agent.hostId).startsWith("org:")) {
    return new OrgHostRuntime({
      agentId: agent.id,
      targetHostId: String(agent.hostId).slice("org:".length),
      getOrgHost,
      agentConfig: { ...remoteAgentConfig(agent), cwd: null },
      log,
    });
  }
  if (agent.hostId && agent.hostId !== "local") {
    if (!remoteTurnBroker) throw new Error(`runtime host broker missing for ${agent.id}`);
    return new RemoteHostRuntime({
      agentId: agent.id,
      hostId: agent.hostId,
      broker: remoteTurnBroker,
      hostStore,
      agentConfig: remoteAgentConfig(agent),
      log,
    });
  }
  const home = agent.agentHome ?? join(agentsDir, agent.name);
  mkdirSync(join(home, "workspace"), { recursive: true });
  mkdirSync(join(home, "sessions"), { recursive: true });
  mkdirSync(join(home, "knowledge"), { recursive: true });
  if (agent.runtime === "claude") {
    const template = getTemplate(agent.templateId) ?? getTemplate(agent.role);
    const fullAccess = Boolean(agent.fullAccess);
    let gateArgs = [];
    const gateEnv = {};
    if (agent.toolGate && !fullAccess && toolGate?.url && toolGate?.token) {
      const hookPath = resolve(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "scripts",
        "claude-tool-gate.mjs",
      ).replaceAll("\\", "/");
      const settingsPath = join(home, "tool-gate-settings.json");
      writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: "*",
                  hooks: [
                    {
                      type: "command",
                      command: process.execPath,
                      args: [hookPath],
                      timeout: 10_000,
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      gateArgs = ["--settings", settingsPath];
      gateEnv.AGENT_IM_TOOL_GATE_URL = toolGate.url;
      gateEnv.AGENT_IM_TOOL_GATE_TOKEN = toolGate.token;
      gateEnv.AGENT_IM_TOOL_GATE_AGENT = agent.id;
    }
    const mode = fullAccess ? "full" : (agent.toolsMode ?? (agent.toolsEnabled ? "template" : "off"));
    return new ClaudeAdapter({
      command: String(process.env.AGENT_IM_CLAUDE_BIN ?? "").trim() || "claude",
      cwd: agent.cwd ? resolve(agent.cwd) : join(home, "workspace"),
      agentId: agent.id,
      model: agent.model,
      systemPrompt: composeSystemPrompt(agent),
      turnTimeoutMs: turnTimeoutMsFor(agent),
      // Same person across rooms: one Claude session per agent, not per room.
      sessionScope: agent.sessionScope ?? "room",
      sessionStorePath: join(home, "sessions", "claude.json"),
      // Re-apply the current policy even if state has stale tool flags.
      extraArgs: [
        ...mergeToolArgs(
          agent.extraArgs ?? [],
          toolArgsFor(template, mode, agent.runtime, agent.approvedTools ?? [], fullAccess),
        ),
        ...gateArgs,
      ],
      env: gateEnv,
      bare: gateArgs.length === 0,
      log: (msg) => log(`[claude:${agent.name}] ${msg}`),
    });
  }
  if (CLI_RUNTIME_NAMES.includes(agent.runtime)) {
    const profile = cliRuntimeProfile(agent.runtime);
    const template = getTemplate(agent.templateId) ?? getTemplate(agent.role) ?? getTemplate("generic");
    const hookMeta = profile.capabilities?.approvalHook;
    const approvalHook =
      agent.toolGate &&
      !agent.fullAccess &&
      toolGate?.url &&
      toolGate?.token &&
      hookMeta?.supported &&
      hookMeta?.autoWire
        ? {
            url: toolGate.url,
            token: toolGate.token,
            agentId: agent.id,
            bypassHookTrust: Boolean(hookMeta.trust?.bypassFlag),
          }
        : null;
    return new CliAdapter(profile, {
      agentId: agent.id,
      agentName: agent.name,
      cwd: agent.cwd ? resolve(agent.cwd) : join(home, "workspace"),
      model: agent.model,
      profileName:
        agent.runtime === "hermes"
          ? (agent.hermesProfile ?? undefined)
          : agent.runtime === "dsh"
            ? (agent.dshProfile ?? undefined)
            : undefined,
      systemPrompt: composeSystemPrompt(agent),
      turnTimeoutMs: turnTimeoutMsFor(agent),
      // One native session per agent, same as the Claude adapter default.
      sessionScope: agent.sessionScope ?? "room",
      sessionStorePath: join(home, "sessions", `${agent.runtime}.json`),
      promptDir: join(home, "sessions"),
      // DSH: keep sessions in the agent home instead of the user's ~/.dsh.
      sessionRoot: agent.runtime === "dsh" ? join(home, "sessions", "dsh-sessions") : undefined,
      approvalHook,
      role: template,
      fullAccess: Boolean(agent.fullAccess),
      log: (msg) => log(`[${agent.runtime}:${agent.name}] ${msg}`),
    });
  }
  if (agent.runtime === "script") {
    const handler = scripts[agent.script ?? "reviewer"] ?? scripts.reviewer;
    return new ScriptPeer({ agentId: agent.id, handler });
  }
  throw new Error(`unknown runtime: ${agent.runtime}`);
}

export async function createHost({
  store,
  dataDir,
  kinds: sharedKinds = null,
  systemIdentity = null,
  systemIds = null,
  onEvent = null,
  onTurnEnd = null,
  onToolGateTurnEnd = null,
  onTaskCreate = null,
  onTaskAssign = null,
  onTaskDone = null,
  onTaskBlocked = null,
  onTaskFailed = null,
  onTaskAwaiting = null,
  onTaskClaim = null,
  onTaskRelease = null,
  onRoomRequest = null,
  onRoomInvite = null,
  onInviteReceived = null,
  onTurnError = null,
  onArtifact = null,
  onDecisionInvalidate = null,
  executionProvider = null,
  onLeaseRenew = null,
  onLeaseRelease = null,
  leaseRenewMs = 300_000,
  taskProvider = null,
  experienceTasks = null,
  issueStore = null,
  issueSink = null,
  goalProvider = null,
  artifactProvider = null,
  decisionProvider = null,
  memberRefreshMs = null,
  remoteTurnBroker = null,
  hostStore = null,
  peers = null,
  localNodeId = null,
  getOrgHost = null,
  toolGate = null,
  audit = null,
  busMode = process.env.AGENT_IM_BUS === "1",
  parallelismConfig = readParallelismConfig(process.env),
  laneSchedulerMode = process.env.AGENT_IM_LANE_SCHEDULER ?? "off",
  requireToolGate = process.env.AGENT_IM_REQUIRE_TOOL_GATE === "1",
  log = console.log,
}) {
  // Admin UI persists the parallel scheduler choice in policy.parallelismMode.
  // Emergency env rollback still wins; env mode remains the fallback when unset.
  const policyParallelRaw = String(store?.policy?.parallelismMode ?? "")
    .trim()
    .toLowerCase();
  const policyParallelMode = ["off", "production", "rollback"].includes(policyParallelRaw)
    ? policyParallelRaw
    : null;
  if (
    String(process.env.AGENT_IM_LANE_SCHEDULER ?? "")
      .trim()
      .toLowerCase() === "rollback"
  ) {
    laneSchedulerMode = "rollback";
  } else if (policyParallelMode) {
    laneSchedulerMode = policyParallelMode;
  }
  if (String(laneSchedulerMode).trim().toLowerCase() === "production") {
    // The UI switch implies the prerequisites the gate requires; env vars are still
    // honored for legacy deployments and emergency rollback.
    busMode = true;
    requireToolGate = true;
  }
  const humanId = store.human.id;
  const kinds = sharedKinds ?? new Map();
  kinds.set(humanId, "human");
  for (const agent of store.agents) {
    if (agent.status === "deleted") continue;
    kinds.set(agent.id, "agent");
  }
  const effectiveSystem = systemIdentity ?? store.systemIdentity ?? null;
  if (effectiveSystem?.id) kinds.set(effectiveSystem.id, "system");
  const remoteSystemIds = new Set(Array.isArray(systemIds) ? systemIds : (systemIds ?? []));
  if (effectiveSystem?.id) remoteSystemIds.add(effectiveSystem.id);

  let engine = null;
  const roomContextProvider = ({
    roomId,
    agentId,
    memberIds = null,
    membershipChanges = [],
    messages = [],
  }) =>
    buildRoomContext({
      store,
      engine,
      roomId,
      agentId,
      memberIds,
      membershipChanges,
      systemIds: remoteSystemIds,
      tasks: resolveAwarenessProvider(taskProvider, { roomId, agentId }, "task", log),
      goals: resolveAwarenessProvider(goalProvider, { roomId, agentId }, "goal", log),
      artifacts: resolveAwarenessProvider(artifactProvider, { roomId, agentId }, "artifact", log),
      pendingDecisions: resolveDecisionProvider(decisionProvider, { roomId, agentId, messages }, log),
      now: Date.now(),
    });
  const policy = store.policy ?? {};
  engine = new Engine({
    roomContextProvider,
    now: Date.now(),
    quietWindowMs: 30_000,
    maxTurnMs: 300_000,
    lazyConsensusMs: 60_000,
    // Product default: no discussion budget and no turn cap. Positive values
    // are opt-in guards; 0 means unlimited.
    maxAgentChain: Number(policy.maxAgentChain) || 0,
    maxAgentRuns: Number(policy.maxAgentRuns) || 0,
    maxAgentMessages: Number(policy.maxAgentMessages) || 0,
    maxDiscussionMs: Number(policy.maxDiscussionMs) || 0,
    maxHandoffHops: Number(policy.maxHandoffHops) || 0,
    handoffWindowMs: Number(policy.handoffWindowMs) || 60_000,
    busMode,
  });
  engine.addHuman({ id: humanId });

  const clients = new Map();
  const runtimes = new Map();
  const roomModes = new Map(store.rooms.map((room) => [room.id, room.mode ?? "brief"]));
  const edgeOutboxOptions = (userId) =>
    /^edge$/i.test(String(process.env.AGENT_IM_ROLE ?? "").trim())
      ? { outboxPath: matrixOutboxPath(dataDir, userId, store.homeserver) }
      : {};
  for (const agent of store.agents) {
    if (agent.status === "deleted") continue;
    engine.addAgent(engineProfile(agent, humanId, busMode));
    clients.set(
      agent.id,
      new MatrixClient({
        homeserver: store.homeserver,
        userId: agent.id,
        accessToken: agent.accessToken,
        kinds,
        log: (msg) => log(`[matrix:${agent.name}] ${msg}`),
        ...edgeOutboxOptions(agent.id),
      }),
    );
    runtimes.set(
      agent.id,
      createRuntime(agent, {
        dataDir,
        log,
        remoteTurnBroker,
        hostStore,
        toolGate,
        peers,
        localNodeId,
        getOrgHost,
      }),
    );
  }

  const spendToday = new Map();
  const spendRoomToday = new Map();
  let spendDay = new Date().toISOString().slice(0, 10);
  const ensureSpendDay = () => {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== spendDay) {
      spendDay = day;
      spendToday.clear();
      spendRoomToday.clear();
    }
  };
  const usageUsd = (agentId, costUsd, usage, ts = null) => {
    const real = Number(costUsd) || 0;
    if (real > 0) return real;
    const agent = store.agent(agentId);
    const at = ts ? new Date(ts) : new Date();
    const estimate = estimateCost({
      model: agent?.model ?? defaultModelForRuntime(agent?.runtime),
      usage,
      at: Number.isNaN(at.getTime()) ? new Date() : at,
    });
    return estimate?.usd ?? 0;
  };
  const auditPath = join(dataDir, "audit.jsonl");
  if (existsSync(auditPath)) {
    try {
      for (const line of readFileSync(auditPath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.kind !== "usage" || !entry.agentId) continue;
        if (String(entry.ts ?? "").slice(0, 10) !== spendDay) continue;
        const cost = usageUsd(entry.agentId, entry.costUsd, entry.usage, entry.ts);
        spendToday.set(entry.agentId, (spendToday.get(entry.agentId) ?? 0) + cost);
        if (entry.roomId) spendRoomToday.set(entry.roomId, (spendRoomToday.get(entry.roomId) ?? 0) + cost);
      }
    } catch {
      // ignore unreadable audit
    }
  }
  const budgetCheck = (agentId, roomId = null) => {
    ensureSpendDay();
    return budgetStatus({
      agentSpent: spendToday.get(agentId) ?? 0,
      agentCap: Number(store.agent(agentId)?.dailyBudgetUsd) || 0,
      roomSpent: roomId ? (spendRoomToday.get(roomId) ?? 0) : 0,
      roomCap: Number(roomId ? store.room(roomId)?.dailyBudgetUsd : 0) || 0,
    });
  };
  const onUsage = (agentId, costUsd, usage, roomId = null) => {
    ensureSpendDay();
    const cost = usageUsd(agentId, costUsd, usage);
    spendToday.set(agentId, (spendToday.get(agentId) ?? 0) + cost);
    if (roomId) spendRoomToday.set(roomId, (spendRoomToday.get(roomId) ?? 0) + cost);
  };

  const turnStore = new TurnStore(join(dataDir, "turns.json"), {
    maxTurns: Number(process.env.AGENT_IM_MAX_TURNS) || 5000,
  });
  const dmMetaForRoom = (room) => {
    if (!room || room.kind !== "dm") return null;
    const states = {};
    if (room.dmStates && typeof room.dmStates === "object") {
      for (const [id, entry] of Object.entries(room.dmStates)) {
        states[id] = entry?.state ?? "active";
      }
    }
    let blocked = false;
    const members = Array.isArray(room.memberIds) ? room.memberIds : [];
    if (members.length === 2) {
      const left = store.agent(members[0]);
      const right = store.agent(members[1]);
      blocked = Boolean(
        (left && agentBlockedPeer(left, members[1])) || (right && agentBlockedPeer(right, members[0])),
      );
    }
    return { states, closedAt: room.closedAt ?? null, blocked };
  };
  const metaForRoom = (room) => ({
    leaderId: room.leaderId ?? null,
    speakingMode: room.speakingMode ?? "lead",
    kind: room.kind,
    globalStopped: Boolean(store?.state?.emergencyStop?.active),
    dm: dmMetaForRoom(room),
  });
  const roomMeta = new Map(store.rooms.map((room) => [room.id, metaForRoom(room)]));
  const roomMetaProvider = (roomId) => {
    const meta = roomMeta.get(roomId);
    if (meta) return meta;
    const room = store.room(roomId);
    return room ? metaForRoom(room) : null;
  };
  const sharedMemoryEnabled =
    process.env.AGENT_IM_SHARED_MEMORY === "1" ||
    String(laneSchedulerMode).trim().toLowerCase() === "production";
  const sharedMemoryBroker = sharedMemoryEnabled
    ? new MemoryBroker({
        agentHomeFor: (agentId) => {
          const agent = store.agent(agentId);
          if (!agent) return null;
          return agent.agentHome ?? join(agentsDir, agent.name);
        },
        audit,
        now: () => Date.now(),
        log,
      })
    : null;
  const experienceService = createExperienceRuntime({
    dataDir,
    store,
    audit,
    enabled: process.env.AGENT_IM_LEARNING === "1",
    tasks: experienceTasks,
    issues: issueSink,
    issueStore,
    agentHomeFor: (agentId) => {
      const agent = store.agent(agentId);
      if (!agent) return null;
      return agent.agentHome ?? join(agentsDir, agent.name);
    },
    log,
  });
  const requestedFeatureState =
    String(laneSchedulerMode).trim().toLowerCase() === "production"
      ? "p3_production"
      : String(laneSchedulerMode).trim().toLowerCase() === "rollback"
        ? "rollback"
        : parallelismConfig.featureState;
  const gateway = new Gateway({
    engine,
    clients,
    runtimes,
    rooms: store.rooms.map((r) => r.id),
    statePath: join(dataDir, "gateway-state.json"),
    auditPath,
    audit,
    syncTimeoutMs: 30_000,
    tickMs: 1000,
    maxQueueDepth: Number(process.env.AGENT_IM_MAX_QUEUE_DEPTH) || 1000,
    requireToolGate,
    autoReplay: process.env.AGENT_IM_AUTO_REPLAY === "1",
    autoReplayIntervalMs: Number(process.env.AGENT_IM_AUTO_REPLAY_INTERVAL_MS) || 15_000,
    autoRetry: process.env.AGENT_IM_AUTO_RETRY === "1",
    autoRetryIntervalMs: Number(process.env.AGENT_IM_AUTO_RETRY_INTERVAL_MS) || 30_000,
    maxAutoRetries: Number(process.env.AGENT_IM_AUTO_RETRY_ATTEMPTS) || 1,
    memberRefreshMs: memberRefreshMs ?? envMemberRefreshMs(),
    mediaDir: join(dataDir, "media"),
    budgetCheck,
    onUsage,
    onTurnEnd,
    onToolGateTurnEnd,
    onEvent,
    onTaskCreate,
    onTaskAssign,
    onTaskDone,
    onTaskBlocked,
    onTaskFailed,
    onTaskAwaiting,
    onTaskClaim,
    onTaskRelease,
    onRoomRequest,
    onRoomInvite,
    onInviteReceived,
    onTurnError,
    onArtifact,
    onDecisionInvalidate,
    executionProvider,
    onLeaseRenew,
    onLeaseRelease,
    leaseRenewMs,
    turnStore,
    roomMetaProvider,
    systemIdentity: effectiveSystem,
    systemIds: remoteSystemIds,
    busMode,
    parallelismConfig,
    laneSchedulerMode,
    allowMockMode: false,
    featureState: requestedFeatureState,
    sharedMemory: sharedMemoryBroker,
    runtimeDrainTimeoutMs: Math.max(0, Number(process.env.AGENT_IM_RUNTIME_DRAIN_TIMEOUT_MS) || 5_000),
    agentParallelismProvider: (agentId) =>
      Math.max(1, Number(store.agent(agentId)?.parallelism) || parallelismConfig.defaultParallelism),
    nodeParallelism: parallelismConfig.nodeParallelism,
    log,
  });

  const applyRoomMode = (roomId, mode = "brief") => {
    roomModes.set(roomId, mode);
    const engineRoom = engine.rooms.get(roomId);
    if (engineRoom) engineRoom.mode = mode;
  };

  return {
    engine,
    clients,
    runtimes,
    gateway,
    turnStore,
    parallelismConfig,
    sharedMemoryBroker,
    experienceService,
    laneSchedulerMode: gateway.laneSchedulerMode,

    async start() {
      if (sharedMemoryBroker) {
        try {
          await sharedMemoryBroker.recoverFromAudit({
            turns: turnStore.turns,
            auditPath: join(dataDir, "audit.jsonl"),
          });
          await sharedMemoryBroker.flushPending();
        } catch (err) {
          log(`[gateway] shared memory recovery failed: ${err.message}`);
        }
      }
      await gateway.start();
      for (const [roomId, mode] of roomModes) applyRoomMode(roomId, mode);
    },

    setRoomMode(roomId, mode) {
      applyRoomMode(roomId, mode);
    },

    syncRoomMeta(room) {
      if (!room?.id) return false;
      roomMeta.set(room.id, metaForRoom(room));
      const engineRoom = engine.rooms.get(room.id);
      if (engineRoom) {
        engineRoom.leaderId = room.leaderId ?? null;
        engineRoom.speakingMode = room.speakingMode ?? "lead";
      }
      return true;
    },

    setKind(id, kind) {
      kinds.set(id, kind);
      if (kind === "system") gateway.addSystemId?.(id);
      else gateway.removeSystemId?.(id);
    },

    setSystemIds(ids) {
      const next = new Set(Array.isArray(ids) ? ids : (ids ?? []));
      if (effectiveSystem?.id) next.add(effectiveSystem.id);
      remoteSystemIds.clear();
      for (const id of next) remoteSystemIds.add(id);
      gateway.setSystemIds?.(next);
    },

    async stop() {
      await gateway.stop();
    },

    async close() {
      sharedMemoryBroker?.close();
    },

    async kill() {
      await gateway.stop();
      for (const runtime of runtimes.values()) {
        try {
          await runtime.close?.();
        } catch {
          // best effort
        }
      }
      runtimes.clear();
      gateway.resetAfterKill();
      log("[gateway] hard killed: sync stopped, runtimes closed");
    },

    async resume() {
      for (const agent of store.agents) {
        if (agent.status === "deleted") continue;
        const current = runtimes.get(agent.id);
        if (current && !current.unavailableForPeer && !current.closed) {
          await gateway.replaceRuntime?.(agent.id, current, null);
          continue;
        }
        const runtime = createRuntime(agent, {
          dataDir,
          log,
          remoteTurnBroker,
          hostStore,
          toolGate,
          peers,
          localNodeId,
          getOrgHost,
        });
        runtimes.set(agent.id, runtime);
        await gateway.replaceRuntime?.(agent.id, runtime, current ?? null);
      }
      await gateway.start();
      log("[gateway] resumed");
    },

    async attachAgent(agent) {
      kinds.set(agent.id, "agent");
      const client = new MatrixClient({
        homeserver: store.homeserver,
        userId: agent.id,
        accessToken: agent.accessToken,
        kinds,
        log: (msg) => log(`[matrix:${agent.name}] ${msg}`),
        ...edgeOutboxOptions(agent.id),
      });
      const runtime = createRuntime(agent, {
        dataDir,
        log,
        remoteTurnBroker,
        hostStore,
        toolGate,
        peers,
        localNodeId,
        getOrgHost,
      });
      await gateway.addAgent({
        agentId: agent.id,
        client,
        runtime,
        profile: engineProfile(agent, humanId),
      });
    },

    async updateAgent(agent) {
      const old = runtimes.get(agent.id);
      const runtime = createRuntime(agent, {
        dataDir,
        log,
        remoteTurnBroker,
        hostStore,
        toolGate,
        peers,
        localNodeId,
        getOrgHost,
      });
      runtimes.set(agent.id, runtime);
      const replaced = await gateway.replaceRuntime?.(agent.id, runtime, old ?? null);
      if (!replaced) {
        try {
          await old?.close?.();
        } catch (err) {
          log(`[gateway] close old runtime ${agent.name} failed: ${err.message}`);
        }
      }
    },

    async removeAgent(agentId) {
      await gateway.removeAgent(agentId);
    },

    async attachRoom(roomId, mode = "brief") {
      roomModes.set(roomId, mode);
      await gateway.addRoom(roomId);
      applyRoomMode(roomId, mode);
    },

    async syncRoom(roomId) {
      await gateway.syncRoom(roomId);
    },

    async removeRoomMember(roomId, agentId) {
      gateway.removeRoomMember(roomId, agentId);
    },

    async removeRoom(roomId) {
      roomModes.delete(roomId);
      await gateway.removeRoom(roomId);
    },

    async resetAgentSession(agentId) {
      const runtime = runtimes.get(agentId);
      if (!runtime || typeof runtime.resetSessions !== "function") return false;
      return (await runtime.resetSessions()) !== false;
    },

    async interruptTurn(payload = {}) {
      return gateway.interruptTurn(payload);
    },

    async setRoomPaused(payload = {}) {
      return gateway.setRoomPaused(payload);
    },

    agentStatus(agentId) {
      if (engine.agents.get(agentId)?.paused) return "paused";
      if (!runtimes.has(agentId)) return "offline";
      for (const thread of engine.threads.values()) {
        const state = thread.states.get(agentId);
        if (state === "thinking" || state === "working") return "working";
      }
      return "idle";
    },

    roomActivity(roomId) {
      const thread = engine.getThread(roomId, "main");
      if (!thread) return { floor: null, queued: [], states: {} };
      return {
        floor: thread.floor.holder,
        queued: thread.floor.queue.map((item) => item.agentId),
        states: Object.fromEntries(thread.states),
        bounded: thread.bounded ?? null,
        agentRuns: thread.agentRuns ?? 0,
        agentMessages: thread.agentMessages ?? 0,
        loopGuard: thread.loopGuard ?? null,
      };
    },
  };
}
