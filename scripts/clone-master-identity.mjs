#!/usr/bin/env node
// Clone an org-network master identity onto a second host so both hosts are
// owned by the same human (master) and can bind into the same organization.
//
//   node scripts/clone-master-identity.mjs --from-data-dir /srv/agent-im-a/data \
//     --to-data-dir /srv/agent-im-b/data [--force]
//
// Copies the master keypair (master.json) and the organization event ledgers
// (orgs) from host A's data directory into host B's. Host B keeps/generates
// its own host identity; after starting B, bind it with:
//   POST /api/dec/orgs/:orgId/hosts/bind   (or 组织网络 → 绑定本机 Host)
// Never copy host.json: two hosts must not share a host key.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const value = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const from = resolve(String(value("from-data-dir", "")).trim());
const to = resolve(String(value("to-data-dir", "")).trim());
const force = flag("force");
if (!value("from-data-dir") || !value("to-data-dir")) {
  console.error(
    "usage: node scripts/clone-master-identity.mjs --from-data-dir <A> --to-data-dir <B> [--force]",
  );
  process.exit(2);
}
const srcDir = join(from, "org-network", "decentralized");
const dstDir = join(to, "org-network", "decentralized");
const srcMaster = join(srcDir, "master.json");
const srcState = join(srcDir, "state.json");
if (!existsSync(srcMaster)) {
  console.error(`source master identity not found: ${srcMaster}`);
  process.exit(1);
}
const dstMaster = join(dstDir, "master.json");
if (existsSync(dstMaster) && !force) {
  const current = JSON.parse(readFileSync(dstMaster, "utf8"));
  const incoming = JSON.parse(readFileSync(srcMaster, "utf8"));
  if (current.id !== incoming.id) {
    console.error(`target already has a different master (${current.id}); pass --force to replace it`);
    process.exit(1);
  }
}
mkdirSync(dstDir, { recursive: true });
writeFileSync(dstMaster, readFileSync(srcMaster, "utf8"), "utf8");
let orgCount = 0;
let stateBackup = null;
if (existsSync(srcState)) {
  const state = JSON.parse(readFileSync(srcState, "utf8"));
  const orgs = state && typeof state.orgs === "object" && state.orgs ? state.orgs : {};
  orgCount = Object.keys(orgs).length;
  const dstStatePath = join(dstDir, "state.json");
  let existing = null;
  if (existsSync(dstStatePath)) {
    const text = readFileSync(dstStatePath, "utf8");
    try {
      existing = JSON.parse(text);
    } catch (err) {
      console.error(
        `target state.json is unreadable (${err.message}); refusing to overwrite: ${dstStatePath}`,
      );
      process.exit(1);
    }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      console.error(`target state.json has an invalid shape; refusing to overwrite: ${dstStatePath}`);
      process.exit(1);
    }
    stateBackup = `${dstStatePath}.bak-${new Date().toISOString().replace(/[-:.]/g, "")}`;
    writeFileSync(stateBackup, text, "utf8");
  }
  const merged = {
    ...(existing ?? {}),
    version: existing?.version ?? 1,
    savedAt: new Date().toISOString(),
    hostCertIssuedAt: existing?.hostCertIssuedAt ?? null,
    orgs: { ...(existing?.orgs ?? {}), ...orgs },
    rooms: existing?.rooms ?? {},
    tasks: existing?.tasks ?? {},
    directory: existing?.directory ?? [],
    peers: existing?.peers ?? [],
  };
  writeFileSync(dstStatePath, JSON.stringify(merged, null, 2) + "\n", "utf8");
}
const master = JSON.parse(readFileSync(dstMaster, "utf8"));
console.log(
  JSON.stringify(
    {
      masterId: master.id,
      masterJson: dstMaster,
      orgs: orgCount,
      stateBackup,
      hostJsonPreserved: existsSync(join(dstDir, "host.json")),
      next: "start the app on the target host, then POST /api/dec/orgs/:orgId/hosts/bind (or 组织网络 → 绑定本机 Host)",
    },
    null,
    2,
  ),
);
