// Pure room ownership/lifecycle decisions.

/** Resolve who the room belongs to when an agent asks to create one. */
export function resolveRoomInitiator({
  requester,
  users = [],
  agents = [],
  authEnabled = true,
  serviceHuman = null,
}) {
  const human = users.find(
    (user) => user.status === "active" && (user.matrixId === requester || user.id === requester),
  );
  if (human) return human;
  const requesterAgent = requester ? agents.find((agent) => agent.id === requester) : null;
  if (requesterAgent) {
    const owner = users.find(
      (user) =>
        user.status === "active" &&
        (user.id === requesterAgent.ownerId || user.matrixId === requesterAgent.ownerId),
    );
    if (owner) return owner;
  }
  return authEnabled ? null : serviceHuman;
}

/**
 * Members of a side room requested with REQUEST_ROOM. The marker is emitted by
 * the acting agent itself, so the acting agent always joins as the leader —
 * even when the turn was triggered by a human message (e.g. the human's group
 * broadcast makes an agent open a DM with another agent).
 */
export function roomRequestMembers({ agentId, targets = [] }) {
  const ids = [...new Set([...(agentId ? [agentId] : []), ...targets.map(String)])];
  return { ids, leaderId: ids.includes(agentId) ? agentId : (ids[0] ?? null) };
}

/** Human-readable reason extracted from a REQUEST_ROOM body for the opening message. */
export function roomRequestReason({ body = "", kind = "dm", targetNames = [] } = {}) {
  const reason = String(body ?? "")
    .replace(/^(dm|group)\b/i, " ")
    .replace(/^\s*"[^"]*"/, " ")
    .replace(/@[A-Za-z0-9._=:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (reason) return reason.slice(0, 500);
  const names = targetNames.filter(Boolean).join("、");
  return kind === "dm"
    ? `想和你私下讨论一下${names ? `（${names}）` : ""}。`
    : `发起讨论${names ? `：${names}` : ""}。`;
}

/**
 * Opening DM seed text: a visible `@target` prefix (matching the seed's
 * mentions list) followed by the REQUEST_ROOM reason.
 */
export function dmSeedText({ targetName = "", body = "", targetNames = [] } = {}) {
  const reason = roomRequestReason({ body, kind: "dm", targetNames });
  const name = String(targetName ?? "").trim();
  return name ? `@${name} ${reason}` : reason;
}

/** Next active human member to own a room after the owner leaves. */
export function nextRoomOwner({ room, users = [], leavingUserId = null }) {
  return (
    users.find(
      (user) =>
        user.status === "active" &&
        user.id !== leavingUserId &&
        user.matrixId &&
        (room?.memberIds ?? []).includes(user.matrixId),
    ) ?? null
  );
}

/** Whether any active human other than the leaver is still a member. */
export function hasOtherHuman({ room, users = [], leavingMatrixId = null }) {
  return users.some(
    (user) =>
      user.status === "active" &&
      user.matrixId &&
      user.matrixId !== leavingMatrixId &&
      (room?.memberIds ?? []).includes(user.matrixId),
  );
}

/** Rooms need the system identity present before the last human leaves. */
export function needsSystemForLastHumanLeave({ room, users = [], leavingMatrixId = null }) {
  return Boolean(room) && !hasOtherHuman({ room, users, leavingMatrixId });
}

/**
 * Serialize async critical sections per key (room). Callers that re-read the
 * room/user state inside the section see the previous holder's committed
 * changes, which closes last-human leave races.
 */
export function createKeyedSerialQueue() {
  const tails = new Map();
  return function run(key, fn) {
    const previous = tails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    const tail = current.catch(() => {});
    tails.set(key, tail);
    return current.finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  };
}

/** Apply a human leave: owner transfer, or the humanless auto-pause state. */
export function roomAfterHumanLeave({ room, users = [], leavingUserId, leavingMatrixId }) {
  const memberIds = (room?.memberIds ?? []).filter((id) => id !== leavingMatrixId);
  const nextRoom = { ...room, memberIds };
  const lastHuman = !hasOtherHuman({ room: nextRoom, users, leavingMatrixId });
  const nextOwner =
    room?.ownerId === leavingUserId ? nextRoomOwner({ room: nextRoom, users, leavingUserId }) : null;
  return {
    memberIds,
    ownerId: room?.ownerId === leavingUserId ? (nextOwner?.id ?? null) : (room?.ownerId ?? null),
    lastHuman,
    nextOwner,
    paused: lastHuman,
    pausedReason: lastHuman ? "humanless" : null,
  };
}
