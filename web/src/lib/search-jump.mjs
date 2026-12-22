// Shared bounded history fill + jump notice copy for search result jumps.

function mergeUniqueMessages(base, incoming) {
  const seen = new Set((base ?? []).map((message) => message.id));
  const out = [...(base ?? [])];
  for (const message of incoming ?? []) {
    if (!message?.id || seen.has(message.id)) continue;
    seen.add(message.id);
    out.push(message);
  }
  return out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

/**
 * Load older message pages until messageId is found, maxPages is reached or
 * the room history is exhausted. Returns all merged messages plus status.
 */
export async function loadUntilMessage(
  roomId,
  messageId,
  { fetchPage, initialMessages = [], historyNext = null, maxPages = 10, isCurrent = () => true } = {},
) {
  let messages = mergeUniqueMessages([], initialMessages);
  if (messages.some((message) => message.id === messageId)) {
    return { found: true, messages, pages: 0, next: historyNext, exhausted: false, stale: false };
  }
  let next = historyNext;
  let pages = 0;
  let exhausted = !next;
  while (next && pages < maxPages) {
    const res = await fetchPage(roomId, next);
    if (!isCurrent()) {
      return { found: false, messages, pages, next, exhausted: false, stale: true };
    }
    pages += 1;
    const batch = Array.isArray(res?.messages) ? res.messages : [];
    messages = mergeUniqueMessages(messages, batch);
    next = res?.next ?? null;
    if (messages.some((message) => message.id === messageId)) {
      return { found: true, messages, pages, next, exhausted: false, stale: false };
    }
    if (!batch.length) {
      exhausted = true;
      break;
    }
  }
  return { found: false, messages, pages, next, exhausted: exhausted || !next, stale: false };
}

export function jumpNoticeFor(jumpState) {
  if (!jumpState) return null;
  if (jumpState.status === "locating") {
    return { tone: "info", text: "正在定位消息…", canRetry: false };
  }
  if (jumpState.status === "missing") {
    return {
      tone: "warn",
      text: jumpState.threadId
        ? "无法打开讨论：原消息不在当前可见历史"
        : "消息不在已加载历史中（可能更早、已被撤回或已清空）",
      canRetry: false,
    };
  }
  if (jumpState.status === "redacted") {
    return { tone: "warn", text: "消息不可用（已撤回或已清理）", canRetry: false };
  }
  if (jumpState.status === "error") {
    return {
      tone: "error",
      text: `定位失败：${jumpState.error || "未知错误"}`,
      canRetry: true,
    };
  }
  return null;
}
