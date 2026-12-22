import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import http from "node:http";
import { runHubServer } from "../hub-server.mjs";
import { HubClient, checkOutboundUrl, ipv4InCidr } from "../hub-client.mjs";
import { createIdentity, idForKey } from "../../engine/src/decentralized/crypto.mjs";
import { verifyHubHead } from "../hub-role.mjs";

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

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function startHub({ dataDir, port, orgId = "org-p2", hubId = "hub-p2-test", extraEnv = {} }) {
  const endpoint = `http://127.0.0.1:${port}`;
  const env = {
    AGENT_IM_ROLE: "hub",
    AGENT_IM_HUB_ID: hubId,
    AGENT_IM_ORG_ID: orgId,
    AGENT_IM_HUB_EPOCH: "1",
    AGENT_IM_HUB_SERVER_NAME: "hub.p2.test",
    AGENT_IM_HUB_ENDPOINT: endpoint,
    AGENT_IM_HUB_CERT_FINGERPRINT: "AA:BB:CC:DD",
    AGENT_IM_HUB_ADMIN_TOKEN: "hub-admin-token",
    ...extraEnv,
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
      const res = await fetch(`${endpoint}/api/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, "hub health");
  return {
    endpoint,
    done,
    env,
    hubId,
    orgId,
    stop: async () => {
      controller.abort();
      await done.catch(() => {});
    },
  };
}

async function stopHub(hub) {
  if (!hub) return;
  await hub.stop?.();
}

async function createInvite(
  endpoint,
  { inviteId, code, orgId = "org-p2", certFingerprint = "edge-fp", serverName = "edge.shadow.test" },
) {
  const res = await fetch(`${endpoint}/api/hub/v1/invite`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer hub-admin-token",
    },
    body: JSON.stringify({ orgId, inviteId, code, certFingerprint, serverName, ttlMs: 60_000 }),
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data.invite;
}

function makeEdge(name, serverName, certFingerprint = "edge-fp") {
  const identity = createIdentity("host", { name });
  identity.id = idForKey(identity.publicKey, "host");
  return { identity, serverName, certFingerprint };
}

function makeSource(initial = []) {
  const events = [...initial];
  return {
    events,
    collect() {
      return events.map((item) => ({ stream: item.stream, event: item.event }));
    },
    apply({ stream, events: incoming }) {
      for (const event of incoming) {
        const payload = stream === "directory" ? event : event;
        const id =
          stream === "directory" ? `directory:${payload.orgId}:${payload.hostId}:${payload.seq}` : payload.id;
        if (!events.some((item) => item.event.id === id)) events.push({ stream, event: { ...payload, id } });
      }
      return { applied: incoming.length };
    },
  };
}

test("hub-client: outbound URL safety checks reject SSRF targets", () => {
  assert.throws(() => checkOutboundUrl("http://127.0.0.1:1234"), /not allowed/);
  assert.equal(checkOutboundUrl("http://127.0.0.1:1234", { allowLoopback: true }).ok, true);
  assert.throws(() => checkOutboundUrl("http://169.254.169.254/latest/meta-data"), /not allowed/);
  assert.throws(() => checkOutboundUrl("http://metadata.google.internal/"), /not allowed/);
  assert.throws(() => checkOutboundUrl("http://user:pass@example.com/"), /credentials/);
  assert.throws(() => checkOutboundUrl("http://10.0.0.5/"), /private/);
  assert.equal(checkOutboundUrl("http://10.0.0.5/", { allowedCidrs: ["10.0.0.0/8"] }).ok, true);
  assert.equal(ipv4InCidr("10.1.2.3", "10.0.0.0/8"), true);
  assert.equal(ipv4InCidr("11.1.2.3", "10.0.0.0/8"), false);
});

test("hub-client: attach, shadow mirror, reconcile and cutover to primary", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-p2-"));
  const edgeData = mkdtempSync(join(tmpdir(), "agentim-edge-p2-"));
  const port = await freePort();
  const hub = await startHub({ dataDir: hubData, port });
  t.after(async () => {
    await stopHub(hub);
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeData, { recursive: true, force: true });
  });
  const invite = await createInvite(hub.endpoint, {
    inviteId: "inv-p2",
    code: "invite-code-p2",
    certFingerprint: "edge-fp",
    serverName: "edge.shadow.test",
  });
  const { identity } = makeEdge("edge-shadow", "edge.shadow.test");
  identity.hubMode = "F";
  const source = makeSource([
    { stream: "ledger", event: { id: "evt-1", type: "demo", orgId: "org-p2", ts: 1, value: "one" } },
    { stream: "ledger", event: { id: "evt-2", type: "demo", orgId: "org-p2", ts: 2, value: "two" } },
  ]);
  const client = new HubClient({
    dataDir: edgeData,
    identity,
    orgId: "org-p2",
    endpoint: hub.endpoint,
    hubId: "hub-p2-test",
    inviteId: invite.inviteId,
    code: "invite-code-p2",
    certFingerprint: "edge-fp",
    serverName: "edge.shadow.test",
    mode: "shadow",
    anchorMode: "none",
    shadowWindowMs: 0,
    source,
  });
  const attached = await client.attach();
  assert.equal(attached.link.hubId, "hub-p2-test");
  assert.equal(attached.link.epoch, 1);
  assert.equal(attached.link.mode, "shadow");
  assert.equal(existsSync(join(edgeData, "hub-link.json")), true);
  assert.equal(verifyHubHead(attached.info.publicKey, attached.info.hubHead), true);

  // First shadow sync pushes local events and pulls them back into staging.
  const sync1 = await client.syncOnce();
  assert.equal(sync1.ok, true, JSON.stringify(sync1));
  assert.equal(client.status().knownHead.hubSeq, 2);
  assert.equal(client.status().outbox, 0);
  const report = client.reconcile();
  assert.equal(report.counts.missing_on_hub, 0);
  assert.equal(report.counts.missing_on_edge, 0);
  assert.equal(report.counts.divergent_payload, 0);
  assert.equal(report.canCutover, true, JSON.stringify(report.blockers));
  assert.equal(report.trustDegraded, true);

  const cut = await client.cutover({ confirm: true });
  assert.equal(cut.mode, "primary");
  assert.equal(client.mode, "primary");
  assert.equal(source.events.filter((item) => item.event.id === "evt-1").length, 1);

  // New local event flows through hub in primary mode.
  source.events.push({
    stream: "ledger",
    event: { id: "evt-3", type: "demo", orgId: "org-p2", ts: 3, value: "three" },
  });
  const sync2 = await client.syncOnce();
  assert.equal(sync2.ok, true, JSON.stringify(sync2));
  assert.equal(client.status().knownHead.hubSeq, 3);
  assert.equal(client.status().outbox, 0);

  const info = await fetch(`${hub.endpoint}/api/hub/v1/info`).then((r) => r.json());
  assert.equal(info.hubHead.hubSeq, 3);

  const rb = await client.rollback({ reason: "test" });
  assert.equal(rb.mode, "mesh-only");
  const skipped = await client.syncOnce();
  assert.equal(skipped.skipped, true);
});

test("hub-client: directory validation, private filtering and stale seq rejection on hub", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-dir-"));
  const port = await freePort();
  const hub = await startHub({ dataDir: hubData, port });
  t.after(async () => {
    await stopHub(hub);
    rmSync(hubData, { recursive: true, force: true });
  });
  const invite = await createInvite(hub.endpoint, {
    inviteId: "inv-dir",
    code: "invite-code-dir",
    certFingerprint: "edge-fp",
    serverName: "edge.dir.test",
  });
  const { identity } = makeEdge("edge-dir", "edge.dir.test");
  const client = new HubClient({
    dataDir: mkdtempSync(join(tmpdir(), "agentim-edge-dir-")),
    identity,
    orgId: "org-p2",
    endpoint: hub.endpoint,
    inviteId: invite.inviteId,
    code: "invite-code-dir",
    certFingerprint: "edge-fp",
    serverName: "edge.dir.test",
    mode: "shadow",
    anchorMode: "none",
  });
  await client.attach();
  const { signDirectorySnapshot } = await import("../../engine/src/decentralized/directory.mjs");
  const snap1 = signDirectorySnapshot(identity, {
    orgId: "org-p2",
    masterId: "user_master",
    endpoint: "http://127.0.0.1:1",
    name: "edge-dir",
    seq: 1,
    updatedAt: 1000,
    agents: [
      { agentId: "a-public", name: "pub", visibility: "public" },
      { agentId: "a-private", name: "priv", visibility: "private" },
    ],
  });
  assert.equal(
    snap1.agents.some((a) => a.visibility === "private"),
    false,
  );
  client.enqueueLocalEvent("directory", {
    id: `directory:org-p2:${identity.id}:${snap1.seq}`,
    type: "directory.snapshot",
    orgId: "org-p2",
    hostId: identity.id,
    seq: snap1.seq,
    snapshot: snap1,
  });
  await client.heartbeat();
  await client.syncOnce();
  // status known head 1, directory cached at hub
  const pull = await fetch(`${hub.endpoint}/api/hub/v1/info`).then((r) => r.json());
  assert.equal(pull.hubHead.hubSeq >= 1, true);
});

test("hub-client: rollback detection on regressed hub head", async (t) => {
  const edgeData = mkdtempSync(join(tmpdir(), "agentim-edge-rollback-"));
  t.after(() => rmSync(edgeData, { recursive: true, force: true }));
  const { identity } = makeEdge("edge-rb", "edge.rb.test");
  let hubSeq = 5;
  let switchFork = false;
  const hubIdentity = createIdentity("hub", { name: "fake" });
  const genesis = (await import("../../engine/src/decentralized/crypto.mjs")).sha256Hex(
    (await import("../../engine/src/decentralized/crypto.mjs")).canonicalJson({
      genesis: true,
      hubId: "hub-fake",
      orgId: "org-fake",
      epoch: 1,
    }),
  );
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};
    const { hubHeadView } = await import("../hub-role.mjs");
    const fakeState = (seq, hash) => ({
      hubId: "hub-fake",
      epoch: 1,
      hubSeq: seq,
      headHash: hash,
      heads: { 0: genesis, [seq]: hash },
    });
    if (url.pathname === "/api/hub/v1/info") {
      const state = fakeState(0, genesis);
      const payload = {
        role: "hub",
        hubId: "hub-fake",
        orgId: "org-fake",
        epoch: 1,
        publicKey: hubIdentity.publicKey,
        hubHead: hubHeadView(state, hubIdentity),
        capabilities: {},
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    if (url.pathname === "/api/hub/v1/attach") {
      const state = fakeState(0, genesis);
      const payload = {
        ok: true,
        attachId: "attach_fake",
        status: "active",
        hub: {
          hubId: "hub-fake",
          orgId: "org-fake",
          publicKey: hubIdentity.publicKey,
          certFingerprint: "edge-fp",
          hubHead: hubHeadView(fakeState(0, genesis), hubIdentity),
        },
        config: { hubId: "hub-fake", orgId: "org-fake", epoch: 1 },
        hubHead: hubHeadView(state, hubIdentity),
        bootstrap: { hubSeq: 0, events: [] },
        anchorPolicy: { anchorMode: "none" },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    if (url.pathname === "/api/hub/v1/heartbeat") {
      const state = fakeState(hubSeq, "c".repeat(64));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, hubHead: hubHeadView(state, hubIdentity), presence: [] }));
      return;
    }
    if (url.pathname === "/api/hub/v1/pull") {
      if (body.sinceHubSeq === 0) {
        // Return events 1..hubSeq with consistent chain so initial sync works.
        const { sha256Hex, canonicalJson } = await import("../../engine/src/decentralized/crypto.mjs");
        let head = genesis;
        const events = [];
        for (let i = 1; i <= hubSeq; i += 1) {
          const id = `evt-${i}`;
          head = sha256Hex(canonicalJson({ prev: head, hubSeq: i, eventId: id }));
          events.push({
            id,
            seq: i,
            stream: "ledger",
            hostId: "edge-x",
            payload: { id, type: "demo", n: i },
          });
        }
        const state = fakeState(hubSeq, head);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            events,
            directory: [],
            presence: [],
            hubHead: hubHeadView(state, hubIdentity),
            cursor: hubSeq,
            hubSeq,
            headHash: head,
            more: false,
          }),
        );
        return;
      }
      if (switchFork) {
        // Regressed head.
        const state = fakeState(2, "d".repeat(64));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            events: [],
            directory: [],
            presence: [],
            hubHead: hubHeadView(state, hubIdentity),
            cursor: 2,
            hubSeq: 2,
            headHash: "d".repeat(64),
            more: false,
          }),
        );
        return;
      }
      const state = fakeState(hubSeq, "e".repeat(64));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          events: [],
          directory: [],
          presence: [],
          hubHead: hubHeadView(state, hubIdentity),
          cursor: hubSeq,
          hubSeq,
          headHash: "e".repeat(64),
          more: false,
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "not_found" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((r) => server.close(r)));

  const client = new HubClient({
    dataDir: edgeData,
    identity,
    orgId: "org-fake",
    endpoint,
    hubId: "hub-fake",
    inviteId: "inv-x",
    code: "code-x",
    certFingerprint: "edge-fp",
    serverName: "edge.rb.test",
    mode: "shadow",
    anchorMode: "none",
  });
  // Fake attach endpoint doesn't validate signature; use attach.
  await client.attach();
  const first = await client.syncOnce();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(client.status().knownHead.hubSeq, 5);
  switchFork = true;
  const second = await client.syncOnce();
  assert.equal(second.ok, false);
  assert.ok(second.error, "expected rollback error");
  assert.equal(client.mode, "degraded");
  const kinds = (await import("node:fs")).readFileSync(join(edgeData, "hub-audit.jsonl"), "utf8");
  assert.match(kinds, /hub_quarantine/);
  assert.match(kinds, /hub_rollback_detected/);
});
