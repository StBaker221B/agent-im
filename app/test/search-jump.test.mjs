import test from "node:test";
import assert from "node:assert/strict";
import { jumpNoticeFor, loadUntilMessage } from "../../web/src/lib/search-jump.mjs";

function msgs(ids, start = 0) {
  return ids.map((id, index) => ({ id, createdAt: start + index, text: id }));
}

test("loadUntilMessage returns immediately when target is already loaded", async () => {
  let calls = 0;
  const result = await loadUntilMessage("!r", "$a", {
    initialMessages: msgs(["$a", "$b"]),
    historyNext: "c1",
    fetchPage: async () => {
      calls += 1;
      return { messages: [], next: null };
    },
  });
  assert.equal(result.found, true);
  assert.equal(result.pages, 0);
  assert.equal(result.next, "c1");
  assert.equal(calls, 0);
});

test("loadUntilMessage pages older history until target is found", async () => {
  const pages = {
    c1: { messages: msgs(["$m2", "$m3"], 2), next: "c2" },
    c2: { messages: msgs(["$target"], 1), next: "c3" },
  };
  const calls = [];
  const result = await loadUntilMessage("!r", "$target", {
    initialMessages: msgs(["$m4"], 4),
    historyNext: "c1",
    fetchPage: async (roomId, from) => {
      calls.push([roomId, from]);
      return pages[from];
    },
  });
  assert.equal(result.found, true);
  assert.equal(result.pages, 2);
  assert.equal(result.next, "c3");
  assert.deepEqual(calls, [
    ["!r", "c1"],
    ["!r", "c2"],
  ]);
  assert.deepEqual(
    result.messages.map((message) => message.id),
    ["$target", "$m2", "$m3", "$m4"],
  );
});

test("loadUntilMessage stops at maxPages/exhaustion and reports stale", async () => {
  const page = { messages: msgs(["$x"]), next: "more" };
  const bounded = await loadUntilMessage("!r", "$missing", {
    historyNext: "c1",
    maxPages: 3,
    fetchPage: async () => page,
  });
  assert.equal(bounded.found, false);
  assert.equal(bounded.pages, 3);
  assert.equal(bounded.exhausted, false);
  assert.equal(bounded.next, "more");

  const exhausted = await loadUntilMessage("!r", "$missing", {
    historyNext: "c1",
    fetchPage: async () => ({ messages: msgs(["$x"]), next: null }),
  });
  assert.equal(exhausted.found, false);
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.next, null);

  let current = true;
  const stale = await loadUntilMessage("!r", "$missing", {
    historyNext: "c1",
    fetchPage: async () => {
      current = false;
      return page;
    },
    isCurrent: () => current,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.found, false);
});

test("jumpNoticeFor maps locating/missing/redacted/error states", () => {
  assert.equal(jumpNoticeFor(null), null);
  assert.equal(jumpNoticeFor({ status: "found" }), null);
  assert.equal(jumpNoticeFor({ status: "locating" }).text, "正在定位消息…");
  assert.equal(
    jumpNoticeFor({ status: "missing", threadId: "$root" }).text,
    "无法打开讨论：原消息不在当前可见历史",
  );
  assert.equal(
    jumpNoticeFor({ status: "missing" }).text,
    "消息不在已加载历史中（可能更早、已被撤回或已清空）",
  );
  assert.equal(jumpNoticeFor({ status: "redacted" }).text, "消息不可用（已撤回或已清理）");
  const error = jumpNoticeFor({ status: "error", error: "boom" });
  assert.equal(error.text, "定位失败：boom");
  assert.equal(error.canRetry, true);
});
