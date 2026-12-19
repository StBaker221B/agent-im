// Safely list/delete P4 test users and rooms on a loopback Matrix homeserver.
//
// Default is DRY-RUN: lists p4-* targets and exits without deleting anything.
// Deletion requires --execute --confirm-cleanup and a Matrix server-admin token.
//
// Admin credentials are read only from env (never printed / never argv):
//   AGENT_IM_P4_MATRIX_ADMIN_TOKEN
//   or AGENT_IM_P4_MATRIX_ADMIN_USER + AGENT_IM_P4_MATRIX_ADMIN_PASSWORD
//
// Safety:
// - only loopback http(s); refuses 8790/8791; port 8008 requires --allow-shared-homeserver
// - only local usernames starting with "p4-" and rooms whose name/canonical alias starts with "p4-"
// - refuses to delete a target room if it has any joined member not matching p4-* on this server
// - verifies expected server_name before listing
// - never prints tokens/passwords; only IDs/names/status counts

const args = process.argv.slice(2);
function hasFlag(name) {
  return args.includes(`--${name}`);
}
function value(name, fallback = "") {
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const next = args[index + 1];
  return next !== undefined && !next.startsWith("--") ? next : "";
}
function fail(message, code = 2) {
  console.error(`REFUSED: ${message}`);
  process.exit(code);
}
function isLoopbackHost(host) {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(String(host).toLowerCase());
}
export function userIsP4Local(userId, serverName) {
  const match = /^@([^:]+):(.+)$/.exec(String(userId ?? ""));
  if (!match) return false;
  return match[2] === serverName && match[1].toLowerCase().startsWith("p4-");
}
export function roomIsP4Local(room) {
  const name = String(room?.name ?? "").trim();
  if (name.startsWith("p4-")) return true;
  const alias = String(room?.canonical_alias ?? "");
  if (!alias.startsWith("#")) return false;
  const local = alias.slice(1).split(":")[0];
  return local.startsWith("p4-");
}

if (hasFlag("self-test")) {
  const checks = [
    ["p4 user accepted", userIsP4Local("@p4-admin:wdpc00066.agentim.lan", "wdpc00066.agentim.lan")],
    ["p4 human accepted", userIsP4Local("@p4-human:wdpc00066.agentim.lan", "wdpc00066.agentim.lan")],
    ["real admin rejected", !userIsP4Local("@admin:wdpc00066.agentim.lan", "wdpc00066.agentim.lan")],
    ["non-prefix p4x rejected", !userIsP4Local("@p4x-admin:wdpc00066.agentim.lan", "wdpc00066.agentim.lan")],
    ["wrong server rejected", !userIsP4Local("@p4-admin:other.lan", "wdpc00066.agentim.lan")],
    ["p4 room name accepted", roomIsP4Local({ name: "p4-room-a" })],
    ["real room rejected", !roomIsP4Local({ name: "agentim rsi" })],
    ["p4 alias accepted", roomIsP4Local({ name: "", canonical_alias: "#p4-room-b:wdpc00066.agentim.lan" })],
    [
      "non-p4 alias rejected",
      !roomIsP4Local({ name: "", canonical_alias: "#general:wdpc00066.agentim.lan" }),
    ],
  ];
  const failed = checks.filter(([, ok]) => !ok);
  for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  console.log(
    `SELFTEST ${failed.length ? "FAIL" : "PASS"} ${checks.length - failed.length}/${checks.length}`,
  );
  process.exit(failed.length ? 1 : 0);
}

const homeserver = String(value("homeserver", process.env.AGENT_IM_P4_HOMESERVER || "")).replace(/\/+$/, "");
const serverName = String(value("server-name", process.env.AGENT_IM_P4_SERVER_NAME || "")).trim();
const allowShared = hasFlag("allow-shared-homeserver");
const execute = hasFlag("execute");
const confirmCleanup = hasFlag("confirm-cleanup");

if (!homeserver)
  fail("--homeserver is required (loopback; e.g. http://127.0.0.1:8008 with --allow-shared-homeserver)");
let uri;
try {
  uri = new URL(homeserver);
} catch {
  fail("invalid --homeserver URL");
}
if (!["http:", "https:"].includes(uri.protocol)) fail("homeserver must be http(s)");
if (uri.username || uri.password) fail("homeserver URL must not contain credentials");
if (!isLoopbackHost(uri.hostname)) fail("homeserver must be loopback for P4 cleanup");
const port = Number(uri.port || (uri.protocol === "https:" ? 443 : 80));
if (port === 8790 || port === 8791) fail("homeserver port is a production app port");
if (port === 8008 && !allowShared) {
  fail(
    "port 8008 is production Tuwunel; pass --allow-shared-homeserver only for the admin-authorized p4-* cleanup",
  );
}
if (!serverName) fail("--server-name is required (must match homeserver server_name)");
if (execute && !confirmCleanup) {
  fail("--execute requires --confirm-cleanup after reviewing the dry-run p4-* list");
}

async function request(method, path, { token, body, headers = {} } = {}) {
  const h = { Accept: "application/json", ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(homeserver + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 300) };
}

async function fetchServerName() {
  const errors = [];
  for (const probePath of ["/_matrix/key/v2/server", "/_synapse/admin/v1/server_version"]) {
    const r = await request("GET", probePath).catch((err) => ({
      ok: false,
      status: "network",
      json: null,
      error: err.message,
    }));
    const found = String(r?.json?.server_name ?? "").trim();
    if (r?.ok && found) return { name: found, error: null };
    errors.push(`${probePath}: ${r?.error ?? `HTTP ${r?.status}`}`);
  }
  return { name: null, error: errors.join("; ") };
}

const probe = await fetchServerName();
if (!probe.name) {
  fail(
    `cannot verify homeserver server_name (${probe.error}); query with curl -s ${homeserver}/_matrix/key/v2/server`,
  );
}
if (probe.name !== serverName) {
  fail(`homeserver server_name '${probe.name}' does not match --server-name '${serverName}'`);
}

async function resolveAdminToken() {
  const envToken = String(process.env.AGENT_IM_P4_MATRIX_ADMIN_TOKEN ?? "").trim();
  if (envToken) return envToken;
  const adminUser = String(process.env.AGENT_IM_P4_MATRIX_ADMIN_USER ?? "").trim();
  const adminPassword = String(process.env.AGENT_IM_P4_MATRIX_ADMIN_PASSWORD ?? "");
  if (!adminUser || !adminPassword) {
    fail(
      "set AGENT_IM_P4_MATRIX_ADMIN_TOKEN (Matrix server-admin token) or AGENT_IM_P4_MATRIX_ADMIN_USER/PASSWORD in env; never pass tokens on the command line",
    );
  }
  const login = await request("POST", "/_matrix/client/v3/login", {
    body: {
      type: "m.login.password",
      identifier: { type: "m.id.user", user: adminUser },
      password: adminPassword,
      initial_device_display_name: "agent-im-p4-cleanup",
    },
  });
  const token = login.json?.access_token;
  if (!login.ok || !token) {
    fail(
      `Matrix admin login failed (HTTP ${login.status}${login.json?.errcode ? ` ${login.json.errcode}` : ""})`,
    );
  }
  return token;
}

async function listAllPages(path, itemKey) {
  const seen = new Set();
  const items = [];
  let cursor = 0;
  for (let page = 0; page < 200; page += 1) {
    const sep = path.includes("?") ? "&" : "?";
    const r = await request("GET", `${path}${sep}from=${encodeURIComponent(cursor)}&limit=100`, {
      token: adminToken,
    });
    if (!r.ok) {
      fail(
        `admin list ${path} failed (HTTP ${r.status}${r.json?.errcode ? ` ${r.json.errcode}` : ""}); token must be a Tuwunel/Synapse server-admin token`,
      );
    }
    const pageItems = Array.isArray(r.json?.[itemKey]) ? r.json[itemKey] : [];
    for (const item of pageItems) {
      const id =
        item?.[itemKey === "rooms" ? "room_id" : "name"] ??
        item?.user_id ??
        item?.room_id ??
        JSON.stringify(item);
      if (!seen.has(id)) {
        seen.add(id);
        items.push(item);
      }
    }
    if (pageItems.length < 100) break;
    let next = r.json?.next_token ?? r.json?.next_batch ?? r.json?.offset ?? null;
    if (next === null || next === undefined || next === "") next = cursor + pageItems.length;
    const nextNumber = Number(next);
    if (!Number.isFinite(nextNumber) || nextNumber <= cursor) break;
    cursor = nextNumber;
  }
  return items;
}

const adminToken = await resolveAdminToken();
const usersRaw = await listAllPages("/_synapse/admin/v2/users?guests=false", "users");
const roomsRaw = await listAllPages("/_synapse/admin/v1/rooms", "rooms");

const targetUsers = usersRaw
  .map((u) => String(u?.name ?? u?.user_id ?? u?.id ?? ""))
  .filter((id) => userIsP4Local(id, serverName))
  .sort();

const targetRooms = [];
const blockedRooms = [];
for (const room of roomsRaw) {
  if (!roomIsP4Local(room)) continue;
  const roomId = String(room?.room_id ?? room?.id ?? "");
  if (!roomId) continue;
  const membersRes = await request("GET", `/_synapse/admin/v1/rooms/${encodeURIComponent(roomId)}/members`, {
    token: adminToken,
  });
  if (!membersRes.ok) {
    blockedRooms.push({
      roomId,
      name: room?.name ?? null,
      reason: `members lookup failed HTTP ${membersRes.status}`,
    });
    continue;
  }
  const rawMembers = Array.isArray(membersRes.json?.members) ? membersRes.json.members : [];
  const members = rawMembers.map((m) => String(typeof m === "string" ? m : (m?.user_id ?? m?.userId ?? "")));
  const foreign = members.filter((id) => !userIsP4Local(id, serverName));
  if (foreign.length > 0) {
    blockedRooms.push({
      roomId,
      name: room?.name ?? null,
      reason: `non-p4 members present: ${foreign.join(", ")}`,
    });
    continue;
  }
  targetRooms.push({
    roomId,
    name: room?.name ?? null,
    canonicalAlias: room?.canonical_alias ?? null,
    joinedMembers: members.length,
  });
}

const report = {
  mode: execute ? "execute" : "dry-run",
  homeserver,
  serverName,
  allowSharedHomeserver: allowShared,
  targetUsers,
  targetRooms,
  blockedRooms,
  deleted: [],
  failed: [],
};

console.log(
  JSON.stringify(
    {
      mode: report.mode,
      homeserver,
      serverName,
      allowSharedHomeserver: allowShared,
      targetCounts: {
        users: targetUsers.length,
        rooms: targetRooms.length,
        blockedRooms: blockedRooms.length,
      },
      targetUsers,
      targetRooms,
      blockedRooms,
      note: "only p4-* prefix local users/rooms on this server are eligible; blockedRooms are never deleted",
    },
    null,
    2,
  ),
);

if (!execute) {
  console.error(
    "DRY-RUN only: review targetUsers/targetRooms; rerun with --execute --confirm-cleanup to delete.",
  );
  if (blockedRooms.length > 0) process.exitCode = 1;
  process.exit(process.exitCode ?? 0);
}

if (blockedRooms.length > 0) {
  fail(
    "blockedRooms present (non-p4 members or lookup failure); resolve manually before --execute; nothing deleted",
  );
}

for (const room of targetRooms) {
  const r = await request("DELETE", `/_synapse/admin/v1/rooms/${encodeURIComponent(room.roomId)}`, {
    token: adminToken,
    body: { purge: true, block: false },
  });
  if (r.ok || r.status === 404) {
    report.deleted.push({ kind: "room", id: room.roomId, status: r.status });
  } else {
    report.failed.push({ kind: "room", id: room.roomId, status: r.status, errcode: r.json?.errcode ?? null });
  }
}
for (const userId of targetUsers) {
  const r = await request("POST", `/_synapse/admin/v1/deactivate/${encodeURIComponent(userId)}`, {
    token: adminToken,
    body: { erase: true },
  });
  if (r.ok || r.status === 404) {
    report.deleted.push({ kind: "user", id: userId, status: r.status });
  } else {
    report.failed.push({ kind: "user", id: userId, status: r.status, errcode: r.json?.errcode ?? null });
  }
}

console.log(JSON.stringify({ executeSummary: { deleted: report.deleted, failed: report.failed } }, null, 2));
if (report.failed.length > 0) {
  console.error(`CLEANUP INCOMPLETE: ${report.failed.length} target(s) failed; review failed list`);
  process.exit(1);
}
console.error(`CLEANUP DONE: deleted ${report.deleted.length} p4-* target(s); no other users/rooms touched`);
