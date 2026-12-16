// Repeatable auth/tenant/grants/approvals/tasks smoke.
// Requires the app to be running and auth enabled. Never prints tokens.
//
//   node scripts/smoke-auth.mjs
//   AGENT_IM_BASE_URL=http://127.0.0.1:8790 node scripts/smoke-auth.mjs

import "../engine/src/config.mjs";
const base = process.env.AGENT_IM_BASE_URL ?? "http://127.0.0.1:8790";
const adminUser = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
if (!adminUser || !adminPassword) {
  console.error("AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD are required");
  process.exit(2);
}

const suffix = Date.now();
const memberName = `smoke${suffix}`;
const memberPassword = `smoke-password-${suffix}`;
let failed = 0;
let adminToken = null;
let memberToken = null;
let memberId = null;
let agentId = null;
let roomId = null;
let createdRoomId = null;
let baseGrants = [];
const taskIds = [];

function check(name, ok, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function readJson(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function request(path, { method = "GET", body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { res, data: await readJson(res) };
}

const get = (path, token) => request(path, { token });
const post = (path, body, token) => request(path, { method: "POST", body: body ?? {}, token });
const patch = (path, body, token) => request(path, { method: "PATCH", body, token });
const del = (path, token) => request(path, { method: "DELETE", token });

try {
  const login = await post("/api/auth/login", { username: adminUser, password: adminPassword });
  adminToken = login.data?.token;
  check("admin login", login.res.status === 200 && Boolean(adminToken));
  if (!adminToken) {
    console.error(
      `SMOKE ABORT: admin login failed for "${adminUser}". ` +
        "Set AGENT_IM_ADMIN_USER / AGENT_IM_ADMIN_PASSWORD to the admin credentials of the running instance.",
    );
    process.exit(1);
  }

  const me = await get("/api/auth/me");
  check("auth/me public", me.res.status === 200 && me.data?.enabled === true);
  const anon = await get("/api/bootstrap");
  check("bootstrap anonymous 401", anon.res.status === 401);

  const sessions = await get("/api/auth/sessions", adminToken);
  check("admin session list", sessions.res.status === 200 && sessions.data?.sessions?.length > 0);

  const boot = await get("/api/bootstrap", adminToken);
  const agent = boot.data?.agents?.find((item) => item.name === "script-peer") ?? boot.data?.agents?.[0];
  // Pick a room that actually contains the chosen agent; the first room in
  // bootstrap is not stable when multiple pilot/test rooms exist.
  const taskRoom =
    boot.data?.rooms?.find((room) => room.memberIds?.includes(agent?.id)) ?? boot.data?.rooms?.[0];
  roomId = taskRoom?.id ?? null;
  agentId = agent?.id ?? null;
  const grantsRes = agentId
    ? await get(`/api/agents/${encodeURIComponent(agentId)}/grants`, adminToken)
    : null;
  baseGrants = grantsRes?.data?.grants ?? [];
  if (agentId && !roomId) {
    const room = await post(
      "/api/rooms",
      { kind: "group", name: `smoke room ${suffix}`, agentIds: [agentId] },
      adminToken,
    );
    roomId = room.data?.room?.id ?? null;
    createdRoomId = roomId;
  }
  check("admin bootstrap has agent+room", Boolean(agentId && roomId));

  const created = await post(
    "/api/users",
    {
      username: memberName,
      password: memberPassword,
      displayName: "Smoke Member",
      role: "member",
      tenantId: "default",
    },
    adminToken,
  );
  memberId = created.data?.user?.id;
  check("create member", created.res.status === 200 && Boolean(memberId));

  const memberLogin = await post("/api/auth/login", {
    username: memberName,
    password: memberPassword,
  });
  memberToken = memberLogin.data?.token;
  check("member login", memberLogin.res.status === 200 && Boolean(memberToken));

  const memberBoot = await get("/api/bootstrap", memberToken);
  check(
    "member sees no rooms/agents",
    memberBoot.res.status === 200 &&
      memberBoot.data?.rooms?.length === 0 &&
      memberBoot.data?.agents?.length === 0,
  );
  const memberSearch = await get("/api/search?q=test", memberToken);
  check("member search empty", memberSearch.res.status === 200 && memberSearch.data?.results?.length === 0);
  for (const path of ["/api/audit", "/api/logs/summary", "/api/turns", "/api/admin/backups"]) {
    const denied = await get(path, memberToken);
    check(`member denied ${path}`, denied.res.status === 403);
  }

  const viewGrant = await patch(
    `/api/agents/${encodeURIComponent(agentId)}`,
    { grants: [{ subjectId: memberId, capability: "view" }] },
    adminToken,
  );
  check("grant view", viewGrant.res.status === 200);
  const grantedBoot = await get("/api/bootstrap", memberToken);
  check(
    "member sees granted agent",
    grantedBoot.data?.agents?.some((item) => item.id === agentId),
  );

  const viewManage = await patch(
    `/api/agents/${encodeURIComponent(agentId)}`,
    { allowPeerDm: false },
    memberToken,
  );
  check("view grant cannot manage", viewManage.res.status === 403);

  const adminGrant = await patch(
    `/api/agents/${encodeURIComponent(agentId)}`,
    { grants: [{ subjectId: memberId, capability: "admin" }] },
    adminToken,
  );
  check("grant admin", adminGrant.res.status === 200);
  const manage = await patch(
    `/api/agents/${encodeURIComponent(agentId)}`,
    { allowPeerDm: false },
    memberToken,
  );
  check("admin grant can manage", manage.res.status === 200);
  await patch(`/api/agents/${encodeURIComponent(agentId)}`, { allowPeerDm: true, grants: [] }, adminToken);

  const dir = await get("/api/rooms/directory", memberToken);
  check(
    "member directory contains no joined rooms",
    dir.res.status === 200 &&
      Array.isArray(dir.data?.rooms) &&
      dir.data.rooms.every((room) => !room.isMember),
  );
  const enter = await get(`/api/rooms/${encodeURIComponent(roomId)}/messages`, memberToken);
  check("member cannot enter room", enter.res.status === 404);

  const taskA = await post(
    "/api/tasks",
    {
      title: `smoke dep A ${suffix}`,
      owner: agentId,
      roomId,
      dueAt: new Date(Date.now() + 600_000).toISOString(),
    },
    adminToken,
  );
  taskIds.push(taskA.data?.id);
  const taskB = await post(
    "/api/tasks",
    {
      title: `smoke dep B ${suffix}`,
      owner: agentId,
      roomId,
      dueAt: new Date(Date.now() + 600_000).toISOString(),
      dependsOn: [taskA.data?.id],
    },
    adminToken,
  );
  taskIds.push(taskB.data?.id);
  check("task dependency stored", taskB.data?.dependsOn?.[0] === taskA.data?.id);
  const blocked = await post(`/api/tasks/${encodeURIComponent(taskB.data.id)}/dispatch`, {}, adminToken);
  check("task dispatch blocked by dependency", blocked.res.status === 409);
  await patch(`/api/tasks/${encodeURIComponent(taskA.data.id)}`, { status: "done" }, adminToken);

  const approval = await post(
    "/api/approvals",
    {
      agentId,
      roomId,
      tool: `smoke-tool-${suffix}`,
      risk: "high",
      options: ["A", "B"],
      timeoutMs: 60_000,
    },
    adminToken,
  );
  check("create approval", approval.res.status === 200 && approval.data?.approval?.status === "pending");
  const alerts = await get("/api/alerts", adminToken);
  check(
    "pending approval in alerts",
    alerts.data?.pendingApprovals?.some((item) => item.id === approval.data.approval.id),
  );
  const decided = await post(
    `/api/approvals/${encodeURIComponent(approval.data.approval.id)}/decide`,
    { action: "allow", alwaysAllow: true, choice: ["A"] },
    adminToken,
  );
  check(
    "approval allow + always",
    decided.res.status === 200 &&
      decided.data?.approval?.status === "approved" &&
      decided.data.approval.choice?.[0] === "A",
  );

  const backups = await get("/api/admin/backups", adminToken);
  check("admin backup list", backups.res.status === 200 && Array.isArray(backups.data?.backups));

  const wrong = [];
  for (let i = 0; i < 5; i += 1) {
    wrong.push(await post("/api/auth/login", { username: `nobody-${suffix}`, password: "wrong" }));
  }
  const limited = await post("/api/auth/login", { username: `nobody-${suffix}`, password: "wrong" });
  check("login rate limit", limited.res.status === 429 && Boolean(limited.res.headers.get("retry-after")));

  const logout = await post("/api/auth/logout", {}, memberToken);
  check("member logout", logout.res.status === 200);
  memberToken = null;
} catch (err) {
  failed += 1;
  console.error(`ERROR ${err.message}`);
} finally {
  for (const id of taskIds) {
    if (id && adminToken) {
      await patch(`/api/tasks/${encodeURIComponent(id)}`, { status: "cancelled" }, adminToken).catch(
        () => {},
      );
    }
  }
  if (adminToken && agentId) {
    await patch(`/api/agents/${encodeURIComponent(agentId)}`, { grants: baseGrants }, adminToken).catch(
      () => {},
    );
  }
  if (adminToken && createdRoomId) {
    await del(`/api/rooms/${encodeURIComponent(createdRoomId)}`, adminToken).catch(() => {});
  }
  if (memberToken) await post("/api/auth/logout", {}, memberToken).catch(() => {});
  if (adminToken && memberId) {
    await del(`/api/users/${encodeURIComponent(memberId)}`, adminToken).catch(() => {});
  }
  if (adminToken) await post("/api/auth/logout", {}, adminToken).catch(() => {});
}

console.log(`\n${failed === 0 ? "SMOKE PASS" : `SMOKE FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
