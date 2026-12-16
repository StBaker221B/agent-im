import assert from "node:assert/strict";
import test from "node:test";
import { Engine } from "../src/scheduler.mjs";

function setup({ busMode = false } = {}) {
  const e = new Engine({ now: 0, busMode });
  e.addHuman({ id: "h" });
  e.addAgent({ id: "a", wakePolicy: "mention_only" });
  e.addAgent({ id: "b", wakePolicy: "mention_only" });
  e.addRoom({ id: "r", members: ["h", "a", "b"], joinedAt: 0 });
  e.createThread({ roomId: "r", threadId: "main" });
  return e;
}

test("mention_only wakes on @, human reply, and task owner; not on plain human messages", () => {
  let e = setup();
  let r = e.post({ roomId: "r", threadId: "main", sender: "h", text: "hello" });
  assert.deepEqual(r.wake, []);
  assert.equal(r.granted, null);

  r = e.post({ roomId: "r", threadId: "main", sender: "h", text: "@a", mentions: ["a"] });
  assert.deepEqual(r.wake, ["a"]);

  r = e.post({
    roomId: "r",
    threadId: "main",
    sender: "h",
    text: "task",
    intent: "task",
    taskOwner: "a",
  });
  assert.deepEqual(r.wake, ["a"]);
});

test("human reply wakes the replied agent without an @", () => {
  const e = setup();
  e.agentAct("r", "main", "a", {
    id: "a-msg-1",
    type: "message",
    text: "answer",
    bus: true,
  });
  const r = e.post({
    roomId: "r",
    threadId: "main",
    sender: "h",
    text: "followup",
    replyTo: "a-msg-1",
  });
  assert.deepEqual(r.wake, ["a"]);
});

test("agent reply without @ is an acknowledgement, not a wake", () => {
  const e = setup();
  e.agentAct("r", "main", "a", { id: "a-msg-1", type: "message", text: "answer", bus: true });
  const r = e.post({
    roomId: "r",
    threadId: "main",
    sender: "b",
    text: "agreed",
    replyTo: "a-msg-1",
  });
  assert.deepEqual(r.wake, []);
  assert.equal(r.granted, null);
});

test("agent @ still wakes the target", () => {
  const e = setup();
  const r = e.agentAct("r", "main", "a", {
    id: "a-msg-1",
    type: "message",
    text: "@b take a look",
    mentions: ["b"],
    bus: true,
  });
  assert.deepEqual(r.wake, ["b"]);
});

test("bus mode returns a wake set without a floor grant", () => {
  const e = setup({ busMode: true });
  const r = e.post({
    roomId: "r",
    threadId: "main",
    sender: "h",
    text: "@a @b",
    mentions: ["a", "b"],
  });
  assert.deepEqual(r.wake.sort(), ["a", "b"]);
  assert.equal(r.granted, null);
  assert.equal(e.getThread("r", "main").floor.holder, null);
  assert.deepEqual(e.getThread("r", "main").floor.queue, []);
});

test("bus mode lets an agent reply without holding the floor", () => {
  const e = setup({ busMode: true });
  const r = e.agentAct("r", "main", "a", {
    id: "a-msg-1",
    type: "message",
    text: "parallel reply",
    bus: true,
  });
  assert.equal(r.accepted, true);
  assert.equal(e.getThread("r", "main").floor.holder, null);
});
