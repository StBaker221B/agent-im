// Pure usage aggregation by agent owner (billing/reporting view).

export function groupUsageByOwner(agents, users = []) {
  const names = new Map((users ?? []).map((user) => [user.id, user.displayName || user.username || user.id]));
  const rows = new Map();
  for (const agent of agents ?? []) {
    const ownerId = agent.ownerId ?? null;
    const key = ownerId ?? "unassigned";
    const row = rows.get(key) ?? {
      ownerId,
      ownerName: ownerId ? (names.get(ownerId) ?? ownerId) : "未分配",
      agents: 0,
      todayTurns: 0,
      todayCost: 0,
      totalTurns: 0,
      totalCost: 0,
    };
    row.agents += 1;
    row.todayTurns += Number(agent.todayTurns) || 0;
    row.todayCost += Number(agent.todayCost) || 0;
    row.totalTurns += Number(agent.totalTurns) || 0;
    row.totalCost += Number(agent.totalCost) || 0;
    rows.set(key, row);
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      todayCost: Number(row.todayCost.toFixed(6)),
      totalCost: Number(row.totalCost.toFixed(6)),
    }))
    .sort((a, b) => b.totalCost - a.totalCost);
}
