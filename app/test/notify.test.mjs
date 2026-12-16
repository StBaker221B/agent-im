import { test } from "node:test";
import assert from "node:assert/strict";
import { OperatorNotifier } from "../notify.mjs";

test("generic and feishu webhook payloads plus room notification", async () => {
  const calls = [];
  const rooms = [];
  const notifier = new OperatorNotifier({
    getPolicy: () => ({
      operator: { roomId: "!ops:localhost", webhookUrl: "http://hook", webhookType: "feishu" },
    }),
    sendRoom: async (roomId, text) => rooms.push({ roomId, text }),
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 200 };
    },
  });
  const attempts = await notifier.notify({ title: "T", text: "B", severity: "high", issueId: "i1" });
  assert.deepEqual(attempts.sort(), ["room", "webhook"]);
  assert.equal(rooms[0].roomId, "!ops:localhost");
  assert.equal(calls[0].body.msg_type, "text");
  assert.match(calls[0].body.content.text, /\[Agent IM high\] T/);
});

test("generic webhook omits feishu fields", async () => {
  const calls = [];
  const notifier = new OperatorNotifier({
    getPolicy: () => ({ operator: { webhookUrl: "http://hook" } }),
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 200 };
    },
  });
  await notifier.notify({ title: "T", text: "B", severity: "low" });
  assert.equal(calls[0].source, "agent-im");
  assert.equal(calls[0].title, "T");
  assert.equal(calls[0].msg_type, undefined);
});
