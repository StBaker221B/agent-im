// Build a deterministic handoff snapshot for an agent before resetting its
// native session. This is not an LLM summary; it preserves recent room
// evidence and open tasks so a new session does not lose context silently.

import { createHash } from "node:crypto";

export const HANDOFF_SCHEMA = "agentim/handoff/1";
export const HANDOFF_JSON_MAX_BYTES = 32 * 1024;

function handoffNowIso(now) {
  const date = now instanceof Date ? now : new Date(now);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function cleanHandoffText(value, max = 500) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function structuredSize(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function refreshStructuredDerived(structured) {
  structured.stats = {
    rooms: structured.rooms.length,
    messages: structured.rooms.reduce((sum, room) => sum + room.messages.length, 0),
    openTasks: structured.openTasks.length,
  };
  const messageIds = [];
  for (const room of structured.rooms) {
    for (const message of room.messages) {
      if (message.id && !messageIds.includes(message.id)) messageIds.push(message.id);
    }
  }
  structured.sourceIds = {
    messageIds: messageIds.slice(0, 200),
    taskIds: structured.openTasks
      .map((task) => task.id)
      .filter((id, index, list) => id && list.indexOf(id) === index)
      .slice(0, 200),
  };
}

function trimStructuredValue(value, maxChars) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return value.slice(0, maxChars);
  if (Array.isArray(value)) return value.slice(0, 8).map((item) => trimStructuredValue(item, maxChars));
  if (typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string") out[key] = item.slice(0, maxChars);
      else if (typeof item === "number" || typeof item === "boolean" || item === null) out[key] = item;
      else if (key === "text" || key === "summary" || key === "title")
        out[key] = String(item).slice(0, maxChars);
      else out[key] = trimStructuredValue(item, maxChars);
    }
    return out;
  }
  return value;
}

function trimStructuredHandoff(structured, maxBytes) {
  if (structuredSize(structured) <= maxBytes) return { truncated: false };
  let truncated = false;
  for (const textLimit of [500, 240, 120, 60, 30, 0]) {
    for (const room of structured.rooms) {
      for (const message of room.messages) {
        if (message.text.length <= textLimit) continue;
        message.text = message.text.slice(0, textLimit);
        truncated = true;
      }
    }
    refreshStructuredDerived(structured);
    if (structuredSize(structured) <= maxBytes) break;
  }
  while (structuredSize(structured) > maxBytes) {
    let oldest = null;
    for (let roomIndex = 0; roomIndex < structured.rooms.length; roomIndex += 1) {
      const room = structured.rooms[roomIndex];
      for (let messageIndex = 0; messageIndex < room.messages.length; messageIndex += 1) {
        const message = room.messages[messageIndex];
        const at = Date.parse(message.createdAt ?? "");
        const key = [Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY, roomIndex, messageIndex];
        if (
          !oldest ||
          key[0] < oldest.key[0] ||
          (key[0] === oldest.key[0] && key[1] < oldest.key[1]) ||
          (key[0] === oldest.key[0] && key[1] === oldest.key[1] && key[2] < oldest.key[2])
        ) {
          oldest = { key, roomIndex, messageIndex };
        }
      }
    }
    if (!oldest) break;
    structured.rooms[oldest.roomIndex].messages.splice(oldest.messageIndex, 1);
    truncated = true;
    refreshStructuredDerived(structured);
  }
  for (const taskLimit of [1000, 400, 200, 100, 50, 20, 10, 0]) {
    if (structuredSize(structured) <= maxBytes) break;
    for (const task of structured.openTasks) {
      if (typeof task.title === "string" && task.title.length > taskLimit) {
        task.title = task.title.slice(0, taskLimit);
        truncated = true;
      }
      if (
        structuredSize(structured) > maxBytes &&
        task.acceptance !== null &&
        task.acceptance !== undefined
      ) {
        let next;
        if (typeof task.acceptance === "string") next = task.acceptance.slice(0, taskLimit);
        else next = trimStructuredValue(task.acceptance, taskLimit);
        if (JSON.stringify(next) !== JSON.stringify(task.acceptance)) {
          task.acceptance = next;
          truncated = true;
        }
      }
    }
    refreshStructuredDerived(structured);
  }
  while (structuredSize(structured) > maxBytes && structured.openTasks.length > 0) {
    structured.openTasks.pop();
    truncated = true;
    refreshStructuredDerived(structured);
  }
  while (structuredSize(structured) > maxBytes && structured.rooms.length > 0) {
    structured.rooms.pop();
    truncated = true;
    refreshStructuredDerived(structured);
  }
  if (structuredSize(structured) > maxBytes) {
    structured.openTasks = [];
    structured.rooms = [];
    structured.sourceIds = { messageIds: [], taskIds: [] };
    structured.reason = String(structured.reason ?? "").slice(0, 80);
    structured.handoffMarkdown = structured.handoffMarkdown
      ? String(structured.handoffMarkdown).slice(0, 200)
      : structured.handoffMarkdown;
    refreshStructuredDerived(structured);
    truncated = true;
  }
  structured.truncated = truncated || structuredSize(structured) > maxBytes;
  return { truncated: structured.truncated };
}

/**
 * Deterministic structured handoff archive (`agentim/handoff/1`). Keeps the
 * same bounded room/task window as the markdown snapshot and never contains
 * credentials beyond whatever message text already had (normalized/truncated).
 */
export function buildStructuredHandoff({
  agent,
  rooms = [],
  tasks = [],
  reason = "manual",
  percent = null,
  now = new Date(),
  handoffMarkdownName = null,
  handoffMarkdown = null,
  maxBytes = HANDOFF_JSON_MAX_BYTES,
} = {}) {
  const generatedAt = handoffNowIso(now);
  const openTasks = (Array.isArray(tasks) ? tasks : []).slice(0, 30).map((task) => ({
    id: task.id ?? null,
    title: task.title ?? "",
    status: task.status ?? null,
    dueAt: task.dueAt ?? null,
    acceptance: task.acceptance ?? null,
    roomId: task.roomId ?? null,
    updatedAt: task.updatedAt ?? null,
  }));
  const structuredRooms = (Array.isArray(rooms) ? rooms : []).slice(0, 20).map((room) => ({
    roomId: room.roomId ?? room.id ?? null,
    name: room.name ?? room.id ?? "",
    kind: room.kind ?? "group",
    messages: (Array.isArray(room.messages) ? room.messages : [])
      .slice(-10)
      .map((message) => ({
        id: message.id ?? null,
        createdAt: message.createdAt ?? null,
        sender: message.sender ?? null,
        senderKind: message.senderKind ?? message.kind ?? null,
        text: cleanHandoffText(message.text, 500),
      }))
      .filter((message) => message.text || message.id),
  }));
  const structured = {
    schema: HANDOFF_SCHEMA,
    generatedAt,
    agentId: agent?.id ?? null,
    reason: String(reason ?? "manual"),
    percent: percent ?? null,
    handoffMarkdown: handoffMarkdownName,
    handoffMarkdownSha256: createHash("sha256")
      .update(String(handoffMarkdown ?? ""))
      .digest("hex"),
    openTasks,
    rooms: structuredRooms,
    sourceIds: { messageIds: [], taskIds: [] },
    stats: { rooms: structuredRooms.length, messages: 0, openTasks: openTasks.length },
    truncated: false,
  };
  refreshStructuredDerived(structured);
  const limit = Math.max(512, Number(maxBytes) || HANDOFF_JSON_MAX_BYTES);
  const { truncated } = trimStructuredHandoff(structured, limit);
  structured.truncated = truncated;
  return structured;
}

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
