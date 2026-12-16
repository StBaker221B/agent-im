#!/usr/bin/env node
// Bounded health soak. It does not call model providers.
//
//   npm run soak -- --minutes 1
//   npm run soak -- --minutes 0.1 --interval-ms 500 --base-url http://127.0.0.1:8790

import { setTimeout as sleep } from "node:timers/promises";
import { summarizeSoak } from "../app/soak.mjs";

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("Usage: node scripts/soak.mjs [--base-url url] [--minutes n] [--interval-ms n] [--json]");
  process.exit(0);
}

const base = String(arg("base-url", process.env.AGENT_IM_BASE_URL ?? "http://127.0.0.1:8790")).replace(
  /\/+$/,
  "",
);
const minutes = Math.max(0, Number(arg("minutes", "1")) || 0);
const intervalMs = Math.max(100, Number(arg("interval-ms", "5000")) || 5000);
const endAt = Date.now() + minutes * 60_000;
const samples = [];

do {
  const started = performance.now();
  let ok = false;
  let rssMb = null;
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
    const data = await res.json().catch(() => null);
    ok = res.ok && data?.ok === true;
    rssMb = Number.isFinite(data?.rssMb) ? data.rssMb : null;
  } catch {
    ok = false;
  }
  samples.push({ ok, ms: Math.round(performance.now() - started), rssMb });
  if (Date.now() < endAt) await sleep(intervalMs);
} while (Date.now() < endAt);

const summary = summarizeSoak(samples);
const report = { base, minutes, intervalMs, ...summary };
if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`soak ${base} ${summary.count} samples in ${minutes} min`);
  console.log(
    `failures=${summary.failures} errorRate=${(summary.errorRate * 100).toFixed(1)}% p95=${summary.p95Ms}ms`,
  );
  console.log(`rss ${summary.memoryStartMb ?? "?"}MB -> ${summary.memoryEndMb ?? "?"}MB`);
}
process.exit(summary.failures === 0 ? 0 : 1);
