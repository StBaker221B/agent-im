import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackupManager, decryptBackupFile } from "../backups.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-backups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "state.json"), '{"human":{}}\n');
  writeFileSync(join(dir, "tasks.json"), '{"tasks":[]}\n');
  writeFileSync(join(dir, "goals.json"), '{"goals":[]}\n');
  writeFileSync(join(dir, "automations.json"), '{"automations":[]}\n');
  writeFileSync(join(dir, "automation-runs.json"), '{"runs":[]}\n');
  writeFileSync(join(dir, "auth.json"), '{"users":[]}\n');
  writeFileSync(join(dir, "secrets.json"), '{"secrets":{}}\n');
  return dir;
}

test("backup copies data files and writes a manifest", (t) => {
  const dir = setup(t);
  const backups = new BackupManager({ dataDir: dir });
  const result = backups.create();
  assert.deepEqual(result.files.sort(), [
    "auth.json",
    "automation-runs.json",
    "automations.json",
    "goals.json",
    "secrets.json",
    "state.json",
    "tasks.json",
  ]);
  assert.equal(existsSync(join(result.dir, "state.json")), true);
  const manifest = JSON.parse(readFileSync(join(result.dir, "manifest.json"), "utf8"));
  assert.equal(manifest.files.length, 7);
  const latest = backups.latest();
  assert.equal(latest.files.length, 7);
  assert.equal(latest.createdAt, manifest.createdAt);
});

test("backup retention keeps the newest entries", (t) => {
  let clock = Date.now();
  const dir = setup(t);
  const backups = new BackupManager({ dataDir: dir, keep: 2, now: () => clock });
  backups.create();
  clock += 1_000;
  backups.create();
  clock += 1_000;
  backups.create();
  const list = backups.list();
  assert.equal(list.length, 2);
  assert.equal(backups.prune(), 0);
});

test("maybeCreate skips within 24h and runs after", (t) => {
  let clock = Date.now();
  const dir = setup(t);
  const backups = new BackupManager({ dataDir: dir, now: () => clock });
  assert.ok(backups.maybeCreate());
  assert.equal(backups.maybeCreate(), null);
  clock += 25 * 60 * 60 * 1000;
  assert.ok(backups.maybeCreate());
});

test("optional backup encryption round-trips with the key", (t) => {
  const dir = setup(t);
  const key = "a".repeat(64);
  const backups = new BackupManager({ dataDir: dir, key });
  const result = backups.create();
  assert.equal(result.encrypted, true);
  assert.ok(result.files.every((name) => name.endsWith(".enc")));
  const manifest = JSON.parse(readFileSync(join(result.dir, "manifest.json"), "utf8"));
  assert.equal(manifest.encrypted, true);
  const payload = readFileSync(join(result.dir, "state.json.enc"));
  const plain = decryptBackupFile(payload, key).toString("utf8");
  assert.match(plain, /"human"/);
  assert.throws(() => decryptBackupFile(payload, "b".repeat(64)));
});

test("no key keeps plaintext backups", (t) => {
  const dir = setup(t);
  const backups = new BackupManager({ dataDir: dir });
  const result = backups.create();
  assert.equal(result.encrypted, false);
  assert.ok(result.files.includes("state.json"));
});
