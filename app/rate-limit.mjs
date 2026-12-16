// Fixed-window per-key limiter for mutating API calls.
// Login has its own limiter; this one caps POST/PATCH/DELETE by client IP.

export class FixedWindowLimiter {
  constructor({ limit = 120, windowMs = 60_000, now = Date.now } = {}) {
    this.limit = Math.max(1, Number(limit) || 120);
    this.windowMs = Math.max(1_000, Number(windowMs) || 60_000);
    this.now = now;
    this.entries = new Map();
  }

  check(key) {
    const now = this.now();
    const entry = this.entries.get(key);
    if (!entry || entry.resetAt <= now) {
      this.entries.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, retryAfterMs: 0 };
    }
    if (entry.count >= this.limit) {
      return { allowed: false, retryAfterMs: Math.max(1, entry.resetAt - now) };
    }
    entry.count += 1;
    return { allowed: true, retryAfterMs: 0 };
  }
}
