// Build a deterministic handoff snapshot for an agent before resetting its
// native session. This is not an LLM summary; it preserves recent room
// evidence and open tasks so a new session does not lose context silently.

export function buildHandoffMarkdown({ agent, rooms = [], tasks = [], now = new Date() }) {
  const lines = [
    `# Handoff snapshot — ${agent.displayName || agent.name}`,
    "",
    `Generated: ${now.toISOString()}`,
    `Agent: @${agent.name} (${agent.id})`,
    "",
  ];
  if (tasks.length) {
    lines.push("## Open tasks", "");
    for (const task of tasks.slice(0, 30)) {
      lines.push(
        `- [${task.status}] ${task.title}${task.dueAt ? ` (due ${task.dueAt})` : ""}${
          task.lastError ? ` — ${task.lastError}` : ""
        }`,
      );
    }
    lines.push("");
  }
  for (const room of rooms.slice(0, 20)) {
    if (!room.messages?.length) continue;
    lines.push(`## Room: ${room.name || room.id}`, "");
    for (const message of room.messages.slice(-10)) {
      const who = message.displayName || message.senderName || message.sender || "unknown";
      const text = String(message.text ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500);
      if (!text) continue;
      lines.push(`- [${message.createdAt ?? ""}] ${who}: ${text}`);
    }
    lines.push("");
  }
  let text = lines.join("\n").trim() + "\n";
  if (text.length > 12_000) text = text.slice(0, 12_000) + "\n…(truncated)\n";
  return text;
}
