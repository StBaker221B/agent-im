import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnStore } from "../turns.mjs";

test("turn trace persists and survives a restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-turns-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "turns.json");
  const store = new TurnStore(path);
  const turn = store.create({
    roomId: "!room:test",
    triggerEventId: "$event",
    agentId: "@agent:test",
  });
  store.update(turn.id, { status: "running" });
  store.update(turn.id, {
    status: "sent",
    trace: {
      text: "收到 M2，继续验证。",
      tools: [{ name: "Read", input: { file_path: "a.png" }, at: 1 }],
    },
  });

  const reopened = new TurnStore(path);
  const saved = reopened.get(turn.id);
  assert.equal(saved.trace.text, "收到 M2，继续验证。");
  assert.equal(saved.trace.tools[0].name, "Read");
});

test("turn lane identity persists for tool-gate resolution", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-turns-lane-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "turns.json");
  const store = new TurnStore(path);
  const turn = store.create({
    roomId: "!room:test",
    triggerEventId: "$lane-event",
    agentId: "@agent:test",
    parallelism: 2,
  });
  store.update(turn.id, {
    status: "running",
    laneKey: "@agent:test|!room:test|main",
    slotId: "lane-session-1",
    epoch: "1:2",
    baseVersion: 0,
    usage: { input_tokens: 10, output_tokens: 4 },
    costUsd: 0.25,
  });
  const saved = new TurnStore(path).get(turn.id);
  assert.equal(saved.laneKey, "@agent:test|!room:test|main");
  assert.equal(saved.slotId, "lane-session-1");
  assert.equal(saved.epoch, "1:2");
  assert.equal(saved.parallelism, 2);
  assert.equal(saved.baseVersion, 0);
  assert.equal(saved.usage.input_tokens, 10);
  assert.equal(saved.costUsd, 0.25);
  store.update(turn.id, {
    status: "failed",
    error: "interrupted",
    errorCode: "interrupted",
  });
  assert.equal(new TurnStore(path).get(turn.id).errorCode, "interrupted");
});

test("reopen moves a failed turn back to received exactly once", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-turns-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TurnStore(join(dir, "turns.json"));
  const turn = store.create({
    roomId: "!room:test",
    triggerEventId: "$event",
    agentId: "@agent:test",
  });
  store.update(turn.id, { status: "running" });
  store.update(turn.id, { status: "failed", error: "boom" });

  const reopened = store.reopen(turn.id, "manual");
  assert.equal(reopened.status, "received");
  assert.equal(reopened.error, null);
  assert.equal(reopened.attempts, 1);
  assert.equal(store.reopen(turn.id, "again"), null, "received turns are not reopened again");
});

test("turn store prunes oldest completed turns up to maxTurns but keeps active ones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-turns-prune-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TurnStore(join(dir, "turns.json"), { maxTurns: 3 });
  for (let index = 0; index < 5; index += 1) {
    const turn = store.create({
      roomId: "!room:test",
      triggerEventId: `$event-${index}`,
      agentId: "@agent:test",
    });
    store.update(turn.id, { status: "running" });
    store.update(turn.id, { status: "sent" });
  }
  assert.equal(store.list().length, 3);

  const active = store.create({
    roomId: "!room:test",
    triggerEventId: "$active",
    agentId: "@agent:test",
  });
  store.update(active.id, { status: "running" });
  assert.equal(store.get(active.id).status, "running");
  assert.ok(store.list().some((turn) => turn.id === active.id));
});

test("markStale with olderThanMs 0 marks a fresh running turn immediately", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-turns-stale-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TurnStore(join(dir, "turns.json"));
  const turn = store.create({ roomId: "!room:test", triggerEventId: "$fresh", agentId: "@agent:test" });
  store.update(turn.id, { status: "running" });
  const changed = store.markStale({ olderThanMs: 0 });
  assert.equal(changed, 1);
  assert.equal(store.get(turn.id).status, "unknown");
});
