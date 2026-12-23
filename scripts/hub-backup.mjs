// Export a hub relay backup (state + hub identity + audit tail).
//
// Usage:
//   node scripts/hub-backup.mjs --data-dir <hub-data-dir> --out <backup.json>
//   node scripts/hub-backup.mjs --endpoint <hub-url> --admin-token <token> --out <backup.json>
//
// The backup never includes root/delegated CA private keys; CA keys live in
// separate offline/issuer directories (docs/design/matrix-hub.md §5.3).

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

const dataDirArg = arg("data-dir");
const endpoint = arg("endpoint");
const adminToken = arg("admin-token") ?? process.env.AGENT_IM_HUB_ADMIN_TOKEN ?? null;
const outArg = arg("out");
if (!outArg || outArg === true || (!dataDirArg && !endpoint)) {
  console.error(
    "usage: node scripts/hub-backup.mjs (--data-dir <dir> | --endpoint <url> --admin-token <token>) --out <backup.json>",
  );
  process.exit(2);
}
const out = resolve(String(outArg));

function readJson(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function assertNoCaPrivateKeys(bundle) {
  const stateText = JSON.stringify(bundle.state ?? {});
  if (/BEGIN (RSA |EC )?PRIVATE KEY/.test(stateText)) {
    throw new Error("refusing to back up hub state containing CA/private key material");
  }
}

let bundle;
if (dataDirArg) {
  const dir = resolve(String(dataDirArg));
  const state = readJson(resolve(dir, "hub-state.json"));
  const identityRaw = readJson(resolve(dir, "hub-identity.json"));
  if (!state) throw new Error("hub-state.json not found");
  if (!identityRaw?.privateKey) throw new Error("hub-identity.json missing hub key");
  let audit = [];
  const auditPath = resolve(dir, "audit.jsonl");
  if (existsSync(auditPath)) {
    const lines = readFileSync(auditPath, "utf8").split("\n").filter(Boolean);
    audit = lines
      .slice(-2000)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
  bundle = {
    version: 1,
    kind: "hub-backup",
    hubId: state.hubId,
    orgId: state.orgId,
    epoch: state.epoch,
    exportedAt: Date.now(),
    identity: {
      version: 1,
      id: identityRaw.id,
      kind: "hub",
      name: identityRaw.name ?? "",
      publicKey: identityRaw.publicKey,
      privateKey: identityRaw.privateKey,
    },
    state,
    auditTail: audit,
  };
} else {
  const url = `${String(endpoint).replace(/\/+$/, "")}/api/hub/v1/backup`;
  const res = await fetch(url, {
    headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {},
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error(`hub backup failed: ${data?.code ?? res.status}`);
  }
  bundle = data;
}
assertNoCaPrivateKeys(bundle);
writeFileSync(out, JSON.stringify(bundle, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
try {
  chmodSync(out, 0o600);
} catch {
  // Windows best effort
}
console.log(
  JSON.stringify(
    {
      ok: true,
      out,
      hubId: bundle.hubId,
      orgId: bundle.orgId,
      epoch: bundle.epoch,
      events: (bundle.state?.events?.[bundle.orgId] ?? []).length,
      hosts: Object.keys(bundle.state?.hosts ?? {}).length,
      hasIdentity: Boolean(bundle.identity?.privateKey),
      hasCaPrivateKeys: false,
    },
    null,
    2,
  ),
);
