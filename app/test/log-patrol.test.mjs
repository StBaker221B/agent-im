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

test("repeated patrols with unchanged counts do not inflate issue count", async (t) => {
  const issues = setup(t);
  let auditCount = 2;
  let logErrors = 0;
  const patrol = new LogPatrol({
    issueStore: issues,
    logsSummary: async () => ({
      logs: { "server.log": { lines: 10, errorLines: logErrors, samples: [] } },
      audit: { last24h: auditCount ? { turn_error: auditCount } : {} },
    }),
  });
  await patrol.run();
  let issue = issues.list({ status: "open" }).find((item) => item.source === "audit:turn_error");
  assert.equal(issue.message, "turn_error: 2 event(s) in the last 24h");
  assert.equal(issue.count, 1);
  await patrol.run();
  await patrol.run();
  issue = issues.get(issue.id);
  assert.equal(issue.count, 1, "unchanged summary must not bump count");
  assert.equal(issue.lastSeen, issue.createdAt);

  auditCount = 5;
  await patrol.run();
  issue = issues.get(issue.id);
  assert.equal(issue.count, 2, "increased summary bumps once");
  assert.equal(issue.message, "turn_error: 5 event(s) in the last 24h");
  assert.equal(issue.details.count, 5);
  await patrol.run();
  assert.equal(issues.get(issue.id).count, 2);

  auditCount = 3;
  await patrol.run();
  assert.equal(issues.get(issue.id).count, 2, "decreasing window count does not bump");
  auditCount = 4;
  await patrol.run();
  assert.equal(issues.get(issue.id).count, 3, "new increase after decrease bumps again");

  logErrors = 6;
  await patrol.run();
  const logIssue = issues.list({ status: "open" }).find((item) => item.source === "log:server.log");
  assert.equal(logIssue.count, 1);
  assert.equal(logIssue.message, "server.log: 6 error line(s) in the recent log tail");
  await patrol.run();
  assert.equal(issues.get(logIssue.id).count, 1);
});

test("baseline from existing issue prevents restart from incrementing unchanged counts", async (t) => {
  const issues = setup(t);
  const existing = issues.create({
    source: "audit:turn_error",
    severity: "high",
    message: "turn_error: 2 event(s) in the last 24h",
    details: { count: 2 },
  }).issue;
  const patrol = new LogPatrol({
    issueStore: issues,
    logsSummary: async () => ({ logs: {}, audit: { last24h: { turn_error: 2 } } }),
  });
  const created = await patrol.run();
  assert.deepEqual(created, []);
  assert.equal(issues.get(existing.id).count, 1);
});

test("fixed issue with unchanged count is not recreated", async (t) => {
  const issues = setup(t);
  const issue = issues.create({
    source: "audit:turn_error",
    severity: "high",
    message: "turn_error: 2 event(s) in the last 24h",
    details: { count: 2 },
  }).issue;
  issues.update(issue.id, { status: "fixed" });
  const patrol = new LogPatrol({
    issueStore: issues,
    logsSummary: async () => ({ logs: {}, audit: { last24h: { turn_error: 2 } } }),
  });
  await patrol.run();
  assert.equal(issues.list({ status: "open" }).length, 0);
});
