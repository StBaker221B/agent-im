import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-workspaces-"));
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
    agents: [
      {
        id: "@bot:localhost",
        name: "bot",
        username: "bot",
        displayName: "Bot",
        password: "bot-password",
        accessToken: "bot-token",
        runtime: "script",
        roles: [],
        domains: [],
        systemPrompt: "",
        wakePolicy: "mention_only",
        status: "active",
        agentHome: join(dir, "agents", "bot"),
        cwd: join(dir, "teams", "alpha", "workspace"),
      },
    ],
    rooms: [],
  };
  writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2));
  return { dir, store: new Store({ dataDir: dir }) };
}

test("agent home and team workspace are registered on startup", (t) => {
  const { store } = tempStore(t);
  const workspaces = store.workspaces;
  assert.equal(workspaces.length, 2);
  assert.ok(workspaces.some((workspace) => workspace.kind === "agent" && workspace.path.endsWith("bot")));
  assert.ok(
    workspaces.some(
      (workspace) =>
        workspace.kind === "team" && workspace.path.endsWith(join("teams", "alpha", "workspace")),
    ),
  );
  const reopened = new Store({ dataDir: store.dataDir });
  assert.equal(reopened.workspaces.length, 2);
});

test("addWorkspace dedupes by path and removeWorkspace drops the record", (t) => {
  const { store } = tempStore(t);
  const path = join(store.dataDir, "custom");
  const first = store.addWorkspace({ kind: "room", name: "custom", path });
  const second = store.addWorkspace({ kind: "room", name: "again", path });
  assert.equal(first.id, second.id);
  assert.equal(store.workspaces.filter((workspace) => workspace.path === path).length, 1);
  assert.equal(store.removeWorkspace(first.id), true);
  assert.equal(store.removeWorkspace(first.id), false);
  assert.equal(store.workspace(first.id), null);
});

test("workspace records default to local and keep git fields", (t) => {
  const { store, dir } = tempStore(t);
  assert.equal(store.workspaces[0].provider, "local");
  const git = store.addWorkspace({
    kind: "task",
    name: "wt",
    path: join(dir, "wt"),
    provider: "git",
    repo: "R",
    branch: "B",
    base: "HEAD",
    taskId: "task-1",
  });
  assert.equal(git.provider, "git");
  assert.equal(git.repo, "R");
  assert.equal(git.branch, "B");
  assert.equal(git.taskId, "task-1");
});
