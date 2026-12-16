import { test } from "node:test";
import assert from "node:assert/strict";
import { FixedWindowLimiter } from "../rate-limit.mjs";

test("fixed window limiter blocks after the limit and resets", () => {
  let clock = Date.now();
  const limiter = new FixedWindowLimiter({ limit: 3, windowMs: 10_000, now: () => clock });
  assert.equal(limiter.check("ip").allowed, true);
  assert.equal(limiter.check("ip").allowed, true);
  assert.equal(limiter.check("ip").allowed, true);
  const blocked = limiter.check("ip");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);
  assert.equal(limiter.check("other").allowed, true);
  clock += 10_001;
  assert.equal(limiter.check("ip").allowed, true);
});
