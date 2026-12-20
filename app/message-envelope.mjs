export const ENVELOPE_SCHEMA = "agentim/1";

/**
 * Canonical message envelope. The transport already carries these fields as
 * separate columns; this is the single shape API consumers and agents should
 * read, independent of Matrix event details.
 */
export function toEnvelope(message, { turnId = null } = {}) {
  if (!message?.id) return null;
  return {
    schema: ENVELOPE_SCHEMA,
    id: message.id,
    roomId: message.roomId ?? null,
    threadId: message.threadId ?? "main",
    sender: message.sender ?? null,
    senderKind: message.senderKind ?? "human",
    text: message.text ?? "",
    intent: message.intent ?? "chat",
    mentions: Array.isArray(message.mentions) ? message.mentions : [],
    replyTo: message.replyTo ?? null,
    taskId: message.taskId ?? null,
    correlationId: message.correlationId ?? null,
    ...(message.systemEvent ? { systemEvent: message.systemEvent } : {}),
    ...(message.actor ? { actor: message.actor } : {}),
    turnId: message.turnId ?? turnId,
    createdAt: message.createdAt ?? null,
  };
}
