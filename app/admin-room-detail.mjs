// Pure assembly for the admin room detail view (ADM-02).
//
// server.mjs authorizes the request and passes room metadata plus lookup
// callbacks in; this module only classifies member ids and shapes the
// response. The admin does not need to be a room member, and this view never
// reads message content: activity is audit events only.

import { candidateLists, sanitizeRoomActivity } from "./admin-room-actions.mjs";

const MAX_ROOM_TASKS = 50;

function humanView(user, ownerId) {
  return {
    kind: "human",
    id: user.id,
    matrixId: user.matrixId ?? null,
    name: user.username ?? user.name ?? user.id,
    displayName: user.displayName ?? user.username ?? user.name ?? user.id,
    role: user.role ?? null,
    status: user.status ?? "active",
    isOwner: user.id === ownerId || user.matrixId === ownerId,
  };
}

function agentView(agent, memberId, ownerId) {
  return {
    kind: "agent",
    id: agent.id,
    name: agent.name ?? agent.id,
    displayName: agent.displayName ?? agent.name ?? agent.id,
    templateId: agent.templateId ?? null,
    status: agent.status ?? "active",
    ownerId: agent.ownerId ?? null,
    hostId: agent.hostId ?? "local",
    isOwner: memberId === ownerId || agent.id === ownerId,
  };
}

/** Auth users plus the service human when it is not in the auth store yet. */
export function humanRoster(users = [], serviceHuman = null) {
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
 * Classify one member id as human (auth user by id/matrixId), agent, or
 * unknown. Unknown ids stay visible so the admin can spot stale membership.
 */
export function classifyRoomMember(memberId, { ownerId = null, humans = [], agentOf = null } = {}) {
  const id = String(memberId);
  const human = humans.find((user) => user.id === id || user.matrixId === id);
  if (human) return humanView(human, ownerId);
  const agent = typeof agentOf === "function" ? agentOf(id) : null;
  if (agent) return agentView(agent, id, ownerId);
  return { kind: "unknown", id, isOwner: id === ownerId };
}

export function adminRoomSettings(room) {
  return {
    visibility: room.visibility ?? "private",
    invitePolicy: room.invitePolicy ?? null,
    speakingMode: room.speakingMode ?? null,
    mode: room.mode ?? null,
    leaderId: room.leaderId ?? null,
    paused: Boolean(room.paused),
    pausedReason: room.pausedReason ?? null,
    tenantId: room.tenantId ?? "default",
    createdAt: room.createdAt ?? null,
    memberCount: (room.memberIds ?? []).length,
    dailyBudgetUsd: Number(room.dailyBudgetUsd ?? 0),
  };
}

function taskStamp(task) {
  return String(task?.updatedAt ?? task?.createdAt ?? "");
}

/**
 * Build the non-`room` parts of GET /api/admin/rooms/:id.
 *
 * `tasks` must be the full task ledger (`TaskStore.list()`), `taskView` maps a
 * task to the API shape, and `events` must already be room-scoped audit events.
 */
export function buildAdminRoomDetail({
  room,
  users = [],
  serviceHuman = null,
  agentOf = null,
  agents = [],
  tasks = [],
  taskView = (task) => task,
  events = [],
}) {
  if (!room?.id) throw new Error("room is required");
  const ownerId = room.ownerId ?? null;
  const humans = humanRoster(users, serviceHuman);
  const members = (room.memberIds ?? []).map((id) => classifyRoomMember(id, { ownerId, humans, agentOf }));
  const roomTasks = tasks
    .filter((task) => task?.roomId === room.id)
    .sort((a, b) => taskStamp(b).localeCompare(taskStamp(a)))
    .slice(0, MAX_ROOM_TASKS)
    .map((task) => taskView(task));
  return {
    members,
    settings: adminRoomSettings(room),
    tasks: roomTasks,
    // Audit event metadata only; text/input/error/detail are stripped and DMs
    // expose no activity at all.
    activity: { events: sanitizeRoomActivity(room, events) },
    // Selectors for the admin "add member" action; safe fields only.
    candidates: candidateLists({ room, users, serviceHuman, agents }),
  };
}
