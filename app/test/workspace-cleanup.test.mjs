import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyCleanup, previewCleanup } from "../workspace-cleanup.mjs";

const HOUR = 60 * 60 * 1000;

function age(path, ageMs) {
  const stamp = new Date(Date.now() - ageMs);
  utimesSync(path, stamp, stamp);
}

function removeLink(path) {
  try {
    unlinkSync(path);
  } catch {
    rmdirSync(path);
  }
}

test("preview selects stale files, skips protected paths, and apply removes only those files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cleanup-"));
  const root = join(dir, "root");
  try {
    mkdirSync(join(root, "cache", ".git"), { recursive: true });
    mkdirSync(join(root, "cache", "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, "cache", "data", "workspace-snapshots", "snap"), { recursive: true });
    writeFileSync(join(root, "cache", "old.txt"), "old");
    writeFileSync(join(root, "cache", "new.txt"), "new");
    writeFileSync(join(root, "cache", ".git", "config"), "git");
    writeFileSync(join(root, "cache", "node_modules", "pkg", "index.js"), "pkg");
    writeFileSync(join(root, "cache", "data", "workspace-snapshots", "snap", "file.txt"), "snap");
    for (const path of [
      join(root, "cache", "old.txt"),
      join(root, "cache", ".git", "config"),
      join(root, "cache", "node_modules", "pkg", "index.js"),
      join(root, "cache", "data", "workspace-snapshots", "snap", "file.txt"),
    ]) {
      age(path, 2 * HOUR);
    }

    const preview = await previewCleanup({ root, olderThanMs: HOUR, include: ["cache"] });
    assert.equal(preview.count, 1);
    assert.equal(preview.bytes, 3);
    assert.equal(preview.candidates[0].relative, join("cache", "old.txt"));
    assert.equal(preview.candidates[0].type, "file");
    assert.equal(preview.truncated, false);
    const reasons = new Set(preview.skipped.map((item) => item.reason));
    assert.ok(reasons.has("too-new"));
    assert.ok(reasons.has("protected:.git"));
    assert.ok(reasons.has("protected:node_modules"));
    assert.ok(reasons.has("protected:data/workspace-snapshots"));
    assert.equal(existsSync(preview.candidates[0].path), true, "preview must not delete");

    const result = await applyCleanup(preview);
    assert.equal(result.removed.length, 1);
    assert.equal(result.bytes, 3);
    assert.equal(result.refused, 0);
    assert.equal(existsSync(join(root, "cache", "old.txt")), false);
    assert.equal(existsSync(join(root, "cache", "new.txt")), true);
    assert.equal(existsSync(join(root, "cache", ".git", "config")), true);
    assert.equal(existsSync(join(root, "cache", "node_modules", "pkg", "index.js")), true);
    assert.equal(existsSync(join(root, "cache", "data", "workspace-snapshots", "snap", "file.txt")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the snapshot store is protected when root is data or the store itself", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cleanup-snapshots-"));
  const dataRoot = join(dir, "data");
  const storeRoot = join(dataRoot, "workspace-snapshots");
  try {
    mkdirSync(join(storeRoot, "ws1"), { recursive: true });
    const snapshot = join(storeRoot, "ws1", "old.txt");
    writeFileSync(snapshot, "old");
    age(snapshot, 2 * HOUR);

    const fromData = await previewCleanup({
      root: dataRoot,
      olderThanMs: HOUR,
      include: ["workspace-snapshots"],
    });
    assert.equal(fromData.count, 0);
    assert.ok(fromData.skipped.some((item) => item.reason === "protected:data/workspace-snapshots"));

    const fromStore = await previewCleanup({ root: storeRoot, olderThanMs: HOUR, include: ["ws1"] });
    assert.equal(fromStore.count, 0);
    assert.ok(fromStore.skipped.some((item) => item.reason === "protected:data/workspace-snapshots"));

    const result = await applyCleanup(fromStore);
    assert.equal(result.removed.length, 0);
    assert.equal(existsSync(snapshot), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fully stale directory is previewed as one directory candidate and removed whole", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cleanup-dir-"));
  const root = join(dir, "root");
  try {
    mkdirSync(join(root, "pack", "nested"), { recursive: true });
    writeFileSync(join(root, "pack", "a.txt"), "aaaa");
    writeFileSync(join(root, "pack", "nested", "b.txt"), "bb");
    age(join(root, "pack", "a.txt"), 2 * HOUR);
    age(join(root, "pack", "nested", "b.txt"), 2 * HOUR);

    const preview = await previewCleanup({ root, olderThanMs: HOUR, include: ["pack"] });
    assert.equal(preview.count, 1);
    assert.equal(preview.candidates[0].type, "directory");
    assert.equal(preview.candidates[0].relative, "pack");
    assert.equal(preview.bytes, 6);

    const result = await applyCleanup(preview.candidates);
    assert.equal(result.removed.length, 1);
    assert.equal(existsSync(join(root, "pack")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maxBytes keeps the oldest candidates within budget and reports the rest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cleanup-budget-"));
  const root = join(dir, "root");
  try {
    mkdirSync(join(root, "cache"), { recursive: true });
    writeFileSync(join(root, "cache", "small.txt"), "abc");
    writeFileSync(join(root, "cache", "big.txt"), "0123456789ab");
    age(join(root, "cache", "small.txt"), 2 * HOUR);
    age(join(root, "cache", "big.txt"), 4 * HOUR);

    const preview = await previewCleanup({
      root,
      olderThanMs: HOUR,
      maxBytes: 5,
      include: [join("cache", "small.txt"), join("cache", "big.txt")],
    });
    assert.equal(preview.truncated, true);
    assert.equal(preview.count, 1);
    assert.equal(preview.bytes, 3);
    assert.equal(preview.candidates[0].relative, join("cache", "small.txt"));
    assert.ok(preview.skipped.some((item) => item.reason === "max-bytes"));

    const result = await applyCleanup(preview);
    assert.deepEqual(
      result.removed.map((item) => item.relative),
      [join("cache", "small.txt")],
    );
    assert.equal(existsSync(join(root, "cache", "big.txt")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview has no implicit scan and apply refuses candidates that were not previewed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cleanup-unsigned-"));
  const root = join(dir, "root");
  try {
    mkdirSync(root);
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "keep");
    age(victim, 2 * HOUR);

    const empty = await previewCleanup({ root, olderThanMs: HOUR });
    assert.equal(empty.count, 0);
    assert.equal(empty.bytes, 0);
    const emptyResult = await applyCleanup(empty);
    assert.equal(emptyResult.removed.length, 0);
    assert.equal(existsSync(victim), true);

    await assert.rejects(
      applyCleanup([{ root, path: victim, relative: "victim.txt", type: "file", bytes: 4 }]),
      /not produced by previewCleanup/,
    );
    assert.equal(existsSync(victim), true);

    const preview = await previewCleanup({ root, olderThanMs: HOUR, include: ["victim.txt"] });
    assert.equal(preview.count, 1);
    const cloned = JSON.parse(JSON.stringify(preview));
    await assert.rejects(applyCleanup(cloned), /not produced by previewCleanup/);
    assert.equal(existsSync(victim), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview and apply refuse escaped or protected candidate paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cleanup-escape-"));
  const root = join(dir, "root");
  try {
    mkdirSync(join(root, ".git"), { recursive: true });
    const victim = join(root, "victim.txt");
    const outside = join(dir, "outside.txt");
    const protectedFile = join(root, ".git", "config");
    writeFileSync(victim, "keep");
    writeFileSync(outside, "outside");
    writeFileSync(protectedFile, "config");
    age(victim, 2 * HOUR);

    await assert.rejects(
      previewCleanup({ root, olderThanMs: HOUR, include: ["../outside.txt"] }),
      /escapes root/,
    );
    await assert.rejects(
      previewCleanup({ root, olderThanMs: HOUR, include: [resolve(outside)] }),
      /must be relative/,
    );

    const preview = await previewCleanup({ root, olderThanMs: HOUR, include: ["victim.txt"] });
    assert.equal(preview.count, 1);
    preview.candidates[0].path = outside;
    await assert.rejects(applyCleanup(preview), /outside cleanup root/);
    assert.equal(existsSync(outside), true);
    assert.equal(existsSync(victim), true);

    const protectedCandidate = await previewCleanup({ root, olderThanMs: HOUR, include: ["victim.txt"] });
    protectedCandidate.candidates[0].path = protectedFile;
    await assert.rejects(applyCleanup(protectedCandidate), /protected/);
    assert.equal(existsSync(protectedFile), true);
    assert.equal(existsSync(victim), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("symlinks are skipped in preview and refused if swapped in after preview", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-cleanup-link-"));
  const root = join(dir, "root");
  let link = null;
  try {
    mkdirSync(join(root, "target"), { recursive: true });
    mkdirSync(join(dir, "outside"), { recursive: true });
    writeFileSync(join(root, "target", "keep.txt"), "keep");
    writeFileSync(join(dir, "outside", "keep.txt"), "outside");
    try {
      link = join(root, "target-link");
      symlinkSync(join(root, "target"), link, "junction");
    } catch (err) {
      t.skip(`symlinks unavailable: ${err.code ?? err.message}`);
      return;
    }

    const preview = await previewCleanup({ root, olderThanMs: 0, include: ["target-link"] });
    assert.equal(preview.count, 0);
    assert.ok(preview.skipped.some((item) => item.reason === "symlink"));

    mkdirSync(join(root, "box"));
    writeFileSync(join(root, "box", "old.txt"), "old");
    age(join(root, "box", "old.txt"), 2 * HOUR);
    const boxPreview = await previewCleanup({ root, olderThanMs: HOUR, include: ["box"] });
    assert.equal(boxPreview.count, 1);
    assert.equal(boxPreview.candidates[0].type, "directory");
    rmSync(join(root, "box"), { recursive: true, force: true });
    symlinkSync(join(dir, "outside"), join(root, "box"), "junction");

    const result = await applyCleanup(boxPreview);
    assert.equal(result.removed.length, 0);
    assert.ok(result.skipped.some((item) => item.reason === "symlink"));
    assert.equal(existsSync(join(dir, "outside", "keep.txt")), true);
    assert.equal(existsSync(join(root, "target", "keep.txt")), true);
  } finally {
    if (link) {
      try {
        removeLink(link);
      } catch {
        // already gone
      }
    }
    try {
      removeLink(join(root, "box"));
    } catch {
      // not created / already removed
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
