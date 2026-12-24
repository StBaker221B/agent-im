import test from "node:test";
import assert from "node:assert/strict";
import { buildAgentWebhookPayload, normalizeWebhookEvents, signAgentWebhook } from "../agent-webhooks.mjs";

test("agent webhooks: normalize events, payload and HMAC signature", () => {
  assert.deepEqual(normalizeWebhookEvents(["wake", "inbox", "bad", "wake"]), ["wake", "inbox"]);
  assert.deepEqual(normalizeWebhookEvents([]), ["inbox"]);
  const body = buildAgentWebhookPayload({
    event: "inbox",
    agentId: "@a:host",
    eventId: "e1",
    roomId: "!r:host",
    threadId: "main",
    occurredAt: 1000,
  });
  const parsed = JSON.parse(body);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.event, "inbox");
  assert.equal(parsed.agentId, "@a:host");
  assert.equal(parsed.occurredAt, new Date(1000).toISOString());
  const sig = signAgentWebhook({ secret: "s", timestamp: "123", body });
  assert.match(sig, /^sha256=[a-f0-9]{64}$/);
  assert.notEqual(sig, signAgentWebhook({ secret: "t", timestamp: "123", body }));
});
