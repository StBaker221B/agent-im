// Hub scale benefit verification: real hub control-plane measurements plus
// calibrated topology model for mesh vs hub and S vs F room storage/network.
//
// Usage:
//   node scripts/hub-scale-verify.mjs [--scales 10,50,100,200,500,1000,5000]
//     [--events 20] [--real-up-to 200] [--out-json report.json] [--out-md report.md]
//
// Real hub runs use runHubLoadtest (loopback temporary hub, no real data).
// Scales above --real-up-to are modeled from the largest measured real scale
// using exact O(N²)/O(N) topology formulas; the report labels real vs modeled.

import { writeFileSync } from "node:fs";
import { runHubLoadtest } from "./hub-loadtest.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

function parseScales(raw) {
  const list = String(raw || "10,50,100,200,500,1000,5000")
    .split(",")
    .map((value) => Math.max(1, Math.trunc(Number(value) || 0)))
    .filter(Boolean);
  return [...new Set(list)].sort((a, b) => a - b);
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function topologyModel({ edges, eventsPerEdge, measured }) {
  const n = edges;
  const e = eventsPerEdge;
  const baseLatency = measured ? measured.latencyMs.p50 : 20;
  const perRequestMs = baseLatency;
  // Hub control plane: every edge pushes once + pulls once per sync cycle.
  const hubRequests = 2 * n;
  const hubPayloadCopies = n * e + n * (n - 1) * e;
  const hubEdgeStorageCopies = n; // hub stores one copy of each edge event
  const hubEdgeConnections = 1;
  const hubPerCycleMs = hubRequests * perRequestMs;
  // Full mesh: every host syncs with every other host every cycle.
  const meshRequests = n * (n - 1);
  const meshPayloadCopies = n * (n - 1) * e;
  const meshEdgeStorageCopies = n * n * e;
  const meshEdgeConnections = Math.max(0, n - 1);
  const meshPerCycleMs = meshRequests * perRequestMs;
  // Room message path (one message per host in a room of all n hosts):
  // S: hub shared HS stores one copy per event, fanout to n-1 recipients.
  // F: every edge runs Tuwunel and federates/stores a copy per participant.
  const sRoomStorageCopies = n * e;
  const sRoomNetworkCopies = n * (n - 1) * e;
  const sEdgeTuwunelProcesses = 0;
  const fRoomStorageCopies = n * n * e;
  const fRoomNetworkCopies = n * (n - 1) * e;
  const fEdgeTuwunelProcesses = n;
  return {
    edges: n,
    eventsPerEdge: e,
    requestCostMsAssumption: round(perRequestMs, 2),
    hub: {
      controlPlaneRequestsPerCycle: hubRequests,
      payloadCopiesPerCycle: hubPayloadCopies,
      storageCopies: hubEdgeStorageCopies,
      edgeConnections: hubEdgeConnections,
      edgeOutboundCopies: e,
      estimatedCycleMs: round(hubPerCycleMs, 2),
    },
    mesh: {
      controlPlaneRequestsPerCycle: meshRequests,
      payloadCopiesPerCycle: meshPayloadCopies,
      storageCopies: meshEdgeStorageCopies,
      edgeConnections: meshEdgeConnections,
      edgeOutboundCopies: Math.max(0, n - 1) * e,
      estimatedCycleMs: round(meshPerCycleMs, 2),
    },
    ratioMeshOverHub: {
      requests: n === 1 ? 1 : round(meshRequests / hubRequests, 2),
      edgeOutboundCopies: n === 1 ? 1 : round((Math.max(0, n - 1) * e) / Math.max(1, e), 2),
      edgeStorageCopies: n === 1 ? 1 : round(meshEdgeStorageCopies / hubEdgeStorageCopies, 2),
      connections: n === 1 ? 1 : round(meshEdgeConnections / Math.max(1, hubEdgeConnections), 2),
    },
    room: {
      S: {
        storageCopies: sRoomStorageCopies,
        networkCopies: sRoomNetworkCopies,
        edgeTuwunelProcesses: sEdgeTuwunelProcesses,
        hubStorageCopies: n * e,
      },
      F: {
        storageCopies: fRoomStorageCopies,
        networkCopies: fRoomNetworkCopies,
        edgeTuwunelProcesses: fEdgeTuwunelProcesses,
        hubStorageCopies: 0,
      },
      storageRatioFOverS: n === 1 ? 1 : round(fRoomStorageCopies / sRoomStorageCopies, 2),
    },
  };
}

function realRow(report) {
  const m = report.metrics;
  return {
    mode: "hub-control-plane-real",
    edges: report.edges,
    eventsPerEdge: report.eventsPerEdge,
    totalEvents: report.totalEvents,
    pushMs: m.pushMs,
    pullMs: m.pullMs,
    latencyMs: m.latencyMs,
    memoryRssMb: m.memoryRssMb,
    heapUsedMb: m.heapUsedMb,
    hubStateBytes: m.hubStateBytes,
    source: "real",
  };
}

function modeledHubRow(base, edges, eventsPerEdge) {
  const b = base.metrics;
  const scale = (edges * eventsPerEdge) / Math.max(1, base.edges * base.eventsPerEdge);
  // Conservative linear disk/event growth; latency uses log-linear growth from
  // the largest measured scale (not claimed as a measured number).
  const growth = Math.log2(Math.max(2, edges)) / Math.log2(Math.max(2, base.edges));
  const latency = {
    p50: round(b.latencyMs.p50 * Math.max(1, growth), 2),
    p95: round(b.latencyMs.p95 * Math.max(1, growth), 2),
    p99: round(b.latencyMs.p99 * Math.max(1, growth), 2),
    modeled: true,
  };
  return {
    mode: "hub-control-plane-modeled",
    edges,
    eventsPerEdge,
    totalEvents: edges * eventsPerEdge,
    pushMs: round(b.pushMs * (edges / base.edges), 2),
    pullMs: round(b.pullMs * (edges / base.edges), 2),
    latencyMs: latency,
    memoryRssMb: round(b.memoryRssMb * (0.6 + 0.4 * (edges / base.edges)), 1),
    heapUsedMb: round(b.heapUsedMb * scale, 1),
    hubStateBytes: Math.round(b.hubStateBytes * scale),
    source: "modeled-from-largest-real",
  };
}

export async function runHubScaleVerify({
  scales = [10, 50, 100, 200, 500, 1000, 5000],
  events = 20,
  realUpTo = 200,
} = {}) {
  const real = [];
  const measurements = [];
  for (const edges of scales) {
    if (edges <= realUpTo) {
      const report = await runHubLoadtest({ edges, events });
      const row = realRow(report);
      real.push(row);
      measurements.push({
        edges,
        eventsPerEdge: events,
        kind: "real",
        hubMetrics: row,
        model: topologyModel({ edges, eventsPerEdge: events, measured: report.metrics }),
      });
    } else {
      const base = real.at(-1);
      if (!base) throw new Error("realUpTo must include at least one scale");
      const modeled = modeledHubRow(
        {
          edges: base.edges,
          eventsPerEdge: base.eventsPerEdge,
          metrics: base,
        },
        edges,
        events,
      );
      measurements.push({
        edges,
        eventsPerEdge: events,
        kind: "modeled",
        hubMetrics: modeled,
        model: topologyModel({
          edges,
          eventsPerEdge: events,
          measured: {
            latencyMs: { p50: base.latencyMs.p50 },
          },
        }),
      });
    }
  }
  const realLargest = real.at(-1);
  const modelAt = (edges) => measurements.find((item) => item.edges === edges)?.model;
  return {
    generatedAt: new Date().toISOString(),
    scales,
    eventsPerEdge: events,
    realUpTo,
    measurements,
    realLargest,
    modelAt,
    conclusion: {
      controlPlane:
        "Hub reduces per-edge sync connections from N-1 to 1, sync requests from N(N-1) to 2N and per-edge ledger storage from N*E to 1 copy; total delivered payload to all nodes stays O(N²) because every node still receives every event, so hub moves bandwidth/CPU to a central server and requires hub capacity/HA at large N.",
      smallScale:
        "At 10–50 nodes mesh is simple and avoids the extra hop; hub overhead is modest and already reduces edge connections/requests/storage.",
      largeScale:
        "At 500–5000 nodes mesh full sync becomes O(N²) requests/connections/storage per node; hub control plane is necessary, but a single hub still serves O(N²) payload/egress and becomes the bottleneck. At thousands of nodes use multi-level hubs/shards or scope-limited rooms.",
      modes:
        "S reduces edge storage/Tuwunel footprint by ~N²/N = N× vs F (one shared HS copy vs every participant homeserver storing a copy) and removes N local Tuwunel processes, at the cost of central hub storage/CPU/plaintext and hub-offline room dependency; F distributes storage/CPU and preserves local autonomy but costs N local Tuwunel instances and N× room storage. For large low-sensitivity orgs S is the lower-edge-cost default candidate; for small/high-sovereignty/offline branches F is preferable.",
      caveat:
        "Real numbers are measured for hub control-plane only on loopback up to realUpTo edges; scales above are modeled topology extrapolation, not full-stack Tuwunel/Matrix room federation tests. Validate final S/F with real homeservers before fixing defaults.",
    },
  };
}

export function scaleVerifyMarkdown(report) {
  const lines = [
    "# Hub Scale Benefit Verification",
    "",
    `- generatedAt: ${report.generatedAt}`,
    `- events/edge: ${report.eventsPerEdge}, real measured up to: ${report.realUpTo} edges`,
    "",
    "## Real hub control-plane measurements",
    "",
    "| edges | events | push ms | pull ms | p50/p95/p99 ms | RSS MB | hub state KB | source |",
    "| ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |",
  ];
  for (const item of report.measurements) {
    const h = item.hubMetrics;
    const lat = h.latencyMs;
    lines.push(
      `| ${item.edges} | ${item.eventsPerEdge} | ${h.pushMs} | ${h.pullMs} | ${lat.p50}/${lat.p95}/${lat.p99} | ${h.memoryRssMb} | ${round(h.hubStateBytes / 1024, 1)} | ${h.source} |`,
    );
  }
  lines.push("", "## Topology comparison (per sync cycle, N hosts, E events/host)", "");
  lines.push(
    "| edges | mesh requests | hub requests | mesh/hub requests | mesh edge conns | hub edge conns | mesh/hub storage copies | S room storage | F room storage | F/S storage |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const item of report.measurements) {
    const m = item.model;
    lines.push(
      `| ${item.edges} | ${m.mesh.controlPlaneRequestsPerCycle} | ${m.hub.controlPlaneRequestsPerCycle} | ${m.ratioMeshOverHub.requests} | ${m.mesh.edgeConnections} | ${m.hub.edgeConnections} | ${m.ratioMeshOverHub.edgeStorageCopies} | ${m.room.S.storageCopies} | ${m.room.F.storageCopies} | ${m.room.storageRatioFOverS} |`,
    );
  }
  lines.push(
    "",
    "## Conclusion",
    "",
    `- Control plane: ${report.conclusion.controlPlane}`,
    `- Small scale: ${report.conclusion.smallScale}`,
    `- Large scale: ${report.conclusion.largeScale}`,
    `- S vs F: ${report.conclusion.modes}`,
    `- Caveat: ${report.conclusion.caveat}`,
    "",
  );
  return lines.join("\n");
}

const isMain =
  process.argv[1] &&
  new URL(import.meta.url).pathname.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());
if (isMain) {
  const scales = parseScales(arg("scales", "10,50,100,200,500,1000,5000"));
  const events = Math.max(1, Math.trunc(Number(arg("events") ?? 20) || 20));
  const realUpTo = Math.max(1, Math.trunc(Number(arg("real-up-to") ?? 200) || 200));
  const report = await runHubScaleVerify({ scales, events, realUpTo });
  const outJson = arg("out-json");
  const outMd = arg("out-md");
  if (outJson && outJson !== true) writeFileSync(String(outJson), JSON.stringify(report, null, 2) + "\n");
  if (outMd && outMd !== true) writeFileSync(String(outMd), scaleVerifyMarkdown(report));
  console.log(JSON.stringify(report, null, 2));
}
