import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit.mjs";

test("audit entries carry schemaVersion 1 without dropping caller fields", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-audit-schema-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "audit.jsonl");
  const audit = new AuditLog(path);
  audit.write({ kind: "test", agentId: "@a:test" });
  const entry = JSON.parse(readFileSync(path, "utf8").trim());
  assert.equal(entry.schemaVersion, 1);
  assert.equal(entry.kind, "test");
  assert.equal(entry.agentId, "@a:test");
  assert.ok(entry.ts);
});
