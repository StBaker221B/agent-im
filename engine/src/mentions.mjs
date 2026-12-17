// Mention alias resolution shared by the control plane and gateway.
//
// `@username` (the Matrix localpart) is the unique handle for a member and
// always wins. Display names and agent role aliases are accepted only when
// exactly one room/engine member claims them (case-insensitive); duplicate
// display names are dropped rather than silently pinging whichever member
// happened to be listed first. Explicit `@localpart:server` IDs always work.

export function escapeRegex(text) {
  return String(text ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a case-folded alias -> memberId map for a set of members.
 * Callbacks:
 *   localpartOf(id)   -> unique localpart (e.g. "alice")
 *   displayNameOf(id) -> display name (may duplicate)
 *   agentOf(id)       -> agent-like object with optional role/roles, or null
 */
export function resolveMentionAliases(members, { localpartOf, displayNameOf, agentOf = () => null } = {}) {
  const list = [...new Set(members ?? [])];
  const localparts = new Map();
  for (const id of list) {
    const lp = String(localpartOf?.(id) ?? "")
      .trim()
      .toLowerCase();
    if (lp && !localparts.has(lp)) localparts.set(lp, id);
  }
  const claims = new Map();
  const addClaim = (alias, id) => {
    const key = String(alias ?? "")
      .trim()
      .toLowerCase();
    if (!key || localparts.has(key)) return;
    let set = claims.get(key);
    if (!set) {
      set = new Set();
      claims.set(key, set);
    }
    set.add(id);
  };
  for (const id of list) {
    addClaim(displayNameOf?.(id), id);
    const agent = agentOf?.(id);
    for (const alias of [agent?.role, ...(agent?.roles ?? [])].filter(Boolean)) addClaim(alias, id);
  }
  const byAlias = new Map(localparts);
  for (const [alias, ids] of claims) {
    if (ids.size === 1) byAlias.set(alias, [...ids][0]);
  }
  return byAlias;
}

/**
 * Extract mentioned member IDs from message text.
 * Options: `includeAll` (@all -> all members), `allowMember(id)` filter for
 * @all and explicit IDs, `excludeId` to omit a sender/self id,
 * `explicitIdAllowed(id)` (defaults to membership check).
 */
export function parseMentionIds(
  text,
  members,
  { localpartOf, displayNameOf, agentOf = () => null, includeAll = false, excludeId = null } = {},
) {
  const list = [...new Set(members ?? [])];
  const memberSet = new Set(list);
  const out = [];
  const add = (id) => {
    if (!id || id === excludeId || !memberSet.has(id) || out.includes(id)) return;
    out.push(id);
  };
  const raw = String(text ?? "");
  if (includeAll && /@all\b/i.test(raw)) {
    const agent = agentOf;
    for (const id of list) {
      const info = agent?.(id);
      if (!info || info.status !== "deleted") add(id);
    }
  }
  const byAlias = resolveMentionAliases(list, { localpartOf, displayNameOf, agentOf });
  const aliases = [...byAlias.keys()]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex);
  if (aliases.length) {
    const re = new RegExp(`@(${aliases.join("|")})(?![\\p{L}\\p{N}._=-])`, "giu");
    for (const m of raw.matchAll(re)) add(byAlias.get(m[1].toLowerCase()));
  }
  // Explicit Matrix IDs remain accepted even if no alias was indexed.
  for (const m of raw.matchAll(/@([\p{L}\p{N}._=-]+):([A-Za-z0-9.-]+)/gu)) {
    add(`@${m[1]}:${m[2]}`);
  }
  return out;
}
