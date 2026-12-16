import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayLease } from "../gateway-lease.mjs";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-lease-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "gateway.lock") };
}

test("one gateway acquires, a second live pid is rejected", (t) => {
  const { path } = temp(t);
  const first = new GatewayLease({ path });
  assert.equal(first.acquire().ok, true);
  assert.equal(first.held, true);
  const second = new GatewayLease({ path, pid: process.pid + 1 });
  const result = second.acquire();
  assert.equal(result.ok, false);
  assert.equal(result.holder.email, undefined);
  assert.equal(first.release(), true);
  assert.equal(second.acquire().ok, true);
  second.release();
});

test("same-host dead pid is taken over immediately even with a fresh heartbeat", (t) => {
  const { path } = temp(t);
  const deadPid = process.pid + 100_000;
  writeFileSync(
    path,
    JSON.stringify({ pid: deadPid, hostname: hostname(), token: "x", lastSeen: Date.now() }) + "\n",
  );
  const lease = new GatewayLease({ path });
  assert.equal(lease.acquire().ok, true);
  lease.release();
});

test("stale cross-host lease can be taken over", (t) => {
  let clock = Date.now();
  const { path } = temp(t);
  writeFileSync(
    path,
    JSON.stringify({ pid: 123, hostname: "other-host", token: "x", lastSeen: clock - 20_000 }) + "\n",
  );
  const lease = new GatewayLease({ path, leaseMs: 10_000, now: () => clock });
  assert.equal(lease.acquire().ok, true);
  assert.equal(lease.heartbeat(), true);
  clock += 5_000;
  assert.equal(lease.heartbeat(), true);
  assert.equal(lease.release(), true);
  assert.equal(existsSync(path), false);
});

test("heartbeat/release require the owner token", (t) => {
  const { path } = temp(t);
  const first = new GatewayLease({ path });
  first.acquire();
  const other = new GatewayLease({ path, pid: process.pid + 2 });
  assert.equal(other.heartbeat(), false);
  assert.equal(other.release(), false);
  assert.equal(first.release(), true);
});
