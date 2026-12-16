import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandoffMarkdown } from "../handoff.mjs";

test("handoff includes tasks, rooms, messages and truncates", () => {
  const text = buildHandoffMarkdown({
    agent: { id: "@a:localhost", name: "a", displayName: "Agent A" },
    tasks: [{ title: "fix bug", status: "blocked", dueAt: "2026-11-26T00:00:00Z", lastError: "need info" }],
    rooms: [
      {
        id: "!r:localhost",
        name: "Room",
        messages: [{ createdAt: "t1", displayName: "Admin", text: "hello\nworld" }],
      },
    ],
    now: new Date("2026-11-25T00:00:00Z"),
  });
  assert.match(text, /Handoff snapshot/);
  assert.match(text, /\[blocked\] fix bug/);
  assert.match(text, /Room: Room/);
  assert.match(text, /Admin: hello world/);
  const huge = buildHandoffMarkdown({
    agent: { name: "a" },
    rooms: Array.from({ length: 20 }, (_, index) => ({
      name: `R${index}`,
      messages: Array.from({ length: 10 }, () => ({ text: "x".repeat(500) })),
    })),
  });
  assert.ok(huge.length <= 12_100);
  assert.match(huge, /truncated/);
});
