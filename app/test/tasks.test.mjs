import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, nextCronAfter } from "../tasks.mjs";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "agentim-tasks-"));
  return { dir, path: join(dir, "tasks.json"), store: new TaskStore(join(dir, "tasks.json")) };
}

test("task ledger persists tasks across reloads", () => {
  const { dir, path, store } = tempStore();
  try {
    const task = store.create({ title: "月度对账", owner: "@a:localhost", roomId: "!r" });
    assert.equal(store.list().length, 1);
    assert.equal(store.get(task.id).title, "月度对账");
    const reloaded = new TaskStore(path);
    assert.equal(reloaded.get(task.id).owner, "@a:localhost");
    assert.equal(reloaded.get(task.id).status, "pending");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("due tasks dispatch once and become active", () => {
  const { dir, store } = tempStore();
  try {
    const past = store.create({ title: "到期", dueAt: new Date(Date.now() - 1000).toISOString() });
    store.create({ title: "未来", dueAt: new Date(Date.now() + 60_000).toISOString() });
    assert.deepEqual(
      store.due().map((t) => t.id),
      [past.id],
    );
    store.dispatch(past.id);
    assert.equal(store.get(past.id).status, "active");
    assert.equal(store.due().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recurring tasks schedule the next run after dispatch", () => {
  const { dir, store } = tempStore();
  try {
    const task = store.create({
      title: "巡检",
      dueAt: new Date(Date.now() - 1000).toISOString(),
      intervalMinutes: 30,
    });
    store.dispatch(task.id);
    const next = store.get(task.id);
    assert.equal(next.status, "pending");
    assert.ok(Date.parse(next.dueAt) > Date.now());
    assert.equal(store.due().length, 0);
    assert.match(next.checkpoints.at(-1).text, /next/);
    assert.throws(() => store.update(task.id, { intervalMinutes: -1 }), /bad intervalMinutes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cron computes the next local minute and dispatches to the next run", () => {
  const from = new Date(2026, 10, 18, 8, 0, 0); // local time
  const next = new Date(nextCronAfter("0 9 * * 1-5", from.getTime()));
  assert.equal(next.getDate(), 18);
  assert.equal(next.getHours(), 9);
  assert.equal(next.getMinutes(), 0);

  const { dir, store } = tempStore();
  try {
    const task = store.create({ title: "早报", cron: "0 9 * * 1-5" });
    assert.equal(task.cron, "0 9 * * 1-5");
    assert.ok(task.dueAt);
    store.dispatch(task.id);
    assert.ok(Date.parse(store.get(task.id).dueAt) > Date.now());
    assert.throws(() => store.create({ title: "bad", intervalMinutes: 5, cron: "* * * * *" }), /not both/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed tasks retry with backoff then escalate", () => {
  const { dir, store } = tempStore();
  try {
    const task = store.create({
      title: "重试任务",
      dueAt: new Date(Date.now() - 1000).toISOString(),
      maxRetries: 2,
      retryBackoffMinutes: 1,
    });
    store.dispatch(task.id);
    store.scheduleRetry(task.id, "boom");
    let current = store.get(task.id);
    assert.equal(current.status, "pending");
    assert.equal(current.retryCount, 1);
    assert.ok(Date.parse(current.dueAt) > Date.now());
    store.scheduleRetry(task.id, "boom again");
    current = store.get(task.id);
    assert.equal(current.retryCount, 2);
    store.scheduleRetry(task.id, "last failure");
    current = store.get(task.id);
    assert.equal(current.status, "failed");
    assert.equal(current.needsAttention, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markStale flags active tasks after a restart threshold", () => {
  const { dir, store } = tempStore();
  try {
    const task = store.create({ title: "长任务", dueAt: new Date().toISOString() });
    store.dispatch(task.id);
    assert.equal(store.markStale(Date.now()), 0);
    assert.equal(store.markStale(Date.now() + 31 * 60_000), 1);
    assert.equal(store.get(task.id).needsAttention, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup recovery requeues interrupted local tasks and leaves remote tasks active", () => {
  const { dir, path, store } = tempStore();
  try {
    const dueAt = new Date(Date.now() - 1000).toISOString();
    const local = store.create({ title: "local task", owner: "@local:test", dueAt });
    const remote = store.create({ title: "remote task", owner: "@remote:test", dueAt });
    store.dispatch(local.id);
    store.dispatch(remote.id);
    store.update(local.id, {
      claim: {
        agentId: "@local:test",
        leaseUntil: Date.now() + 60_000,
        claimedAt: new Date().toISOString(),
      },
    });

    const reloaded = new TaskStore(path);
    const result = reloaded.recoverInterruptedActive({
      shouldRecover: (task) => task.owner === "@local:test",
    });
    assert.deepEqual(result.recovered, [local.id]);
    assert.deepEqual(result.failed, []);
    assert.equal(reloaded.get(local.id).status, "pending");
    assert.equal(reloaded.get(local.id).claim, null);
    assert.equal(reloaded.get(local.id).retryCount, 1);
    assert.equal(
      reloaded.due().some((task) => task.id === local.id),
      true,
    );
    assert.equal(reloaded.get(remote.id).status, "active");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup recovery uses the retry budget and stops a repeatedly interrupted task", () => {
  const { dir, store } = tempStore();
  try {
    const task = store.create({
      title: "crash loop task",
      owner: "@local:test",
      maxRetries: 0,
    });
    store.dispatch(task.id);
    const result = store.recoverInterruptedActive();
    assert.equal(result.recovered.length, 0);
    assert.deepEqual(result.failed, [task.id]);
    assert.equal(store.get(task.id).status, "failed");
    assert.equal(store.get(task.id).needsAttention, true);
    assert.match(store.get(task.id).lastError, /restart/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoints append and invalid updates are rejected", () => {
  const { dir, store } = tempStore();
  try {
    const task = store.create({ title: "长任务", dueAt: new Date().toISOString() });
    store.addCheckpoint(task.id, "完成第一步", "@human");
    assert.equal(store.get(task.id).checkpoints.length, 1);
    store.update(task.id, { status: "failed" });
    assert.equal(store.get(task.id).status, "failed");
    assert.throws(() => store.update(task.id, { status: "nope" }), /bad status/);
    assert.throws(() => store.update(task.id, { dueAt: "not-a-date" }), /bad dueAt/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task dependencies gate dispatch readiness", () => {
  const { dir, store } = tempStore();
  try {
    const first = store.create({ title: "first" });
    const second = store.create({ title: "second", dependsOn: [first.id, first.id] });
    assert.deepEqual(second.dependsOn, [first.id]);
    assert.equal(store.dependenciesReady(first), true);
    assert.equal(store.dependenciesReady(second), false);
    store.update(first.id, { status: "done" });
    assert.equal(store.dependenciesReady(second), true);
    store.update(second.id, { dependsOn: null });
    assert.deepEqual(store.get(second.id).dependsOn, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("awaiting tasks are not due and can be manually resumed", () => {
  const { dir, store } = tempStore();
  try {
    const task = store.create({ title: "等人类", dueAt: new Date(Date.now() - 1000).toISOString() });
    store.update(task.id, { status: "awaiting", needsAttention: true });
    assert.equal(store.get(task.id).status, "awaiting");
    assert.equal(store.due().length, 0);
    store.update(task.id, { status: "active", needsAttention: false });
    assert.equal(store.get(task.id).status, "active");
    assert.equal(store.due().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task revision increments on persisted mutations and reports previous status", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-tasks-revision-"));
  const changes = [];
  try {
    const store = new TaskStore(join(dir, "tasks.json"), {
      onChange: (task, action, meta) => changes.push({ task, action, meta }),
    });
    const task = store.create({ title: "Revisioned" });
    assert.equal(task.revision, 1);
    store.update(task.id, { status: "active" });
    assert.equal(store.get(task.id).revision, 2);
    assert.equal(changes.at(-1).meta.previousStatus, "pending");
    store.dispatch(task.id, "test");
    assert.equal(store.get(task.id).revision, 3);
    store.addCheckpoint(task.id, "checkpoint", "test");
    assert.equal(store.get(task.id).revision, 4);
    store.update(task.id, { status: "done" });
    assert.equal(store.get(task.id).revision, 5);
    assert.equal(changes.at(-1).meta.previousStatus, "active");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
