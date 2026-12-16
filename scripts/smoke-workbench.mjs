// HTTP smoke for the agent workbench P1 workspace/lease API.
//
//   AGENT_IM_ADMIN_PASSWORD=... node scripts/smoke-workbench.mjs
//   AGENT_IM_BASE=http://127.0.0.1:8890 AGENT_IM_ADMIN_PASSWORD=... node scripts/smoke-workbench.mjs
//
// Requires a running app + Matrix with auth enabled, an admin account, and at
// least one agent that is a member of a room. The script creates a temporary
// folder workspace outside the app data dir, one task that claims it, and a
// second task that is blocked on the same workspace (to exercise
// workspace_busy). It releases/cancels what it created and removes the temp
// folder. It never prints tokens.

import "../engine/src/config.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = (process.env.AGENT_IM_BASE ?? process.env.AGENT_IM_BASE_URL ?? "http://127.0.0.1:8790").replace(
  /\/+$/,
  "",
);
const adminUser = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
const agentOverride = String(process.env.AGENT_IM_AGENT_ID ?? "").trim();
const roomOverride = String(process.env.AGENT_IM_ROOM_ID ?? "").trim();
const timeoutRaw = Number(process.env.AGENT_IM_HTTP_TIMEOUT_MS);
const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 20_000;
const suffix = Date.now();

if (!adminUser || !adminPassword) {
  console.error("AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD are required");
  process.exit(2);
}

let token = null;
let failed = 0;
let checks = 0;
const createdTaskIds = [];
let workspaceId = null;
let claimedTaskId = null;
let claimedAgentId = null;
let tempDir = null;

function check(name, ok, detail = "") {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

async function request(path, { method = "GET", body, auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { res, data };
}

const enc = encodeURIComponent;
const detailOf = (result) => `HTTP ${result.res.status}${result.data?.error ? `: ${result.data.error}` : ""}`;

async function cleanup() {
  if (token) {
    if (claimedTaskId && claimedAgentId) {
      await request(`/api/tasks/${enc(claimedTaskId)}/release`, {
        method: "POST",
        body: { agentId: claimedAgentId },
      }).catch(() => {});
    }
    for (const id of createdTaskIds.filter(Boolean)) {
      await request(`/api/tasks/${enc(id)}`, { method: "DELETE" }).catch(() => {});
    }
    if (workspaceId) {
      await request(`/api/workspaces/${enc(workspaceId)}`, { method: "DELETE" }).catch(() => {});
    }
    await request("/api/auth/logout", { method: "POST", body: {} }).catch(() => {});
  }
  if (tempDir) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

async function run() {
  const login = await request("/api/auth/login", {
    method: "POST",
    body: { username: adminUser, password: adminPassword },
    auth: false,
  });
  token = login.data?.token ?? null;
  if (!check("admin login", login.res.ok && Boolean(token), detailOf(login))) return;

  const bootstrap = await request("/api/bootstrap");
  if (!check("admin bootstrap", bootstrap.res.ok, detailOf(bootstrap))) return;
  const agents = (Array.isArray(bootstrap.data?.agents) ? bootstrap.data.agents : []).filter(
    (item) => item.status !== "paused" && item.status !== "deleted",
  );
  const rooms = Array.isArray(bootstrap.data?.rooms) ? bootstrap.data.rooms : [];
  const agent = agentOverride ? agents.find((item) => item.id === agentOverride) : agents[0];
  const room = roomOverride
    ? rooms.find((item) => item.id === roomOverride)
    : rooms.find((item) => item.memberIds?.includes(agent?.id));
  if (
    !check(
      "fixture agent + room",
      Boolean(agent?.id && room?.id && room.memberIds?.includes(agent.id)),
      agent?.id ? `agent=${agent.id} room=${room?.id ?? "none"}` : "no agent",
    )
  ) {
    return;
  }

  tempDir = mkdtempSync(join(tmpdir(), "agentim-workbench-smoke-"));
  const create = await request("/api/tasks", {
    method: "POST",
    body: {
      title: `[smoke-workbench] ${suffix}`,
      roomId: room.id,
      owner: agent.id,
      workspace: { provider: "folder", path: tempDir, name: `smoke-${suffix}` },
      workspaceMode: "rw",
    },
  });
  const task = create.data?.task ?? create.data;
  if (
    !check(
      "create workspace task",
      create.res.ok && Boolean(task?.id) && Boolean(create.data?.workspace?.id),
      detailOf(create),
    )
  ) {
    return;
  }
  createdTaskIds.push(task.id);
  workspaceId = create.data.workspace.id;
  check("task exposes workspace fields", task.workspaceId === workspaceId && task.workspaceMode === "rw");
  const filtered = await request(`/api/workspaces?taskId=${enc(task.id)}`);
  check(
    "workspaces taskId filter",
    filtered.res.ok && (filtered.data?.workspaces ?? []).some((item) => item.id === workspaceId),
    detailOf(filtered),
  );
  check(
    "workspace records provider/path",
    create.data.workspace.provider === "folder" && create.data.workspace.path === tempDir,
  );

  const claim = await request(`/api/tasks/${enc(task.id)}/claim`, {
    method: "POST",
    body: { agentId: agent.id },
  });
  const claimed = claim.data?.task ?? null;
  if (
    !check(
      "claim returns the lease workspace",
      claim.res.ok && Boolean(claim.data?.workspace?.id),
      detailOf(claim),
    )
  ) {
    return;
  }
  claimedTaskId = task.id;
  claimedAgentId = agent.id;
  const roomMessages = await request(`/api/rooms/${enc(room.id)}/messages?limit=100`);
  check(
    "messageView exposes taskId",
    roomMessages.res.ok && (roomMessages.data?.messages ?? []).some((message) => message.taskId === task.id),
    detailOf(roomMessages),
  );
  check(
    "claim carries workspace/mode/epoch",
    claimed?.claim?.workspaceId === workspaceId &&
      claimed?.claim?.mode === "rw" &&
      Number.isInteger(claimed?.claim?.epoch) &&
      claimed.claim.epoch >= 1,
  );

  const refusedDelete = await request(`/api/workspaces/${enc(workspaceId)}`, { method: "DELETE" });
  check("workspace delete refused under a lease", refusedDelete.res.status === 409, detailOf(refusedDelete));

  const deleteActive = await request(`/api/tasks/${enc(task.id)}`, { method: "DELETE" });
  check("task delete refused while claimed/active", deleteActive.res.status === 409, detailOf(deleteActive));

  const graph = await request("/api/tasks/graph");
  const graphTask = graph.data?.tasks?.find((item) => item.id === task.id);
  check("graph exposes workspace fields", graph.res.ok && graphTask?.workspaceId === workspaceId);

  const second = await request("/api/tasks", {
    method: "POST",
    body: {
      title: `[smoke-workbench] busy ${suffix}`,
      roomId: room.id,
      owner: agent.id,
      workspaceId,
      workspaceMode: "rw",
    },
  });
  const secondTask = second.data?.task ?? second.data;
  if (
    check(
      "create second task on the same workspace",
      second.res.ok && Boolean(secondTask?.id),
      detailOf(second),
    )
  ) {
    createdTaskIds.push(secondTask.id);
    const dispatch = await request(`/api/tasks/${enc(secondTask.id)}/dispatch`, {
      method: "POST",
      body: {},
    });
    check("busy workspace blocks dispatch", dispatch.res.status === 409, detailOf(dispatch));
    const alerts = await request("/api/alerts");
    const issues = Array.isArray(alerts.data?.workspaceIssues) ? alerts.data.workspaceIssues : [];
    check(
      "alerts expose workspace_busy",
      alerts.res.ok && issues.some((item) => item.taskId === secondTask.id && item.kind === "workspace_busy"),
      `issues=${issues.length}`,
    );
  }

  const accidental = await request("/api/tasks", {
    method: "POST",
    body: {
      title: `[smoke-workbench] delete ${suffix}`,
      roomId: room.id,
      owner: agent.id,
    },
  });
  const accidentalTask = accidental.data?.task ?? accidental.data;
  if (
    check(
      "create accidental pending task",
      accidental.res.ok && Boolean(accidentalTask?.id),
      detailOf(accidental),
    )
  ) {
    const deleted = await request(`/api/tasks/${enc(accidentalTask.id)}`, { method: "DELETE" });
    check(
      "delete removes a pending task",
      deleted.res.ok && deleted.data?.deleted === true,
      detailOf(deleted),
    );
    const afterDelete = await request("/api/tasks");
    check(
      "deleted task is gone from the task list",
      !(afterDelete.data?.tasks ?? []).some((item) => item.id === accidentalTask.id),
    );
    const deletedEvents = await request(`/api/tasks/${enc(accidentalTask.id)}/events`);
    check("deleted task events return 404", deletedEvents.res.status === 404);
  }

  const parent = await request("/api/tasks", {
    method: "POST",
    body: {
      title: `[smoke-workbench] cascade-parent ${suffix}`,
      roomId: room.id,
      owner: agent.id,
    },
  });
  const parentTask = parent.data?.task ?? parent.data;
  if (check("create cascade parent task", parent.res.ok && Boolean(parentTask?.id), detailOf(parent))) {
    createdTaskIds.push(parentTask.id);
    const child = await request("/api/tasks", {
      method: "POST",
      body: {
        title: `[smoke-workbench] cascade-child ${suffix}`,
        roomId: room.id,
        owner: agent.id,
        parentId: parentTask.id,
      },
    });
    const childTask = child.data?.task ?? child.data;
    if (check("create cascade child task", child.res.ok && Boolean(childTask?.id), detailOf(child))) {
      createdTaskIds.push(childTask.id);
      const cascade = await request(`/api/tasks/${enc(parentTask.id)}?cascade=1`, {
        method: "DELETE",
      });
      check(
        "cascade delete removes parent and child",
        cascade.res.ok && cascade.data?.deleted === true,
        detailOf(cascade),
      );
      const afterCascade = await request("/api/tasks");
      const remaining = afterCascade.data?.tasks ?? [];
      check(
        "cascade deleted tasks are gone",
        !remaining.some((item) => item.id === parentTask.id || item.id === childTask.id),
      );
    }
  }

  const release = await request(`/api/tasks/${enc(task.id)}/release`, {
    method: "POST",
    body: { agentId: agent.id },
  });
  if (check("release the workspace lease", release.res.ok, detailOf(release))) {
    claimedTaskId = null;
    claimedAgentId = null;
  }
}

try {
  await run();
} catch (err) {
  failed += 1;
  console.error(`FAIL unexpected: ${err.message}`);
} finally {
  await cleanup();
}
console.log(`\n${checks - failed}/${checks} checks passed`);
process.exit(failed === 0 ? 0 : 1);
