import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../tasks.mjs";
import { stableDecomposeKey } from "../task-wiring.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-task-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempStore(t) {
  return new TaskStore(join(tempDir(t), "tasks.json"));
}

test("task store prunes oldest closed tasks but keeps open work", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-task-prune-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TaskStore(join(dir, "tasks.json"), { maxTerminalTasks: 2 });
  for (let index = 0; index < 4; index += 1) {
    const done = store.create({ title: `done-${index}` });
    store.update(done.id, { status: "done" });
  }
  assert.equal(store.list().filter((task) => task.status === "done").length, 2);

  const blocked = store.create({ title: "blocked" });
  store.update(blocked.id, { status: "blocked", needsAttention: true });
  assert.ok(store.get(blocked.id));
});

test("resolving the last awaiting question resumes the task", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "resolve" });
  store.addQuestion(task.id, "first?", "@a:test");
  store.addQuestion(task.id, "second?", "@b:test");
  assert.ok(store.resolveQuestion(task.id, 0, "human"));
  assert.equal(store.get(task.id).status, "awaiting");
  assert.equal(store.get(task.id).needsAttention, true);
  store.resolveQuestion(task.id, 1, "human");
  const resumed = store.get(task.id);
  assert.equal(resumed.status, "pending");
  assert.equal(resumed.needsAttention, false);
  assert.ok(resumed.dueAt);
  assert.equal(store.resolveQuestion(task.id, 0, "human"), null);
});

test("task store records multiple awaiting questions without duplicates", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "questions" });
  store.addQuestion(task.id, "which branch?", "@a:test");
  store.addQuestion(task.id, "which branch?", "@a:test");
  store.addQuestion(task.id, "what time?", "@b:test");
  const updated = store.get(task.id);
  assert.equal(updated.status, "awaiting");
  assert.equal(updated.needsAttention, true);
  assert.equal(updated.questions.length, 2);
  assert.equal(updated.lastError, "what time?");
});

test("cancelled and done tasks clear needsAttention", (t) => {
  const store = tempStore(t);
  const cancelled = store.create({ title: "cancelled" });
  store.update(cancelled.id, { status: "blocked", needsAttention: true });
  store.update(cancelled.id, { status: "cancelled" });
  assert.equal(store.get(cancelled.id).needsAttention, false);

  const done = store.create({ title: "done" });
  store.update(done.id, { status: "done", needsAttention: true });
  assert.equal(store.get(done.id).needsAttention, false);
});

test("new tasks default assignee and claim to null", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "plain" });
  assert.equal(task.assignee, null);
  assert.equal(task.claim, null);
});

test("assignee and claim persist through create and update", (t) => {
  const store = tempStore(t);
  const leaseUntil = Date.now() + 60_000;
  const task = store.create({
    title: "claimed",
    assignee: "coder",
    claim: { agentId: "coder", claimedAt: "2026-12-09T00:00:00.000Z", leaseUntil },
  });
  assert.equal(task.assignee, "coder");
  assert.deepEqual(task.claim, {
    agentId: "coder",
    claimedAt: "2026-12-09T00:00:00.000Z",
    leaseUntil,
    workspaceId: null,
    mode: "rw",
    epoch: 0,
  });

  store.update(task.id, { assignee: "reviewer", claim: null });
  assert.equal(store.get(task.id).assignee, "reviewer");
  assert.equal(store.get(task.id).claim, null);

  store.update(task.id, { assignee: null });
  assert.equal(store.get(task.id).assignee, null);
});

test("assignee and claim are validated", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "validated" });
  assert.throws(() => store.create({ title: "x", assignee: "" }), /assignee/);
  assert.throws(() => store.create({ title: "x", assignee: 42 }), /assignee/);
  assert.throws(() => store.update(task.id, { claim: {} }), /claim\.agentId/);
  assert.throws(() => store.update(task.id, { claim: { agentId: "a" } }), /claim\.leaseUntil/);
  assert.throws(
    () => store.update(task.id, { claim: { agentId: "a", leaseUntil: "soon" } }),
    /claim\.leaseUntil/,
  );
  assert.throws(() => store.update(task.id, { claim: [] }), /claim must be an object/);
});

test("new tasks default the graph fields", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "graph defaults" });
  assert.equal(task.parentId, null);
  assert.equal(task.depth, 0);
  assert.equal(task.acceptance, null);
  assert.deepEqual(task.artifactIds, []);
  assert.equal(task.kind, "task");
  assert.equal(task.verifiedAt, null);
  assert.equal(task.verifiedBy, null);
  assert.equal(task.verification, null);
  assert.equal(task.archivedAt, null);
  assert.equal(task.roomProvisioned, false);
});

test("string acceptance normalizes to an object and object acceptance round-trips", (t) => {
  const store = tempStore(t);
  const stringTask = store.create({ title: "string acceptance", acceptance: "  集成测试全绿  " });
  assert.deepEqual(stringTask.acceptance, { text: "集成测试全绿" });

  const objectTask = store.create({
    title: "object acceptance",
    acceptance: { text: " 产物已登记 ", requireArtifact: true, verifier: "@reviewer:hs" },
  });
  assert.deepEqual(objectTask.acceptance, {
    text: "产物已登记",
    requireArtifact: true,
    verifier: "@reviewer:hs",
  });

  // "true" is accepted at the store boundary; false-ish values are dropped.
  const stringTrue = store.create({
    title: "string true",
    acceptance: { text: "x", requireArtifact: "true" },
  });
  assert.equal(stringTrue.acceptance.requireArtifact, true);
  const stringFalse = store.create({
    title: "string false",
    acceptance: { text: "x", requireArtifact: "false" },
  });
  assert.equal("requireArtifact" in stringFalse.acceptance, false);
  assert.equal(store.create({ title: "empty acceptance", acceptance: "  " }).acceptance, null);

  store.update(stringTask.id, { acceptance: null });
  assert.equal(store.get(stringTask.id).acceptance, null);
});

test("artifactIds dedupe, trim, and cap at 50", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "artifacts", artifactIds: ["a", " a ", "b", ""] });
  assert.deepEqual(task.artifactIds, ["a", "b"]);
  const many = store.create({
    title: "many",
    artifactIds: Array.from({ length: 60 }, (_, index) => `a${index}`),
  });
  assert.equal(many.artifactIds.length, 50);
  assert.equal(many.artifactIds[49], "a49");
});

test("graph fields are validated", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "validated graph fields" });
  assert.throws(() => store.create({ title: "x", kind: "urgent" }), /bad kind/);
  assert.throws(() => store.create({ title: "x", depth: 9 }), /bad depth/);
  assert.throws(() => store.create({ title: "x", depth: 1.5 }), /bad depth/);
  assert.throws(() => store.create({ title: "x", depth: -1 }), /bad depth/);
  assert.throws(() => store.create({ title: "x", parentId: 7 }), /parentId/);
  assert.throws(() => store.create({ title: "x", acceptance: 42 }), /acceptance/);
  assert.throws(
    () => store.create({ title: "x", acceptance: { requireArtifact: true } }),
    /acceptance\.text/,
  );
  assert.throws(() => store.create({ title: "x", artifactIds: "a" }), /artifactIds/);
  assert.throws(() => store.create({ title: "x", artifactIds: [1] }), /artifactIds/);
  assert.throws(() => store.update(task.id, { kind: "nope" }), /bad kind/);
  assert.throws(() => store.update(task.id, { depth: 100 }), /bad depth/);
  assert.throws(() => store.update(task.id, { verifiedAt: "not-a-date" }), /verifiedAt/);
  // "work" is the legacy marker/planner alias and lands as "task".
  assert.equal(store.create({ title: "work alias", kind: "work" }).kind, "task");
  assert.equal(store.create({ title: "group", kind: "group" }).kind, "group");
});

test("roomProvisioned is strict about booleans", (t) => {
  const store = tempStore(t);
  assert.equal(store.create({ title: "rp true", roomProvisioned: true }).roomProvisioned, true);
  assert.equal(store.create({ title: "rp str true", roomProvisioned: "true" }).roomProvisioned, true);
  const falseStr = store.create({ title: "rp str false", roomProvisioned: "false" });
  assert.equal(falseStr.roomProvisioned, false);
  assert.equal(store.create({ title: "rp zero", roomProvisioned: 0 }).roomProvisioned, false);
  store.update(falseStr.id, { roomProvisioned: "false" });
  assert.equal(store.get(falseStr.id).roomProvisioned, false);
  store.update(falseStr.id, { roomProvisioned: "true" });
  assert.equal(store.get(falseStr.id).roomProvisioned, true);
});

test("parent/depth/kind cross-checks keep the tree consistent", (t) => {
  const store = tempStore(t);
  const parent = store.create({ title: "parent" });
  assert.equal(parent.kind, "task");

  // A child promotes a task-kind parent to group and fills depth.
  const child = store.create({ title: "child", parentId: parent.id });
  assert.equal(child.depth, 1);
  assert.equal(store.get(parent.id).kind, "group");

  // Explicit depth must match the parent.
  assert.throws(() => store.create({ title: "bad depth", parentId: parent.id, depth: 0 }), /depth/);
  assert.equal(store.create({ title: "explicit depth", parentId: parent.id, depth: 1 }).depth, 1);

  // Verify tasks cannot own children.
  const verify = store.create({ title: "verify", kind: "verify" });
  assert.throws(() => store.create({ title: "under verify", parentId: verify.id }), /verify/);

  // A task with children cannot be downgraded to task/verify.
  assert.throws(() => store.update(parent.id, { kind: "task" }), /children cannot be kind task/);
  assert.throws(() => store.update(parent.id, { kind: "verify" }), /children cannot be kind verify/);
  assert.equal(store.update(parent.id, { kind: "group" }).kind, "group");

  // Self-parent and explicit depth mismatch are rejected on update.
  assert.throws(() => store.update(parent.id, { parentId: parent.id }), /own parent/);
  assert.throws(() => store.update(child.id, { depth: 0 }), /depth/);
  // Moving to a root clears the depth unless one is supplied.
  store.update(child.id, { parentId: null });
  assert.equal(store.get(child.id).depth, 0);
});

test("graph fields survive an update and a reload", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "tasks.json");
  const store = new TaskStore(path);
  const task = store.create({ title: "round trip" });
  store.update(task.id, {
    parentId: "task-parent",
    depth: 2,
    acceptance: "全部通过",
    artifactIds: ["artifact-1", "artifact-1", "artifact-2"],
    kind: "verify",
    verifiedAt: "2026-12-09T12:00:00.000Z",
    verifiedBy: "@reviewer:hs",
    verification: { verdict: "pass", evidence: "log" },
    archivedAt: "2026-12-09T13:00:00.000Z",
    roomProvisioned: true,
  });

  const reloaded = new TaskStore(path);
  const saved = reloaded.get(task.id);
  assert.equal(saved.parentId, "task-parent");
  assert.equal(saved.depth, 2);
  assert.deepEqual(saved.acceptance, { text: "全部通过" });
  assert.deepEqual(saved.artifactIds, ["artifact-1", "artifact-2"]);
  assert.equal(saved.kind, "verify");
  assert.equal(saved.verifiedAt, "2026-12-09T12:00:00.000Z");
  assert.equal(saved.verifiedBy, "@reviewer:hs");
  assert.deepEqual(saved.verification, { verdict: "pass", evidence: "log" });
  assert.equal(saved.archivedAt, "2026-12-09T13:00:00.000Z");
  assert.equal(saved.roomProvisioned, true);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 1);
});

test("old tasks without graph fields migrate to defaults", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "tasks.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      tasks: [
        { id: "task-legacy", title: "legacy", status: "pending", dependsOn: [] },
        { id: "task-group", title: "group", status: "pending", dependsOn: [], kind: "group", depth: 2 },
      ],
    }),
  );
  const store = new TaskStore(path);
  const legacy = store.get("task-legacy");
  assert.equal(legacy.parentId, null);
  assert.equal(legacy.depth, 0);
  assert.equal(legacy.acceptance, null);
  assert.deepEqual(legacy.artifactIds, []);
  assert.equal(legacy.kind, "task");
  assert.equal(legacy.verifiedAt, null);
  assert.equal(legacy.verifiedBy, null);
  assert.equal(legacy.verification, null);
  assert.equal(legacy.archivedAt, null);
  assert.equal(legacy.roomProvisioned, false);
  assert.deepEqual(legacy.decompositionKeys, {});
  assert.equal(legacy.verificationFailures, 0);
  assert.deepEqual(legacy.verificationHistory, []);
  // Existing values survive migration untouched.
  assert.equal(store.get("task-group").kind, "group");
  assert.equal(store.get("task-group").depth, 2);

  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.version, 1);
  const savedLegacy = saved.tasks.find((task) => task.id === "task-legacy");
  assert.deepEqual(savedLegacy.artifactIds, []);
  assert.equal(savedLegacy.kind, "task");
  assert.equal(savedLegacy.roomProvisioned, false);
});

test("old tasks without assignee/claim migrate to null without rewriting values", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "tasks.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: "task-old",
          title: "old",
          status: "pending",
          dependsOn: [],
          assignee: "coder",
          claim: { agentId: "coder", claimedAt: "2026-12-08T00:00:00.000Z", leaseUntil: 1000 },
        },
        { id: "task-legacy", title: "legacy", status: "pending", dependsOn: [] },
      ],
    }),
  );
  const store = new TaskStore(path);
  assert.equal(store.get("task-old").assignee, "coder");
  assert.deepEqual(store.get("task-old").claim, {
    agentId: "coder",
    claimedAt: "2026-12-08T00:00:00.000Z",
    leaseUntil: 1000,
    workspaceId: null,
    mode: "rw",
    epoch: 0,
  });
  assert.equal(store.get("task-legacy").assignee, null);
  assert.equal(store.get("task-legacy").claim, null);

  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.version, 1);
  const legacy = saved.tasks.find((task) => task.id === "task-legacy");
  assert.equal(legacy.assignee, null);
  assert.equal(legacy.claim, null);
});

test("createBatch validates every item before mutating the ledger", (t) => {
  const store = tempStore(t);
  const parent = store.create({ title: "parent" });
  assert.equal(store.get(parent.id).kind, "task");
  const before = store.list().length;
  assert.throws(
    () =>
      store.createBatch([
        { title: "ok", parentId: parent.id, depth: 1 },
        { title: "", parentId: parent.id, depth: 1 },
      ]),
    /item 2: title required/,
  );
  assert.equal(store.list().length, before);
  assert.equal(store.get(parent.id).kind, "task");
  assert.deepEqual(store.get(parent.id).decompositionKeys, {});
});

test("createBatch records decomposition keys once and reloads them", (t) => {
  const store = tempStore(t);
  const parent = store.create({ title: "parent" });
  const children = store.createBatch(
    [
      { title: "child a", parentId: parent.id, depth: 1 },
      { title: "child b", parentId: parent.id, depth: 1 },
    ],
    { decomposition: { parentId: parent.id, key: "decomp-1" } },
  );
  assert.equal(children.length, 2);
  assert.equal(store.get(parent.id).kind, "group");
  assert.deepEqual(
    store.get(parent.id).decompositionKeys["decomp-1"],
    children.map((child) => child.id),
  );
  assert.throws(
    () =>
      store.createBatch([{ title: "again", parentId: parent.id, depth: 1 }], {
        decomposition: { parentId: parent.id, key: "decomp-1" },
      }),
    (err) => err.code === "decomposition_key",
  );

  const reloaded = new TaskStore(store.path);
  assert.deepEqual(
    reloaded.get(parent.id).decompositionKeys["decomp-1"],
    children.map((child) => child.id),
  );
  assert.equal(reloaded.list().filter((task) => task.parentId === parent.id).length, 2);
});

test("createBatch rolls back memory when save throws", (t) => {
  const store = tempStore(t);
  const parent = store.create({ title: "parent" });
  const before = store.list().length;
  store.save = () => {
    throw new Error("save boom");
  };
  assert.throws(
    () =>
      store.createBatch([{ title: "child", parentId: parent.id, depth: 1 }], {
        decomposition: { parentId: parent.id, key: "k1" },
      }),
    /save boom/,
  );
  assert.equal(store.list().length, before);
  assert.equal(store.get(parent.id).kind, "task");
  assert.deepEqual(store.get(parent.id).decompositionKeys, {});
});

test("createBatch rolls back an unlinked decomposition parent when save throws", (t) => {
  const store = tempStore(t);
  const parent = store.create({ title: "parent" });
  store.update(parent.id, { status: "blocked", needsAttention: true });
  store.save = () => {
    throw new Error("save boom");
  };
  assert.throws(
    () =>
      store.createBatch([{ title: "unlinked child" }], {
        decomposition: { parentId: parent.id, key: "k1" },
      }),
    /save boom/,
  );
  const after = store.get(parent.id);
  assert.equal(after.kind, "task");
  assert.deepEqual(after.decompositionKeys, {});
  assert.equal(after.status, "blocked");
  assert.equal(after.needsAttention, true);
  assert.equal(store.list().filter((task) => task.parentId === parent.id).length, 0);
});

test("creating a child resets awaiting or child-derived blocked parents", (t) => {
  const store = tempStore(t);
  const awaiting = store.create({ title: "awaiting-parent", acceptance: "done means verified" });
  store.update(awaiting.id, { status: "awaiting" });
  store.create({ title: "child-a", parentId: awaiting.id, depth: 1 });
  assert.equal(store.get(awaiting.id).status, "pending");
  assert.equal(store.get(awaiting.id).needsAttention, false);

  const blocked = store.create({ title: "blocked-parent" });
  store.update(blocked.id, { status: "blocked", needsAttention: true, lastError: null });
  store.create({ title: "child-b", parentId: blocked.id, depth: 1 });
  assert.equal(store.get(blocked.id).status, "pending");
  assert.equal(store.get(blocked.id).needsAttention, false);

  // An owner/agent block carries lastError and is not ours to clear.
  const external = store.create({ title: "external-parent" });
  store.update(external.id, { status: "blocked", needsAttention: true, lastError: "owner paused" });
  store.create({ title: "child-c", parentId: external.id, depth: 1 });
  assert.equal(store.get(external.id).status, "blocked");
  assert.equal(store.get(external.id).lastError, "owner paused");
});

test("a deterministic auto key replays instead of duplicating", (t) => {
  const store = tempStore(t);
  const parent = store.create({ title: "parent" });
  const specs = [
    { title: "a", parentId: parent.id, depth: 1 },
    { title: "b", parentId: parent.id, depth: 1 },
  ];
  const key = stableDecomposeKey({ parentId: parent.id, children: specs });
  const first = store.createBatch(specs, { decomposition: { parentId: parent.id, key } });
  // The retry derives the same key from the same specs; the ledger rejects the
  // duplicate batch and the server replays the recorded child ids.
  assert.equal(stableDecomposeKey({ parentId: parent.id, children: specs }), key);
  assert.throws(
    () => store.createBatch(specs, { decomposition: { parentId: parent.id, key } }),
    (err) => err.code === "decomposition_key",
  );
  assert.deepEqual(
    store.get(parent.id).decompositionKeys[key],
    first.map((child) => child.id),
  );
  assert.equal(store.list().filter((task) => task.parentId === parent.id).length, 2);
});

test("createBatch refuses to evict an old decomposition key", (t) => {
  const store = tempStore(t);
  const parent = store.create({ title: "parent" });
  store.get(parent.id).decompositionKeys = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`k${index}`, []]),
  );
  store.save();
  assert.throws(
    () =>
      store.createBatch([{ title: "child", parentId: parent.id, depth: 1 }], {
        decomposition: { parentId: parent.id, key: "k-new" },
      }),
    (err) => err.code === "decomposition_key_limit",
  );
  assert.notEqual(store.get(parent.id).decompositionKeys["k0"], undefined);
  assert.equal(store.get(parent.id).decompositionKeys["k-new"], undefined);
  assert.equal(store.list().filter((task) => task.parentId === parent.id).length, 0);
});

test("decompose resets an awaiting or child-derived blocked parent to pending", (t) => {
  const store = tempStore(t);
  const awaiting = store.create({ title: "awaiting parent" });
  store.update(awaiting.id, { status: "awaiting", lastError: "need human" });
  store.createBatch([{ title: "child", parentId: awaiting.id, depth: 1 }], {
    decomposition: { parentId: awaiting.id, key: "a1" },
  });
  assert.equal(store.get(awaiting.id).status, "pending");
  assert.equal(store.get(awaiting.id).lastError, null);

  const blocked = store.create({ title: "blocked parent" });
  store.update(blocked.id, { status: "blocked", needsAttention: true });
  store.createBatch([{ title: "child", parentId: blocked.id, depth: 1 }], {
    decomposition: { parentId: blocked.id, key: "b1" },
  });
  assert.equal(store.get(blocked.id).status, "pending");
  assert.equal(store.get(blocked.id).needsAttention, false);
});

test("verificationFailed persists, defaults false, and can be cleared", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "verify block" });
  assert.equal(task.verificationFailed, false);
  store.update(task.id, { status: "blocked", needsAttention: true, verificationFailed: true });
  assert.equal(store.get(task.id).verificationFailed, true);
  const reloaded = new TaskStore(store.path);
  assert.equal(reloaded.get(task.id).verificationFailed, true);
  store.update(task.id, { status: "pending", verificationFailed: false });
  assert.equal(store.get(task.id).verificationFailed, false);
});

test("verificationFailures and verificationHistory persist and are validated", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "verified" });
  const history = [{ verdict: "fail", at: "2026-12-09T00:00:00.000Z", by: "@v:hs", failures: [{ at: "x" }] }];
  store.update(task.id, {
    verificationFailures: 1,
    verification: { verdict: "fail", failures: [{ at: "x" }] },
    verificationHistory: history,
  });
  const saved = store.get(task.id);
  assert.equal(saved.verificationFailures, 1);
  assert.deepEqual(saved.verificationHistory, history);
  assert.throws(() => store.update(task.id, { verificationFailures: -1 }), /verificationFailures/);
  assert.throws(() => store.update(task.id, { verificationFailures: "many" }), /verificationFailures/);
  assert.throws(() => store.update(task.id, { verificationHistory: "nope" }), /verificationHistory/);
});
test("failed dependencies block dependents and done unblocks them", (t) => {
  const store = tempStore(t);
  const upstream = store.create({ title: "up" });
  const dependent = store.create({
    title: "down",
    dependsOn: [upstream.id],
    dueAt: new Date(0).toISOString(),
  });
  assert.equal(store.dependenciesReady(dependent), false);

  store.update(upstream.id, { status: "failed", lastError: "boom" });
  assert.equal(store.reconcileDependencies(), 1);
  const blocked = store.get(dependent.id);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.blockedReason, "dependency");
  assert.equal(blocked.needsAttention, true);
  assert.match(blocked.lastError, /failed/);
  assert.deepEqual(store.due(), [], "a dependency-blocked task must not dispatch");

  store.update(upstream.id, { status: "done" });
  assert.equal(store.reconcileDependencies(), 1);
  const unblocked = store.get(dependent.id);
  assert.equal(unblocked.status, "pending");
  assert.equal(unblocked.blockedReason, null);
  assert.equal(unblocked.needsAttention, false);
  assert.equal(unblocked.lastError, null);
});

test("cancelled upstream blocks dependents; manual blocks are left alone", (t) => {
  const store = tempStore(t);
  const upstream = store.create({ title: "up" });
  const dependent = store.create({ title: "down", dependsOn: [upstream.id] });
  store.update(upstream.id, { status: "cancelled" });
  store.reconcileDependencies();
  assert.equal(store.get(dependent.id).status, "blocked");
  assert.equal(store.get(dependent.id).blockedReason, "dependency");

  const manual = store.create({ title: "manual", dependsOn: [upstream.id] });
  store.update(manual.id, { status: "blocked", lastError: "need info" });
  store.update(upstream.id, { status: "done" });
  store.reconcileDependencies();
  assert.equal(store.get(dependent.id).status, "pending", "done upstream unblocks");
  assert.equal(store.get(manual.id).status, "blocked", "manual block is not auto-unblocked");
  assert.equal(store.get(manual.id).blockedReason, null);
});

test("task and claim records expose workspace defaults", (t) => {
  const tasks = tempStore(t);
  const created = tasks.create({ title: "legacy", roomId: "!r:hs" });
  assert.equal(created.workspaceId, null);
  assert.equal(created.workspaceMode, "rw");
  assert.equal(created.claimEpoch, 0);
  const claimed = tasks.update(created.id, {
    claim: { agentId: "a", claimedAt: new Date().toISOString(), leaseUntil: Date.now() + 1000 },
  });
  assert.equal(claimed.claim.workspaceId, null);
  assert.equal(claimed.claim.mode, "rw");
  assert.equal(claimed.claim.epoch, 0);
});

test("recurring tasks cannot bind a workspace", (t) => {
  const tasks = tempStore(t);
  assert.throws(
    () => tasks.create({ title: "cron", intervalMinutes: 5, workspaceId: "ws_1" }),
    /recurring tasks cannot bind a workspace/,
  );
  const recurring = tasks.create({ title: "cron", intervalMinutes: 5 });
  assert.throws(
    () => tasks.update(recurring.id, { workspaceId: "ws_1" }),
    /recurring tasks cannot bind a workspace/,
  );
});

test("remove deletes the task from the ledger", (t) => {
  const store = tempStore(t);
  const task = store.create({ title: "accidental" });
  assert.equal(store.get(task.id)?.id, task.id);
  assert.equal(store.remove(task.id), true);
  assert.equal(store.get(task.id), null);
  assert.equal(
    store.list().some((row) => row.id === task.id),
    false,
  );
  assert.equal(store.remove(task.id), false);
  const reloaded = new TaskStore(store.path);
  assert.equal(reloaded.get(task.id), null);
});
