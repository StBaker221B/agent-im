// Pure control-identity helpers shared by the transport, gateway and server.
// Keep this module side-effect free: credential/state handling belongs to the
// control plane (S2).

export const SYSTEM_LOCALPART_RE = /^agentim-system(-[a-z0-9._=-]+)?$/;

export const SYSTEM_EVENT_TYPES = Object.freeze([
  "task_dispatch",
  "task_notify",
  "tool_approved",
  "room_seed",
  "invite_nudge",
  "goal_attention",
  "operator_notify",
  "automation_message",
  "room_notice",
  "intake_prompt",
]);

export const ACTOR_KINDS = Object.freeze(["agent", "human", "automation", "system"]);
export const ACTOR_KEYS = Object.freeze(["id", "kind", "name"]);
export const PENDING_ROTATION_MODES = Object.freeze(["rotate_token", "rotate_password", "reset"]);

const SYSTEM_EVENT_SET = new Set(SYSTEM_EVENT_TYPES);
const ACTOR_KIND_SET = new Set(ACTOR_KINDS);
const PENDING_MODE_SET = new Set(PENDING_ROTATION_MODES);

function pendingError(message) {
  return Object.assign(new Error(`invalid pending rotation: ${message}`), {
    code: "invalid_pending_rotation",
  });
}

function knownKindOf(kinds, senderId) {
  if (!kinds || !senderId) return undefined;
  if (typeof kinds.get === "function") {
    const value = kinds.get(senderId);
    return typeof value === "string" ? value : value?.kind;
  }
  if (typeof kinds === "object") {
    const value = kinds[senderId];
    return typeof value === "string" ? value : value?.kind;
  }
  return undefined;
}

export function parseMatrixId(value) {
  const text = typeof value === "string" ? value.trim() : "";
  const match = /^@([^:]+):(.+)$/.exec(text);
  if (!match) return null;
  if (!match[1] || !match[2] || /\s/.test(match[1]) || /\s/.test(match[2])) return null;
  return { localpart: match[1], domain: match[2] };
}

export function isSystemLocalpart(localpart) {
  return typeof localpart === "string" && SYSTEM_LOCALPART_RE.test(localpart);
}

export function isSystemMatrixId(id, systemIds = null) {
  if (!id) return false;
  if (systemIds instanceof Set) return systemIds.has(id);
  if (Array.isArray(systemIds)) return systemIds.includes(id);
  return false;
}

export function filterParticipantIds(ids, systemIds = null) {
  return (Array.isArray(ids) ? ids : []).filter((id) => !isSystemMatrixId(id, systemIds));
}

export function classifySenderKind({ senderId, kinds = null } = {}) {
  const known = knownKindOf(kinds, senderId);
  if (known) return known;
  const parsed = parseMatrixId(senderId);
  if (parsed && isSystemLocalpart(parsed.localpart)) return "unknown";
  return "human";
}

export function normalizeSystemEvent(value) {
  if (typeof value !== "string") return null;
  const event = value.trim();
  if (!event || event.length > 40 || !SYSTEM_EVENT_SET.has(event)) return null;
  return event;
}

export function normalizeActor(actor) {
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return null;
  const id = typeof actor.id === "string" ? actor.id.trim().slice(0, 255) : "";
  if (!id) return null;
  if (typeof actor.kind !== "string" || !ACTOR_KIND_SET.has(actor.kind)) return null;
  const name = typeof actor.name === "string" ? actor.name.slice(0, 80) : "";
  return { id, kind: actor.kind, name };
}

export function buildControlMetadata({ event, systemEvent, actor } = {}) {
  return {
    systemEvent: normalizeSystemEvent(systemEvent ?? event),
    actor: normalizeActor(actor),
  };
}

export function parseControlMetadata(content, { senderKind } = {}) {
  if (senderKind !== "system" || !content || typeof content !== "object" || Array.isArray(content)) {
    return { systemEvent: null, actor: null };
  }
  return {
    systemEvent: normalizeSystemEvent(content["com.agentim.system_event"]),
    actor: normalizeActor(content["com.agentim.actor"]),
  };
}

export function normalizePendingRotation(raw) {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw pendingError("malformed json");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw pendingError("object required");
  }
  const mode = value.mode;
  if (typeof mode !== "string" || !PENDING_MODE_SET.has(mode)) {
    throw pendingError("invalid mode");
  }
  if (typeof value.accessToken !== "string" || !value.accessToken.trim()) {
    throw pendingError("accessToken required");
  }
  if (typeof value.deviceId !== "string" || !value.deviceId.trim()) {
    throw pendingError("deviceId required");
  }
  const hasPassword = Object.prototype.hasOwnProperty.call(value, "password");
  if (mode === "rotate_token") {
    if (hasPassword) throw pendingError("password is forbidden for rotate_token");
  } else if (typeof value.password !== "string" || value.password.length === 0) {
    throw pendingError("password required");
  }
  const normalized = {
    mode,
    accessToken: value.accessToken,
    deviceId: value.deviceId,
  };
  if (mode !== "rotate_token") normalized.password = value.password;
  if (Object.prototype.hasOwnProperty.call(value, "stagedAt") && value.stagedAt != null) {
    const stagedAt = value.stagedAt;
    const validNumber = typeof stagedAt === "number" && Number.isFinite(stagedAt);
    const validString = typeof stagedAt === "string" && stagedAt.trim().length > 0;
    if (!validNumber && !validString) throw pendingError("invalid stagedAt");
    normalized.stagedAt = stagedAt;
  }
  return normalized;
}

/**
 * Pure recovery plan. `rotate_token` never probes a password or calls
 * changePassword; password modes describe the minimal probe/change sequence.
 */
export function rotationRecoveryPlan(pendingInput, { hasOldToken = false } = {}) {
  const pending = normalizePendingRotation(pendingInput);
  const mode = pending.mode;
  const skipPassword = mode === "rotate_token";
  const passwordProbes = skipPassword ? [] : mode === "rotate_password" ? ["new", "old"] : ["new"];
  return {
    mode,
    skipPassword,
    passwordProbes,
    changePassword: mode === "rotate_password",
    commit: {
      accessToken: true,
      password: mode !== "rotate_token",
    },
    revokeOldToken: Boolean(hasOldToken),
    cleanupDevices: true,
  };
}

export function validateLedgerSystemMatrixId({ systemMatrixId, matrixServerName, kinds = null } = {}) {
  const rawId = typeof systemMatrixId === "string" ? systemMatrixId.trim() : "";
  if (!rawId) return { ok: false, reason: "missing_system_matrix_id" };
  const parsed = parseMatrixId(rawId);
  if (!parsed) return { ok: false, reason: "invalid_matrix_id" };
  const server = String(matrixServerName ?? "")
    .trim()
    .toLowerCase();
  if (!server) return { ok: false, reason: "missing_matrix_server" };
  if (parsed.domain.toLowerCase() !== server) return { ok: false, reason: "domain_mismatch" };
  if (!isSystemLocalpart(parsed.localpart)) return { ok: false, reason: "invalid_localpart" };
  const localKind = knownKindOf(kinds, rawId);
  if (localKind === "human" || localKind === "agent") {
    return { ok: false, reason: "local_kind_conflict" };
  }
  return {
    ok: true,
    systemMatrixId: rawId,
    localpart: parsed.localpart,
    domain: parsed.domain,
  };
}

/**
 * Build the remote system-id allowlist from signed org host records. Invalid
 * entries are dropped and reported through `onRejected` so the caller can
 * write the `control_identity_ledger_rejected` audit event.
 */
export function collectRemoteSystemIds(hosts = [], { kinds = null, onRejected = null } = {}) {
  const systemIds = [];
  const rejected = [];
  for (const host of Array.isArray(hosts) ? hosts : []) {
    if (!host || typeof host !== "object") continue;
    if (host.status && host.status !== "active") continue;
    const rawId = typeof host.systemMatrixId === "string" ? host.systemMatrixId.trim() : "";
    if (!rawId) continue;
    const result = validateLedgerSystemMatrixId({
      systemMatrixId: rawId,
      matrixServerName: host.matrixServerName,
      kinds,
    });
    if (!result.ok) {
      const entry = {
        hostId: host.hostId ?? null,
        systemMatrixId: rawId,
        reason: result.reason,
      };
      rejected.push(entry);
      onRejected?.(entry);
      continue;
    }
    if (!systemIds.includes(result.systemMatrixId)) systemIds.push(result.systemMatrixId);
  }
  return { systemIds, rejected };
}
