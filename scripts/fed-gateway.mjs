// agentim-fed-gateway CLI (Mode F local split-TLS pinning sidecar).
//
// Usage:
//   node scripts/fed-gateway.mjs --config gateway.json
//   node scripts/fed-gateway.mjs --listen-host 127.0.0.1 --listen-port 18443 \
//     --asset-dir <dir> --upstreams-json '{"matrix.example":{"host":"127.0.0.1","port":8448,"pinnedFingerprint":"...","caCertPem":"..."}}'
//
// Config JSON shape:
//   { "listenHost", "listenPort", "assetDir", "upstreams": { "<sni>": { "host", "port",
//     "pinnedFingerprint", "caCertPem" | "caCertPath", "revokedFingerprints" } } }
//
// The gateway never writes plaintext Matrix bytes to disk or logs; it emits
// metadata-only audit events (fed_pin_mismatch on pin verification failures).

import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { createFedGateway } from "../app/fed-gateway.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "usage: node scripts/fed-gateway.mjs --config <file> | --asset-dir <dir> --upstreams-json <json> [--listen-host 127.0.0.1] [--listen-port 18443] [--audit-log <file>]",
  );
  process.exit(0);
}

let config = {};
const configArg = arg("config") ?? process.env.AGENT_IM_FED_GATEWAY_CONFIG ?? null;
if (configArg) {
  config = JSON.parse(readFileSync(resolve(String(configArg)), "utf8"));
}
const assetDir = resolve(
  String(
    config.assetDir ?? arg("asset-dir") ?? process.env.AGENT_IM_FED_GATEWAY_ASSET_DIR ?? "fed-gateway-assets",
  ),
);
const listenHost = String(config.listenHost ?? arg("listen-host") ?? "127.0.0.1");
const listenPort = Number(config.listenPort ?? arg("listen-port") ?? 18443);
let upstreams = config.upstreams ?? {};
const upstreamsJson = arg("upstreams-json");
if (upstreamsJson && upstreamsJson !== true) {
  upstreams = JSON.parse(String(upstreamsJson));
}
const normalized = {};
for (const [sni, cfg] of Object.entries(upstreams ?? {})) {
  const copy = { ...cfg };
  if (copy.caCertPath) {
    copy.caCertPem = readFileSync(resolve(String(copy.caCertPath)), "utf8");
    delete copy.caCertPath;
  }
  normalized[sni] = copy;
}
const auditLogPath =
  config.auditLog ?? arg("audit-log") ?? process.env.AGENT_IM_FED_GATEWAY_AUDIT_LOG ?? null;
if (auditLogPath) mkdirSync(resolve(String(auditLogPath), ".."), { recursive: true });
const audit = (entry) => {
  const record = { ts: new Date().toISOString(), ...entry };
  if (auditLogPath) {
    try {
      appendFileSync(resolve(String(auditLogPath)), JSON.stringify(record) + "\n", "utf8");
    } catch {
      // best effort
    }
  }
};

const gateway = createFedGateway({
  listenHost,
  listenPort,
  assetDir,
  upstreams: normalized,
  audit,
});
const address = await gateway.listen();
console.log(
  JSON.stringify({
    ok: true,
    role: "fed-gateway",
    listen: `${address.host}:${address.port}`,
    sniCount: gateway.upstreams.size,
    assetDir: existsSync(assetDir) ? assetDir : null,
    gatewayCaFingerprint: gateway.material.caFingerprint,
  }),
);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await gateway.close().catch(() => {});
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
