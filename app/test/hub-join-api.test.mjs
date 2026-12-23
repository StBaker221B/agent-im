import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import http from "node:http";
import { runHubServer } from "../hub-server.mjs";
import { DecentralizedHost } from "../decentralized/host.mjs";
import { createHubSetEvent } from "../../engine/src/decentralized/org-ledger.mjs";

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
async function startHub({ dataDir, port, orgId, hubId }) {
  const endpoint = `http://127.0.0.1:${port}`;
  const env = {
    AGENT_IM_ROLE: "hub",
    AGENT_IM_HUB_ID: hubId,
    AGENT_IM_ORG_ID: orgId,
    AGENT_IM_HUB_EPOCH: "1",
    AGENT_IM_HUB_SERVER_NAME: "hub.join.test",
    AGENT_IM_HUB_ENDPOINT: endpoint,
    AGENT_IM_HUB_ADMIN_TOKEN: "hub-admin-token",
  };
  const controller = new AbortController();
  let listening;
  const lp = new Promise((r) => {
    listening = r;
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
  await lp;
  await waitFor(async () => {
    try {
      return (await fetch(`${endpoint}/api/health`)).ok;
    } catch {
      return false;
    }
  });
  return {
    endpoint,
    stop: async () => {
      controller.abort();
      await done.catch(() => {});
    },
  };
}

test("hub join/bootstrap endpoints accept admin-signed org.hub.set and reject unauthorized ledger", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-join-"));
  const edgeData = mkdtempSync(join(tmpdir(), "agentim-edge-join-"));
  const port = await freePort();
  const hubId = "hub-join-test";
  const edge = new DecentralizedHost({
    dataDir: edgeData,
    name: "edge-join",
    endpoint: "http://127.0.0.1:1",
    identityPassphrase: null,
  });
  const orgId = edge.createOrganization("Join Org");
  const hub = await startHub({ dataDir: hubData, port, orgId, hubId });
  t.after(async () => {
    await hub.stop();
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeData, { recursive: true, force: true });
  });
  const info = await fetch(`${hub.endpoint}/api/hub/v1/info`).then((r) => r.json());
  const ev = createHubSetEvent(edge.master, edge.orgState(orgId), {
    hubId,
    publicKey: info.publicKey,
    endpoint: hub.endpoint,
    scope: "org",
    status: "active",
  });
  assert.deepEqual(edge.receiveOrgEvents([ev]).rejected, []);
  const events = edge.orgEventsFor(orgId);
  // unauthorized bootstrap rejected
  const deny = await fetch(`${hub.endpoint}/api/hub/v1/org/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgId, events }),
  });
  assert.equal(deny.status, 401);
  // authorized bootstrap accepted
  const boot = await fetch(`${hub.endpoint}/api/hub/v1/org/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer hub-admin-token" },
    body: JSON.stringify({ orgId, events }),
  });
  const bootData = await boot.json();
  assert.equal(boot.status, 200, JSON.stringify(bootData));
  assert.equal(bootData.ok, true);
  assert.equal(bootData.hubId, hubId);

  // join flow via mock edge accept endpoint
  const edgeSrv = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/hub/invite-accept") {
      const body = JSON.parse(
        await new Promise((resolve) => {
          let b = "";
          req.on("data", (c) => (b += c));
          req.on("end", () => resolve(b));
        }),
      );
      assert.equal(body.hub.hubId, hubId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, orgId, orgName: "Join Org", events }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => edgeSrv.listen(0, "127.0.0.1", r));
  const edgePort = edgeSrv.address().port;
  t.after(() => new Promise((r) => edgeSrv.close(r)));
  const joinRes = await fetch(`${hub.endpoint}/api/hub/v1/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer hub-admin-token" },
    body: JSON.stringify({
      edgeEndpoint: `http://127.0.0.1:${edgePort}`,
      inviteId: "hbi_test",
      code: "secret",
    }),
  });
  const joinData = await joinRes.json();
  assert.equal(joinRes.status, 200, JSON.stringify(joinData));
  assert.equal(joinData.ok, true);
  assert.equal(joinData.orgId, orgId);
});
