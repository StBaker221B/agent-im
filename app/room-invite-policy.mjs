// Room invite policy: "members" lets any current room member invite, "owner"
// restricts invites to the room owner/admin. Existing rooms without a field
// keep the permissive legacy behavior; new groups default to "members".
export const ROOM_INVITE_POLICIES = Object.freeze(["members", "owner"]);

export function normalizeInvitePolicy(value) {
  return ROOM_INVITE_POLICIES.includes(value) ? value : "members";
}

export function canInviteInRoom({ room, user, authEnabled = true } = {}) {
  if (!authEnabled || !user) return true;
  if (!room) return false;
  if (user.role === "admin" || room.ownerId === user.id) return true;
  const policy = normalizeInvitePolicy(room.invitePolicy);
  if (policy !== "members") return false;
  const actorIds = [user.id, user.matrixId].filter(Boolean);
  return actorIds.some((id) => room.memberIds?.includes(id));
}
