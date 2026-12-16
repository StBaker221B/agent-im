import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatBytes, scanWorkspace } from "../workspace-usage.mjs";

test("scanWorkspace counts nested files and bytes with a file cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentim-ws-"));
  try {
    mkdirSync(join(root, "a", "b"), { recursive: true });
    writeFileSync(join(root, "x.txt"), "12345");
    writeFileSync(join(root, "a", "y.txt"), "abc");
    writeFileSync(join(root, "a", "b", "z.txt"), "z");
    const all = await scanWorkspace(root);
    assert.equal(all.files, 3);
    assert.equal(all.bytes, 9);
    assert.equal(all.truncated, false);
    const capped = await scanWorkspace(root, { maxFiles: 1 });
    assert.equal(capped.files, 1);
    assert.equal(capped.truncated, true);
    const missing = await scanWorkspace(join(root, "nope"));
    assert.equal(missing.files, 0);
    assert.equal(missing.bytes, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("formatBytes is human readable", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1024 ** 2), "1.0 MB");
  assert.equal(formatBytes(1024 ** 3), "1.00 GB");
});
