// Repeatable HTTP smoke/pilot for the self-growing task graph (D2c).
//
// Run after D2a wires the graph write routes:
//   AGENT_IM_ADMIN_PASSWORD=... node scripts/smoke-task-graph.mjs
//   AGENT_IM_BASE=http://127.0.0.1:8890 AGENT_IM_ADMIN_PASSWORD=... node scripts/smoke-task-graph.mjs
//   node scripts/smoke-task-graph.mjs --dry-run   # read-only fixture check
//
// Fixture assumptions:
// - the app is running with auth enabled, against a reachable Matrix/Tuwunel;
// - AGENT_IM_ADMIN_USER / AGENT_IM_ADMIN_PASSWORD belong to an admin user;
// - bootstrap lists at least one non-deleted agent and a room containing it.
//   Bootstrap rooms are membership-filtered, so the admin is always a member of
//   the selected room; override room ids must also be visible in bootstrap.
// Optional overrides: AGENT_IM_AGENT_ID, AGENT_IM_ROOM_ID, AGENT_IM_VERIFIER_AGENT_ID,
// AGENT_IM_HTTP_TIMEOUT_MS (default 20000).
//
// The script never deletes rooms or data. On failure it cancels the tasks it
// created (best effort); successful runs leave the fixtures for inspection.
// It never prints tokens.

import "../engine/src/config.mjs";
const base = (process.env.AGENT_IM_BASE ?? process.env.AGENT_IM_BASE_URL ?? "http://127.0.0.1:8790").replace(
  /\/+$/,
  "",
);
const adminUser = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
if (!adminUser || !adminPassword) {
  console.error("AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD are required");
  process.exit(2);
}
const httpTimeoutRaw = Number(process.env.AGENT_IM_HTTP_TIMEOUT_MS);
const httpTimeoutMs = Number.isFinite(httpTimeoutRaw) && httpTimeoutRaw > 0 ? httpTimeoutRaw : 20_000;
const dryRun = process.argv.includes("--dry-run");
const suffix = Date.now();
const idempotencyKey = `smoke-task-graph-${suffix}`;

let adminToken = null;
let failed = 0;
let checks = 0;
let mustFailure = false;
const createdTaskIds = [];
let claimedTaskId = null;
let claimedAgentId = null;

function usage() {
  console.log(`Usage: node scripts/smoke-task-graph.mjs [--dry-run]

Environment:
  AGENT_IM_BASE            default http://127.0.0.1:8790
  AGENT_IM_ADMIN_USER      required
  AGENT_IM_ADMIN_PASSWORD  required
  AGENT_IM_AGENT_ID        optional fixture agent override
  AGENT_IM_ROOM_ID         optional fixture room override
  AGENT_IM_VERIFIER_AGENT_ID optional verifier override
  AGENT_IM_HTTP_TIMEOUT_MS per-request timeout, default 20000

Requires a running app + Matrix, an admin account, and at least one agent/room.
--dry-run logs in, reads bootstrap/graph, prints the fixture, and makes no domain
writes (the login/logout session is still recorded by the auth store).`);
}

function check(name, ok, detail = "") {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

function must(name, ok, detail = "") {
  if (!check(name, ok, detail)) {
    mustFailure = true;
    throw new Error(name);
  }
}

async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function request(path, { method = "GET", body, token, headers = {} } = {}) {
  const merged = { ...headers };
  if (body !== undefined) merged["Content-Type"] = "application/json";
  if (token) merged.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers: merged,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(httpTimeoutMs),
  });
  return { res, data: await readJson(res) };
}

const get = (path, token) => request(path, { token });
const post = (path, body, token, headers) =>
  request(path, { method: "POST", body: body ?? {}, token, headers });
const patch = (path, body, token) => request(path, { method: "PATCH", body, token });

const isOk = (result) => result.res.status >= 200 && result.res.status < 300;
const enc = encodeURIComponent;
const detailOf = (result) => {
  const message = result.data?.error ?? result.data?.message ?? "";
  return `HTTP ${result.res.status}${message ? `: ${message}` : ""}`;
};

function extractTask(data) {
  if (!data || typeof data !== "object") return null;
  if (data.task && typeof data.task === "object") return data.task;
  if (data.parent && typeof data.parent === "object") return data.parent;
  if (data.id) return data;
  return null;
}

function extractChildIds(data) {
  const lists = [data?.children, data?.tasks, data?.created].filter(Array.isArray);
  const ids = lists.flatMap((list) => list.map((item) => item?.id ?? item?.task?.id)).filter(Boolean);
  return [...new Set(ids)];
}

function verificationVerdict(task) {
  const verification = task?.verification;
  if (!verification) return "";
  return String(verification.verdict ?? verification.result ?? verification.status ?? "")
    .trim()
    .toLowerCase();
}

function verificationRecorded(task) {
  return Boolean(task?.verification) || Boolean(task?.verifiedAt);
}

async function fetchTasks() {
  const result = await get("/api/tasks", adminToken);
  if (!isOk(result)) throw new Error(`GET /api/tasks failed: ${detailOf(result)}`);
  return result.data?.tasks ?? [];
}

async function fetchTask(taskId) {
  const tasks = await fetchTasks();
  return tasks.find((task) => task.id === taskId) ?? null;
}

async function fetchGraph() {
  const result = await get("/api/tasks/graph", adminToken);
  if (!isOk(result)) throw new Error(`GET /api/tasks/graph failed: ${detailOf(result)}`);
  return { graph: result.data?.graph ?? {}, tasks: result.data?.tasks ?? [] };
}

function pickFixture(bootstrap) {
  const agents = (bootstrap?.agents ?? []).filter((agent) => agent?.id);
  const rooms = (bootstrap?.rooms ?? []).filter((room) => room?.id);
  const usable = (agent) =>
    Boolean(agent) && agent.paused !== true && agent.status !== "offline" && agent.hostStatus !== "offline";
  const agentById = (id) => agents.find((agent) => agent.id === id) ?? null;
  // Prefer an active/idle agent for the claim step: paused or offline owners
  // make claim dispatch return 409 even though the claim is persisted.
  const agent =
    (process.env.AGENT_IM_AGENT_ID ? agentById(process.env.AGENT_IM_AGENT_ID) : null) ??
    agents.find((item) => usable(item) && item.status === "idle") ??
    agents.find((item) => usable(item)) ??
    agents.find((item) => item.paused !== true) ??
    agents[0] ??
    null;
  const room =
    (process.env.AGENT_IM_ROOM_ID ? rooms.find((item) => item.id === process.env.AGENT_IM_ROOM_ID) : null) ??
    rooms.find((item) => item.kind === "group" && item.memberIds?.includes(agent?.id)) ??
    rooms.find((item) => item.memberIds?.includes(agent?.id)) ??
    null;
  const explicitVerifier = process.env.AGENT_IM_VERIFIER_AGENT_ID
    ? agentById(process.env.AGENT_IM_VERIFIER_AGENT_ID)
    : null;
  // Verification requires an independent verifier who is a member of the task
  // room. Fall back to the admin identity (no agentId) when no second room
  // agent exists; admin verification is a supported D2a path.
  const canVerify = (item) =>
    Boolean(item) && item.id !== agent?.id && Boolean(room?.memberIds?.includes(item.id));
  const verifier =
    (canVerify(explicitVerifier) ? explicitVerifier : null) ??
    agents.find((item) => canVerify(item) && usable(item)) ??
    agents.find((item) => canVerify(item)) ??
    null;
  return { agent, room, verifier };
}

async function cleanup() {
  if (!adminToken) return;
  if (failed > 0 && claimedTaskId && claimedAgentId) {
    await post(`/api/tasks/${enc(claimedTaskId)}/release`, { agentId: claimedAgentId }, adminToken).catch(
      () => {},
    );
  }
  if (failed > 0) {
    for (const id of createdTaskIds) {
      if (!id) continue;
      await patch(`/api/tasks/${enc(id)}`, { status: "cancelled" }, adminToken).catch(() => {});
    }
  }
  await post("/api/auth/logout", {}, adminToken).catch(() => {});
  adminToken = null;
}

async function run() {
  const login = await post("/api/auth/login", { username: adminUser, password: adminPassword });
  adminToken = login.data?.token;
  must("admin login", isOk(login) && Boolean(adminToken), detailOf(login));

  const bootstrap = await get("/api/bootstrap", adminToken);
  must("admin bootstrap", isOk(bootstrap), detailOf(bootstrap));
  const { agent, room, verifier } = pickFixture(bootstrap.data);
  const fixtureOk = Boolean(agent?.id && room?.id && room.memberIds?.includes(agent.id));
  must(
    "fixture agent + room",
    fixtureOk,
    fixtureOk
      ? `agent=${agent.id} room=${room.id} verifier=${verifier?.id ?? "admin"}`
      : "bootstrap needs an agent that is a member of a room",
  );

  const graphProbe = await fetchGraph();
  if (dryRun) {
    console.log(`DRY RUN fixture: agent=${agent.id} room=${room.id} verifier=${verifier?.id ?? "admin"}`);
    console.log(
      `DRY RUN graph: ${graphProbe.tasks.length} visible tasks, ${graphProbe.graph.nodes?.length ?? 0} nodes`,
    );
    console.log("DRY RUN planned steps:");
    console.log("  1. create parent task with acceptance");
    console.log(`  2. decompose into 2 children (idempotencyKey=${idempotencyKey}) + replay the same key`);
    console.log("  3. inspect GET /api/tasks/graph (children/ready/waitingOnChildren)");
    console.log("  4. claim a child, release it, reject self-verification");
    console.log("  5. verify one child fail twice (blocked) and one child pass");
    console.log(
      "  6. ensure parent room reuse, provision+archive a dedicated room, refuse shared-room archive",
    );
    console.log("  7. create + link an artifact (taskId only)");
    console.log("  8. re-read graph/tasks and assert final states");
    return;
  }

  // 1. Parent task with acceptance.
  const parentRes = await post(
    "/api/tasks",
    {
      title: `smoke parent ${suffix}`,
      owner: agent.id,
      roomId: room.id,
      acceptance: { text: `smoke parent acceptance ${suffix}`, requireArtifact: true },
    },
    adminToken,
  );
  const parentTask = extractTask(parentRes.data);
  const parentId = parentTask?.id ?? null;
  if (parentId) createdTaskIds.push(parentId);
  must("create parent task", isOk(parentRes) && Boolean(parentId), detailOf(parentRes));
  const parentAcceptance = parentTask?.acceptance;
  check(
    "parent acceptance persisted",
    Boolean(
      parentAcceptance &&
      (typeof parentAcceptance === "string" ? parentAcceptance.trim() : parentAcceptance.text),
    ),
    JSON.stringify(parentAcceptance ?? null),
  );

  // 2. Decompose into two children. D2a reads body.idempotencyKey (the header
  // is kept for compatibility but ignored), and children inherit the parent's
  // room, so no roomId is sent.
  const childrenSpec = [
    {
      title: `smoke child fail ${suffix}`,
      owner: agent.id,
      acceptance: { text: `smoke fail-path acceptance ${suffix}`, requireArtifact: true },
      kind: "task",
    },
    {
      title: `smoke child pass ${suffix}`,
      owner: agent.id,
      acceptance: { text: `smoke pass-path acceptance ${suffix}` },
      kind: "task",
    },
  ];
  const decomposeBody = { children: childrenSpec, idempotencyKey };
  const decomposeRes = await post(`/api/tasks/${enc(parentId)}/decompose`, decomposeBody, adminToken, {
    "Idempotency-Key": idempotencyKey,
  });
  must("decompose accepted", isOk(decomposeRes), detailOf(decomposeRes));
  check(
    "first decompose not replayed",
    decomposeRes.data?.replayed === false,
    `replayed=${decomposeRes.data?.replayed}`,
  );
  let childIds = extractChildIds(decomposeRes.data);
  if (childIds.length < 2) {
    const tasks = await fetchTasks();
    childIds = tasks.filter((task) => task.parentId === parentId).map((task) => task.id);
  }
  createdTaskIds.push(...childIds);
  const [failChildId, passChildId] = childIds;
  must(
    "two children created",
    childIds.length === 2 && Boolean(failChildId && passChildId),
    `children=${childIds.length}`,
  );

  // Replay the exact same decomposition: the idempotency key must return the
  // recorded children instead of creating duplicates.
  const replayRes = await post(`/api/tasks/${enc(parentId)}/decompose`, decomposeBody, adminToken, {
    "Idempotency-Key": idempotencyKey,
  });
  must("decompose replay accepted", isOk(replayRes), detailOf(replayRes));
  const replayIds = extractChildIds(replayRes.data);
  check(
    "decompose replay flagged",
    replayRes.data?.replayed === true,
    `replayed=${replayRes.data?.replayed}`,
  );
  check(
    "decompose replay returns same children",
    replayIds.length === childIds.length && childIds.every((id) => replayIds.includes(id)),
    `first=${JSON.stringify(childIds)} replay=${JSON.stringify(replayIds)}`,
  );
  const tasksAfterReplay = await fetchTasks();
  const childrenAfterReplay = tasksAfterReplay.filter((task) => task.parentId === parentId);
  check(
    "decompose replay creates no duplicates",
    childrenAfterReplay.length === childIds.length,
    `children=${childrenAfterReplay.length}`,
  );

  // 3. Graph projection before any claim.
  const before = await fetchGraph();
  const parentGraphTask = before.tasks.find((task) => task.id === parentId) ?? null;
  const parentBlocked = (before.graph.blocked ?? []).find((entry) => entry.taskId === parentId) ?? null;
  check(
    "graph has parent",
    before.graph.nodes?.includes(parentId),
    `nodes=${before.graph.nodes?.length ?? 0}`,
  );
  check("parent became group", parentGraphTask?.kind === "group", `kind=${parentGraphTask?.kind}`);
  const parentChildren = before.graph.children?.[parentId] ?? [];
  check(
    "graph parent/child edges",
    childIds.every((id) => parentChildren.includes(id)) &&
      childIds.every((id) => before.graph.parents?.[id] === parentId),
    `children=${JSON.stringify(parentChildren)}`,
  );
  check(
    "parent waits on children",
    Boolean(parentBlocked?.waitingOnChildren?.length),
    JSON.stringify(parentBlocked ?? null),
  );
  check(
    "children ready before claim",
    childIds.every((id) => before.graph.ready?.includes(id)),
    `ready=${JSON.stringify(before.graph.ready ?? [])}`,
  );

  // 4. Claim a child for the fixture agent, then release it so the same agent
  // can act as an independent verifier when the fixture has only one agent.
  const claimRes = await post(
    `/api/tasks/${enc(failChildId)}/claim`,
    { agentId: agent.id, ttlMs: 15 * 60_000 },
    adminToken,
  );
  // D2a persists the claim before dispatch; a paused/offline owner makes the
  // wake-up fail with 409/502 but the returned task already holds the claim.
  const claimTask = extractTask(claimRes.data);
  const claimPersisted = claimTask?.claim?.agentId === agent.id;
  must(
    "claim child",
    isOk(claimRes) || ([409, 502].includes(claimRes.res.status) && claimPersisted),
    detailOf(claimRes),
  );
  const claimedTask = claimTask ?? (await fetchTask(failChildId));
  claimedTaskId = failChildId;
  claimedAgentId = agent.id;
  check(
    "claim recorded for agent",
    claimedTask?.claim?.agentId === agent.id || claimedTask?.assignee === agent.id,
    JSON.stringify({ claim: claimedTask?.claim ?? null, assignee: claimedTask?.assignee ?? null }),
  );
  const releaseRes = await post(`/api/tasks/${enc(failChildId)}/release`, { agentId: agent.id }, adminToken);
  // Only a known "claim already gone" 409 is tolerated; 404 must fail so a
  // missing release route cannot masquerade as success.
  const releaseError = String(releaseRes.data?.error ?? "");
  const claimGone = releaseRes.res.status === 409 && /not claimed|expired/i.test(releaseError);
  check("release claim", isOk(releaseRes) || claimGone, detailOf(releaseRes));
  if (isOk(releaseRes) || claimGone) {
    claimedTaskId = null;
    claimedAgentId = null;
  }

  // 5. Verify fail path and pass path. A leaf must be awaiting verification;
  // the admin PATCH moves it there (the agent DONE path would do this in a
  // real run). The verifier is an independent room agent when available,
  // otherwise the admin identity (agentId omitted) which D2a allows.
  const verifierPart = verifier ? { agentId: verifier.id } : {};
  const failAwaiting = await patch(`/api/tasks/${enc(failChildId)}`, { status: "awaiting" }, adminToken);
  must("fail child awaiting", isOk(failAwaiting), detailOf(failAwaiting));

  // The owner/claimant agent must not verify its own task.
  const selfVerify = await post(
    `/api/tasks/${enc(failChildId)}/verify`,
    { agentId: agent.id, verdict: "pass", evidence: "self verification must fail" },
    adminToken,
  );
  check(
    "self verification rejected",
    selfVerify.res.status === 409 && /independent/i.test(String(selfVerify.data?.error ?? "")),
    detailOf(selfVerify),
  );

  const failVerify = await post(
    `/api/tasks/${enc(failChildId)}/verify`,
    { ...verifierPart, verdict: "fail", evidence: `smoke negative evidence ${suffix}` },
    adminToken,
  );
  must("verify fail path accepted", isOk(failVerify), detailOf(failVerify));
  const failTask = await fetchTask(failChildId);
  const failVerdict = verificationVerdict(failTask);
  check(
    "fail verification recorded",
    verificationRecorded(failTask) || failTask?.status === "blocked",
    `status=${failTask?.status} verdict=${failVerdict || "—"}`,
  );

  // A second failure must escalate the task to blocked + needsAttention.
  const failAgainAwaiting = await patch(`/api/tasks/${enc(failChildId)}`, { status: "awaiting" }, adminToken);
  must("fail child awaiting again", isOk(failAgainAwaiting), detailOf(failAgainAwaiting));
  const failAgain = await post(
    `/api/tasks/${enc(failChildId)}/verify`,
    { ...verifierPart, verdict: "fail", evidence: `smoke second failure ${suffix}` },
    adminToken,
  );
  must("second verify fail accepted", isOk(failAgain), detailOf(failAgain));
  const failBlocked = await fetchTask(failChildId);
  check(
    "two failures block fail child",
    failBlocked?.status === "blocked" ||
      Number(failBlocked?.verificationFailures) >= 2 ||
      failBlocked?.needsAttention === true,
    `status=${failBlocked?.status} failures=${failBlocked?.verificationFailures ?? "—"}`,
  );

  const passAwaiting = await patch(`/api/tasks/${enc(passChildId)}`, { status: "awaiting" }, adminToken);
  must("pass child awaiting", isOk(passAwaiting), detailOf(passAwaiting));
  const passVerify = await post(
    `/api/tasks/${enc(passChildId)}/verify`,
    { ...verifierPart, verdict: "pass", evidence: `smoke positive evidence ${suffix}` },
    adminToken,
  );
  must("verify pass path accepted", isOk(passVerify), detailOf(passVerify));
  const passTask = await fetchTask(passChildId);
  const passVerdict = verificationVerdict(passTask);
  check(
    "pass verification or done",
    Boolean(passTask?.verifiedAt) ||
      passTask?.status === "done" ||
      ["pass", "passed", "ok", "met", "verified"].includes(passVerdict),
    `status=${passTask?.status} verdict=${passVerdict || "—"}`,
  );

  // 6. Ensure a room for the already-bound parent (reuse), then provision and
  // archive a dedicated room on a second, unbound task.
  const ensureParent = await post(`/api/tasks/${enc(parentId)}/room`, {}, adminToken);
  check(
    "bound parent room reuses existing room",
    isOk(ensureParent) && ensureParent.data?.action === "reuse",
    detailOf(ensureParent),
  );

  const roomTaskRes = await post(
    "/api/tasks",
    { title: `smoke room task ${suffix}`, owner: agent.id },
    adminToken,
  );
  const roomTask = extractTask(roomTaskRes.data);
  const roomTaskId = roomTask?.id ?? null;
  if (roomTaskId) createdTaskIds.push(roomTaskId);
  must("create unbound room task", isOk(roomTaskRes) && Boolean(roomTaskId), detailOf(roomTaskRes));

  const ensureRoom = await post(`/api/tasks/${enc(roomTaskId)}/room`, {}, adminToken);
  must("ensure task room", isOk(ensureRoom), detailOf(ensureRoom));
  // The provisioned room may not include the admin; prefer the route's own
  // task/room payload over a follow-up GET.
  const ensureTask = extractTask(ensureRoom.data) ?? (await fetchTask(roomTaskId));
  const provisionedRoomId =
    ensureRoom.data?.room?.id ??
    ensureRoom.data?.roomId ??
    ensureRoom.data?.task?.roomId ??
    ensureTask?.roomId ??
    null;
  check("task room bound", Boolean(provisionedRoomId), `roomId=${provisionedRoomId ?? "—"}`);
  // Explicit only: action:"create" can still come back with existing:true and
  // roomProvisioned:false, which must be treated as a shared room.
  const dedicated =
    ensureTask?.roomProvisioned === true ||
    ensureRoom.data?.task?.roomProvisioned === true ||
    ensureRoom.data?.roomProvisioned === true;
  check(
    "new unbound task provisioned a room",
    dedicated,
    `action=${ensureRoom.data?.action ?? "—"} roomProvisioned=${ensureRoom.data?.roomProvisioned ?? "—"}`,
  );

  const doneRoom = await patch(`/api/tasks/${enc(roomTaskId)}`, { status: "done" }, adminToken);
  check("room task done", isOk(doneRoom), detailOf(doneRoom));
  const archiveRoom = await post(`/api/tasks/${enc(roomTaskId)}/room/archive`, {}, adminToken);
  const archivedTask =
    extractTask(archiveRoom.data) ?? extractTask(doneRoom.data) ?? (await fetchTask(roomTaskId));
  if (dedicated) {
    check(
      "archive dedicated task room",
      isOk(archiveRoom) && archiveRoom.data?.archived === true,
      detailOf(archiveRoom),
    );
    check(
      "task archive recorded",
      Boolean(archivedTask?.archivedAt),
      `archivedAt=${archivedTask?.archivedAt ?? "—"}`,
    );
  } else {
    // A shared/project room must never be archived; an explicit 409 is the
    // safe outcome when ensure reused something it did not provision.
    check(
      "non-provisioned room archive refused safely",
      archiveRoom.res.status === 409 && /shared|provisioned/i.test(String(archiveRoom.data?.error ?? "")),
      detailOf(archiveRoom),
    );
  }
  if (provisionedRoomId) {
    const roomRes = await get(`/api/admin/rooms/${enc(provisionedRoomId)}`, adminToken);
    check("task room still exists (never deleted)", isOk(roomRes), detailOf(roomRes));
  }

  // A done task bound to the shared fixture room must not be able to archive
  // it; the room stays intact.
  const sharedTaskRes = await post(
    "/api/tasks",
    { title: `smoke shared room task ${suffix}`, owner: agent.id, roomId: room.id },
    adminToken,
  );
  const sharedTask = extractTask(sharedTaskRes.data);
  const sharedTaskId = sharedTask?.id ?? null;
  if (sharedTaskId) createdTaskIds.push(sharedTaskId);
  must("create shared-room task", isOk(sharedTaskRes) && Boolean(sharedTaskId), detailOf(sharedTaskRes));
  const sharedDone = await patch(`/api/tasks/${enc(sharedTaskId)}`, { status: "done" }, adminToken);
  must("shared-room task done", isOk(sharedDone), detailOf(sharedDone));
  const sharedArchive = await post(`/api/tasks/${enc(sharedTaskId)}/room/archive`, {}, adminToken);
  check(
    "shared room archive refused",
    sharedArchive.res.status === 409 && /shared|provisioned/i.test(String(sharedArchive.data?.error ?? "")),
    detailOf(sharedArchive),
  );
  const sharedTaskFresh = await fetchTask(sharedTaskId);
  check(
    "shared task not archived",
    !sharedTaskFresh?.archivedAt,
    `archivedAt=${sharedTaskFresh?.archivedAt ?? "—"}`,
  );
  const sharedRoomRes = await get(`/api/admin/rooms/${enc(room.id)}`, adminToken);
  check("shared fixture room intact", isOk(sharedRoomRes), detailOf(sharedRoomRes));

  // 7. Create and link an artifact. taskId alone is enough; roomId would add a
  // room-membership requirement for the admin.
  const artifactRes = await post(
    "/api/artifacts",
    {
      taskId: parentId,
      kind: "url",
      ref: `https://example.invalid/agentim-smoke-${suffix}`,
      title: `smoke artifact ${suffix}`,
    },
    adminToken,
  );
  const artifactId = artifactRes.data?.artifact?.id ?? artifactRes.data?.id ?? null;
  must("create artifact", isOk(artifactRes) && Boolean(artifactId), detailOf(artifactRes));
  const linkRes = await post(`/api/tasks/${enc(parentId)}/artifacts`, { artifactId }, adminToken);
  check("link artifact to task", isOk(linkRes), detailOf(linkRes));
  const parentAfterLink = await fetchTask(parentId);
  check(
    "artifact id persisted on task",
    Boolean(parentAfterLink?.artifactIds?.includes(artifactId)),
    JSON.stringify(parentAfterLink?.artifactIds ?? []),
  );

  // 8. Final graph/task state.
  const after = await fetchGraph();
  const finalParent = after.tasks.find((task) => task.id === parentId) ?? null;
  const finalChildren = after.graph.children?.[parentId] ?? [];
  const finalParentBlocked = (after.graph.blocked ?? []).find((entry) => entry.taskId === parentId) ?? null;
  const finalFail = after.tasks.find((task) => task.id === failChildId) ?? null;
  const finalPass = after.tasks.find((task) => task.id === passChildId) ?? null;
  check("final parent is group", finalParent?.kind === "group", `kind=${finalParent?.kind}`);
  check(
    "final graph keeps children",
    childIds.every((id) => finalChildren.includes(id)) &&
      childIds.every((id) => after.graph.parents?.[id] === parentId),
    `children=${JSON.stringify(finalChildren)}`,
  );
  check(
    "final parent not ready",
    !after.graph.ready?.includes(parentId),
    `ready=${JSON.stringify(after.graph.ready ?? [])}`,
  );
  check(
    "final parent still waits on unfinished child",
    !finalParentBlocked || Boolean(finalParentBlocked.waitingOnChildren?.length),
    JSON.stringify(finalParentBlocked ?? null),
  );
  check(
    "final pass child verified/done",
    Boolean(finalPass?.verifiedAt) || finalPass?.status === "done" || finalPass?.status === "awaiting",
    `status=${finalPass?.status} verifiedAt=${finalPass?.verifiedAt ?? "—"}`,
  );
  check(
    "final fail child blocked after two failures",
    finalFail?.status === "blocked",
    `status=${finalFail?.status} failures=${finalFail?.verificationFailures ?? "—"}`,
  );
  check(
    "final fail child recorded",
    verificationRecorded(finalFail) || finalFail?.status === "blocked",
    `status=${finalFail?.status}`,
  );
  check(
    "final parent artifact persisted",
    Boolean(finalParent?.artifactIds?.includes(artifactId)),
    JSON.stringify(finalParent?.artifactIds ?? []),
  );
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  usage();
  process.exit(0);
}

if (!adminPassword) {
  console.error("AGENT_IM_ADMIN_PASSWORD is required (set it to the admin password).");
  usage();
  process.exit(2);
}

try {
  await run();
} catch (err) {
  if (!mustFailure) failed += 1;
  mustFailure = false;
  console.error(`ERROR ${err.message}`);
} finally {
  await cleanup();
}

if (dryRun) {
  console.log(
    `\n${failed === 0 ? "DRY RUN PASS" : `DRY RUN FAIL (${failed})`} (${checks - failed}/${checks})`,
  );
} else {
  console.log(`\n${failed === 0 ? "SMOKE PASS" : `SMOKE FAIL (${failed})`} (${checks - failed}/${checks})`);
  if (failed === 0) console.log(`fixtures left for inspection: ${createdTaskIds.filter(Boolean).join(", ")}`);
}
process.exit(failed === 0 ? 0 : 1);
