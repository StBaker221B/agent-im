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

export class KeyedConcurrencyLimiter {
  constructor({ limit = 1 } = {}) {
    this.limit = Math.max(1, Number(limit) || 1);
    this.entries = new Map();
  }

  tryAcquire(key) {
    const count = this.entries.get(key) ?? 0;
    if (count >= this.limit) return false;
    this.entries.set(key, count + 1);
    return true;
  }

  release(key) {
    const count = this.entries.get(key) ?? 0;
    if (count <= 1) this.entries.delete(key);
    else this.entries.set(key, count - 1);
  }
}
