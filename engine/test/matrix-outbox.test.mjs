import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MatrixSendOutbox, matrixOutboxPath } from "../src/matrix-outbox.mjs";
import { MatrixClient } from "../src/matrix-transport.mjs";

async function waitFor(fn, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timeout waiting for ${label}`);
}

test("matrix outbox persists, retries with a stable txnId and dedupes entries", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-outbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = matrixOutboxPath(dir, "@admin:localhost", "http://127.0.0.1:1");
  let down = true;
  const delivered = [];
  const sendEntry = async (entry) => {
    if (down) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    delivered.push({ txnId: entry.txnId, body: entry.content.body });
  };
  const outbox = new MatrixSendOutbox({ path, sendEntry, retryMinMs: 10, retryMaxMs: 20 });
  outbox.start();
  outbox.enqueue({ txnId: "txn-1", roomId: "!r:localhost", content: { body: "one" } });
  outbox.enqueue({ txnId: "txn-1", roomId: "!r:localhost", content: { body: "one" } });
  assert.equal(outbox.size(), 1);
  await waitFor(() => {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return raw.entries.length === 1 && raw.entries[0].attempts >= 1 && raw.entries[0].lastError;
  }, "first retry persisted");
  const onDisk = JSON.stringify(JSON.parse(readFileSync(path, "utf8")));
  assert.equal(onDisk.includes("Bearer"), false);
  assert.equal(onDisk.includes("PRIVATE KEY"), false);
  outbox.stop();

  // Simulate an edge restart: a new outbox instance drains the persisted entry.
  down = false;
  const restarted = new MatrixSendOutbox({ path, sendEntry, retryMinMs: 10, retryMaxMs: 20 });
  restarted.start();
  await waitFor(() => restarted.size() === 0, "outbox drains after restart");
  assert.deepEqual(delivered, [{ txnId: "txn-1", body: "one" }]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(delivered, [{ txnId: "txn-1", body: "one" }]);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).entries.length, 0);
  restarted.stop();
});

test("matrix client send queues during outage and retries the same txnId once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-outbox-client-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = matrixOutboxPath(dir, "@a:localhost", "http://127.0.0.1:1");
  let down = true;
  const puts = [];
  const fetchImpl = async (url, init) => {
    if (down) throw new TypeError("fetch failed");
    puts.push({ url: String(url), method: init.method, body: init.body });
    return new Response(JSON.stringify({ event_id: "$event-1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const client = new MatrixClient({
    homeserver: "http://127.0.0.1:1",
    userId: "@a:localhost",
    accessToken: "secret-token",
    fetchImpl,
    outboxPath: path,
    outboxRetryMinMs: 10,
    outboxRetryMaxMs: 20,
  });
  const queued = await client.send("!r:localhost", { text: "queued hello" });
  assert.equal(queued.queued, true);
  assert.match(queued.eventId, /^\$pending-/);
  const queuedRaw = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(queuedRaw.entries.length, 1);
  assert.equal(queuedRaw.entries[0].txnId, queued.txnId);
  assert.equal(JSON.stringify(queuedRaw).includes("secret-token"), false);
  down = false;
  await waitFor(() => client.outbox.size() === 0, "client outbox delivered");
  assert.equal(puts.length, 1);
  assert.equal(puts[0].method, "PUT");
  assert.equal(puts[0].url.includes(encodeURIComponent(queued.txnId)), true);
  client.outbox.stop();
});

test("matrix outbox retries HTTP 408 instead of dropping the entry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-outbox-408-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = matrixOutboxPath(dir, "@a:localhost", "http://127.0.0.1:1");
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls <= 2) {
      return new Response(JSON.stringify({ errcode: "M_UNKNOWN", error: "timeout" }), {
        status: 408,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ event_id: "$event-408" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const client = new MatrixClient({
    homeserver: "http://127.0.0.1:1",
    userId: "@a:localhost",
    accessToken: "secret-token",
    fetchImpl,
    outboxPath: path,
    outboxRetryMinMs: 10,
    outboxRetryMaxMs: 20,
  });
  const queued = await client.send("!r:localhost", { text: "retry 408" });
  assert.equal(queued.queued, true);
  assert.equal(client.outbox.size(), 1);
  await waitFor(() => client.outbox.size() === 0, "408 entry retried and delivered");
  assert.equal(calls, 3);
  client.outbox.stop();
});
