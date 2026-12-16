import test from "node:test";
import assert from "node:assert/strict";
import { applyAutoRecoveryPolicy } from "../auto-recovery.mjs";

test("auto recovery policy is opt-in and bounded", () => {
  const gateway = {};
  assert.deepEqual(applyAutoRecoveryPolicy(gateway, {}), {
    autoReplay: false,
    autoRetry: false,
    maxAutoRetries: 1,
  });
  assert.equal(gateway.autoReplay, false);

  const applied = applyAutoRecoveryPolicy(gateway, {
    autoReplay: true,
    autoRetry: 1,
    maxAutoRetries: 99,
  });
  assert.deepEqual(applied, { autoReplay: true, autoRetry: true, maxAutoRetries: 5 });
  assert.equal(gateway.maxAutoRetries, 5);
  assert.equal(applyAutoRecoveryPolicy(null, { autoReplay: true }), null);
});
