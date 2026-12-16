import { test } from "node:test";
import assert from "node:assert/strict";
import { IssueStore } from "../issues.mjs";
import { LogPatrol } from "../log-patrol.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-patrol-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new IssueStore({ path: join(dir, "issues.json") });
}

test("log patrol creates deduplicated issues and notifies high only", async (t) => {
  const issues = setup(t);
  const notes = [];
  const patrol = new LogPatrol({
    issueStore: issues,
    logsSummary: async () => ({
      logs: { "server.log": { lines: 10, errorLines: 6, samples: ["boom"] } },
      audit: { last24h: { turn_error: 2 } },
    }),
    notify: async (item) => notes.push(item),
  });
  const first = await patrol.run();
  assert.equal(first.length, 2);
  assert.ok(first.some((issue) => issue.source === "log:server.log" && issue.severity === "high"));
  assert.ok(first.some((issue) => issue.source === "audit:turn_error"));
  assert.equal(notes.length, 2);
  const second = await patrol.run();
  assert.equal(second.length, 0);
  assert.equal(issues.list({ status: "open" }).length, 2);
});

test("zero error logs create nothing", async (t) => {
  const issues = setup(t);
  const patrol = new LogPatrol({
    issueStore: issues,
    logsSummary: async () => ({
      logs: { "server.log": { lines: 10, errorLines: 0, samples: [] } },
      audit: { last24h: {} },
    }),
  });
  assert.deepEqual(await patrol.run(), []);
  assert.equal(issues.list().length, 0);
});
