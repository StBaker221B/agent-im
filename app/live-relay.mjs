// Compact, ephemeral agent live-activity relay between org hosts.
// Events are SSE-only hints: never persisted to Matrix history, bounded in
// size, and only forwarded for agents hosted by the sending org host.

export const REMOTE_LIVE_TYPES = new Set([
  "turn_start",
  "tool_use",
  "tool_result",
  "turn_end",
  "turn_failed",
  "skip",
]);

function text(value, max) {
  return String(value ?? "").slice(0, max);
}

function compactToolInput(input, depth = 0) {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") return text(input, 240);
  if (typeof input === "number" || typeof input === "boolean") return input;
  if (depth >= 2) return null;
  if (Array.isArray(input)) return input.slice(0, 12).map((item) => compactToolInput(item, depth + 1));
  if (typeof input === "object") {
    const out = {};
    for (const [key, value] of Object.entries(input).slice(0, 16)) {
      out[text(key, 60)] = compactToolInput(value, depth + 1);
    }
    return out;
  }
  return null;
}

export function compactLiveEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  if (!REMOTE_LIVE_TYPES.has(event.type)) return null;
  const roomId = text(event.roomId, 200);
  const agentId = text(event.agentId, 300);
  if (!roomId.startsWith("!") || !agentId.startsWith("@")) return null;
  const out = {
    type: event.type,
    agentId,
    roomId,
    threadId: text(event.threadId ?? "main", 80) || "main",
  };
  if (event.type === "tool_use") {
    out.id = text(event.id, 160) || null;
    out.name = text(event.name, 80);
    out.input = compactToolInput(event.input);
  } else if (event.type === "tool_result") {
    out.toolUseId = text(event.toolUseId, 160) || null;
    out.output = text(event.output, 600);
    out.isError = Boolean(event.isError);
  } else if (event.type === "turn_end") {
    out.text = text(event.text, 600);
  } else if (event.type === "turn_failed" || event.type === "skip") {
    out.reason = text(event.reason, 240);
  }
  return out;
}

export function validateRemoteLiveEvent(body, senderHost) {
  const compact = compactLiveEvent(body);
  if (!compact) return null;
  const senderDomain = String(senderHost?.matrixServerName ?? "")
    .trim()
    .toLowerCase();
  const agentDomain = compact.agentId.slice(compact.agentId.lastIndexOf(":") + 1).toLowerCase();
  if (!senderDomain || agentDomain !== senderDomain) return null;
  return { ...compact, remote: true, hostId: senderHost?.hostId ?? null };
}

export function createLiveRelayThrottle({ minIntervalMs = 150, now = Date.now } = {}) {
  const last = new Map();
  return {
    shouldSend(event) {
      if (!event) return false;
      if (!["tool_use", "tool_result"].includes(event.type)) return true;
      const ts = now();
      const key = `${event.roomId}:${event.agentId}:${event.type}`;
      const previous = last.get(key);
      if (previous !== undefined && ts - previous < minIntervalMs) return false;
      last.set(key, ts);
      if (last.size > 1000) {
        for (const [k, at] of last) if (ts - at > 10 * minIntervalMs) last.delete(k);
      }
      return true;
    },
  };
}
