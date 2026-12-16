import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";
import { TaskStore } from "../tasks.mjs";
import { claimTask, planTaskRelease } from "../task-graph.mjs";
import { createGitWorkspace } from "../workspaces.mjs";
import { resolveExecution } from "../execution-context.mjs";

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-workbench-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = {
    version: 1,
    homeserver: "http://127.0.0.1:8008",
    serverName: "localhost",
    human: {
      id: "@admin:localhost",
      name: "admin",
      displayName: "Admin",
      password: "human-password",
      accessToken: "human-token",
      tenantId: "default",
    },
    agents: [],
    rooms: [],
  };
  writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2));
  return { dir, store: new Store({ dataDir: dir }) };
}

function makeGitRepo(t, dir) {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo, stdio: "pipe" });
  writeFileSync(join(repo, "a.txt"), "a");
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-m", "init"], {
    cwd: repo,
    stdio: "pipe",
  });
  return repo;
}

test("workspace claim executes in the worktree and releases", (t) => {
  const { store, dir } = tempStore(t);
  const tasks = new TaskStore(join(dir, "tasks.json"));
  const repo = makeGitRepo(t, dir);
  const { workspace } = createGitWorkspace({
    store,
    repoPath: repo,
    taskId: "task-1",
    label: "task-1",
    rootDir: join(dir, "worktrees"),
    ownerId: store.human.id,
    tenantId: "default",
  });
  const task = tasks.create({
    title: "write a file",
    roomId: "!r:hs",
    owner: "@bot:localhost",
    workspaceId: workspace.id,
    workspaceMode: "rw",
  });
  const claimed = claimTask(task, "@bot:localhost", {
    workspaceId: workspace.id,
    mode: "rw",
  });
  assert.equal(claimed.error, undefined);
  tasks.update(task.id, claimed.task);

  const resolved = resolveExecution({
    agentId: "@bot:localhost",
    roomId: "!r:hs",
    taskId: task.id,
    tasks: tasks.list(),
    store,
  });
  assert.equal(resolved.execution.cwd, workspace.path);
  assert.equal(resolved.execution.mode, "rw");
  assert.equal(resolved.execution.claimEpoch, 1);
  writeFileSync(join(resolved.execution.cwd, "result.txt"), "ok");

  const released = planTaskRelease({ task: tasks.get(task.id), agentId: "@bot:localhost" });
  assert.equal(released.error, undefined);
  tasks.update(task.id, released.patch);
  assert.equal(tasks.get(task.id).claim, null);
  assert.equal(readFileSync(join(workspace.path, "result.txt"), "utf8"), "ok");
});
