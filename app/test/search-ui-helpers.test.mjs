import test from "node:test";
import assert from "node:assert/strict";
import { makeSnippet, splitHighlight } from "../../web/src/lib/highlight.js";
import {
  HISTORY_KEY,
  addSearchHistory,
  buildSearchHash,
  categoryLabel,
  clearSearchHistory,
  dateRangeFromInputs,
  degradedNotice,
  displayText,
  emptyFilters,
  filterSummary,
  hasActiveFilters,
  localDateInputValue,
  normalizeFilters,
  parseSearchHash,
  presetForFilters,
  readSearchHistory,
  searchErrorMessage,
  senderCandidates,
  timePresetRange,
} from "../../web/src/lib/search-filters.mjs";
import { api } from "../../web/src/api.js";

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

test("splitHighlight renders literal segments without regex injection", () => {
  const parts = splitHighlight("Hello hello HELLO", "hello");
  assert.deepEqual(parts, [
    { text: "Hello", hit: true },
    { text: " ", hit: false },
    { text: "hello", hit: true },
    { text: " ", hit: false },
    { text: "HELLO", hit: true },
  ]);
  const special = splitHighlight("a.b + c(d) [e] *f*", "(d) [e]");
  assert.deepEqual(special, [
    { text: "a.b + c", hit: false },
    { text: "(d) [e]", hit: true },
    { text: " *f*", hit: false },
  ]);
  assert.deepEqual(splitHighlight("abc", ""), [{ text: "abc", hit: false }]);
  assert.deepEqual(splitHighlight("abc", "zzz"), [{ text: "abc", hit: false }]);
});

test("makeSnippet centers around the first match and adds ellipses", () => {
  const text = `${"x".repeat(100)} needle ${"y".repeat(100)}`;
  const snippet = makeSnippet(text, "needle", { max: 60, before: 10 });
  assert.equal(snippet.startsWith("…"), true);
  assert.equal(snippet.endsWith("…"), true);
  assert.equal(snippet.includes("needle"), true);
  assert.equal(snippet.length <= 62, true);
  const flat = makeSnippet("  a   b\n c  ", "b");
  assert.equal(flat, "a b c");
  assert.equal(makeSnippet("short", "missing"), "short");
});

test("buildSearchHash and parseSearchHash round-trip q and filters", () => {
  assert.equal(buildSearchHash({ q: "smoke", filters: emptyFilters() }), "#/search?q=smoke");
  assert.equal(buildSearchHash({ q: "", filters: emptyFilters() }), "#/search");
  const filters = {
    roomId: "!r:localhost",
    sender: "@alice:localhost",
    from: 1700000000000,
    to: 1700003600000,
    type: ["task", "attachment"],
  };
  const hash = buildSearchHash({ q: "星河 漫游", filters });
  assert.equal(hash.startsWith("#/search?q="), true);
  assert.equal(hash.includes("room="), true);
  assert.equal(hash.includes("type=task%2Cattachment"), true);
  const parsed = parseSearchHash(hash);
  assert.equal(parsed.q, "星河 漫游");
  assert.deepEqual(parsed.filters, normalizeFilters(filters));
  assert.equal(parseSearchHash("#/search").q, "");
  assert.equal(parseSearchHash("#/rooms"), null);
  assert.equal(parseSearchHash("#/search?q=x&room=!r&sender=&from=&type=all").filters.roomId, "!r");
});

test("normalizeFilters and hasActiveFilters keep only valid filter values", () => {
  assert.deepEqual(normalizeFilters({ roomId: "  ", sender: " ", from: "-1", to: "", type: "all" }), {
    roomId: null,
    sender: null,
    from: null,
    to: null,
    type: [],
  });
  const parsed = normalizeFilters({ type: "TEXT,attachment,text,unknown", from: "10.9" });
  assert.deepEqual(parsed.type, ["text", "attachment"]);
  assert.equal(parsed.from, 10);
  assert.equal(hasActiveFilters(emptyFilters()), false);
  assert.equal(hasActiveFilters({ type: ["task"] }), true);
  assert.equal(hasActiveFilters({ from: 0 }), true);
});

test("search history is local, deduped, capped and resilient", () => {
  const storage = fakeStorage();
  assert.deepEqual(readSearchHistory(storage), []);
  for (let i = 0; i < 12; i += 1) addSearchHistory(`term-${i}`, storage);
  const history = readSearchHistory(storage);
  assert.equal(history.length, 10);
  assert.equal(history[0], "term-11");
  assert.equal(history[9], "term-2");
  addSearchHistory("term-5", storage);
  assert.equal(readSearchHistory(storage)[0], "term-5");
  assert.equal(readSearchHistory(storage).length, 10);
  storage.setItem(HISTORY_KEY, JSON.stringify(["ok", 3, " ", "ok"]));
  assert.deepEqual(readSearchHistory(storage), ["ok"]);
  storage.setItem(HISTORY_KEY, "{broken");
  assert.deepEqual(readSearchHistory(storage), []);
  addSearchHistory("keep", storage);
  clearSearchHistory(storage);
  assert.deepEqual(readSearchHistory(storage), []);
});

test("time presets use local day boundaries", () => {
  const now = new Date(2026, 11, 22, 15, 30, 0, 0).getTime();
  const today = timePresetRange("today", now);
  assert.equal(today.from, new Date(2026, 11, 22, 0, 0, 0, 0).getTime());
  assert.equal(today.to, new Date(2026, 11, 22, 23, 59, 59, 999).getTime());
  const week = timePresetRange("7d", now);
  assert.equal(week.from, new Date(2026, 11, 16, 0, 0, 0, 0).getTime());
  assert.equal(week.to, today.to);
  const month = timePresetRange("30d", now);
  assert.equal(month.from, new Date(2026, 10, 23, 0, 0, 0, 0).getTime());
  assert.deepEqual(timePresetRange("all", now), { from: null, to: null });
  assert.equal(presetForFilters({ from: today.from, to: today.to }, now), "today");
  assert.equal(presetForFilters({ from: week.from, to: week.to }, now), "7d");
  assert.equal(presetForFilters({ from: month.from, to: month.to }, now), "30d");
  assert.equal(presetForFilters({ from: 123, to: null }, now), "custom");
  assert.equal(presetForFilters({}, now), "all");
  const range = dateRangeFromInputs("2026-12-01", "2026-12-02");
  assert.equal(range.from, new Date(2026, 11, 1, 0, 0, 0, 0).getTime());
  assert.equal(range.to, new Date(2026, 11, 2, 23, 59, 59, 999).getTime());
  assert.deepEqual(dateRangeFromInputs("bad", ""), { from: null, to: null });
  assert.equal(localDateInputValue(range.from), "2026-12-01");
});

test("sender candidates narrow to room members and label display name + MXID", () => {
  const rooms = [
    {
      id: "!r:localhost",
      name: "Room",
      members: [
        { id: "@alice:localhost", displayName: "Alice" },
        { id: "@bob:localhost", name: "bob" },
      ],
    },
  ];
  const all = senderCandidates({
    rooms,
    humans: [{ id: "@alice:localhost", displayName: "Alice" }],
    agents: [{ id: "@helper:localhost", displayName: "Helper" }],
  });
  assert.deepEqual(
    all.map((item) => item.id),
    ["@alice:localhost", "@helper:localhost"],
  );
  assert.equal(all.find((item) => item.id === "@alice:localhost").label, "Alice (@alice)");
  const room = senderCandidates({ rooms, roomId: "!r:localhost", humans: [], agents: [] });
  assert.deepEqual(
    room.map((item) => item.id),
    ["@bob:localhost", "@alice:localhost"],
  );
  assert.equal(room.find((item) => item.id === "@bob:localhost").label, "@bob");
});

test("labels, filter summary, degraded notices and error mapping", () => {
  assert.equal(categoryLabel("text"), "");
  assert.equal(categoryLabel("attachment"), "附件");
  assert.equal(displayText({ msgtype: "m.file", text: "report.pdf" }), "[文件] report.pdf");
  assert.equal(displayText({ msgtype: "m.image", text: "cat.png" }), "[图片] cat.png");
  const summary = filterSummary(
    {
      roomId: "!r:localhost",
      sender: "@alice:localhost",
      from: 1700000000000,
      to: 1700086400000,
      type: ["task"],
    },
    [{ id: "!r:localhost", name: "Room" }],
  );
  assert.equal(summary[0], "房间: Room");
  assert.equal(summary[1], "发送者: @alice:localhost");
  assert.equal(summary[2].startsWith("时间: "), true);
  assert.equal(summary[3], "类型: 任务");
  const notice = degradedNotice(["matrix_failed", "matrix_failed", "order_not_recent"]);
  assert.equal(notice.includes("服务端搜索暂不可用"), true);
  assert.equal(notice.includes("结果排序不可靠"), true);
  assert.equal(degradedNotice(["unknown"]), "");
  assert.equal(searchErrorMessage({ message: "invalid_time_range" }), "起始时间不能晚于结束时间");
  assert.equal(searchErrorMessage({ status: 429, message: "x" }), "搜索过于频繁，请稍后重试");
  assert.equal(searchErrorMessage({ status: 404, message: "room not found" }), "会话不存在或无权访问");
  assert.equal(searchErrorMessage({ message: "boom" }), "boom");
});

test("api.search serializes filters, cursor, pages and abort signal without empty params", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ results: [], total: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const controller = new AbortController();
    await api.search("hello 星河", {
      cursor: "c1",
      limit: 20,
      pages: 5,
      roomId: "!r:localhost",
      sender: "@alice:localhost",
      from: 0,
      to: 100,
      type: ["text", "task"],
      signal: controller.signal,
    });
    const url = new URL(calls[0].url, "http://localhost");
    assert.equal(url.pathname, "/api/search");
    assert.equal(url.searchParams.get("q"), "hello 星河");
    assert.equal(url.searchParams.get("limit"), "20");
    assert.equal(url.searchParams.get("pages"), "5");
    assert.equal(url.searchParams.get("cursor"), "c1");
    assert.equal(url.searchParams.get("roomId"), "!r:localhost");
    assert.equal(url.searchParams.get("sender"), "@alice:localhost");
    assert.equal(url.searchParams.get("from"), "0");
    assert.equal(url.searchParams.get("to"), "100");
    assert.equal(url.searchParams.get("type"), "text,task");
    assert.equal(calls[0].init.signal, controller.signal);
    await api.search("plain", { roomId: null, sender: "", from: null, to: "", type: [], limit: 50 });
    const plain = new URL(calls[1].url, "http://localhost");
    assert.equal(plain.searchParams.get("q"), "plain");
    assert.equal(plain.searchParams.get("limit"), "50");
    for (const key of ["cursor", "pages", "roomId", "sender", "from", "to", "type"]) {
      assert.equal(plain.searchParams.has(key), false, key);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
