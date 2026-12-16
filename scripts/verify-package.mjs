#!/usr/bin/env node
// Verify a packaged server against checksums.sha256.
//
//   node scripts/verify-package.mjs --dir dist/server-20261212

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const index = args.indexOf("--dir");
const dir = resolve(index >= 0 ? args[index + 1] : ".");
const checksums = join(dir, "checksums.sha256");
if (!existsSync(checksums)) {
  console.error(`missing ${checksums}`);
  process.exit(1);
}
let checked = 0;
let failed = 0;
for (const line of readFileSync(checksums, "utf8").split(/\r?\n/)) {
  if (!line.trim()) continue;
  const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
  if (!match) {
    console.error(`bad checksum line: ${line}`);
    failed += 1;
    continue;
  }
  const [, expected, rel] = match;
  const path = join(dir, rel);
  if (!existsSync(path)) {
    console.error(`MISSING ${rel}`);
    failed += 1;
    continue;
  }
  const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (actual !== expected) {
    console.error(`MISMATCH ${rel}`);
    failed += 1;
    continue;
  }
  checked += 1;
}
console.log(`verified ${checked} files, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
