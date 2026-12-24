#!/usr/bin/env node
// Real Matrix room bundle export/import for S <-> F authority migration.
// Token is read from a 0600 JSON file or --secrets/--token-ref; never in argv/logs.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { HubMigrationCoordinator } from "../app/hub-migration.mjs";

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const val = rest[i + 1];
    if (val === undefined || val.startsWith("--")) opts[key] = true;
    else {
      opts[key] = val;
      i += 1;
    }
  }
  return { command, opts };
}

function loadMatrixConfig(opts) {
  const homeserver = String(opts.homeserver ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(homeserver)) throw new Error("--homeserver is required");
  let token = "";
  if (opts["token-file"]) {
    const raw = JSON.parse(readFileSync(String(opts["token-file"]), "utf8"));
    token = String(raw.token ?? "");
  } else if (opts.secrets) {
    const raw = JSON.parse(readFileSync(String(opts.secrets), "utf8"));
    const ref = String(opts["token-ref"] ?? "human.accessToken");
    token = String(raw?.secrets?.[ref] ?? "");
  }
  if (!token) throw new Error("Matrix token is required (--token-file or --secrets/--token-ref)");
  return { homeserver, token };
}

async function matrixJson(cfg, path, { method = "GET", body = null } = {}) {
  const res = await fetch(cfg.homeserver + path, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`matrix ${method} ${path} -> ${res.status} ${data?.errcode ?? ""}`);
  return data;
}

export async function exportRoomBundle({ homeserver, token, roomId, limit = 1000, maxPages = 50 }) {
  const cfg = { homeserver: String(homeserver).replace(/\/+$/, ""), token };
  const events = [];
  let from = "";
  let pages = 0;
  while (pages < maxPages && events.length < limit) {
    const q = new URLSearchParams({ dir: "b", limit: String(Math.min(100, limit - events.length)) });
    if (from) q.set("from", from);
    const page = await matrixJson(
      cfg,
      `/ _matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?${q}`.replace("/ _", "/_"),
    );
    const chunk = Array.isArray(page.chunk) ? page.chunk : [];
    events.push(...chunk);
    pages += 1;
    if (!page.end || !chunk.length) break;
    from = page.end;
  }
  events.reverse();
  const messages = events
    .filter((ev) => ev?.type === "m.room.message" && typeof ev.content?.body === "string")
    .map((ev) => ({
      eventId: ev.event_id,
      type: ev.type,
      sender: ev.sender,
      ts: ev.origin_server_ts ?? 0,
      msgtype: ev.content?.msgtype ?? "m.text",
      body: ev.content?.body ?? "",
      ...(ev.content?.["com.agentim.system_event"]
        ? { systemEvent: ev.content["com.agentim.system_event"] }
        : {}),
    }));
  let members = [];
  try {
    const joined = await matrixJson(
      cfg,
      `/ _matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`.replace("/ _", "/_"),
    );
    members = Object.entries(joined.joined ?? {}).map(([userId, info]) => ({
      userId,
      displayName: info.display_name ?? "",
    }));
  } catch {
    // members export is best effort
  }
  return {
    version: 1,
    kind: "agentim-matrix-room-bundle",
    roomId,
    homeserver: cfg.homeserver,
    exportedAt: new Date().toISOString(),
    members,
    messages,
  };
}

export async function importRoomBundle(bundle, { homeserver, token, roomName = null }) {
  const cfg = { homeserver: String(homeserver).replace(/\/+$/, ""), token };
  if (!bundle || bundle.kind !== "agentim-matrix-room-bundle" || !Array.isArray(bundle.messages)) {
    throw new Error("invalid room bundle");
  }
  const created = await matrixJson(cfg, "/_matrix/client/v3/createRoom", {
    method: "POST",
    body: { name: roomName || `migrated-${bundle.roomId.slice(0, 16)}`, preset: "private_chat" },
  });
  const roomId = created.room_id;
  let sent = 0;
  for (const msg of bundle.messages) {
    const txnId = `mig-${String(msg.eventId ?? sent)
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 80)}`;
    const content = {
      msgtype: msg.msgtype || "m.text",
      body: String(msg.body ?? ""),
      ...(msg.systemEvent ? { "com.agentim.system_event": msg.systemEvent } : {}),
    };
    await matrixJson(
      cfg,
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`,
      {
        method: "PUT",
        body: content,
      },
    );
    sent += 1;
  }
  return { roomId, sent, sourceRoomId: bundle.roomId };
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  const cfg = loadMatrixConfig(opts);
  const migration = opts["data-dir"]
    ? new HubMigrationCoordinator({ dataDir: String(opts["data-dir"]) })
    : null;
  const migrationId = opts["migration-id"] ? String(opts["migration-id"]) : null;
  if (command === "export") {
    if (!opts.room || !opts.out) throw new Error("export requires --room <roomId> --out <file>");
    if (migration && migrationId) migration.advance(migrationId, "frozen");
    const bundle = await exportRoomBundle({
      ...cfg,
      roomId: String(opts.room),
      limit: Number(opts.limit) || 1000,
    });
    mkdirSync(dirname(String(opts.out)), { recursive: true });
    writeFileSync(String(opts.out), JSON.stringify(bundle, null, 2) + "\n");
    if (migration && migrationId) migration.advance(migrationId, "exported");
    process.stdout.write(
      JSON.stringify({
        ok: true,
        out: String(opts.out),
        messages: bundle.messages.length,
        members: bundle.members.length,
      }) + "\n",
    );
    return;
  }
  if (command === "import") {
    if (!opts.in) throw new Error("import requires --in <file>");
    if (migration && migrationId) migration.advance(migrationId, "imported");
    const bundle = JSON.parse(readFileSync(String(opts.in), "utf8"));
    const result = await importRoomBundle(bundle, { ...cfg, roomName: opts["room-name"] || null });
    if (migration && migrationId && Number(opts.expect ?? bundle.messages.length) === result.sent) {
      migration.advance(migrationId, "verified");
    }
    process.stdout.write(JSON.stringify({ ok: true, ...result }) + "\n");
    return;
  }
  throw new Error("usage: hub-room-migrate.mjs export|import ...");
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`hub-room-migrate: ${err.message}\n`);
    process.exitCode = 1;
  });
}
