import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";
import { createOrcaWorkspace } from "../orca-workspaces.mjs";

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-orca-"));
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

test("createOrcaWorkspace uses an existing Orca repo and records the worktree", (t) => {
  const { store, dir } = tempStore(t);
  const repo = join(dir, "repo");
  const worktreePath = join(dir, "worktrees", "task-1");
  mkdirSync(repo, { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args[0] === "repo" && args[1] === "list") {
      return { ok: true, result: { repos: [{ id: "repo-1", path: repo }] } };
    }
    if (args[0] === "worktree" && args[1] === "create") {
      return {
        ok: true,
        result: { worktree: { id: `repo-1::${worktreePath}`, path: worktreePath, branch: "orca/task-1" } },
      };
    }
    return { ok: true, result: {} };
  };

  const result = createOrcaWorkspace({
    store,
    repoPath: repo,
    taskId: "task-1",
    label: "task-1",
    ownerId: store.human.id,
    tenantId: "default",
    run,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.workspace.provider, "orca");
  assert.equal(result.workspace.path, worktreePath);
  assert.equal(result.workspace.repo, repo);
  assert.equal(result.workspace.branch, "orca/task-1");
  const create = calls.find((args) => args[0] === "worktree" && args[1] === "create");
  assert.ok(create.includes("--repo"));
  assert.ok(create.includes("id:repo-1"));
  assert.ok(create.includes("--name"));
  assert.ok(create.includes("task-1"));
  assert.ok(create.includes("--no-parent"));
  assert.equal(create.includes("--base-branch"), false);
});

test("createOrcaWorkspace registers an unknown repo and honors a base ref", (t) => {
  const { store, dir } = tempStore(t);
  const repo = join(dir, "repo");
  const worktreePath = join(dir, "worktrees", "task-2");
  mkdirSync(repo, { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args[0] === "repo" && args[1] === "list") return { ok: true, result: { repos: [] } };
    if (args[0] === "repo" && args[1] === "add") {
      return { ok: true, result: { repo: { id: "repo-2", path: repo } } };
    }
    if (args[0] === "worktree" && args[1] === "create") {
      return {
        ok: true,
        result: { worktree: { id: `repo-2::${worktreePath}`, path: worktreePath, branch: "orca/task-2" } },
      };
    }
    return { ok: true, result: {} };
  };

  const result = createOrcaWorkspace({
    store,
    repoPath: repo,
    base: "main",
    taskId: "task-2",
    label: "task-2",
    ownerId: store.human.id,
    tenantId: "default",
    run,
  });
  assert.equal(result.error, undefined);
  assert.ok(calls.some((args) => args[0] === "repo" && args[1] === "add"));
  const create = calls.find((args) => args[0] === "worktree" && args[1] === "create");
  assert.ok(create.includes("--base-branch"));
  assert.ok(create.includes("main"));
});

test("createOrcaWorkspace surfaces Orca errors", (t) => {
  const { store, dir } = tempStore(t);
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const result = createOrcaWorkspace({
    store,
    repoPath: repo,
    taskId: "task-3",
    run: () => {
      throw new Error("orca: Orca is not running");
    },
  });
  assert.match(result.error, /not running/);
});

test("createOrcaWorkspace rejects a worktree inside the app data directory", (t) => {
  const { store, dir } = tempStore(t);
  const repo = join(dir, "repo");
  const badWorktree = join(dir, "agents", "bad");
  mkdirSync(repo, { recursive: true });
  mkdirSync(badWorktree, { recursive: true });
  const run = (args) => {
    if (args[0] === "repo" && args[1] === "list") {
      return { ok: true, result: { repos: [{ id: "repo-1", path: repo }] } };
    }
    return {
      ok: true,
      result: { worktree: { id: "repo-1::bad", path: badWorktree, branch: "orca/bad" } },
    };
  };
  const result = createOrcaWorkspace({
    store,
    repoPath: repo,
    taskId: "task-4",
    run,
  });
  assert.match(result.error, /data directory/);
});
