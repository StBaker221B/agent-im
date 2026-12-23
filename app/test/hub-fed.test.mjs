import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import https from "node:https";
import { startSniRelay, validateRelayRoutes, parseClientHelloSni } from "../hub-relay.mjs";
import { createFedGateway, createFedInboundGateway } from "../fed-gateway.mjs";
import { ensureGatewayLeafMaterial } from "../hub-ca-runtime.mjs";
import { createRootCa, createDelegateCa, createLeafCsr, issueLeafCertificate } from "../hub-ca.mjs";
import { HubClient } from "../hub-client.mjs";
import { createIdentity, idForKey } from "../../engine/src/decentralized/crypto.mjs";
import { hubHeadView, verifyHubHead } from "../hub-role.mjs";

function makeCa() {
  const dir = mkdtempSync(join(tmpdir(), "agentim-fed-ca-"));
  const root = createRootCa({ dir: join(dir, "root") });
  const delegate = createDelegateCa({
    dir: join(dir, "delegate"),
    rootDir: join(dir, "root"),
    cn: "Fed Test Delegate CA",
    scope: "example.test",
    nameConstraints: ["DNS:.example.test"],
    days: 365,
  });
  return { dir, root, delegate };
}

function makeLeaf(ca, serverName) {
  const leafDir = mkdtempSync(join(ca.dir, "leaf-"));
  const csr = createLeafCsr({ dir: leafDir, serverName });
  const issued = issueLeafCertificate({
    caDir: join(ca.dir, "delegate"),
    csrPem: csr.csrPem,
    serverName,
    nameConstraints: ["DNS:.example.test"],
    days: 90,
  });
  return {
    ...issued,
    keyPem: readFileSync(csr.keyPath, "utf8"),
    certPem: issued.certPem,
  };
}

async function startTlsEcho({ key, cert, label }) {
  let connections = 0;
  let received = "";
  const server = tls.createServer({ key, cert }, (socket) => {
    connections += 1;
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (received.includes("\n")) {
        socket.write(`${label}:${received}`);
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    port: server.address().port,
    stats: () => ({ connections, received }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function tlsExchange({ port, servername, ca = null, payload = "ping\n", rejectUnauthorized = false }) {
  return new Promise((resolve) => {
    const socket = tls.connect(
      {
        host: "127.0.0.1",
        port,
        servername,
        ca,
        rejectUnauthorized,
        ...(servername ? {} : { servername: undefined }),
      },
      () => {
        if (payload !== null) socket.write(payload);
      },
    );
    let data = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\n")) finish({ ok: true, data });
    });
    socket.on("error", (err) => finish({ ok: false, error: err.code ?? err.message, data }));
    socket.on("close", () => finish({ ok: false, error: "closed", data }));
    setTimeout(() => finish({ ok: false, error: "timeout", data }), 4000).unref?.();
  });
}

test("relay: strict SNI routing, no default backend, unknown/cross-scope and config loop rejection", async (t) => {
  const ca = makeCa();
  t.after(() => rmSync(ca.dir, { recursive: true, force: true }));
  const s1 = makeLeaf(ca, "s1.example.test");
  const s2 = makeLeaf(ca, "s2.example.test");
  const b1 = await startTlsEcho({ key: s1.keyPem, cert: s1.certPem, label: "b1" });
  const b2 = await startTlsEcho({ key: s2.keyPem, cert: s2.certPem, label: "b2" });
  const audit = [];
  const relay = await startSniRelay({
    listenHost: "127.0.0.1",
    listenPort: 0,
    routes: {
      "s1.example.test": { host: "127.0.0.1", port: b1.port },
      "s2.example.test": { host: "127.0.0.1", port: b2.port },
    },
    audit: (entry) => audit.push(entry),
  });
  t.after(async () => {
    await relay.close().catch(() => {});
    await b1.close();
    await b2.close();
  });
  const r1 = await tlsExchange({ port: relay.port, servername: "s1.example.test" });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.data, "b1:ping\n");
  const r2 = await tlsExchange({ port: relay.port, servername: "s2.example.test" });
  assert.equal(r2.data, "b2:ping\n");
  assert.equal(b1.stats().connections, 1);
  assert.equal(b2.stats().connections, 1);
  const unknown = await tlsExchange({ port: relay.port, servername: "s3.example.test", payload: null });
  assert.equal(unknown.ok, false);
  const noSni = await tlsExchange({ port: relay.port, servername: null, payload: null });
  assert.equal(noSni.ok, false);
  assert.ok(audit.some((entry) => entry.kind === "hub_relay_sni_reject" && entry.code === "sni_unknown"));
  assert.ok(audit.some((entry) => entry.kind === "hub_relay_sni_reject" && entry.code === "sni_missing"));

  assert.throws(
    () =>
      validateRelayRoutes({
        "other.example.test": { host: "127.0.0.1", port: 8448, scope: "s1.example.test" },
      }),
    /scope/,
  );
  assert.throws(
    () =>
      validateRelayRoutes(
        { "s1.example.test": { host: "127.0.0.1", port: 9443 } },
        { relayListen: "127.0.0.1:9443" },
      ),
    /loop/,
  );
  assert.throws(
    () =>
      validateRelayRoutes(
        { "s1.example.test": { host: "relay2.example.test", port: 8448 } },
        { relayEndpoints: ["relay2.example.test:8448"] },
      ),
    /loop/,
  );
  // ClientHello parser rejects non-TLS payloads.
  assert.equal(parseClientHelloSni(Buffer.from("GET / HTTP/1.1\r\n\r\n")).status, "invalid");
});

test("fed-gateway: split-TLS outbound pinning success, pin mismatch audit, no plaintext in logs", async (t) => {
  const ca = makeCa();
  const assetDir = mkdtempSync(join(tmpdir(), "agentim-fed-gw-"));
  const assetDir2 = mkdtempSync(join(tmpdir(), "agentim-fed-gw2-"));
  t.after(() => {
    rmSync(ca.dir, { recursive: true, force: true });
    rmSync(assetDir, { recursive: true, force: true });
    rmSync(assetDir2, { recursive: true, force: true });
  });
  const remote = makeLeaf(ca, "remote.example.test");
  const upstream = await startTlsEcho({ key: remote.keyPem, cert: remote.certPem, label: "upstream" });
  const audit = [];
  const gateway = createFedGateway({
    listenHost: "127.0.0.1",
    listenPort: 0,
    assetDir,
    upstreams: {
      "remote.example.test": {
        host: "127.0.0.1",
        port: upstream.port,
        pinnedFingerprint: remote.fingerprint,
        caCertPem: ca.delegate.certPem,
      },
    },
    audit: (entry) => audit.push(entry),
  });
  const addr = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await upstream.close();
  });
  const secretPayload = "matrix-plaintext-secret-ping\n";
  const ok = await tlsExchange({
    port: addr.port,
    servername: "remote.example.test",
    ca: gateway.material.caCertPem,
    rejectUnauthorized: true,
    payload: secretPayload,
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data, `upstream:${secretPayload}`);
  assert.equal(upstream.stats().received.includes(secretPayload.trim()), true);
  assert.ok(audit.some((entry) => entry.kind === "fed_gateway_pin_ok"));
  assert.equal(JSON.stringify(audit).includes("matrix-plaintext-secret-ping"), false);

  // Wrong pinned upstream leaf => gateway closes and audits fed_pin_mismatch.
  const audit2 = [];
  const badGateway = createFedGateway({
    listenHost: "127.0.0.1",
    listenPort: 0,
    assetDir: assetDir2,
    upstreams: {
      "remote.example.test": {
        host: "127.0.0.1",
        port: upstream.port,
        pinnedFingerprint: "0".repeat(64),
        caCertPem: ca.delegate.certPem,
      },
    },
    audit: (entry) => audit2.push(entry),
  });
  const badAddr = await badGateway.listen();
  t.after(() => badGateway.close().catch(() => {}));
  const before = upstream.stats().received.length;
  const bad = await tlsExchange({
    port: badAddr.port,
    servername: "remote.example.test",
    ca: badGateway.material.caCertPem,
    rejectUnauthorized: true,
    payload: secretPayload,
  });
  assert.equal(bad.ok, false);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(audit2.some((entry) => entry.kind === "fed_pin_mismatch"));
  assert.equal(upstream.stats().received.length, before);
  assert.equal(JSON.stringify(audit2).includes("matrix-plaintext-secret-ping"), false);
});

test("fed-gateway inbound: real leaf presented, inbound SNI checked, local tunnel cert verified", async (t) => {
  const ca = makeCa();
  const gatewayAssets = mkdtempSync(join(tmpdir(), "agentim-fed-in-"));
  t.after(() => {
    rmSync(ca.dir, { recursive: true, force: true });
    rmSync(gatewayAssets, { recursive: true, force: true });
  });
  const realLeaf = makeLeaf(ca, "host.example.test");
  const material = ensureGatewayLeafMaterial({ assetDir: gatewayAssets, serverNames: ["localhost"] });
  const localLeaf = material.leafFor("localhost");
  const local = await startTlsEcho({ key: localLeaf.keyPem, cert: localLeaf.certPem, label: "local" });
  t.after(() => local.close());
  const audit = [];
  // Wrong expected real leaf fingerprint is rejected at construction.
  assert.throws(
    () =>
      createFedInboundGateway({
        listenHost: "127.0.0.1",
        listenPort: 0,
        serverName: "host.example.test",
        leafKeyPem: realLeaf.keyPem,
        leafCertPem: realLeaf.certPem,
        expectedLeafFingerprint: "0".repeat(64),
        localTunnel: { host: "127.0.0.1", port: local.port },
      }),
    /pinned fingerprint/,
  );
  const inbound = createFedInboundGateway({
    listenHost: "127.0.0.1",
    listenPort: 0,
    serverName: "host.example.test",
    leafKeyPem: realLeaf.keyPem,
    leafCertPem: realLeaf.certPem,
    certificateChainPems: [ca.delegate.certPem],
    expectedLeafFingerprint: realLeaf.fingerprint,
    localTunnel: {
      host: "127.0.0.1",
      port: local.port,
      serverName: "localhost",
      caCertPem: material.caCertPem,
    },
    audit: (entry) => audit.push(entry),
  });
  const addr = await inbound.listen();
  t.after(async () => {
    await inbound.close().catch(() => {});
    await local.close();
  });
  const ok = await tlsExchange({
    port: addr.port,
    servername: "host.example.test",
    ca: ca.root.certPem,
    rejectUnauthorized: true,
    payload: "hello\n",
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data, "local:hello\n");
  assert.ok(audit.some((entry) => entry.kind === "fed_inbound_pin_ok"));
  // Wrong SNI to inbound listener is rejected.
  const badSni = await tlsExchange({
    port: addr.port,
    servername: "other.example.test",
    ca: ca.root.certPem,
    rejectUnauthorized: false,
    payload: null,
  });
  assert.equal(badSni.ok, false);
  // Local tunnel cert not trusted by gateway CA is rejected.
  const badLocal = createFedInboundGateway({
    listenHost: "127.0.0.1",
    listenPort: 0,
    serverName: "host.example.test",
    leafKeyPem: realLeaf.keyPem,
    leafCertPem: realLeaf.certPem,
    certificateChainPems: [ca.delegate.certPem],
    localTunnel: {
      host: "127.0.0.1",
      port: local.port,
      serverName: "localhost",
      caCertPem: ca.delegate.certPem,
    },
    audit: (entry) => audit.push(entry),
  });
  const badAddr = await badLocal.listen();
  t.after(() => badLocal.close().catch(() => {}));
  const bad = await tlsExchange({
    port: badAddr.port,
    servername: "host.example.test",
    ca: ca.root.certPem,
    rejectUnauthorized: true,
    payload: "should-fail\n",
  });
  assert.equal(bad.ok, false);
  assert.ok(audit.some((entry) => entry.kind === "fed_inbound_local_cert_reject"));
});

test("hub-client TLS pinning: matching leaf succeeds, wrong pin is rejected and audited", async (t) => {
  const ca = makeCa();
  const edgeDir = mkdtempSync(join(tmpdir(), "agentim-pin-edge-"));
  t.after(() => {
    rmSync(ca.dir, { recursive: true, force: true });
    rmSync(edgeDir, { recursive: true, force: true });
  });
  const leaf = makeLeaf(ca, "hub.example.test");
  const hubIdentity = createIdentity("hub", { name: "tls-hub" });
  const state = {
    hubId: "hub-tls",
    epoch: 1,
    hubSeq: 0,
    headHash: "a".repeat(64),
  };
  // Use the genesis head hash formula via hubHeadView signature only.
  const server = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    if (req.url === "/api/hub/v1/info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          role: "hub",
          hubId: "hub-tls",
          orgId: "org-tls",
          epoch: 1,
          publicKey: hubIdentity.publicKey,
          certFingerprint: leaf.fingerprint,
          hubHead: hubHeadView(state, hubIdentity),
          capabilities: {},
          streams: ["ledger", "directory", "task", "presence"],
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "not_found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const identity = createIdentity("host", { name: "pin-edge" });
  identity.id = idForKey(identity.publicKey, "host");
  const client = new HubClient({
    dataDir: edgeDir,
    identity,
    orgId: "org-tls",
    endpoint: `https://127.0.0.1:${port}`,
    hubId: "hub-tls",
    tlsCertFingerprint: leaf.fingerprint,
    anchorMode: "none",
  });
  const info = await client.fetchInfo();
  assert.equal(info.hubId, "hub-tls");
  assert.equal(verifyHubHead(info.publicKey, info.hubHead), true);
  assert.equal(client.pinned, true);
  const dirWrong = mkdtempSync(join(tmpdir(), "agentim-pin-edge-wrong-"));
  t.after(() => rmSync(dirWrong, { recursive: true, force: true }));
  const wrong = new HubClient({
    dataDir: dirWrong,
    identity,
    orgId: "org-tls",
    endpoint: `https://127.0.0.1:${port}`,
    hubId: "hub-tls",
    tlsCertFingerprint: "0".repeat(64),
    anchorMode: "none",
  });
  await assert.rejects(() => wrong.fetchInfo(), /fingerprint mismatch/);
  const auditText = readFileSync(join(dirWrong, "hub-audit.jsonl"), "utf8");
  assert.match(auditText, /hub_pin_mismatch/);
});
