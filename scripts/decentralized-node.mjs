// Launch one decentralized Agent IM host node.
//
// Environment:
//   AGENT_IM_DATA_DIR        data directory (default: app/data)
//   AGENT_IM_PORT / PORT     listen port (default: 8790)
//   AGENT_IM_BIND            bind address (default: 127.0.0.1; non-loopback requires AGENT_IM_DEC_API_TOKEN)
//   AGENT_IM_DEC_API_TOKEN   optional bearer token for /api/dec/* and legacy API (required for non-loopback bind)
//   AGENT_IM_NODE_ENDPOINT   advertised endpoint; defaults to the LAN IPv4 + port
//   AGENT_IM_NODE_NAME       host display name (default: hostname)
//   AGENT_IM_WORKSPACE_ROOT  node workspace root for local agents
//   AGENT_IM_SYNC_MS         auto-sync loop interval (default: 2000; 0 disables)
//   AGENT_IM_DISCOVERY       "0" disables UDP LAN discovery
//   AGENT_IM_DISCOVERY_PORT  UDP multicast port (default: 47890)
//   AGENT_IM_TLS_KEY / AGENT_IM_TLS_CERT  enable HTTPS when both file paths are set
//   AGENT_IM_KEY_PASSPHRASE  encrypt master/host/agent private keys at rest
//   AGENT_IM_DECENTRALIZED_WEB  override the decentralized web UI directory

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DecentralizedHost } from "../app/decentralized/host.mjs";
import { lanEndpoints } from "../app/node-identity.mjs";

const dataDir = resolve(process.env.AGENT_IM_DATA_DIR || process.env.AGENT_IM_DATA || "app/data");
const port = Number(process.env.AGENT_IM_PORT || process.env.PORT || 8790);
const bind = process.env.AGENT_IM_BIND || "127.0.0.1";
const name = process.env.AGENT_IM_NODE_NAME || hostname() || "agent-im-host";
const tlsKeyPath = String(process.env.AGENT_IM_TLS_KEY || "").trim();
const tlsCertPath = String(process.env.AGENT_IM_TLS_CERT || "").trim();
const tls =
  tlsKeyPath && tlsCertPath
    ? { key: readFileSync(resolve(tlsKeyPath)), cert: readFileSync(resolve(tlsCertPath)) }
    : null;
const lanList = lanEndpoints({ port, env: process.env }).map((item) =>
  tls ? item.replace(/^http:/, "https:") : item,
);
const configuredEndpoint = String(process.env.AGENT_IM_NODE_ENDPOINT || "").trim();
const advertisedEndpoints = configuredEndpoint ? [configuredEndpoint] : lanList;
const advertised = advertisedEndpoints[0] || `http://127.0.0.1:${port}`;
const workspaceRoot = process.env.AGENT_IM_WORKSPACE_ROOT
  ? resolve(process.env.AGENT_IM_WORKSPACE_ROOT)
  : null;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Prefer the dedicated decentralized UI; fall back to a built web bundle.
const defaultWeb = existsSync(resolve(repoRoot, "web", "decentralized"))
  ? resolve(repoRoot, "web", "decentralized")
  : resolve(repoRoot, "web", "dist");
const webDir = resolve(process.env.AGENT_IM_DECENTRALIZED_WEB || defaultWeb);
const serveWeb = existsSync(webDir) ? webDir : null;

const apiToken = String(process.env.AGENT_IM_DEC_API_TOKEN || "").trim();
const loopbackBind = ["127.0.0.1", "::1", "localhost"].includes(bind);
if (!loopbackBind && !apiToken) {
  console.error(
    `Refusing to bind decentralized node to ${bind} without AGENT_IM_DEC_API_TOKEN. Set a token or bind 127.0.0.1.`,
  );
  process.exit(1);
}

const host = new DecentralizedHost({
  dataDir,
  name,
  endpoint: advertised,
  endpoints: advertisedEndpoints,
  workspaceRoot,
  webDir: serveWeb,
  tls,
  apiToken,
});
const endpoint = await host.listen({
  port,
  bind,
  advertisedEndpoint: advertised,
  advertisedEndpoints,
  tls,
});
const syncMs = Number(process.env.AGENT_IM_SYNC_MS ?? 2000);
if (Number.isFinite(syncMs) && syncMs > 0) host.startSyncLoop({ intervalMs: syncMs });
if (process.env.AGENT_IM_DISCOVERY !== "0") {
  host.enableDiscovery({
    port: Number(process.env.AGENT_IM_DISCOVERY_PORT || 47890),
    intervalMs: 2000,
    ttlMs: 15000,
  });
}

console.log(
  JSON.stringify(
    {
      ready: true,
      endpoint,
      endpoints: host.endpoints,
      dataDir,
      web: serveWeb,
      host: host.publicInfo(),
    },
    null,
    2,
  ),
);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await host.close().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
