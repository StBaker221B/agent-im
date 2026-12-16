import test from "node:test";
import assert from "node:assert/strict";
import { countUnreadByThread } from "../threads.mjs";

test("thread unread counts only replies after the read timestamp", () => {
  const messages = [
    { threadId: "t1", createdAt: 100 },
    { threadId: "t1", createdAt: 200 },
    { threadId: "t2", createdAt: 50 },
    { threadId: "main", createdAt: 300 },
    { createdAt: 400 },
  ];
  assert.deepEqual(countUnreadByThread(messages, 100), { t1: 1 });
  assert.deepEqual(countUnreadByThread(messages, 0), { t1: 2, t2: 1 });
  assert.deepEqual(countUnreadByThread(messages, 999), {});
  assert.deepEqual(countUnreadByThread(null, 0), {});
});
