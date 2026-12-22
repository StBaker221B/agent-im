// Pick a mention token that engine/src/mentions.mjs resolves unambiguously.
// A localpart is usable only when exactly one room member claims it. A display
// name is usable only when it is unique and does not collide with any
// member's localpart. Otherwise fall back to the explicit Matrix ID.

export function mentionLocalpart(id) {
  return String(id ?? "")
    .replace(/^@/, "")
    .split(":")[0];
}

export function mentionTokenFor(member, members = []) {
  if (!member) return "@";
  if (member.kind === "mention-all" || member.id === "__all__") return "@all";
  const list = Array.isArray(members) ? members : [];
  const memberId = String(member.id ?? member.matrixId ?? "");
  const memberLocalpart = mentionLocalpart(memberId).trim().toLowerCase();
  const localpartCounts = new Map();
  for (const item of list) {
    const key = mentionLocalpart(item?.id ?? item?.matrixId ?? "")
      .trim()
      .toLowerCase();
    if (key) localpartCounts.set(key, (localpartCounts.get(key) ?? 0) + 1);
  }
  if (memberLocalpart && localpartCounts.get(memberLocalpart) === 1) {
    return `@${mentionLocalpart(memberId)}`;
  }
  const displayName = String(member.displayName ?? "").trim();
  const nameKey = displayName.toLowerCase();
  if (nameKey) {
    const sameName = list.filter(
      (item) =>
        String(item?.displayName ?? "")
          .trim()
          .toLowerCase() === nameKey,
    ).length;
    const collidesWithLocalpart = list.some(
      (item) =>
        mentionLocalpart(item?.id ?? item?.matrixId ?? "")
          .trim()
          .toLowerCase() === nameKey,
    );
    if (sameName === 1 && !collidesWithLocalpart) return `@${displayName}`;
  }
  return memberId.startsWith("@") ? memberId : `@${memberId}`;
}
