import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostStore } from "../hosts.mjs";

function make(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-hosts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hosts.json");
  return { dir, path, store: new HostStore({ path, ...options }) };
}

test("register returns a token once and never stores it in plaintext", (t) => {
  const { path, store } = make(t);
  const { host, token } = store.register({ name: "employee-pc", ownerId: "usr_a" });
  assert.ok(host.id.startsWith("host_"));
  assert.equal(host.name, "employee-pc");
  assert.equal(host.status, "online");
  assert.equal(host.tokenHash, undefined);
  assert.ok(token.length > 30);
  const raw = readFileSync(path, "utf8");
  assert.ok(!raw.includes(token));
  assert.equal(store.list().length, 1);
});

test("heartbeat verifies the token and updates agents/lastSeen", (t) => {
  let clock = Date.now();
  const { store } = make(t, { now: () => clock });
  const { host, token } = store.register({ name: "pc" });
  assert.equal(store.verifyToken(host.id, "wrong"), null);
  assert.equal(store.verifyToken(host.id, token).id, host.id);
  assert.equal(store.heartbeat(host.id, "wrong", []), null);
  clock += 5_000;
  const beat = store.heartbeat(host.id, token, ["@a:localhost", "@b:localhost", "@a:localhost"]);
  assert.equal(beat.status, "online");
  assert.deepEqual(beat.agents, ["@a:localhost", "@b:localhost"]);
  assert.equal(beat.lastSeen, new Date(clock).toISOString());
});

test("hosts go offline after the threshold and can be revoked", (t) => {
  let clock = Date.now();
  const { store } = make(t, { now: () => clock, offlineAfterMs: 10_000 });
  const { host, token } = store.register({ name: "pc" });
  clock += 10_001;
  assert.equal(store.markStale(), 1);
  assert.equal(store.get(host.id).status, "offline");
  assert.deepEqual(store.assign(host.id, ["@a:localhost"]).agents, ["@a:localhost"]);
  assert.equal(store.revoke(host.id), true);
  assert.equal(store.verifyToken(host.id, token), null);
  assert.equal(store.assign(host.id, ["@a:localhost"]), null);
  assert.equal(store.heartbeat(host.id, token, []), null);
  assert.equal(store.revoke("missing"), false);
});
