// Wire protocol between the control-plane process and the optional gateway
// child process (AGENT_IM_GATEWAY=process).
//
// Node IPC frames are plain JSON objects. The envelope is deliberately tiny:
// the child owns the gateway, the parent owns the HTTP control plane. This is
// not an authentication boundary; both sides run as the same OS user.

export const GATEWAY_PROTOCOL_VERSION = 1;

// Requests the parent may send to the child.
export const GATEWAY_METHODS = Object.freeze([
  "host.start",
  "host.stop",
  "host.kill",
  "host.resume",
  "host.attachAgent",
  "host.updateAgent",
  "host.removeAgent",
  "host.attachRoom",
  "host.syncRoom",
  "host.syncRoomMeta",
  "host.removeRoomMember",
  "host.removeRoom",
  "host.resetAgentSession",
  "host.interruptTurn",
  "host.setRoomPaused",
  "host.setRoomMode",
  "host.agentStatus",
  "host.roomActivity",
  "host.snapshot",
  "host.kinds",
  "gateway.health",
  "gateway.parallelismGateState",
  "gateway.drainForFallback",
  "gateway.resolveToolGateTurn",
  "gateway.externalSend",
  "gateway.externalSendMedia",
  "gateway.auditWrite",
  "turnStore.list",
  "turnStore.get",
  "turnStore.findByTrigger",
  "turnStore.findActive",
  "turnStore.update",
  "turnStore.markStale",
  "turnStore.create",
]);

// Fire-and-forget child notifications (no response).
export const GATEWAY_NOTIFY_METHODS = Object.freeze(["host.enginePatch", "gateway.auditWrite"]);

export function isGatewayMessage(message) {
  return (
    Boolean(message) &&
    typeof message === "object" &&
    message.v === GATEWAY_PROTOCOL_VERSION &&
    typeof message.type === "string"
  );
}

export function requestFrame(id, method, params = {}) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "request", id, method, params };
}

export function notifyFrame(method, params = {}) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "notify", method, params };
}

export function responseFrame(id, result = null) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "response", id, ok: true, result: result ?? null };
}

export function errorResponseFrame(id, error) {
  return {
    v: GATEWAY_PROTOCOL_VERSION,
    type: "response",
    id,
    ok: false,
    error: serializeError(error),
  };
}

export function eventFrame(name, payload = null) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "event", name, payload: payload ?? null };
}

export function callbackFrame(id, name, payload = null) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "callback", id, name, payload: payload ?? null };
}

export function callbackResultFrame(id, result = null) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "callback_result", id, ok: true, result: result ?? null };
}

export function callbackErrorFrame(id, error) {
  return {
    v: GATEWAY_PROTOCOL_VERSION,
    type: "callback_result",
    id,
    ok: false,
    error: serializeError(error),
  };
}

export function readyFrame({ pid = null } = {}) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "ready", pid };
}

export function fatalFrame(error) {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "fatal", error: serializeError(error) };
}

export function shutdownFrame() {
  return { v: GATEWAY_PROTOCOL_VERSION, type: "shutdown" };
}

export function serializeError(error) {
  if (!error || typeof error !== "object") return { message: String(error ?? "unknown gateway error") };
  const payload = {
    name: error.name ?? "Error",
    message: error.message ?? String(error),
  };
  for (const key of ["code", "status", "errno", "retryAfter"]) {
    if (error[key] !== undefined) payload[key] = error[key];
  }
  if (error.extra && typeof error.extra === "object") payload.extra = error.extra;
  return payload;
}

export function deserializeError(payload) {
  const message = payload?.message ?? "gateway ipc error";
  const error = new Error(message);
  if (payload?.name) error.name = payload.name;
  for (const key of ["code", "status", "errno", "retryAfter"]) {
    if (payload?.[key] !== undefined) error[key] = payload[key];
  }
  if (payload?.extra && typeof payload.extra === "object") error.extra = payload.extra;
  return error;
}
