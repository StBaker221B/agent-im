import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "../artifacts.mjs";

test("artifacts persist references and validate associations", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-artifacts-"));
  try {
    const path = join(dir, "artifacts.json");
    const store = new ArtifactStore({ path });
    assert.throws(() => store.create({ kind: "file", ref: "" }), /ref required/);
    assert.throws(() => store.create({ kind: "file", ref: "x", taskId: null }), /needs taskId/);
    assert.throws(() => store.create({ kind: "nope", ref: "x", taskId: "t" }), /bad artifact kind/);
    const artifact = store.create({
      kind: "pr",
      ref: "https://example/pr/1",
      title: "PR 1",
      taskId: "task-1",
      createdBy: "usr_a",
    });
    assert.match(artifact.id, /^art_/);
    assert.equal(store.list({ taskId: "task-1" }).length, 1);
    assert.equal(store.list({ roomId: "!r" }).length, 0);
    const reloaded = new ArtifactStore({ path });
    assert.equal(reloaded.get(artifact.id).ref, "https://example/pr/1");
    assert.equal(reloaded.remove(artifact.id), true);
    assert.equal(reloaded.get(artifact.id), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
