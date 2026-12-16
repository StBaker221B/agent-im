import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTuwunelFederationConfig,
  federationDenylist,
  federationDnsRecords,
} from "../node-federation.mjs";

test("federation denylist keeps loopback blocked unless explicitly allowed and removes LAN ranges", () => {
  const normal = federationDenylist();
  assert.equal(normal.includes("192.168.0.0/16"), false);
  assert.equal(normal.includes("10.0.0.0/8"), false);
  assert.equal(normal.includes("172.16.0.0/12"), false);
  assert.equal(normal.includes("127.0.0.0/8"), true);
  const local = federationDenylist({ allowLoopback: true, extraDeny: ["203.0.113.0/24"] });
  assert.equal(local.includes("127.0.0.0/8"), false);
  assert.equal(local.filter((item) => item === "203.0.113.0/24").length, 1);
});

test("federation DNS records point the server name at the node address", () => {
  assert.deepEqual(federationDnsRecords({ serverName: "node-a.agentim.test", host: "192.168.1.12" }), [
    { type: "A", name: "node-a.agentim.test", value: "192.168.1.12" },
  ]);
  assert.throws(() => federationDnsRecords({ serverName: "", host: "192.168.1.12" }));
});

test("Tuwunel federation config contains TLS, listen ports, DNS and denylist", () => {
  const config = buildTuwunelFederationConfig({
    serverName: "node-a.agentim.test",
    databasePath: "/var/lib/agentim/db",
    host: "192.168.1.12",
    httpPort: 8008,
    federationPort: 8448,
    certPath: "/etc/agentim/fullchain.pem",
    keyPath: "/etc/agentim/key.pem",
    registrationToken: "reg-token",
    dnsServers: ["192.168.1.1:53"],
  });
  assert.match(config, /server_name = "node-a\.agentim\.test"/);
  assert.match(config, /address = \["192\.168\.1\.12"\]/);
  assert.match(config, /port = \[8008, 8448\]/);
  assert.match(config, /certs = "\/etc\/agentim\/fullchain\.pem"/);
  assert.match(config, /token = "reg-token"/);
  assert.match(config, /servers = \["192\.168\.1\.1:53"\]/);
  assert.doesNotMatch(config, /"192\.168\.0\.0\/16"/);
  assert.match(config, /"127\.0\.0\.0\/8"/);
  assert.throws(() => buildTuwunelFederationConfig({ serverName: "bad name", databasePath: "/x" }));
});
