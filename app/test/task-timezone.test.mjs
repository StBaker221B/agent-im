import test from "node:test";
import assert from "node:assert/strict";
import { nextCronAfter, normalizeTimezone } from "../tasks.mjs";

test("cron evaluates in the requested IANA timezone", () => {
  const from = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(nextCronAfter("0 9 * * *", from, "Asia/Shanghai"), "2026-01-01T01:00:00.000Z");
  assert.equal(nextCronAfter("0 9 * * *", from, "America/New_York"), "2026-01-01T14:00:00.000Z");
  assert.equal(nextCronAfter("0 9 * * *", from, "UTC"), "2026-01-01T09:00:00.000Z");
});

test("cron timezone follows DST and skips nonexistent wall times", () => {
  // 2026-03-08 02:30 does not exist in New York; the next run is 03-09 02:30 EDT.
  const spring = Date.parse("2026-03-08T00:00:00Z");
  assert.equal(nextCronAfter("30 2 * * *", spring, "America/New_York"), "2026-03-09T06:30:00.000Z");
  // Summer 09:00 is EDT (UTC-4), winter is EST (UTC-5).
  assert.equal(
    nextCronAfter("0 9 * * *", Date.parse("2026-06-30T00:00:00Z"), "America/New_York"),
    "2026-06-30T13:00:00.000Z",
  );
});

test("timezone validation rejects unknown zones and accepts empty as local", () => {
  assert.equal(normalizeTimezone(""), null);
  assert.equal(normalizeTimezone(null), null);
  assert.equal(normalizeTimezone("Asia/Shanghai"), "Asia/Shanghai");
  assert.throws(() => normalizeTimezone("Mars/Olympus"), /bad timezone/);
});

test("TaskStore persists timezone and re-schedules cron on timezone change", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TaskStore } = await import("../tasks.mjs");
  const dir = mkdtempSync(join(tmpdir(), "agentim-task-tz-"));
  try {
    const store = new TaskStore(join(dir, "tasks.json"));
    const task = store.create({ title: "早报", cron: "0 9 * * *", timezone: "Asia/Shanghai" });
    assert.equal(task.timezone, "Asia/Shanghai");
    assert.equal(new Date(task.dueAt).getUTCHours(), 1);
    const moved = store.update(task.id, { timezone: "America/New_York" });
    assert.equal(moved.timezone, "America/New_York");
    const hour = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date(moved.dueAt));
    assert.equal(Number(hour), 9);
    assert.throws(() => store.update(task.id, { timezone: "No/Such_Zone" }), /bad timezone/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
