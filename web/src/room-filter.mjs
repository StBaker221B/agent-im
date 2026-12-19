// Shared room search/filter logic used by the sidebar local filter (G2) and the
// ⌘K command palette (G3) so both search the same fields with the same rules.

export function roomTitle(room) {
  if (!room) return "";
  if (room.kind !== "dm") return room.name;
  const peer = room.members?.find((m) => m.kind === "agent");
  return peer?.displayName || room.name;
}

/**
 * Filter rooms by a local query.
 * - No query: hidden rooms are returned only when showHidden is true.
 * - Non-empty query: matches title/preview/sender/member names; hidden rooms
 *   remain searchable so an old conversation can be found by name.
 */
export function filterRooms(rooms, query, { showHidden = false } = {}) {
  const list = Array.isArray(rooms) ? rooms : [];
  const needle = String(query ?? "")
    .trim()
    .toLowerCase();
  const visible = list.filter((room) => needle || showHidden || !room.hidden);
  if (!needle) return visible;
  return visible.filter((room) =>
    [
      roomTitle(room),
      room.lastMessage?.text ?? "",
      room.lastMessage?.displayName ?? "",
      ...(room.members ?? []).flatMap((member) => [member.name, member.displayName]),
    ]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
}
