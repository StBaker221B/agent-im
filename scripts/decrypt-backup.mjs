// Decrypt a backup created with AGENT_IM_BACKUP_KEY into a new directory.
//
//   $env:AGENT_IM_BACKUP_KEY="<64 hex chars>"
//   node scripts/decrypt-backup.mjs <backup-dir> <out-dir>
//
// Refuses to overwrite an existing non-empty output directory.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decryptBackupFile } from "../app/backups.mjs";

const [backupArg, outArg] = process.argv.slice(2);
const key = process.env.AGENT_IM_BACKUP_KEY ?? "";
if (!backupArg || !outArg) {
  console.error("usage: node scripts/decrypt-backup.mjs <backup-dir> <out-dir>");
  process.exit(1);
}
if (!/^[0-9a-f]{64}$/i.test(key)) {
  console.error("AGENT_IM_BACKUP_KEY must be 32 bytes hex (64 chars)");
  process.exit(1);
}
const backupDir = resolve(backupArg);
const outDir = resolve(outArg);
if (existsSync(outDir) && readdirSync(outDir).length) {
  console.error(`output directory is not empty: ${outDir}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
const files = Array.isArray(manifest.files) ? manifest.files : [];
for (const file of files) {
  const source = join(backupDir, file);
  if (!existsSync(source)) continue;
  if (file.endsWith(".enc")) {
    const plain = decryptBackupFile(readFileSync(source), key);
    writeFileSync(join(outDir, file.slice(0, -4)), plain, { mode: 0o600 });
    console.log(`decrypted ${file}`);
  } else {
    writeFileSync(join(outDir, file), readFileSync(source), { mode: 0o600 });
    console.log(`copied ${file}`);
  }
}
console.log(`restored to ${outDir}`);
