import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostApprovalStore, HostTurnBroker } from "../host-turns.mjs";
import { RemoteHostRuntime } from "../remote-runtime.mjs";

const envelope = { message: { id: "$m1", roomId: "!r:localhost", threadId: "main", text: "hello" } };

// Control events now carry delivery metadata; strip it to compare the wire
// approval_response payload.
function wireEvent(event) {
  if (!event) return event;
  const wire = { ...event };
  for (const key of ["eventId", "seq", "hostId", "stale", "createdAt", "deliveredAt", "ackedAt"]) {
    delete wire[key];
  }
  return wire;
}

async function withRefTimer(promise, ms = 500) {
  const timer = setTimeout(() => {}, ms);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

function hostStorePath(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-host-approvals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "host-approvals.json");
}

function register(
  broker,
  { approvalId = "apr_1", hostId = "h1", turnId = "t1", hostApprovalId = "ap_1" } = {},
) {
  return broker.registerApproval({
    approvalId,
    hostId,
    turnId,
    hostApprovalId,
    agentId: "@a:localhost",
    roomId: "!r:localhost",
    threadId: "main",
    options: ["allow", "deny"],
  }).binding;
}

test("broker offers a turn once, streams events and closes on turn_end", async () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  const handle = broker.offer({
    hostId: "h1",
    agentId: "@a:localhost",
    roomId: "!r:localhost",
    turnId: "t1",
    envelope,
  });
  const offered = broker.next("h1");
  assert.equal(offered.turnId, "t1");
  assert.equal(offered.agentId, "@a:localhost");
  assert.equal(broker.next("h1"), null);

  const events = [];
  const consume = (async () => {
    for await (const event of handle.events) events.push(event);
  })();
  assert.equal(broker.push("other", "t1", { type: "message", text: "no" }), false);
  assert.equal(broker.push("h1", "t1", { type: "message", text: "hi" }), true);
  assert.equal(broker.push("h1", "t1", { type: "turn_end", text: "hi" }), true);
  await consume;
  assert.deepEqual(
    events.map((event) => event.type),
    ["message", "turn_end"],
  );
  assert.equal(broker.push("h1", "t1", { type: "message", text: "late" }), false);
});

test("broker times out and cancels a whole host", async () => {
  const broker = new HostTurnBroker({ timeoutMs: 20 });
  const handle = broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t2" });
  await withRefTimer(
    assert.rejects(
      (async () => {
        for await (const event of handle.events) {
          if (event) continue;
        }
      })(),
      /timeout/,
    ),
  );

  const other = new HostTurnBroker({ timeoutMs: 1_000 });
  other.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t3" });
  other.offer({ hostId: "h2", agentId: "@b:localhost", turnId: "t4" });
  assert.equal(other.cancelHost("h1"), 1);
  assert.equal(other.pending("h1"), 0);
  assert.equal(other.pending("h2"), 1);
});

test("remote runtime forwards offered events and rejects an offline host", async () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  const runtime = new RemoteHostRuntime({
    agentId: "@a:localhost",
    hostId: "h1",
    broker,
    hostStore: { get: () => ({ status: "online" }) },
    agentConfig: { runtime: "script", script: "reviewer" },
  });
  const session = await runtime.ensureSession({ roomId: "!r:localhost", threadId: "main" });
  const events = [];
  const consume = (async () => {
    for await (const event of runtime.send(session, envelope)) events.push(event);
  })();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const offered = broker.next("h1");
  assert.ok(offered?.turnId);
  assert.equal(offered.agentConfig.script, "reviewer");
  broker.push("h1", offered.turnId, { type: "message", text: "pong" });
  broker.push("h1", offered.turnId, { type: "usage", usage: { input_tokens: 7 }, costUsd: 0 });
  broker.push("h1", offered.turnId, { type: "turn_end", text: "pong" });
  await consume;
  assert.deepEqual(
    events.map((event) => event.type),
    ["message", "usage", "turn_end"],
  );

  const offline = new RemoteHostRuntime({
    agentId: "@a:localhost",
    hostId: "h1",
    broker,
    hostStore: { get: () => ({ status: "offline" }) },
  });
  await assert.rejects(
    (async () => {
      for await (const event of offline.send(session, envelope)) {
        if (event) continue;
      }
    })(),
    /offline/,
  );
});

test("broker validates and deduplicates approval requests", async () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  const handle = broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-approval" });
  broker.next("h1");
  const request = {
    type: "approval_request",
    turnId: "t-approval",
    approvalId: "ap_1",
    tool: "Bash",
    input: { command: "ls" },
    risk: "high",
    options: ["allow", "deny"],
  };
  assert.equal(broker.push("h2", "t-approval", request), false);
  assert.equal(broker.push("h1", "t-approval", { ...request, approvalId: "" }), false);
  assert.equal(broker.push("h1", "t-approval", { ...request, tool: "" }), false);
  assert.equal(broker.push("h1", "t-approval", { ...request, risk: "extreme" }), false);
  assert.equal(broker.push("h1", "t-approval", { ...request, options: "allow" }), false);
  assert.equal(broker.push("h1", "t-approval", { ...request, turnId: "other" }), false);
  assert.equal(broker.push("h1", "t-approval", request), true);
  assert.equal(broker.push("h1", "t-approval", request), true);
  assert.equal(broker.push("h1", "t-approval", { ...request, input: { command: "rm" } }), false);

  const events = [];
  const consume = (async () => {
    for await (const event of handle.events) events.push(event);
  })();
  broker.push("h1", "t-approval", { type: "turn_end", text: "done" });
  await consume;
  assert.deepEqual(
    events.map((event) => event.type),
    ["approval_request", "turn_end"],
  );
  assert.deepEqual(events[0], request);
});

test("broker notifies the approval sink once for new, non-demo requests", () => {
  const seen = [];
  const broker = new HostTurnBroker({
    timeoutMs: 1_000,
    onApprovalRequest: (item) => seen.push(item),
  });
  broker.offer({
    hostId: "h1",
    agentId: "@a:localhost",
    roomId: "!r:localhost",
    threadId: "side",
    turnId: "t-sink",
  });
  broker.next("h1");
  const request = {
    type: "approval_request",
    turnId: "t-sink",
    approvalId: "ap_sink",
    tool: "Bash",
    input: { command: "ls" },
    risk: "medium",
    options: ["allow", "deny"],
  };
  assert.equal(broker.push("h2", "t-sink", request), false);
  assert.equal(broker.push("h1", "t-sink", { ...request, turnId: "other" }), false);
  assert.equal(broker.push("h1", "t-sink", { ...request, approvalId: "" }), false);
  assert.equal(seen.length, 0);

  assert.equal(broker.push("h1", "t-sink", { ...request, approvalId: "ap_demo", demo: true }), true);
  assert.equal(seen.length, 0);

  assert.equal(broker.push("h1", "t-sink", request), true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    hostId: "h1",
    turnId: "t-sink",
    agentId: "@a:localhost",
    roomId: "!r:localhost",
    threadId: "side",
    request,
  });

  // Identical retries are idempotent; changed requests conflict.
  assert.equal(broker.push("h1", "t-sink", request), true);
  assert.equal(broker.push("h1", "t-sink", { ...request, input: { command: "rm -rf" } }), false);
  assert.equal(seen.length, 1);

  assert.equal(broker.push("h1", "t-sink", { ...request, approvalId: "ap_sink_2" }), true);
  assert.equal(seen.length, 2);

  // A closed turn accepts no more approval requests and notifies no sink.
  assert.equal(broker.push("h1", "t-sink", { type: "turn_end" }), true);
  assert.equal(broker.push("h1", "t-sink", { ...request, approvalId: "ap_late" }), false);
  assert.equal(seen.length, 2);
});

test("approval sink failure does not drop the host event", async () => {
  const broker = new HostTurnBroker({
    timeoutMs: 1_000,
    onApprovalRequest: () => {
      throw new Error("sink down");
    },
  });
  const handle = broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-sink-throw" });
  broker.next("h1");
  const events = [];
  const consume = (async () => {
    for await (const event of handle.events) events.push(event);
  })();
  assert.equal(
    broker.push("h1", "t-sink-throw", {
      type: "approval_request",
      approvalId: "ap_throw",
      tool: "Read",
      input: null,
    }),
    true,
  );
  broker.push("h1", "t-sink-throw", { type: "turn_end" });
  await consume;
  assert.deepEqual(
    events.map((event) => event.type),
    ["approval_request", "turn_end"],
  );
});

test("broker answers an approval once with host and choice validation", () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-answer" });
  broker.next("h1");
  broker.push("h1", "t-answer", {
    type: "approval_request",
    approvalId: "ap_2",
    tool: "Edit",
    input: { path: "a.txt" },
    risk: "medium",
    options: ["allow", "deny"],
  });
  assert.throws(
    () => broker.respondApproval({ hostId: "h2", turnId: "t-answer", approvalId: "ap_2", action: "allow" }),
    /host mismatch/,
  );
  assert.throws(
    () =>
      broker.respondApproval({ hostId: "h1", turnId: "t-answer", approvalId: "missing", action: "allow" }),
    /unknown approval/,
  );
  assert.throws(
    () => broker.respondApproval({ hostId: "h1", turnId: "t-answer", approvalId: "ap_2", action: "maybe" }),
    /action/,
  );
  assert.throws(
    () =>
      broker.respondApproval({
        hostId: "h1",
        turnId: "t-answer",
        approvalId: "ap_2",
        action: "allow",
        choice: "always",
      }),
    /choice/,
  );
  const decision = {
    hostId: "h1",
    turnId: "t-answer",
    approvalId: "ap_2",
    action: "allow",
    choice: "allow",
    reason: " reviewed ",
  };
  const first = broker.respondApproval(decision);
  assert.equal(first.duplicate, false);
  assert.deepEqual(first.response, {
    type: "approval_response",
    turnId: "t-answer",
    approvalId: "ap_2",
    action: "allow",
    choice: "allow",
    reason: "reviewed",
  });
  const duplicate = broker.respondApproval(decision);
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(duplicate.response, first.response);
  assert.throws(
    () => broker.respondApproval({ ...decision, action: "deny", choice: "deny" }),
    /already answered/,
  );
  const control = broker.nextControlEvent("h1");
  assert.equal(control.eventId, first.eventId);
  assert.equal(control.seq, first.seq);
  assert.equal(control.ackedAt, null);
  assert.deepEqual(wireEvent(control), first.response);
  assert.equal(broker.nextControlEvent("h1"), null);
  assert.equal(broker.nextControlEvent("h2"), null);
});

test("broker rejects approval events after the turn closes and preserves response order", async () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  const handle = broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-order" });
  broker.next("h1");
  const events = [];
  const consume = (async () => {
    for await (const event of handle.events) events.push(event);
  })();
  for (const approvalId of ["ap_a", "ap_b"]) {
    assert.equal(
      broker.push("h1", "t-order", {
        type: "approval_request",
        approvalId,
        tool: "Read",
        input: { file: approvalId },
        options: ["allow", "deny"],
      }),
      true,
    );
  }
  const second = broker.respondApproval({
    hostId: "h1",
    turnId: "t-order",
    approvalId: "ap_b",
    action: "allow",
    choice: "allow",
  });
  const first = broker.respondApproval({
    hostId: "h1",
    turnId: "t-order",
    approvalId: "ap_a",
    action: "deny",
    choice: "deny",
  });
  assert.deepEqual(wireEvent(broker.nextControlEvent("h1")), second.response);
  assert.deepEqual(wireEvent(broker.nextControlEvent("h1")), first.response);
  assert.equal(broker.push("h1", "t-order", { type: "turn_end" }), true);
  await consume;
  assert.deepEqual(
    events.map((event) => event.type),
    ["approval_request", "approval_request", "turn_end"],
  );
  assert.equal(
    broker.push("h1", "t-order", {
      type: "approval_request",
      approvalId: "ap_c",
      tool: "Read",
      input: null,
    }),
    false,
  );
  // The turn is closed, but the already-persisted decision is still the
  // authority: a different action conflicts instead of vanishing.
  assert.throws(
    () => broker.respondApproval({ hostId: "h1", turnId: "t-order", approvalId: "ap_a", action: "allow" }),
    /already answered/,
  );
  assert.equal(broker.nextControlEvent("h1"), null);
});

test("host-posted approval_response is inert and only accepted as a labeled demo", () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-demo" });
  broker.next("h1");
  broker.push("h1", "t-demo", {
    type: "approval_request",
    approvalId: "ap_d",
    tool: "Bash",
    input: { command: "pwd" },
    options: ["allow", "deny"],
  });
  const sample = { type: "approval_response", approvalId: "ap_d", action: "allow", choice: "allow" };
  assert.equal(broker.push("h1", "t-demo", sample), false);
  assert.equal(broker.push("h1", "t-demo", { ...sample, action: "always", demo: true }), false);
  assert.equal(broker.push("h1", "t-demo", { ...sample, choice: "always", demo: true }), false);
  assert.equal(broker.push("h1", "t-demo", { ...sample, demo: true }), true);
  // The demo sample never records a decision; the real response path still works.
  const decision = broker.respondApproval({
    hostId: "h1",
    turnId: "t-demo",
    approvalId: "ap_d",
    action: "allow",
    choice: "allow",
  });
  assert.equal(decision.duplicate, false);
  assert.deepEqual(wireEvent(broker.nextControlEvent("h1")), decision.response);
});

test("remote runtime exposes approval responses and forwards approval events", async () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  const runtime = new RemoteHostRuntime({ agentId: "@a:localhost", hostId: "h1", broker });
  assert.equal(runtime.capabilities().approval, false);
  const session = await runtime.ensureSession({ roomId: "!r:localhost", threadId: "main" });
  const events = [];
  const consume = (async () => {
    for await (const event of runtime.send(session, envelope)) events.push(event);
  })();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const offered = broker.next("h1");
  assert.ok(offered?.turnId);
  broker.push("h1", offered.turnId, {
    type: "approval_request",
    approvalId: "ap_remote",
    tool: "Bash",
    input: { command: "pwd" },
    risk: "low",
    options: ["allow", "deny"],
  });
  const result = runtime.respondApproval({
    turnId: offered.turnId,
    approvalId: "ap_remote",
    action: "deny",
    choice: "deny",
    reason: "nope",
  });
  assert.equal(result.duplicate, false);
  assert.deepEqual(wireEvent(broker.nextControlEvent("h1")), result.response);
  assert.throws(
    () => runtime.respondApproval({ turnId: "missing", approvalId: "ap_remote", action: "deny" }),
    /unknown host approval binding/,
  );
  broker.push("h1", offered.turnId, { type: "turn_end", text: "" });
  await consume;
  assert.deepEqual(
    events.map((event) => event.type),
    ["approval_request", "turn_end"],
  );
});

test("host approval bindings and control outbox survive a broker restart", (t) => {
  const path = hostStorePath(t);
  const broker = new HostTurnBroker({ timeoutMs: 60_000, approvalStorePath: path });
  broker.offer({ hostId: "h1", agentId: "@a:localhost", roomId: "!r:localhost", turnId: "t-persist" });
  broker.next("h1");
  for (const approvalId of ["ap_persist", "ap_persist_2"]) {
    assert.equal(
      broker.push("h1", "t-persist", {
        type: "approval_request",
        approvalId,
        tool: "Bash",
        input: { command: "ls" },
        options: ["allow", "deny"],
      }),
      true,
    );
  }
  register(broker, { approvalId: "apr_persist", turnId: "t-persist", hostApprovalId: "ap_persist" });
  register(broker, { approvalId: "apr_persist_2", turnId: "t-persist", hostApprovalId: "ap_persist_2" });
  const first = broker.respondApproval({
    hostId: "h1",
    turnId: "t-persist",
    approvalId: "ap_persist",
    action: "allow",
    choice: "allow",
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.stale, false);
  assert.equal(first.eventId, "ce_1");

  // No poll happened before the restart: the queued decision is durable.
  const revived = new HostTurnBroker({ approvalStorePath: path });
  assert.equal(revived.bindingForApproval("apr_persist").hostId, "h1");
  const event = revived.nextControlEvent("h1");
  assert.equal(event.eventId, first.eventId);
  assert.equal(event.seq, first.seq);
  assert.deepEqual(wireEvent(event), first.response);

  // A decision can still be made for the (now unknown) turn via the binding.
  const recovered = revived.respondApproval({
    hostId: "h1",
    turnId: "t-persist",
    approvalId: "ap_persist_2",
    action: "deny",
    choice: "deny",
    reason: "after restart",
  });
  assert.equal(recovered.duplicate, false);
  assert.equal(recovered.queued, true);
  assert.equal(recovered.stale, true);
  assert.equal(recovered.eventId, "ce_2");

  // Identical decisions are durable duplicates; conflicts are rejected.
  const again = revived.respondApproval({
    hostId: "h1",
    turnId: "t-persist",
    approvalId: "ap_persist",
    action: "allow",
    choice: "allow",
  });
  assert.equal(again.duplicate, true);
  assert.equal(again.eventId, "ce_1");
  assert.throws(
    () =>
      revived.respondApproval({
        hostId: "h1",
        turnId: "t-persist",
        approvalId: "ap_persist",
        action: "deny",
        choice: "deny",
      }),
    /already answered/,
  );

  // Ack is idempotent and ack+fetch advances the outbox.
  const ackedFirst = revived.pollControlEvents("h1", { ack: "ce_1" });
  assert.equal(ackedFirst.acked, true);
  assert.equal(ackedFirst.event.eventId, "ce_2");
  assert.equal(ackedFirst.pending, 1);
  const replay = revived.pollControlEvents("h1", { since: 0 });
  assert.deepEqual(
    replay.events.map((item) => item.eventId),
    ["ce_1", "ce_2"],
  );
  const ackedSecond = revived.pollControlEvents("h1", { ack: "ce_2" });
  assert.equal(ackedSecond.acked, true);
  assert.equal(ackedSecond.event, null);
  assert.equal(ackedSecond.pending, 0);
  const ackedAgain = revived.pollControlEvents("h1", { ack: "ce_2" });
  assert.equal(ackedAgain.acked, true);
});

test("control events ack/replay and requeue after a reconnect gap", (t) => {
  const path = hostStorePath(t);
  const broker = new HostTurnBroker({ timeoutMs: 60_000, approvalStorePath: path });
  broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-outbox" });
  broker.next("h1");
  for (const approvalId of ["ap_a", "ap_b"]) {
    broker.push("h1", "t-outbox", {
      type: "approval_request",
      approvalId,
      tool: "Read",
      input: null,
      options: ["allow", "deny"],
    });
    register(broker, { approvalId: `apr_${approvalId}`, turnId: "t-outbox", hostApprovalId: approvalId });
    broker.respondApproval({
      hostId: "h1",
      turnId: "t-outbox",
      approvalId,
      action: "allow",
      choice: "allow",
    });
  }
  const first = broker.pollControlEvents("h1");
  assert.equal(first.event.seq, 1);
  const second = broker.pollControlEvents("h1");
  assert.equal(second.event.seq, 2);
  assert.equal(broker.pollControlEvents("h1").event, null);
  assert.equal(first.pending, 2);

  const replay = broker.pollControlEvents("h1", { since: 0 });
  assert.deepEqual(
    replay.events.map((item) => item.seq),
    [1, 2],
  );
  assert.equal(replay.latestSeq, 2);

  const acked = broker.pollControlEvents("h1", { ack: "ce_2" });
  assert.equal(acked.acked, true);
  assert.equal(acked.pending, 1);
  assert.equal(broker.pollControlEvents("h1", { ack: "ce_1" }).pending, 0);
  // Unknown/expired ack ids are a harmless idempotent no-op.
  assert.equal(broker.pollControlEvents("h1", { ack: "ce_missing" }).acked, false);

  // Reconnect heuristic: a delivered-but-unacked event is requeued after the
  // configured poll gap, so a restart cannot silently lose it.
  let clock = Date.now();
  const reconnect = new HostTurnBroker({
    now: () => clock,
    timeoutMs: 60_000,
    reconnectAfterMs: 10_000,
  });
  reconnect.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-reconnect" });
  reconnect.next("h1");
  reconnect.push("h1", "t-reconnect", {
    type: "approval_request",
    approvalId: "ap_reconnect",
    tool: "Bash",
    input: null,
    options: ["allow", "deny"],
  });
  register(reconnect, {
    approvalId: "apr_reconnect",
    turnId: "t-reconnect",
    hostApprovalId: "ap_reconnect",
  });
  reconnect.respondApproval({
    hostId: "h1",
    turnId: "t-reconnect",
    approvalId: "ap_reconnect",
    action: "allow",
    choice: "allow",
  });
  const delivered = reconnect.nextControlEvent("h1");
  assert.ok(delivered?.eventId);
  clock += 5_000;
  assert.equal(reconnect.nextControlEvent("h1"), null);
  clock += 20_000;
  const redelivered = reconnect.nextControlEvent("h1");
  assert.equal(redelivered.eventId, delivered.eventId);
});

test("decisions for closed or expired turns are delivered as stale", async () => {
  const closed = new HostTurnBroker({ timeoutMs: 60_000 });
  closed.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-closed" });
  closed.next("h1");
  closed.push("h1", "t-closed", {
    type: "approval_request",
    approvalId: "ap_closed",
    tool: "Bash",
    input: null,
    options: ["allow", "deny"],
  });
  register(closed, { approvalId: "apr_closed", turnId: "t-closed", hostApprovalId: "ap_closed" });
  assert.equal(closed.cancel("h1", "t-closed"), true);
  const late = closed.respondApproval({
    hostId: "h1",
    turnId: "t-closed",
    approvalId: "ap_closed",
    action: "deny",
    choice: "deny",
    reason: "cancelled",
  });
  assert.equal(late.queued, true);
  assert.equal(late.stale, true);
  assert.equal(late.duplicate, false);
  const closedEvent = closed.nextControlEvent("h1");
  assert.equal(closedEvent.stale, true);
  assert.equal(closedEvent.action, "deny");
  assert.deepEqual(wireEvent(closedEvent), late.response);

  const expired = new HostTurnBroker({ timeoutMs: 20 });
  const handle = expired.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-expired" });
  expired.next("h1");
  expired.push("h1", "t-expired", {
    type: "approval_request",
    approvalId: "ap_expired",
    tool: "Read",
    input: null,
    options: ["allow", "deny"],
  });
  register(expired, { approvalId: "apr_expired", turnId: "t-expired", hostApprovalId: "ap_expired" });
  await withRefTimer(
    assert.rejects(
      (async () => {
        for await (const event of handle.events) {
          if (event) continue;
        }
      })(),
      /timeout/,
    ),
  );
  const expiredDecision = expired.respondApproval({
    hostId: "h1",
    turnId: "t-expired",
    approvalId: "ap_expired",
    action: "allow",
    choice: "allow",
  });
  assert.equal(expiredDecision.stale, true);
  assert.equal(expiredDecision.queued, true);
  assert.equal(expired.nextControlEvent("h1").eventId, expiredDecision.eventId);
});

test("respondApproval fails closed without a live turn or persisted binding", () => {
  const broker = new HostTurnBroker({ timeoutMs: 1_000 });
  assert.throws(
    () =>
      broker.respondApproval({
        hostId: "h1",
        turnId: "missing-turn",
        approvalId: "ap_missing",
        action: "allow",
      }),
    /unknown host approval binding/,
  );
  broker.offer({ hostId: "h1", agentId: "@a:localhost", turnId: "t-live" });
  broker.next("h1");
  assert.throws(
    () =>
      broker.respondApproval({
        hostId: "h1",
        turnId: "t-live",
        approvalId: "ap_unknown",
        action: "allow",
      }),
    /unknown approval/,
  );
  assert.throws(
    () =>
      broker.respondApproval({
        hostId: "h2",
        turnId: "t-live",
        approvalId: "ap_unknown",
        action: "allow",
      }),
    /host mismatch/,
  );
});

test("host approval binding registration is idempotent and conflict-checked", (t) => {
  const path = hostStorePath(t);
  const broker = new HostTurnBroker({ approvalStorePath: path });
  const binding = register(broker, { approvalId: "apr_a", turnId: "t-bind", hostApprovalId: "ap_bind" });
  assert.equal(binding.approvalId, "apr_a");
  const duplicate = broker.registerApproval({
    approvalId: "apr_a",
    hostId: "h1",
    turnId: "t-bind",
    hostApprovalId: "ap_bind",
  });
  assert.equal(duplicate.duplicate, true);
  assert.throws(
    () =>
      broker.registerApproval({
        approvalId: "apr_other",
        hostId: "h1",
        turnId: "t-bind",
        hostApprovalId: "ap_bind",
      }),
    /binding conflict: ap_bind/,
  );
  assert.throws(
    () =>
      broker.registerApproval({
        approvalId: "apr_a",
        hostId: "h1",
        turnId: "t-bind-2",
        hostApprovalId: "ap_bind_2",
      }),
    /binding conflict: approval apr_a/,
  );
  const reopened = new HostTurnBroker({ approvalStorePath: path });
  assert.equal(reopened.bindingForApproval("apr_a").hostApprovalId, "ap_bind");
  assert.deepEqual(reopened.bindingForApproval("apr_a").options, ["allow", "deny"]);
});

test("a corrupt host approval store fails closed", (t) => {
  const path = hostStorePath(t);
  writeFileSync(path, "{not json");
  const store = new HostApprovalStore({ path });
  assert.deepEqual(store.bindings(), []);
  assert.equal(store.bindingForApproval("apr_any"), null);
});
