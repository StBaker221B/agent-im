#!/usr/bin/env node
// Migrate a legacy single-host instance (server_name=localhost) to a federated
// host with a unique server_name.
//
//   node scripts/migrate-to-federation.mjs --data-dir /srv/agent-im/data \
//     --server-name node-a.agentim.lan --registration-token <token> \
//     --tuwunel-db /var/lib/tuwunel --old-homeserver http://127.0.0.1:8008
//
// Matrix server_name is immutable in Tuwunel, so accounts/rooms from the old
// homeserver cannot be renamed in place. This script:
//   1. exports the old Matrix room list/message history and the app-level user
//      and agent metadata into a portable JSON archive (no password hashes or
//      tokens),
//   2. archives the old app data dir and (optionally) the old Tuwunel database,
//   3. prepares a fresh data dir with federation assets and a Tuwunel config
//      for the new server_name.
// Afterwards start the new Tuwunel, run scripts/init-instance.mjs with the new
// server_name and re-create users/agents from the archive as needed.

import "../engine/src/config.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildHostFederationConfig,
  ensureFederationAssets,
  normalizeServerName,
} from "../app/federation.mjs";

const args = process.argv.slice(2);
const value = (name, fallback = "") => {
  const index = args.indexOf(`--${name}`);
  if (index >= 0) return args[index + 1];
  return process.env[`AGENT_IM_${name.toUpperCase().replaceAll("-", "_")}`] ?? fallback;
};
const flag = (name) => args.includes(`--${name}`);

const dataDir = resolve(value("data-dir", "app/data"));
const serverName = normalizeServerName(value("server-name", ""));
const oldHomeserver = String(value("old-homeserver", "http://127.0.0.1:8008")).replace(/\/+$/, "");
const tuwunelDb = String(value("tuwunel-db", "")).trim();
const newDatabasePath = String(value("new-database-path", "/var/lib/tuwunel")).trim();
const registrationToken = String(value("registration-token", "")).trim();
const statePath = join(dataDir, "state.json");
if (!existsSync(statePath)) {
  console.error(`state.json not found in ${dataDir}`);
  process.exit(1);
}
const state = JSON.parse(readFileSync(statePath, "utf8"));
if (state.serverName && state.serverName !== "localhost" && !flag("force")) {
  console.error(
    `instance server_name is already "${state.serverName}" (not localhost); pass --force to migrate anyway`,
  );
  process.exit(1);
}

let token = "";
try {
  const secrets = JSON.parse(readFileSync(join(dataDir, "secrets.json"), "utf8"));
  token = secrets?.secrets?.["human.accessToken"] ?? "";
} catch {
  // no secret store; export will skip Matrix history
}

async function matrixGet(path) {
  const res = await fetch(`${oldHomeserver}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
  return res.json();
}

const archivedRooms = [];
let historyWarning = "";
if (token) {
  try {
    const joined = await matrixGet("/_matrix/client/v3/joined_rooms");
    for (const roomId of joined.joined_rooms ?? []) {
      const encoded = encodeURIComponent(roomId);
      const name = await matrixGet(`/_matrix/client/v3/rooms/${encoded}/state/m.room.name`)
        .then((res) => res.name ?? null)
        .catch(() => null);
      const members = await matrixGet(`/_matrix/client/v3/rooms/${encoded}/joined_members`)
        .then((res) => Object.keys(res.joined ?? {}))
        .catch(() => []);
      const messages = [];
      const attachments = [];
      let from = null;
      let truncated = false;
      const MAX_EVENTS = 10_000;
      let fetched = 0;
      do {
        const query = new URLSearchParams({ dir: "b", limit: "500" });
        if (from) query.set("from", from);
        const page = await matrixGet(
          `/_matrix/client/v3/rooms/${encoded}/messages?${query.toString()}`,
        ).catch(() => ({ chunk: [], end: null }));
        for (const ev of page.chunk ?? []) {
          fetched += 1;
          if (ev.type === "m.room.message") {
            const content = ev.content ?? {};
            if (content.url) {
              attachments.push({
                eventId: ev.event_id,
                sender: ev.sender,
                ts: ev.origin_server_ts,
                url: content.url,
                filename: content.body ?? null,
                mimetype: content.info?.mimetype ?? content.msgtype ?? null,
                size: content.info?.size ?? null,
              });
            }
            messages.push({
              eventId: ev.event_id,
              sender: ev.sender,
              ts: ev.origin_server_ts,
              text: content.body ?? "",
              msgtype: content.msgtype ?? "m.text",
              ...(content.url ? { url: content.url } : {}),
            });
          }
          if (fetched >= MAX_EVENTS) {
            truncated = true;
            break;
          }
        }
        const next = page.end ?? null;
        if (truncated || !next || next === from) break;
        from = next;
      } while (from);
      if (truncated) {
        historyWarning = `${historyWarning ? `${historyWarning}; ` : ""}room ${roomId} exceeded ${MAX_EVENTS} events and was truncated`;
      }
      messages.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
      archivedRooms.push({ roomId, name, members, messages, attachments, truncated });
    }
  } catch (err) {
    historyWarning = `Matrix history export skipped: ${err.message}`;
  }
} else {
  historyWarning = "Matrix history export skipped: no human access token in secrets.json";
}

let users = [];
try {
  const auth = JSON.parse(readFileSync(join(dataDir, "auth.json"), "utf8"));
  users = (auth.users ?? []).map((user) => ({
    username: user.username,
    displayName: user.displayName || user.username,
    role: user.role ?? "member",
    tenantId: user.tenantId ?? "default",
    status: user.status ?? "active",
    matrixId: user.matrixId ?? null,
  }));
} catch {
  users = [];
}
const agents = (state.agents ?? []).map((agent) => ({
  id: agent.id,
  name: agent.name,
  displayName: agent.displayName || agent.name,
  runtime: agent.runtime,
  templateId: agent.templateId ?? "generic",
  visibility: agent.visibility ?? "public",
  status: agent.status ?? "active",
}));

const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backupDir = `${dataDir}.bak-legacy-${ts}`;
cpSync(dataDir, backupDir, { recursive: true });
let dbBackup = null;
if (tuwunelDb && existsSync(tuwunelDb)) {
  dbBackup = `${tuwunelDb}.bak-legacy-${ts}`;
  try {
    renameSync(tuwunelDb, dbBackup);
  } catch (err) {
    console.error(`could not archive Tuwunel database ${tuwunelDb}: ${err.message} (is Tuwunel stopped?)`);
    process.exit(1);
  }
  mkdirSync(tuwunelDb, { recursive: true });
}

const archived = {
  version: 1,
  exportedAt: new Date().toISOString(),
  from: { homeserver: oldHomeserver, serverName: state.serverName ?? "localhost" },
  to: { serverName },
  human: { name: state.human?.name ?? null, displayName: state.human?.displayName ?? null },
  users,
  agents,
  rooms: archivedRooms,
  ...(historyWarning ? { warning: historyWarning } : {}),
};
const archivePath = `${backupDir}.export.json`;
writeFileSync(archivePath, JSON.stringify(archived, null, 2) + "\n", "utf8");

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(join(dataDir, "federation", "dns-hosts"), { recursive: true });
const assets = ensureFederationAssets({ dir: join(dataDir, "federation"), serverName });
const config = buildHostFederationConfig({
  serverName: assets.serverName,
  databasePath: newDatabasePath,
  certPath: assets.fullchain,
  keyPath: assets.nodeKey,
  registrationToken,
  dnsServers: ["127.0.0.1:5353"],
});
writeFileSync(join(dataDir, "federation", "tuwunel.toml"), config, "utf8");
writeFileSync(assets.caBundlePath, assets.caCertPem, "utf8");

console.log(
  JSON.stringify(
    {
      serverName: assets.serverName,
      backup: backupDir,
      tuwunelDbBackup: dbBackup,
      archive: archivePath,
      exported: {
        rooms: archivedRooms.length,
        messages: archivedRooms.reduce((sum, room) => sum + room.messages.length, 0),
        users: users.length,
        agents: agents.length,
        warning: historyWarning || undefined,
      },
      next: [
        "start the new Tuwunel with the generated federation/tuwunel.toml (SSL_CERT_FILE=federation/ca-bundle.pem)",
        `node scripts/init-instance.mjs --server-name ${assets.serverName} ... --out ${dataDir}`,
        "re-create users/agents from the exported archive (passwords cannot be migrated; reset them)",
      ],
    },
    null,
    2,
  ),
);
