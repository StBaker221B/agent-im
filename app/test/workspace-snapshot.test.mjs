import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace } from "../workspace-snapshot.mjs";

test("snapshot copies nested files, skips heavy dirs, and aborts before partial copy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-snapshot-"));
  try {
    const source = join(dir, "src");
    mkdirSync(join(source, "a"), { recursive: true });
    mkdirSync(join(source, "node_modules", "x"), { recursive: true });
    writeFileSync(join(source, "a", "one.txt"), "one");
    writeFileSync(join(source, "two.txt"), "two");
    writeFileSync(join(source, "node_modules", "x", "skip.txt"), "skip");
    const out = join(dir, "snap");
    const result = await snapshotWorkspace({ source, destination: out });
    assert.equal(result.files, 2);
    assert.equal(result.bytes, 6);
    assert.equal(result.skipped, 1);
    const oversize = join(dir, "snap-too-big");
    await assert.rejects(snapshotWorkspace({ source, destination: oversize, maxBytes: 1 }), /exceeds/);
    assert.equal(existsSync(oversize), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
