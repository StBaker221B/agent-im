// Liquid-organization pilot runner (D4.1).
//
// Default is a read-only plan: it logs in, reads bootstrap/graph, selects a
// candidate room plus up to 3 agents, and prints the exact live plan. No
// domain writes happen without --live (the admin login/logout session itself
// is the only state touched in dry-run).
//
// Live mode (--live):
// - selects lead/worker/verifier (role heuristics, env overrides, max 3);
// - unpauses only those originally-paused selected agents;
// - sets a temporary per-agent dailyBudgetUsd + triage.maxTurnsPerHour cap
//   (both restored at exit) in addition to the wall-clock timeout;
// - creates a dedicated project room (reusing an explicit AGENT_IM_PILOT_ROOM_ID
//   only when it has no unselected agent members);
// - creates a parent goal task with acceptance, dispatches it to the lead, and
//   posts one human kickoff message @all selected agents (TASK/CLAIM/RELEASE);
// - polls GET /api/tasks/graph and collects children/claims/verification/
//   done/blocked, usage/cost deltas, and human messages / ASK_HUMAN events;
// - restores agent status/caps and cancels open created tasks (done/cancelled
//   are retained); never deletes rooms or data.
//
// Signals: SIGINT/SIGTERM run the same guarded cleanup and exit 130/143.
// Setup failure exits 1; PARTIAL/FAIL agent behavior exits 0. Missing
// AGENT_IM_ADMIN_PASSWORD exits 2.
//
// D3 CLAIM/RELEASE markers are required for a meaningful live run.

import "../engine/src/config.mjs";
import {
  MAX_PILOT_AGENTS,
  outcomeOf,
  parentAndChildren,
  pickAgents,
  pickRoom,
  roomHasUnselectedAgents,
  subtreeOf,
  summarizeTaskState,
} from "./pilot-liquid-org-lib.mjs";

const base = (process.env.AGENT_IM_BASE ?? process.env.AGENT_IM_BASE_URL ?? "http://127.0.0.1:8790").replace(
  /\/+$/,
  "",
);
const adminUser = String(process.env.AGENT_IM_ADMIN_USER ?? "").trim();
const adminPassword = String(process.env.AGENT_IM_ADMIN_PASSWORD ?? "");
const live = process.argv.includes("--live");
const timeoutRaw = Number(process.env.AGENT_IM_PILOT_TIMEOUT_MS);
const timeoutMs = Math.min(Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 300_000, 15 * 60_000);
const pollRaw = Number(process.env.AGENT_IM_PILOT_POLL_MS);
const pollMs = Math.min(Math.max(Number.isFinite(pollRaw) && pollRaw > 0 ? pollRaw : 5_000, 1_000), 30_000);
const budgetRaw = Number(process.env.AGENT_IM_PILOT_AGENT_BUDGET_USD);
const agentBudgetCapUsd = Math.min(
  Math.max(Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : 1, 0.01),
  10,
);
const turnsRaw = Number(process.env.AGENT_IM_PILOT_AGENT_MAX_TURNS_PER_HOUR);
const agentTurnsCap = Math.min(
  Math.max(Number.isFinite(turnsRaw) && turnsRaw > 0 ? Math.trunc(turnsRaw) : 20, 1),
  1000,
);
const MAX_POLL_ERRORS = 5;
const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);
const goalTitle = `[liquid-pilot] ${stamp}`;
const projectRoomName = `Liquid pilot ${stamp}`;
const goalText =
  "用液态组织完成一个可验证的小交付：先拆解目标、再认领执行、最后独立验证。目标：给出本次 pilot 的可复现总结（步骤/结果/证据）。";
const agentOverrides = {
  lead: process.env.AGENT_IM_PILOT_LEAD_ID ?? "",
  worker: process.env.AGENT_IM_PILOT_WORKER_ID ?? "",
  verifier: process.env.AGENT_IM_PILOT_VERIFIER_ID ?? "",
};

let adminToken = null;
let setupFailed = false;
let setupMessage = "";
let cleanupStarted = null;
const cleanupWarnings = [];
const selectedAgents = []; // { id, displayName, role, pausedOriginal, unpaused, dailyBudgetUsd, triageTurns, capsApplied }
let room = null;
let roomCreated = false;
let parentId = null;
let kickoffEventId = null;
let kickoffAt = 0;
let usageBefore = null;

function usage() {
  console.log(`Usage: node scripts/pilot-liquid-org.mjs [--live]

Default: dry-run plan (no domain writes; login/logout session only).
--live: unpause selected agents, create/dispatch a goal, poll, then restore.

Environment:
  AGENT_IM_BASE             default http://127.0.0.1:8790
  AGENT_IM_ADMIN_USER       required
  AGENT_IM_ADMIN_PASSWORD   required
  AGENT_IM_PILOT_TIMEOUT_MS poll timeout, default 300000, capped 900000
  AGENT_IM_PILOT_POLL_MS    poll interval, default 5000, clamped 1000..30000
  AGENT_IM_PILOT_AGENT_BUDGET_USD        temporary per-agent budget delta, default 1, 0.01..10
  AGENT_IM_PILOT_AGENT_MAX_TURNS_PER_HOUR temporary triage cap, default 20, 1..1000
  AGENT_IM_PILOT_LEAD_ID / _WORKER_ID / _VERIFIER_ID  agent overrides
  AGENT_IM_PILOT_ROOM_ID    optional room override (only reused when safe)

At most ${MAX_PILOT_AGENTS} agents. Only selected agents are unpaused/capped and restored.
Rooms/data are never deleted. SIGINT/SIGTERM run cleanup and exit 130/143.
Partial agent behavior exits 0; setup failure exits 1.`);
}

function log(line) {
  console.log(line);
}

function setupError(message) {
  throw Object.assign(new Error(message), { setup: true });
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

async function rawRequest(path, { method = "GET", body, token, headers = {} } = {}) {
  const merged = { ...headers };
  if (body !== undefined) merged["Content-Type"] = "application/json";
  if (token) merged.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers: merged,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  return { res, data: await readJson(res) };
}

const isOk = (result) => result.res.status >= 200 && result.res.status < 300;
const enc = encodeURIComponent;
const detailOf = (result) => {
  const message = result.data?.error ?? result.data?.message ?? "";
  return `HTTP ${result.res.status}${message ? `: ${message}` : ""}`;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let reloginPromise = null;
async function relogin() {
  if (!adminPassword) return false;
  if (!reloginPromise) {
    reloginPromise = (async () => {
      const result = await rawRequest("/api/auth/login", {
        method: "POST",
        body: { username: adminUser, password: adminPassword },
      });
      if (!isOk(result) || !result.data?.token) return false;
      adminToken = result.data.token;
      log("WARN admin session expired; re-login succeeded");
      return true;
    })().finally(() => {
      reloginPromise = null;
    });
  }
  return reloginPromise;
}

async function request(path, options = {}) {
  let result = await rawRequest(path, options);
  if (result.res.status === 401 && options.token && !path.startsWith("/api/auth/")) {
    if (await relogin()) result = await rawRequest(path, { ...options, token: adminToken });
  }
  return result;
}

const get = (path, token) => request(path, { token });
const post = (path, body, token) => request(path, { method: "POST", body: body ?? {}, token });
const patch = (path, body, token) => request(path, { method: "PATCH", body, token });

function validateOverrides(boot) {
  const agents = (boot.agents ?? []).filter((agent) => agent?.id);
  for (const [key, envName] of Object.entries({
    lead: "AGENT_IM_PILOT_LEAD_ID",
    worker: "AGENT_IM_PILOT_WORKER_ID",
    verifier: "AGENT_IM_PILOT_VERIFIER_ID",
  })) {
    const id = agentOverrides[key];
    if (!id) continue;
    const agent = agents.find((item) => item.id === id);
    if (!agent) setupError(`${envName} is set but no such visible agent exists: ${id}`);
    if (agent.status === "offline" || agent.hostStatus === "offline") {
      setupError(`${envName} points at an offline agent: ${id}`);
    }
  }
  const roomId = process.env.AGENT_IM_PILOT_ROOM_ID;
  if (roomId && !(boot.rooms ?? []).some((item) => item.id === roomId)) {
    setupError(`AGENT_IM_PILOT_ROOM_ID is not a visible room: ${roomId}`);
  }
}

async function loginAndLoad() {
  const login = await post("/api/auth/login", { username: adminUser, password: adminPassword });
  adminToken = login.data?.token;
  if (!isOk(login) || !adminToken) setupError(`admin login failed: ${detailOf(login)}`);
  const boot = await get("/api/bootstrap", adminToken);
  if (!isOk(boot)) setupError(`bootstrap failed: ${detailOf(boot)}`);
  const graph = await get("/api/tasks/graph", adminToken);
  if (!isOk(graph)) setupError(`GET /api/tasks/graph failed: ${detailOf(graph)}`);
  validateOverrides(boot.data);
  return { boot: boot.data, graph: graph.data };
}

function roomOverride(boot) {
  const roomId = process.env.AGENT_IM_PILOT_ROOM_ID;
  if (!roomId) return null;
  return (boot.rooms ?? []).find((item) => item.id === roomId) ?? null;
}

function safeReuseRoom(boot, candidate, agents) {
  if (!candidate) return false;
  if (candidate.kind !== "group" || candidate.paused === true) return false;
  if (!agents.every((agent) => candidate.memberIds?.includes(agent.id))) return false;
  return !roomHasUnselectedAgents(candidate, boot.agents ?? [], agents);
}

function printPlan(boot, graphData) {
  const agents = pickAgents(boot.agents ?? [], agentOverrides);
  if (!agents.length) setupError("no usable non-offline agent to run the pilot");
  const override = roomOverride(boot);
  const candidate = override ?? pickRoom(boot.rooms ?? [], agents);
  // Live prefers a dedicated room; only an explicit override can be reused.
  const reuse = override ? safeReuseRoom(boot, override, agents) : false;
  const unpause = agents.filter((agent) => agent.paused === true);
  log("LIQUID ORG PILOT — PLAN (dry-run, no domain writes)");
  log(`base=${base} admin=${adminUser}`);
  log(`graph: ${graphData?.tasks?.length ?? 0} visible tasks, ${graphData?.graph?.nodes?.length ?? 0} nodes`);
  for (const agent of agents) {
    log(
      `agent: ${agent.id} role=${agent.role ?? "?"} paused=${agent.paused === true} status=${agent.status ?? "?"}`,
    );
  }
  if (!agents[1]) log("warn: no worker agent selected; expect PARTIAL/FAIL behavior");
  if (!agents[2]) log("warn: no independent verifier agent selected; verification may fall to admin");
  if (override && !reuse) {
    log(`warn: room override ${override.id} is not safe; --live would fail setup instead of reusing it`);
  }
  log(
    reuse
      ? `room: reuse ${candidate.id} (${candidate.name ?? "unnamed"}; no unselected agent members)`
      : `room: create dedicated "${projectRoomName}" with agents ${agents.map((a) => a.id).join(", ")}`,
  );
  if (!reuse && candidate && !override) {
    log(`info: candidate room ${candidate.id} is not reused by default (dedicated room preferred)`);
  }
  log(`unpause: ${unpause.map((a) => a.id).join(", ") || "(none)"} then restore original paused state`);
  log(
    `caps: dailyBudgetUsd += $${agentBudgetCapUsd} (or tighter existing cap), triage.maxTurnsPerHour=${agentTurnsCap}, restored at exit`,
  );
  log(`parent goal: ${goalTitle}`);
  log(`  owner=${agents[0].id} acceptance="${goalText}" requireArtifact=false`);
  log(`  dispatch: POST /api/tasks/:id/dispatch → @${agents[0].displayName ?? agents[0].id}`);
  log(`  kickoff @all selected: ${agents.map((a) => `@${a.displayName ?? a.id}`).join(" ")}`);
  log("  kickoff roles: lead decomposes with TASK lines; workers CLAIM only; verifier verifies after DONE");
  log("expected flow: TASK children (parentId) → CLAIM/RELEASE → verify pass/fail → DONE/blocked");
  log(
    `poll: GET /api/tasks/graph every ${pollMs}ms up to ${timeoutMs}ms; abort after ${MAX_POLL_ERRORS} consecutive errors`,
  );
  log(
    "metrics: children, claims, verified/pass, parent verified, blocked/failed, human messages/ASK_HUMAN, usage/cost",
  );
  log(
    "cleanup: restore status/budget/triage, release claims, cancel open created tasks; never delete rooms/data",
  );
  log("DRY RUN PASS");
}

async function setupLive(boot) {
  const allAgents = (boot.agents ?? []).filter((agent) => agent?.id);
  const agents = pickAgents(allAgents, agentOverrides);
  if (!agents.length) setupError("no usable non-offline agent to run the pilot");
  for (const agent of agents) {
    const originalTurns =
      agent.triage && agent.triage.maxTurnsPerHour !== undefined ? Number(agent.triage.maxTurnsPerHour) : 30;
    selectedAgents.push({
      id: agent.id,
      displayName: agent.displayName ?? agent.name ?? agent.id,
      role: agent.role ?? null,
      pausedOriginal: agent.paused === true,
      unpaused: false,
      dailyBudgetUsd: Number(agent.dailyBudgetUsd) || 0,
      triageTurns: Number.isInteger(originalTurns) ? originalTurns : 30,
      capsApplied: false,
    });
  }
  // Snapshot usage before caps/kickoff; used for budget caps and metrics.
  usageBefore = await get("/api/usage", adminToken).catch(() => null);
  const todayCost = new Map(
    (usageBefore && isOk(usageBefore) ? (usageBefore.data?.agents ?? []) : []).map((agent) => [
      agent.id,
      Number(agent.todayCost) || 0,
    ]),
  );
  for (const agent of selectedAgents) {
    if (agent.pausedOriginal) {
      const res = await patch(`/api/agents/${enc(agent.id)}`, { status: "active" }, adminToken);
      if (!isOk(res)) setupError(`unpause ${agent.id} failed: ${detailOf(res)}`);
      agent.unpaused = true;
      log(`PASS unpause ${agent.id}`);
    }
    const currentCost = todayCost.get(agent.id) ?? 0;
    const nextBudget =
      agent.dailyBudgetUsd > 0
        ? Math.min(agent.dailyBudgetUsd, currentCost + agentBudgetCapUsd)
        : currentCost + agentBudgetCapUsd;
    const res = await patch(
      `/api/agents/${enc(agent.id)}`,
      {
        dailyBudgetUsd: Number(nextBudget.toFixed(2)),
        triage: { maxTurnsPerHour: agentTurnsCap },
      },
      adminToken,
    );
    if (!isOk(res)) setupError(`set caps for ${agent.id} failed: ${detailOf(res)}`);
    agent.capsApplied = true;
    log(`PASS cap ${agent.id} dailyBudgetUsd=${nextBudget.toFixed(2)} maxTurnsPerHour=${agentTurnsCap}`);
  }
  // Prefer a dedicated project room. Reuse only an explicit override that is a
  // non-paused group containing all selected agents and no unselected agents.
  const override = roomOverride(boot);
  const reuse = safeReuseRoom(boot, override, agents);
  if (override && !reuse) {
    setupError(
      `AGENT_IM_PILOT_ROOM_ID ${override.id} is not safe to reuse (must be an unpaused group with only the selected agent members)`,
    );
  }
  if (reuse) {
    room = { id: override.id, name: override.name ?? null };
    log(`PASS reuse room ${room.id}`);
  } else {
    const res = await post(
      "/api/rooms",
      { kind: "group", name: projectRoomName, agentIds: agents.map((agent) => agent.id) },
      adminToken,
    );
    const created = res.data?.room ?? null;
    if (!isOk(res) || !created?.id) setupError(`create project room failed: ${detailOf(res)}`);
    room = { id: created.id, name: created.name ?? projectRoomName };
    roomCreated = !res.data?.existing;
    log(`PASS ${roomCreated ? "create" : "reuse"} project room ${room.id}`);
  }
  // Parent goal task.
  const parentRes = await post(
    "/api/tasks",
    {
      title: goalTitle,
      description: goalText,
      owner: agents[0].id,
      roomId: room.id,
      acceptance: { text: `pilot goal delivered: ${goalText}`, requireArtifact: false },
      priority: 5,
    },
    adminToken,
  );
  const parent = parentRes.data?.task ?? parentRes.data ?? null;
  parentId = parent?.id ?? null;
  if (!isOk(parentRes) || !parentId) setupError(`create parent goal failed: ${detailOf(parentRes)}`);
  log(`PASS parent goal ${parentId}`);
  const dispatchRes = await post(`/api/tasks/${enc(parentId)}/dispatch`, {}, adminToken);
  if (!isOk(dispatchRes)) setupError(`dispatch parent goal failed: ${detailOf(dispatchRes)}`);
  log(`PASS dispatch to ${agents[0].id}`);
  // One human kickoff message; mention every selected agent but give the
  // decomposition instruction only to the lead. Letting workers create TASK
  // children makes them fail parent authorization (only the owner/lead can).
  const mentionOf = (agent) => `@${agent.displayName ?? agent.id}`;
  const mentions = agents.map(mentionOf).join(" ");
  const roleLines = [
    `Lead ${mentionOf(agents[0])}: reply on separate lines with 2-3 TASK: <title> | | parent=${parentId} | acceptance=<...>. Do not do the work yourself; wait for child ids.`,
    agents[1]
      ? `Workers ${mentionOf(agents[1])}: do NOT create TASK children; wait for child task ids and use CLAIM: <taskId> / RELEASE: <taskId>.`
      : null,
    agents[2]
      ? `Verifier ${mentionOf(agents[2])}: wait until a child is DONE, then verify it independently.`
      : null,
  ].filter(Boolean);
  const kickoffText = [
    `${mentions} Liquid org pilot ${stamp}：${goalText}`,
    ...roleLines,
    "不要向人类请示；每行一个 marker；完成后 DONE 汇报，并留下可验证证据。",
  ].join("\n");
  const kickoff = await post(`/api/rooms/${enc(room.id)}/messages`, { text: kickoffText }, adminToken);
  if (!isOk(kickoff)) setupError(`kickoff message failed: ${detailOf(kickoff)}`);
  kickoffEventId = kickoff.data?.message?.id ?? kickoff.data?.eventId ?? null;
  kickoffAt = kickoff.data?.message?.createdAt ?? Date.now();
  log(`PASS kickoff message ${kickoffEventId ?? "(no event id)"}`);
}

function terminal(status) {
  return ["done", "blocked", "failed", "cancelled"].includes(status);
}

async function pollPilot() {
  const started = Date.now();
  let tasks = [];
  let pollErrors = 0;
  let consecutiveErrors = 0;
  let aborted = false;
  while (Date.now() - started < timeoutMs) {
    const res = await get("/api/tasks/graph", adminToken).catch(() => null);
    if (res && isOk(res)) {
      tasks = res.data?.tasks ?? [];
      consecutiveErrors = 0;
    } else {
      pollErrors += 1;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_POLL_ERRORS) {
        aborted = true;
        break;
      }
    }
    const { parent, children } = parentAndChildren(tasks, parentId);
    if (parent && terminal(parent.status)) break;
    if (
      children.length > 0 &&
      children.every((child) => terminal(child.status)) &&
      ["awaiting", "done", "blocked", "failed", "cancelled"].includes(parent?.status)
    ) {
      break;
    }
    await sleep(pollMs);
  }
  const elapsedMs = Date.now() - started;
  const fresh = await get("/api/tasks/graph", adminToken).catch(() => null);
  if (fresh && isOk(fresh)) tasks = fresh.data?.tasks ?? tasks;
  return { tasks, elapsedMs, pollErrors, pollAborted: aborted };
}

async function collectMetrics(tasks, elapsedMs, pollErrors, pollAborted) {
  const auditRes = await get(`/api/audit?roomId=${enc(room.id)}&limit=500&order=asc`, adminToken).catch(
    () => null,
  );
  const audit = auditRes && isOk(auditRes) ? (auditRes.data?.events ?? []) : [];
  const state = summarizeTaskState(tasks, parentId, audit);
  const usageAfter = await get("/api/usage", adminToken).catch(() => null);
  const messagesRes = await get(`/api/rooms/${enc(room.id)}/messages?limit=200`, adminToken).catch(
    () => null,
  );
  const messages = messagesRes && isOk(messagesRes) ? (messagesRes.data?.messages ?? []) : [];

  const humanMessages = messages.filter(
    (message) =>
      message.kind === "human" && message.id !== kickoffEventId && (message.createdAt ?? 0) > kickoffAt,
  );
  const humanDependencyEvents = audit.filter(
    (entry) =>
      /ask_human|room_request/i.test(String(entry.kind ?? "")) && Date.parse(entry.ts ?? 0) > kickoffAt,
  );
  const interventions = humanMessages.length + humanDependencyEvents.length;

  const before = new Map(
    (usageBefore && isOk(usageBefore) ? (usageBefore.data?.agents ?? []) : []).map((agent) => [
      agent.id,
      { turns: Number(agent.todayTurns) || 0, cost: Number(agent.todayCost) || 0 },
    ]),
  );
  const after = new Map(
    (usageAfter && isOk(usageAfter) ? (usageAfter.data?.agents ?? []) : []).map((agent) => [
      agent.id,
      { turns: Number(agent.todayTurns) || 0, cost: Number(agent.todayCost) || 0 },
    ]),
  );
  let turns = 0;
  let cost = 0;
  for (const agent of selectedAgents) {
    const b = before.get(agent.id) ?? { turns: 0, cost: 0 };
    const a = after.get(agent.id) ?? b;
    turns += Math.max(0, a.turns - b.turns);
    cost += Math.max(0, a.cost - b.cost);
  }
  const auditCost = audit
    .filter(
      (entry) =>
        selectedAgents.some((agent) => agent.id === entry.agentId) &&
        entry.costUsd &&
        Date.parse(entry.ts ?? 0) > kickoffAt,
    )
    .reduce((sum, entry) => sum + (Number(entry.costUsd) || 0), 0);
  const usageAvailable = after.size > 0;

  const claims = state.claimers.size || state.claimEvents.length;
  const blockedFailed = state.blockedTasks.length + state.failedTasks.length;
  const outcome = outcomeOf({
    childCount: state.children.length,
    claims,
    verified: state.verifiedIds.size,
    parentVerified: state.parentVerified,
    blockedFailed,
    interventions,
    subtreeSize: state.subtree.length,
    done: state.doneTasks.length,
  });
  return {
    outcome,
    elapsedMs,
    pollErrors,
    pollAborted,
    childCount: state.children.length,
    claims,
    claimEvents: state.claimEvents.length,
    verified: state.verifiedIds.size,
    blocked: state.blockedTasks.length,
    failed: state.failedTasks.length,
    done: state.doneTasks.length,
    interventions,
    humanMessages: humanMessages.length,
    humanDependencyEvents: humanDependencyEvents.length,
    parentStatus: state.parent?.status ?? "missing",
    parentVerified: state.parentVerified,
    subtreeSize: state.subtree.length,
    turns,
    cost,
    auditCost,
    usageAvailable,
    auditAvailable: auditRes ? isOk(auditRes) : false,
    roomId: room?.id ?? null,
    roomCreated,
  };
}

async function cleanupLive() {
  if (!adminToken) return;
  // Pause agents this run unpaused before restoring caps.
  for (const agent of selectedAgents) {
    if (!agent.unpaused) continue;
    const res = await patch(`/api/agents/${enc(agent.id)}`, { status: "paused" }, adminToken).catch(
      () => null,
    );
    if (!res || !isOk(res)) {
      cleanupWarnings.push(`could not restore paused state for ${agent.id}`);
    }
    agent.unpaused = false;
  }
  // Restore original budget/turn caps for agents whose caps were applied.
  for (const agent of selectedAgents) {
    if (!agent.capsApplied) continue;
    const res = await patch(
      `/api/agents/${enc(agent.id)}`,
      {
        dailyBudgetUsd: agent.dailyBudgetUsd,
        triage: { maxTurnsPerHour: agent.triageTurns },
      },
      adminToken,
    ).catch(() => null);
    if (!res || !isOk(res)) {
      cleanupWarnings.push(
        `could not restore caps for ${agent.id} (dailyBudgetUsd=${agent.dailyBudgetUsd}, maxTurnsPerHour=${agent.triageTurns})`,
      );
    }
    agent.capsApplied = false;
  }
  // Cancel open tasks in the created subtree; retain done/cancelled evidence.
  if (parentId) {
    const res = await get("/api/tasks", adminToken).catch(() => null);
    const tasks = res && isOk(res) ? (res.data?.tasks ?? []) : [];
    for (const task of [...subtreeOf(tasks, parentId)].reverse()) {
      if (["done", "cancelled"].includes(task.status)) continue;
      if (task.claim?.agentId) {
        const released = await post(
          `/api/tasks/${enc(task.id)}/release`,
          { agentId: task.claim.agentId },
          adminToken,
        ).catch(() => null);
        if (!released || !isOk(released)) {
          cleanupWarnings.push(`could not release claim on ${task.id}`);
        }
      }
      const cancelled = await patch(`/api/tasks/${enc(task.id)}`, { status: "cancelled" }, adminToken).catch(
        () => null,
      );
      if (!cancelled || !isOk(cancelled)) {
        cleanupWarnings.push(`could not cancel ${task.id} (status=${task.status})`);
      }
    }
  }
  const logout = await post("/api/auth/logout", {}, adminToken).catch(() => null);
  if (!logout || !isOk(logout)) cleanupWarnings.push("logout failed");
}

function runCleanupOnce() {
  if (!cleanupStarted) {
    cleanupStarted = (async () => {
      if (live && adminToken) await cleanupLive();
      else if (adminToken) await post("/api/auth/logout", {}, adminToken).catch(() => null);
    })();
  }
  return cleanupStarted;
}

async function handleSignal(signal, code) {
  console.error(`\nReceived ${signal}; cleaning up before exit…`);
  try {
    await runCleanupOnce();
  } catch (err) {
    console.error(`cleanup error: ${err?.message ?? err}`);
  }
  for (const warning of cleanupWarnings) console.error(`WARN CLEANUP: ${warning}`);
  process.exit(code);
}

process.once("SIGINT", () => {
  void handleSignal("SIGINT", 130);
});
process.once("SIGTERM", () => {
  void handleSignal("SIGTERM", 143);
});

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    usage();
    return 0;
  }
  if (!adminUser || !adminPassword) {
    console.error("AGENT_IM_ADMIN_USER and AGENT_IM_ADMIN_PASSWORD are required.");
    usage();
    return 2;
  }
  const { boot, graph } = await loginAndLoad();
  if (!live) {
    printPlan(boot, graph);
    return 0;
  }
  await setupLive(boot);
  log("PILOT LIVE — setup complete; polling…");
  const { tasks, elapsedMs, pollErrors, pollAborted } = await pollPilot();
  const metrics = await collectMetrics(tasks, elapsedMs, pollErrors, pollAborted);
  log("");
  log("LIQUID ORG PILOT — RESULT");
  log(
    `elapsed=${(metrics.elapsedMs / 1000).toFixed(1)}s children=${metrics.childCount} claims=${metrics.claims} (events=${metrics.claimEvents}) verified/pass=${metrics.verified} parentVerified=${metrics.parentVerified} done=${metrics.done} blocked=${metrics.blocked} failed=${metrics.failed}`,
  );
  log(
    `parent=${metrics.parentStatus} subtree=${metrics.subtreeSize} humanMessages=${metrics.humanMessages} askHumanEvents=${metrics.humanDependencyEvents}`,
  );
  log(
    `usage: turns=${metrics.usageAvailable ? metrics.turns : "n/a"} cost=${metrics.usageAvailable ? `$${metrics.cost.toFixed(4)}` : "n/a"} auditCost=$${metrics.auditCost.toFixed(4)} (tokens not exposed by /api/usage; usage collected before cleanup, late turns may be missed)`,
  );
  if (metrics.pollErrors) {
    log(
      `warn: ${metrics.pollErrors} poll error(s)${metrics.pollAborted ? `; aborted after ${MAX_POLL_ERRORS} consecutive errors` : ""}`,
    );
  }
  log(`room=${metrics.roomId} (${metrics.roomCreated ? "created" : "reused"}); rooms/data are never deleted`);
  log(`RESULT: ${metrics.outcome}`);
  log(
    "PASS criteria: children>=1, claims>=1, verified>=1, parent goal verified, blocked/failed=0, human messages/ASK_HUMAN=0",
  );
  return 0;
}

let exitCode = 0;
try {
  exitCode = await main();
} catch (err) {
  setupFailed = true;
  setupMessage = err?.message ?? String(err);
  exitCode = 1;
  console.error(`SETUP FAIL: ${setupMessage}`);
} finally {
  await runCleanupOnce();
  for (const warning of cleanupWarnings) log(`WARN CLEANUP: ${warning}`);
  adminToken = null;
}

if (live && setupFailed) {
  log("");
  log(`PILOT FAIL (setup): ${setupMessage}`);
  process.exit(1);
}
process.exit(exitCode);
