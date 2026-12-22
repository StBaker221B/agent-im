// Mention alias resolution shared by the control plane and gateway.
//
// `@username` (the Matrix localpart) is the handle for a member and wins when
// exactly one member claims it. Duplicate localparts (for example, two humans
// from different homeservers both named `admin`) are ambiguous and are dropped
// instead of resolving by member order. Display names and agent role aliases
// are accepted only when exactly one room/engine member claims them
// (case-insensitive) and the alias does not collide with any member's
// localpart. Explicit `@localpart:server` IDs always work and are matched
// separately from bare `@alias` tokens.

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
  const localpartOwners = new Map();
  for (const id of list) {
    const lp = String(localpartOf?.(id) ?? "")
      .trim()
      .toLowerCase();
    if (!lp) continue;
    let owners = localpartOwners.get(lp);
    if (!owners) {
      owners = new Set();
      localpartOwners.set(lp, owners);
    }
    owners.add(id);
  }
  const localparts = new Map();
  for (const [lp, owners] of localpartOwners) {
    if (owners.size === 1) localparts.set(lp, [...owners][0]);
  }
  const claims = new Map();
  const addClaim = (alias, id) => {
    const key = String(alias ?? "")
      .trim()
      .toLowerCase();
    if (!key || localpartOwners.has(key)) return;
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
  const explicitIds = [];
  // Mask explicit Matrix IDs before alias matching so `@admin` inside
  // `@admin:other.host` cannot also resolve to some bare `admin` alias.
  const withoutExplicitIds = raw.replace(/@([\p{L}\p{N}._=-]+):([A-Za-z0-9.-]+)/gu, (match) => {
    explicitIds.push(match);
    return " ".repeat(match.length);
  });
  if (includeAll && /@all\b/i.test(withoutExplicitIds)) {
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
    for (const m of withoutExplicitIds.matchAll(re)) add(byAlias.get(m[1].toLowerCase()));
  }
  // Explicit Matrix IDs resolve to that member. If no member has that ID, the
  // same token may still be a unique display-name/role alias (for example a
  // display name that contains ":"); do not leak its prefix to a bare alias.
  for (const id of explicitIds) {
    if (memberSet.has(id)) {
      add(id);
      continue;
    }
    const aliasTarget = byAlias.get(id.slice(1).toLowerCase());
    if (aliasTarget) add(aliasTarget);
  }
  return out;
}
