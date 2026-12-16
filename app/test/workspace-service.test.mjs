import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";
import {
  createFolderWorkspace,
  createGitWorkspace,
  validateWorkspacePath,
  workspaceBindBlocker,
  workspaceState,
} from "../workspaces.mjs";

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-workspace-service-"));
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

test("validateWorkspacePath rejects escapes and accepts a worktree root", (t) => {
  const { dir } = tempStore(t);
  assert.match(validateWorkspacePath({ path: "relative/path", dataDir: dir }).error, /absolute/);
  assert.match(validateWorkspacePath({ path: dir, dataDir: dir }).error, /data directory/);
  const okDir = join(dir, "worktrees", "x");
  mkdirSync(okDir, { recursive: true });
  assert.deepEqual(validateWorkspacePath({ path: okDir, dataDir: dir }), { ok: true });
});

test("createGitWorkspace creates a worktree and records provider/branch", (t) => {
  const { store, dir } = tempStore(t);
  const repo = makeGitRepo(t, dir);
  const result = createGitWorkspace({
    store,
    repoPath: repo,
    taskId: "task-1",
    label: "task-1",
    rootDir: join(dir, "worktrees"),
    ownerId: store.human.id,
    tenantId: "default",
  });
  assert.ok(result.workspace);
  assert.equal(result.workspace.provider, "git");
  assert.equal(result.workspace.repo, repo);
  assert.ok(result.workspace.branch.startsWith("agent/task-1/"));
  assert.equal(workspaceState(result.workspace), "ready");
});

test("createFolderWorkspace records a folder without git", (t) => {
  const { store, dir } = tempStore(t);
  const folder = join(dir, "worktrees", "docs");
  mkdirSync(folder, { recursive: true });
  const result = createFolderWorkspace({
    store,
    path: folder,
    name: "docs",
    taskId: "task-2",
    ownerId: store.human.id,
    tenantId: "default",
  });
  assert.equal(result.workspace.provider, "folder");
  assert.equal(result.workspace.taskId, "task-2");
});

test("workspaceBindBlocker rejects agent homes and tenant mismatches", (t) => {
  const { dir } = tempStore(t);
  const agentHome = join(dir, "agents", "bot");
  mkdirSync(agentHome, { recursive: true });
  assert.match(
    workspaceBindBlocker({
      workspace: { id: "ws", path: agentHome, tenantId: "default" },
      dataDir: dir,
      tenantId: "default",
    }),
    /data directory/,
  );
  const okDir = join(dir, "worktrees", "x");
  mkdirSync(okDir, { recursive: true });
  assert.equal(
    workspaceBindBlocker({
      workspace: { id: "ws2", path: okDir, tenantId: "default" },
      dataDir: dir,
      tenantId: "default",
    }),
    null,
  );
  assert.match(
    workspaceBindBlocker({
      workspace: { id: "ws3", path: okDir, tenantId: "acme" },
      dataDir: dir,
      tenantId: "default",
    }),
    /not found/,
  );
});
