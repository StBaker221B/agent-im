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

/** Who joins a room requested by a human (via an agent) or by an agent. */
export function roomRequestMembers({ agentId, targets = [], requesterKind = "agent" }) {
  const includeAgent = requesterKind === "agent";
  const ids = [...new Set([...(includeAgent && agentId ? [agentId] : []), ...targets.map(String)])];
  return { ids, leaderId: includeAgent ? agentId : (ids[0] ?? null) };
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
