import { test } from "node:test";
import assert from "node:assert/strict";
import { FixedWindowLimiter, KeyedConcurrencyLimiter } from "../rate-limit.mjs";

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

test("keyed concurrency limiter reserves slots synchronously per key", () => {
  const limiter = new KeyedConcurrencyLimiter({ limit: 2 });
  assert.equal(limiter.tryAcquire("host-a"), true);
  assert.equal(limiter.tryAcquire("host-b"), true);
  assert.equal(limiter.tryAcquire("host-a"), true);
  assert.equal(limiter.tryAcquire("host-a"), false);
  limiter.release("host-a");
  assert.equal(limiter.tryAcquire("host-a"), true);
  limiter.release("host-a");
  limiter.release("host-a");
  limiter.release("host-a");
  assert.equal(limiter.tryAcquire("host-a"), true);
});
