// Minimal UDP DNS responder for LAN Matrix federation.
//
// Tuwunel uses its own DNS resolver (not /etc/hosts). Each host runs this
// responder on loopback and points `[global.network.dns] servers` at it.
// It answers A queries for the server_names of active organization hosts
// from the org ledger (via the `records` callback) and forwards everything
// else to the configured upstream resolvers.

import dgram from "node:dgram";
import { readFileSync } from "node:fs";

const TYPE_A = 1;
const TYPE_AAAA = 28;
const CLASS_IN = 1;

export function encodeDnsQuery({ id = 0x1234, name, type = TYPE_A } = {}) {
  const labels = String(name ?? "")
    .replace(/\.$/, "")
    .split(".")
    .filter(Boolean);
  const parts = [];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id & 0xffff, 0);
  header.writeUInt16BE(0x0100, 2); // RD
  header.writeUInt16BE(1, 4); // QDCOUNT
  parts.push(header);
  for (const label of labels) {
    const bytes = Buffer.from(label, "utf8");
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(CLASS_IN, 2);
  parts.push(tail);
  return Buffer.concat(parts);
}

export function decodeDnsName(buffer, offset) {
  const labels = [];
  let pos = offset;
  let jumps = 0;
  let nextOffset = -1;
  while (pos < buffer.length) {
    const len = buffer[pos];
    if (len === 0) {
      pos += 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buffer.length) return null;
      const pointer = ((len & 0x3f) << 8) | buffer[pos + 1];
      if (nextOffset < 0) nextOffset = pos + 2;
      pos = pointer;
      if (++jumps > 16) return null;
      continue;
    }
    if (pos + 1 + len > buffer.length) return null;
    labels.push(buffer.toString("utf8", pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join("."), next: nextOffset >= 0 ? nextOffset : pos };
}

export function decodeDnsQuery(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  const id = buffer.readUInt16BE(0);
  const flags = buffer.readUInt16BE(2);
  const qdcount = buffer.readUInt16BE(4);
  if ((flags & 0x8000) !== 0 || qdcount < 1) return null;
  const decoded = decodeDnsName(buffer, 12);
  if (!decoded) return null;
  if (decoded.next + 4 > buffer.length) return null;
  const type = buffer.readUInt16BE(decoded.next);
  const qclass = buffer.readUInt16BE(decoded.next + 2);
  return {
    id,
    flags,
    name: decoded.name,
    type,
    qclass,
    questionEnd: decoded.next + 4,
  };
}

export function parseIpv4(address) {
  const parts = String(address ?? "").split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => Number(part));
  if (bytes.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(bytes);
}

function isLocalName(name, localSuffix) {
  const lower = name.toLowerCase();
  return lower === localSuffix || lower.endsWith(`.${localSuffix}`);
}

export function buildDnsResponse(query, { records = {}, localSuffix = "agentim.lan" } = {}) {
  const parsed = decodeDnsQuery(query);
  if (!parsed) return null;
  const question = Buffer.from(query.subarray(12, parsed.questionEnd));
  const nameKey = parsed.name.toLowerCase().replace(/\.$/, "");
  const map = records ?? {};
  const ip = map[nameKey];
  const ipBytes = ip ? parseIpv4(ip) : null;
  const isA = parsed.type === TYPE_A && parsed.qclass === CLASS_IN;
  const known = ipBytes !== null;
  let rcode = 0;
  let answers = [];
  if (known) {
    if (isA) {
      const answer = Buffer.alloc(16);
      answer.writeUInt16BE(0xc00c, 0); // name pointer to question
      answer.writeUInt16BE(TYPE_A, 2);
      answer.writeUInt16BE(CLASS_IN, 4);
      answer.writeUInt32BE(5, 6); // short TTL so peer IP changes propagate
      answer.writeUInt16BE(4, 10);
      ipBytes.copy(answer, 12);
      answers = [answer];
    }
    // Other query types for a known host (AAAA/SRV/...) get NOERROR, no answer,
    // so the client falls back to the A record on the default port.
  } else if (isLocalName(nameKey, localSuffix)) {
    rcode = 3; // NXDOMAIN for unknown names inside the LAN federation domain
  } else {
    rcode = 3;
  }
  const header = Buffer.alloc(12);
  header.writeUInt16BE(parsed.id, 0);
  const flags = 0x8000 | 0x0400 | (parsed.flags & 0x0100) | (rcode & 0x0f);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return Buffer.concat([header, question, ...answers]);
}

export function systemUpstreamServers({ resolvConf = "/etc/resolv.conf" } = {}) {
  try {
    const text = readFileSync(resolvConf, "utf8");
    const servers = [];
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*nameserver\s+([0-9a-fA-F:.]+)/.exec(line);
      if (match && !servers.includes(match[1])) servers.push(match[1]);
    }
    return servers.slice(0, 3);
  } catch {
    return [];
  }
}

function parseServerSpec(spec) {
  const text = String(spec ?? "").trim();
  if (!text) return null;
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (v6) return { address: v6[1], port: Number(v6[2]) || 53 };
  const idx = text.lastIndexOf(":");
  if (idx > 0 && text.indexOf(":") === idx) {
    return { address: text.slice(0, idx), port: Number(text.slice(idx + 1)) || 53 };
  }
  return { address: text, port: 53 };
}

export class FederationDnsServer {
  constructor({
    records = () => ({}),
    host = "127.0.0.1",
    port = 5353,
    upstream = null,
    localSuffix = "agentim.lan",
    timeoutMs = 3000,
    log = () => {},
  } = {}) {
    this.records = records;
    this.host = host;
    this.port = Number.isFinite(Number(port)) ? Number(port) : 5353;
    this.upstream = (Array.isArray(upstream) ? upstream : systemUpstreamServers())
      .map(parseServerSpec)
      .filter(Boolean);
    this.localSuffix = String(localSuffix || "agentim.lan").toLowerCase();
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.socket = null;
    this.forwarders = new Map();
  }

  #forward(message) {
    if (!this.upstream.length) return Promise.resolve(null);
    const targets = this.upstream;
    let lastError = null;
    return new Promise((resolve) => {
      let remaining = targets.length;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), this.timeoutMs);
      for (const target of targets) {
        const socket = dgram.createSocket(target.address.includes(":") ? "udp6" : "udp4");
        const cleanup = () => {
          try {
            socket.close();
          } catch {
            // already closed
          }
        };
        socket.on("message", (reply) => {
          cleanup();
          finish(reply);
        });
        socket.on("error", (err) => {
          lastError = err;
          cleanup();
          remaining -= 1;
          if (remaining <= 0) finish(null);
        });
        socket.send(message, target.port, target.address, (err) => {
          if (err) {
            lastError = err;
            cleanup();
            remaining -= 1;
            if (remaining <= 0) finish(null);
          }
        });
      }
      if (!remaining) finish(null);
      void lastError;
    });
  }

  async handleMessage(message, rinfo) {
    const parsed = decodeDnsQuery(message);
    if (!parsed) return null;
    const records = this.records();
    const nameKey = parsed.name.toLowerCase().replace(/\.$/, "");
    const known = Object.prototype.hasOwnProperty.call(records ?? {}, nameKey);
    if (!known && !isLocalName(nameKey, this.localSuffix)) {
      const forwarded = await this.#forward(message).catch(() => null);
      if (forwarded) return forwarded;
    }
    void rinfo;
    return buildDnsResponse(message, { records, localSuffix: this.localSuffix });
  }

  start() {
    if (this.socket) return Promise.resolve(this.address());
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket("udp4");
      this.socket = socket;
      socket.on("error", (err) => {
        this.log(`[federation-dns] ${err.message}`);
        if (this.socket === socket) {
          this.socket = null;
          reject(err);
        }
      });
      socket.on("message", (message, rinfo) => {
        this.handleMessage(message, rinfo)
          .then((reply) => {
            if (!reply || !this.socket) return;
            this.socket.send(reply, rinfo.port, rinfo.address);
          })
          .catch((err) => this.log(`[federation-dns] ${err.message}`));
      });
      socket.bind(this.port, this.host, () => {
        const addr = socket.address();
        this.log(`[federation-dns] listening ${addr.address}:${addr.port}`);
        resolve(addr);
      });
    });
  }

  address() {
    return this.socket?.address() ?? null;
  }

  stop() {
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // already closed
    }
  }
}
