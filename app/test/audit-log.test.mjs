import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rotateAuditLog } from "../audit-log.mjs";

test("audit rotation keeps the newest files and trims older ones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "audit.jsonl");
  let clock = Date.parse("2026-11-25T00:00:00Z");
  writeFileSync(path, "x".repeat(2_000));
  const first = rotateAuditLog({ path, maxBytes: 1_000, keep: 2, now: () => clock });
  assert.ok(first && existsSync(first));
  clock += 1_000;
  writeFileSync(path, "y".repeat(2_000));
  const second = rotateAuditLog({ path, maxBytes: 1_000, keep: 2, now: () => clock });
  assert.ok(second && existsSync(second));
  clock += 1_000;
  writeFileSync(path, "z".repeat(2_000));
  const third = rotateAuditLog({ path, maxBytes: 1_000, keep: 2, now: () => clock });
  assert.ok(third && existsSync(third));
  const rotated = readdirSync(dir).filter((name) => name.startsWith("audit.jsonl."));
  assert.equal(rotated.length, 2);
  assert.ok(!existsSync(first));
});

test("small audit logs are left alone", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "audit.jsonl");
  writeFileSync(path, "small");
  assert.equal(rotateAuditLog({ path, maxBytes: 1_000, keep: 2 }), null);
  assert.equal(existsSync(path), true);
});
