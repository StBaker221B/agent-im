import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateCost, isPeakTime, resolveModel } from "../model-pricing.mjs";

const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };

test("peak hours are Beijing weekdays 9-12 and 14-18", () => {
  assert.equal(isPeakTime(new Date("2026-11-23T02:00:00Z")), true); // Mon 10:00
  assert.equal(isPeakTime(new Date("2026-11-23T04:00:00Z")), false); // Mon 12:00
  assert.equal(isPeakTime(new Date("2026-11-23T06:00:00Z")), true); // Mon 14:00
  assert.equal(isPeakTime(new Date("2026-11-23T10:00:00Z")), false); // Mon 18:00
  assert.equal(isPeakTime(new Date("2026-11-28T02:00:00Z")), false); // Sat 10:00
});

test("flash pricing uses cache-miss input and output", () => {
  const peak = estimateCost({
    model: "deepseek-flash",
    usage,
    at: new Date("2026-11-23T02:00:00Z"),
    usdCny: 7.2,
  });
  assert.equal(peak.cny, 10);
  assert.equal(peak.peak, true);
  assert.ok(Math.abs(peak.usd - 10 / 7.2) < 1e-9);
  const off = estimateCost({
    model: "deepseek-flash",
    usage,
    at: new Date("2026-11-23T04:00:00Z"),
  });
  assert.equal(off.cny, 5);
  assert.equal(off.peak, false);
});

test("v4-pro and aliases resolve to the documented table", () => {
  assert.equal(resolveModel("deepseek-v4-pro"), "deepseek-v4-pro");
  assert.equal(resolveModel("deepseek-v4-flash"), "deepseek-flash");
  assert.equal(resolveModel("deepseek-v4-flash-vision-exp"), "deepseek-flash");
  const pro = estimateCost({
    model: "deepseek-v4-pro",
    usage,
    at: new Date("2026-11-23T04:00:00Z"),
  });
  assert.equal(pro.cny, 18);
});

test("cache-hit tokens use the hit price and prompt_* fallbacks work", () => {
  const cost = estimateCost({
    model: "deepseek-flash",
    usage: {
      prompt_cache_hit_tokens: 1_000_000,
      prompt_cache_miss_tokens: 1_000_000,
      completion_tokens: 1_000_000,
    },
    at: new Date("2026-11-23T04:00:00Z"),
  });
  assert.equal(cost.cny, 0.02 + 1 + 4);
});

test("unknown models return null", () => {
  assert.equal(resolveModel("mystery-model"), null);
  assert.equal(estimateCost({ model: null, usage }), null);
  assert.equal(estimateCost({ model: "mystery-model", usage }), null);
});

test("normalized cache fields use uncached input without double counting", () => {
  const cost = estimateCost({
    model: "deepseek-flash",
    usage: {
      input_tokens: 2_000_000,
      uncached_input_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      output_tokens: 1_000_000,
    },
    at: new Date("2026-11-23T04:00:00Z"),
  });
  assert.equal(cost.cny, 0.02 + 1 + 4);
});

test("legacy cached_input_tokens subtracts cached from input", () => {
  const cost = estimateCost({
    model: "deepseek-flash",
    usage: { input_tokens: 2_000_000, cached_input_tokens: 1_000_000, output_tokens: 0 },
    at: new Date("2026-11-23T04:00:00Z"),
  });
  assert.equal(cost.cny, 0.02 + 1);
});
