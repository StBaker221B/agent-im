// Pure daily budget decision shared by agent and room caps.

export function budgetStatus({ agentSpent = 0, agentCap = 0, roomSpent = 0, roomCap = 0 } = {}) {
  const aCap = Number(agentCap) || 0;
  if (aCap > 0 && Number(agentSpent) >= aCap) {
    return { exceeded: true, spent: Number(agentSpent), cap: aCap, scope: "agent" };
  }
  const rCap = Number(roomCap) || 0;
  if (rCap > 0 && Number(roomSpent) >= rCap) {
    return { exceeded: true, spent: Number(roomSpent), cap: rCap, scope: "room" };
  }
  return null;
}
