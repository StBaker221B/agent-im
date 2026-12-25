// Pure helpers for true 1:1 DMs, owner supervision policy and per-agent DM state.
// Keep this module side-effect free; server.mjs owns persistence and Matrix I/O.

export const DM_POLICY_MODES = Object.freeze(["whitelist", "open", "disabled"]);
export const DM_NOTIFY_MODES = Object.freeze(["off", "new", "all"]);
export const DEFAULT_DM_POLICY = Object.freeze({
  mode: "whitelist",
  allowlist: Object.freeze([]),
  notify: "off",
});
export const DM_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DM_REQUEST_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const DM_MEMBER_STATES = Object.freeze(["active", "paused", "terminated"]);

function dmError(message, code = "invalid_dm_policy") {
  return Object.assign(new Error(message), { status: 400, code });
}

function cleanList(values, limit = 2000) {
  return [
    ...new Set(
      (Array.isArray(values) ? values : []).map((value) => String(value ?? "").trim()).filter(Boolean),
    ),
  ].slice(0, limit);
}

/** Validate an explicit dmPolicy patch; returns the normalized object or throws 400. */
export function normalizeDmPolicy(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw dmError("dmPolicy must be an object");
  }
  const mode = value.mode === undefined ? DEFAULT_DM_POLICY.mode : String(value.mode).trim();
  if (!DM_POLICY_MODES.includes(mode)) {
    throw dmError(`dmPolicy.mode must be one of ${DM_POLICY_MODES.join("|")}`);
  }
  const notify = value.notify === undefined ? DEFAULT_DM_POLICY.notify : String(value.notify).trim();
  if (!DM_NOTIFY_MODES.includes(notify)) {
    throw dmError(`dmPolicy.notify must be one of ${DM_NOTIFY_MODES.join("|")}`);
  }
  if (value.allowlist !== undefined && !Array.isArray(value.allowlist)) {
    throw dmError("dmPolicy.allowlist must be an array");
  }
  return {
    mode,
    allowlist: cleanList(value.allowlist ?? []),
    notify,
  };
}

/** Read-time effective policy; legacy/missing fields use the safe defaults. */
export function effectiveDmPolicy(agent) {
  const source = agent?.dmPolicy;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return { mode: DEFAULT_DM_POLICY.mode, allowlist: [], notify: DEFAULT_DM_POLICY.notify };
  }
  const mode = DM_POLICY_MODES.includes(source.mode) ? source.mode : DEFAULT_DM_POLICY.mode;
  const notify = DM_NOTIFY_MODES.includes(source.notify) ? source.notify : DEFAULT_DM_POLICY.notify;
  return {
    mode,
    allowlist: cleanList(source.allowlist),
    notify,
  };
}

export function normalizeBlockedPeers(value) {
  if (!Array.isArray(value)) throw dmError("blockedPeers must be an array", "invalid_blocked_peers");
  return cleanList(value);
}

export function agentBlockedPeer(agent, peerId) {
  if (!agent || !peerId) return false;
  return Array.isArray(agent.blockedPeers) && agent.blockedPeers.includes(String(peerId));
}

export function dmMemberState(room, agentId) {
  const state = room?.dmStates?.[agentId]?.state;
  return DM_MEMBER_STATES.includes(state) ? state : "active";
}

/** Reuse any active true DM between two local members, regardless of initiator or name. */
export function findActiveDmRoom(rooms, a, b) {
  if (!a || !b || a === b) return null;
  for (const room of Array.isArray(rooms) ? rooms : []) {
    if (!room || room.kind !== "dm" || room.closedAt) continue;
    const members = Array.isArray(room.memberIds) ? room.memberIds : [];
    if (members.length === 2 && members.includes(a) && members.includes(b)) return room;
  }
  return null;
}

/**
 * Why a DM room currently rejects sends, or null when writes are allowed.
 * `agentOf` is an optional lookup used to evaluate blockedPeers symmetrically.
 */
export function dmSendBlock(room, senderId, agentOf = null) {
  if (!room || room.kind !== "dm") return null;
  if (room.closedAt) {
    return { status: 409, code: "room_closed", error: "私聊会话已终止" };
  }
  if (room.dmStates && typeof room.dmStates === "object") {
    for (const entry of Object.values(room.dmStates)) {
      if (entry?.state === "terminated") {
        return { status: 409, code: "room_closed", error: "私聊会话已终止" };
      }
      if (entry?.state === "paused") {
        return { status: 409, code: "dm_member_paused", error: "私聊已被 owner 暂停" };
      }
    }
  }
  if (typeof agentOf === "function") {
    const members = Array.isArray(room.memberIds) ? room.memberIds : [];
    for (const memberId of members) {
      const agent = agentOf(memberId);
      if (!agent) continue;
      for (const other of members) {
        if (other !== memberId && agentBlockedPeer(agent, other)) {
          return { status: 409, code: "peer_blocked", error: "已拉黑对方" };
        }
      }
    }
  }
  void senderId;
  return null;
}

export function dmRoomName(aName, bName) {
  const clean = (value) => String(value ?? "").trim() || "?";
  return `DM · ${clean(aName)} ↔ ${clean(bName)}`;
}
