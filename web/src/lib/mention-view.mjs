// Viewer-specific mention helpers for message rows and inline tokens.
// Matrix mention semantics are "who is mentioned", not "everyone sees the same
// highlight": only the viewer included in m.mentions should get the visual cue.

export function viewerMentionIds(human) {
  return [...new Set([human?.id, human?.matrixId].filter(Boolean).map(String))];
}

export function messageMentionsViewer(message, human) {
  if (!message || message.redacted) return false;
  const viewerIds = viewerMentionIds(human);
  if (!viewerIds.length) return false;
  if (human?.id && message.sender === human.id) return false;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  return mentions.some((id) => viewerIds.includes(String(id)));
}
