import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "../artifacts.mjs";
import { TaskStore } from "../tasks.mjs";
import { TurnStore } from "../turns.mjs";

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const STORES = [
  {
    label: "artifact store",
    file: "artifacts.json",
    open: (path) => new ArtifactStore({ path }),
  },
  {
    label: "task store",
    file: "tasks.json",
    open: (path) => new TaskStore(path),
  },
  {
    label: "turn store",
    file: "turns.json",
    open: (path) => new TurnStore(path),
  },
];

test("missing store files initialize empty state", (t) => {
  const dir = tempDir(t, "agentim-store-empty-");

  const artifactsPath = join(dir, "artifacts.json");
  assert.deepEqual(new ArtifactStore({ path: artifactsPath }).list(), []);

  const tasksPath = join(dir, "tasks.json");
  assert.deepEqual(new TaskStore(tasksPath).list(), []);
  assert.deepEqual(JSON.parse(readFileSync(tasksPath, "utf8")), { version: 1, tasks: [] });

  const turnsPath = join(dir, "turns.json");
  assert.deepEqual(new TurnStore(turnsPath).list(), []);
  assert.deepEqual(JSON.parse(readFileSync(turnsPath, "utf8")), { version: 1, turns: [] });
});

test("corrupt store files fail closed and are left untouched", (t) => {
  const dir = tempDir(t, "agentim-store-corrupt-");
  for (const { label, file, open } of STORES) {
    const path = join(dir, file);
    const corrupt = '{"version":1,"items":[';
    writeFileSync(path, corrupt);
    assert.throws(
      () => open(path),
      (error) => error instanceof Error && error.message === `invalid ${label}: ${path}`,
      `${label} should reject unreadable JSON`,
    );
    assert.equal(readFileSync(path, "utf8"), corrupt, `${label} must not be overwritten`);
  }
});

test("valid JSON with the wrong record shape fails closed", (t) => {
  const dir = tempDir(t, "agentim-store-shape-");
  const bodies = {
    "artifact store": { version: 1, artifacts: null },
    "task store": { version: 1, tasks: "nope" },
    "turn store": { version: 1 },
  };
  for (const { label, file, open } of STORES) {
    const path = join(dir, file);
    writeFileSync(path, JSON.stringify(bodies[label]));
    assert.throws(
      () => open(path),
      (error) => error instanceof Error && error.message === `invalid ${label}: ${path}`,
      `${label} should reject an unexpected record shape`,
    );
  }
});

test("valid store files round-trip through a reopen", (t) => {
  const dir = tempDir(t, "agentim-store-valid-");

  const artifactsPath = join(dir, "artifacts.json");
  const artifacts = new ArtifactStore({ path: artifactsPath });
  const artifact = artifacts.create({ kind: "pr", ref: "https://example/pr/2", taskId: "task-1" });
  assert.equal(new ArtifactStore({ path: artifactsPath }).get(artifact.id).ref, "https://example/pr/2");

  const tasksPath = join(dir, "tasks.json");
  const tasks = new TaskStore(tasksPath);
  const task = tasks.create({ title: "persist me", owner: "@a:localhost" });
  const reloadedTasks = new TaskStore(tasksPath);
  assert.equal(reloadedTasks.get(task.id).title, "persist me");
  assert.equal(reloadedTasks.get(task.id).owner, "@a:localhost");

  const turnsPath = join(dir, "turns.json");
  const turns = new TurnStore(turnsPath);
  const turn = turns.create({ roomId: "!r", triggerEventId: "$e", agentId: "@a" });
  turns.update(turn.id, { status: "running" });
  assert.equal(new TurnStore(turnsPath).get(turn.id).status, "running");
});

test("valid legacy files without a version field still load", (t) => {
  const dir = tempDir(t, "agentim-store-legacy-");

  const artifactsPath = join(dir, "artifacts.json");
  writeFileSync(
    artifactsPath,
    JSON.stringify({ artifacts: [{ id: "art_legacy", kind: "file", ref: "a.mjs", taskId: "task-1" }] }),
  );
  assert.equal(new ArtifactStore({ path: artifactsPath }).get("art_legacy").ref, "a.mjs");

  const tasksPath = join(dir, "tasks.json");
  writeFileSync(
    tasksPath,
    JSON.stringify({
      tasks: [
        { id: "task-legacy", title: "legacy", status: "pending", updatedAt: "2026-01-01T00:00:00.000Z" },
      ],
    }),
  );
  const tasks = new TaskStore(tasksPath);
  assert.equal(tasks.get("task-legacy").title, "legacy");
  assert.equal(tasks.get("task-legacy").maxRetries, 2);

  const turnsPath = join(dir, "turns.json");
  writeFileSync(
    turnsPath,
    JSON.stringify({
      turns: [{ id: "turn-legacy", roomId: "!r", status: "sent", updatedAt: "2026-01-01T00:00:00.000Z" }],
    }),
  );
  assert.equal(new TurnStore(turnsPath).get("turn-legacy").status, "sent");
});
