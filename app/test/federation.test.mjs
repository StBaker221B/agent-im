import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeOrgHosts,
  buildCaBundle,
  buildHostFederationConfig,
  caPemBlocks,
  dnsRecordsFromHosts,
  ensureFederationAssets,
  formatDnsHosts,
  isFederationServerName,
  normalizeServerName,
  pathForTuwunel,
  peerCaCertsFromHosts,
  serverNameForHost,
  toWslPath,
  writeCaBundle,
  writeDnsHosts,
} from "../federation.mjs";

function fakeOpenssl() {
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    const outIndex = args.indexOf("-out");
    const keyIndex = args.indexOf("-keyout");
    const out = outIndex >= 0 ? args[outIndex + 1] : null;
    const key = keyIndex >= 0 ? args[keyIndex + 1] : null;
    if (key) writeFileSync(key, `FAKE KEY ${args[0]}\n`);
    if (out) {
      if (args[0] === "req" && args.includes("-x509"))
        writeFileSync(out, "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n");
      else if (args[0] === "req") writeFileSync(out, "FAKE CSR\n");
      else if (args[0] === "x509")
        writeFileSync(out, "-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----\n");
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  runner.calls = calls;
  return runner;
}

test("server name helpers validate and derive DNS-safe names", () => {
  assert.equal(normalizeServerName(" Node-A.AgentIM.Test "), "node-a.agentim.test");
  assert.throws(() => normalizeServerName("bad name"));
  assert.throws(() => normalizeServerName("a..b"));
  assert.equal(isFederationServerName("node-a.agentim.test"), true);
  assert.equal(isFederationServerName("localhost"), false);
  assert.equal(isFederationServerName("192.168.1.12"), false);
  assert.equal(serverNameForHost("My_PC 01"), "my-pc-01.agentim.lan");
  assert.equal(serverNameForHost("", { domain: "lan.test" }), "node.lan.test");
});

test("ensureFederationAssets creates CA + leaf once and reuses them", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-fed-"));
  try {
    const openssl = fakeOpenssl();
    const first = ensureFederationAssets({
      dir,
      serverName: "node-a.agentim.test",
      openssl,
      now: () => 1000,
    });
    assert.equal(existsSync(first.caCert), true);
    assert.equal(existsSync(first.nodeCert), true);
    assert.equal(existsSync(first.fullchain), true);
    assert.equal(first.caFingerprint.length, 64);
    assert.match(readFileSync(first.fullchain, "utf8"), /LEAF[\s\S]*CA/);
    const callCount = openssl.calls.length;
    assert.equal(callCount, 3);
    const second = ensureFederationAssets({
      dir,
      serverName: "node-a.agentim.test",
      openssl,
      now: () => 2000,
    });
    assert.equal(openssl.calls.length, callCount);
    assert.equal(second.caFingerprint, first.caFingerprint);
    const meta = JSON.parse(readFileSync(second.metaPath, "utf8"));
    assert.equal(meta.serverName, "node-a.agentim.test");
    assert.equal(meta.createdAt, new Date(1000).toISOString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function pem(label) {
  return `-----BEGIN CERTIFICATE-----\n${label}\n-----END CERTIFICATE-----\n`;
}

test("CA bundle dedupes certificates and writes only on change", () => {
  const blocks = caPemBlocks([pem("CA-A"), pem("CA-B"), pem("CA-A")]);
  assert.equal(blocks.length, 2);
  const bundle = buildCaBundle({ ownCaCertPem: pem("own"), peerCaCerts: [pem("CA-A"), pem("CA-B")] });
  assert.match(bundle, /own/);
  assert.match(bundle, /CA-A/);
  assert.match(bundle, /CA-B/);
  const dir = mkdtempSync(join(tmpdir(), "agentim-bundle-"));
  try {
    const path = join(dir, "ca-bundle.pem");
    assert.equal(writeCaBundle(path, bundle), true);
    assert.equal(writeCaBundle(path, bundle), false);
    assert.equal(writeCaBundle(path, bundle + pem("CA-C")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("org host records produce DNS records and peer CA list", () => {
  const hosts = [
    {
      hostId: "host_a",
      status: "active",
      endpoint: "http://192.168.1.10:8790",
      endpoints: ["http://192.168.1.10:8790", "http://10.0.0.5:8790"],
      matrixServerName: "node-a.agentim.lan",
      matrixCaCert: pem("CA-A"),
    },
    {
      hostId: "host_b",
      status: "active",
      endpoint: "https://node-b.agentim.lan",
      matrixServerName: "node-b.agentim.lan",
      matrixCaCert: pem("CA-B"),
    },
    {
      hostId: "host_c",
      status: "removed",
      endpoint: "http://192.168.1.30:8790",
      matrixServerName: "node-c.agentim.lan",
    },
    { hostId: "host_d", status: "active", endpoint: "http://192.168.1.40:8790" },
  ];
  const records = dnsRecordsFromHosts(hosts);
  assert.deepEqual(records, { "node-a.agentim.lan": "192.168.1.10" });
  assert.deepEqual(peerCaCertsFromHosts(hosts, { ownHostId: "host_a" }), [pem("CA-B")]);

  const orgs = [
    {
      orgId: "o1",
      hosts: {
        host_a: hosts[0],
        host_b: hosts[1],
        gone: { hostId: "gone", status: "removed" },
      },
    },
    { orgId: "o2", dissolved: true, hosts: { host_x: { hostId: "host_x", status: "active" } } },
  ];
  assert.deepEqual(
    activeOrgHosts(orgs).map((host) => host.hostId),
    ["host_a", "host_b"],
  );
});

test("host federation config enables federation, TLS dual protocol, DNS and LAN denylist", () => {
  const config = buildHostFederationConfig({
    serverName: "node-a.agentim.test",
    databasePath: "/var/lib/tuwunel",
    certPath: "/etc/agentim/fullchain.pem",
    keyPath: "/etc/agentim/key.pem",
    registrationToken: "reg-token",
    dnsServers: ["127.0.0.1:5353"],
  });
  assert.match(config, /server_name = "node-a\.agentim\.test"/);
  assert.match(config, /port = \[8008, 8448\]/);
  assert.match(config, /dual_protocol = true/);
  assert.match(config, /\[global\.federation\]\nenable = true/);
  assert.match(config, /\[global\.federation\.keys\]\ntrusted_servers = \[\]/);
  assert.match(config, /servers = \["127\.0\.0\.1:5353"\]/);
  assert.doesNotMatch(config, /"192\.168\.0\.0\/16"/);
  assert.match(config, /"127\.0\.0\.0\/8"/);
});

test("WSL path translation and dnsmasq hosts formatting", () => {
  assert.equal(
    toWslPath("D:\\agent-im\\app\\data\\federation\\cert.pem"),
    "/mnt/d/agent-im/app/data/federation/cert.pem",
  );
  assert.equal(toWslPath("C:/work/ca.crt"), "/mnt/c/work/ca.crt");
  assert.equal(toWslPath("/var/lib/tuwunel"), "/var/lib/tuwunel");
  assert.equal(pathForTuwunel("D:\\x\\y.pem", { wsl: false }), "D:\\x\\y.pem");
  assert.equal(
    formatDnsHosts({ "node-b.agentim.lan": "192.168.1.20", "node-a.agentim.lan": "192.168.1.10" }),
    "192.168.1.10 node-a.agentim.lan\n192.168.1.20 node-b.agentim.lan\n",
  );
  assert.equal(formatDnsHosts({}), "");
  const dir = mkdtempSync(join(tmpdir(), "agentim-dns-hosts-"));
  try {
    const path = join(dir, "agentim.hosts");
    assert.equal(writeDnsHosts(path, { "node-a.agentim.lan": "192.168.1.10" }), true);
    assert.equal(writeDnsHosts(path, { "node-a.agentim.lan": "192.168.1.10" }), false);
    assert.equal(readFileSync(path, "utf8"), "192.168.1.10 node-a.agentim.lan\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
