import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { runHubServer } from "../hub-server.mjs";
import { HubClient } from "../hub-client.mjs";
import { createIdentity, idForKey } from "../../engine/src/decentralized/crypto.mjs";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}
async function waitFor(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("timeout");
}
async function startHub({ dataDir, port, orgId = "org-failover", hubId = "hub-failover" }) {
  const endpoint = `http://127.0.0.1:${port}`;
  const env = {
    AGENT_IM_ROLE: "hub",
    AGENT_IM_HUB_ID: hubId,
    AGENT_IM_ORG_ID: orgId,
    AGENT_IM_HUB_EPOCH: "1",
    AGENT_IM_HUB_SERVER_NAME: "hub.failover.test",
    AGENT_IM_HUB_ENDPOINT: endpoint,
    AGENT_IM_HUB_CERT_FINGERPRINT: "AA:BB:CC:DD",
    AGENT_IM_HUB_ADMIN_TOKEN: "hub-admin-token",
  };
  const controller = new AbortController();
  let listening;
  const listeningPromise = new Promise((resolve) => {
    listening = resolve;
  });
  const done = runHubServer({
    port,
    hostName: "127.0.0.1",
    dataDir,
    log: () => {},
    env,
    stopSignal: controller.signal,
    onListening: () => listening(),
  });
  await listeningPromise;
  await waitFor(async () => {
    try {
      return (await fetch(`${endpoint}/api/health`)).ok;
    } catch {
      return false;
    }
  });
  return {
    endpoint,
    done,
    stop: async () => {
      controller.abort();
      await done.catch(() => {});
    },
  };
}
function makeSource(events = []) {
  return {
    events,
    collect() {
      return events.map((e) => ({ stream: e.stream, event: e.event }));
    },
    apply({ events: incoming }) {
      for (const e of incoming)
        if (!events.some((x) => x.event.id === e.id)) events.push({ stream: "ledger", event: e });
      return { applied: incoming.length };
    },
  };
}

test("hub multi-edge failover: two edge clients degrade on hub outage and recover after restart", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-multi-"));
  const edgeDataA = mkdtempSync(join(tmpdir(), "agentim-edge-a-"));
  const edgeDataB = mkdtempSync(join(tmpdir(), "agentim-edge-b-"));
  const port = await freePort();
  let hub = await startHub({ dataDir: hubData, port, hubId: "hub-multi" });
  t.after(async () => {
    await hub?.stop().catch(() => {});
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeDataA, { recursive: true, force: true });
    rmSync(edgeDataB, { recursive: true, force: true });
  });
  const makeClient = async (name, serverName) => {
    const inviteId = `invite-${name}`;
    const code = `invite-code-${name}`;
    const invRes = await fetch(`${hub.endpoint}/api/hub/v1/invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer hub-admin-token" },
      body: JSON.stringify({
        orgId: "org-failover",
        inviteId,
        code,
        certFingerprint: "edge-fp",
        serverName,
        ttlMs: 120000,
      }),
    });
    assert.equal(invRes.status, 200);
    const identity = createIdentity("host", { name });
    identity.id = idForKey(identity.publicKey, "host");
    identity.hubMode = "F";
    const source = makeSource([
      { stream: "ledger", event: { id: "evt-a", type: "demo", orgId: "org-failover", ts: 1 } },
      { stream: "ledger", event: { id: "evt-b", type: "demo", orgId: "org-failover", ts: 2 } },
    ]);
    const client = new HubClient({
      dataDir: name === "a" ? edgeDataA : edgeDataB,
      identity,
      orgId: "org-failover",
      endpoint: hub.endpoint,
      hubId: "hub-multi",
      inviteId,
      code,
      certFingerprint: "edge-fp",
      serverName,
      mode: "shadow",
      anchorMode: "none",
      shadowWindowMs: 0,
      failureThreshold: 1,
      failureWindowMs: 0,
      stableWindowMs: 0,
      source,
    });
    await client.attach();
    assert.equal((await client.syncOnce()).ok, true);
    assert.equal((await client.cutover({ confirm: true })).mode, "primary");
    return client;
  };
  const a = await makeClient("a", "edge-a.failover.test");
  const b = await makeClient("b", "edge-b.failover.test");
  assert.equal(a.mode, "primary");
  assert.equal(b.mode, "primary");

  await hub.stop();
  const failA = await a.syncOnce();
  const failB = await b.syncOnce();
  assert.equal(failA.ok, false);
  assert.equal(failB.ok, false);
  assert.equal(a.mode, "degraded");
  assert.equal(b.mode, "degraded");

  hub = await startHub({ dataDir: hubData, port, hubId: "hub-multi" });
  assert.equal((await a.syncOnce()).ok, true);
  assert.equal((await b.syncOnce()).ok, true);
  assert.notEqual(a.mode, "degraded");
  assert.notEqual(b.mode, "degraded");
  assert.equal((await a.syncOnce()).ok, true);
  assert.equal((await b.syncOnce()).ok, true);
});
