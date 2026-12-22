import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PANEL_BREAKPOINTS,
  PANEL_DEFAULTS,
  PANEL_STORAGE_KEY,
  PANEL_TYPES,
  clampPanelWidth,
  closePanelTab,
  collapsePanel,
  createDragWidthScheduler,
  effectiveMaxWidth,
  effectivePanelWidth,
  emptyPanelState,
  expandPanel,
  isPreviewableKind,
  loadPanelWidth,
  openPanelTab,
  panelLayoutMode,
  attachmentFromMessage,
  resolvePreviewKind,
  savePanelWidth,
  selectPanelTab,
  stepPanelWidth,
} from "../../web/src/lib/right-panel.mjs";
import {
  agentToolDetail,
  agentToolLabel,
  countWorkingAgents,
  deriveAgentOverview,
} from "../../web/src/lib/room-activity.mjs";

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    dump: () => Object.fromEntries(map),
  };
}

test("constants and empty panel state", () => {
  assert.deepEqual(PANEL_TYPES, ["thread", "activity", "message", "file", "search"]);
  assert.deepEqual(PANEL_DEFAULTS, { width: 380, minWidth: 320, maxWidth: 560 });
  assert.equal(PANEL_STORAGE_KEY, "agentim.rightPanel.width");
  assert.deepEqual(PANEL_BREAKPOINTS, { docked: 1120, sheet: 860 });
  assert.deepEqual(emptyPanelState(), { open: false, tabs: [], activeTabId: null });
});

test("T-TP-07 openPanelTab appends single-instance tabs and replaces payload in place", () => {
  let state = emptyPanelState();
  state = openPanelTab(state, "thread", { rootMessageId: "$a" });
  assert.equal(state.open, true);
  assert.equal(state.activeTabId, "thread");
  assert.deepEqual(state.tabs, [{ type: "thread", payload: { rootMessageId: "$a" } }]);

  state = openPanelTab(state, "search", { focus: true });
  assert.deepEqual(
    state.tabs.map((tab) => tab.type),
    ["thread", "search"],
  );
  assert.equal(state.activeTabId, "search");

  // Re-opening a type replaces payload, keeps order and activates it.
  state = openPanelTab(state, "thread", { rootMessageId: "$b", rootSnapshot: { id: "$b" } });
  assert.deepEqual(
    state.tabs.map((tab) => tab.type),
    ["thread", "search"],
  );
  assert.deepEqual(state.tabs.find((tab) => tab.type === "thread").payload, {
    rootMessageId: "$b",
    rootSnapshot: { id: "$b" },
  });
  assert.equal(state.activeTabId, "thread");

  // Unknown types and malformed payloads do not corrupt state.
  assert.deepEqual(openPanelTab(state, "bogus", {}), state);
  const withDefault = openPanelTab(emptyPanelState(), "activity", null);
  assert.deepEqual(withDefault.tabs[0].payload, {});
});

test("closePanelTab selects right neighbor then left neighbor; closes panel on last tab", () => {
  let state = openPanelTab(emptyPanelState(), "thread", { rootMessageId: "$a" });
  state = openPanelTab(state, "activity", {});
  state = openPanelTab(state, "search", {});
  // [thread, activity, search], active search -> close search -> left neighbor activity.
  let closed = closePanelTab(state, "search");
  assert.deepEqual(
    closed.tabs.map((tab) => tab.type),
    ["thread", "activity"],
  );
  assert.equal(closed.activeTabId, "activity");
  assert.equal(closed.open, true);

  // Close activity (active) -> right neighbor absent -> left neighbor thread.
  closed = closePanelTab(closed, "activity");
  assert.equal(closed.activeTabId, "thread");
  assert.equal(closed.open, true);

  // Close a non-active tab without changing the active tab.
  const second = openPanelTab(closed, "activity", {});
  const inactiveClosed = closePanelTab(second, "activity");
  assert.equal(inactiveClosed.activeTabId, "thread");
  assert.deepEqual(
    inactiveClosed.tabs.map((tab) => tab.type),
    ["thread"],
  );

  // Last tab closes the panel to empty state.
  const empty = closePanelTab(inactiveClosed, "thread");
  assert.deepEqual(empty, emptyPanelState());
  assert.deepEqual(closePanelTab(empty, "thread"), emptyPanelState());
});

test("selectPanelTab, collapsePanel and expandPanel preserve invariants", () => {
  let state = emptyPanelState();
  assert.deepEqual(expandPanel(state), state, "no tabs -> cannot expand");
  state = openPanelTab(state, "thread", { rootMessageId: "$a" });
  state = openPanelTab(state, "activity", {});
  const selected = selectPanelTab(state, "thread");
  assert.equal(selected.activeTabId, "thread");
  assert.equal(selected.open, true);
  assert.deepEqual(selectPanelTab(state, "bogus"), state);
  assert.deepEqual(selectPanelTab(state, "file"), state);

  const collapsed = collapsePanel(state);
  assert.equal(collapsed.open, false);
  assert.deepEqual(
    collapsed.tabs.map((tab) => tab.type),
    ["thread", "activity"],
  );
  assert.equal(collapsed.activeTabId, state.activeTabId);
  // select does not change open.
  const selectedCollapsed = selectPanelTab(collapsed, "thread");
  assert.equal(selectedCollapsed.open, false);
  assert.equal(selectedCollapsed.activeTabId, "thread");
  // expand restores open and keeps active tab.
  const expanded = expandPanel(selectedCollapsed);
  assert.equal(expanded.open, true);
  assert.equal(expanded.activeTabId, "thread");
  assert.deepEqual(
    expanded.tabs.map((tab) => tab.type),
    ["thread", "activity"],
  );
});

test("T-TP-04 width clamping, persistence and storage failures", () => {
  assert.equal(clampPanelWidth(380), 380);
  assert.equal(clampPanelWidth(320), 320);
  assert.equal(clampPanelWidth(560), 560);
  assert.equal(clampPanelWidth(100), 320);
  assert.equal(clampPanelWidth(9999), 560);
  assert.equal(clampPanelWidth(-1), 320);
  assert.equal(clampPanelWidth("380"), 380);
  assert.equal(clampPanelWidth("abc"), 380);
  assert.equal(clampPanelWidth(null), 380);
  assert.equal(clampPanelWidth(undefined), 380);
  assert.equal(clampPanelWidth(NaN, { fallback: 400 }), 400);

  assert.equal(loadPanelWidth(fakeStorage()), 380);
  assert.equal(loadPanelWidth(fakeStorage({ [PANEL_STORAGE_KEY]: "" })), 380);
  assert.equal(loadPanelWidth(fakeStorage({ [PANEL_STORAGE_KEY]: "   " })), 380);
  assert.equal(loadPanelWidth(fakeStorage({ [PANEL_STORAGE_KEY]: "abc" })), 380);
  assert.equal(loadPanelWidth(fakeStorage({ [PANEL_STORAGE_KEY]: "-1" })), 320);
  assert.equal(loadPanelWidth(fakeStorage({ [PANEL_STORAGE_KEY]: "9999" })), 560);
  assert.equal(loadPanelWidth(fakeStorage({ [PANEL_STORAGE_KEY]: "440" })), 440);
  const throwing = {
    getItem() {
      throw new Error("storage blocked");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.equal(loadPanelWidth(throwing), 380);
  assert.equal(savePanelWidth(420, throwing), 420);

  const storage = fakeStorage();
  assert.equal(savePanelWidth(420.4, storage), 420);
  assert.equal(storage.dump()[PANEL_STORAGE_KEY], "420");
  assert.equal(loadPanelWidth(storage), 420);
  assert.equal(savePanelWidth(9999, storage), 560);
  assert.equal(storage.dump()[PANEL_STORAGE_KEY], "560");
  assert.equal(savePanelWidth(10, storage), 320);
  assert.equal(storage.dump()[PANEL_STORAGE_KEY], "320");
});

test("T-TP-02/03/35 effectiveMaxWidth, effectivePanelWidth and stepPanelWidth boundaries", () => {
  assert.equal(effectiveMaxWidth(1120), 406);
  assert.equal(effectiveMaxWidth(1119), 405);
  assert.equal(effectiveMaxWidth(1100), 386);
  assert.equal(effectiveMaxWidth(1273), 559);
  assert.equal(effectiveMaxWidth(1274), 560);
  assert.equal(effectiveMaxWidth(1600), 560);
  assert.equal(effectiveMaxWidth(861), 320);
  assert.equal(effectiveMaxWidth(860), 320);
  assert.equal(effectiveMaxWidth(800, { sidebarWidth: 300, minChatWidth: 360 }), 320);
  assert.equal(effectiveMaxWidth(1300, { sidebarWidth: 300, minChatWidth: 360, resizerWidth: 10 }), 560);

  assert.equal(effectivePanelWidth(380, 1120), 380);
  assert.equal(effectivePanelWidth(560, 1120), 406);
  assert.equal(effectivePanelWidth(9999, 1120), 406);
  assert.equal(effectivePanelWidth(560, 1274), 560);
  assert.equal(effectivePanelWidth(380, 1600), 380);
  assert.equal(effectivePanelWidth(380, 1119), 380);
  assert.equal(effectivePanelWidth(410, 1119), 405);
  assert.equal(effectivePanelWidth("abc", 1120), 380);
  assert.equal(effectivePanelWidth(100, 1120), 320);

  assert.equal(stepPanelWidth(380, 16, 1120), 396);
  assert.equal(stepPanelWidth(380, 48, 1120), 406);
  assert.equal(stepPanelWidth(400, 16, 1120), 406);
  assert.equal(stepPanelWidth(380, -100, 1120), 320);
  assert.equal(stepPanelWidth(380, 16, 1274), 396);
  assert.equal(stepPanelWidth(540, 48, 1274), 560);
  assert.equal(stepPanelWidth(380, 200, 1274), 560);
  assert.equal(stepPanelWidth(380, 200, 1600), 560);
  // Home / End semantics used by the resizer.
  assert.equal(stepPanelWidth(320, 0, 1120), 320);
  assert.equal(effectiveMaxWidth(1120), 406);
  assert.equal(stepPanelWidth(380, 0, 1274), 380);
});

test("panelLayoutMode covers 1119/1120, 1100 and 861/860 boundaries", () => {
  assert.equal(panelLayoutMode(1280), "docked");
  assert.equal(panelLayoutMode(1120), "docked");
  assert.equal(panelLayoutMode(1119), "overlay");
  assert.equal(panelLayoutMode(1100), "overlay");
  assert.equal(panelLayoutMode(861), "overlay");
  assert.equal(panelLayoutMode(860), "sheet");
  assert.equal(panelLayoutMode(390), "sheet");
  assert.equal(panelLayoutMode(NaN), "docked");
});

test("resolvePreviewKind covers html/svg/pdf/size/text/download-only table", () => {
  // blocked (never inline)
  for (const input of [
    { mimetype: "text/html", name: "a.txt", size: 10 },
    { mimetype: "application/xhtml+xml", name: "a.html", size: 10 },
    { mimetype: "image/svg+xml", name: "a.svg", size: 10 },
    { mimetype: "text/plain", name: "page.HTML", size: 10 },
    { mimetype: "", name: "note.htm", size: 10 },
    { mimetype: "", name: "vector.svg", size: 10 },
    { mimetype: "text/plain", name: "doc.xhtml", size: 10 },
  ]) {
    assert.equal(resolvePreviewKind(input), "blocked", JSON.stringify(input));
  }
  // pdf
  assert.equal(resolvePreviewKind({ mimetype: "application/pdf", name: "report", size: 9_000_000 }), "pdf");
  assert.equal(resolvePreviewKind({ mimetype: "", name: "Report.PDF", size: null }), "pdf");
  // oversize text => download-only
  assert.equal(
    resolvePreviewKind({ mimetype: "text/plain", name: "big.txt", size: 512 * 1024 + 1 }),
    "download-only",
  );
  // text (size at limit or unknown)
  for (const input of [
    { mimetype: "text/plain", name: "a.txt", size: 512 * 1024 },
    { mimetype: "text/markdown", name: "readme", size: null },
    { mimetype: "application/json", name: "data", size: 100 },
    { mimetype: "application/xml", name: "x", size: 100 },
    { mimetype: "application/yaml", name: "y", size: 100 },
    { mimetype: "", name: "README.md", size: 10 },
    { mimetype: "", name: "log.txt", size: 10 },
    { mimetype: "", name: "data.csv", size: 10 },
    { mimetype: "application/octet-stream", name: "script.mjs", size: 10 },
    { mimetype: "", name: "query.sql", size: 10 },
    { mimetype: "", name: "config.toml", size: 10 },
  ]) {
    assert.equal(resolvePreviewKind(input), "text", JSON.stringify(input));
  }
  // download-only binary / unknown
  for (const input of [
    { mimetype: "application/octet-stream", name: "blob.bin", size: 10 },
    { mimetype: "image/png", name: "pic.png", size: 10 },
    { mimetype: "", name: "no-extension", size: 10 },
    { mimetype: "", name: "", size: 10 },
  ]) {
    assert.equal(resolvePreviewKind(input), "download-only", JSON.stringify(input));
  }
  assert.equal(
    resolvePreviewKind({ mimetype: "text/plain", name: "x", size: 11, maxTextBytes: 10 }),
    "download-only",
  );
  assert.equal(isPreviewableKind("text"), true);
  assert.equal(isPreviewableKind("pdf"), true);
  assert.equal(isPreviewableKind("blocked"), false);
  assert.equal(isPreviewableKind("download-only"), false);
});

test("T-TP-36 drag width scheduler coalesces pointer moves to one apply per animation frame", () => {
  const frames = new Map();
  let nextFrame = 1;
  const applied = [];
  const scheduler = createDragWidthScheduler({
    apply: (width) => applied.push(width),
    scheduleFrame: (callback) => {
      const id = nextFrame;
      nextFrame += 1;
      frames.set(id, callback);
      return id;
    },
    cancelFrame: (id) => frames.delete(id),
  });

  scheduler.schedule(390);
  scheduler.schedule(400);
  scheduler.schedule(410);
  assert.equal(frames.size, 1, "multiple pointermoves share one frame callback");
  assert.deepEqual(applied, [], "no DOM/render work before the frame runs");
  assert.equal(scheduler.pending(), 410);
  const [[frameId, frameCallback]] = [...frames.entries()];
  frames.delete(frameId);
  frameCallback();
  assert.deepEqual(applied, [410]);

  scheduler.schedule(420);
  scheduler.schedule(430);
  scheduler.flush();
  assert.deepEqual(applied, [410, 430], "flush applies only the latest pending width");
  assert.equal(frames.size, 0);
  assert.equal(scheduler.pending(), null);
  scheduler.flush();
  assert.deepEqual(applied, [410, 430], "repeat flush is a no-op");

  scheduler.schedule(440);
  scheduler.cancel();
  assert.equal(frames.size, 0);
  assert.equal(scheduler.pending(), null);
  scheduler.flush();
  assert.deepEqual(applied, [410, 430]);

  scheduler.schedule(450);
  scheduler.dispose();
  scheduler.schedule(460);
  assert.equal(frames.size, 0);
  assert.deepEqual(applied, [410, 430], "disposed scheduler drops pending and later schedules");

  const immediate = [];
  const fallback = createDragWidthScheduler({
    apply: (width) => immediate.push(width),
    scheduleFrame: () => null,
    cancelFrame: () => {},
  });
  fallback.schedule(470);
  assert.deepEqual(immediate, [470], "environment without rAF still applies synchronously");
});

test("T-TP-33 mobile sheet controls have a 44px touch-target fallback", () => {
  const css = readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");
  const marker = css.indexOf("three-pane mobile touch targets");
  assert.ok(marker >= 0, "mobile touch-target block marker present");
  const block = css.slice(marker, marker + 1600);
  assert.match(block, /\.right-panel button,[\s\S]*?min-height:\s*44px;/);
  assert.match(block, /\.right-panel \.rp-search-bar button,/);
  assert.match(block, /\.right-panel \.thread-composer button,/);
  assert.match(block, /\.right-panel \.agent-activity-stop,/);
  assert.match(
    block,
    /\.right-panel \.rp-search-bar input,[\s\S]*?\.right-panel \.thread-composer input\s*\{\s*min-height:\s*44px;/,
  );
  const threadSource = readFileSync(
    new URL("../../web/src/components/panel/ThreadPanelContent.jsx", import.meta.url),
    "utf8",
  );
  assert.match(threadSource, /new AbortController\(\)/);
  assert.match(threadSource, /signal:\s*controller\.signal/);
  assert.match(threadSource, /controller\.abort\(\)/);
});

test("T-TP-35 deriveAgentOverview matches the legacy ChatView logic", () => {
  const members = [
    { id: "@human:hs", name: "human", displayName: "Human", kind: "human" },
    { id: "@a:hs", name: "a", displayName: "Agent A", kind: "agent", avatarUrl: "a.png" },
    { id: "@b:hs", name: "b", displayName: "Agent B", kind: "agent" },
    { id: "@c:hs", name: "c", displayName: "Agent C", kind: "agent" },
  ];
  const room = { id: "!r:hs", members };
  const live = {
    a1: {
      roomId: "!r:hs",
      agentId: "@a:hs",
      active: true,
      tools: [
        { name: "Bash", input: { command: "ls" } },
        { name: "mcp_tool_call", input: { query: "x" } },
      ],
      text: "live A",
    },
    a2: {
      roomId: "!other:hs",
      agentId: "@b:hs",
      active: true,
      tools: [{ name: "Write" }],
      text: "other room",
    },
  };
  const activity = { states: { "@b:hs": "thinking", "@c:hs": "error" } };
  const messages = [
    { id: "$1", sender: "@a:hs", text: "older A", createdAt: 1 },
    { id: "$2", sender: "@b:hs", text: "B msg", createdAt: 2 },
    { id: "$3", sender: "@a:hs", text: "newest A", createdAt: 3 },
  ];
  const rows = deriveAgentOverview({ room, agentsById: new Map(), activity, live, messages });
  assert.deepEqual(
    rows.map((row) => row.member.id),
    ["@a:hs", "@b:hs", "@c:hs"],
  );
  assert.equal(rows[0].state, "working");
  assert.equal(rows[0].tool.name, "mcp_tool_call");
  assert.equal(rows[0].text, "live A");
  assert.equal(rows[0].lastMessage.id, "$3");
  assert.equal(rows[1].state, "thinking");
  assert.equal(rows[1].tool, null);
  assert.equal(rows[1].lastMessage.id, "$2");
  assert.equal(rows[1].text, "");
  assert.equal(rows[2].state, "error");
  assert.equal(rows[2].tool, null);
  assert.equal(rows[2].lastMessage, null);
  assert.equal(rows[2].text, "");
  assert.equal(countWorkingAgents(rows), 2);
  assert.equal(countWorkingAgents([]), 0);
  assert.deepEqual(deriveAgentOverview({ room: { id: "!empty:hs", members: [] } }), []);

  // Fallback state: live active -> working; otherwise idle.
  const fallback = deriveAgentOverview({
    room: { id: "!r:hs", members: [members[1], members[2]] },
    live: { a1: { roomId: "!r:hs", agentId: "@a:hs", active: true } },
    messages: [],
  });
  assert.equal(fallback[0].state, "working");
  assert.equal(fallback[1].state, "idle");
  assert.equal(agentToolLabel("command_execution"), "命令");
  assert.equal(agentToolLabel("file_change"), "写文件");
  assert.equal(agentToolLabel("mcp_tool_call"), "MCP 工具");
  assert.equal(agentToolLabel("web_search"), "搜索");
  assert.equal(agentToolLabel("tool_use"), "工具");
  assert.equal(agentToolLabel("Other"), "Other");
  assert.equal(agentToolDetail({ name: "Bash", input: { command: "echo  hi" } }), "echo hi");
  assert.equal(agentToolDetail({ name: "Read", input: { file_path: "/a/b" } }), "/a/b");
  assert.equal(agentToolDetail({ name: "X", input: { changes: [{ path: "c" }] } }), "c");
  assert.equal(agentToolDetail({ name: "X", input: { query: "q" } }), "q");
  assert.equal(agentToolDetail({ name: "X", input: { command: "a".repeat(120) } }).length, 90);
});

test("attachmentFromMessage builds preview payload from messageView", () => {
  assert.equal(attachmentFromMessage(null), null);
  assert.equal(attachmentFromMessage({ msgtype: "m.text", text: "hi" }), null);
  assert.deepEqual(
    attachmentFromMessage({
      text: "fallback",
      url: "mxc://localhost/a",
      fileInfo: { name: "notes.md", mimetype: "text/markdown", size: 123 },
    }),
    {
      url: "mxc://localhost/a",
      name: "notes.md",
      mimetype: "text/markdown",
      size: 123,
    },
  );
  assert.deepEqual(attachmentFromMessage({ text: "report.txt", url: "mxc://localhost/b" }), {
    url: "mxc://localhost/b",
    name: "report.txt",
    mimetype: "",
    size: null,
  });
});
