// Pure decisions for admin room management (ADM-02).
//
// server.mjs owns IO (Matrix invites, audit writes, store mutation); these
// helpers only validate targets, shape candidate lists and sanitize views so
// they can be tested without a server or a Matrix homeserver.
//
// Principles: membership and management are separate. An admin can manage a
// room without being a member, but every action fails closed when it would
// need an identity/power the server cannot obtain. There is no impersonation.
// Tenant isolation is enforced here for every admin room route.

import { normalizeInvitePolicy } from "./room-invite-policy.mjs";

export const ADMIN_ROOM_SETTING_KEYS = Object.freeze([
  "visibility",
  "invitePolicy",
  "speakingMode",
  "mode",
  "leaderId",
  "dailyBudgetUsd",
]);

export const MAX_CANDIDATES = 50;
export const MAX_ADMIN_MEMBER_ADD = 20;
export const MAX_ROOM_ACTIVITY = 20;

// Audit events may carry message bodies in `detail` (from entry.text/input/
// error). The admin detail view only ever exposes this metadata whitelist.
export const ADMIN_ACTIVITY_FIELDS = Object.freeze([
  "ts",
  "kind",
  "agentId",
  "roomId",
  "turnId",
  "taskId",
  "type",
  "name",
  "costUsd",
]);

function failure(status, message) {
  return { ok: false, status, error: message };
}

/**
 * The Matrix user id of a human, whether the object is an auth user
 * (`id` + `matrixId`) or the service human (`id` is already a Matrix id).
 */
export function matrixIdentityOf(user) {
  if (!user) return null;
  return [user.matrixId, user.id].find((value) => typeof value === "string" && value.startsWith("@")) ?? null;
}

function isActiveUser(user) {
  return (user?.status ?? "active") === "active";
}

/** Tenant boundary for every admin room route. Cross-tenant is a 404. */
export function canAdminAccessRoom({ room, user, authEnabled = true } = {}) {
  if (!room) return false;
  if (!authEnabled) return true;
  if (!user) return false;
  return (room.tenantId ?? "default") === (user.tenantId ?? "default");
}

/**
 * One decision for every /api/admin/rooms* route.
 *
 * - auth off (local single-tenant) -> allow
 * - anonymous -> unauthorized (the global auth layer normally returns 401)
 * - authenticated non-admin -> deny (the caller writes access_deny once then 403)
 * - admin + missing/cross-tenant room (when roomRequired) -> not_found (404, unaudited)
 *
 * Role is checked before room visibility so a non-admin probe is always the
 * same audited 403 and never learns whether a room exists. The result is a
 * single action; the caller must not audit allow/unauthorized/not_found.
 */
export function planAdminRoomGate({
  authEnabled = true,
  user = null,
  room = null,
  roomRequired = true,
} = {}) {
  if (!authEnabled) return { action: "allow" };
  if (!user) return { action: "unauthorized" };
  if (user.role !== "admin") return { action: "deny", reason: "admin_only" };
  if (roomRequired && (!room || !canAdminAccessRoom({ room, user, authEnabled }))) {
    return { action: "not_found" };
  }
  return { action: "allow" };
}

/**
 * Admin activity metadata only: drop `detail`/`text`/`input`/`error`/`reason`
 * so message bodies never leak through the room detail API. DMs return no
 * activity at all (metadata/members only).
 */
export function sanitizeRoomActivity(room, events = [], limit = MAX_ROOM_ACTIVITY) {
  if (!room || room.kind === "dm") return [];
  const cap = Math.max(1, Math.min(MAX_ROOM_ACTIVITY, Number(limit) || MAX_ROOM_ACTIVITY));
  return (Array.isArray(events) ? events : []).slice(0, cap).map((event) => {
    const safe = {};
    for (const key of ADMIN_ACTIVITY_FIELDS) safe[key] = event?.[key] ?? null;
    return safe;
  });
}

function settingsSnapshot(room) {
  return {
    visibility: room?.visibility ?? "private",
    invitePolicy: normalizeInvitePolicy(room?.invitePolicy),
    speakingMode: room?.speakingMode ?? "lead",
    mode: room?.mode === "discussion" ? "discussion" : "brief",
    leaderId: room?.leaderId ?? null,
    dailyBudgetUsd: Number(room?.dailyBudgetUsd ?? 0),
  };
}

function validLeader({ room, leaderId, users, agentOf }) {
  if (!leaderId) return true;
  const tenantId = room.tenantId ?? "default";
  const leaderUser = users.find((item) => item.id === leaderId && item.status === "active");
  const leaderAgent = typeof agentOf === "function" ? agentOf(leaderId) : null;
  const validUser =
    leaderUser &&
    leaderUser.tenantId === tenantId &&
    (leaderUser.id === room.ownerId || (room.memberIds ?? []).includes(leaderUser.matrixId));
  const validAgent =
    leaderAgent &&
    leaderAgent.status !== "deleted" &&
    (leaderAgent.tenantId ?? "default") === tenantId &&
    (room.memberIds ?? []).includes(leaderAgent.id);
  return Boolean(validUser || validAgent);
}

/**
 * Validate every requested setting before the route writes anything. On error
 * no setting is applied and the caller writes no audit. On success `patch`
 * contains only changed keys, and `before`/`after` carry the audit snapshot.
 * Validation mirrors updateRoom; invitePolicy/mode normalize like updateRoom.
 */
export function planRoomSettingsUpdate({ room, body = {}, users = [], agentOf = null } = {}) {
  if (!room) return failure(404, "room not found");
  const input = body && typeof body === "object" ? body : {};
  const before = settingsSnapshot(room);
  const after = { ...before };
  const errors = [];

  if (input.visibility !== undefined) {
    if (!["private", "public"].includes(input.visibility)) errors.push("bad room visibility");
    else after.visibility = input.visibility;
  }
  if (input.invitePolicy !== undefined) {
    if (!["members", "owner"].includes(input.invitePolicy)) {
      errors.push("bad invitePolicy");
    } else {
      after.invitePolicy = input.invitePolicy;
    }
  }
  if (input.speakingMode !== undefined) {
    if (!["all", "mentions", "lead"].includes(input.speakingMode)) errors.push("bad speakingMode");
    else after.speakingMode = input.speakingMode;
  }
  if (input.mode !== undefined) {
    after.mode = input.mode === "discussion" ? "discussion" : "brief";
  }
  if (input.leaderId !== undefined) {
    const leaderId = String(input.leaderId ?? "").trim() || null;
    if (!validLeader({ room, leaderId, users, agentOf })) {
      errors.push("leader must be an active member of this room");
    } else {
      after.leaderId = leaderId;
    }
  }
  if (input.dailyBudgetUsd !== undefined) {
    const value = Number(input.dailyBudgetUsd);
    if (!Number.isFinite(value) || value < 0) errors.push("bad dailyBudgetUsd");
    else after.dailyBudgetUsd = value;
  }
  if (errors.length) return failure(400, errors[0]);

  const changed = ADMIN_ROOM_SETTING_KEYS.filter((key) => after[key] !== before[key]);
  const patch = {};
  for (const key of changed) patch[key] = after[key];
  return { ok: true, changed, patch, before, after };
}

/**
 * Validate a batch admin add before any Matrix call. Unknown/deleted agents,
 * missing/inactive/no-Matrix users, cross-tenant targets and oversized batches
 * are rejected as a whole; already-members are reported as skipped (not
 * silently dropped). Returns the resolved agent/user objects for the caller.
 */
export function planAdminMemberAdd({ room, body = {}, users = [], agentOf = null } = {}) {
  if (!room) return failure(404, "room not found");
  if (room.kind === "dm") return failure(400, "私聊不能加人；请新建群聊");
  const input = body && typeof body === "object" ? body : {};
  const agentIds = [
    ...new Set(
      (Array.isArray(input.agentIds) ? input.agentIds : [])
        .map((value) => String(value ?? "").trim())
        .filter(Boolean),
    ),
  ];
  const userIds = [
    ...new Set(
      (Array.isArray(input.userIds) ? input.userIds : [])
        .map((value) => String(value ?? "").trim())
        .filter(Boolean),
    ),
  ];
  if (!agentIds.length && !userIds.length) {
    return failure(400, "agentIds or userIds is required");
  }
  if (agentIds.length + userIds.length > MAX_ADMIN_MEMBER_ADD) {
    return failure(400, `cannot add more than ${MAX_ADMIN_MEMBER_ADD} members at once`);
  }

  const memberIds = new Set(room.memberIds ?? []);
  const tenantId = room.tenantId ?? "default";
  const agents = [];
  const humans = [];
  const skipped = [];

  for (const id of agentIds) {
    const agent = typeof agentOf === "function" ? agentOf(id) : null;
    if (!agent || agent.status === "deleted") return failure(404, `agent not found: ${id}`);
    if ((agent.tenantId ?? "default") !== tenantId) {
      return failure(400, `agent is in another tenant: ${id}`);
    }
    if (memberIds.has(agent.id)) {
      skipped.push({ kind: "agent", id: agent.id, reason: "already_member" });
      continue;
    }
    agents.push(agent);
  }

  for (const id of userIds) {
    // Accept an auth user id or a Matrix id (the service human has only the
    // latter, and candidateLists exposes it that way).
    const target = users.find((user) => user.id === id || user.matrixId === id) ?? null;
    if (!target) return failure(404, `user not found: ${id}`);
    const name = target.username ?? target.name ?? id;
    const matrixId =
      target.matrixId ?? (typeof target.id === "string" && target.id.startsWith("@") ? target.id : null);
    if (!isActiveUser(target)) return failure(400, `user is not active: ${name}`);
    if (!matrixId) return failure(400, `user has no Matrix identity: ${name}`);
    if ((target.tenantId ?? "default") !== tenantId) {
      return failure(400, `user is in another tenant: ${name}`);
    }
    if (memberIds.has(matrixId) || memberIds.has(target.id)) {
      skipped.push({ kind: "human", id: target.id, reason: "already_member" });
      continue;
    }
    humans.push({ ...target, matrixId });
  }

  return { ok: true, agents, humans, skipped };
}

/**
 * Validate transferring room ownership. The target must already be an active
 * human member of the same tenant; this endpoint never adds a non-member.
 * DMs have no transferable ownership and are rejected.
 */
export function planOwnerTransfer({ room, target } = {}) {
  if (!room) return failure(404, "room not found");
  if (room.kind === "dm") return failure(400, "私聊不能转移 owner");
  if (!target) return failure(404, "user not found");
  if (!isActiveUser(target)) {
    return failure(400, "owner must be an active user");
  }
  if (!target.matrixId) {
    return failure(400, "owner must have a Matrix identity");
  }
  if ((target.tenantId ?? "default") !== (room.tenantId ?? "default")) {
    return failure(400, "owner must belong to the same tenant");
  }
  const memberIds = Array.isArray(room.memberIds) ? room.memberIds : [];
  if (!memberIds.includes(target.id) && !memberIds.includes(target.matrixId)) {
    return failure(400, "owner must already be a member of this room");
  }
  return {
    ok: true,
    ownerId: target.id,
    matrixId: target.matrixId,
    alreadyOwner: room.ownerId === target.id || room.ownerId === target.matrixId,
  };
}

/**
 * Delete policy for the ordinary `DELETE /api/rooms/:id` route. The admin
 * bypass is tenant-scoped: a global admin cannot delete a cross-tenant room
 * (same 404 as `/api/admin/rooms*`). Owners may delete their own room.
 */
export function planRoomDelete({ room, user, authEnabled = true } = {}) {
  if (!room) return failure(404, "room not found");
  if (!authEnabled) return { ok: true };
  if (user?.role === "admin") {
    return canAdminAccessRoom({ room, user, authEnabled }) ? { ok: true } : failure(404, "room not found");
  }
  if (room.ownerId === user?.id) return { ok: true };
  return failure(403, "only the room owner or an admin can delete this room");
}

/**
 * Validate an explicit admin join. The admin joins as themself; a missing
 * Matrix identity is a hard 400, and DMs cannot be joined (that would inject
 * a third party into a private conversation).
 */
export function planAdminJoin({ room, admin } = {}) {
  if (!room) return failure(404, "room not found");
  const matrixId = matrixIdentityOf(admin);
  if (!matrixId) return failure(400, "admin has no Matrix identity");
  if (room.kind === "dm") {
    return failure(400, "私聊不能加入；请新建群聊");
  }
  return {
    ok: true,
    matrixId,
    alreadyMember: (room.memberIds ?? []).includes(matrixId),
  };
}

/**
 * Ordered inviter candidates for an admin action:
 *   1. the admin themself, if they are already an active room member
 *   2. the room owner, if they are an active member
 *   3. the service human, if it is a member
 * Only active members qualify. The caller resolves tokens in this order and
 * falls through to the next candidate on a Matrix 403.
 */
export function inviteActorCandidates({ room, admin = null, owner = null, serviceHuman = null } = {}) {
  if (!room) return [];
  const members = new Set(room.memberIds ?? []);
  const seen = new Set();
  const candidates = [];
  function add(source, user) {
    const identity = matrixIdentityOf(user);
    if (!identity || !members.has(identity) || seen.has(identity) || !isActiveUser(user)) return;
    seen.add(identity);
    candidates.push({ source, user });
  }
  add("self", admin);
  add("owner", owner);
  add("service", serviceHuman);
  return candidates;
}

function rosterWithServiceHuman(users, serviceHuman) {
  const roster = Array.isArray(users) ? [...users] : [];
  if (!serviceHuman) return roster;
  // Compare both identities: an auth user may share the service human's
  // Matrix id while having a different auth id.
  const serviceIds = new Set([serviceHuman.id, serviceHuman.matrixId].filter(Boolean));
  const present = roster.some(
    (user) => serviceIds.has(user.id) || (user.matrixId && serviceIds.has(user.matrixId)),
  );
  if (!present) roster.push(serviceHuman);
  return roster;
}

/**
 * Selectors for "add member": active same-tenant humans and live agents that
 * are not already members. Safe fields only; never tokens or message data.
 */
export function candidateLists({
  room,
  users = [],
  serviceHuman = null,
  agents = [],
  limit = MAX_CANDIDATES,
} = {}) {
  const memberIds = new Set(room?.memberIds ?? []);
  const tenantId = room?.tenantId ?? "default";
  const cap = Math.max(1, Math.min(MAX_CANDIDATES, Number(limit) || MAX_CANDIDATES));
  const humans = rosterWithServiceHuman(users, serviceHuman)
    .filter((user) => user && isActiveUser(user))
    .filter((user) => (user.tenantId ?? "default") === tenantId)
    .filter((user) => !memberIds.has(user.id) && !(user.matrixId && memberIds.has(user.matrixId)))
    .map((user) => ({
      id: user.id,
      matrixId: user.matrixId ?? (typeof user.id === "string" && user.id.startsWith("@") ? user.id : null),
      displayName: user.displayName ?? user.username ?? user.name ?? user.id,
      role: user.role ?? "member",
      status: user.status ?? "active",
    }))
    .slice(0, cap);
  const agentCandidates = (Array.isArray(agents) ? agents : [])
    // A paused agent can still be added to a room; only deleted agents are gone.
    .filter((agent) => agent && agent.status !== "deleted")
    .filter((agent) => (agent.tenantId ?? "default") === tenantId)
    .filter((agent) => !memberIds.has(agent.id))
    .map((agent) => ({
      id: agent.id,
      name: agent.name ?? agent.id,
      displayName: agent.displayName ?? agent.name ?? agent.id,
      templateId: agent.templateId ?? null,
      status: agent.status ?? "active",
      ownerId: agent.ownerId ?? null,
    }))
    .slice(0, cap);
  return { humans, agents: agentCandidates };
}

/** Audit event shape for admin room mutations; callers never pass tokens. */
export function adminRoomAuditEvent(kind, { roomId = null, by = null, ...detail } = {}) {
  if (!kind) throw new Error("audit kind is required");
  return { ...detail, kind, roomId, by: by ?? "local" };
}
