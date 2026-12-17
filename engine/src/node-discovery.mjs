// LAN node discovery spike: UDP multicast beacons for Agent IM nodes.
//
// This is a protocol building block for the node network design, not wired
// into the control plane yet. It intentionally carries only public metadata;
// pairing/trust and signatures are layered on top later.

import { EventEmitter } from "node:events";
import dgram from "node:dgram";
import { networkInterfaces } from "node:os";

export const DEFAULT_DISCOVERY_ADDRESS = "239.255.42.99";
export const DEFAULT_DISCOVERY_PORT = 47890;
const MAX_BEACON_BYTES = 2048;

export function encodeBeacon({
  nodeId,
  name = "",
  endpoint = "",
  version = "1",
  fingerprint = "",
  agents = [],
  endpoints = [],
  ts = Date.now(),
} = {}) {
  if (!nodeId || !endpoint) throw new Error("nodeId and endpoint are required");
  const endpointList = [
    ...new Set([endpoint, ...(Array.isArray(endpoints) ? endpoints : [])].map(String).filter(Boolean)),
  ].slice(0, 16);
  return Buffer.from(
    JSON.stringify({
      v: 1,
      nodeId: String(nodeId),
      name: String(name),
      endpoint: String(endpoint),
      endpoints: endpointList,
      version: String(version),
      fingerprint: String(fingerprint),
      agents: Array.isArray(agents) ? agents.map(String).slice(0, 50) : [],
      ts: Number.isFinite(ts) ? ts : Date.now(),
    }),
  );
}

export function decodeBeacon(buffer, { now = Date.now } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_BEACON_BYTES) return null;
  let data;
  try {
    data = JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  }
  if (
    !data ||
    data.v !== 1 ||
    typeof data.nodeId !== "string" ||
    !data.nodeId ||
    typeof data.endpoint !== "string" ||
    !data.endpoint
  ) {
    return null;
  }
  return {
    nodeId: data.nodeId.slice(0, 128),
    name: typeof data.name === "string" ? data.name.slice(0, 120) : "",
    endpoint: data.endpoint.slice(0, 300),
    endpoints: Array.isArray(data.endpoints)
      ? data.endpoints.map(String).filter(Boolean).slice(0, 16)
      : [data.endpoint.slice(0, 300)],
    version: typeof data.version === "string" ? data.version.slice(0, 40) : "",
    fingerprint: typeof data.fingerprint === "string" ? data.fingerprint.slice(0, 200) : "",
    agents: Array.isArray(data.agents) ? data.agents.map(String).slice(0, 50) : [],
    ts: Number.isFinite(data.ts) ? data.ts : now(),
  };
}

export class NodeDiscovery extends EventEmitter {
  constructor({
    nodeId,
    name = "",
    endpoint,
    port = DEFAULT_DISCOVERY_PORT,
    address = DEFAULT_DISCOVERY_ADDRESS,
    intervalMs = 5000,
    ttlMs = 15000,
    agents = [],
    endpoints = [],
    version = "1",
    fingerprint = "",
    multicastLoopback = true,
    maxPeers = 256,
    interfaces = null,
    now = Date.now,
  } = {}) {
    super();
    if (!nodeId || !endpoint) throw new Error("NodeDiscovery requires nodeId and endpoint");
    this.nodeId = String(nodeId);
    this.name = String(name);
    this.endpoint = String(endpoint);
    this.port = Number(port);
    this.address = String(address);
    this.intervalMs = Math.max(100, Number(intervalMs) || 5000);
    this.ttlMs = Math.max(500, Number(ttlMs) || 15000);
    this.maxPeers = Math.max(16, Number(maxPeers) || 256);
    this.agents = Array.isArray(agents) ? agents.map(String).slice(0, 50) : [];
    this.endpoints = Array.isArray(endpoints) ? endpoints.map(String).filter(Boolean).slice(0, 16) : [];
    this.version = String(version);
    this.fingerprint = String(fingerprint);
    this.multicastLoopback = Boolean(multicastLoopback);
    this.interfaces = Array.isArray(interfaces) ? interfaces.map(String).filter(Boolean) : null;
    this.joinedInterfaces = [];
    this.now = now;
    this.socket = null;
    this.timer = null;
    this.peersById = new Map();
  }

  start() {
    if (this.socket) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.socket = socket;
      let settled = false;
      socket.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
          return;
        }
        this.emit("warning", err);
      });
      socket.on("message", (message, rinfo) => this.#handleMessage(message, rinfo));
      socket.bind(this.port, "0.0.0.0", () => {
        try {
          socket.setMulticastLoopback(this.multicastLoopback);
          socket.setMulticastTTL(1);
          const ifaces =
            this.interfaces ??
            Object.values(networkInterfaces())
              .flat()
              .filter(
                (info) =>
                  info && info.family === "IPv4" && !info.internal && !/^169\.254\./.test(info.address),
              )
              .map((info) => info.address);
          const tried = [];
          for (const address of [...new Set(ifaces)]) {
            try {
              socket.addMembership(this.address, address);
              tried.push(address);
            } catch {
              // Interface may not support multicast; try the next one.
            }
          }
          if (!tried.length) {
            socket.addMembership(this.address);
          }
          this.joinedInterfaces = tried;
        } catch (err) {
          socket.close();
          this.socket = null;
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        settled = true;
        resolve();
        this.announce();
        this.timer = setInterval(() => this.announce(), this.intervalMs);
        this.timer.unref?.();
      });
    });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      if (this.joinedInterfaces.length) {
        for (const iface of this.joinedInterfaces) {
          try {
            socket.dropMembership(this.address, iface);
          } catch {
            // socket may already be closed
          }
        }
      } else {
        try {
          socket.dropMembership(this.address);
        } catch {
          // socket may already be closed
        }
      }
      socket.close();
    }
    this.joinedInterfaces = [];
  }

  #prunePeers() {
    const cutoff = this.now() - this.ttlMs;
    for (const [nodeId, peer] of this.peersById) {
      if (peer.lastSeen < cutoff) this.peersById.delete(nodeId);
    }
    if (this.peersById.size <= this.maxPeers) return;
    const oldest = [...this.peersById.entries()]
      .sort((a, b) => a[1].lastSeen - b[1].lastSeen)
      .slice(0, this.peersById.size - this.maxPeers);
    for (const [nodeId] of oldest) this.peersById.delete(nodeId);
  }

  announce() {
    const socket = this.socket;
    if (!socket) return;
    this.#prunePeers();
    const beacon = encodeBeacon({
      nodeId: this.nodeId,
      name: this.name,
      endpoint: this.endpoint,
      version: this.version,
      fingerprint: this.fingerprint,
      agents: this.agents,
      endpoints: this.endpoints ?? [],
      ts: this.now(),
    });
    const targets = this.joinedInterfaces.length ? this.joinedInterfaces : [null];
    for (const iface of targets) {
      try {
        if (iface) socket.setMulticastInterface(iface);
      } catch {
        // fall through to default interface send
      }
      socket.send(beacon, 0, beacon.length, this.port, this.address, (err) => {
        if (err) this.emit("warning", err);
      });
    }
  }

  peers() {
    this.#prunePeers();
    return [...this.peersById.values()]
      .filter((peer) => peer.nodeId !== this.nodeId)
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }

  #handleMessage(message, rinfo) {
    const beacon = decodeBeacon(message, { now: this.now });
    if (!beacon || beacon.nodeId === this.nodeId) return;
    this.#prunePeers();
    if (this.peersById.size >= this.maxPeers && !this.peersById.has(beacon.nodeId)) {
      const oldest = [...this.peersById.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
      if (oldest) this.peersById.delete(oldest[0]);
    }
    const peer = {
      ...beacon,
      address: rinfo?.address ?? null,
      port: rinfo?.port ?? null,
      lastSeen: this.now(),
    };
    this.peersById.set(peer.nodeId, peer);
    this.emit("peer", peer);
  }
}
