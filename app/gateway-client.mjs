// Parent-side facade for AGENT_IM_GATEWAY=process.
//
// It mirrors the createHost() surface used by server.mjs:
//   start/stop/kill/resume, attachAgent/updateAgent/removeAgent,
//   attachRoom/syncRoom/removeRoomMember/removeRoom, setRoomMode,
//   agentStatus/roomActivity, turnStore, gateway.audit/health/running.
//
// Known limitations:
// - The child owns state.json reads; the parent remains the only state writer.
//   Agent/room mutations passed through this facade are mirrored in memory in
//   the child without save(). Other parent-side store changes are not pushed.
// - engine/runtimes are status mirrors, not the real protocol engine.
// - turnStore reads hit a snapshot pushed by the child; mutations go over IPC.
// - Node IPC is same-user local transport, not a sandbox or security boundary.

import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TurnStore } from "./turns.mjs";
import { parentSideTransport } from "./gateway-ipc.mjs";
import {
  callbackErrorFrame,
  callbackResultFrame,
  deserializeError,
  isGatewayMessage,
  notifyFrame,
  requestFrame,
  shutdownFrame,
} from "./gateway-protocol.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export function gatewayProcessEntrypoint() {
  return join(here, "gateway-process.mjs");
}

const defaultLog = (...args) => console.log(...args);

export class GatewayClient {
  #transport;
  #handlers;
  #log;
  #dataDir;
  #requestTimeoutMs;
  #readyTimeoutMs;
  #kinds;
  #nextRequestId = 0;
  #pending = new Map();
  #ready = false;
  #readyPromise = null;
  #resolveReady = null;
  #rejectReady = null;
  #readyTimer = null;
  #fatal = null;
  #exited = false;
  #shutdownRequested = false;
  #exitPromise;
  #resolveExit;
  #exitInfo = null;
  #turnStore = null;
  #pendingTurns = null;
  #statuses = new Map();
  #capabilities = new Map();
  #roomActivities = new Map();
  #deliveries = new Map();
  #running = false;
  #agentRaw = new Map();
  #engineAgents = new Map();
  #unsubscribe = [];
  #transportFactory = null;
  #autoRestart = false;
  #restartDelayMs = 2_000;
  #restarting = false;
  #restartTimer = null;
  #restartCount = 0;
  #externalAuths = new Map();
  #externalAuthSeq = 0;

  constructor({
    transport,
    handlers = {},
    dataDir,
    kinds = null,
    log = defaultLog,
    readyTimeoutMs = 30_000,
    requestTimeoutMs = 60_000,
    transportFactory = null,
    autoRestart = false,
    restartDelayMs = 2_000,
    experienceService = null,
  } = {}) {
    if (!transport) throw new Error("GatewayClient requires a transport");
    if (!dataDir) throw new Error("GatewayClient requires dataDir");
    this.#transport = transport;
    this.#handlers = handlers;
    this.#log = log;
    this.#dataDir = dataDir;
    this.#readyTimeoutMs = readyTimeoutMs;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#kinds = kinds ? [...kinds.entries()] : [];
    this.#transportFactory = transportFactory;
    this.#autoRestart = Boolean(autoRestart && transportFactory);
    this.#restartDelayMs = Math.max(100, Number(restartDelayMs) || 2_000);

    this.#exitPromise = new Promise((resolve) => {
      this.#resolveExit = resolve;
    });

    this.engine = { agents: this.#engineAgents };
    this.runtimes = new Map();
    this.experienceService = experienceService;
    const client = this;
    this.gateway = {
      get running() {
        return client.#running;
      },
      audit: {
        write(entry) {
          client.#notify("gateway.auditWrite", { entry: entry ?? {} });
        },
      },
      health: () => client.request("gateway.health"),
      parallelismGateState: () => client.request("gateway.parallelismGateState"),
      drainForFallback: (params) => client.request("gateway.drainForFallback", params ?? {}),
      resolveToolGateTurn: (params) => client.request("gateway.resolveToolGateTurn", params ?? {}),
      setDriver: (agentId, driver) => client.request("gateway.setDriver", { agentId, driver }),
      externalSend: (agentId, params = {}) => {
        const { authorize = null, ...rest } = params;
        const token = client.#registerExternalAuthorize(authorize);
        const payload = { ...rest, agentId };
        if (token) payload.authorizeToken = token;
        return client.request("gateway.externalSend", payload).finally(() => {
          if (token) client.#releaseExternalAuth(token);
        });
      },
      externalSendMedia: (agentId, params = {}) => {
        const { authorize = null, ...rest } = params;
        const token = client.#registerExternalAuthorize(authorize);
        const payload = {
          ...rest,
          agentId,
          bytes: (Buffer.isBuffer(rest.bytes) ? rest.bytes : Buffer.from(rest.bytes ?? [])).toString(
            "base64",
          ),
        };
        if (token) payload.authorizeToken = token;
        return client.request("gateway.externalSendMedia", payload).finally(() => {
          if (token) client.#releaseExternalAuth(token);
        });
      },
      deliveryFor: (eventId) => client.#deliveries.get(eventId) ?? null,
    };

    this.#attachTransport(transport);
  }

  #attachTransport(transport) {
    this.#unsubscribe.push(transport.onMessage((message) => this.#onMessage(message)));
    if (typeof transport.onClose === "function") {
      this.#unsubscribe.push(transport.onClose((code, signal) => this.#onClose(code, signal)));
    }
  }

  get turnStore() {
    if (!this.#turnStore) {
      const store = new TurnStore(join(this.#dataDir, "turns.json"), {
        maxTurns: Number(process.env.AGENT_IM_MAX_TURNS) || 5000,
      });
      store.update = async (id, patch) => this.request("turnStore.update", { id, patch });
      store.create = async (payload) => this.request("turnStore.create", payload ?? {});
      store.markStale = async (...args) => {
        try {
          return await this.request("turnStore.markStale", { args });
        } catch (err) {
          this.#log(`[gateway] markStale failed: ${err.message}`);
          return 0;
        }
      };
      this.#turnStore = store;
    }
    if (this.#pendingTurns !== null) {
      this.#turnStore.turns = this.#pendingTurns;
      this.#pendingTurns = null;
    }
    return this.#turnStore;
  }

  async start() {
    if (this.#exited) throw new Error("gateway process is not running");
    await this.#waitReady();
    return await this.request("host.start", { kinds: this.#kinds });
  }

  // Stops the gateway loop but keeps the child alive, matching createHost().
  // Call close() (or let the parent exit) to dispose the child and its lease.
  async stop() {
    if (this.#exited) return false;
    try {
      return await this.request("host.stop");
    } catch (err) {
      this.#log(`[gateway] stop failed: ${err.message}`);
      return false;
    }
  }

  async close() {
    await this.#shutdownChild();
    return this.#exited;
  }

  async kill() {
    return await this.request("host.kill");
  }

  async resume() {
    return await this.request("host.resume");
  }

  async attachAgent(agent) {
    return await this.request("host.attachAgent", { agent });
  }

  async updateAgent(agent) {
    return await this.request("host.updateAgent", { agent });
  }

  async removeAgent(agentId) {
    return await this.request("host.removeAgent", { agentId });
  }

  async attachRoom(roomId, mode = "brief", room = null) {
    return await this.request("host.attachRoom", { roomId, mode, room });
  }

  async syncRoom(roomId) {
    return await this.request("host.syncRoom", { roomId });
  }

  async syncRoomMeta(room) {
    if (!room?.id) return false;
    return await this.request("host.syncRoomMeta", { room });
  }

  async removeRoomMember(roomId, agentId) {
    return await this.request("host.removeRoomMember", { roomId, agentId });
  }

  async removeRoom(roomId) {
    return await this.request("host.removeRoom", { roomId });
  }

  async resetAgentSession(agentId) {
    return await this.request("host.resetAgentSession", { agentId });
  }

  async interruptTurn(payload = {}) {
    return await this.request("host.interruptTurn", payload);
  }

  async setRoomPaused(payload = {}) {
    return await this.request("host.setRoomPaused", payload);
  }

  async setRoomMode(roomId, mode = "brief") {
    return await this.request("host.setRoomMode", { roomId, mode });
  }

  async setKind(id, kind) {
    return await this.request("host.kinds", { id, kind });
  }

  async setSystemIds(ids) {
    return await this.request("host.systemIds", { ids });
  }

  agentStatus(agentId) {
    return this.#statuses.get(agentId) ?? "offline";
  }

  roomActivity(roomId) {
    return this.#roomActivities.get(roomId) ?? { floor: null, queued: [], states: {} };
  }

  #registerExternalAuthorize(authorize) {
    if (typeof authorize !== "function") return null;
    const token = `ext-auth-${++this.#externalAuthSeq}`;
    this.#externalAuths.set(token, { authorize, release: null });
    return token;
  }

  #releaseExternalAuth(token) {
    const entry = this.#externalAuths.get(token);
    if (!entry) return false;
    this.#externalAuths.delete(token);
    const release = entry.release;
    entry.release = null;
    if (typeof release === "function") {
      try {
        release();
      } catch (err) {
        this.#log(`[gateway] external write release failed: ${err.message}`);
      }
    }
    return true;
  }

  request(method, params = {}) {
    if (this.#exited) return Promise.reject(new Error("gateway process is not running"));
    const id = `r${++this.#nextRequestId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          Object.assign(new Error(`gateway request timed out: ${method}`), {
            code: "timeout",
            method,
          }),
        );
      }, this.#requestTimeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer, method });
      if (!this.#send(requestFrame(id, method, params))) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new Error(`gateway ipc channel closed before request ${method}`));
      }
    });
  }

  #send(frame) {
    try {
      return Boolean(this.#transport.send(frame));
    } catch (err) {
      this.#log(`[gateway] send failed: ${err.message}`);
      return false;
    }
  }

  #notify(method, params = {}) {
    this.#send(notifyFrame(method, params));
  }

  #waitReady() {
    if (this.#ready) return Promise.resolve();
    if (this.#fatal) return Promise.reject(this.#fatal);
    if (!this.#readyPromise) {
      this.#readyPromise = new Promise((resolve, reject) => {
        this.#resolveReady = resolve;
        this.#rejectReady = reject;
      });
      this.#readyTimer = setTimeout(() => {
        const error = Object.assign(new Error("gateway child did not become ready"), {
          code: "ready_timeout",
        });
        this.#fatal = this.#fatal ?? error;
        this.#rejectReady?.(error);
      }, this.#readyTimeoutMs);
      this.#readyTimer.unref?.();
    }
    return this.#readyPromise;
  }

  #onMessage(message) {
    if (!isGatewayMessage(message)) {
      this.#log("[gateway] ignoring malformed IPC message");
      return;
    }
    if (message.type === "ready") {
      if (this.#ready) return;
      this.#ready = true;
      if (this.#readyTimer) {
        clearTimeout(this.#readyTimer);
        this.#readyTimer = null;
      }
      this.#resolveReady?.();
      return;
    }
    if (message.type === "response") {
      this.#settleRequest(message);
      return;
    }
    if (message.type === "fatal") {
      const error = deserializeError(message.error);
      this.#fatal = error;
      if (this.#readyTimer) {
        clearTimeout(this.#readyTimer);
        this.#readyTimer = null;
      }
      if (!this.#ready) this.#rejectReady?.(error);
      this.#rejectPending(error);
      this.#log(`[gateway] child fatal: ${error.message}`);
      return;
    }
    if (message.type === "event") {
      try {
        this.#onEvent(message.name, message.payload);
      } catch (err) {
        this.#log(`[gateway] event ${message.name} failed: ${err.message}`);
      }
      return;
    }
    if (message.type === "callback") {
      void this.#onCallback(message);
      return;
    }
    this.#log(`[gateway] ignoring IPC message type ${message.type}`);
  }

  #settleRequest(message) {
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.result ?? null);
    else pending.reject(deserializeError(message.error));
  }

  #rejectPending(error) {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      pending.reject(
        Object.assign(new Error(error.message), {
          code: error.code,
          method: pending.method,
        }),
      );
    }
  }

  async #onCallback(message) {
    if (message.name === "externalWriteAuthorize" || message.name === "externalWriteRelease") {
      const token = message.payload?.token;
      try {
        if (message.name === "externalWriteAuthorize") {
          const entry = this.#externalAuths.get(token);
          if (!entry) {
            throw Object.assign(new Error("external write authorization expired"), {
              status: 409,
              code: "authorize_expired",
            });
          }
          const release = await entry.authorize();
          entry.release = typeof release === "function" ? release : null;
          this.#send(callbackResultFrame(message.id, { ok: true }));
        } else {
          this.#releaseExternalAuth(token);
          this.#send(callbackResultFrame(message.id, true));
        }
      } catch (err) {
        this.#send(callbackErrorFrame(message.id, err));
      }
      return;
    }
    const handler = this.#handlers[message.name];
    try {
      const result = typeof handler === "function" ? await handler(message.payload) : null;
      if (!this.#send(callbackResultFrame(message.id, result ?? null))) {
        this.#send(callbackErrorFrame(message.id, new Error("callback result could not be serialized")));
      }
    } catch (err) {
      this.#send(callbackErrorFrame(message.id, err));
    }
  }

  #onEvent(name, payload) {
    if (name === "delivery_snapshot") {
      for (const [eventId, statuses] of Object.entries(payload?.deliveries ?? {})) {
        this.#deliveries.set(eventId, { ...(statuses ?? {}) });
      }
      return;
    }
    if (payload?.type === "delivery" && payload.eventId) {
      const current = this.#deliveries.get(payload.eventId) ?? {};
      Object.assign(current, payload.statuses ?? {});
      this.#deliveries.set(payload.eventId, current);
    }
    if (name === "status") {
      this.#applyStatus(payload ?? {});
      return;
    }
    if (name === "turns") {
      this.#applyTurns(payload);
      return;
    }
    if (name === "audit") {
      this.#dispatchHandler("onAudit", payload);
      return;
    }
    this.#dispatchHandler(name, payload);
  }

  #dispatchHandler(name, payload) {
    const handler = this.#handlers[name];
    if (typeof handler !== "function") return;
    try {
      const result = handler(payload);
      if (result && typeof result.catch === "function") {
        result.catch((err) => this.#log(`[gateway] handler ${name} failed: ${err.message}`));
      }
    } catch (err) {
      this.#log(`[gateway] handler ${name} failed: ${err.message}`);
    }
  }

  #applyTurns(turns) {
    if (!Array.isArray(turns)) return;
    if (this.#turnStore) this.#turnStore.turns = turns;
    else this.#pendingTurns = turns;
  }

  #applyStatus(status) {
    this.#running = Boolean(status.running);
    this.#statuses = new Map(Object.entries(status.statuses ?? {}));
    this.#capabilities = new Map(Object.entries(status.capabilities ?? {}));
    this.runtimes.clear();
    for (const [agentId, capabilities] of this.#capabilities) {
      if (capabilities) this.runtimes.set(agentId, { capabilities: () => capabilities });
    }
    this.#roomActivities = new Map(Object.entries(status.roomActivity ?? {}));

    const seen = new Set();
    for (const agent of Array.isArray(status.agents) ? status.agents : []) {
      if (!agent?.id) continue;
      seen.add(agent.id);
      const raw = this.#ensureEngineAgent(agent.id);
      Object.assign(raw, {
        id: agent.id,
        paused: Boolean(agent.paused),
        displayName: agent.displayName ?? null,
        roles: [...(agent.roles ?? [])],
        wakePolicy: agent.wakePolicy ?? null,
        role: agent.role ?? null,
        ...(agent.driver ? { driver: agent.driver === "external" ? "external" : "gateway" } : {}),
      });
    }
    for (const id of [...this.#engineAgents.keys()]) {
      if (seen.has(id)) continue;
      this.#engineAgents.delete(id);
      this.#agentRaw.delete(id);
    }
  }

  #ensureEngineAgent(agentId) {
    let raw = this.#agentRaw.get(agentId);
    if (raw) return raw;
    raw = {};
    this.#agentRaw.set(agentId, raw);
    const client = this;
    const proxy = new Proxy(raw, {
      set(target, prop, value) {
        target[prop] = value;
        if (typeof prop === "string") client.#queueEnginePatch(agentId, { [prop]: value });
        return true;
      },
    });
    this.#engineAgents.set(agentId, proxy);
    return raw;
  }

  #queueEnginePatch(agentId, patch) {
    this.#notify("host.enginePatch", { agentId, patch });
  }

  #onClose(code, signal) {
    if (this.#exited) return;
    this.#exited = true;
    this.#exitInfo = { code: code ?? null, signal: signal ?? null };
    this.#running = false;
    const error = new Error(
      `gateway process exited (code=${this.#exitInfo.code ?? "?"}, signal=${this.#exitInfo.signal ?? "none"})`,
    );
    if (this.#readyTimer) {
      clearTimeout(this.#readyTimer);
      this.#readyTimer = null;
    }
    if (!this.#ready) {
      this.#fatal = this.#fatal ?? error;
      this.#rejectReady?.(error);
    }
    this.#rejectPending(error);
    this.#cleanup();
    this.#resolveExit?.(this.#exitInfo);
    if (this.#shutdownRequested && this.#exitInfo.code === 0) this.#log("[gateway] child stopped");
    else this.#log(`[gateway] ${error.message}`);
    this.#dispatchHandler("onExit", this.#exitInfo);
    if (!this.#shutdownRequested && this.#autoRestart) this.#scheduleRestart();
  }

  #scheduleRestart() {
    if (this.#restarting || this.#restartTimer) return;
    this.#restarting = true;
    const delay = Math.min(30_000, this.#restartDelayMs * Math.max(1, this.#restartCount + 1));
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      void this.#restartChild();
    }, delay);
    this.#restartTimer.unref?.();
    this.#log(`[gateway] child restart scheduled in ${delay}ms`);
  }

  async #restartChild() {
    if (this.#shutdownRequested) {
      this.#restarting = false;
      return;
    }
    try {
      const transport = await this.#transportFactory();
      this.#transport = transport;
      this.#attachTransport(transport);
      this.#exited = false;
      this.#fatal = null;
      this.#ready = false;
      this.#readyPromise = null;
      this.#resolveReady = null;
      this.#rejectReady = null;
      this.#exitInfo = null;
      this.#exitPromise = new Promise((resolve) => {
        this.#resolveExit = resolve;
      });
      this.#restartCount += 1;
      this.#restarting = false;
      await this.start();
      this.#log(`[gateway] child restarted (#${this.#restartCount})`);
      this.#dispatchHandler("onRestart", { count: this.#restartCount });
    } catch (err) {
      this.#restarting = false;
      this.#log(`[gateway] child restart failed: ${err.message}`);
      this.#scheduleRestart();
    }
  }

  #cleanup() {
    for (const unsubscribe of this.#unsubscribe.splice(0)) {
      try {
        unsubscribe?.();
      } catch {
        // best effort
      }
    }
  }

  async #shutdownChild() {
    this.#shutdownRequested = true;
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    this.#restarting = false;
    if (this.#exited) return;
    this.#send(shutdownFrame());
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, 5_000);
      timer.unref?.();
    });
    await Promise.race([this.#exitPromise, timeout]);
    if (timer) clearTimeout(timer);
    if (!this.#exited) {
      this.#log("[gateway] child did not exit after shutdown; disconnecting");
      try {
        this.#transport.close?.();
      } catch {
        // best effort
      }
    }
  }
}

export function createGatewayClient({
  transport = null,
  child = null,
  entrypoint = null,
  handlers = {},
  dataDir,
  kinds = null,
  toolGate = null,
  log = defaultLog,
  readyTimeoutMs = 30_000,
  requestTimeoutMs = 60_000,
  transportFactory = null,
  autoRestart = false,
  restartDelayMs = 2_000,
  experienceService = null,
} = {}) {
  let childProcess = child;
  let channel = transport;
  const entry = entrypoint ?? gatewayProcessEntrypoint();
  const spawnChild = () => {
    if (!existsSync(entry)) {
      throw new Error(
        `AGENT_IM_GATEWAY=process requires the child entrypoint at ${entry}; ` +
          "packaged servers do not bundle it yet",
      );
    }
    const processChild = fork(entry, [], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      serialization: "json",
      // Do not inherit parent flags such as --test or --input-type; they would
      // be parsed as Node options by the child entrypoint.
      execArgv: [],
      env: {
        ...process.env,
        AGENT_IM_GATEWAY: "process",
        AGENT_IM_GATEWAY_CHILD: "1",
        ...(toolGate?.url && toolGate?.token
          ? {
              AGENT_IM_TOOL_GATE_URL: toolGate.url,
              AGENT_IM_TOOL_GATE_TOKEN: toolGate.token,
            }
          : {}),
      },
    });
    processChild.once("error", (err) => log(`[gateway] child spawn error: ${err.message}`));
    return { processChild, transport: parentSideTransport(processChild) };
  };
  if (!channel && childProcess) channel = parentSideTransport(childProcess);
  const effectiveFactory =
    transportFactory ??
    (channel
      ? null
      : () => {
          const spawned = spawnChild();
          childProcess = spawned.processChild;
          return spawned.transport;
        });
  if (!channel) {
    const spawned = spawnChild();
    channel = spawned.transport;
  }
  return new GatewayClient({
    transport: channel,
    handlers,
    dataDir,
    kinds,
    log,
    readyTimeoutMs,
    requestTimeoutMs,
    transportFactory: effectiveFactory,
    autoRestart: Boolean(autoRestart || effectiveFactory),
    restartDelayMs,
    experienceService,
  });
}
