// Shared organization helpers for Matrix mode: local tenant projection and
// Matrix agent → decentralized directory card mapping. These are pure helpers
// so Matrix org behavior can be tested without starting a Matrix server.

import { getTemplate } from "./role-templates.mjs";

export function buildOrgView({ auth, store, user = null }) {
  const tenantId = user?.tenantId ?? store.human?.tenantId ?? "default";
  const tenant = store.tenant?.(tenantId) ?? {
    id: tenantId,
    name: tenantId,
    kind: "public",
    registrationPolicy: "open",
    createdAt: null,
  };
  const members = auth
    .listUsers()
    .filter((item) => (item.tenantId ?? "default") === tenantId && item.status !== "deleted")
    .map((item) => ({
      id: item.id,
      matrixId: item.matrixId ?? null,
      username: item.username,
      displayName: item.displayName || item.username,
      role: item.role ?? "member",
      status: item.status ?? "active",
      createdAt: item.createdAt ?? null,
    }));
  return {
    org: {
      id: tenant.id,
      name: tenant.name || tenant.id,
      kind: tenant.kind ?? "public",
      registrationPolicy: tenant.registrationPolicy ?? "open",
      createdAt: tenant.createdAt ?? null,
      members,
      admins: members
        .filter((member) => member.role === "admin" && member.status === "active")
        .map((member) => member.id),
    },
  };
}

export function normalizeOrgName(value) {
  return String(value ?? "")
    .trim()
    .slice(0, 80);
}

/** Map Matrix store agents to signed-directory agent cards (private excluded). */
export function buildMatrixAgentCards(store) {
  return (store.agents ?? [])
    .filter((agent) => agent && agent.status !== "deleted")
    .filter((agent) => (agent.visibility ?? "public") !== "private")
    .map((agent) => {
      const template = getTemplate(agent.templateId) ?? getTemplate("generic");
      return {
        agentId: agent.id,
        name: agent.name ?? agent.id,
        displayName: agent.displayName || agent.name || agent.id,
        ownerId: agent.ownerId ?? null,
        visibility: agent.visibility ?? "public",
        teams: Array.isArray(agent.teams) ? agent.teams : [],
        capabilities: ["chat"],
        runtime: agent.runtime ?? null,
        model: agent.model ?? null,
        templateId: agent.templateId ?? "generic",
        templateName: template?.name ?? null,
        access: agent.access ?? {
          callers: "tenant",
          approval: agent.toolGate ? "first" : "none",
        },
      };
    });
}

/** Map Matrix agents into the legacy conversations contact view. */
export function matrixContactAgents(store) {
  return buildMatrixAgentCards(store);
}
