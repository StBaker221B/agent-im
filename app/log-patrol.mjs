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
  }

  async run() {
    if (this.running) return [];
    this.running = true;
    try {
      const summary = await this.logsSummary();
      const created = [];
      for (const [file, info] of Object.entries(summary.logs ?? {})) {
        const errors = Number(info.errorLines) || 0;
        if (errors <= 0) continue;
        const severity = errors >= 5 ? "high" : "medium";
        const result = this.issueStore.create({
          source: `log:${file}`,
          severity,
          message: `${file}: ${errors} error lines`,
          details: { lines: info.lines, samples: info.samples ?? [] },
        });
        if (result.created) created.push(result.issue);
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
      for (const [kind, count] of Object.entries(summary.audit?.last24h ?? {})) {
        if (!count || !ERROR_KINDS.has(kind)) continue;
        const severity = ["turn_error", "task_dispatch_error", "send_error", "turn_timeout"].includes(kind)
          ? "high"
          : "medium";
        const result = this.issueStore.create({
          source: `audit:${kind}`,
          severity,
          message: `${kind}: ${count} event(s) in 24h`,
          details: { count },
        });
        if (result.created) created.push(result.issue);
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
