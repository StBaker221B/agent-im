import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { OrgExecRuntimePool, streamRuntimeTurn } from "../org-exec-runtimes.mjs";

function fakeRuntime() {
  return {
    closed: 0,
    interrupted: 0,
    async close() {
      this.closed += 1;
    },
    async interrupt() {
      this.interrupted += 1;
    },
  };
}

test("org runtime pool deduplicates concurrent creation and closes only on discard", async () => {
  const pool = new OrgExecRuntimePool();
  let creates = 0;
  const create = async () => {
    creates += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return fakeRuntime();
  };
  const [first, second] = await Promise.all([
    pool.acquire("sender:agent", "script", create),
    pool.acquire("sender:agent", "script", create),
  ]);
  assert.equal(creates, 1);
  assert.equal(first.runtime, second.runtime);
  assert.equal(pool.size, 1);
  await first.release();
  assert.equal(first.runtime.closed, 0);
  await second.release({ discard: true });
  assert.equal(second.runtime.closed, 1);
  assert.equal(pool.size, 0);
});

test("org runtime pool clears a failed concurrent creation and allows retry", async () => {
  const pool = new OrgExecRuntimePool();
  let attempts = 0;
  const create = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("spawn failed");
    return fakeRuntime();
  };
  const results = await Promise.allSettled([
    pool.acquire("sender:agent", "script", create),
    pool.acquire("sender:agent", "script", create),
  ]);
  assert.deepEqual(
    results.map((item) => item.status),
    ["rejected", "rejected"],
  );
  assert.equal(attempts, 1);
  assert.equal(pool.size, 0);
  const lease = await pool.acquire("sender:agent", "script", create);
  assert.equal(attempts, 2);
  assert.equal(pool.size, 1);
  await lease.release({ discard: true });
});

test("org runtime pool prunes idle entries without evicting active leases", async () => {
  let clock = 0;
  const pool = new OrgExecRuntimePool({ maxEntries: 2, idleMs: 1_000, now: () => clock });
  const first = await pool.acquire("first", "script", async () => fakeRuntime());
  const second = await pool.acquire("second", "script", async () => fakeRuntime());
  await first.release();
  clock = 1_500;
  assert.equal(await pool.prune(), 1);
  assert.equal(first.runtime.closed, 1);
  assert.equal(pool.size, 1);

  const third = await pool.acquire("third", "script", async () => fakeRuntime());
  await second.release();
  await third.release();
  assert.equal(await pool.closeAll(), 2);
});

test("org runtime pool keeps an actively used entry while trimming another", async () => {
  const pool = new OrgExecRuntimePool({ maxEntries: 2 });
  const idle = await pool.acquire("idle", "script", async () => fakeRuntime());
  await idle.release();
  const active = await pool.acquire("active", "script", async () => fakeRuntime());
  const newer = await pool.acquire("newer", "script", async () => fakeRuntime());
  assert.equal(pool.size, 2);
  assert.equal(idle.runtime.closed, 1);
  assert.equal(active.runtime.closed, 0);
  await active.release();
  await newer.release();
  assert.equal(await pool.closeAll(), 2);
});

test("org runtime pool trims back to capacity once an over-capacity active lease ends", async () => {
  const pool = new OrgExecRuntimePool({ maxEntries: 1 });
  const first = await pool.acquire("first", "script", async () => fakeRuntime());
  const second = await pool.acquire("second", "script", async () => fakeRuntime());
  assert.equal(pool.size, 2);
  assert.equal(first.runtime.closed, 0);
  await first.release();
  assert.equal(pool.size, 1);
  assert.equal(first.runtime.closed, 1);
  assert.equal(second.runtime.closed, 0);
  await second.release();
  assert.equal(await pool.closeAll(), 1);
  assert.equal(second.runtime.closed, 1);
});

test("org runtime pruning cannot close a runtime acquired while its predecessor is closing", async () => {
  let clock = 0;
  let finishClose;
  const pool = new OrgExecRuntimePool({ idleMs: 1_000, now: () => clock });
  const oldRuntime = {
    closed: 0,
    async close() {
      this.closed += 1;
      await new Promise((resolve) => {
        finishClose = resolve;
      });
    },
  };
  const oldLease = await pool.acquire("same-key", "script", async () => oldRuntime);
  await oldLease.release();
  clock = 1_000;
  const pruning = pool.prune();
  const freshRuntime = fakeRuntime();
  const freshLease = await pool.acquire("same-key", "script", async () => freshRuntime);
  assert.notEqual(freshLease.runtime, oldRuntime);
  finishClose();
  assert.equal(await pruning, 1);
  assert.equal(oldRuntime.closed, 1);
  assert.equal(freshRuntime.closed, 0);
  await freshLease.release({ discard: true });
  assert.equal(freshRuntime.closed, 1);
});

test("runtime streaming interrupts and discards the runtime when the client disconnects", async () => {
  class FakeResponse extends EventEmitter {
    constructor() {
      super();
      this.writableEnded = false;
      this.destroyed = false;
      this.writes = [];
    }

    write(chunk) {
      this.writes.push(chunk);
      if (this.writes.length === 1) {
        setImmediate(() => {
          this.destroyed = true;
          this.emit("close");
        });
      }
      return true;
    }
  }
  const runtime = {
    ...fakeRuntime(),
    async *send() {
      yield { type: "text", text: "first" };
      await new Promise(() => {});
    },
  };
  const response = new FakeResponse();
  const result = await streamRuntimeTurn({
    runtime,
    session: { key: "s1" },
    envelope: {},
    res: response,
  });
  assert.deepEqual(result, { aborted: true, discarded: true });
  assert.equal(runtime.interrupted, 1);
  assert.equal(response.writes.length, 1);
  assert.deepEqual(JSON.parse(response.writes[0]), { type: "text", text: "first" });
});

test("runtime streaming does not start a turn for an already closed response", async () => {
  const runtime = {
    ...fakeRuntime(),
    send() {
      throw new Error("must not start");
    },
  };
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: true,
  });
  const result = await streamRuntimeTurn({
    runtime,
    session: { key: "s1" },
    envelope: {},
    res: response,
  });
  assert.deepEqual(result, { aborted: true, discarded: true });
  assert.equal(runtime.interrupted, 1);
});

test("runtime streaming marks an error event for runtime disposal", async () => {
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writes: [],
    write(chunk) {
      this.writes.push(chunk);
    },
  });
  const runtime = {
    ...fakeRuntime(),
    async *send() {
      yield { type: "error", error: "bad runtime output" };
    },
  };
  const result = await streamRuntimeTurn({
    runtime,
    session: { key: "s1" },
    envelope: {},
    res: response,
  });
  assert.deepEqual(result, { aborted: false, discarded: true });
  assert.deepEqual(JSON.parse(response.writes[0]), {
    type: "error",
    error: "bad runtime output",
  });
});

test("acquiring a different runtime type retires a leased entry without closing it", async () => {
  const pool = new OrgExecRuntimePool();
  const oldRuntime = fakeRuntime();
  const oldLease = await pool.acquire("k", "script", async () => oldRuntime);
  const newRuntime = fakeRuntime();
  const newLease = await pool.acquire("k", "claude", async () => newRuntime);
  assert.notEqual(oldLease.runtime, newLease.runtime);
  assert.equal(oldRuntime.closed, 0, "leased runtime must not be closed on type change");
  assert.equal(newRuntime.closed, 0);
  assert.equal(newLease.runtime, newRuntime);
  await oldLease.release();
  assert.equal(oldRuntime.closed, 1, "retired runtime closes when its last lease releases");
  assert.equal(newRuntime.closed, 0);
  await newLease.release({ discard: true });
  assert.equal(newRuntime.closed, 1);
  assert.equal(pool.size, 0);
});

test("releasing a lease closes its runtime even if the pool entry was lost", async () => {
  const pool = new OrgExecRuntimePool();
  const runtime = fakeRuntime();
  const lease = await pool.acquire("lost-key", "script", async () => runtime);
  pool.entries.delete("lost-key");
  await lease.release();
  assert.equal(runtime.closed, 1, "orphaned runtime must be closed on release");
  assert.equal(pool.size, 0);
});

test("runtime streaming removes its close listener when runtime.send throws synchronously", async () => {
  class FakeResponse extends EventEmitter {
    constructor() {
      super();
      this.writableEnded = false;
      this.destroyed = false;
    }
  }
  const runtime = {
    ...fakeRuntime(),
    send() {
      throw new Error("sync boom");
    },
  };
  const response = new FakeResponse();
  await assert.rejects(
    () => streamRuntimeTurn({ runtime, session: { key: "s1" }, envelope: {}, res: response }),
    /sync boom/,
  );
  assert.equal(response.listenerCount("close"), 0, "close listener must not leak on sync throw");
});

test("runtime streaming waits for drain when write applies backpressure", async () => {
  class SlowResponse extends EventEmitter {
    constructor() {
      super();
      this.writableEnded = false;
      this.destroyed = false;
      this.writes = [];
    }

    write(chunk) {
      this.writes.push(chunk);
      if (this.writes.length === 1) {
        setTimeout(() => this.emit("drain"), 10);
        return false;
      }
      return true;
    }
  }
  const runtime = {
    ...fakeRuntime(),
    async *send() {
      yield { type: "text", text: "a" };
      yield { type: "text", text: "b" };
    },
  };
  const response = new SlowResponse();
  const result = await streamRuntimeTurn({
    runtime,
    session: { key: "s1" },
    envelope: {},
    res: response,
  });
  assert.deepEqual(result, { aborted: false, discarded: false });
  assert.equal(response.writes.length, 2);
});
