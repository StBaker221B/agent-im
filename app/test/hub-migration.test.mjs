import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubMigrationCoordinator, normalizeMigrationDirection } from "../hub-migration.mjs";

test("hub migration: F->S phases, single writer lock and switch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-hub-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const c = new HubMigrationCoordinator({ dataDir: dir, audit: (e) => events.push(e) });
  assert.equal(normalizeMigrationDirection("F→S"), "F->S");
  assert.equal(normalizeMigrationDirection("s_to_f"), "S->F");
  assert.throws(() => c.begin({ direction: "bad" }), /invalid migration direction/);
  const m = c.begin({ direction: "F->S", orgId: "org-1", edgeHostId: "host-1" });
  assert.equal(m.phase, "prepared");
  assert.throws(() => c.begin({ direction: "S->F" }), /already in progress/);
  assert.equal(c.advance(m.id, "frozen").writeFrozen, true);
  assert.throws(() => c.advance(m.id, "switched"), /invalid migration transition/);
  for (const phase of ["exported", "imported", "verified", "switched"]) {
    const next = c.advance(m.id, phase);
    assert.equal(next.phase, phase);
  }
  assert.equal(c.status().current.writeFrozen, false);
  assert.throws(() => c.advance(m.id, "frozen"), /invalid migration transition/);
  assert.ok(events.some((e) => e.kind === "hub_migration_begin"));
  assert.ok(events.some((e) => e.kind === "hub_migration_advance" && e.phase === "switched"));
});

test("hub migration: failure and rollback keep original authority", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-hub-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = new HubMigrationCoordinator({ dataDir: dir });
  const m1 = c.begin({ direction: "S->F" });
  const failed = c.fail(m1.id, { code: "verify_mismatch" });
  assert.equal(failed.phase, "failed");
  assert.equal(failed.writeFrozen, false);
  const m2 = c.begin({ direction: "F->S" });
  c.advance(m2.id, "frozen");
  const rolled = c.rollback(m2.id);
  assert.equal(rolled.phase, "rolled_back");
  assert.equal(rolled.writeFrozen, false);
});

test("hub migration state persists across restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-hub-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c1 = new HubMigrationCoordinator({ dataDir: dir });
  const m = c1.begin({ direction: "F->S" });
  c1.advance(m.id, "frozen");
  const c2 = new HubMigrationCoordinator({ dataDir: dir });
  assert.equal(c2.status().current.id, m.id);
  assert.equal(c2.status().current.phase, "frozen");
  assert.equal(c2.status().current.writeFrozen, true);
});
