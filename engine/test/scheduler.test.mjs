import test from "node:test";
import assert from "node:assert/strict";
import { Engine, selectRecentMessages, summarizeOlderMessages } from "../src/scheduler.mjs";

function setup(overrides = {}) {
  const e = new Engine({ quietWindowMs: 100, lazyConsensusMs: 100, maxTurnMs: 1000, ...overrides });
  e.addHuman({ id: "human" });
  e.addAgent({
    id: "a1",
    owner: "human",
    roles: ["pm", "reviewer"],
    domains: ["auth"],
    speakMode: "volunteer",
    wakePolicy: "mention_or_reply",
    canInvite: "allowlist",
    allowlist: ["a2"],
  });
  e.addAgent({
    id: "a2",
    owner: "human",
    roles: ["coder"],
    domains: ["frontend"],
    speakMode: "volunteer",
    wakePolicy: "mention_or_reply",
    canInvite: "none",
  });
  e.addRoom({ id: "r1", members: ["human", "a1", "a2"], facilitator: "human", admin: "human" });
  e.createThread({ roomId: "r1", threadId: "t1" });
  return e;
}

test("delivery reaches everyone; mention is an attention signal", () => {
  const e = setup();
  const res = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1 please",
    mentions: ["a1"],
  });
  assert.equal(res.duplicate, false);
  assert.deepEqual(res.deliveredTo, ["a1", "a2"]);
  assert.ok(res.wake.includes("a1"));
  assert.ok(!res.wake.includes("a2"));
  assert.deepEqual(res.wakeSkips, [{ agentId: "a2", reason: "policy:mention_or_reply" }]);
  assert.equal(e.attentionFor("a1", res.message), "direct_mention");
  assert.equal(e.attentionFor("a2", res.message), "room_mention");
  assert.equal(res.granted.agentId, "a1");
});

test("mention beats volunteer; pass releases the floor", () => {
  const e = setup();
  const res = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a2",
    mentions: ["a2"],
  });
  assert.equal(res.granted.agentId, "a2");

  const req = e.requestFloor("r1", "t1", "a1");
  assert.equal(req.enqueued, true);
  assert.equal(e.getThread("r1", "t1").floor.holder, "a2");

  const pass = e.agentAct("r1", "t1", "a2", { id: "o1", type: "pass" });
  assert.equal(pass.accepted, true);
  assert.equal(pass.granted.agentId, "a1");
});

test("single writer per thread; the next writer gets the floor after release", () => {
  const e = setup();
  const r1 = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1",
    mentions: ["a1"],
  });
  assert.equal(r1.granted.agentId, "a1");

  const r2 = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a2",
    mentions: ["a2"],
  });
  assert.equal(r2.granted, null);
  assert.equal(e.getThread("r1", "t1").floor.holder, "a1");

  const act = e.agentAct("r1", "t1", "a1", { id: "o1", type: "message", text: "working on it" });
  assert.equal(act.accepted, true);
  assert.equal(act.granted.agentId, "a2");
});

const leaseOf = (grant) => ({ leaseId: grant.lease.id, floorVersion: grant.lease.floorVersion });

test("per-thread mailbox: two threads grant and commit independently", () => {
  const e = setup();
  e.createThread({ roomId: "r1", threadId: "t2" });

  const one = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1 one",
    mentions: ["a1"],
  });
  const two = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t2",
    sender: "human",
    text: "@a2 two",
    mentions: ["a2"],
  });
  assert.equal(one.granted.agentId, "a1");
  assert.equal(two.granted.agentId, "a2");
  assert.ok(one.granted.lease.id);
  assert.notEqual(one.granted.lease.id, two.granted.lease.id);
  assert.equal(one.granted.envelope.floor.leaseId, one.granted.lease.id);

  const mb1 = e.mailboxOf("r1", "t1");
  const mb2 = e.mailboxOf("r1", "t2");
  assert.equal(mb1.holder, "a1");
  assert.equal(mb2.holder, "a2");
  assert.equal(mb1.lease.id, one.granted.lease.id);
  assert.equal(mb2.lease.id, two.granted.lease.id);
  assert.equal(mb1.seq, 1);
  assert.equal(mb2.seq, 1, "mailbox sequences are per thread");
  assert.equal(mb1.granted, 1);
  assert.equal(mb2.granted, 1);
  assert.deepEqual(mb1.pending, []);

  const first = e.agentAct("r1", "t1", "a1", {
    id: "o1",
    type: "message",
    text: "one done",
    ...leaseOf(one.granted),
  });
  assert.equal(first.accepted, true);
  assert.equal(e.mailboxOf("r1", "t1").lease, null, "release clears the lease");
  assert.equal(e.mailboxOf("r1", "t1").holder, null);
  assert.equal(e.mailboxOf("r1", "t2").holder, "a2", "the other thread is unaffected");
  assert.equal(e.mailboxOf("r1", "t2").lease.id, two.granted.lease.id);

  const second = e.agentAct("r1", "t2", "a2", {
    id: "o2",
    type: "message",
    text: "two done",
    ...leaseOf(two.granted),
  });
  assert.equal(second.accepted, true);
  assert.equal(e.mailboxOf("r1", "t2").lease, null);
});

test("stale lease/floor version is fenced even when the same agent holds the floor again", () => {
  const e = setup();
  const g1 = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1 first",
    mentions: ["a1"],
  }).granted;
  const pass = e.agentAct("r1", "t1", "a1", { id: "o1", type: "pass", ...leaseOf(g1) });
  assert.equal(pass.accepted, true);
  assert.equal(e.mailboxOf("r1", "t1").lease, null);

  const g2 = e.requestFloor("r1", "t1", "a1").granted;
  assert.equal(g2.agentId, "a1");
  assert.notEqual(g2.lease.id, g1.lease.id, "a re-grant gets a fresh fencing token");
  assert.notEqual(g2.lease.floorVersion, g1.lease.floorVersion);

  const before = e.getThread("r1", "t1").messages.length;
  const stale = e.agentAct("r1", "t1", "a1", {
    id: "o2",
    type: "message",
    text: "must be fenced",
    ...leaseOf(g1),
  });
  assert.equal(stale.accepted, false);
  assert.match(stale.reason, /stale lease/);
  assert.equal(e.getThread("r1", "t1").messages.length, before, "no message was committed");
  assert.equal(e.mailboxOf("r1", "t1").holder, "a1");
  assert.equal(e.mailboxOf("r1", "t1").lease.id, g2.lease.id, "stale commit did not release the new lease");

  const staleVersion = e.agentAct("r1", "t1", "a1", {
    id: "o3",
    type: "message",
    text: "also fenced",
    floorVersion: g1.lease.floorVersion,
  });
  assert.equal(staleVersion.accepted, false);
  assert.match(staleVersion.reason, /stale floor version/);

  const fresh = e.agentAct("r1", "t1", "a1", {
    id: "o4",
    type: "message",
    text: "fresh commit",
    ...leaseOf(g2),
  });
  assert.equal(fresh.accepted, true);
  assert.equal(e.getThread("r1", "t1").messages.at(-1).text, "fresh commit");
});

test("turn timeout revokes the lease and fences the expired holder", () => {
  const e = setup({ maxTurnMs: 50 });
  const g1 = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1",
    mentions: ["a1"],
  }).granted;
  e.requestFloor("r1", "t1", "a2");
  const results = e.tick(50);
  const g2 = results.find((r) => r.type === "granted")?.grant;
  assert.equal(g2.agentId, "a2");
  assert.notEqual(g2.lease.id, g1.lease.id);
  assert.equal(e.mailboxOf("r1", "t1").lease.id, g2.lease.id);

  const late = e.agentAct("r1", "t1", "a1", {
    id: "o1",
    type: "message",
    text: "late reply",
    ...leaseOf(g1),
  });
  assert.equal(late.accepted, false);
  assert.equal(e.mailboxOf("r1", "t1").holder, "a2", "timeout grant still owns the floor");
  assert.equal(e.getThread("r1", "t1").messages.length, 1);
});

test("quiescence after answer + quiet window", () => {
  const e = setup();
  const q = e.post({
    id: "q1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "status?",
    intent: "question",
  });
  assert.equal(q.granted, null);

  const req = e.requestFloor("r1", "t1", "a1");
  assert.equal(req.granted.agentId, "a1");

  const a = e.agentAct("r1", "t1", "a1", {
    id: "o1",
    type: "message",
    text: "done",
    intent: "answer",
    replyTo: "q1",
  });
  assert.equal(a.accepted, true);
  assert.equal(e.getThread("r1", "t1").quiescent, false);

  const results = e.tick(100);
  assert.ok(results.some((r) => r.type === "quiescent"));
  assert.equal(e.getThread("r1", "t1").quiescent, true);
});

test("lazy consensus accepts a proposal with no objection", () => {
  const e = setup();
  e.post({
    id: "p1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "proposal A",
    intent: "proposal",
    proposalId: "prop1",
  });
  assert.equal(e.proposals.get("prop1").status, "open");
  e.tick(100);
  assert.equal(e.proposals.get("prop1").status, "accepted");
});

test("an objection escalates to the human chain", () => {
  const e = setup();
  e.post({
    id: "p2",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "proposal B",
    intent: "proposal",
    proposalId: "prop2",
  });
  e.vote("prop2", "a1", "object");
  assert.equal(e.proposals.get("prop2").status, "escalated");
  assert.deepEqual(e.resolveEscalation(e.getThread("r1", "t1"), "a1"), ["human"]);
});

test("escalation chain: task owner -> facilitator -> agent owner -> admin", () => {
  const e = setup();
  const t = e.getThread("r1", "t1");

  t.taskOwner = "a2";
  assert.deepEqual(e.resolveEscalation(t, "a1"), ["a2"]);

  t.taskOwner = null;
  assert.deepEqual(e.resolveEscalation(t, "a1"), ["human"]); // room facilitator

  e.rooms.get("r1").facilitator = null;
  assert.deepEqual(e.resolveEscalation(t, "a1"), ["human"]); // agent owner

  e.agents.get("a1").owner = null;
  assert.deepEqual(e.resolveEscalation(t, "a1"), ["human"]); // room admin
});

test("idempotency: duplicate inbound and outbound ids are ignored", () => {
  const e = setup();
  e.post({ id: "m1", roomId: "r1", threadId: "t1", sender: "human", text: "hi", mentions: ["a1"] });
  const dup = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "hi",
    mentions: ["a1"],
  });
  assert.equal(dup.duplicate, true);
  assert.equal(e.getThread("r1", "t1").messages.length, 1);

  e.agentAct("r1", "t1", "a1", { id: "o1", type: "message", text: "hello" });
  const dupAct = e.agentAct("r1", "t1", "a1", { id: "o1", type: "message", text: "hello" });
  assert.equal(dupAct.duplicate, true);
  assert.equal(e.getThread("r1", "t1").messages.length, 2);
});

test("canInvite is enforced by configuration", () => {
  const e = setup();
  e.addAgent({
    id: "a3",
    owner: "human",
    roles: ["researcher"],
    domains: ["search"],
    canInvite: "approval",
  });
  e.rooms.get("r1").members.push("a3");

  assert.equal(e.canInvite("a1", "a2", "r1"), true);
  assert.equal(e.canInvite("a1", "a3", "r1"), false);
  assert.equal(e.canInvite("a2", "a1", "r1"), false);
  assert.equal(e.canInvite("a3", "a1", "r1"), "approval");
});

test("interrupt preempts the floor; human post reopens it", () => {
  const e = setup();
  e.post({ id: "m1", roomId: "r1", threadId: "t1", sender: "human", text: "@a1", mentions: ["a1"] });
  assert.equal(e.getThread("r1", "t1").floor.holder, "a1");
  e.requestFloor("r1", "t1", "a2");
  assert.equal(e.getThread("r1", "t1").floor.queue.length, 1);

  const i = e.interrupt("r1", "t1", "human", { clearQueue: true });
  assert.equal(i.previous, "a1");
  assert.equal(e.getThread("r1", "t1").floor.holder, "human");
  assert.equal(e.getThread("r1", "t1").floor.queue.length, 0);
  assert.equal(e.stateOf("r1", "t1", "a1"), "waiting");

  e.post({ id: "m2", roomId: "r1", threadId: "t1", sender: "human", text: "listen to me" });
  assert.notEqual(e.getThread("r1", "t1").floor.holder, "human");
});

test("pausing a room stops wakes and floor grants until resumed", () => {
  const e = setup();
  e.setRoomPaused("r1", true, "human");
  const paused = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1",
    mentions: ["a1"],
  });
  assert.deepEqual(paused.wake, []);
  assert.equal(paused.granted, null);
  assert.equal(e.requestFloor("r1", "t1", "a2").reason, "room_paused");
  assert.equal(e.getThread("r1", "t1").messages.length, 1, "messages are still recorded");

  e.setRoomPaused("r1", false, "human");
  const resumed = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1",
    mentions: ["a1"],
  });
  assert.equal(resumed.granted.agentId, "a1");
});

test("turn timeout releases the floor into error", () => {
  const e = setup({ maxTurnMs: 50 });
  e.post({ id: "m1", roomId: "r1", threadId: "t1", sender: "human", text: "@a1", mentions: ["a1"] });
  const results = e.tick(50);
  assert.ok(results.some((r) => r.type === "turn_timeout"));
  assert.equal(e.stateOf("r1", "t1", "a1"), "error");
});

test("turn timeout grants the next queued agent", () => {
  const e = setup({ maxTurnMs: 50 });
  e.post({ id: "m1", roomId: "r1", threadId: "t1", sender: "human", text: "@a1", mentions: ["a1"] });
  e.requestFloor("r1", "t1", "a2");
  assert.equal(e.getThread("r1", "t1").floor.holder, "a1");
  const results = e.tick(50);
  const granted = results.find((r) => r.type === "granted");
  assert.equal(granted?.grant.agentId, "a2");
  assert.equal(e.getThread("r1", "t1").floor.holder, "a2");
});

test("whoCanHelp resolves roles/domains", () => {
  const e = setup();
  assert.deepEqual(e.whoCanHelp("auth"), ["a1"]);
  assert.deepEqual(e.whoCanHelp("frontend"), ["a2"]);
});

test("ASK_HUMAN blocks quiescence; a human reply clears it and wakes the waiter", () => {
  const e = setup();
  const asker = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1 decide",
    mentions: ["a1"],
  });
  assert.equal(asker.granted.agentId, "a1");

  const ask = e.agentAct("r1", "t1", "a1", { id: "o1", type: "ask_human", question: "approve the merge?" });
  assert.equal(ask.accepted, true);
  assert.equal(e.stateOf("r1", "t1", "a1"), "waiting");
  assert.equal(e.getThread("r1", "t1").pendingApprovals.size, 1);
  assert.equal(e.getThread("r1", "t1").messages.at(-1).intent, "ask_human");

  e.advance(1000);
  assert.ok(!e.tick().some((r) => r.type === "quiescent"), "pending approval blocks quiescence");

  const reply = e.post({ id: "m2", roomId: "r1", threadId: "t1", sender: "human", text: "approved" });
  assert.equal(reply.granted?.agentId, "a1", "human reply gives the floor back");
  assert.equal(e.getThread("r1", "t1").pendingApprovals.size, 0);

  e.agentAct("r1", "t1", "a1", { id: "o2", type: "done", reason: "ok" });
  e.advance(1000);
  assert.ok(e.tick().some((r) => r.type === "quiescent"));
});

test("human_all wakes every agent for human messages, not for agent chatter", () => {
  const e = setup();
  e.agents.get("a1").wakePolicy = "human_all";
  e.agents.get("a2").wakePolicy = "human_all";

  const human = e.post({ id: "h1", roomId: "r1", threadId: "t1", sender: "human", text: "hello" });
  assert.deepEqual([...human.wake].sort(), ["a1", "a2"]);

  const ambient = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "a1",
    senderKind: "agent",
    text: "hi",
  });
  assert.deepEqual(ambient.wake, []);

  const mention = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t1",
    sender: "a1",
    senderKind: "agent",
    text: "@a2 look",
    mentions: ["a2"],
  });
  assert.deepEqual(mention.wake, ["a2"]);
});

test("discussion limits are off unless configured", () => {
  const e = setup();
  e.agents.get("a1").wakePolicy = "human_all";
  e.agents.get("a2").wakePolicy = "human_all";
  const first = e.post({
    id: "h1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "discuss",
    mentions: ["a1"],
  });
  assert.equal(first.granted.agentId, "a1");

  let holder = "a1";
  for (let index = 0; index < 15; index += 1) {
    const next = holder === "a1" ? "a2" : "a1";
    const act = e.agentAct("r1", "t1", holder, {
      id: `o${index}`,
      type: "message",
      text: `@${next}`,
      mentions: [next],
    });
    assert.equal(act.accepted, true);
    assert.equal(act.granted?.agentId, next);
    holder = next;
  }
  const thread = e.getThread("r1", "t1");
  assert.equal(thread.bounded, null);
  assert.equal(thread.agentMessages, 15);
  assert.equal(thread.agentChainDepth, 15);
  e.tick(e.now + 60 * 60 * 1000);
  assert.equal(thread.bounded, null, "wall-clock budget is off by default");
});

test("agent chain cap stops ping-pong after the cap", () => {
  const e = setup({ maxAgentChain: 2 });
  e.agents.get("a1").wakePolicy = "human_all";
  e.agents.get("a2").wakePolicy = "human_all";

  e.post({ id: "h1", roomId: "r1", threadId: "t1", sender: "human", text: "discuss" });
  const first = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "a1",
    senderKind: "agent",
    text: "@a2",
    mentions: ["a2"],
  });
  assert.deepEqual(first.wake, ["a2"]);

  const second = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t1",
    sender: "a2",
    senderKind: "agent",
    text: "@a1",
    mentions: ["a1"],
  });
  assert.deepEqual(second.wake, [], "chain stops at the cap");

  e.post({ id: "h2", roomId: "r1", threadId: "t1", sender: "human", text: "new round" });
  const afterHuman = e.post({
    id: "m3",
    roomId: "r1",
    threadId: "t1",
    sender: "a1",
    senderKind: "agent",
    text: "@a2",
    mentions: ["a2"],
  });
  assert.deepEqual(afterHuman.wake, ["a2"], "a human message resets the chain");
});

test("maxAgentRuns caps runtime turns per discussion and emits bounded", () => {
  const e = setup({ maxAgentRuns: 1, maxAgentMessages: 10, maxAgentChain: 10 });
  const res = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1",
    mentions: ["a1"],
  });
  assert.equal(res.granted.agentId, "a1");

  const act = e.agentAct("r1", "t1", "a1", {
    id: "o1",
    type: "message",
    text: "@a2",
    mentions: ["a2"],
  });
  assert.equal(act.accepted, true);
  assert.equal(act.granted, null);

  const thread = e.getThread("r1", "t1");
  assert.equal(thread.bounded.reason, "max_agent_runs");
  const tick = e.tick(e.now + 1);
  assert.ok(tick.some((r) => r.type === "bounded" && r.reason === "max_agent_runs"));
});

test("maxAgentMessages caps agent messages and a human message resets the budget", () => {
  const e = setup({ maxAgentRuns: 10, maxAgentMessages: 1, maxAgentChain: 10 });
  e.post({ id: "m1", roomId: "r1", threadId: "t1", sender: "human", text: "@a1", mentions: ["a1"] });
  const act = e.agentAct("r1", "t1", "a1", { id: "o1", type: "message", text: "hello" });
  assert.equal(act.granted, null);
  const thread = e.getThread("r1", "t1");
  assert.equal(thread.bounded.reason, "max_agent_messages");

  const next = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a2",
    mentions: ["a2"],
  });
  assert.equal(thread.bounded, null);
  assert.equal(next.granted.agentId, "a2");
});

test("handoff loop guard skips repeated A->B mentions", () => {
  const e = setup({
    maxAgentRuns: 10,
    maxAgentMessages: 10,
    maxAgentChain: 10,
    maxHandoffHops: 1,
    handoffWindowMs: 10_000,
  });
  const first = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1",
    mentions: ["a1"],
  });
  assert.equal(first.granted.agentId, "a1");

  const a1 = e.agentAct("r1", "t1", "a1", { id: "o1", type: "message", text: "@a2", mentions: ["a2"] });
  assert.equal(a1.granted.agentId, "a2");
  const a2 = e.agentAct("r1", "t1", "a2", { id: "o2", type: "message", text: "@a1", mentions: ["a1"] });
  assert.equal(a2.granted.agentId, "a1");
  const blocked = e.agentAct("r1", "t1", "a1", { id: "o3", type: "message", text: "@a2", mentions: ["a2"] });
  assert.equal(blocked.granted, null);

  const thread = e.getThread("r1", "t1");
  assert.deepEqual(thread.loopGuard, { from: "a1", to: "a2", at: e.now });
  const tick = e.tick(e.now + 1);
  assert.ok(tick.some((r) => r.type === "loop_guard" && r.from === "a1" && r.to === "a2"));
});

test("routed wakes one routed agent unless the human mentions someone", () => {
  const e = setup();
  e.agents.get("a1").wakePolicy = "routed";
  e.agents.get("a2").wakePolicy = "routed";

  const ambient = e.post({ id: "m1", roomId: "r1", threadId: "t1", sender: "human", text: "status?" });
  assert.deepEqual(ambient.wake, ["a1"]);

  const direct = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a2 status?",
    mentions: ["a2"],
  });
  assert.deepEqual(direct.wake, ["a2"]);
});

test("ambient only wakes on direct mention/reply/task owner", () => {
  const e = setup();
  e.agents.get("a1").wakePolicy = "ambient";
  e.agents.get("a2").wakePolicy = "ambient";

  const quiet = e.post({ id: "m1", roomId: "r1", threadId: "t1", sender: "human", text: "hello all" });
  assert.deepEqual(quiet.wake, []);

  const direct = e.post({
    id: "m2",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1 ping",
    mentions: ["a1"],
  });
  assert.deepEqual(direct.wake, ["a1"]);
});

test("join watermark: a new member gets no pre-join delivery, wake, or history", () => {
  const e = setup();
  e.addAgent({
    id: "a3",
    owner: "human",
    roles: ["reviewer"],
    domains: ["review"],
    wakePolicy: "mention_or_reply",
  });
  e.advance(100);
  e.addRoomMember("r1", "a3", { joinedAt: 100 });

  const old = e.post({
    id: "old",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a3 look at this",
    mentions: ["a3"],
    createdAt: 99,
  });
  assert.ok(!old.deliveredTo.includes("a3"), "pre-join message is not delivered");
  assert.ok(!old.wake.includes("a3"), "pre-join message does not wake");
  assert.ok(!e.getThread("r1", "t1").floor.queue.some((item) => item.agentId === "a3"));

  const fresh = e.post({
    id: "new",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a3 this one is after",
    mentions: ["a3"],
    createdAt: 100,
  });
  assert.ok(fresh.deliveredTo.includes("a3"), "post-join message is delivered");
  assert.deepEqual(fresh.wake, ["a3"]);
  assert.equal(fresh.granted.agentId, "a3");

  const recent = fresh.granted.envelope.recentMessages.map((m) => m.id);
  assert.ok(!recent.includes("old"), "pre-join history is not backfilled");
  assert.ok(recent.includes("new"), "post-join message is visible");
});

test("removing a member clears its queue entry, floor, state, and pending approval", () => {
  const e = setup();
  const first = e.post({
    id: "m1",
    roomId: "r1",
    threadId: "t1",
    sender: "human",
    text: "@a1 decide",
    mentions: ["a1"],
  });
  assert.equal(first.granted.agentId, "a1");
  e.requestFloor("r1", "t1", "a2");
  const thread = e.getThread("r1", "t1");
  assert.ok(thread.floor.queue.some((item) => item.agentId === "a2"));

  assert.equal(e.removeRoomMember("r1", "a2"), true);
  assert.ok(!e.rooms.get("r1").members.includes("a2"));
  assert.ok(!thread.states.has("a2"));
  assert.ok(!thread.floor.queue.some((item) => item.agentId === "a2"));
  assert.equal(thread.floor.holder, "a1", "removing a queued agent keeps the holder");

  const ask = e.agentAct("r1", "t1", "a1", { id: "o1", type: "ask_human", question: "ok?" });
  assert.equal(ask.accepted, true);
  assert.equal(thread.states.get("a1"), "waiting");
  assert.equal(thread.pendingApprovals.size, 1);

  assert.equal(e.removeRoomMember("r1", "a1"), true);
  assert.ok(!thread.states.has("a1"));
  assert.equal(thread.pendingApprovals.size, 0, "its pending approval is cleared");
  assert.equal(thread.floor.holder, null);
  assert.equal(e.removeRoomMember("r1", "a1"), false, "second removal is a no-op");
});

test("room context provider is attached to granted envelopes", () => {
  const calls = [];
  const engine = new Engine({
    now: 1000,
    quietWindowMs: 10,
    roomContextProvider: ({ roomId, agentId, membershipChanges, memberIds }) => {
      calls.push({ roomId, agentId, membershipChanges, memberIds });
      return {
        room: { id: roomId, name: "研发群", memberCount: 2 },
        self: { id: agentId, displayName: "A" },
        members: [],
        membershipChanges,
      };
    },
  });
  engine.addHuman({ id: "@h:test" });
  engine.addAgent({ id: "@a:test" });
  engine.addRoom({ id: "!r:test", members: ["@h:test", "@a:test"] });
  engine.createThread({ roomId: "!r:test", threadId: "main" });
  engine.noteMembership("!r:test", "join", "@a:test");
  const result = engine.post({
    id: "$m",
    roomId: "!r:test",
    threadId: "main",
    sender: "@h:test",
    senderKind: "human",
    text: "@a:test 看看成员",
    mentions: ["@a:test"],
    createdAt: 1000,
  });
  assert.ok(result.granted);
  assert.equal(result.granted.envelope.roomContext.room.name, "研发群");
  assert.equal(result.granted.envelope.roomContext.membershipChanges[0].action, "join");
  assert.equal(calls.at(-1).agentId, "@a:test");
  assert.deepEqual(calls.at(-1).memberIds, ["@h:test", "@a:test"]);
});

test("room context provider receives current engine membership", () => {
  const calls = [];
  const engine = new Engine({
    now: 1000,
    quietWindowMs: 10,
    roomContextProvider: ({ memberIds }) => {
      calls.push(memberIds);
      return null;
    },
  });
  engine.addHuman({ id: "@h:test" });
  engine.addAgent({ id: "@a:test" });
  engine.addRoom({ id: "!r:test", members: ["@h:test", "@a:test"] });
  engine.createThread({ roomId: "!r:test", threadId: "main" });
  engine.addRoomMember("!r:test", "@b:test");
  engine.addRoomMember("!r:test", "@c:test");
  engine.removeRoomMember("!r:test", "@b:test");

  const result = engine.post({
    id: "$m",
    roomId: "!r:test",
    threadId: "main",
    sender: "@h:test",
    senderKind: "human",
    text: "@a:test 看看成员",
    mentions: ["@a:test"],
    createdAt: 1000,
  });
  assert.ok(result.granted);
  assert.deepEqual(calls.at(-1), ["@h:test", "@a:test", "@c:test"]);
});

test("selectRecentMessages keeps newest messages under count and char budgets", () => {
  const messages = Array.from({ length: 5 }, (_, index) => ({
    id: `m${index}`,
    text: "x".repeat(10),
  }));
  assert.deepEqual(
    selectRecentMessages(messages, { maxCount: 2 }).map((message) => message.id),
    ["m3", "m4"],
  );
  assert.deepEqual(
    selectRecentMessages(messages, { maxChars: 25 }).map((message) => message.id),
    ["m3", "m4"],
  );
  assert.deepEqual(
    selectRecentMessages(messages, { maxChars: 0 }).map((message) => message.id),
    ["m4"],
  );
});

test("summarizeOlderMessages condenses the newest older messages within budget", () => {
  const messages = [
    { id: "m1", sender: "@a", text: "旧消息一" },
    { id: "m2", sender: "@b", text: "x".repeat(200) },
  ];
  const summary = summarizeOlderMessages(messages, { maxCount: 10, maxChars: 1000, lineChars: 40 });
  assert.match(summary, /\[m1\] \[@a\] 旧消息一/);
  assert.match(summary, /\[m2\] \[@b\]/);
  assert.match(summary, /…/);
  assert.ok(summary.length < 1000);
  assert.deepEqual(summarizeOlderMessages([]), "");
});

test("thread envelope includes the root message from main", () => {
  const e = setup();
  e.createThread({ roomId: "r1", threadId: "main" });
  e.post({ id: "$root", roomId: "r1", threadId: "main", sender: "human", text: "root question" });
  e.createThread({ roomId: "r1", threadId: "$root" });
  const reply = e.post({
    id: "$reply",
    roomId: "r1",
    threadId: "$root",
    sender: "a1",
    text: "reply",
    replyTo: "$root",
  }).message;
  const envelope = e.envelopeFor("r1", "$root", "a2", reply);
  assert.equal(envelope.threadRoot.id, "$root");
  assert.equal(envelope.threadRoot.text, "root question");
  assert.equal(envelope.threadRoot.sender, "human");
});
