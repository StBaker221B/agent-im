// Read-only post-restart smoke for the 18:00+ features. Run after restarting
// the app; it does not create/delete agents, rooms, tasks, or hosts.
//
//   AGENT_IM_ADMIN_PASSWORD=... node scripts/smoke-post-restart.mjs

import "../engine/src/config.mjs";
const server = String(process.env.AGENT_IM_SERVER ?? "http://127.0.0.1:8790").replace(/\/+$/, "");
const username = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const password = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
if (!username || !password) {
  console.error("AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD are required");
  process.exit(2);
}

let token = null;
const results = [];

async function request(path, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (options.body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(server + path, {
    method: options.method ?? "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON
  }
  return { res, data, text };
}

function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const health = await request("/api/health");
check("health", health.res.ok && health.data?.ok === true, health.data?.ok ? "" : health.text.slice(0, 100));

const config = await request("/api/auth/config");
check(
  "auth config",
  config.res.ok && typeof config.data?.registration?.mode === "string",
  config.data?.registration?.mode ?? "",
);

const login = await request("/api/auth/login", {
  method: "POST",
  body: { username, password },
});
token = login.data?.token ?? null;
check("admin login", login.res.ok && Boolean(token), token ? "bearer acquired" : login.text.slice(0, 100));

if (token) {
  const bootstrap = await request("/api/bootstrap");
  check(
    "bootstrap",
    bootstrap.res.ok && Array.isArray(bootstrap.data?.rooms) && Array.isArray(bootstrap.data?.agents),
    `rooms=${bootstrap.data?.rooms?.length ?? "?"} agents=${bootstrap.data?.agents?.length ?? "?"}`,
  );
  const hosts = await request("/api/hosts");
  check(
    "hosts",
    hosts.res.ok && Array.isArray(hosts.data?.hosts),
    `hosts=${hosts.data?.hosts?.length ?? "?"}`,
  );
  const usage = await request("/api/usage");
  check(
    "usage owners",
    usage.res.ok && Array.isArray(usage.data?.agents) && Array.isArray(usage.data?.owners),
    `owners=${usage.data?.owners?.length ?? "?"}`,
  );
  const deleted = await request("/api/agents/deleted");
  check(
    "deleted agents",
    deleted.res.ok && Array.isArray(deleted.data?.agents),
    `deleted=${deleted.data?.agents?.length ?? "?"}`,
  );
  const usageWs = await request("/api/workspaces/usage");
  check(
    "workspace usage",
    usageWs.res.ok && Array.isArray(usageWs.data?.workspaces),
    `workspaces=${usageWs.data?.workspaces?.length ?? "?"}`,
  );
  const search = await request(`/api/search?q=${encodeURIComponent("agent")}&limit=5`);
  check(
    "matrix search",
    search.res.ok && Array.isArray(search.data?.results),
    `source=${search.data?.source ?? "?"} results=${search.data?.results?.length ?? "?"}`,
  );
  const tasks = await request("/api/tasks");
  check(
    "tasks",
    tasks.res.ok && Array.isArray(tasks.data?.tasks),
    `tasks=${tasks.data?.tasks?.length ?? "?"}`,
  );
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
