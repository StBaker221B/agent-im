// Pick mention tokens that engine/src/mentions.mjs resolves unambiguously.
// A localpart is usable only when exactly one room member claims it and it is
// not the reserved `all` broadcast. A display name is usable only when it is
// unique, is not `all`, and does not collide with any localpart or with
// another member's display-name/role alias. Otherwise fall back to the
// explicit Matrix ID.

export function mentionLocalpart(id) {
  return String(id ?? "")
    .replace(/^@/, "")
    .split(":")[0];
}

function normalize(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function triggersBroadcastAll(value) {
  // Mirror engine/src/mentions.mjs includeAll check on the emitted token.
  return /@all\b/i.test(`@${String(value ?? "").trim()}`);
}

function isPartialExplicitShape(value) {
  // `@local:server` tokens are parsed as explicit MXIDs first. Only accept a
  // colon display name when the whole token has that exact shape (the engine
  // falls back to alias lookup for an exact token); otherwise fall back to the
  // member's real MXID.
  const name = String(value ?? "").trim();
  if (!name.includes(":")) return false;
  return !/^[\p{L}\p{N}._=-]+:[A-Za-z0-9.-]+$/u.test(name);
}

function claimKeys(member) {
  const keys = new Set();
  const add = (value) => {
    const key = normalize(value);
    if (key) keys.add(key);
  };
  add(member?.displayName);
  add(member?.role);
  if (Array.isArray(member?.roles)) {
    for (const role of member.roles) add(role);
  }
  return keys;
}

export function mentionHighlightNames(members = []) {
  const list = Array.isArray(members) ? members : [];
  const names = new Set();
  const add = (value) => {
    const name = String(value ?? "").trim();
    if (name) names.add(name);
  };
  for (const member of list) {
    const id = String(member?.id ?? member?.matrixId ?? "");
    add(member?.name);
    add(member?.displayName);
    if (member?.role && member.role !== "generic") add(member.role);
    if (Array.isArray(member?.roles)) {
      for (const role of member.roles) if (role && role !== "generic") add(role);
    }
    add(mentionLocalpart(id));
    add(id.replace(/^@/, ""));
  }
  return [...names];
}

export function mentionTokenFor(member, members = []) {
  if (!member) return "@";
  if (member.kind === "mention-all" || member.id === "__all__") return "@all";
  const list = Array.isArray(members) ? members : [];
  const memberId = String(member.id ?? member.matrixId ?? "");
  const memberLocalpart = normalize(mentionLocalpart(memberId));
  const localpartCounts = new Map();
  const localparts = new Set();
  for (const item of list) {
    const key = normalize(mentionLocalpart(item?.id ?? item?.matrixId ?? ""));
    if (!key) continue;
    localparts.add(key);
    localpartCounts.set(key, (localpartCounts.get(key) ?? 0) + 1);
  }
  // `@all` is reserved for the broadcast candidate; never emit it for a
  // real member whose localpart happens to be `all`.
  if (
    memberLocalpart &&
    !triggersBroadcastAll(memberLocalpart) &&
    localpartCounts.get(memberLocalpart) === 1
  ) {
    return `@${mentionLocalpart(memberId)}`;
  }
  const displayName = String(member.displayName ?? "").trim();
  const nameKey = normalize(displayName);
  if (
    nameKey &&
    !triggersBroadcastAll(displayName) &&
    !isPartialExplicitShape(displayName) &&
    !localparts.has(nameKey)
  ) {
    const targetId = String(member.id ?? member.matrixId ?? "");
    const otherClaims = list.some((item) => {
      const id = String(item?.id ?? item?.matrixId ?? "");
      return id !== targetId && claimKeys(item).has(nameKey);
    });
    if (!otherClaims) return `@${displayName}`;
  }
  return memberId.startsWith("@") ? memberId : `@${memberId}`;
}
