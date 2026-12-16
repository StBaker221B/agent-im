// Pure decisions for audited read-only room Oversight (ADM-03).
//
// server.mjs owns the Matrix reader client and the audit write; these helpers
// only decide whether the room is in scope, normalize paging inputs and shape
// audit payloads. They never read message content, and no payload here carries
// a Matrix access token.
//
// Principles: admin/auditor is not a member, cannot send, and receives no
// notifications or unread. Opening the view is the audited action. DMs stay
// metadata-only; break-glass is out of scope for this version.

export const OVERSIGHT_DEFAULT_LIMIT = 50;
export const OVERSIGHT_MAX_LIMIT = 100;

/** Page size for one Oversight read: 1..100, default 50. */
export function oversightLimit(value) {
  if (value == null) return OVERSIGHT_DEFAULT_LIMIT;
  const text = String(value).trim();
  if (!text) return OVERSIGHT_DEFAULT_LIMIT;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return OVERSIGHT_DEFAULT_LIMIT;
  return Math.min(OVERSIGHT_MAX_LIMIT, Math.max(1, Math.trunc(parsed)));
}

/** Matrix pagination cursor for older messages; empty means the first page. */
export function oversightBefore(value) {
  if (value == null) return null;
  const cursor = String(value).trim();
  return cursor || null;
}

/**
 * Oversight is limited to group rooms that still have a non-deleted agent
 * member. Human-human DMs stay metadata-only, and human-only groups have no
 * agent participation to audit.
 */
export function oversightScope(room, agentOf) {
  if (!room) return { allowed: false, reason: "room_not_found" };
  if (room.kind !== "group") return { allowed: false, reason: "dm_metadata_only" };
  const members = Array.isArray(room.memberIds) ? room.memberIds : [];
  const hasAgent = members.some((id) => {
    const agent = typeof agentOf === "function" ? agentOf(id) : null;
    return Boolean(agent) && agent.status !== "deleted";
  });
  if (!hasAgent) return { allowed: false, reason: "no_agent_participant" };
  return { allowed: true, reason: null };
}

/**
 * Per-viewer "clear history" watermark. Ordinary chat hides messages older
 * than the viewer's own clearedAt; Oversight is an audit view, so the route
 * passes ignoreRoomPrefs to keep the full history regardless of which
 * member's token was selected as the reader.
 */
export function clearedAtFor({ viewer, roomPref = null, ignoreRoomPrefs = false } = {}) {
  if (ignoreRoomPrefs) return 0;
  const viewerId = viewer?.matrixId ?? viewer?.id ?? null;
  if (!viewerId) return 0;
  return Number(roomPref?.clearedAt ?? 0) || 0;
}

/**
 * Cursor for "load older". Return a next cursor only when Matrix produced
 * one, it differs from the cursor just requested, and the raw page actually
 * contained events. Matrix may repeat `end` at the oldest edge, and a page
 * whose events are all filtered out must not make the UI re-request the same
 * cursor forever.
 */
export function oversightNextCursor({ pageEnd = null, before = null, rawCount = 0 } = {}) {
  const cursor = oversightBefore(pageEnd);
  if (!cursor) return null;
  if (cursor === oversightBefore(before)) return null;
  if (!Number.isFinite(Number(rawCount)) || Number(rawCount) <= 0) return null;
  return cursor;
}

function countOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * Visible-aware page metadata. `rawCount` counts all Matrix events on the
 * page; `visibleCount` counts main-thread messages actually rendered;
 * `threadCount` counts thread replies that the Oversight view leaves out.
 * No content crosses this boundary, only counts.
 */
export function oversightPageMeta({ rawCount = 0, visibleCount = 0, threadCount = 0 } = {}) {
  const threads = countOf(threadCount);
  return {
    rawCount: countOf(rawCount),
    visibleCount: countOf(visibleCount),
    threadCount: threads,
    hasThreads: threads > 0,
  };
}

function scopeLabel(scope) {
  if (typeof scope === "string" && scope) return scope;
  if (scope?.allowed) return "agent_group";
  return scope?.reason ?? "unknown";
}

/**
 * Audit entry for a successful Oversight open. `source` records which
 * member identity was used (self/owner/service). `before` is the Matrix
 * pagination cursor (not an access token), kept so auditors can tell which
 * page was opened; credentials are never logged.
 */
export function oversightAuditEvent({ actorId, roomId, limit, before = null, source = null, scope } = {}) {
  return {
    kind: "admin_room_messages_view",
    by: actorId ?? "local",
    roomId: roomId ?? null,
    source: source ?? null,
    scope: scopeLabel(scope),
    limit: oversightLimit(limit),
    before: oversightBefore(before),
  };
}
