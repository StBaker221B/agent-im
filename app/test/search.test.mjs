import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMessage,
  decodeCursor,
  encodeCursor,
  fingerprintFor,
  isLegacyCursor,
  isOlderThan,
  matchesSearch,
  mergeHomePage,
  messageMatchesFilters,
  orderRoomsForScan,
  parseSearchQuery,
  resultKey,
  sortResults,
} from "../search.mjs";

function item(roomId, id, createdAt, text, extra = {}) {
  return {
    room: { id: roomId, kind: "group", name: roomId },
    message: { id, createdAt, text, sender: extra.sender ?? "@alice:localhost", ...extra },
    category: extra.category ?? "text",
  };
}

test("parseSearchQuery applies defaults and clamps limit/pages", () => {
  const parsed = parseSearchQuery({ q: "  hello  ", limit: "999", pages: "99" });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.query.q, "hello");
  assert.equal(parsed.query.limit, 100);
  assert.equal(parsed.query.pages, 5);
  assert.deepEqual(parsed.query.types, []);
  const defaults = parseSearchQuery({ q: "x", limit: "not-a-number", pages: "" });
  assert.equal(defaults.query.limit, 50);
  assert.equal(defaults.query.pages, 1);
  const clampedLow = parseSearchQuery({ q: "x", limit: "-5", pages: "-2" });
  assert.equal(clampedLow.query.limit, 1);
  assert.equal(clampedLow.query.pages, 1);
});

test("parseSearchQuery rejects invalid parameters with stable codes", () => {
  assert.equal(parseSearchQuery({ q: "x".repeat(257) }).code, "invalid_query");
  assert.equal(parseSearchQuery({ q: "x", sender: "alice" }).code, "invalid_sender");
  assert.equal(parseSearchQuery({ q: "x", sender: "@:localhost" }).code, "invalid_sender");
  assert.equal(parseSearchQuery({ q: "x", from: "-1" }).code, "invalid_time_range");
  assert.equal(parseSearchQuery({ q: "x", to: "abc" }).code, "invalid_time_range");
  assert.equal(parseSearchQuery({ q: "x", from: "20", to: "10" }).code, "invalid_time_range");
  assert.equal(parseSearchQuery({ q: "x", type: "bogus" }).code, "invalid_type");
  assert.equal(parseSearchQuery({ q: "x", type: "all,text" }).code, "invalid_type");
  assert.equal(parseSearchQuery({ q: "x", cursor: "a".repeat(4097) }).code, "invalid_cursor");
  const ok = parseSearchQuery({
    q: "x",
    sender: "@bob:localhost",
    from: "10",
    to: "20",
    type: "text,attachment,text",
    cursor: "331",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.query.sender, "@bob:localhost");
  assert.equal(ok.query.from, 10);
  assert.equal(ok.query.to, 20);
  assert.deepEqual(ok.query.types, ["text", "attachment"]);
  assert.equal(parseSearchQuery({ q: "x", type: "all" }).query.types.length, 0);
});

test("classifyMessage follows the documented priority order", () => {
  assert.equal(classifyMessage({ msgtype: "m.file", intent: "task", taskId: "t1", url: null }), "attachment");
  assert.equal(
    classifyMessage({ msgtype: "m.text", url: "mxc://x/y", intent: "task", taskId: "t1" }),
    "attachment",
  );
  assert.equal(classifyMessage({ msgtype: "m.text", intent: "tool_request" }), "request");
  assert.equal(classifyMessage({ msgtype: "m.text", intent: "room_request" }), "request");
  assert.equal(classifyMessage({ msgtype: "m.text", intent: "ask_human" }), "approval");
  assert.equal(classifyMessage({ msgtype: "m.text", question: "Allow?" }), "approval");
  assert.equal(classifyMessage({ msgtype: "m.text", options: ["a"] }), "approval");
  assert.equal(classifyMessage({ msgtype: "m.text", taskId: "t1" }), "task");
  assert.equal(classifyMessage({ msgtype: "m.text", intent: "task" }), "task");
  assert.equal(classifyMessage({ msgtype: "m.text", options: [] }), "text");
  assert.equal(classifyMessage({ msgtype: "m.text", intent: "chat", text: "hi" }), "text");
});

test("matchesSearch is literal NFC + case-insensitive substring matching", () => {
  assert.equal(matchesSearch({ text: "关键词是星河漫游。" }, "星河"), true);
  assert.equal(matchesSearch({ text: "关键词是星河漫游。" }, "星河漫游"), true);
  assert.equal(matchesSearch({ text: "HelloWorld" }, "helloworld"), true);
  assert.equal(matchesSearch({ text: "café" }, "café"), true);
  assert.equal(matchesSearch({ text: '符号 + - " ( ) @ # : / * ? 😀' }, "( ) @ #"), true);
  assert.equal(matchesSearch({ text: '符号 + - " ( ) @ # : / * ? 😀' }, "😀"), true);
  assert.equal(matchesSearch({ text: "abc" }, "abcd"), false);
  assert.equal(matchesSearch({ text: "abc" }, "   "), false);
});

test("messageMatchesFilters intersects clearedAt, sender, time and type", () => {
  const message = {
    id: "$1",
    sender: "@alice:localhost",
    createdAt: 1000,
    msgtype: "m.text",
    text: "x",
  };
  assert.equal(messageMatchesFilters(message, {}, 999), true);
  assert.equal(messageMatchesFilters(message, {}, 1000), false);
  assert.equal(messageMatchesFilters(message, { sender: "@bob:localhost" }, 0), false);
  assert.equal(messageMatchesFilters(message, { sender: "@alice:localhost" }, 0), true);
  assert.equal(messageMatchesFilters(message, { from: 1000, to: 1000 }, 0), true);
  assert.equal(messageMatchesFilters(message, { from: 1001 }, 0), false);
  assert.equal(messageMatchesFilters(message, { to: 999 }, 0), false);
  assert.equal(messageMatchesFilters(message, { types: ["text"] }, 0), true);
  assert.equal(messageMatchesFilters(message, { types: ["task", "attachment"] }, 0), false);
});

test("cursors round-trip and reject malformed or tampered shapes", () => {
  const m = encodeCursor({ v: 1, fp: "abc", mode: "m", bs: "10", bt: [100, "$x"], rx: ["!r|$1"] });
  assert.deepEqual(decodeCursor(m).cursor, {
    v: 1,
    fp: "abc",
    mode: "m",
    bs: "10",
    bt: [100, "$x"],
    rx: ["!r|$1"],
  });
  const s = encodeCursor({ v: 1, fp: "abc", mode: "s", sk: [50, "$y"] });
  assert.deepEqual(decodeCursor(s).cursor, { v: 1, fp: "abc", mode: "s", sk: [50, "$y"] });
  const bad = [
    "",
    "not-base64!",
    Buffer.from("{}").toString("base64url"),
    encodeCursor({ v: 2, fp: "a", mode: "m", bs: "1" }),
    encodeCursor({ v: 1, fp: "a", mode: "m", bs: "" }),
    encodeCursor({ v: 1, fp: "a", mode: "m", bs: "1", bt: "bad" }),
    encodeCursor({ v: 1, fp: "a", mode: "m", bs: "1", rx: Array(21).fill("!r|$x") }),
    encodeCursor({ v: 1, fp: "a", mode: "s" }),
    encodeCursor({ v: 1, fp: "a", mode: "x" }),
  ];
  for (const raw of bad) assert.equal(decodeCursor(raw).ok, false, raw);
  assert.equal(isLegacyCursor("331"), true);
  assert.equal(isLegacyCursor("search-2"), true);
  assert.equal(isLegacyCursor("abc"), false);
  assert.equal(isLegacyCursor("not-a-cursor"), false);
});

test("fingerprint binds principal, tenant, query and filters", () => {
  const base = {
    principalKey: "@alice:localhost",
    tenantId: "default",
    q: "hello",
    roomId: "!r:localhost",
    sender: null,
    from: null,
    to: null,
    types: ["text"],
  };
  const a = fingerprintFor(base);
  assert.equal(fingerprintFor({ ...base, types: ["text"] }), a);
  assert.notEqual(fingerprintFor({ ...base, principalKey: "@bob:localhost" }), a);
  assert.notEqual(fingerprintFor({ ...base, tenantId: "other" }), a);
  assert.notEqual(fingerprintFor({ ...base, q: "world" }), a);
  assert.notEqual(fingerprintFor({ ...base, roomId: null }), a);
  assert.notEqual(fingerprintFor({ ...base, sender: "@bob:localhost" }), a);
  assert.notEqual(fingerprintFor({ ...base, from: 1 }), a);
  assert.notEqual(fingerprintFor({ ...base, types: ["task"] }), a);
});

test("mergeHomePage merges scan versions and bounds supplements", () => {
  const matrix = [item("!r", "$m2", 200, "matrix two"), item("!r", "$m1", 100, "matrix one")];
  const scan = [
    item("!r", "$m2", 200, "scan two"),
    item("!r", "$s1", 300, "scan extra"),
    ...Array.from({ length: 25 }, (_, i) => item("!r", `$x${i}`, 10 + i, `extra ${i}`)),
  ];
  const merged = mergeHomePage({ matrixHits: matrix, scanHits: scan });
  assert.equal(merged.results.length, 21);
  assert.equal(merged.results[0].message.id, "$s1");
  assert.equal(merged.results.find((entry) => entry.message.id === "$m2").message.text, "scan two");
  assert.equal(merged.rx.length, 20);
  assert.equal(merged.rx.includes("!r|$m2"), true);
  assert.equal(merged.rx.includes("!r|$s1"), true);
  assert.equal(merged.capped, true);
  assert.deepEqual(merged.bt, [100, "$m1"]);
  assert.equal(new Set(merged.results.map(resultKey)).size, merged.results.length);
  assert.deepEqual(sortResults(merged.results), merged.results);
});

test("mergeHomePage caps extras at hardMax while keeping all matrix hits", () => {
  const matrix = Array.from({ length: 100 }, (_, i) => item("!r", `$m${i}`, 1000 + i, "m"));
  const scan = [item("!r", "$s", 9999, "scan")];
  const merged = mergeHomePage({ matrixHits: matrix, scanHits: scan });
  assert.equal(merged.results.length, 100);
  assert.equal(
    merged.results.some((entry) => entry.message.id === "$s"),
    false,
  );
  assert.equal(merged.capped, true);
  assert.equal(merged.rx.length, 0);
});

test("isOlderThan is strict on the (createdAt, id) key", () => {
  assert.equal(isOlderThan([100, "$a"], [100, "$b"]), true);
  assert.equal(isOlderThan([100, "$b"], [100, "$a"]), false);
  assert.equal(isOlderThan([99, "$z"], [100, "$a"]), true);
  assert.equal(isOlderThan([101, "$a"], [100, "$z"]), false);
});

test("orderRoomsForScan sorts by recent activity and truncates", () => {
  const rooms = [
    { id: "!old", lastReadTs: 10, createdAt: 1 },
    { id: "!new", lastReadTs: 50, createdAt: 2 },
    { id: "!mid", readBy: { a: 30 }, createdAt: 3 },
  ];
  const all = orderRoomsForScan(rooms, 10);
  assert.deepEqual(
    all.rooms.map((room) => room.id),
    ["!new", "!mid", "!old"],
  );
  assert.equal(all.truncated, false);
  const truncated = orderRoomsForScan(rooms, 2);
  assert.deepEqual(
    truncated.rooms.map((room) => room.id),
    ["!new", "!mid"],
  );
  assert.equal(truncated.truncated, true);
});
