import { test } from "node:test";
import assert from "node:assert/strict";
import { GATEWAY_MODES, gatewayModeFromEnv } from "../gateway-config.mjs";

test("gateway mode defaults to inprocess", () => {
  assert.equal(gatewayModeFromEnv({}), "inprocess");
  assert.equal(gatewayModeFromEnv({ AGENT_IM_GATEWAY: "" }), "inprocess");
  assert.deepEqual([...GATEWAY_MODES], ["inprocess", "process"]);
});

test("gateway mode accepts inprocess and process case-insensitively", () => {
  assert.equal(gatewayModeFromEnv({ AGENT_IM_GATEWAY: "inprocess" }), "inprocess");
  assert.equal(gatewayModeFromEnv({ AGENT_IM_GATEWAY: " INPROCESS " }), "inprocess");
  assert.equal(gatewayModeFromEnv({ AGENT_IM_GATEWAY: "process" }), "process");
  assert.equal(gatewayModeFromEnv({ AGENT_IM_GATEWAY: "Process" }), "process");
});

test("invalid gateway mode fails fast", () => {
  assert.throws(() => gatewayModeFromEnv({ AGENT_IM_GATEWAY: "child" }), /AGENT_IM_GATEWAY/);
});
