import test from "node:test";
import assert from "node:assert/strict";
import { selectMentions } from "../mentions-view.mjs";

test("mentions list defaults to unread only and keeps read items only on request", () => {
  const items = [
    { id: "m1", unread: true, message: { id: "m1", createdAt: 3 } },
    { id: "m2", unread: false, message: { id: "m2", createdAt: 2 } },
    { id: "m3", unread: true, message: { id: "m3", createdAt: 1 } },
    { id: "m4", unread: false, message: { id: "m4", createdAt: 0 } },
  ];
  assert.deepEqual(
    selectMentions(items).map((item) => item.id),
    ["m1", "m3"],
  );
  assert.deepEqual(
    selectMentions(items, { includeRead: true }).map((item) => item.id),
    ["m1", "m2", "m3", "m4"],
  );
  assert.deepEqual(selectMentions(null), []);
  assert.deepEqual(selectMentions([{ id: "x" }]), []);
});
