// Isolated synthetic hub load test (T-HUB-12).
//
// Usage:
//   node scripts/hub-loadtest.mjs [--edges 5] [--events 100] [--out-json report.json] [--out-md report.md]
//
// Starts a temporary hub + synthetic signed edges on random loopback ports,
// pushes/pulls synthetic events, measures p50/p95/p99 latency, memory, disk
// and queue depth, then cleans up. Never touches 8790/8791/18991 or real data.

import { mkdtempSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { runHubServer } from "../app/hub-server.mjs";
import { HubClient } from "../app/hub-client.mjs";
import { createIdentity, idForKey } from "../engine/src/decentralized/crypto.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index] * 100) / 100;
}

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

async function waitFor(fn, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for ${label}`);
}

export async function runHubLoadtest({
  edges = 5,
  events = 100,
  orgId = "org-loadtest",
  hubId = "hub-loadtest",
} = {}) {
  const edgeCount = Math.max(1, Number(edges) || 5);
  const eventCount = Math.max(1, Number(events) || 100);
  const root = mkdtempSync(join(tmpdir(), "agentim-hub-load-"));
  const hubData = join(root, "hub");
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const adminToken = "loadtest-admin-token";
  const controller = new AbortController();
  let listening;
  const listeningPromise = new Promise((resolve) => {
    listening = resolve;
  });
  const hubDone = runHubServer({
    port,
    hostName: "127.0.0.1",
    dataDir: hubData,
    log: () => {},
    stopSignal: controller.signal,
    onListening: () => listening(),
    env: {
      AGENT_IM_ROLE: "hub",
      AGENT_IM_HUB_ID: hubId,
      AGENT_IM_ORG_ID: orgId,
      AGENT_IM_HUB_EPOCH: "1",
      AGENT_IM_HUB_SERVER_NAME: "hub.loadtest.test",
      AGENT_IM_HUB_ENDPOINT: endpoint,
      AGENT_IM_HUB_CERT_FINGERPRINT: "aabbccdd",
      AGENT_IM_HUB_ADMIN_TOKEN: adminToken,
      AGENT_IM_HUB_MAX_EVENTS: String(Math.max(20_000, edgeCount * eventCount * 2)),
      AGENT_IM_HUB_RATE_PER_MINUTE: "100000",
    },
  });
  try {
    await listeningPromise;
    await waitFor(async () => {
      try {
        return (await fetch(`${endpoint}/api/health`)).ok;
      } catch {
        return false;
      }
    }, "hub ready");
    const clients = [];
    const latencies = [];
    for (let i = 0; i < edgeCount; i += 1) {
      const inviteId = `inv-load-${i}`;
      const code = `load-code-${i}-abcdef`;
      const serverName = `edge-${i}.loadtest.test`;
      const certFingerprint = `edge-fp-load-${i}`;
      const res = await fetch(`${endpoint}/api/hub/v1/invite`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ orgId, inviteId, code, certFingerprint, serverName, ttlMs: 120_000 }),
      });
      if (!res.ok) throw new Error(`invite failed: ${res.status}`);
      const identity = createIdentity("host", { name: `load-edge-${i}` });
      identity.id = idForKey(identity.publicKey, "host");
      const sourceEvents = [];
      const source = {
        collect() {
          return sourceEvents.map((event) => ({ stream: "ledger", event }));
        },
        apply({ stream, events: incoming }) {
          for (const event of incoming) {
            if (!sourceEvents.some((item) => item.id === event.id)) sourceEvents.push(event);
          }
          void stream;
          return { applied: incoming.length };
        },
      };
      const client = new HubClient({
        dataDir: join(root, `edge-${i}`),
        identity,
        orgId,
        endpoint,
        hubId,
        inviteId,
        code,
        certFingerprint,
        serverName,
        mode: "primary",
        anchorMode: "none",
        shadowWindowMs: 0,
        source,
      });
      const attached = await client.attach();
      attached.link.mode = "primary";
      client.link.mode = "primary";
      for (let n = 0; n < eventCount; n += 1) {
        sourceEvents.push({
          id: `load-${i}-${n}`,
          type: "demo",
          orgId,
          seq: n,
          originHostId: identity.id,
          data: { n, text: "x".repeat(64) },
        });
      }
      clients.push(client);
    }
    // Push phase: measure per-edge sync (push outgoing + pull).
    const pushStarted = performance.now();
    for (const client of clients) {
      const t0 = performance.now();
      const result = await client.syncOnce({ apply: false });
      const dt = performance.now() - t0;
      latencies.push(dt);
      if (!result.ok) throw new Error(`edge push failed: ${result.error}`);
    }
    const pushMs = performance.now() - pushStarted;
    // Pull phase: each edge pulls increments from other edges.
    const pullStarted = performance.now();
    for (const client of clients) {
      for (let round = 0; round < 4; round += 1) {
        const t0 = performance.now();
        const result = await client.syncOnce({ apply: false });
        latencies.push(performance.now() - t0);
        if (!result.ok) throw new Error(`edge pull failed: ${result.error}`);
      }
    }
    const pullMs = performance.now() - pullStarted;
    const info = await fetch(`${endpoint}/api/hub/v1/info`).then((r) => r.json());
    const heap = process.memoryUsage();
    let diskBytes = 0;
    try {
      diskBytes = statSync(join(hubData, "hub-state.json")).size;
    } catch {
      diskBytes = 0;
    }
    return {
      generatedAt: new Date().toISOString(),
      hubId,
      orgId,
      edges: edgeCount,
      eventsPerEdge: eventCount,
      totalEvents: info.hubHead?.hubSeq ?? null,
      metrics: {
        pushMs: Math.round(pushMs * 100) / 100,
        pullMs: Math.round(pullMs * 100) / 100,
        latencyMs: {
          p50: percentile(latencies, 50),
          p95: percentile(latencies, 95),
          p99: percentile(latencies, 99),
          max: Math.round(Math.max(...latencies) * 100) / 100,
          samples: latencies.length,
        },
        memoryRssMb: Math.round((heap.rss / 1024 / 1024) * 10) / 10,
        heapUsedMb: Math.round((heap.heapUsed / 1024 / 1024) * 10) / 10,
        hubStateBytes: diskBytes,
        queueDepth: clients.map((client) => ({ outbox: client.outbox.length })),
      },
      redaction: { payloadNotIncluded: true },
    };
  } finally {
    controller.abort();
    await hubDone.catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

export function loadtestMarkdown(report) {
  return [
    "# Matrix Hub Synthetic Load Test",
    "",
    `- generatedAt: ${report.generatedAt}`,
    `- hubId: ${report.hubId}`,
    `- edges: ${report.edges}, events/edge: ${report.eventsPerEdge}, total events: ${report.totalEvents}`,
    "",
    "| metric | value |",
    "| --- | --- |",
    `| push total ms | ${report.metrics.pushMs} |`,
    `| pull total ms | ${report.metrics.pullMs} |`,
    `| latency p50 ms | ${report.metrics.latencyMs.p50} |`,
    `| latency p95 ms | ${report.metrics.latencyMs.p95} |`,
    `| latency p99 ms | ${report.metrics.latencyMs.p99} |`,
    `| RSS MB | ${report.metrics.memoryRssMb} |`,
    `| hub state bytes | ${report.metrics.hubStateBytes} |`,
    "",
    "Synthetic data only; no message payloads or secrets are included in this report.",
    "",
  ].join("\n");
}

const isMain =
  process.argv[1] &&
  new URL(import.meta.url).pathname.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());
if (isMain) {
  const edges = Number(arg("edges") ?? 5);
  const events = Number(arg("events") ?? 100);
  const report = await runHubLoadtest({ edges, events });
  const outJson = arg("out-json");
  const outMd = arg("out-md");
  if (outJson && outJson !== true) writeFileSync(String(outJson), JSON.stringify(report, null, 2) + "\n");
  if (outMd && outMd !== true) writeFileSync(String(outMd), loadtestMarkdown(report));
  console.log(JSON.stringify(report, null, 2));
}
