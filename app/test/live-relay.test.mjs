import test from "node:test";
import assert from "node:assert/strict";
import { compactLiveEvent, createLiveRelayThrottle, validateRemoteLiveEvent } from "../live-relay.mjs";

const base = { roomId: "!room:abc", agentId: "@agent:host1.lan", threadId: "main" };
const sender = { hostId: "host_1", matrixServerName: "host1.lan" };

test("compactLiveEvent forwards tool status with bounded input/output and skips streaming deltas", () => {
  assert.equal(compactLiveEvent({ ...base, type: "text_delta", text: "hi" }), null);
  assert.equal(compactLiveEvent({ ...base, type: "progress" }), null);
  const tool = compactLiveEvent({
    ...base,
    type: "tool_use",
    id: "tool-1",
    name: "PowerShell",
    input: { command: "x".repeat(500), nested: { deep: { value: "y".repeat(500) } } },
  });
  assert.equal(tool.type, "tool_use");
  assert.equal(tool.input.command.length, 240);
  assert.equal(tool.input.nested.deep, null);
  const result = compactLiveEvent({
    ...base,
    type: "tool_result",
    toolUseId: "tool-1",
    output: "z".repeat(2000),
    isError: false,
  });
  assert.equal(result.output.length, 600);
  const start = compactLiveEvent({ ...base, type: "turn_start" });
  assert.equal(start.type, "turn_start");
});

test("validateRemoteLiveEvent requires agent domain matching the signed sender host", () => {
  const ok = validateRemoteLiveEvent({ ...base, type: "turn_start" }, sender);
  assert.equal(ok.remote, true);
  assert.equal(ok.hostId, "host_1");
  assert.equal(
    validateRemoteLiveEvent({ ...base, agentId: "@agent:other.lan", type: "turn_start" }, sender),
    null,
  );
  assert.equal(validateRemoteLiveEvent({ ...base, type: "turn_start" }, null), null);
});

test("createLiveRelayThrottle keeps lifecycle events immediate but throttles tool bursts", () => {
  let now = 1000;
  const throttle = createLiveRelayThrottle({ minIntervalMs: 150, now: () => now });
  const tool = { ...base, type: "tool_use", id: "t1", name: "Read", input: {} };
  assert.equal(throttle.shouldSend(tool), true);
  assert.equal(throttle.shouldSend({ ...tool, id: "t2" }), false);
  now += 200;
  assert.equal(throttle.shouldSend({ ...tool, id: "t3" }), true);
  assert.equal(throttle.shouldSend({ ...base, type: "turn_start" }), true);
  assert.equal(throttle.shouldSend({ ...base, type: "turn_end", text: "done" }), true);
});
