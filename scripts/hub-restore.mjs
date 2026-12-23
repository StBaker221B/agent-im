// Restore a hub relay backup into an isolated hub data directory.
//
// Usage:
//   node scripts/hub-restore.mjs --backup <hub-backup.json> --data-dir <hub-data-dir>
//
// Only restores hub-role backups (never edge/standalone data), keeps the same
// hubId/epoch/queues/cursors, refuses CA private key material, and never writes
// hub files into an edge/standalone data directory.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

const backupArg = arg("backup");
const dataDirArg = arg("data-dir");
if (!backupArg || backupArg === true || !dataDirArg || dataDirArg === true) {
  console.error("usage: node scripts/hub-restore.mjs --backup <file> --data-dir <dir>");
  process.exit(2);
}

const backup = JSON.parse(readFileSync(resolve(String(backupArg)), "utf8"));
if (backup.kind !== "hub-backup" || backup.version !== 1) {
  throw new Error("unsupported backup kind: hub restore only accepts hub-backup v1");
}
if (!backup.identity?.privateKey || !backup.identity?.publicKey || !backup.identity?.id) {
  throw new Error("hub backup is missing the hub identity");
}
if (!backup.state || backup.state.hubId !== backup.hubId || backup.state.orgId !== backup.orgId) {
  throw new Error("hub backup state does not match hubId/orgId");
}
if (/caKey|root-ca\.key|delegate-ca\.key/.test(JSON.stringify(Object.keys(backup)))) {
  throw new Error("hub backup must not contain CA private keys");
}
const stateJson = JSON.stringify(backup.state);
if (/BEGIN (RSA |EC )?PRIVATE KEY/.test(stateJson)) {
  throw new Error("hub backup state contains private key material");
}

const dataDir = resolve(String(dataDirArg));
// Refuse to mix hub relay files with an edge/standalone control-plane directory.
if (existsSync(join(dataDir, "state.json")) || existsSync(join(dataDir, "decentralized"))) {
  throw new Error("target data directory looks like an edge/standalone directory; hub restore refused");
}
if (existsSync(join(dataDir, "hub-identity.json"))) {
  const existing = JSON.parse(readFileSync(join(dataDir, "hub-identity.json"), "utf8"));
  if (existing.id !== backup.identity.id) {
    throw new Error("target data directory already has a different hub identity");
  }
}
if (existsSync(join(dataDir, "hub-state.json"))) {
  const existingState = JSON.parse(readFileSync(join(dataDir, "hub-state.json"), "utf8"));
  if (existingState.hubId !== backup.hubId) {
    throw new Error("target data directory already has a different hubId");
  }
}
mkdirSync(dataDir, { recursive: true });

function writeAtomic(path, content, mode) {
  const tmp = `${path}.restore-tmp-${process.pid}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode });
  renameSync(tmp, path);
  try {
    chmodSync(path, mode);
  } catch {
    // Windows best effort
  }
}

const identity = {
  version: 1,
  id: backup.identity.id,
  kind: "hub",
  name: backup.identity.name ?? "",
  publicKey: backup.identity.publicKey,
  privateKey: backup.identity.privateKey,
  createdAt: backup.identity.createdAt ?? new Date().toISOString(),
};
writeAtomic(join(dataDir, "hub-identity.json"), JSON.stringify(identity, null, 2) + "\n", 0o600);
writeAtomic(join(dataDir, "hub-state.json"), JSON.stringify(backup.state, null, 2) + "\n", 0o600);
if (Array.isArray(backup.auditTail) && backup.auditTail.length) {
  const auditPath = join(dataDir, "audit.jsonl");
  const existing = existsSync(auditPath) ? readFileSync(auditPath, "utf8") : "";
  const missing = backup.auditTail.filter((entry) => !existing.includes(JSON.stringify(entry)));
  if (missing.length) {
    writeFileSync(
      auditPath,
      (existing && !existing.endsWith("\n") ? "\n" : "") +
        missing.map((entry) => JSON.stringify(entry)).join("\n") +
        "\n",
      { encoding: "utf8", mode: 0o600 },
    );
  }
}
console.log(
  JSON.stringify(
    {
      restored: true,
      kind: "hub-backup",
      hubId: backup.hubId,
      orgId: backup.orgId,
      epoch: backup.epoch,
      events: (backup.state.events?.[backup.orgId] ?? []).length,
      hosts: Object.keys(backup.state.hosts ?? {}).length,
      queuesPreserved: Array.isArray(backup.state.parentQueue) ? backup.state.parentQueue.length : 0,
      dataDir,
    },
    null,
    2,
  ),
);
