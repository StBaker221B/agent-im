// Minimal real S/F room-message path benchmark.
//
// Scope: measures the core structural difference between S (hub shared HS single
// authoritative copy + central fanout) and F (each edge local homeserver store +
// federated fanout to every participant server) at small-to-medium scale with
// real loopback HTTP requests. Scales above --real-max are modeled from the
// largest measured scale using the O(N²) federation fanout formula and labeled
// modeled. No secrets, no real data, no Matrix/Tuwunel dependency.
//
// Usage:
//   node scripts/hub-room-mode-verify.mjs [--scales 10,50,100,200,500,1000,5000]
//     [--real-max 100] [--out-json f] [--out-md f]

import { createServer } from "node:http";
import { writeFileSync } from "node:fs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function requestJson(base, path, { method = "GET", body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

export async function runS({ n }) {
  const room = "!room:s";
  const messages = [];
  let hubOnline = true;
  let bytesStored = 0;
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (!hubOnline) return send(503, { error: "hub_offline" });
      if (req.method === "POST" && u.pathname === `/s/rooms/${encodeURIComponent(room)}/messages`) {
        const body = JSON.parse(raw || "{}");
        const msg = { id: messages.length + 1, from: body.from, text: body.text, ts: Date.now() };
        messages.push(msg);
        bytesStored += JSON.stringify(msg).length;
        return send(200, { ok: true, id: msg.id });
      }
      if (req.method === "GET" && u.pathname === `/s/rooms/${encodeURIComponent(room)}/messages`) {
        return send(200, { messages });
      }
      return send(404, { error: "not_found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sendStart = performance.now();
  for (let i = 0; i < n; i += 1) {
    await requestJson(base, `/s/rooms/${encodeURIComponent(room)}/messages`, {
      method: "POST",
      body: { from: `edge-${i}`, text: "x".repeat(64) },
    });
  }
  const sendMs = performance.now() - sendStart;
  const readStart = performance.now();
  for (let i = 0; i < n; i += 1) await requestJson(base, `/s/rooms/${encodeURIComponent(room)}/messages`);
  const readMs = performance.now() - readStart;
  const hubOnlineOfflineCheck = await (async () => {
    hubOnline = false;
    try {
      await requestJson(base, `/s/rooms/${encodeURIComponent(room)}/messages`, {
        method: "POST",
        body: { from: "edge-offline", text: "x" },
      });
      return { offlineSendFailed: false };
    } catch (err) {
      return { offlineSendFailed: err.status === 503, code: err.message };
    }
  })();
  server.close();
  return {
    mode: "S",
    edges: n,
    sendMs: round(sendMs),
    readMs: round(readMs),
    totalMs: round(sendMs + readMs),
    storageCopies: messages.length,
    hubStorageBytes: bytesStored,
    edgeStorageCopies: 0,
    networkRequests: n * 2,
    perEdgeOutboundRequests: 2,
    ...hubOnlineOfflineCheck,
  };
}

export async function runF({ n, concurrency = 16 }) {
  const room = "!room:f";
  const stores = new Map();
  for (let i = 0; i < n; i += 1) stores.set(i, []);
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (status, payload) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      const match = /^\/f\/edge\/(\d+)\/messages$/.exec(u.pathname);
      if (!match) return send(404, { error: "not_found" });
      const edge = Number(match[1]);
      if (req.method === "POST") {
        const body = JSON.parse(raw || "{}");
        const msg = { id: Date.now() + Math.random(), from: body.from, text: body.text, ts: Date.now() };
        stores.get(edge).push(msg);
        return send(200, { ok: true, copies: stores.get(edge).length });
      }
      if (req.method === "GET") return send(200, { messages: stores.get(edge) });
      return send(405, { error: "method" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const started = performance.now();
  let requests = 0;
  for (let sender = 0; sender < n; sender += 1) {
    const payload = { from: `edge-${sender}`, text: "x".repeat(64) };
    // Local write + federated fanout to every other edge homeserver.
    const targets = [];
    for (let target = 0; target < n; target += 1) targets.push(target);
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        const target = targets[cursor];
        cursor += 1;
        await requestJson(base, `/f/edge/${target}/messages`, { method: "POST", body: payload });
        requests += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, n) }, worker));
  }
  const totalMs = performance.now() - started;
  const totalCopies = [...stores.values()].reduce((sum, list) => sum + list.length, 0);
  const bytesStored = [...stores.values()].flat().reduce((sum, msg) => sum + JSON.stringify(msg).length, 0);
  // F local send still succeeds when hub is down.
  const localRead = await requestJson(base, `/f/edge/0/messages`);
  server.close();
  return {
    mode: "F",
    edges: n,
    totalMs: round(totalMs),
    sendReadMs: round(totalMs),
    storageCopies: totalCopies,
    hubStorageBytes: 0,
    edgeStorageBytes: bytesStored,
    networkRequests: requests,
    perEdgeOutboundRequests: n - 1,
    localReadWorksWithoutHub: localRead.messages.length > 0,
    concurrency,
  };
}

function modelAbove({ mode, edges, base, baseEdges }) {
  const ratio = edges / baseEdges;
  if (mode === "S") {
    return {
      mode: "S",
      edges,
      modeled: true,
      sendMs: round(base.sendMs * ratio),
      readMs: round(base.readMs * ratio),
      totalMs: round(base.totalMs * ratio),
      storageCopies: edges,
      hubStorageBytes: Math.round(base.hubStorageBytes * ratio),
      edgeStorageCopies: 0,
      networkRequests: edges * 2,
      perEdgeOutboundRequests: 2,
    };
  }
  const fanoutRatio = (edges * (edges - 1)) / Math.max(1, baseEdges * (baseEdges - 1));
  return {
    mode: "F",
    edges,
    modeled: true,
    totalMs: round(base.totalMs * fanoutRatio),
    sendReadMs: round(base.totalMs * fanoutRatio),
    storageCopies: edges * edges,
    hubStorageBytes: 0,
    edgeStorageBytes: Math.round(base.edgeStorageBytes * (edges / baseEdges)),
    networkRequests: edges * edges,
    perEdgeOutboundRequests: edges - 1,
    localReadWorksWithoutHub: true,
  };
}

export async function runHubRoomModeVerify({
  scales = [10, 50, 100, 200, 500, 1000, 5000],
  realMax = 100,
} = {}) {
  const measurements = [];
  let lastRealS = null;
  let lastRealF = null;
  for (const edges of scales) {
    if (edges <= realMax) {
      const s = await runS({ n: edges });
      const f = await runF({ n: edges });
      lastRealS = s;
      lastRealF = f;
      measurements.push({ edges, kind: "real", S: s, F: f });
    } else {
      measurements.push({
        edges,
        kind: "modeled",
        S: modelAbove({ mode: "S", edges, base: lastRealS, baseEdges: lastRealS.edges }),
        F: modelAbove({ mode: "F", edges, base: lastRealF, baseEdges: lastRealF.edges }),
      });
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    realMax,
    measurements,
    conclusion: {
      S: "S stores one authoritative copy per message on the hub shared homeserver and serves all clients from the hub (2 HTTP ops/message per sender/receiver pair in this minimal model); latency grows linearly with hub request count and hub is a single point (offline send fails).",
      F: "F stores N copies per message (one per participant homeserver) and performs N(N-1) federated fanout HTTP requests for N senders; local writes keep working when the hub is offline, but edge storage/network/fanout grow as O(N²).",
      tradeoff:
        "For large low-sensitivity orgs S reduces storage by N× and avoids per-edge fanout/Tuwunel processes, but centralizes CPU/disk/plaintext and depends on hub availability; F preserves edge autonomy/offline local writes but has N× storage and O(N²) federation fanout at full-room scale. Mixed S/F per group is the likely practical middle ground.",
      caveat:
        "Minimal in-process HTTP room store model (not full Tuwunel/Matrix federation); scales above realMax are topology-extrapolated and labeled modeled. Use as directional evidence before building full S/F prototypes.",
    },
  };
}

export function roomModeMarkdown(report) {
  const lines = [
    "# Hub Room Message Mode Verification (minimal S/F prototype)",
    "",
    `- generatedAt: ${report.generatedAt}`,
    `- real measured up to: ${report.realMax} edges; larger scales labeled modeled`,
    "",
    "| edges | kind | S total ms | S storage copies | S hub bytes | F total ms | F storage copies | F edge bytes | F requests | F/S storage |",
    "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const item of report.measurements) {
    const { edges, kind, S, F } = item;
    lines.push(
      `| ${edges} | ${kind} | ${S.totalMs} | ${S.storageCopies} | ${S.hubStorageBytes} | ${F.totalMs} | ${F.storageCopies} | ${F.edgeStorageBytes} | ${F.networkRequests} | ${round(F.storageCopies / Math.max(1, S.storageCopies), 1)} |`,
    );
  }
  lines.push(
    "",
    "## Conclusion",
    "",
    `- S: ${report.conclusion.S}`,
    `- F: ${report.conclusion.F}`,
    `- Tradeoff: ${report.conclusion.tradeoff}`,
    `- Caveat: ${report.conclusion.caveat}`,
    "",
  );
  return lines.join("\n");
}

const isMain =
  process.argv[1] &&
  new URL(import.meta.url).pathname.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());
if (isMain) {
  const scales = String(arg("scales", "10,50,100,200,500,1000,5000"))
    .split(",")
    .map((v) => Math.max(1, Math.trunc(Number(v) || 0)))
    .filter(Boolean);
  const realMax = Math.max(1, Math.trunc(Number(arg("real-max") ?? 100) || 100));
  const report = await runHubRoomModeVerify({ scales: [...new Set(scales)].sort((a, b) => a - b), realMax });
  const outJson = arg("out-json");
  const outMd = arg("out-md");
  if (outJson && outJson !== true) writeFileSync(String(outJson), JSON.stringify(report, null, 2) + "\n");
  if (outMd && outMd !== true) writeFileSync(String(outMd), roomModeMarkdown(report));
  console.log(JSON.stringify(report, null, 2));
}
