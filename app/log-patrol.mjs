// Periodic log/audit patrol. Rules first; no LLM. Creates deduplicated issues
// and notifies only for new high-severity findings.

export class LogPatrol {
  constructor({ issueStore, logsSummary, notify = null, intervalMs = 10 * 60_000, log = console.log }) {
    this.issueStore = issueStore;
    this.logsSummary = logsSummary;
    this.notify = notify;
    this.intervalMs = Math.max(60_000, Number(intervalMs) || 600_000);
    this.log = log;
    this.timer = null;
    this.running = false;
    this.seen = new Map();
  }

  #baselineBySource() {
    const out = new Map();
    const issues = (() => {
      try {
        return this.issueStore.list({ limit: 1000 });
      } catch {
        return [];
      }
    })();
    for (const issue of issues) {
      if (!issue?.source || out.has(issue.source)) continue;
      const raw = issue.source.startsWith("audit:") ? issue.details?.count : issue.details?.errorLines;
      const value = Number(raw);
      if (raw !== undefined && raw !== null && Number.isFinite(value)) out.set(issue.source, value);
    }
    return out;
  }

  #shouldRecord(source, value, baseline) {
    const current = Number(value) || 0;
    if (this.seen.has(source)) {
      const previous = this.seen.get(source);
      if (current <= previous) {
        if (current < previous) this.seen.set(source, current);
        return false;
      }
      return true;
    }
    if (baseline.has(source) && current <= baseline.get(source)) {
      this.seen.set(source, current);
      return false;
    }
    return true;
  }

  async run() {
    if (this.running) return [];
    this.running = true;
    try {
      const summary = await this.logsSummary();
      const created = [];
      const baseline = this.#baselineBySource();
      const seenFiles = new Set();
      for (const [file, info] of Object.entries(summary.logs ?? {})) {
        const source = `log:${file}`;
        seenFiles.add(source);
        const errors = Number(info.errorLines) || 0;
        if (errors <= 0) {
          this.seen.set(source, 0);
          continue;
        }
        if (!this.#shouldRecord(source, errors, baseline)) continue;
        const severity = errors >= 5 ? "high" : "medium";
        const result = this.issueStore.create({
          source,
          severity,
          message: `${file}: ${errors} error line(s) in the recent log tail`,
          details: { lines: info.lines, errorLines: errors, samples: info.samples ?? [] },
        });
        this.seen.set(source, errors);
        if (result.created) created.push(result.issue);
      }
      for (const source of [...this.seen.keys()]) {
        if (source.startsWith("log:") && !seenFiles.has(source)) this.seen.set(source, 0);
      }
      const ERROR_KINDS = new Set([
        "turn_error",
        "send_error",
        "session_error",
        "turn_timeout",
        "task_dispatch_error",
        "task_status_error",
        "task_create_error",
        "room_create_error",
      ]);
      const auditCounts = summary.audit?.last24h ?? {};
      const seenKinds = new Set();
      for (const [kind, count] of Object.entries(auditCounts)) {
        if (!ERROR_KINDS.has(kind)) continue;
        const source = `audit:${kind}`;
        seenKinds.add(source);
        if (!count) {
          this.seen.set(source, 0);
          continue;
        }
        if (!this.#shouldRecord(source, count, baseline)) continue;
        const severity = ["turn_error", "task_dispatch_error", "send_error", "turn_timeout"].includes(kind)
          ? "high"
          : "medium";
        const result = this.issueStore.create({
          source,
          severity,
          message: `${kind}: ${count} event(s) in the last 24h`,
          details: { count },
        });
        this.seen.set(source, count);
        if (result.created) created.push(result.issue);
      }
      for (const source of [...this.seen.keys()]) {
        if (source.startsWith("audit:") && !seenKinds.has(source)) this.seen.set(source, 0);
      }
      for (const issue of created.filter((item) => item.severity === "high")) {
        await this.notify?.({
          title: `日志巡检：${issue.message}`,
          text: "需要关注；可在待办/审计页查看。",
          severity: "high",
          issueId: issue.id,
        }).catch?.(() => {});
      }
      return created;
    } finally {
      this.running = false;
    }
  }

  start({ initialDelayMs = 10_000 } = {}) {
    if (this.timer) return;
    this.timer = setInterval(
      () => this.run().catch((err) => this.log(`[log-patrol] ${err.message}`)),
      this.intervalMs,
    );
    this.timer.unref?.();
    setTimeout(
      () => this.run().catch((err) => this.log(`[log-patrol] ${err.message}`)),
      initialDelayMs,
    ).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
