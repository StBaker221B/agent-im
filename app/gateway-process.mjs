// Gateway child process for AGENT_IM_GATEWAY=process.
//
// The child owns the Matrix sync loop, the runtime adapters and the
// single-writer gateway lease. The parent keeps the control plane (HTTP API,
// store writes, SSE fan-out) and talks to this process over Node IPC.
//
// This is not an isolation/security boundary: both processes run as the same
// OS user and can read the same filesystem. Known limitations: state.json
// writes, turnStore/audit visibility.
//
// Run directly by the parent through child_process.fork; the module also
// exports startGatewayProcess() so tests can inject a fake host over an
// in-memory transport without a Matrix homeserver.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, dataDir as defaultDataDir } from "./store.mjs";
import { FileSecretStore } from "./secrets.mjs";
import { GatewayLease } from "./gateway-lease.mjs";
import { createHost } from "./gateway-host.mjs";
import { decisionContext, pendingDecisionsForAgent } from "./decision-invalidation.mjs";
import { goalProgress } from "./goals.mjs";
import { childSideTransport } from "./gateway-ipc.mjs";
import {
  callbackFrame,
  deserializeError,
  errorResponseFrame,
  eventFrame,
  fatalFrame,
  isGatewayMessage,
  readyFrame,
  responseFrame,
} from "./gateway-protocol.mjs";

const ENGINE_AGENT_FIELDS = new Set(["paused", "displayName", "roles", "wakePolicy", "role", "driver"]);

function readAwarenessRecords(dataDir, file, key) {
  const path = join(dataDir, file);
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(raw?.[key]) ? raw[key] : [];
  } catch {
    return [];
  }
}

function childTaskAwareness(dataDir, { roomId = null, agentId = null } = {}) {
  return readAwarenessRecords(dataDir, "tasks.json", "tasks")
    .filter((task) => !["done", "cancelled"].includes(task?.status))
    .filter((task) => (roomId && task.roomId === roomId) || (agentId && task.owner === agentId));
}

export function childDecisionAwareness(dataDir, { roomId = null, agentId = null, messages = [] } = {}) {
  if (!roomId || !agentId) return null;
  const statePath = join(dataDir, "state.json");
  if (!existsSync(statePath)) return null;
  try {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const room = (state.rooms ?? []).find((item) => item?.id === roomId) ?? null;
    const agent = (state.agents ?? []).find((item) => item?.id === agentId) ?? null;
    if (!room || !agent) return null;
    const agents = state.agents ?? [];
    // The child process must read the parent-owned decision ledgers from disk:
    // invalidations/answers are committed by the control plane, so the child's
    // long-lived Store stays stale for them.
    const store = {
      state: {
        ...state,
        decisionInvalidations: state.decisionInvalidations ?? {},
        decisionAnswers: state.decisionAnswers ?? {},
      },
      human: state.human ?? null,
      agents,
      agent(id) {
        return agents.find((item) => item?.id === id) ?? null;
      },
    };
    let approvals = null;
    const approvalsPath = join(dataDir, "approvals.json");
    if (existsSync(approvalsPath)) {
      try {
        const rawApprovals = JSON.parse(readFileSync(approvalsPath, "utf8"));
        if (Array.isArray(rawApprovals?.approvals)) {
          approvals = {
            data: { approvals: rawApprovals.approvals },
            records() {
              return rawApprovals.approvals;
            },
          };
        }
      } catch {
        // approvals fallback is best-effort; ledger state still filters
      }
    }
    return pendingDecisionsForAgent({
      store,
      approvals,
      room,
      agent,
      messages: Array.isArray(messages) ? messages : [],
      ctx: decisionContext(store, room),
    });
  } catch {
    return null;
  }
}

function childGoalAwareness(dataDir, { roomId = null, agentId = null } = {}) {
  const allTasks = readAwarenessRecords(dataDir, "tasks.json", "tasks");
  return readAwarenessRecords(dataDir, "goals.json", "goals")
    .filter((goal) => goal?.status === "active")
    .filter(
      (goal) =>
        (agentId && goal.ownerId === agentId) ||
        (roomId && goal.roomId === roomId) ||
        (agentId && allTasks.some((task) => task.goalId === goal.id && task.owner === agentId)),
    )
    .map((goal) => ({ ...goal, progress: goalProgress(goal, allTasks) }));
}

function defaultLog(...args) {
  console.log("[gateway-child]", ...args);
}

function secretsDisabled(env = process.env) {
  return /^(0|false|off|disabled)$/i.test(String(env.AGENT_IM_SECRETS ?? "").trim());
}

export function createDefaultGatewayStore(env = process.env) {
  const secretStore = secretsDisabled(env)
    ? null
    : new FileSecretStore({ path: join(defaultDataDir, "secrets.json") });
  return new Store({ dataDir: defaultDataDir, secretStore });
}

export function defaultGatewayLease() {
  return new GatewayLease({
    path: join(defaultDataDir, "gateway.lock"),
    leaseMs: Math.max(5_000, Number(process.env.AGENT_IM_GATEWAY_LEASE_MS) || 15_000),
  });
}

export function toolGateFromEnv(env = process.env) {
  const url = String(env.AGENT_IM_TOOL_GATE_URL ?? "").trim();
  const token = String(env.AGENT_IM_TOOL_GATE_TOKEN ?? "").trim();
  return url && token ? { url, token } : null;
}

export async function startGatewayProcess({
  transport = childSideTransport(),
  createHostFn = createHost,
  createStoreFn = createDefaultGatewayStore,
  createLease = defaultGatewayLease,
  dataDir = defaultDataDir,
  toolGate = toolGateFromEnv(),
  statusIntervalMs = 1_000,
  callbackTimeoutMs = 300_000,
  onShutdown = null,
  log = defaultLog,
} = {}) {
  let host = null;
  let store = null;
  let lease = null;
  let acquired = false;
  let heartbeatTimer = null;
  let statusTimer = null;
  let callbackSeq = 0;
  const pendingCallbacks = new Map();

  const send = (frame) => {
    try {
      return Boolean(transport.send(frame));
    } catch (err) {
      log(`send failed: ${err.message}`);
      return false;
    }
  };

  const callParent = (name, payload) => {
    const id = `cb-${++callbackSeq}`;
    return new Promise((resolveCallback, rejectCallback) => {
      const timer = setTimeout(() => {
        pendingCallbacks.delete(id);
        rejectCallback(
          Object.assign(new Error(`parent callback timed out: ${name}`), { code: "callback_timeout" }),
        );
      }, callbackTimeoutMs);
      timer.unref?.();
      pendingCallbacks.set(id, { resolve: resolveCallback, reject: rejectCallback, timer });
      if (!send(callbackFrame(id, name, payload))) {
        clearTimeout(timer);
        pendingCallbacks.delete(id);
        rejectCallback(new Error(`gateway ipc channel closed before callback ${name}`));
      }
    });
  };

  const emitEvent = (name, payload) => {
    send(eventFrame(name, payload));
  };

  const externalWriteAuthorize = (token) => {
    if (!token) return null;
    return async () => {
      await callParent("externalWriteAuthorize", { token });
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          await callParent("externalWriteRelease", { token });
        } catch (err) {
          log(`external write release failed: ${err.message}`);
        }
      };
    };
  };

  const captureHost = async () => {
    store = createStoreFn ? await createStoreFn() : null;
    host = await createHostFn({
      store,
      dataDir,
      kinds: null,
      onEvent: (payload) => {
        emitEvent("onEvent", payload);
        // Keep the parent's mirror close to the truth at turn boundaries; the
        // periodic status tick covers other engine state changes.
        if (["turn_start", "turn_end", "skip"].includes(payload?.type)) sendStatus();
      },
      onTurnEnd: (payload) => callParent("onTurnEnd", payload),
      onToolGateTurnEnd: (payload) => callParent("onToolGateTurnEnd", payload),
      onTaskCreate: (payload) => callParent("onTaskCreate", payload),
      onTaskAssign: (payload) => callParent("onTaskAssign", payload),
      onTaskDone: (payload) => callParent("onTaskDone", payload),
      onTaskBlocked: (payload) => callParent("onTaskBlocked", payload),
      onTaskFailed: (payload) => callParent("onTaskFailed", payload),
      onTaskAwaiting: (payload) => callParent("onTaskAwaiting", payload),
      onTaskClaim: (payload) => callParent("onTaskClaim", payload),
      onTaskRelease: (payload) => callParent("onTaskRelease", payload),
      onRoomRequest: (payload) => callParent("onRoomRequest", payload),
      onRoomInvite: (payload) => callParent("onRoomInvite", payload),
      onTurnError: (payload) => callParent("onTurnError", payload),
      onArtifact: (payload) => callParent("onArtifact", payload),
      onDecisionInvalidate: (payload) => callParent("onDecisionInvalidate", payload),
      taskProvider: (payload) => childTaskAwareness(dataDir, payload),
      goalProvider: (payload) => childGoalAwareness(dataDir, payload),
      issueSink: (issue) => {
        callParent("experienceIssue", { issue }).catch((err) =>
          log(`experience issue report failed: ${err.message}`),
        );
      },
      decisionProvider: (payload) => childDecisionAwareness(dataDir, payload),
      executionProvider: (payload) => callParent("resolveExecution", payload),
      onLeaseRenew: (payload) => callParent("renewLease", payload),
      onLeaseRelease: (payload) => callParent("releaseLease", payload),
      // The in-memory HostTurnBroker lives in the control plane, so agents
      // assigned to a non-local runtime host cannot run in this child yet.
      remoteTurnBroker: null,
      hostStore: null,
      toolGate,
      log,
    });
  };

  const decorateHost = () => {
    const audit = host?.gateway?.audit;
    if (audit && typeof audit.write === "function") {
      const original = audit.write.bind(audit);
      audit.write = (entry) => {
        original(entry);
        emitEvent("audit", entry);
      };
    }

    const turnStore = host?.turnStore;
    if (!turnStore) return;
    for (const method of ["create", "update", "markStale"]) {
      if (typeof turnStore[method] !== "function") continue;
      const original = turnStore[method].bind(turnStore);
      turnStore[method] = (...args) => {
        const result = original(...args);
        sendTurns();
        return result;
      };
    }
  };

  const sendTurns = () => {
    const turns = host?.turnStore?.turns;
    if (!Array.isArray(turns)) return;
    send(eventFrame("turns", turns));
  };

  const buildStatus = () => {
    const agents = [];
    const statuses = {};
    const capabilities = {};
    const engineAgents = host?.engine?.agents;
    if (engineAgents?.values) {
      for (const agent of engineAgents.values()) {
        if (!agent?.id) continue;
        agents.push({
          id: agent.id,
          paused: Boolean(agent.paused),
          displayName: agent.displayName ?? null,
          roles: [...(agent.roles ?? [])],
          wakePolicy: agent.wakePolicy ?? null,
          role: agent.role ?? null,
          driver: agent.driver === "external" ? "external" : "gateway",
        });
        statuses[agent.id] = host.agentStatus?.(agent.id) ?? "offline";
        capabilities[agent.id] = host.runtimes?.get?.(agent.id)?.capabilities?.() ?? null;
      }
    }
    const roomActivity = {};
    for (const roomId of host?.gateway?.rooms ?? []) {
      try {
        roomActivity[roomId] = host.roomActivity?.(roomId) ?? null;
      } catch {
        roomActivity[roomId] = null;
      }
    }
    return {
      running: Boolean(host?.gateway?.running),
      agents,
      statuses,
      capabilities,
      roomActivity,
    };
  };

  const sendStatus = () => {
    send(eventFrame("status", buildStatus()));
  };

  const startStatusTimer = () => {
    if (statusTimer || !(statusIntervalMs > 0)) return;
    statusTimer = setInterval(sendStatus, statusIntervalMs);
    statusTimer.unref?.();
  };

  const stopStatusTimer = () => {
    if (!statusTimer) return;
    clearInterval(statusTimer);
    statusTimer = null;
  };

  const syncAgent = (agent) => {
    if (!agent?.id || !store?.agent) return;
    const existing = store.agent(agent.id);
    if (existing) Object.assign(existing, agent);
    else store.state?.agents?.push?.({ ...agent });
  };

  const syncRoom = (room) => {
    if (!room?.id || !store?.room) return;
    const existing = store.room(room.id);
    if (existing) Object.assign(existing, room);
    else store.state?.rooms?.push?.({ ...room });
  };

  // The engine is the source of truth after a Matrix membership refresh. Mirror
  // its current member list into the child's in-memory store so room context /
  // diagnostics do not keep a stale parent snapshot.
  const mirrorEngineMembers = (roomId) => {
    const engineRoom = host?.engine?.rooms?.get?.(roomId);
    if (!engineRoom) return;
    syncRoom({ ...(store?.room?.(roomId) ?? {}), id: roomId, memberIds: [...engineRoom.members] });
  };

  const applyKinds = (entries = []) => {
    for (const [id, kind] of entries) {
      if (!id || !kind) continue;
      if (typeof host?.setKind === "function") {
        host.setKind(id, kind);
        continue;
      }
      for (const client of host?.clients?.values?.() ?? []) client.kinds?.set?.(id, kind);
    }
  };

  const applyEnginePatch = (agentId, patch = {}) => {
    const target = host?.engine?.agents?.get?.(agentId);
    if (!target) return false;
    for (const [key, value] of Object.entries(patch)) {
      if (!ENGINE_AGENT_FIELDS.has(key)) continue;
      target[key] = value;
    }
    return true;
  };

  const requireTurnStore = () => {
    if (!host?.turnStore)
      throw Object.assign(new Error("gateway child has no turn store"), { code: "unsupported" });
    return host.turnStore;
  };

  const dispatch = async (method, params = {}) => {
    switch (method) {
      case "host.start": {
        await host.start();
        applyKinds(params.kinds);
        startStatusTimer();
        sendStatus();
        sendTurns();
        emitEvent("delivery_snapshot", { deliveries: host.gateway?.deliverySnapshot?.() ?? {} });
        return { started: true, running: Boolean(host.gateway?.running) };
      }
      case "host.stop":
        stopStatusTimer();
        await host.stop();
        sendStatus();
        return true;
      case "host.kill":
        await host.kill();
        sendStatus();
        return true;
      case "host.resume":
        await host.resume();
        startStatusTimer();
        sendStatus();
        return true;
      case "host.attachAgent": {
        if (!params.agent?.id) throw Object.assign(new Error("agent required"), { code: "bad_request" });
        syncAgent(params.agent);
        await host.attachAgent(params.agent);
        sendStatus();
        return true;
      }
      case "host.updateAgent": {
        if (!params.agent?.id) throw Object.assign(new Error("agent required"), { code: "bad_request" });
        syncAgent(params.agent);
        await host.updateAgent(params.agent);
        sendStatus();
        return true;
      }
      case "host.removeAgent": {
        const childAgent = store?.agent?.(params.agentId);
        if (childAgent) childAgent.status = "deleted";
        await host.removeAgent(params.agentId);
        sendStatus();
        return true;
      }
      case "host.attachRoom": {
        syncRoom(params.room);
        await host.attachRoom(params.roomId, params.mode ?? "brief");
        sendStatus();
        return true;
      }
      case "host.syncRoom":
        await host.syncRoom(params.roomId);
        mirrorEngineMembers(params.roomId);
        sendStatus();
        return true;
      case "host.syncRoomMeta":
        syncRoom(params.room);
        return true;
      case "host.removeRoomMember":
        await host.removeRoomMember(params.roomId, params.agentId);
        mirrorEngineMembers(params.roomId);
        sendStatus();
        return true;
      case "host.removeRoom":
        await host.removeRoom(params.roomId);
        sendStatus();
        return true;
      case "host.resetAgentSession":
        return Boolean(await host.resetAgentSession(params.agentId));
      case "host.interruptTurn":
        return { result: await host.interruptTurn(params) };
      case "host.setRoomPaused": {
        const result = await host.setRoomPaused(params);
        sendStatus();
        return result;
      }
      case "host.setRoomMode":
        host.setRoomMode(params.roomId, params.mode ?? "brief");
        return true;
      case "host.agentStatus":
        return host.agentStatus?.(params.agentId) ?? "offline";
      case "host.roomActivity":
        return host.roomActivity?.(params.roomId) ?? null;
      case "host.snapshot":
        sendStatus();
        sendTurns();
        return buildStatus();
      case "host.kinds":
        applyKinds([[params.id, params.kind]]);
        return true;
      case "host.systemIds":
        host.setSystemIds?.(params.ids ?? []);
        return true;
      case "gateway.health":
        if (!host.gateway?.health)
          throw Object.assign(new Error("health unavailable"), { code: "unsupported" });
        return await host.gateway.health();
      case "gateway.parallelismGateState":
        if (!host.gateway?.parallelismGateState) {
          throw Object.assign(new Error("parallelism gate unavailable"), {
            code: "unsupported",
          });
        }
        return host.gateway.parallelismGateState();
      case "gateway.drainForFallback":
        if (!host.gateway?.drainForFallback) {
          throw Object.assign(new Error("parallelism rollback unavailable"), {
            code: "unsupported",
          });
        }
        return await host.gateway.drainForFallback(params);
      case "gateway.resolveToolGateTurn":
        if (!host.gateway?.resolveToolGateTurn) {
          throw Object.assign(new Error("tool gate lane resolver unavailable"), {
            code: "unsupported",
          });
        }
        return await host.gateway.resolveToolGateTurn(params);
      case "gateway.setDriver": {
        if (!params.agentId) throw Object.assign(new Error("agentId required"), { code: "bad_request" });
        if (typeof host.gateway?.setDriver !== "function") {
          throw Object.assign(new Error("driver switch unavailable"), { code: "unsupported" });
        }
        const result = host.gateway.setDriver(params.agentId, params.driver);
        sendStatus();
        return result;
      }
      case "gateway.externalSend":
        if (typeof host.gateway?.externalSend !== "function") {
          throw Object.assign(new Error("agent unavailable"), {
            status: 503,
            code: "agent_unavailable",
          });
        }
        return await host.gateway.externalSend(params.agentId, {
          roomId: params.roomId,
          threadId: params.threadId,
          text: params.text,
          taskId: params.taskId,
          correlationId: params.correlationId,
          authorize: externalWriteAuthorize(params.authorizeToken),
        });
      case "gateway.externalSendMedia": {
        if (typeof host.gateway?.externalSendMedia !== "function") {
          throw Object.assign(new Error("agent unavailable"), {
            status: 503,
            code: "agent_unavailable",
          });
        }
        const bytes = Buffer.from(String(params.bytes ?? ""), "base64");
        return await host.gateway.externalSendMedia(params.agentId, {
          roomId: params.roomId,
          filename: params.filename,
          contentType: params.contentType,
          bytes,
          caption: params.caption,
          mentions: params.mentions,
          correlationId: params.correlationId,
          authorize: externalWriteAuthorize(params.authorizeToken),
        });
      }
      case "gateway.auditWrite":
        if (!host.gateway?.audit?.write)
          throw Object.assign(new Error("audit unavailable"), { code: "unsupported" });
        host.gateway.audit.write(params.entry ?? {});
        return true;
      case "turnStore.list":
        return requireTurnStore().list(params);
      case "turnStore.get":
        return requireTurnStore().get(params.id);
      case "turnStore.findByTrigger":
        return requireTurnStore().findByTrigger(params);
      case "turnStore.findActive":
        return requireTurnStore().findActive(params);
      case "turnStore.update":
        return requireTurnStore().update(params.id, params.patch ?? {});
      case "turnStore.markStale":
        return Array.isArray(params.args)
          ? requireTurnStore().markStale(...params.args)
          : requireTurnStore().markStale(params.options ?? {});
      case "turnStore.create":
        return requireTurnStore().create(params);
      default:
        throw Object.assign(new Error(`unknown gateway method: ${method}`), { code: "unknown_method" });
    }
  };

  const handleRequest = async (message) => {
    try {
      const result = await dispatch(message.method, message.params ?? {});
      send(responseFrame(message.id, result));
    } catch (err) {
      send(errorResponseFrame(message.id, err));
    }
  };

  const handleNotify = (message) => {
    try {
      if (message.method === "host.enginePatch") {
        applyEnginePatch(message.params?.agentId, message.params?.patch ?? {});
      } else if (message.method === "gateway.auditWrite") {
        host?.gateway?.audit?.write?.(message.params?.entry ?? {});
      } else {
        log(`ignoring unknown notify method ${message.method}`);
      }
    } catch (err) {
      log(`notify ${message.method} failed: ${err.message}`);
    }
  };

  const settleCallback = (message) => {
    const pending = pendingCallbacks.get(message.id);
    if (!pending) return;
    pendingCallbacks.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.result ?? null);
    else pending.reject(deserializeError(message.error));
  };

  const releaseLease = () => {
    if (!acquired || !lease) return;
    acquired = false;
    try {
      lease.release();
    } catch (err) {
      log(`lease release failed: ${err.message}`);
    }
  };

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      stopStatusTimer();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const pending of pendingCallbacks.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("gateway child is closing"));
      }
      pendingCallbacks.clear();
      try {
        await host?.stop?.();
      } catch (err) {
        log(`stop during shutdown failed: ${err.message}`);
      }
      releaseLease();
      try {
        transport.close?.();
      } catch {
        // best effort
      }
      return true;
    })();
    return closePromise;
  };

  const handleMessage = (message) => {
    if (!isGatewayMessage(message)) {
      log("ignoring malformed IPC message");
      return;
    }
    if (message.type === "request") {
      void handleRequest(message);
    } else if (message.type === "notify") {
      handleNotify(message);
    } else if (message.type === "callback_result") {
      settleCallback(message);
    } else if (message.type === "shutdown") {
      void close().then(() => onShutdown?.());
    } else {
      log(`ignoring IPC message type ${message.type}`);
    }
  };

  const unsubscribe = transport.onMessage(handleMessage);
  const unsubscribeClose = transport.onClose?.(() => {
    void close();
  });

  try {
    if (createLease) {
      lease = createLease();
      if (lease) {
        const result = lease.acquire();
        if (!result?.ok) {
          const holder = result?.holder;
          throw Object.assign(
            new Error(
              `another gateway already holds the lease (pid=${holder?.pid ?? "?"}, host=${holder?.hostname ?? "?"})`,
            ),
            { code: "lease_held" },
          );
        }
        acquired = true;
        heartbeatTimer = setInterval(() => lease.heartbeat(), 5_000);
        heartbeatTimer.unref?.();
      }
    }
    await captureHost();
    decorateHost();
  } catch (err) {
    send(fatalFrame(err));
    unsubscribe?.();
    unsubscribeClose?.();
    releaseLease();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    throw err;
  }

  send(readyFrame({ pid: process.pid }));

  return {
    host,
    store,
    lease,
    transport,
    close,
    snapshot: buildStatus,
    sendStatus,
    sendTurns,
  };
}

export async function runGatewayProcess(options = {}) {
  const transport = options.transport ?? childSideTransport();
  let api = null;
  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    try {
      await api?.close?.();
    } finally {
      process.exit(code);
    }
  };
  api = await startGatewayProcess({
    ...options,
    transport,
    onShutdown: () => stop(0),
  });
  transport.onClose?.(() => {
    void stop(0);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      void stop(0);
    });
  }
  return api;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  runGatewayProcess().catch((err) => {
    console.error(`[gateway-child] startup failed: ${err.stack ?? err.message}`);
    process.exit(1);
  });
}
