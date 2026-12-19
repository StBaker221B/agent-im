import { filterRooms, roomTitle } from "./room-filter.mjs";

/**
 * Build the ordered result list for the ⌘K palette. With a query, the first
 * item is always "search messages" so Enter goes to SearchView (S1); rooms and
 * commands follow. With an empty query, quick commands come first.
 */
export function buildPaletteItems({ rooms = [], commands = [], query = "" } = {}) {
  const q = String(query ?? "").trim();
  const needle = q.toLowerCase();
  const items = [];
  const roomItems = filterRooms(rooms, q, { showHidden: true })
    .slice(0, 8)
    .map((room) => ({
      key: `room:${room.id}`,
      kind: "room",
      id: room.id,
      label: roomTitle(room),
      hint: `${room.kind === "dm" ? "私聊" : "群聊"}${room.hidden ? " · 已隐藏" : ""}`,
      icon: room.kind === "dm" ? "agent" : "users",
    }));
  const commandItems = commands
    .filter(
      (command) =>
        !needle ||
        `${command.label} ${command.hint ?? ""} ${(command.keywords ?? []).join(" ")}`
          .toLowerCase()
          .includes(needle),
    )
    .slice(0, 10)
    .map((command) => ({
      key: `cmd:${command.id}`,
      kind: "command",
      id: command.id,
      label: command.label,
      hint: command.hint ?? "",
      icon: command.icon ?? "settings",
      run: command.run,
    }));
  if (q) {
    items.push({
      key: "search-messages",
      kind: "search",
      label: `搜索消息「${q}」`,
      hint: "进入搜索结果（按房间分组）",
      icon: "search",
      query: q,
    });
    items.push(...roomItems, ...commandItems);
  } else {
    items.push(...commandItems, ...roomItems);
  }
  return items;
}
