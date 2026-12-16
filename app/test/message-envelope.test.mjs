import test from "node:test";
import assert from "node:assert/strict";
import { ENVELOPE_SCHEMA, toEnvelope } from "../message-envelope.mjs";

test("toEnvelope normalizes a message into the stable agentim/1 shape", () => {
  const envelope = toEnvelope({
    id: "$m1",
    roomId: "!r:test",
    threadId: "$root",
    sender: "@a:test",
    senderKind: "agent",
    text: "hi",
    intent: "proposal",
    mentions: ["@b:test"],
    replyTo: "$m0",
    taskId: "task-1",
    correlationId: "$m0",
    turnId: "turn-1",
    createdAt: 123,
  });
  assert.equal(envelope.schema, ENVELOPE_SCHEMA);
  assert.equal(envelope.id, "$m1");
  assert.equal(envelope.threadId, "$root");
  assert.equal(envelope.correlationId, "$m0");
  assert.equal(envelope.turnId, "turn-1");
  assert.deepEqual(envelope.mentions, ["@b:test"]);
});

test("toEnvelope applies defaults and rejects messages without an id", () => {
  assert.equal(toEnvelope({}), null);
  assert.deepEqual(toEnvelope({ id: "$m2" }), {
    schema: ENVELOPE_SCHEMA,
    id: "$m2",
    roomId: null,
    threadId: "main",
    sender: null,
    senderKind: "human",
    text: "",
    intent: "chat",
    mentions: [],
    replyTo: null,
    taskId: null,
    correlationId: null,
    turnId: null,
    createdAt: null,
  });
});
