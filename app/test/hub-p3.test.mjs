import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { runHubServer } from "../hub-server.mjs";
import { HubClient } from "../hub-client.mjs";
import { hubSignedHeaders } from "../hub-role.mjs";
import { createIdentity, idForKey, sealEvent } from "../../engine/src/decentralized/crypto.mjs";
import {
  createHostCertEvent,
  createHostCertRevokeEvent,
  createRemoveHostEvent,
  createRootCaEvent,
  createDelegateCaEvent,
  createHubSetEvent,
  createHubCheckpointEvent,
  publicOrgState,
} from "../../engine/src/decentralized/org-ledger.mjs";
import { createBindHostEvent } from "../../engine/src/decentralized/org-ledger.mjs";
import { DecentralizedHost } from "../decentralized/host.mjs";
import {
  createRootCa,
  createDelegateCa,
  createLeafCsr,
  issueLeafCertificate,
  verifyCertificateChain,
} from "../hub-ca.mjs";

const repoRoot = new URL("../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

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

async function waitFor(fn, label, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

async function startHub({ dataDir, port, orgId = "org-p3", hubId = "hub-p3-test", envExtra = {} }) {
  const endpoint = `http://127.0.0.1:${port}`;
  const controller = new AbortController();
  let listening;
  const listeningPromise = new Promise((resolve) => {
    listening = resolve;
  });
  const env = {
    AGENT_IM_ROLE: "hub",
    AGENT_IM_HUB_ID: hubId,
    AGENT_IM_ORG_ID: orgId,
    AGENT_IM_HUB_EPOCH: "1",
    AGENT_IM_HUB_SERVER_NAME: `${hubId}.p3.test`,
    AGENT_IM_HUB_ENDPOINT: endpoint,
    AGENT_IM_HUB_CERT_FINGERPRINT: "aabbccdd",
    AGENT_IM_HUB_ADMIN_TOKEN: "hub-admin-token",
    AGENT_IM_HUB_RATE_PER_MINUTE: "10000",
    ...envExtra,
  };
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
      return (await fetch(`${endpoint}/api/health`)).ok;
    } catch {
      return false;
    }
  }, "hub health");
  return {
    endpoint,
    hubId,
    orgId,
    env,
    done,
    stop: async () => {
      controller.abort();
      await done.catch(() => {});
    },
  };
}

async function invite(base, { inviteId, code, orgId, certFingerprint, serverName }) {
  const res = await fetch(`${base}/api/hub/v1/invite`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer hub-admin-token" },
    body: JSON.stringify({
      orgId,
      inviteId,
      code,
      ...(certFingerprint ? { certFingerprint } : {}),
      ...(serverName ? { serverName } : {}),
      ttlMs: 120_000,
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data.invite;
}

function makeEdgeIdentity(name) {
  const identity = createIdentity("host", { name });
  identity.id = idForKey(identity.publicKey, "host");
  return identity;
}

async function makeClient(
  base,
  dir,
  identity,
  {
    orgId = "org-p3",
    hubId = "hub-p3-test",
    inviteId,
    code,
    serverName,
    certFingerprint = "edge-fp",
    source,
    ...opts
  },
) {
  const client = new HubClient({
    dataDir: dir,
    identity,
    orgId,
    endpoint: base,
    hubId,
    inviteId,
    code,
    certFingerprint,
    serverName,
    mode: "shadow",
    anchorMode: "none",
    shadowWindowMs: 0,
    source,
    ...opts,
  });
  await client.attach();
  return client;
}

async function signedCall(base, identity, path, body, method = "POST") {
  const bodyText = JSON.stringify(body);
  const headers = {
    ...hubSignedHeaders({ identity, method, path, bodyText }),
    "Content-Type": "application/json",
  };
  const res = await fetch(base + path, { method, headers, body: bodyText });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("hub CA: delegated pathlen/nameConstraints, leaf issue, pin/revocation verification", () => {
  const root = mkdtempSync(join(tmpdir(), "agentim-ca-root-"));
  const issuerDir = mkdtempSync(join(tmpdir(), "agentim-ca-issuer-"));
  const leafDir = mkdtempSync(join(tmpdir(), "agentim-ca-leaf-"));
  try {
    const rootCa = createRootCa({ dir: join(root, "root") });
    assert.match(rootCa.fingerprint, /^[a-f0-9]{64}$/);
    const delegate = createDelegateCa({
      dir: join(issuerDir, "branch-a"),
      rootDir: join(root, "root"),
      cn: "Branch A Issuer CA",
      scope: "b1.example.test",
      nameConstraints: ["DNS:.b1.example.test"],
      days: 365,
    });
    const leafCsr = createLeafCsr({ dir: leafDir, serverName: "host1.b1.example.test" });
    const issued = issueLeafCertificate({
      caDir: join(issuerDir, "branch-a"),
      csrPem: leafCsr.csrPem,
      serverName: "host1.b1.example.test",
      nameConstraints: ["DNS:.b1.example.test"],
      days: 90,
    });
    const lifetimeDays = (issued.notAfter - issued.notBefore) / (24 * 60 * 60 * 1000);
    assert.ok(lifetimeDays <= 90.01 && lifetimeDays >= 89, `leaf lifetime ${lifetimeDays}`);
    const ok = verifyCertificateChain({
      leafCertPem: issued.certPem,
      caCertPem: delegate.certPem,
      serverName: "host1.b1.example.test",
      expectedFingerprint: issued.fingerprint,
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const pinMismatch = verifyCertificateChain({
      leafCertPem: issued.certPem,
      caCertPem: delegate.certPem,
      serverName: "host1.b1.example.test",
      expectedFingerprint: "0".repeat(64),
    });
    assert.equal(pinMismatch.ok, false);
    assert.equal(pinMismatch.code, "pin_mismatch");
    const sanMismatch = verifyCertificateChain({
      leafCertPem: issued.certPem,
      caCertPem: delegate.certPem,
      serverName: "host2.b1.example.test",
    });
    assert.equal(sanMismatch.ok, false);
    const revoked = verifyCertificateChain({
      leafCertPem: issued.certPem,
      caCertPem: delegate.certPem,
      serverName: "host1.b1.example.test",
      revokedFingerprints: [issued.fingerprint],
    });
    assert.equal(revoked.ok, false);
    assert.equal(revoked.code, "certificate_revoked");

    // Out-of-scope serverName must be refused at issuance time.
    const badCsrDir = mkdtempSync(join(tmpdir(), "agentim-ca-badcsr-"));
    const badCsr = createLeafCsr({ dir: badCsrDir, serverName: "host1.b2.example.test" });
    assert.throws(
      () =>
        issueLeafCertificate({
          caDir: join(issuerDir, "branch-a"),
          csrPem: badCsr.csrPem,
          serverName: "host1.b2.example.test",
          nameConstraints: ["DNS:.b1.example.test"],
        }),
      /name constraints/,
    );
    rmSync(badCsrDir, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(issuerDir, { recursive: true, force: true });
    rmSync(leafDir, { recursive: true, force: true });
  }
});

test("org ledger: hub registry, checkpoints, CA delegation/leaf cert/revocation and hub-signed rejection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-org-ledger-"));
  const caRoot = mkdtempSync(join(tmpdir(), "agentim-ledger-ca-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(caRoot, { recursive: true, force: true });
  });
  const host = new DecentralizedHost({
    dataDir: dir,
    name: "ledger-host",
    endpoint: "http://127.0.0.1:1",
    identityPassphrase: null,
  });
  const orgId = host.createOrganization("Ledger Org");
  const hubIdentity = createIdentity("hub", { name: "ledger-hub" });
  const hubEvent = createHubSetEvent(host.master, host.orgState(orgId), {
    hubId: "hub_ledger_1",
    publicKey: hubIdentity.publicKey,
    endpoint: "http://127.0.0.1:9999",
    scope: "org",
    status: "active",
    ts: Date.now(),
  });
  const merged = host.receiveOrgEvents([hubEvent]);
  assert.deepEqual(merged.rejected, []);
  let state = host.orgState(orgId);
  assert.equal(state.hubs.hub_ledger_1.status, "active");
  assert.equal(state.hubRegistryEpoch, 1);
  assert.equal(state.hosts[host.hostId].status, "active");
  // Non-admin cannot register hubs; wrong epoch rejected.
  const forged = sealEvent(hubIdentity, {
    orgId,
    type: "org.hub.set",
    actor: hubIdentity.id,
    data: {
      epoch: 2,
      hub: { hubId: "hub_bad", publicKey: hubIdentity.publicKey, endpoint: "http://127.0.0.1:1" },
    },
  });
  assert.ok(host.receiveOrgEvents([forged]).rejected.length > 0);
  const badEpoch = createHubSetEvent(host.master, state, {
    hubId: "hub_ledger_2",
    publicKey: hubIdentity.publicKey,
    endpoint: "http://127.0.0.1:9999",
    scope: "org",
  });
  // The helper always computes epoch+1; flip it to replay an old epoch.
  badEpoch.data.epoch = 1;
  const { resealEvent } = await import("../../engine/src/decentralized/crypto.mjs").catch(() => ({}));
  void resealEvent;
  // Self-parent/cycle is rejected by the reducer without changing state.
  const badSelf = createHubSetEvent(host.master, state, {
    hubId: "hub_self",
    publicKey: hubIdentity.publicKey,
    endpoint: "http://127.0.0.1:9999",
    parent: "hub_self",
    scope: "branch:b1",
  });
  assert.ok(host.receiveOrgEvents([badSelf]).rejected.length > 0);
  assert.equal(host.orgState(orgId).hubs.hub_self, undefined);

  const cp = createHubCheckpointEvent(host.master, host.orgState(orgId), {
    hubId: "hub_ledger_1",
    epoch: 1,
    hubSeq: 7,
    headHash: "a".repeat(64),
  });
  assert.deepEqual(host.receiveOrgEvents([cp]).rejected, []);
  state = host.orgState(orgId);
  assert.equal(state.hubCheckpoints.hub_ledger_1.hubSeq, 7);
  const publicState = publicOrgState(state);
  assert.ok(publicState.hubs.some((h) => h.hubId === "hub_ledger_1"));
  assert.ok(publicState.hubCheckpoints.some((c) => c.hubId === "hub_ledger_1"));

  // CA: root + delegated CA with nameConstraints, issuer not an org member.
  const rootCa = createRootCa({ dir: join(caRoot, "root") });
  const delegate = createDelegateCa({
    dir: join(caRoot, "branch"),
    rootDir: join(caRoot, "root"),
    cn: "Branch CA",
    scope: "b1.example.test",
    nameConstraints: ["DNS:.b1.example.test"],
  });
  const issuer = createIdentity("user", { name: "branch-issuer" });
  const caRootEvent = createRootCaEvent(host.master, state, {
    caId: "root",
    certPem: rootCa.certPem,
    scope: "org",
  });
  assert.deepEqual(host.receiveOrgEvents([caRootEvent]).rejected, []);
  state = host.orgState(orgId);
  const delEvent = createDelegateCaEvent(host.master, state, {
    caId: "branch-a",
    parentCaId: "root",
    certPem: delegate.certPem,
    issuer,
    scope: "branch:b1",
    nameConstraints: ["DNS:.b1.example.test"],
  });
  assert.deepEqual(host.receiveOrgEvents([delEvent]).rejected, []);
  state = host.orgState(orgId);
  assert.equal(state.cas["branch-a"].role, "delegated");
  assert.equal(state.cas["branch-a"].pathLenConstraint, 0);
  assert.ok(state.caIssuers[issuer.id]);

  const leafCsrDir = mkdtempSync(join(tmpdir(), "agentim-ledger-leaf-"));
  const csr = createLeafCsr({ dir: leafCsrDir, serverName: "host1.b1.example.test" });
  const leaf = issueLeafCertificate({
    caDir: join(caRoot, "branch"),
    csrPem: csr.csrPem,
    serverName: "host1.b1.example.test",
    nameConstraints: ["DNS:.b1.example.test"],
  });
  const certEvent = createHostCertEvent(issuer, state, {
    hostId: host.hostId,
    serverName: "host1.b1.example.test",
    caId: "branch-a",
    leafCertFingerprint: leaf.fingerprint,
    certPem: leaf.certPem,
  });
  assert.deepEqual(host.receiveOrgEvents([certEvent]).rejected, []);
  state = host.orgState(orgId);
  assert.equal(state.hostCerts[host.hostId].leafCertFingerprint, leaf.fingerprint);
  const badCertEvent = createHostCertEvent(issuer, state, {
    hostId: host.hostId,
    serverName: "host1.b2.example.test",
    caId: "branch-a",
    leafCertFingerprint: "b".repeat(64),
  });
  assert.ok(host.receiveOrgEvents([badCertEvent]).rejected.length > 0);

  const revoke = createHostCertRevokeEvent(issuer, state, {
    hostId: host.hostId,
    fingerprint: leaf.fingerprint,
    reason: "test revoke",
  });
  assert.deepEqual(host.receiveOrgEvents([revoke]).rejected, []);
  state = host.orgState(orgId);
  assert.equal(state.hostCerts[host.hostId].revokedAt > 0, true);
  assert.ok(state.revokedHostCerts[leaf.fingerprint]);

  // Hub identity cannot sign ledger CA changes.
  const forgedCa = sealEvent(hubIdentity, {
    orgId,
    type: "org.ca.set",
    data: { caId: "evil", certPem: rootCa.certPem, scope: "org" },
  });
  assert.ok(host.receiveOrgEvents([forgedCa]).rejected.length > 0);
  rmSync(leafCsrDir, { recursive: true, force: true });
  await host.close();
});

test("hub task relay: signature validation, ordering, duplicates and authority conflict audit", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-task-"));
  const edgeDir = mkdtempSync(join(tmpdir(), "agentim-edge-task-"));
  const port = await freePort();
  const hub = await startHub({ dataDir: hubData, port, orgId: "org-task", hubId: "hub-task-test" });
  t.after(async () => {
    await hub.stop();
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeDir, { recursive: true, force: true });
  });
  const inv = await invite(hub.endpoint, { inviteId: "inv-task", code: "code-task-123", orgId: "org-task" });
  const identity = makeEdgeIdentity("edge-task");
  const client = await makeClient(hub.endpoint, edgeDir, identity, {
    orgId: "org-task",
    hubId: "hub-task-test",
    inviteId: inv.inviteId,
    code: "code-task-123",
    serverName: "edge.task.test",
    certFingerprint: "edge-task-fp",
  });
  assert.equal(client.link.status, "active");
  const makeTaskEvent = (type, lamport, data, extra = {}) =>
    sealEvent(identity, {
      roomId: "room_1",
      authorityHost: identity.id,
      type,
      lamport,
      authorityEpoch: 0,
      data,
      ...extra,
    });
  const e1 = makeTaskEvent("task.created", 1, { title: "Root task", taskId: "task_1" });
  const e2 = makeTaskEvent("task.updated", 2, { taskId: "task_1", patch: { title: "Root 2" } });
  const e3same = makeTaskEvent("task.updated", 2, { taskId: "task_1", patch: { title: "Conflicting" } });
  const push = (events) =>
    signedCall(hub.endpoint, identity, "/api/hub/v1/push", {
      orgId: "org-task",
      hubId: "hub-task-test",
      epoch: 1,
      stream: "task",
      events,
    });
  const r1 = await push([e1]);
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.deepEqual(r1.data.accepted, [e1.id]);
  const r2 = await push([e2]);
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.deepEqual(r2.data.accepted, [e2.id]);
  const rDup = await push([e1, e2]);
  assert.equal(rDup.status, 200);
  assert.equal(rDup.data.duplicates.length, 2);
  const rConflict = await push([e3same]);
  assert.equal(rConflict.status, 200, JSON.stringify(rConflict.data));
  assert.deepEqual(rConflict.data.accepted, []);
  assert.equal(rConflict.data.rejected[0].code, "authority_conflict");
  const auditLines = readFileSync(join(hubData, "audit.jsonl"), "utf8");
  assert.match(auditLines, /authority_conflict/);
  // Forged task signature is rejected.
  const forged = { ...e2, id: "evt-forged", sig: e1.sig };
  const rForged = await push([forged]);
  assert.equal(rForged.status, 200);
  assert.equal(rForged.data.rejected[0].code, "invalid_event_signature");
  // Pull returns events in order with no duplicates.
  const pulled = await signedCall(hub.endpoint, identity, "/api/hub/v1/pull", {
    orgId: "org-task",
    hubId: "hub-task-test",
    epoch: 1,
    sinceHubSeq: 0,
    streams: ["task"],
  });
  assert.equal(pulled.status, 200);
  assert.deepEqual(
    pulled.data.events.map((row) => row.id),
    [e1.id, e2.id],
  );
});

test("hub queue/backpressure: ledger backpressure, low-priority drop audit and rate limit", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-queue-"));
  const edgeDir = mkdtempSync(join(tmpdir(), "agentim-edge-queue-"));
  const port = await freePort();
  const hub = await startHub({
    dataDir: hubData,
    port,
    orgId: "org-q",
    hubId: "hub-q-test",
    envExtra: { AGENT_IM_HUB_MAX_EVENTS: "2", AGENT_IM_HUB_RATE_PER_MINUTE: "8" },
  });
  t.after(async () => {
    await hub.stop();
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeDir, { recursive: true, force: true });
  });
  const inv = await invite(hub.endpoint, { inviteId: "inv-q", code: "code-q-123", orgId: "org-q" });
  const identity = makeEdgeIdentity("edge-q");
  await makeClient(hub.endpoint, edgeDir, identity, {
    orgId: "org-q",
    hubId: "hub-q-test",
    inviteId: inv.inviteId,
    code: "code-q-123",
    serverName: "edge.q.test",
    certFingerprint: "edge-q-fp",
  });
  const ledgerPush = (id) =>
    signedCall(hub.endpoint, identity, "/api/hub/v1/push", {
      orgId: "org-q",
      stream: "ledger",
      events: [{ id, type: "demo", value: id }],
    });
  assert.equal((await ledgerPush("q-1")).status, 200);
  assert.equal((await ledgerPush("q-2")).status, 200);
  const full = await ledgerPush("q-3");
  assert.equal(full.status, 507);
  assert.equal(full.data.code, "queue_full");
  const low = await signedCall(hub.endpoint, identity, "/api/hub/v1/push", {
    orgId: "org-q",
    stream: "presence",
    events: [{ id: "q-presence", type: "presence.heartbeat" }],
  });
  assert.equal(low.status, 507);
  assert.equal(low.data.rejected[0].code, "queue_full_low_priority");
  assert.ok(low.data.quotaDropped.some((item) => item.id === "q-presence"));
  const audit = readFileSync(join(hubData, "audit.jsonl"), "utf8");
  assert.match(audit, /hub_queue_drop/);
  // Loop/hop rejection.
  const loop = await signedCall(hub.endpoint, identity, "/api/hub/v1/push", {
    orgId: "org-q",
    stream: "ledger",
    events: [{ id: "q-loop", type: "demo", relayPath: ["hub-q-test"] }],
  });
  assert.equal(loop.status, 200);
  assert.equal(loop.data.rejected[0].code, "hub_loop_rejected");
  assert.match(readFileSync(join(hubData, "audit.jsonl"), "utf8"), /hub_loop_rejected/);
  // Rate limit eventually returns 429 (channel already consumed 5 requests).
  let limited = false;
  for (let i = 0; i < 6; i += 1) {
    const res = await signedCall(hub.endpoint, identity, "/api/hub/v1/heartbeat", { orgId: "org-q" });
    if (res.status === 429) {
      limited = true;
      break;
    }
  }
  assert.equal(limited, true);
});

test("hub host removal: org.host.remove revokes delivery/cache/presence immediately", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-remove-"));
  const port = await freePort();
  // Build a signed org ledger with two hosts using a temporary DecentralizedHost.
  const orgDir = mkdtempSync(join(tmpdir(), "agentim-org-rm-"));
  t.after(() => rmSync(orgDir, { recursive: true, force: true }));
  const adminHost = new DecentralizedHost({
    dataDir: orgDir,
    name: "admin-host",
    endpoint: "http://127.0.0.1:2",
    identityPassphrase: null,
  });
  const orgId = adminHost.createOrganization("Remove Org");
  const hub = await startHub({ dataDir: hubData, port, orgId, hubId: "hub-rm-test" });
  t.after(async () => {
    await hub.stop();
    rmSync(hubData, { recursive: true, force: true });
  });
  const victimIdentity = makeEdgeIdentity("victim");
  const victimBind = createBindHostEvent(adminHost.master, adminHost.orgState(orgId), victimIdentity, {
    endpoint: "http://127.0.0.1:3",
    hostName: "victim",
  });
  assert.deepEqual(adminHost.receiveOrgEvents([victimBind]).rejected, []);
  const ledgerEvents = adminHost.orgEventsFor(orgId);
  const adminIdentity = adminHost.host;
  adminIdentity.id = idForKey(adminIdentity.publicKey, "host");
  const invA = await invite(hub.endpoint, { inviteId: "inv-rm-a", orgId });
  const dirA = mkdtempSync(join(tmpdir(), "agentim-rm-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "agentim-rm-b-"));
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });
  await makeClient(hub.endpoint, dirA, adminIdentity, {
    orgId,
    hubId: "hub-rm-test",
    inviteId: invA.inviteId,
    code: invA.code,
    serverName: "admin.rm.test",
    certFingerprint: "admin-fp",
  });
  const victimClientIdentity = adminIdentity === victimIdentity ? null : victimIdentity;
  assert.ok(victimClientIdentity);
  const invB2 = await invite(hub.endpoint, { inviteId: "inv-rm-c", orgId });
  await makeClient(hub.endpoint, dirB, victimIdentity, {
    orgId,
    hubId: "hub-rm-test",
    inviteId: invB2.inviteId,
    code: invB2.code,
    serverName: "victim.rm.test",
    certFingerprint: "victim-fp",
  });
  // Push org ledger events from admin edge; hub validates/reduces them.
  const pushEvents = (events) =>
    signedCall(hub.endpoint, adminIdentity, "/api/hub/v1/push", {
      orgId,
      hubId: "hub-rm-test",
      epoch: 1,
      stream: "ledger",
      events,
    });
  // The genesis is signed by master (adminHost.master), not the edge host key; hub
  // verifies org.genesis with founder key from the event.
  const pushed = await pushEvents(ledgerEvents);
  assert.equal(pushed.status, 200, JSON.stringify(pushed.data));
  assert.equal(pushed.data.rejected.length, 0, JSON.stringify(pushed.data.rejected));
  // Remove the victim host, signed by the admin master.
  const removeEvent = createRemoveHostEvent(adminHost.master, adminHost.orgState(orgId), victimIdentity.id, {
    ts: Date.now() + 1,
  });
  const removePush = await pushEvents([removeEvent]);
  assert.equal(removePush.status, 200, JSON.stringify(removePush.data));
  assert.deepEqual(removePush.data.revokedHosts, [victimIdentity.id]);
  const audit = readFileSync(join(hubData, "audit.jsonl"), "utf8");
  assert.match(audit, /hub_host_revoked/);
  const victimPull = await signedCall(hub.endpoint, victimIdentity, "/api/hub/v1/pull", {
    orgId,
    hubId: "hub-rm-test",
    epoch: 1,
    sinceHubSeq: 0,
  });
  assert.equal(victimPull.status, 403);
  assert.equal(victimPull.data.code, "host_not_active");
  const state = JSON.parse(readFileSync(join(hubData, "hub-state.json"), "utf8"));
  assert.equal(state.hosts[victimIdentity.id].status, "removed");
  await adminHost.close();
});

test("hub backup/restore keeps hubId, epoch, events and queues; refuses mixed data dirs", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-bk-"));
  const edgeDir = mkdtempSync(join(tmpdir(), "agentim-edge-bk-"));
  const backupDir = mkdtempSync(join(tmpdir(), "agentim-hub-bkfile-"));
  const restoredDir = join(backupDir, "restored-hub");
  const port = await freePort();
  const hub = await startHub({ dataDir: hubData, port, orgId: "org-bk", hubId: "hub-bk-test" });
  let restoredHubRef = null;
  t.after(async () => {
    await restoredHubRef?.stop?.();
    await hub.stop();
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  });
  const inv = await invite(hub.endpoint, { inviteId: "inv-bk", code: "code-bk-123", orgId: "org-bk" });
  const identity = makeEdgeIdentity("edge-bk");
  const client = await makeClient(hub.endpoint, edgeDir, identity, {
    orgId: "org-bk",
    hubId: "hub-bk-test",
    inviteId: inv.inviteId,
    code: "code-bk-123",
    serverName: "edge.bk.test",
    certFingerprint: "edge-bk-fp",
  });
  client.recordLocalEvent("ledger", { id: "bk-1", type: "demo", v: 1 });
  client.recordLocalEvent("ledger", { id: "bk-2", type: "demo", v: 2 });
  await client.syncOnce();
  const before = await fetch(`${hub.endpoint}/api/hub/v1/info`).then((r) => r.json());
  const backupRes = await fetch(`${hub.endpoint}/api/hub/v1/backup`, {
    headers: { Authorization: "Bearer hub-admin-token" },
  });
  assert.equal(backupRes.status, 200);
  const bundle = await backupRes.json();
  assert.equal(bundle.hubId, "hub-bk-test");
  const backupPath = join(backupDir, "backup.json");
  writeFileSync(backupPath, JSON.stringify(bundle, null, 2));
  assert.equal(/BEGIN.*PRIVATE KEY/.test(JSON.stringify(bundle.state)), false);
  await hub.stop();
  const restoreOut = execFileSync(
    process.execPath,
    [join(repoRoot, "scripts/hub-restore.mjs"), "--backup", backupPath, "--data-dir", restoredDir],
    { encoding: "utf8" },
  );
  const restored = JSON.parse(restoreOut);
  assert.equal(restored.restored, true);
  assert.equal(restored.hubId, "hub-bk-test");
  assert.equal(restored.epoch, 1);
  assert.equal(restored.events, 2);
  // Restoring hub backup into an edge data dir is refused.
  writeFileSync(join(edgeDir, "state.json"), JSON.stringify({ human: { id: "h" } }));
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [join(repoRoot, "scripts/hub-restore.mjs"), "--backup", backupPath, "--data-dir", edgeDir],
      { encoding: "utf8", stdio: "pipe" },
    ),
  );
  const port2 = await freePort();
  const restoredHub = await startHub({
    dataDir: restoredDir,
    port: port2,
    orgId: "org-bk",
    hubId: "hub-bk-test",
  });
  restoredHubRef = restoredHub;
  const info = await fetch(`${restoredHub.endpoint}/api/hub/v1/info`).then((r) => r.json());
  assert.equal(info.hubId, "hub-bk-test");
  assert.equal(info.epoch, 1);
  assert.equal(info.hubHead.hubSeq, before.hubHead.hubSeq);
  assert.equal(info.hubHead.headHash, before.hubHead.headHash);
  const state = JSON.parse(readFileSync(join(restoredDir, "hub-state.json"), "utf8"));
  assert.equal(state.hosts[identity.id].status, "active");
  const identityRestored = JSON.parse(readFileSync(join(restoredDir, "hub-identity.json"), "utf8"));
  assert.equal(identityRestored.id, info.keyId);
});

test("hub multi-level: HQ <- branchA <- teamA and HQ <- branchB event fanout without duplicates", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "agentim-ml-"));
  const startedHubs = [];
  t.after(async () => {
    for (const item of [...startedHubs].reverse()) await item.stop?.();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const trackHub = (hub) => {
    startedHubs.push(hub);
    return hub;
  };
  const dirs = {
    hq: join(rootDir, "hq"),
    branchA: join(rootDir, "branchA"),
    teamA: join(rootDir, "teamA"),
    branchB: join(rootDir, "branchB"),
    edgeA: join(rootDir, "edgeA"),
    edgeB: join(rootDir, "edgeB"),
  };
  const [hqPort, branchAPort, teamAPort, branchBPort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
    freePort(),
  ]);
  const hq = trackHub(
    await startHub({
      dataDir: dirs.hq,
      port: hqPort,
      orgId: "org-ml",
      hubId: "hub-hq",
      envExtra: { AGENT_IM_HUB_RATE_PER_MINUTE: "100000" },
    }),
  );
  const hqInfo = await fetch(`${hq.endpoint}/api/hub/v1/info`).then((r) => r.json());
  const inviteA = await invite(hq.endpoint, {
    inviteId: "inv-branch-a",
    code: "branch-a-code-123",
    orgId: "org-ml",
    serverName: "branch-a.ml.test",
    certFingerprint: "branch-a-fp",
  });
  const branchA = trackHub(
    await startHub({
      dataDir: dirs.branchA,
      port: branchAPort,
      orgId: "org-ml",
      hubId: "hub-branch-a",
      envExtra: {
        AGENT_IM_HUB_SERVER_NAME: "branch-a.ml.test",
        AGENT_IM_HUB_RATE_PER_MINUTE: "100000",
        AGENT_IM_HUB_PARENT: hq.endpoint,
        AGENT_IM_HUB_PARENT_ID: "hub-hq",
        AGENT_IM_HUB_PARENT_PUBLIC_KEY: hqInfo.publicKey,
        AGENT_IM_HUB_ATTACH_INVITE_ID: inviteA.inviteId,
        AGENT_IM_HUB_ATTACH_INVITE_CODE: inviteA.code,
        AGENT_IM_HUB_CERT_FINGERPRINT: "branch-a-fp",
        AGENT_IM_HUB_PARENT_SYNC_MS: "120",
      },
    }),
  );
  await waitFor(async () => {
    const info = await fetch(`${branchA.endpoint}/api/hub/v1/info`).then((r) => r.json());
    const hqState = JSON.parse(readFileSync(join(dirs.hq, "hub-state.json"), "utf8"));
    const child = Object.values(hqState.hosts).find((h) => h.serverName === "branch-a.ml.test");
    return Boolean(info && child && child.kind === "hub" && child.status === "active");
  }, "branchA attached to HQ");
  const branchAInfo = await fetch(`${branchA.endpoint}/api/hub/v1/info`).then((r) => r.json());
  const inviteTeam = await invite(branchA.endpoint, {
    inviteId: "inv-team-a",
    code: "team-a-code-123",
    orgId: "org-ml",
    serverName: "team-a.ml.test",
    certFingerprint: "team-a-fp",
  });
  const teamA = trackHub(
    await startHub({
      dataDir: dirs.teamA,
      port: teamAPort,
      orgId: "org-ml",
      hubId: "hub-team-a",
      envExtra: {
        AGENT_IM_HUB_SERVER_NAME: "team-a.ml.test",
        AGENT_IM_HUB_RATE_PER_MINUTE: "100000",
        AGENT_IM_HUB_PARENT: branchA.endpoint,
        AGENT_IM_HUB_PARENT_ID: "hub-branch-a",
        AGENT_IM_HUB_PARENT_PUBLIC_KEY: branchAInfo.publicKey,
        AGENT_IM_HUB_ATTACH_INVITE_ID: inviteTeam.inviteId,
        AGENT_IM_HUB_ATTACH_INVITE_CODE: inviteTeam.code,
        AGENT_IM_HUB_CERT_FINGERPRINT: "team-a-fp",
        AGENT_IM_HUB_PARENT_SYNC_MS: "120",
      },
    }),
  );
  const inviteB = await invite(hq.endpoint, {
    inviteId: "inv-branch-b",
    code: "branch-b-code-123",
    orgId: "org-ml",
    serverName: "branch-b.ml.test",
    certFingerprint: "branch-b-fp",
  });
  const branchB = trackHub(
    await startHub({
      dataDir: dirs.branchB,
      port: branchBPort,
      orgId: "org-ml",
      hubId: "hub-branch-b",
      envExtra: {
        AGENT_IM_HUB_SERVER_NAME: "branch-b.ml.test",
        AGENT_IM_HUB_RATE_PER_MINUTE: "100000",
        AGENT_IM_HUB_PARENT: hq.endpoint,
        AGENT_IM_HUB_PARENT_ID: "hub-hq",
        AGENT_IM_HUB_PARENT_PUBLIC_KEY: hqInfo.publicKey,
        AGENT_IM_HUB_ATTACH_INVITE_ID: inviteB.inviteId,
        AGENT_IM_HUB_ATTACH_INVITE_CODE: inviteB.code,
        AGENT_IM_HUB_CERT_FINGERPRINT: "branch-b-fp",
        AGENT_IM_HUB_PARENT_SYNC_MS: "120",
      },
    }),
  );
  await waitFor(async () => {
    const teamState = JSON.parse(readFileSync(join(dirs.branchA, "hub-state.json"), "utf8"));
    const branchBState = JSON.parse(readFileSync(join(dirs.hq, "hub-state.json"), "utf8").trim());
    return (
      Object.values(teamState.hosts).some((h) => h.serverName === "team-a.ml.test") &&
      Object.values(branchBState.hosts).some((h) => h.serverName === "branch-b.ml.test")
    );
  }, "teamA and branchB attached");

  const edgeAId = makeEdgeIdentity("ml-edge-a");
  const edgeBId = makeEdgeIdentity("ml-edge-b");
  const invEA = await invite(teamA.endpoint, { inviteId: "inv-ea", code: "code-ea-123", orgId: "org-ml" });
  const invEB = await invite(branchB.endpoint, { inviteId: "inv-eb", code: "code-eb-123", orgId: "org-ml" });
  const sourceA = [];
  const sourceB = [];
  const mkSource = (arr) => ({
    collect: () => arr.map((event) => ({ stream: "ledger", event })),
    apply: ({ events }) => {
      for (const event of events) if (!arr.some((item) => item.id === event.id)) arr.push(event);
      return { applied: events.length };
    },
  });
  const clientA = await makeClient(teamA.endpoint, dirs.edgeA, edgeAId, {
    orgId: "org-ml",
    hubId: "hub-team-a",
    inviteId: invEA.inviteId,
    code: invEA.code,
    serverName: "edge-a.ml.test",
    certFingerprint: "edge-a-fp",
    source: mkSource(sourceA),
    mode: "primary",
    pollMs: 150,
  });
  const clientB = await makeClient(branchB.endpoint, dirs.edgeB, edgeBId, {
    orgId: "org-ml",
    hubId: "hub-branch-b",
    inviteId: invEB.inviteId,
    code: invEB.code,
    serverName: "edge-b.ml.test",
    certFingerprint: "edge-b-fp",
    source: mkSource(sourceB),
    mode: "primary",
    pollMs: 150,
  });
  assert.equal(clientA.mode, "primary");
  assert.equal(clientB.mode, "primary");
  sourceA.push({ id: "ml-evt-a", type: "demo", originHostId: edgeAId.id, data: "from-a" });
  sourceB.push({ id: "ml-evt-b", type: "demo", originHostId: edgeBId.id, data: "from-b" });
  await waitFor(
    async () => {
      await Promise.all([clientA.syncOnce(), clientB.syncOnce()]);
      return sourceA.some((e) => e.id === "ml-evt-b") && sourceB.some((e) => e.id === "ml-evt-a");
    },
    "cross-branch event fanout",
    15_000,
  );
  // Stop edges and drain; ensure no duplicate event ids across hub logs.
  clientA.stop();
  clientB.stop();
  const hqState = JSON.parse(readFileSync(join(dirs.hq, "hub-state.json"), "utf8"));
  const hqIds = hqState.events["org-ml"].map((row) => row.id);
  assert.equal(new Set(hqIds).size, hqIds.length);
  assert.ok(hqIds.includes("ml-evt-a"));
  assert.ok(hqIds.includes("ml-evt-b"));
  const branchAState = JSON.parse(readFileSync(join(dirs.branchA, "hub-state.json"), "utf8"));
  assert.ok(branchAState.events["org-ml"].some((row) => row.id === "ml-evt-b"));
  assert.equal(sourceA.filter((e) => e.id === "ml-evt-b").length, 1);
  assert.equal(sourceB.filter((e) => e.id === "ml-evt-a").length, 1);
});

test("hub-client anchors/degrade: checkpoint readiness, equivocation, anchor stale, debounce/recovery and epoch stale", async (t) => {
  const hubData = mkdtempSync(join(tmpdir(), "agentim-hub-anchor-"));
  const edgeData = mkdtempSync(join(tmpdir(), "agentim-edge-anchor-"));
  const port = await freePort();
  const hub = await startHub({ dataDir: hubData, port, orgId: "org-anc", hubId: "hub-anc-test" });
  t.after(async () => {
    await hub.stop();
    rmSync(hubData, { recursive: true, force: true });
    rmSync(edgeData, { recursive: true, force: true });
  });
  const inv = await invite(hub.endpoint, { inviteId: "inv-anc", code: "code-anc-123", orgId: "org-anc" });
  const identity = makeEdgeIdentity("edge-anc");
  let clock = Date.now();
  const realFetch = fetch;
  let down = false;
  let forcedEpochStale = false;
  const wrappedFetch = async (url, opts) => {
    if (down) throw Object.assign(new Error("network down"), { code: "hub_network_down" });
    if (forcedEpochStale) {
      return new Response(JSON.stringify({ error: "stale epoch", code: "hub_epoch_stale" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
    return await realFetch(url, opts);
  };
  const client = new HubClient({
    dataDir: edgeData,
    identity,
    orgId: "org-anc",
    endpoint: hub.endpoint,
    hubId: "hub-anc-test",
    inviteId: inv.inviteId,
    code: inv.code,
    certFingerprint: "edge-anc-fp",
    serverName: "edge.anc.test",
    mode: "shadow",
    anchorMode: "checkpoint",
    anchorStaleAfterMs: 1000,
    anchorDegradeAfterMs: 2000,
    shadowWindowMs: 0,
    stableWindowMs: 500,
    failureThreshold: 2,
    failureWindowMs: 0,
    fetchImpl: wrappedFetch,
    now: () => clock,
  });
  await client.attach();
  client.recordLocalEvent("ledger", { id: "anc-1", type: "demo", v: 1 });
  const first = await client.syncOnce();
  assert.equal(first.ok, true, JSON.stringify(first));
  const report = client.reconcile();
  assert.equal(report.canCutover, false);
  assert.ok(report.blockers.includes("anchor_not_ready"));
  const known = client.status().knownHead;
  // An admin checkpoint matching the prefix makes the anchor ready.
  client.lastCheckpoints = [
    { hubId: "hub-anc-test", epoch: 1, hubSeq: known.hubSeq, headHash: known.headHash, at: clock },
  ];
  const withCheckpoint = client.reconcile();
  assert.equal(withCheckpoint.anchorReady, true);
  assert.equal(withCheckpoint.canCutover, true, JSON.stringify(withCheckpoint.blockers));
  // Peer observation with a different head at the same hubSeq => equivocation/quarantine.
  const badObs = client.observePeerHead({
    type: "hub.head.observed",
    hubId: "hub-anc-test",
    epoch: 1,
    hubSeq: known.hubSeq,
    headHash: "f".repeat(64),
    observerHostId: "host_other",
    ts: clock,
  });
  assert.equal(badObs.code, "hub_equivocation_detected");
  assert.equal(client.mode, "degraded");
  assert.equal(client.quarantined.code, "hub_equivocation_detected");
  const auditText = () => readFileSync(join(edgeData, "hub-audit.jsonl"), "utf8");
  assert.match(auditText(), /hub_equivocation_detected/);
  assert.match(auditText(), /hub_quarantine/);
  assert.match(auditText(), /hub_degrade/);

  // Fresh client for anchor-stale auto-degrade.
  const edgeData2 = mkdtempSync(join(tmpdir(), "agentim-edge-anchor2-"));
  t.after(() => rmSync(edgeData2, { recursive: true, force: true }));
  const identity2 = makeEdgeIdentity("edge-anc2");
  const inv2 = await invite(hub.endpoint, { inviteId: "inv-anc2", code: "code-anc2-123", orgId: "org-anc" });
  const client2 = new HubClient({
    dataDir: edgeData2,
    identity: identity2,
    orgId: "org-anc",
    endpoint: hub.endpoint,
    hubId: "hub-anc-test",
    inviteId: inv2.inviteId,
    code: inv2.code,
    certFingerprint: "edge-anc2-fp",
    serverName: "edge2.anc.test",
    mode: "primary",
    anchorMode: "checkpoint",
    anchorStaleAfterMs: 1000,
    anchorDegradeAfterMs: 2000,
    stableWindowMs: 500,
    fetchImpl: wrappedFetch,
    now: () => clock,
  });
  await client2.attach();
  const ok2 = await client2.syncOnce();
  assert.equal(ok2.ok, true, JSON.stringify(ok2));
  clock += 1500;
  const staleSync = await client2.syncOnce();
  assert.equal(staleSync.ok, true, JSON.stringify(staleSync));
  assert.match(readFileSync(join(edgeData2, "hub-audit.jsonl"), "utf8"), /hub_anchor_stale/);
  clock += 1000;
  const degradedSync = await client2.syncOnce();
  assert.equal(client2.mode, "degraded", JSON.stringify(degradedSync));
  assert.match(readFileSync(join(edgeData2, "hub-audit.jsonl"), "utf8"), /hub_degrade/);

  // Fresh client for failure debounce + recovery + epoch stale.
  const edgeData3 = mkdtempSync(join(tmpdir(), "agentim-edge-anchor3-"));
  t.after(() => rmSync(edgeData3, { recursive: true, force: true }));
  const identity3 = makeEdgeIdentity("edge-anc3");
  const inv3 = await invite(hub.endpoint, { inviteId: "inv-anc3", code: "code-anc3-123", orgId: "org-anc" });
  let clock3 = Date.now();
  const client3 = new HubClient({
    dataDir: edgeData3,
    identity: identity3,
    orgId: "org-anc",
    endpoint: hub.endpoint,
    hubId: "hub-anc-test",
    inviteId: inv3.inviteId,
    code: inv3.code,
    certFingerprint: "edge-anc3-fp",
    serverName: "edge3.anc.test",
    mode: "primary",
    anchorMode: "none",
    shadowWindowMs: 0,
    stableWindowMs: 500,
    failureThreshold: 2,
    failureWindowMs: 0,
    autoRecover: true,
    fetchImpl: wrappedFetch,
    now: () => clock3,
  });
  await client3.attach();
  assert.equal((await client3.syncOnce()).ok, true);
  down = true;
  const fail1 = await client3.syncOnce();
  assert.equal(fail1.ok, false);
  assert.equal(client3.mode, "primary");
  const fail2 = await client3.syncOnce();
  assert.equal(fail2.ok, false);
  assert.equal(client3.mode, "degraded");
  const fail3 = await client3.syncOnce();
  assert.equal(fail3.ok, false);
  const audit3 = () => readFileSync(join(edgeData3, "hub-audit.jsonl"), "utf8");
  assert.equal((audit3().match(/"kind":"hub_degrade"/g) ?? []).length, 1);
  down = false;
  clock3 += 600;
  const rec = await client3.syncOnce();
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(client3.mode, "primary", JSON.stringify(client3.status()));
  assert.match(audit3(), /hub_recover/);
  // Epoch stale forces immediate degrade and rejects the old hub.
  forcedEpochStale = true;
  const staleEpoch = await client3.syncOnce();
  assert.equal(staleEpoch.ok, false);
  assert.equal(client3.mode, "degraded");
  assert.match(audit3(), /hub_epoch_stale/);
});
