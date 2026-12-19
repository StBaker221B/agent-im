import test from "node:test";
import assert from "node:assert/strict";
import { LANE_PRIORITY, LaneScheduler, laneKeyFor } from "../src/lane-scheduler.mjs";

const human = (id, extra = {}) => ({
  id,
  roomId: "!r",
  threadId: "t",
  sender: "@human:fake",
  senderKind: "human",
  text: id,
  mentions: [],
  createdAt: 1,
  ...extra,
});

const job = (agentId, roomId, trigger, protectedEntries = []) => ({
  agentId,
  roomId,
  threadId: "main",
  trigger,
  protectedEntries,
});

test("queue-fair-rotation-three-lanes", () => {
  const scheduler = new LaneScheduler({
    nodeParallelism: 3,
    parallelismFor: () => 1,
  });
  for (const roomId of ["!a", "!b", "!c"]) {
    assert.equal(
      scheduler.enqueue(job("@agent", roomId, human(`${roomId}-event`, { roomId }))).status,
      "queued",
    );
  }
  const first = scheduler.next();
  assert.equal(first.roomId, "!a");
  scheduler.complete(first.slotId);
  const second = scheduler.next();
  assert.equal(second.roomId, "!b");
  scheduler.complete(second.slotId);
  const third = scheduler.next();
  assert.equal(third.roomId, "!c");
});

test("duplicate trigger is idempotent across active, waiting and coalesced work", () => {
  const scheduler = new LaneScheduler({
    nodeParallelism: 2,
    parallelismFor: () => 2,
  });
  const activeTrigger = human("$active", { roomId: "!a" });
  const waitingTrigger = human("$waiting", { roomId: "!b" });
  const coalescedTrigger = human("$coalesced", { roomId: "!a" });
  assert.equal(scheduler.enqueue(job("@agent", "!a", activeTrigger)).status, "queued");
  const active = scheduler.next();
  assert.equal(active.job.trigger.id, "$active");
  assert.equal(scheduler.enqueue(job("@agent", "!b", waitingTrigger)).status, "queued");
  assert.equal(scheduler.enqueue(job("@agent", "!a", coalescedTrigger)).status, "coalesced");

  for (const trigger of [activeTrigger, waitingTrigger, coalescedTrigger]) {
    const duplicate = scheduler.enqueue(job("@agent", trigger.roomId, trigger));
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.reason, "trigger_already_scheduled");
    assert.equal(duplicate.eventId, trigger.id);
  }
  assert.equal(scheduler.snapshot().activeSlots, 1);
  assert.equal(
    scheduler.snapshot().lanes.reduce((sum, lane) => sum + lane.waiting, 0),
    1,
  );
  assert.equal(scheduler.snapshot().lanes.filter((lane) => lane.coalesced).length, 1);
});

test("queue-cap-and-node-cap-recover", () => {
  const scheduler = new LaneScheduler({
    maxLaneDepth: 3,
    nodeParallelism: 2,
    parallelismFor: () => 2,
  });
  for (const roomId of ["!a", "!b", "!c"]) {
    scheduler.enqueue(job("@agent", roomId, human(`${roomId}-event`, { roomId })));
  }
  const first = scheduler.next();
  const second = scheduler.next();
  assert.equal(first.agentId, "@agent");
  assert.equal(second.agentId, "@agent");
  assert.equal(scheduler.snapshot().nodeActive, 2);
  assert.equal(scheduler.next(), null);
  scheduler.complete(first.slotId);
  const recovered = scheduler.next();
  assert.ok(recovered);
  assert.equal(scheduler.snapshot().nodeActive, 2);
});

test("queue-overflow-protected-first", () => {
  const scheduler = new LaneScheduler({
    maxLaneDepth: 1,
    nodeParallelism: 1,
    parallelismFor: () => 1,
  });
  const activeTrigger = human("$active", { mentions: ["@agent"] });
  scheduler.enqueue(job("@agent", "!r", activeTrigger));
  const active = scheduler.next();
  assert.ok(active);

  const taskTrigger = human("$task", { taskId: "task-1", intent: "task" });
  assert.equal(scheduler.enqueue(job("@agent", "!r", taskTrigger)).status, "queued");
  const overflow = scheduler.enqueue(job("@agent", "!r", human("$ordinary")));
  assert.equal(overflow.status, "overflow");

  const protectedTrigger = human("$protected", { mentions: ["@agent"] });
  const coalesced = scheduler.enqueue(job("@agent", "!r", protectedTrigger));
  assert.equal(coalesced.status, "coalesced");
  assert.deepEqual(coalesced.protectedEventIds, ["$active", "$protected"]);
  scheduler.complete(active.slotId);

  const next = scheduler.next();
  assert.equal(next.job.priority, LANE_PRIORITY.protected);
  assert.equal(next.job.trigger.id, "$protected");
  assert.deepEqual(next.job.protectedEventIds, ["$active", "$protected"]);
});

test("interrupt-old-call-vs-all", () => {
  const scheduler = new LaneScheduler({
    nodeParallelism: 2,
    parallelismFor: () => 2,
  });
  scheduler.enqueue(job("@agent", "!a", human("$a", { roomId: "!a" })));
  scheduler.enqueue(job("@agent", "!b", human("$b", { roomId: "!b" })));
  const a = scheduler.next();
  const b = scheduler.next();
  const laneCancel = scheduler.cancel({
    scope: "lane",
    agentId: "@agent",
    roomId: "!a",
    threadId: "main",
  });
  assert.deepEqual(
    laneCancel.cancelledSlots.map((slot) => slot.slotId),
    [a.slotId],
  );
  assert.equal(scheduler.activeFor("@agent").length, 1);
  assert.equal(scheduler.activeFor("@agent")[0].slotId, b.slotId);

  const agentCancel = scheduler.cancel({ scope: "agent", agentId: "@agent" });
  assert.deepEqual(
    agentCancel.cancelledSlots.map((slot) => slot.slotId),
    [b.slotId],
  );
  assert.equal(scheduler.snapshot().activeSlots, 0);
});

test("turnId cancel targets one active turn and preserves waiting/coalesced work", () => {
  const scheduler = new LaneScheduler({
    nodeParallelism: 2,
    parallelismFor: () => 2,
  });
  scheduler.enqueue(job("@agent", "!a", human("$a1", { roomId: "!a" })));
  scheduler.enqueue(job("@agent", "!b", human("$b1", { roomId: "!b" })));
  const a = scheduler.next();
  const b = scheduler.next();
  a.turnId = "turn-a";
  b.turnId = "turn-b";
  scheduler.enqueue(job("@agent", "!a", human("$a2", { roomId: "!a" })));
  const cancelled = scheduler.cancel({
    scope: "lane",
    agentId: "@agent",
    roomId: "!a",
    threadId: "main",
    turnId: "turn-a",
  });
  assert.deepEqual(
    cancelled.cancelledSlots.map((slot) => slot.slotId),
    [a.slotId],
  );
  assert.equal(
    scheduler.activeFor("@agent").some((slot) => slot.slotId === b.slotId),
    true,
  );
  const laneA = scheduler.snapshot().lanes.find((lane) => lane.laneKey === a.laneKey);
  assert.equal(laneA.coalesced.eventIds.includes("$a2"), true);
});

test("interrupt-keeps-protected-direct-mention", () => {
  const scheduler = new LaneScheduler({ nodeParallelism: 1, parallelismFor: () => 1 });
  const protectedTrigger = human("$mention", { mentions: ["@agent"] });
  scheduler.enqueue(job("@agent", "!a", protectedTrigger));
  const active = scheduler.next();
  const cancelled = scheduler.cancel({
    scope: "lane",
    agentId: "@agent",
    roomId: "!a",
    threadId: "main",
  });
  assert.equal(cancelled.cancelledSlots[0].slotId, active.slotId);
  assert.deepEqual(cancelled.keptProtectedEventIds, ["$mention"]);
  assert.equal(cancelled.cancelledEventIds.includes("$mention"), false);
  const replay = scheduler.next();
  assert.equal(replay.job.trigger.id, "$mention");
  assert.equal(replay.job.priority, LANE_PRIORITY.protected);
});

test("two lanes overlap while the same lane coalesces FIFO", () => {
  const scheduler = new LaneScheduler({
    nodeParallelism: 2,
    parallelismFor: () => 2,
  });
  scheduler.enqueue(job("@agent", "!a", human("$a1", { roomId: "!a" })));
  scheduler.enqueue(job("@agent", "!b", human("$b1", { roomId: "!b" })));
  const a = scheduler.next();
  const b = scheduler.next();
  assert.equal(new Set([a.laneKey, b.laneKey]).size, 2);
  assert.equal(scheduler.snapshot().activeSlots, 2);

  const coalesced = scheduler.enqueue(job("@agent", "!a", human("$a2", { roomId: "!a" })));
  assert.equal(coalesced.status, "coalesced");
  assert.deepEqual(scheduler.snapshot().lanes.find((lane) => lane.laneKey === a.laneKey).coalesced.eventIds, [
    "$a2",
  ]);
  scheduler.complete(a.slotId);
  const replay = scheduler.next();
  assert.equal(replay.roomId, "!a");
  assert.equal(replay.job.trigger.id, "$a2");
  assert.equal(replay.job.coalesced, true);
  assert.equal(replay.laneKey, laneKeyFor({ agentId: "@agent", roomId: "!a" }));
});

test("self-check is skipped while any lane is busy", () => {
  const scheduler = new LaneScheduler({ nodeParallelism: 2, parallelismFor: () => 2 });
  scheduler.enqueue(job("@agent", "!a", human("$a1", { roomId: "!a" })));
  const active = scheduler.next();
  const skipped = scheduler.enqueue(
    job("@agent", "!b", {
      id: "$self",
      roomId: "!b",
      sender: "system",
      senderKind: "system",
      intent: "self_check",
      text: "",
      mentions: ["@agent"],
    }),
  );
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.reason, "all_lanes_not_idle");
  scheduler.complete(active.slotId);
  assert.equal(
    scheduler.enqueue(
      job("@agent", "!b", {
        id: "$self2",
        roomId: "!b",
        sender: "system",
        senderKind: "system",
        intent: "self_check",
        text: "",
        mentions: ["@agent"],
      }),
    ).status,
    "queued",
  );
});
