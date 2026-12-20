import test from "node:test";
import assert from "node:assert/strict";
import { filterRooms, roomTitle } from "../../web/src/room-filter.mjs";
import { clampRoomMenuPosition, isRoomMenuKey } from "../../web/src/room-menu.mjs";
import { sidebarGroups } from "../../web/src/sidebar-nav.mjs";
import { buildPaletteItems } from "../../web/src/command-palette-model.mjs";

const rooms = [
  { id: "r1", kind: "group", name: "General", members: [{ name: "alice", displayName: "Alice" }] },
  {
    id: "r2",
    kind: "dm",
    name: "dm-x",
    hidden: true,
    members: [{ kind: "agent", name: "helper", displayName: "Helper Bot" }],
    lastMessage: { text: "needle in hidden" },
  },
];

test("room filter hides hidden rooms until showHidden, but searches them with a query", () => {
  assert.deepEqual(
    filterRooms(rooms, "").map((room) => room.id),
    ["r1"],
  );
  assert.deepEqual(
    filterRooms(rooms, "", { showHidden: true }).map((room) => room.id),
    ["r1", "r2"],
  );
  assert.deepEqual(
    filterRooms(rooms, "needle").map((room) => room.id),
    ["r2"],
  );
  assert.deepEqual(
    filterRooms(rooms, "alice").map((room) => room.id),
    ["r1"],
  );
  assert.equal(roomTitle(rooms[1]), "Helper Bot");
});

test("sidebar groups keep contacts/agents/org and gate management items to admins", () => {
  const admin = sidebarGroups({
    isAdmin: true,
    canOrg: true,
    agentCount: 3,
    alertCount: 2,
    mentionCount: 1,
  });
  assert.deepEqual(
    admin.map((group) => group.id),
    ["work", "collab", "admin"],
  );
  const collab = admin.find((group) => group.id === "collab");
  assert.deepEqual(
    collab.items.map((item) => item.id),
    ["agents", "contacts", "org"],
  );
  assert.equal(collab.items[0].count, 3);
  const work = admin.find((group) => group.id === "work");
  assert.deepEqual(
    work.items.map((item) => item.id),
    ["workbench", "alerts"],
  );
  assert.equal(work.items.find((item) => item.id === "alerts").count, 3);
  assert.deepEqual(
    admin.find((group) => group.id === "admin").items.map((item) => item.id),
    ["admin-rooms", "activity"],
  );

  const member = sidebarGroups({ isAdmin: false, canOrg: false });
  assert.deepEqual(
    member.map((group) => group.id),
    ["work", "collab"],
  );
  assert.deepEqual(
    member.find((group) => group.id === "collab").items.map((item) => item.id),
    ["agents", "contacts"],
  );
});

test("command palette puts message search first for a query and filters rooms and commands", () => {
  const commands = [
    { id: "workbench", label: "工作台", hint: "工作台 / 任务", icon: "tasks" },
    { id: "activity", label: "活动与审计", hint: "审计", icon: "activity" },
    { id: "settings", label: "设置", hint: "系统设置", icon: "settings" },
  ];
  const queried = buildPaletteItems({ rooms, commands, query: "needle" });
  assert.equal(queried[0].kind, "search");
  assert.equal(queried[0].query, "needle");
  assert.equal(queried[1].kind, "room");
  assert.equal(queried[1].id, "r2");
  assert.equal(queried[1].hint.includes("已隐藏"), true);

  const commandOnly = buildPaletteItems({ rooms, commands, query: "审计" });
  assert.equal(commandOnly[0].kind, "search");
  assert.equal(
    commandOnly.some((item) => item.kind === "command" && item.id === "activity"),
    true,
  );

  const empty = buildPaletteItems({ rooms, commands, query: "" });
  assert.equal(empty[0].kind, "command");
  assert.equal(
    empty.some((item) => item.kind === "search"),
    false,
  );
  assert.equal(
    empty.some((item) => item.kind === "room" && item.id === "r2"),
    true,
  );
});

test("room menu clamps at pointer inside the viewport and accepts both keyboard shortcuts", () => {
  assert.deepEqual(
    clampRoomMenuPosition({
      x: 120,
      y: 160,
      width: 190,
      height: 240,
      viewportWidth: 1280,
      viewportHeight: 900,
    }),
    { x: 120, y: 160 },
  );
  assert.deepEqual(
    clampRoomMenuPosition({
      x: 1270,
      y: 890,
      width: 190,
      height: 240,
      viewportWidth: 1280,
      viewportHeight: 900,
    }),
    { x: 1082, y: 652 },
  );
  assert.deepEqual(
    clampRoomMenuPosition({
      x: -20,
      y: -10,
      width: 190,
      height: 240,
      viewportWidth: 390,
      viewportHeight: 844,
    }),
    { x: 8, y: 8 },
  );
  assert.equal(isRoomMenuKey({ key: "ContextMenu", shiftKey: false }), true);
  assert.equal(isRoomMenuKey({ key: "F10", shiftKey: true }), true);
  assert.equal(isRoomMenuKey({ key: "F10", shiftKey: false }), false);
  assert.equal(isRoomMenuKey({ key: "Enter", shiftKey: false }), false);
});
