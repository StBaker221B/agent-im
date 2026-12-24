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

test("hub failover: primary degrades when hub dies and recovers after hub restart", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-failover-"));
  const edgeData = mkdtempSync(join(tmpdir(), "agentim-edge-failover-"));
  const port = await freePort();
  let hub = await startHub({ dataDir: hubData, port });
  t.after(async () => {
    await hub?.stop().catch(() => {});
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeData, { recursive: true, force: true });
  });
  const invRes = await fetch(`${hub.endpoint}/api/hub/v1/invite`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer hub-admin-token" },
    body: JSON.stringify({
      orgId: "org-failover",
      inviteId: "inv-failover",
      code: "code-failover",
      certFingerprint: "edge-fp",
      serverName: "edge.failover.test",
      ttlMs: 120000,
    }),
  });
  assert.equal(invRes.status, 200);
  const identity = createIdentity("host", { name: "edge-failover" });
  identity.id = idForKey(identity.publicKey, "host");
  identity.hubMode = "F";
  const source = makeSource([
    { stream: "ledger", event: { id: "evt-1", type: "demo", orgId: "org-failover", ts: 1 } },
  ]);
  const client = new HubClient({
    dataDir: edgeData,
    identity,
    orgId: "org-failover",
    endpoint: hub.endpoint,
    hubId: "hub-failover",
    inviteId: "inv-failover",
    code: "code-failover",
    certFingerprint: "edge-fp",
    serverName: "edge.failover.test",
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
  assert.equal(client.mode, "primary");

  // Hub outage: primary must degrade (mesh fallback resumes in server hook).
  await hub.stop();
  const failed = await client.syncOnce();
  assert.equal(failed.ok, false);
  assert.equal(client.mode, "degraded");
  assert.equal(client.status().degraded, true);

  // Hub restart: probe recovers to shadow, next sync re-establishes clean state.
  hub = await startHub({ dataDir: hubData, port });
  const probe = await client.syncOnce();
  assert.equal(probe.ok, true);
  assert.notEqual(client.mode, "degraded");
  const next = await client.syncOnce();
  assert.equal(next.ok, true, JSON.stringify(next));
});
