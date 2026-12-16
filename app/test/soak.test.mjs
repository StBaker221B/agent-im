import test from "node:test";
import assert from "node:assert/strict";
import { summarizeSoak } from "../soak.mjs";

test("soak summary reports failures, p95 and memory drift", () => {
  const summary = summarizeSoak([
    { ok: true, ms: 10, rssMb: 100 },
    { ok: true, ms: 20, rssMb: 105 },
    { ok: false, ms: 30, rssMb: 110 },
    { ok: true, ms: 40, rssMb: 115 },
  ]);
  assert.equal(summary.count, 4);
  assert.equal(summary.failures, 1);
  assert.equal(summary.errorRate, 0.25);
  assert.equal(summary.p95Ms, 40);
  assert.equal(summary.memoryStartMb, 100);
  assert.equal(summary.memoryEndMb, 115);
  assert.deepEqual(summarizeSoak([]), {
    count: 0,
    failures: 0,
    errorRate: 0,
    p95Ms: 0,
    memoryStartMb: null,
    memoryEndMb: null,
  });
});
