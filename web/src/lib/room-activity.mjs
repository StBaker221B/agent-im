// Pure derivation of per-agent activity rows for the room header count and
// the right-panel "活动" tab (R-UI-THREEPANE-01 S1). Kept equivalent to the
// former ChatView.agentOverview logic so both views share one source.

export function agentToolLabel(name) {
  return (
    {
      command_execution: "命令",
      file_change: "写文件",
      mcp_tool_call: "MCP 工具",
      web_search: "搜索",
      tool_use: "工具",
    }[name] ?? name
  );
}

export function agentToolDetail(tool) {
  const input = tool?.input ?? {};
  const detail =
    input.file_path || input.path || input.command || input.changes?.[0]?.path || input.query || "";
  return String(detail ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 90);
}

/**
 * `agentsById` is accepted for call-site symmetry with the other room
 * selectors; row identity comes from the current room roster.
 */
export function deriveAgentOverview({
  room,
  agentsById: _agentsById = null,
  activity = null,
  live = null,
  messages = [],
} = {}) {
  const members = Array.isArray(room?.members) ? room.members : [];
  const liveByAgent = new Map();
  for (const item of Object.values(live ?? {})) {
    if (item && item.roomId === room?.id) liveByAgent.set(item.agentId, item);
  }
  const list = Array.isArray(messages) ? messages : [];
  return members
    .filter((member) => member?.kind === "agent")
    .map((member) => {
      const liveItem = liveByAgent.get(member.id);
      const tool = liveItem?.tools?.at(-1) ?? null;
      const state = activity?.states?.[member.id] ?? (liveItem?.active ? "working" : "idle");
      let lastMessage = null;
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (list[index]?.sender === member.id) {
          lastMessage = list[index];
          break;
        }
      }
      return { member, state, tool, text: liveItem?.text ?? "", lastMessage };
    });
}

export function countWorkingAgents(rows = []) {
  return (Array.isArray(rows) ? rows : []).filter(
    (item) => item?.state === "thinking" || item?.state === "working",
  ).length;
}
