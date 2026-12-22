import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IssueStore } from "../issues.mjs";

function make(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-issues-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "issues.json");
  return { path, store: new IssueStore({ path, ...options }) };
}

test("issues deduplicate by fingerprint and persist", (t) => {
  const { path, store } = make(t);
  const first = store.create({ source: "client", severity: "high", message: "TypeError: x is null" });
  assert.equal(first.created, true);
  const second = store.create({ source: "client", severity: "high", message: "TypeError: x is null" });
  assert.equal(second.created, false);
  assert.equal(store.list({ status: "open" }).length, 1);
  assert.equal(store.get(first.issue.id).count, 2);
  const reloaded = new IssueStore({ path });
  assert.equal(reloaded.get(first.issue.id).count, 2);
});

test("different sources/messages are separate issues; status updates work", (t) => {
  const { store } = make(t);
  const a = store.create({ source: "client", message: "boom 123" }).issue;
  const b = store.create({ source: "server", message: "boom 123" }).issue;
  assert.notEqual(a.id, b.id);
  assert.equal(store.update(a.id, { status: "triaged", assignee: "steward" }).status, "triaged");
  assert.equal(store.update(a.id, { status: "fixed" }).status, "fixed");
  assert.throws(() => store.update(a.id, { status: "nope" }), /bad issue status/);
  assert.deepEqual(store.counts(), { open: 1, triaged: 0, fixed: 1, dismissed: 0 });
});

test("issue messages keep readable numbers while fingerprints normalize dynamic values", (t) => {
  const { store } = make(t);
  const first = store.create({
    source: "audit:turn_error",
    severity: "high",
    message: "turn_error: 2 event(s) in the last 24h",
    details: { count: 2 },
  });
  assert.equal(first.issue.message, "turn_error: 2 event(s) in the last 24h");
  const second = store.create({
    source: "audit:turn_error",
    severity: "high",
    message: "turn_error: 3 event(s) in the last 24h",
    details: { count: 3 },
  });
  assert.equal(second.created, false);
  assert.equal(second.issue.id, first.issue.id);
  assert.equal(second.issue.count, 2);
  assert.equal(second.issue.message, "turn_error: 3 event(s) in the last 24h");
  assert.equal(second.issue.details.count, 3);
});
