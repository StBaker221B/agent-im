// Restore a decentralized host backup into a data directory.
//
// Usage:
//   node scripts/decentralized-restore.mjs --backup backup.json --data-dir app/data [--identities]
//
// With --identities (requires a backup exported with identities), master/host
// key files are restored first so the new host keeps the same human/host
// identity. Without it, a fresh host identity is created and signed events
// (org/rooms/tasks) are imported where local membership allows.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DecentralizedHost } from "../app/decentralized/host.mjs";

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : true;
}

const backupPath = arg("backup");
const dataDirArg = arg("data-dir", "app/data");
if (!backupPath || backupPath === true) {
  console.error(
    "usage: node scripts/decentralized-restore.mjs --backup <file> --data-dir <dir> [--identities]",
  );
  process.exit(2);
}
if (dataDirArg === true) {
  console.error("--data-dir requires a path");
  process.exit(2);
}
const backup = JSON.parse(readFileSync(resolve(String(backupPath)), "utf8"));
const dataDir = resolve(String(dataDirArg));
const identityDir = join(dataDir, "decentralized");
if (arg("identities") && backup.identities?.master && backup.identities?.host) {
  mkdirSync(identityDir, { recursive: true });
  writeFileSync(join(identityDir, "master.json"), JSON.stringify(backup.identities.master, null, 2) + "\n");
  writeFileSync(join(identityDir, "host.json"), JSON.stringify(backup.identities.host, null, 2) + "\n");
}
const name = backup.snapshot?.host?.name || "restored-host";
const host = new DecentralizedHost({ dataDir, name });
const result = host.importBackup(backup);
console.log(
  JSON.stringify(
    {
      restored: true,
      dataDir,
      hostId: host.hostId,
      masterId: host.masterId,
      backups: {
        orgs: Object.keys(backup.snapshot?.orgs ?? {}).length,
        rooms: Object.keys(backup.snapshot?.rooms ?? {}).length,
        tasks: Object.keys(backup.snapshot?.tasks ?? {}).length,
      },
      result: {
        org: result.org.accepted.length,
        rooms: result.rooms.accepted.length,
        tasks: result.tasks.accepted.length,
        agents: result.agents,
      },
      hasIdentityFiles:
        existsSync(join(identityDir, "master.json")) && existsSync(join(identityDir, "host.json")),
    },
    null,
    2,
  ),
);
await host.close();
