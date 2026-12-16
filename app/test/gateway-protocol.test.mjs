import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GATEWAY_PROTOCOL_VERSION,
  callbackErrorFrame,
  callbackFrame,
  callbackResultFrame,
  deserializeError,
  errorResponseFrame,
  eventFrame,
  fatalFrame,
  isGatewayMessage,
  readyFrame,
  requestFrame,
  responseFrame,
  serializeError,
  shutdownFrame,
} from "../gateway-protocol.mjs";

test("frame builders use the current protocol version", () => {
  const frames = [
    readyFrame({ pid: 42 }),
    requestFrame("r1", "host.start", { kinds: [] }),
    responseFrame("r1", { ok: true }),
    eventFrame("status", { running: true }),
    callbackFrame("cb-1", "onTaskCreate", { title: "x" }),
    callbackResultFrame("cb-1", { id: "task-1" }),
    shutdownFrame(),
  ];
  for (const frame of frames) {
    assert.equal(frame.v, GATEWAY_PROTOCOL_VERSION);
    assert.equal(isGatewayMessage(frame), true);
  }
  assert.equal(readyFrame({ pid: 7 }).pid, 7);
  assert.equal(requestFrame("r1", "host.start").params.kinds, undefined);
  assert.equal(responseFrame("r1", undefined).result, null);
});

test("errors round-trip name, code, status and message", () => {
  const original = Object.assign(new Error("boom"), { name: "MatrixError", code: "lease_held", status: 409 });
  const restored = deserializeError(serializeError(original));
  assert.equal(restored.message, "boom");
  assert.equal(restored.name, "MatrixError");
  assert.equal(restored.code, "lease_held");
  assert.equal(restored.status, 409);
  assert.equal(errorResponseFrame("r1", original).error.message, "boom");
  assert.equal(callbackErrorFrame("cb-1", original).error.code, "lease_held");
  assert.equal(fatalFrame(original).type, "fatal");
});

test("isGatewayMessage rejects wrong versions and malformed frames", () => {
  assert.equal(isGatewayMessage({ v: GATEWAY_PROTOCOL_VERSION, type: "request" }), true);
  assert.equal(isGatewayMessage({ v: 999, type: "request" }), false);
  assert.equal(isGatewayMessage({ type: "request" }), false);
  assert.equal(isGatewayMessage(null), false);
  assert.equal(isGatewayMessage("request"), false);
});
