import test from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_DISCOVERY_ADDRESS,
  NodeDiscovery,
  decodeBeacon,
  encodeBeacon,
} from "../src/node-discovery.mjs";

test("beacon encode/decode round-trips and rejects invalid payloads", () => {
  const raw = encodeBeacon({
    nodeId: "node-a",
    name: "Node A",
    endpoint: "http://192.168.1.12:8790",
    version: "0.1.0",
    fingerprint: "fp-123",
    agents: ["@a:node-a"],
    ts: 1000,
  });
  const decoded = decodeBeacon(raw);
  assert.equal(decoded.nodeId, "node-a");
  assert.equal(decoded.endpoint, "http://192.168.1.12:8790");
  assert.deepEqual(decoded.agents, ["@a:node-a"]);
  assert.equal(decoded.ts, 1000);
  assert.equal(decodeBeacon(Buffer.from("not-json")), null);
  assert.equal(decodeBeacon(Buffer.from(JSON.stringify({ v: 2, nodeId: "x", endpoint: "y" }))), null);
  assert.equal(decodeBeacon(Buffer.from(JSON.stringify({ v: 1, nodeId: "", endpoint: "y" }))), null);
  assert.equal(decodeBeacon(Buffer.alloc(4096, 32)), null);
  assert.throws(() => encodeBeacon({ nodeId: "" }), /nodeId/);
});

async function freeUdpPort() {
  const socket = dgram.createSocket("udp4");
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "0.0.0.0", resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test("two nodes discover each other over local UDP multicast", async (t) => {
  const port = await freeUdpPort();
  const options = {
    address: DEFAULT_DISCOVERY_ADDRESS,
    port,
    intervalMs: 100,
    ttlMs: 3000,
    multicastLoopback: true,
  };
  const a = new NodeDiscovery({ ...options, nodeId: "node-a", name: "A", endpoint: "http://127.0.0.1:8791" });
  const b = new NodeDiscovery({ ...options, nodeId: "node-b", name: "B", endpoint: "http://127.0.0.1:8792" });
  t.after(() => {
    a.stop();
    b.stop();
  });
  await a.start();
  await b.start();

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const aSeesB = a.peers().find((peer) => peer.nodeId === "node-b");
    const bSeesA = b.peers().find((peer) => peer.nodeId === "node-a");
    if (aSeesB && bSeesA) {
      assert.equal(aSeesB.endpoint, "http://127.0.0.1:8792");
      assert.equal(bSeesA.endpoint, "http://127.0.0.1:8791");
      assert.equal(
        a.peers().some((peer) => peer.nodeId === "node-a"),
        false,
      );
      return;
    }
    await delay(100);
  }
  assert.fail("nodes did not discover each other over UDP multicast");
});

test("discovery caps the peer table and drops the oldest entries", async (t) => {
  const port = await freeUdpPort();
  let clock = 100_000;
  const discovery = new NodeDiscovery({
    nodeId: "node-self",
    endpoint: "http://127.0.0.1:8790",
    address: DEFAULT_DISCOVERY_ADDRESS,
    port,
    intervalMs: 60_000,
    ttlMs: 5_000,
    maxPeers: 20,
    now: () => clock,
  });
  t.after(() => discovery.stop());
  await discovery.start();

  const sender = dgram.createSocket("udp4");
  t.after(() => sender.close());
  for (let i = 0; i < 25; i += 1) {
    clock += 10;
    const beacon = encodeBeacon({
      nodeId: `node-${String(i).padStart(2, "0")}`,
      endpoint: `http://127.0.0.1:${9000 + i}`,
      ts: clock,
    });
    await new Promise((resolve, reject) => {
      sender.send(beacon, 0, beacon.length, port, "127.0.0.1", (err) => (err ? reject(err) : resolve()));
    });
    await delay(5);
  }

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const peers = discovery.peers();
    if (peers.length === 20 && peers.some((peer) => peer.nodeId === "node-24")) {
      assert.equal(
        peers.some((peer) => peer.nodeId === "node-00"),
        false,
      );
      return;
    }
    await delay(20);
  }
  assert.equal(discovery.peers().length, 20);
  assert.ok(discovery.peers().some((peer) => peer.nodeId === "node-24"));
});
