// Lifecycle management for runtimes created by remote org-host turns.
// Entries are reused for session continuity but never evicted while leased.

async function closeRuntime(runtime) {
  try {
    await runtime?.close?.();
  } catch {
    // Resource cleanup is best effort; the turn result should stand.
  }
}

function waitForDrain(res) {
  if (res.destroyed || res.writableEnded || typeof res.once !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      res.off?.("drain", done);
      res.off?.("close", done);
      res.off?.("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

export class OrgExecRuntimePool {
  constructor({ maxEntries = 200, idleMs = 30 * 60_000, now = Date.now } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 200);
    this.idleMs = Math.max(1, Number(idleMs) || 30 * 60_000);
    this.now = now;
    this.entries = new Map();
    // Entries removed/replaced while still leased: kept alive until the last
    // active lease releases, then closed.
    this.retired = new Set();
    this.pending = new Map();
    this.closed = new WeakSet();
  }

  get size() {
    return this.entries.size;
  }

  async #close(runtime) {
    if (!runtime) return;
    if (typeof runtime === "object" || typeof runtime === "function") {
      if (this.closed.has(runtime)) return;
      this.closed.add(runtime);
    }
    await closeRuntime(runtime);
  }

  #retire(entry) {
    if (!entry) return Promise.resolve();
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.retired = true;
    if (entry.refs > 0) {
      this.retired.add(entry);
      return Promise.resolve();
    }
    this.retired.delete(entry);
    return this.#close(entry.runtime);
  }

  async acquire(key, type, create) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const existing = this.entries.get(key);
      if (existing?.type === type) {
        existing.refs += 1;
        existing.lastUsedAt = this.now();
        return this.#lease(existing);
      }
      if (existing) {
        // Type changed: an idle entry closes immediately; a leased entry is
        // retired and only closed once its last active lease releases.
        await this.#retire(existing);
      }

      const pending = this.pending.get(key);
      if (pending) {
        await pending.promise;
        continue;
      }

      const promise = (async () => {
        const runtime = await create();
        const entry = {
          key,
          type,
          runtime,
          refs: 0,
          lastUsedAt: this.now(),
          retired: false,
        };
        this.entries.set(key, entry);
        return entry;
      })();
      this.pending.set(key, { type, promise });
      let entry;
      try {
        entry = await promise;
      } finally {
        if (this.pending.get(key)?.promise === promise) this.pending.delete(key);
      }
      const current = this.entries.get(key);
      if (!current || current !== entry) {
        // Lost a race with another acquire/cleanup: never leak the new runtime.
        await this.#retire(entry);
        if (current?.type === type) continue;
        throw new Error("runtime pool entry changed during acquire");
      }
      await this.#trim(key);
      const kept = this.entries.get(key);
      if (!kept || kept !== entry || kept.type !== type) {
        throw new Error("runtime pool entry changed during acquire");
      }
      kept.refs += 1;
      kept.lastUsedAt = this.now();
      return this.#lease(kept);
    }
    throw new Error("runtime pool acquire contended");
  }

  #lease(entry) {
    let released = false;
    return {
      key: entry.key,
      runtime: entry.runtime,
      release: async ({ discard = false } = {}) => {
        if (released) return;
        released = true;
        await this.release(entry.key, entry.runtime, { discard, entry });
      },
    };
  }

  async release(key, runtime, { discard = false, entry = null } = {}) {
    const current = this.entries.get(key);
    const matched =
      entry && entry.runtime === runtime ? entry : current?.runtime === runtime ? current : null;
    let target = matched;
    if (!target) {
      for (const item of this.retired) {
        if (item.key === key && item.runtime === runtime) {
          target = item;
          break;
        }
      }
    }
    if (!target) {
      // Entry lost/replaced without our reference: always close the orphan,
      // regardless of discard, so a released lease can never leak a runtime.
      await this.#close(runtime);
      return false;
    }
    target.refs = Math.max(0, target.refs - 1);
    target.lastUsedAt = this.now();
    const isCurrent = this.entries.get(key) === target;
    if (discard || target.retired || !isCurrent) {
      if (isCurrent) this.entries.delete(key);
      target.retired = true;
      if (target.refs > 0) {
        // Other leases still hold it; close on their last release.
        this.retired.add(target);
        return true;
      }
      this.retired.delete(target);
      await this.#close(target.runtime);
      return true;
    }
    await this.#trim();
    return true;
  }

  async prune() {
    const now = this.now();
    const expired = [];
    for (const [key, entry] of this.entries) {
      if (entry.refs === 0 && now - entry.lastUsedAt >= this.idleMs) {
        expired.push([key, entry]);
      }
    }
    for (const [key] of expired) this.entries.delete(key);
    await Promise.all(expired.map(([, entry]) => this.#close(entry.runtime)));
    return expired.length;
  }

  async #trim(protectedKey = null) {
    while (this.entries.size > this.maxEntries) {
      let oldestKey = null;
      let oldest = null;
      for (const [key, entry] of this.entries) {
        if (key === protectedKey) continue;
        if (entry.refs > 0) continue;
        if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
          oldestKey = key;
          oldest = entry;
        }
      }
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
      await this.#close(oldest.runtime);
    }
  }

  async closeAll() {
    if (this.pending.size) {
      await Promise.allSettled([...this.pending.values()].map((item) => item.promise));
    }
    const entries = [...this.entries.values(), ...this.retired];
    this.entries.clear();
    this.retired.clear();
    await Promise.all(entries.map((entry) => this.#close(entry.runtime)));
    return entries.length;
  }
}

/**
 * Relay runtime events to an HTTP response while making client disconnects
 * cancel the runtime and abort the relay without waiting for another event.
 */
export async function streamRuntimeTurn({ runtime, session, envelope, res, onAbort = null }) {
  if (res.destroyed || res.writableEnded) {
    await Promise.resolve(onAbort?.(session) ?? runtime?.interrupt?.(session)).catch(() => {});
    return { aborted: true, discarded: true };
  }
  let disconnected = false;
  let runtimeFailed = false;
  let resolveDisconnect;
  const disconnect = new Promise((resolve) => {
    resolveDisconnect = resolve;
  });
  const handleClose = () => {
    if (res.writableEnded) return;
    disconnected = true;
    resolveDisconnect();
    Promise.resolve(onAbort?.(session) ?? runtime?.interrupt?.(session)).catch(() => {});
  };
  res.once?.("close", handleClose);
  let iterator;
  try {
    const stream = runtime.send(session, envelope);
    iterator = stream?.[Symbol.asyncIterator]?.();
    if (!iterator) throw new Error("runtime.send did not return an async iterable");
    while (true) {
      const next = iterator.next();
      next.catch(() => {});
      const step = await Promise.race([
        next.then(
          (value) => ({ kind: "next", value }),
          (error) => ({ kind: "error", error }),
        ),
        disconnect.then(() => ({ kind: "disconnect" })),
      ]);
      if (step.kind === "disconnect") {
        Promise.resolve(iterator.return?.()).catch(() => {});
        return { aborted: true, discarded: true };
      }
      if (step.kind === "error") throw step.error;
      if (step.value.done) {
        return { aborted: disconnected, discarded: disconnected || runtimeFailed };
      }
      if (step.value.value?.type === "error") runtimeFailed = true;
      if (!res.writableEnded && !res.destroyed) {
        const ok = res.write(`${JSON.stringify(step.value.value)}\n`);
        if (ok === false) await waitForDrain(res);
      }
    }
  } finally {
    res.off?.("close", handleClose);
  }
}
