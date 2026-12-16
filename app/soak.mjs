/** Summarize soak samples from scripts/soak.mjs. */
export function summarizeSoak(samples = []) {
  const rows = samples.filter(Boolean);
  if (!rows.length) {
    return { count: 0, failures: 0, errorRate: 0, p95Ms: 0, memoryStartMb: null, memoryEndMb: null };
  }
  const failures = rows.filter((row) => !row.ok).length;
  const latencies = rows.map((row) => Number(row.ms) || 0).sort((a, b) => a - b);
  const percentile = (p) =>
    latencies[Math.min(latencies.length - 1, Math.ceil((p / 100) * latencies.length) - 1)] ?? 0;
  const withRss = rows.filter((row) => Number.isFinite(row.rssMb));
  return {
    count: rows.length,
    failures,
    errorRate: failures / rows.length,
    p95Ms: percentile(95),
    memoryStartMb: withRss.length ? withRss[0].rssMb : null,
    memoryEndMb: withRss.length ? withRss.at(-1).rssMb : null,
  };
}
