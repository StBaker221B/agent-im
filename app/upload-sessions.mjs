// In-memory chunked upload sessions with TTL sweeping and per-user/total
// quotas. New sessions are rejected when a quota is full instead of evicting
// another user's in-flight upload.

export class UploadSessionStore {
  constructor({
    ttlMs = 15 * 60_000,
    maxSessions = 20,
    maxPerUser = 4,
    sweepMs = 30_000,
    now = Date.now,
  } = {}) {
    this.ttlMs = Math.max(1_000, Number(ttlMs) || 15 * 60_000);
    this.maxSessions = Math.max(1, Number(maxSessions) || 20);
    this.maxPerUser = Math.max(1, Number(maxPerUser) || 4);
    this.now = now;
    this.sessions = new Map();
    this.sweepMs = Math.max(
      100,
      Math.min(60_000, Number(sweepMs) || Math.min(30_000, Math.max(1_000, Math.floor(this.ttlMs / 2)))),
    );
    this.timer = setInterval(() => this.prune(), this.sweepMs);
    this.timer.unref?.();
  }

  get size() {
    return this.sessions.size;
  }

  prune(now = this.now()) {
    let removed = 0;
    for (const [id, session] of this.sessions) {
      const last = session.updatedAt ?? session.createdAt ?? 0;
      if (now - last > this.ttlMs) {
        this.sessions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  get(id) {
    this.prune();
    return this.sessions.get(id) ?? null;
  }

  countForUser(senderId) {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.senderId === senderId) count += 1;
    }
    return count;
  }

  create(input) {
    this.prune();
    if (this.countForUser(input.senderId) >= this.maxPerUser) {
      return {
        ok: false,
        status: 429,
        error: "同时进行的上传会话过多，请先完成或取消已有上传",
      };
    }
    if (this.sessions.size >= this.maxSessions) {
      return {
        ok: false,
        status: 429,
        error: "服务器正在处理的上传过多，请稍后重试",
      };
    }
    const now = this.now();
    const session = {
      ...input,
      chunks: [],
      received: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(session.id, session);
    return { ok: true, session };
  }

  delete(id) {
    return this.sessions.delete(id);
  }

  close() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
