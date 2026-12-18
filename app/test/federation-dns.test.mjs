import test from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import {
  buildDnsResponse,
  decodeDnsQuery,
  encodeDnsQuery,
  FederationDnsServer,
  parseIpv4,
} from "../federation-dns.mjs";

function parseResponse(buffer) {
  const id = buffer.readUInt16BE(0);
  const flags = buffer.readUInt16BE(2);
  const qdcount = buffer.readUInt16BE(4);
  const ancount = buffer.readUInt16BE(6);
  const answers = [];
  let pos = 12;
  for (let i = 0; i < qdcount; i += 1) {
    while (pos < buffer.length && buffer[pos] !== 0) {
      if ((buffer[pos] & 0xc0) === 0xc0) {
        pos += 2;
        break;
      }
      pos += buffer[pos] + 1;
    }
    if (pos < buffer.length && buffer[pos] === 0) pos += 1;
    pos += 4;
  }
  for (let i = 0; i < ancount; i += 1) {
    if ((buffer[pos] & 0xc0) === 0xc0) pos += 2;
    else {
      while (buffer[pos] !== 0) pos += buffer[pos] + 1;
      pos += 1;
    }
    const type = buffer.readUInt16BE(pos);
    const rdlength = buffer.readUInt16BE(pos + 8);
    const rdata = buffer.subarray(pos + 10, pos + 10 + rdlength);
    answers.push({ type, data: [...rdata].join(".") });
    pos += 10 + rdlength;
  }
  return { id, rcode: flags & 0x0f, qr: Boolean(flags & 0x8000), answers, ancount };
}

function query(name, type = 1) {
  return encodeDnsQuery({ id: 0x4242, name, type });
}

test("DNS query encoding round-trips", () => {
  const decoded = decodeDnsQuery(query("node-a.agentim.lan", 1));
  assert.equal(decoded.name, "node-a.agentim.lan");
  assert.equal(decoded.type, 1);
  assert.equal(decoded.id, 0x4242);
  assert.equal(decodeDnsQuery(Buffer.from([1, 2, 3])), null);
});

test("A record answer, AAAA/SRV empty answers, NXDOMAIN for unknown names", () => {
  const records = { "node-a.agentim.lan": "192.168.1.10" };
  const ok = parseResponse(buildDnsResponse(query("NODE-A.agentim.lan"), { records }));
  assert.equal(ok.rcode, 0);
  assert.equal(ok.qr, true);
  assert.deepEqual(ok.answers, [{ type: 1, data: "192.168.1.10" }]);
  assert.deepEqual(parseIpv4("192.168.1.10"), Buffer.from([192, 168, 1, 10]));
  assert.equal(parseIpv4("1.2.3"), null);

  for (const type of [28, 33, 16]) {
    const other = parseResponse(buildDnsResponse(query("node-a.agentim.lan", type), { records }));
    assert.equal(other.rcode, 0);
    assert.equal(other.ancount, 0);
  }
  const missing = parseResponse(buildDnsResponse(query("node-z.agentim.lan"), { records }));
  assert.equal(missing.rcode, 3);
  assert.equal(missing.ancount, 0);
});

function udpRequest(port, payload, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("udp timeout"));
    }, timeoutMs);
    socket.on("message", (message) => {
      clearTimeout(timer);
      socket.close();
      resolve(message);
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.send(payload, port, "127.0.0.1");
  });
}

test("FederationDnsServer answers A queries over UDP and forwards non-local names", async () => {
  const upstream = dgram.createSocket("udp4");
  await new Promise((resolve) => upstream.bind(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  upstream.on("message", (message, rinfo) => {
    const parsed = decodeDnsQuery(message);
    const reply =
      parsed.name === "example.test"
        ? buildDnsResponse(message, {
            records: { "example.test": "203.0.113.7" },
            localSuffix: "example.test",
          })
        : buildDnsResponse(message, { records: {}, localSuffix: "example.test" });
    upstream.send(reply, rinfo.port, rinfo.address);
  });

  const server = new FederationDnsServer({
    port: 0,
    records: () => ({ "node-a.agentim.lan": "192.168.1.10" }),
    upstream: [`127.0.0.1:${upstreamPort}`],
    localSuffix: "agentim.lan",
  });
  const addr = await server.start();
  try {
    const local = parseResponse(await udpRequest(addr.port, query("node-a.agentim.lan")));
    assert.equal(local.rcode, 0);
    assert.deepEqual(local.answers, [{ type: 1, data: "192.168.1.10" }]);

    const nx = parseResponse(await udpRequest(addr.port, query("node-b.agentim.lan")));
    assert.equal(nx.rcode, 3);

    const forwarded = parseResponse(await udpRequest(addr.port, query("example.test")));
    assert.equal(forwarded.rcode, 0);
    assert.deepEqual(forwarded.answers, [{ type: 1, data: "203.0.113.7" }]);
  } finally {
    server.stop();
    upstream.close();
  }
});
