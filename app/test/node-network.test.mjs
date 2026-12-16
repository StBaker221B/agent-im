import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateNodeIdentity, signPayload, verifyPayload } from "../node-identity.mjs";
import { PairingCodeStore, PeerStore, acceptPairingRequest, hashToken, pairWithPeer } from "../peers.mjs";
import { PeerRuntime } from "../peer-runtime.mjs";

function tempDir(t, prefix = "agentim-node-net-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("node identity persists, signs, and verifies payloads", (t) => {
  const dir = tempDir(t);
  const first = loadOrCreateNodeIdentity({ dataDir: dir, name: "Node A" });
  assert.match(first.nodeId, /^node_[0-9a-f]{16}$/);
  assert.equal(first.name, "Node A");
  assert.match(first.publicKey, /BEGIN PUBLIC KEY/);
  const second = loadOrCreateNodeIdentity({ dataDir: dir, name: "Other" });
  assert.equal(second.nodeId, first.nodeId);
  assert.equal(second.publicKey, first.publicKey);
  const signature = signPayload(first, "hello");
  assert.equal(verifyPayload(first.publicKey, "hello", signature), true);
  assert.equal(verifyPayload(first.publicKey, "tampered", signature), false);
});

test("pairing codes are one-time and expire", () => {
  let clock = 1000;
  const codes = new PairingCodeStore({ now: () => clock, ttlMs: 1000 });
  const created = codes.create();
  assert.match(created.code, /^\d{6}$/);
  assert.equal(codes.consume("000000") === created.code || created.code === "000000", false);
  assert.equal(codes.consume(created.code), true);
  assert.equal(codes.consume(created.code), false);
  const expired = codes.create();
  clock += 1001;
  assert.equal(codes.consume(expired.code), false);
});

test("peer store verifies inbound tokens and hides secrets from list", (t) => {
  const dir = tempDir(t);
  const store = new PeerStore({ path: join(dir, "peers.json") });
  const inbound = "caller-token";
  store.upsert({
    nodeId: "node_b",
    name: "Node B",
    endpoint: "http://192.168.1.20:8790",
    publicKey: "pub",
    fingerprint: "fp",
    outboundToken: "out-token",
    inboundTokenHash: hashToken(inbound),
    status: "active",
    pairedAt: "2026-01-01T00:00:00.000Z",
    lastSeen: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(store.verifyInbound("node_b", inbound), true);
  assert.equal(store.verifyInbound("node_b", "wrong"), false);
  assert.equal(store.verifyInbound("node_other", inbound), false);
  assert.equal(store.markOffline("node_b").status, "offline");
  assert.equal(store.verifyInbound("node_b", inbound), true, "valid inbound call revives an offline peer");
  assert.equal(store.get("node_b").status, "active");
  const listed = store.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].nodeId, "node_b");
  assert.equal("outboundToken" in listed[0], false);
  assert.equal("inboundTokenHash" in listed[0], false);
  assert.equal(store.remove("node_b"), true);
  assert.equal(store.verifyInbound("node_b", inbound), false);
});

test("pairing handshake exchanges tokens and verifies proofs", async (t) => {
  const dirA = tempDir(t);
  const dirB = tempDir(t);
  const identityA = loadOrCreateNodeIdentity({ dataDir: dirA, name: "Node A" });
  const identityB = loadOrCreateNodeIdentity({ dataDir: dirB, name: "Node B" });
  const storeA = new PeerStore({ path: join(dirA, "peers.json") });
  const storeB = new PeerStore({ path: join(dirB, "peers.json") });
  const codesB = new PairingCodeStore({ now: () => 5000 });
  const code = codesB.create().code;

  const fetchImpl = async (url, init) => {
    assert.equal(url, "http://node-b.local:8790/api/node/pair");
    const body = JSON.parse(init.body);
    try {
      const result = acceptPairingRequest({
        pairingCodes: codesB,
        peerStore: storeB,
        identity: identityB,
        localEndpoint: "http://node-b.local:8790",
        body,
        now: () => 5000,
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(result.response) };
    } catch (err) {
      return {
        ok: false,
        status: err.status ?? 400,
        text: async () => JSON.stringify({ error: err.message }),
      };
    }
  };

  const paired = await pairWithPeer({
    identity: identityA,
    localEndpoint: "http://node-a.local:8790",
    endpoint: "http://node-b.local:8790/",
    code,
    fetchImpl,
  });
  assert.equal(paired.peer.nodeId, identityB.nodeId);
  assert.equal(paired.endpoint, "http://node-b.local:8790");
  storeA.upsert({
    nodeId: paired.peer.nodeId,
    name: paired.peer.name,
    endpoint: paired.endpoint,
    publicKey: paired.peer.publicKey,
    fingerprint: paired.peer.fingerprint,
    outboundToken: paired.outboundToken,
    inboundTokenHash: paired.inboundTokenHash,
    status: "active",
    pairedAt: "2026-01-01T00:00:00.000Z",
    lastSeen: "2026-01-01T00:00:00.000Z",
  });
  const peerAOnB = storeB.get(identityA.nodeId);
  assert.ok(peerAOnB);
  assert.equal(storeB.verifyInbound(identityA.nodeId, paired.outboundToken), true);
  assert.equal(storeA.verifyInbound(identityB.nodeId, peerAOnB.outboundToken), true);

  await assert.rejects(
    pairWithPeer({
      identity: identityA,
      localEndpoint: "http://node-a.local:8790",
      endpoint: "http://node-b.local:8790",
      code: "000000",
      fetchImpl,
    }),
    /pairing code/i,
  );
});

test("peer runtime streams ndjson events with peer auth and strips local cwd", async (t) => {
  let received = null;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    received = { headers: req.headers, body: JSON.parse(raw || "{}") };
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(`${JSON.stringify({ type: "message", text: "hello from peer" })}\n`);
    res.write(`${JSON.stringify({ type: "turn_end", text: "hello from peer" })}\n`);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const runtime = new PeerRuntime({
    agentId: "@helper:localhost",
    localNodeId: "node_a",
    peer: {
      nodeId: "node_b",
      endpoint: `http://127.0.0.1:${port}`,
      outboundToken: "peer-token",
    },
    agentConfig: {
      id: "@helper:localhost",
      name: "helper",
      runtime: "script",
      script: "reviewer",
      cwd: "C:/local/control-plane/path",
    },
  });
  const session = await runtime.ensureSession({ roomId: "!r:localhost", threadId: "main" });
  const events = [];
  for await (const event of runtime.send(session, {
    message: { id: "$m1", roomId: "!r:localhost", threadId: "main", text: "hi" },
  })) {
    events.push(event);
  }
  assert.deepEqual(
    events.map((event) => event.type),
    ["message", "turn_end"],
  );
  assert.equal(received.headers["x-agentim-node"], "node_a");
  assert.equal(received.headers.authorization, "Bearer peer-token");
  assert.equal(received.body.agentConfig.cwd, null);
  assert.equal(received.body.agentConfig.script, "reviewer");
});
