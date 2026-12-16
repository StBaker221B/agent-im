// Who may decide an approval. Non-high-risk approvals keep the existing
// owner/room owner/leader set. HIGH-risk approvals follow
// policy.approval.highRiskApprover:
//   human     - the human decider set (agent owner, room owner, human leader)
//   requester - the resolved requester (see requesterFallback)
//   leader    - the human room leader
//   admin     - admins only
// Admin override and auth-disabled local operation always pass.
//
// `requester` comes from approval.requestedBy. When it is missing (or points
// at an inactive/agent identity), policy.approval.requesterFallback picks a
// concrete human; `admin` means any active admin. Unknown legacy fallbacks are
// treated as `leader` so an old config cannot silently lock a room.

const HIGH_RISK_APPROVERS = new Set(["human", "requester", "leader", "admin"]);
const REQUESTER_FALLBACKS = new Set(["leader", "human", "admin"]);

function isActiveUser(user) {
  return Boolean(user) && (user.status ?? "active") === "active";
}

function isActiveHumanId(id, users) {
  if (!id) return false;
  // Without a user list (unit tests, old callers) an id is assumed human.
  if (!Array.isArray(users)) return true;
  return users.some((user) => user.id === id && isActiveUser(user));
}

function matchesUser(id, user) {
  if (!id || !user) return false;
  return id === user.id || (Boolean(user.matrixId) && id === user.matrixId);
}

function isOwnerOrLeader(user, agent, room) {
  if (agent?.ownerId && agent.ownerId === user.id) return true;
  if (room?.ownerId && room.ownerId === user.id) return true;
  if (room?.leaderId && room.leaderId === user.id) return true;
  return false;
}

/**
 * Resolve the concrete requester approver for HIGH-risk approvals.
 * Returns a user id, or null when only admins may decide (fallback=admin or
 * no active human candidate).
 */
export function resolveRequesterApprover({
  approval,
  agent = null,
  room = null,
  policy = null,
  users = null,
} = {}) {
  const requestedBy = approval?.requestedBy ?? null;
  if (requestedBy) {
    if (!Array.isArray(users)) return requestedBy;
    const requester = users.find((user) => matchesUser(requestedBy, user) && isActiveUser(user));
    if (requester) return requester.id;
    // requestedBy points at an inactive user or an agent: fall through.
  }
  const raw = policy?.requesterFallback ?? "leader";
  const fallback = REQUESTER_FALLBACKS.has(raw) ? raw : "leader";
  if (fallback === "admin") return null;
  // Prefer a decider who is definitely in the room (owner) over an agent
  // owner who may not be a member; visibility is checked separately.
  const candidates =
    fallback === "leader"
      ? [room?.leaderId, room?.ownerId, agent?.ownerId]
      : [room?.ownerId, agent?.ownerId, room?.leaderId];
  return candidates.find((id) => isActiveHumanId(id, users)) ?? null;
}

export function canDecideApproval({
  user,
  approval,
  agent = null,
  room = null,
  authEnabled = true,
  policy = null,
  users = null,
} = {}) {
  if (!authEnabled) return true;
  if (!user || !approval) return false;
  if (user.role === "admin") return true;
  if ((approval.risk ?? "medium") !== "high") return isOwnerOrLeader(user, agent, room);
  const approver = HIGH_RISK_APPROVERS.has(policy?.highRiskApprover) ? policy.highRiskApprover : "human";
  switch (approver) {
    case "admin":
      return false;
    case "leader": {
      if (!room?.leaderId) return false;
      const leaderIsHuman = isActiveHumanId(room.leaderId, users);
      if (matchesUser(room.leaderId, user) && leaderIsHuman) return true;
      // An agent cannot log into the control plane. When the room leader is an
      // agent, the human room owner acts as its proxy; this is explicit rather
      // than treating the agent MXID as a human account.
      return !leaderIsHuman && matchesUser(room.ownerId, user);
    }
    case "requester": {
      const approverId = resolveRequesterApprover({ approval, agent, room, policy, users });
      return matchesUser(approverId, user);
    }
    case "human":
    default:
      return isOwnerOrLeader(user, agent, room);
  }
}
