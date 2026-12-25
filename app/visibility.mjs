// Tenant / owner / visibility checks for the control plane.
//
// These helpers are enforced only when auth is enabled. With auth off the
// app keeps its single-human behavior; with auth on the bound admin owns the
// existing agents, so visible data is unchanged today while the rules are in
// place for the next M3 steps (directory/search/room grants).

export function canSeeAgent(user, agent) {
  if (!user || !agent || agent.status === "deleted") return false;
  if ((agent.tenantId ?? "default") !== (user.tenantId ?? "default")) return false;
  // Tenant admins can recover or transfer orphaned private agents.
  if (user.role === "admin") return true;
  switch (agent.visibility ?? "private") {
    case "public":
      return true;
    case "team": {
      const agentTeams = Array.isArray(agent.teamIds) ? agent.teamIds : [];
      // Backward compatibility: team visibility without team metadata means
      // the whole tenant until teams are assigned.
      if (!agentTeams.length) return true;
      return agentTeams.some((teamId) => (user.teamIds ?? []).includes(teamId));
    }
    case "private":
      return (
        agent.ownerId === user.id ||
        (Array.isArray(agent.grants) && agent.grants.some((grant) => grant.subjectId === user.id))
      );
    default:
      return false;
  }
}

export function hasAgentGrant(user, agent, capability) {
  if (!user || !agent) return false;
  return (agent.grants ?? []).some(
    (grant) =>
      grant.subjectId === user.id && (grant.capability === capability || grant.capability === "admin"),
  );
}

function sameTenantShared(user, agent) {
  if (!user || !agent) return false;
  if ((agent.tenantId ?? "default") !== (user.tenantId ?? "default")) return false;
  if (user.role === "admin" || agent.ownerId === user.id) return true;
  return ["public", "team"].includes(agent.visibility ?? "private");
}

export function canDmAgent(user, agent) {
  if (!user || !agent) return false;
  if (sameTenantShared(user, agent)) return true;
  return (agent.visibility ?? "private") === "private" && hasAgentGrant(user, agent, "dm");
}

export function canInviteAgent(user, agent) {
  if (!user || !agent) return false;
  if (sameTenantShared(user, agent)) return true;
  return (agent.visibility ?? "private") === "private" && hasAgentGrant(user, agent, "invite");
}

export function canUseAgent(user, agent) {
  if (!user || !agent) return false;
  if (sameTenantShared(user, agent)) return true;
  return (agent.visibility ?? "private") === "private" && hasAgentGrant(user, agent, "use");
}

export function canManageAgent(user, agent) {
  if (!user || !agent) return false;
  if ((agent.tenantId ?? "default") !== (user.tenantId ?? "default")) return false;
  return user.role === "admin" || agent.ownerId === user.id || hasAgentGrant(user, agent, "admin");
}

/** DM supervision (read transcript, pause/terminate own agent's DM) is owner-only.
 * A tenant admin role alone does not grant content access to another owner's agent. */
export function canSuperviseAgentDm(user, agent) {
  if (!user || !agent) return false;
  if ((agent.tenantId ?? "default") !== (user.tenantId ?? "default")) return false;
  if (agent.ownerId === user.id || (user.matrixId && agent.ownerId === user.matrixId)) return true;
  return hasAgentGrant(user, agent, "admin");
}

export function canAccessRoom(user, room) {
  if (!user || !room) return false;
  if ((room.tenantId ?? "default") !== (user.tenantId ?? "default")) return false;
  // Membership is the hard boundary. App users without a Matrix identity
  // (self-registration / pre-multi-human) have no rooms until it is added.
  const identity = user.matrixId ?? user.id;
  return Array.isArray(room.memberIds) && room.memberIds.includes(identity);
}

/** Ordinary directory: joined rooms plus explicitly public rooms. Full
 *  metadata for admins goes through /api/admin/rooms, not this filter. */
export function canDiscoverRoom(user, room) {
  if (!user || !room) return false;
  if ((room.tenantId ?? "default") !== (user.tenantId ?? "default")) return false;
  const identity = user.matrixId ?? user.id;
  if (Array.isArray(room.memberIds) && room.memberIds.includes(identity)) return true;
  return room.visibility === "public";
}

export function canSeeTask(user, task, { agent, room } = {}) {
  if (!user || !task) return false;
  if (room && !canAccessRoom(user, room)) return false;
  if (agent) return canSeeAgent(user, agent);
  // Federated tasks can be owned by an agent on a peer homeserver, which is
  // not in the local agent registry. Fall back to tenant + admin/room/owner
  // visibility instead of treating a missing local agent as owner-only.
  const taskTenant = task.tenantId ?? room?.tenantId ?? null;
  if (taskTenant && taskTenant !== (user.tenantId ?? "default")) return false;
  if (user.role === "admin") return true;
  const identity = user.matrixId ?? user.id;
  if (task.owner && task.owner === identity) return true;
  if (task.owner && task.owner === user.id) return true;
  if (room && Array.isArray(room.memberIds) && room.memberIds.includes(identity)) return true;
  return false;
}

/**
 * Artifact visibility starts with the artifact's resolved tenant; even a
 * tenant admin may not read another tenant's artifacts. Inside the tenant an
 * admin sees everything, otherwise the linked task/room/agent must be visible.
 * An artifact whose tenant cannot be resolved is hidden (fail closed).
 */
export function canSeeArtifact(
  user,
  { tenantId = null, task = null, taskAgent = null, taskRoom = null, room = null, agent = null } = {},
) {
  if (!user) return false;
  const artifactTenant = tenantId ?? null;
  if (!artifactTenant || artifactTenant !== (user.tenantId ?? "default")) return false;
  if (user.role === "admin") return true;
  if (task && canSeeTask(user, task, { agent: taskAgent, room: taskRoom })) return true;
  if (room && canAccessRoom(user, room)) return true;
  if (agent && canSeeAgent(user, agent)) return true;
  return false;
}

export function sameTenant(a, b) {
  return (a?.tenantId ?? "default") === (b?.tenantId ?? "default");
}

// Admin lists must not cross the tenant boundary. A null viewer means the
// local operator (auth disabled), who sees the whole instance.
export function scopeToTenant(items, viewer) {
  if (!viewer) return items;
  return items.filter((item) => sameTenant(item, viewer));
}
