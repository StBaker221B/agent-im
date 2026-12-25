// Signed event push subscriptions for external agents (R-EXT-03 slice 1).
import { createHmac } from "node:crypto";

export const AGENT_WEBHOOK_EVENTS = ["inbox", "wake", "interrupt"];

export function signAgentWebhook({ secret, timestamp, body }) {
  const mac = createHmac("sha256", String(secret ?? ""))
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return `sha256=${mac}`;
}

export function normalizeWebhookEvents(events, fallback = ["inbox"]) {
  const list = Array.isArray(events) ? events : fallback;
  const filtered = [
    ...new Set(list.map((v) => String(v).trim()).filter((v) => AGENT_WEBHOOK_EVENTS.includes(v))),
  ];
  return filtered.length ? filtered : ["inbox"];
}

export function buildAgentWebhookPayload({
  event,
  agentId,
  eventId,
  roomId = null,
  threadId = null,
  type = null,
  occurredAt = Date.now(),
}) {
  return JSON.stringify({
    version: 1,
    event: AGENT_WEBHOOK_EVENTS.includes(event) ? event : "inbox",
    agentId,
    eventId: eventId ?? null,
    roomId,
    threadId,
    type,
    occurredAt: new Date(occurredAt).toISOString(),
  });
}
