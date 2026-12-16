// Tenant filtering for the admin audit surface.
//
// tenantId is persisted with each audit event at write time; read-side code
// never reverse-resolves it from roomId/agentId. Legacy events written before
// the field existed belong to the default tenant.

export function auditEntryTenant(entry) {
  return entry?.tenantId ?? "default";
}

/** Keep only JSONL lines whose persisted tenantId matches, dropping junk. */
export function filterAuditTextByTenant(text, tenantId) {
  const wanted = tenantId ?? "default";
  const kept = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (auditEntryTenant(entry) !== wanted) continue;
    kept.push(line);
  }
  return kept.length ? `${kept.join("\n")}\n` : "";
}

/**
 * A scoped audit query (room/agent/task/turn) may only reference same-tenant
 * resources. Missing resources return false here; the caller returns an empty
 * list for those as before. Wrong-tenant resources become a 404 at the route.
 */
export function auditTenantMismatch({
  tenantId,
  room = null,
  agent = null,
  taskTenant = null,
  turnTenant = null,
} = {}) {
  if (!tenantId) return false;
  if (room && (room.tenantId ?? "default") !== tenantId) return true;
  if (agent && (agent.tenantId ?? "default") !== tenantId) return true;
  if (taskTenant && taskTenant !== tenantId) return true;
  if (turnTenant && turnTenant !== tenantId) return true;
  return false;
}
