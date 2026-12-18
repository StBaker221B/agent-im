// 提到我 list: default to unread-only so read mentions clear automatically.
export function selectMentions(mentions, { includeRead = false } = {}) {
  const list = Array.isArray(mentions) ? mentions : [];
  return includeRead ? list : list.filter((item) => item?.unread);
}
