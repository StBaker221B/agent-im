// Map an org-network directory AgentCard into the Matrix bootstrap agent
// shape. Kept pure so remote-location/visibility behaviour is unit-testable.
export function remoteOrgAgentEntry(
  card,
  { orgId = null, orgName = null, hostNames = new Map(), ownerName = null } = {},
) {
  const remoteHostId = String(card?.homeHost ?? "").trim() || null;
  const remoteHostName = remoteHostId
    ? hostNames?.get?.(remoteHostId) || card?.hostName || remoteHostId
    : null;
  return {
    id: card.agentId,
    kind: "agent",
    matrixId: card.agentId,
    name: card.name || card.agentId,
    displayName: card.displayName || card.name || card.agentId,
    visibility: ["public", "team", "private"].includes(card.visibility) ? card.visibility : "public",
    runtime: card.runtime ?? "script",
    model: card.model ?? null,
    ownerId: card.ownerId ?? null,
    ownerName: ownerName ?? null,
    role: card.role ?? card.templateId ?? "generic",
    templateId: card.templateId ?? "generic",
    templateName: card.templateName ?? "通用助手",
    roles: [],
    mission: "",
    status: "remote",
    paused: false,
    remote: true,
    remoteHostId,
    remoteHostName,
    orgId,
    orgName,
    readOnly: true,
  };
}
