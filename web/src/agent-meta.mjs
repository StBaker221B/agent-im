// Pure helpers for displaying agent location / visibility in the UI.
export const VISIBILITY_LABELS = {
  public: "公开",
  team: "团队",
  private: "私有",
};

export function visibilityLabel(agent) {
  return VISIBILITY_LABELS[agent?.visibility] ?? "未知";
}

export function agentLocationLabel(agent, peers = []) {
  if (agent?.remote) {
    const host = agent.remoteHostName || agent.remoteHostId;
    if (host) return `远端 · ${host}`;
    return agent.orgName ? `远端 · ${agent.orgName}` : "远端";
  }
  const id = agent?.hostId ?? "local";
  if (id === "local") return "本机";
  if (String(id).startsWith("peer:")) {
    const nodeId = String(id).slice("peer:".length);
    return `节点 ${peers.find((peer) => peer.nodeId === nodeId)?.name ?? nodeId}`;
  }
  return id;
}
