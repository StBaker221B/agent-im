import test from "node:test";
import assert from "node:assert/strict";
import { dayOf, inWindow, filterByWindow } from "../src/window.mjs";

test("dayOf reads the calendar day and rejects malformed values", () => {
  assert.equal(dayOf("2024-03-02"), "2024-03-02");
  assert.equal(dayOf("2024-03-02T23:30:00Z"), "2024-03-02");
  assert.equal(dayOf(null), null);
  assert.equal(dayOf("not a date"), null);
});

test("inWindow includes both boundary days", () => {
  assert.equal(inWindow("2024-03-01", "2024-03-01", "2024-03-03"), true);
  assert.equal(inWindow("2024-03-02T12:00:00Z", "2024-03-01", "2024-03-03"), true);
  assert.equal(inWindow("2024-03-03T23:59:59Z", "2024-03-01", "2024-03-03"), true);
});

test("inWindow excludes days outside the window", () => {
  assert.equal(inWindow("2024-02-29", "2024-03-01", "2024-03-03"), false);
  assert.equal(inWindow("2024-03-04", "2024-03-01", "2024-03-03"), false);
});

test("filterByWindow keeps order and skips rows without a date", () => {
  const rows = [
    { id: "late", date: "2024-03-04" },
    { id: "start", date: "2024-03-01T08:00:00Z" },
    { id: "middle", date: "2024-03-02" },
    { id: "end", date: "2024-03-03T22:00:00Z" },
    { id: "none", date: null },
  ];
  assert.deepEqual(
    filterByWindow(rows, "2024-03-01", "2024-03-03").map((row) => row.id),
    ["start", "middle", "end"],
  );
});
