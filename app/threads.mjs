// Thread unread counting from the recent room timeline page.

export function countUnreadByThread(messages, readTs = 0) {
  const counts = {};
  const cutoff = Number(readTs) || 0;
  for (const message of messages ?? []) {
    if (!message?.threadId || message.threadId === "main") continue;
    if ((Number(message.createdAt) || 0) <= cutoff) continue;
    counts[message.threadId] = (counts[message.threadId] ?? 0) + 1;
  }
  return counts;
}
