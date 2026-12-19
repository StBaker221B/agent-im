#!/usr/bin/env node
// P4 isolated-live verification helper (skeleton). Dry-run by default.
// Never talks to production ports 8790/8791 and never prints credentials.
//
// Usage:
//   node scripts/parallel-live-verify.mjs
//   node scripts/parallel-live-verify.mjs --dry-run
//   node scripts/parallel-live-verify.mjs --live --base http://127.0.0.1:18999 \
//     --data-dir D:/tmp/agent-im-p4 --agents @worker-a:test,@worker-b:test \
//     --out docs/design/p4-evidence/pre.json
//   node scripts/parallel-live-verify.mjs --live ... --phase post --compare pre.json
//   node scripts/parallel-live-verify.mjs --live ... --phase rollback --compare pre.json
//
// Auth (optional; never logged): AGENT_IM_P4_USER, AGENT_IM_P4_PASSWORD.
// The script covers read-only/structural checks (feature gate, agent fields,
// active-turn/cap invariants, memory/commits/profile files, audit evidence,
// restart/rollback comparisons). Interactive scenarios (two rooms overlapping,
// memory info1+info2 exchange, toolGate two lanes, duplicate reply check)
// remain MANUAL items listed in docs/agent-concurrency-p4-plan.md.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const PRODUCTION_PORTS = new Set(["8790", "8791"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const USAGE = `Usage: node scripts/parallel-live-verify.mjs [options]

Default mode is --dry-run (prints the checklist, makes no network calls).
  --dry-run                 Print plan and exits 0 (default)
  --live                    Perform checks against an isolated instance
  --base <url>              Base URL, loopback only; ports 8790/8791 refused
  --data-dir <path>         Isolated instance data dir (for memory/audit/turn files)
  --agents <a,b>            Fixture agent ids or names (id/name/displayName; ambiguity rejected)
  --raw-sentinels <s1,s2>   Unique RAW-A/RAW-C sentinels that must never appear in memory files
  --phase pre|post|rollback Phase label (default pre)
  --expect-feature <name>   Expected featureState (default p3_production)
  --rollback-feature <name> Expected featureState in rollback phase (default rollback; off uses p0_config_only)
  --compare <report.json>   Previous report JSON (for post/rollback comparisons)
  --out <report.json>       Where to write the live report
  --timeout-ms <n>          HTTP timeout (default 10000)
  --help                    Show this help

Safety: --live refuses non-loopback hosts, production ports 8790/8791, redirects, and
repository app/data as --data-dir. Credentials are read from AGENT_IM_P4_USER /
AGENT_IM_P4_PASSWORD only.`;

const MANUAL_ITEMS = [
  "P4-T1.1 two rooms overlap in real CLI timeline with no duplicated or lost replies",
  "P4-T1.2 shared memory info1+info2 mutual knowledge while raw transcripts stay isolated",
  "P4-T1.3 single-lane cancel leaves the other lane running; scope=agent cancels all",
  "P4-T1.4 per-agent/node cap queues or denies overflow and recovers after release",
  "P4-T1.5 restart restores pending/lease/memory with no stale PIDs",
  "P4-T1.6 ToolGate two lanes same tool + persistent session two turns ownership",
  "P4-T1.7 npm run verify + browser-functional baseline + parallelism=1 regression",
  "P4-T2 rollback drains and preserves queue/coalesced/inbox/memory; IM-87 tool/PowerShell check after restart",
];

function parseArgs(argv) {
  const opts = {
    dryRun: true,
    live: false,
    base: null,
    dataDir: null,
    agents: [],
    rawSentinels: [],
    phase: "pre",
    expectFeature: "p3_production",
    rollbackFeature: "rollback",
    compare: null,
    out: null,
    timeoutMs: 10_000,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[index];
    };
    switch (arg) {
      case "--dry-run":
        opts.dryRun = true;
        opts.live = false;
        break;
      case "--live":
        opts.live = true;
        opts.dryRun = false;
        break;
      case "--base":
        opts.base = next();
        break;
      case "--data-dir":
        opts.dataDir = next();
        break;
      case "--agents":
        opts.agents = next()
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        break;
      case "--raw-sentinel":
      case "--raw-sentinels":
        opts.rawSentinels = [
          ...new Set(
            next()
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ];
        if (opts.rawSentinels.some((item) => item.length < 4)) {
          throw new Error("--raw-sentinels values must be at least 4 characters");
        }
        break;
      case "--phase": {
        const value = next().toLowerCase();
        if (!["pre", "post", "rollback"].includes(value))
          throw new Error("--phase must be pre|post|rollback");
        opts.phase = value;
        break;
      }
      case "--expect-feature":
        opts.expectFeature = next();
        break;
      case "--rollback-feature": {
        const value = next();
        if (!["rollback", "p0_config_only"].includes(value)) {
          throw new Error("--rollback-feature must be rollback or p0_config_only");
        }
        opts.rollbackFeature = value;
        break;
      }
      case "--compare":
        opts.compare = next();
        break;
      case "--out":
        opts.out = next();
        break;
      case "--timeout-ms":
        opts.timeoutMs = Math.max(500, Number(next()) || 10_000);
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function urlIsolationProblem(url) {
  if (!["http:", "https:"].includes(url.protocol)) return "--base must be http(s)";
  const host = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return `refusing non-loopback --base host: ${host}`;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  if (PRODUCTION_PORTS.has(port)) {
    return `refusing production port ${port}; use an isolated instance (P4 plan)`;
  }
  if (url.username || url.password) return "--base must not contain credentials; use env auth";
  return null;
}

function validateIsolation(opts) {
  if (!opts.live) return null;
  if (!opts.base) return "--live requires --base http://127.0.0.1:<isolated-port>";
  let url;
  try {
    url = new URL(opts.base);
  } catch {
    return `invalid --base URL: ${opts.base}`;
  }
  const urlProblem = urlIsolationProblem(url);
  if (urlProblem) return urlProblem;
  if (opts.dataDir) {
    const target = resolve(opts.dataDir);
    const repoData = resolve("app/data");
    if (target === repoData || target.startsWith(`${repoData}${sep}`)) {
      return "refusing repository app/data as --data-dir; use an isolated data dir";
    }
  }
  return null;
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function summarizeMemoryDir(memoryDir) {
  const result = {
    dir: memoryDir,
    exists: existsSync(memoryDir),
    entries: 0,
    maxSeq: 0,
    seqContiguous: true,
    commits: 0,
    commitsValid: true,
    profileValid: true,
    pendingLines: 0,
    corruptFiles: 0,
  };
  if (!result.exists) return result;
  const files = readdirSync(memoryDir);
  result.corruptFiles = files.filter((name) => name.startsWith("memory.log.jsonl.corrupt-")).length;
  const pendingPath = join(memoryDir, "memory.pending.jsonl");
  if (existsSync(pendingPath)) {
    result.pendingLines = readFileSync(pendingPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim()).length;
  }
  const commits = readJsonFile(join(memoryDir, "memory.commits.json"));
  if (commits && commits.commits && typeof commits.commits === "object") {
    result.commits = Object.keys(commits.commits).length;
  } else {
    result.commitsValid = existsSync(join(memoryDir, "memory.commits.json")) ? false : true;
  }
  const profilePath = join(memoryDir, "profile.json");
  if (existsSync(profilePath)) {
    const profile = readJsonFile(profilePath);
    result.profileValid = Boolean(profile && typeof profile === "object");
  }
  const logPath = join(memoryDir, "memory.log.jsonl");
  if (existsSync(logPath)) {
    const lines = readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim());
    result.entries = lines.length;
    let prevSeq = 0;
    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        result.seqContiguous = false;
        break;
      }
      if (!entry || entry.seq !== prevSeq + 1 || entry.prevSeq !== prevSeq) {
        result.seqContiguous = false;
        break;
      }
      prevSeq = entry.seq;
    }
    result.maxSeq = prevSeq;
  }
  return result;
}

function summarizeDataDir(dataDir) {
  const result = {
    exists: existsSync(dataDir),
    memories: {},
    turnCount: 0,
    turnIdsUnique: true,
    runningTurns: 0,
    audit: {
      exists: false,
      toolGateLaneEvents: 0,
      toolGateFailClosed: 0,
      approvalStale: 0,
      memoryCommitted: 0,
      rollbackEvents: 0,
    },
  };
  if (!result.exists) return result;
  const agentsDir = join(dataDir, "agents");
  if (existsSync(agentsDir)) {
    for (const name of readdirSync(agentsDir)) {
      const memoryDir = join(agentsDir, name, "memory");
      if (existsSync(memoryDir)) result.memories[name] = summarizeMemoryDir(memoryDir);
    }
  }
  const turnsPath = join(dataDir, "turns.json");
  if (existsSync(turnsPath)) {
    const raw = readJsonFile(turnsPath);
    const turns = Array.isArray(raw?.turns) ? raw.turns : null;
    if (turns) {
      result.turnCount = turns.length;
      const ids = turns.map((turn) => turn.id).filter(Boolean);
      result.turnIdsUnique = new Set(ids).size === ids.length;
      result.runningTurns = turns.filter((turn) =>
        ["running", "awaiting_approval"].includes(turn.status),
      ).length;
    }
  }
  const auditPath = join(dataDir, "audit.jsonl");
  if (existsSync(auditPath)) {
    result.audit.exists = true;
    const lines = readFileSync(auditPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      if (entry.kind === "tool_gate" && entry.laneKey && entry.slotId && entry.turnId && entry.epoch) {
        result.audit.toolGateLaneEvents += 1;
      }
      if (
        [
          "tool_gate_lane_missing",
          "tool_gate_lane_mismatch",
          "tool_gate_lane_ambiguous",
          "tool_gate_lane_stale",
        ].includes(entry.kind)
      ) {
        result.audit.toolGateFailClosed += 1;
      }
      if (entry.kind === "approval_stale") result.audit.approvalStale += 1;
      if (entry.kind === "memory_committed") result.audit.memoryCommitted += 1;
      if (/rollback|parallel_degraded|parallel_gate_blocked/.test(String(entry.kind ?? ""))) {
        result.audit.rollbackEvents += 1;
      }
    }
  }
  return result;
}

function normalizeAgentSelector(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function resolveAgentSelector(agents, token) {
  const raw = String(token ?? "").trim();
  const selector = normalizeAgentSelector(raw);
  if (!selector) return [];
  const matches = new Map();
  for (const agent of agents) {
    if (!agent || typeof agent !== "object") continue;
    const id = normalizeAgentSelector(agent.id);
    const name = normalizeAgentSelector(agent.name);
    const username = normalizeAgentSelector(agent.username);
    const display = normalizeAgentSelector(agent.displayName);
    const candidates = [id, name, username, display].filter(Boolean);
    let matched = candidates.includes(selector);
    if (!matched && selector.startsWith("@") && !selector.includes(":") && id.startsWith(`${selector}:`)) {
      matched = true;
    }
    if (!matched && !selector.startsWith("@") && !selector.includes(":") && id.startsWith(`@${selector}:`)) {
      matched = true;
    }
    if (matched && agent.id) matches.set(agent.id, agent);
  }
  return [...matches.values()];
}

function collectMemoryFiles(dir, depth = 0, out = []) {
  if (depth > 4) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMemoryFiles(full, depth + 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      if (statSync(full).size > 5 * 1024 * 1024) continue;
    } catch {
      continue;
    }
    out.push(full);
  }
  return out;
}

function scanRawSentinels(dataDir, sentinels) {
  const hits = [];
  let filesScanned = 0;
  const agentsDir = join(dataDir, "agents");
  if (!existsSync(agentsDir)) return { hits, filesScanned };
  for (const name of readdirSync(agentsDir)) {
    const memoryDir = join(agentsDir, name, "memory");
    if (!existsSync(memoryDir)) continue;
    for (const file of collectMemoryFiles(memoryDir)) {
      let content;
      try {
        content = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      filesScanned += 1;
      for (const [index, sentinel] of sentinels.entries()) {
        if (content.includes(sentinel)) {
          hits.push({
            agent: name,
            file: file.slice(memoryDir.length + 1).replaceAll("\\", "/"),
            index,
          });
        }
      }
    }
  }
  return { hits, filesScanned };
}

function timeoutSignal(ms) {
  return AbortSignal.timeout(ms);
}

async function request(base, path, { method = "GET", headers = {}, body = null, timeoutMs = 10_000 } = {}) {
  const target = new URL(path, base);
  const urlProblem = urlIsolationProblem(target);
  if (urlProblem) throw new Error(`refused request URL: ${urlProblem}`);
  let res;
  try {
    res = await fetch(target, {
      method,
      headers: {
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: timeoutSignal(timeoutMs),
    });
  } catch (err) {
    const cause = err?.cause?.message ?? err?.message ?? String(err);
    throw new Error(`request failed (redirects disabled): ${cause}`);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data, headers: res.headers };
}

async function loginIfConfigured(base, opts) {
  const user = process.env.AGENT_IM_P4_USER;
  const password = process.env.AGENT_IM_P4_PASSWORD;
  if (!user || !password) return { cookie: "", attempted: false };
  const res = await request(base, "/api/auth/login", {
    method: "POST",
    body: { username: user, password },
    timeoutMs: opts.timeoutMs,
  });
  if (!res.ok) throw new Error(`login failed: HTTP ${res.status}`);
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
  const cookie = cookies
    .map((item) => String(item).split(";")[0])
    .filter(Boolean)
    .join("; ");
  return { cookie, attempted: true };
}

function runDryRun(opts) {
  const plan = {
    mode: "dry-run",
    safety: {
      productionPortsRefused: [...PRODUCTION_PORTS],
      loopbackOnly: true,
      credentials: "env only (AGENT_IM_P4_USER / AGENT_IM_P4_PASSWORD), never logged",
    },
    checks: [
      "preflight: /api/health HTTP 2xx AND ok===true AND running===true; featureState / laneScheduler.effectiveMode / effectiveParallelism / nodeParallelism",
      "agents: selectors accept id/name/displayName (normalized; unresolved/ambiguous FAIL); configured vs effective, runtimeCapabilities, featureState, activeTurnCount <= effective, one active turn per laneKey",
      "cap: sum(activeTurnCount) <= nodeParallelism and per-agent <= effectiveParallelism",
      "memory: memory.log.jsonl seq/prevSeq continuity, memory.commits.json, profile.json, no pending/corrupt unless rollback test; raw sentinels never in memory files",
      "audit: lane-scoped tool_gate records, fail-closed tool_gate_lane_* records, approval_stale, memory_committed",
      "restart/rollback compare: memory maxSeq/entries/commits never decrease, turn ids unique, featureState/effective per phase; rollback requires featureState=rollback (or explicit p0_config_only) AND effectiveMode=off AND both effectiveParallelism===1",
    ],
    manualItems: MANUAL_ITEMS,
    note: "Live mode requires --live --base <isolated loopback URL not 8790/8791>; redirects are disabled; see docs/agent-concurrency-p4-plan.md.",
    options: {
      phase: opts.phase,
      expectFeature: opts.expectFeature,
      rollbackFeature: opts.rollbackFeature,
      base: opts.base ?? null,
      dataDir: opts.dataDir ?? null,
      agents: opts.agents,
      rawSentinels: opts.rawSentinels,
    },
  };
  console.log(JSON.stringify(plan, null, 2));
}

async function runLive(opts) {
  const checks = [];
  const add = (name, status, detail) => {
    checks.push({ name, status, detail });
  };
  let base = new URL(opts.base);
  if (!base.pathname.endsWith("/")) base = new URL(`${base.origin}/`);
  const report = {
    schema: "agentim/p4-verify/1",
    createdAt: new Date().toISOString(),
    phase: opts.phase,
    base: base.origin,
    dryRun: false,
    expectFeature: opts.expectFeature,
    checks,
    manualItems: MANUAL_ITEMS,
  };

  let cookie = "";
  try {
    const login = await loginIfConfigured(base, opts);
    cookie = login.cookie;
    if (login.attempted) add("auth login", "PASS", "session cookie acquired from env credentials");
  } catch (err) {
    add("auth login", "FAIL", err.message);
  }
  const authHeaders = cookie ? { Cookie: cookie } : {};
  let health;
  try {
    const res = await request(base, "/api/health", { timeoutMs: opts.timeoutMs });
    if (!res.ok || !res.data) throw new Error(`HTTP ${res.status}`);
    if (res.data.ok !== true || res.data.running !== true) {
      add(
        "health reachable",
        "FAIL",
        `HTTP ${res.status} but ok=${String(res.data.ok)} running=${String(res.data.running)}; both must be true`,
      );
      return finishLive(report, opts);
    }
    health = res.data;
    add("health reachable", "PASS", `ok=${health.ok} running=${health.running}`);
  } catch (err) {
    add("health reachable", "FAIL", err.message);
    return finishLive(report, opts);
  }

  const parallelism = health.parallelism ?? {};
  const laneScheduler = health.laneScheduler ?? {};
  if (opts.phase === "rollback") {
    const expectedRollbackFeature = opts.rollbackFeature;
    const rollbackFields = {
      parallelismFeatureState: parallelism.featureState ?? null,
      laneSchedulerFeatureState: laneScheduler.featureState ?? null,
      effectiveMode: laneScheduler.effectiveMode ?? null,
      parallelismEffective: Number(parallelism.effectiveParallelism),
      laneSchedulerEffective: Number(laneScheduler.effectiveParallelism),
    };
    const rolledBack =
      rollbackFields.parallelismFeatureState === expectedRollbackFeature &&
      rollbackFields.laneSchedulerFeatureState === expectedRollbackFeature &&
      rollbackFields.effectiveMode === "off" &&
      rollbackFields.parallelismEffective === 1 &&
      rollbackFields.laneSchedulerEffective === 1;
    add(
      "rollback feature state",
      rolledBack ? "PASS" : "FAIL",
      `expectedFeatureState=${expectedRollbackFeature} ${JSON.stringify(rollbackFields)} (all conditions required)`,
    );
    add(
      "rollback blocked/audit visibility",
      laneScheduler.blockedReason ? "PASS" : "SKIP",
      `blockedReason=${laneScheduler.blockedReason ?? "null"} rollback=${JSON.stringify(parallelism.rollback ?? null)}`,
    );
  } else {
    add(
      "parallelism featureState",
      parallelism.featureState === opts.expectFeature ? "PASS" : "FAIL",
      `featureState=${parallelism.featureState ?? "?"} expected=${opts.expectFeature}`,
    );
    add(
      "laneScheduler effectiveMode",
      laneScheduler.effectiveMode === "production" && laneScheduler.configuredMode === "production"
        ? "PASS"
        : "FAIL",
      `configuredMode=${laneScheduler.configuredMode ?? "?"} effectiveMode=${laneScheduler.effectiveMode ?? "?"} blockedReason=${laneScheduler.blockedReason ?? "null"}`,
    );
    add(
      "effective parallelism > 1",
      Number(parallelism.effectiveParallelism) >= 2 && Number(laneScheduler.effectiveParallelism) >= 2
        ? "PASS"
        : "FAIL",
      `parallelism.effectiveParallelism=${parallelism.effectiveParallelism ?? "?"} laneScheduler.effectiveParallelism=${laneScheduler.effectiveParallelism ?? "?"}`,
    );
    add(
      "node parallelism configured",
      Number(parallelism.nodeParallelism) >= 2 ? "PASS" : "FAIL",
      `nodeParallelism=${parallelism.nodeParallelism ?? "?"}`,
    );
    add(
      "lane metrics present",
      ["activeTurns", "activeLanes", "waiting", "coalesced", "nodeActive", "nodeParallelism"].every(
        (key) => laneScheduler[key] !== undefined,
      )
        ? "PASS"
        : "SKIP",
      JSON.stringify({
        activeTurns: laneScheduler.activeTurns,
        activeLanes: laneScheduler.activeLanes,
        waiting: laneScheduler.waiting,
        coalesced: laneScheduler.coalesced,
        nodeActive: laneScheduler.nodeActive,
      }),
    );
    if (
      laneScheduler.nodeActive !== undefined &&
      laneScheduler.nodeParallelism !== undefined &&
      Number(laneScheduler.nodeActive) > Number(laneScheduler.nodeParallelism)
    ) {
      add(
        "node cap invariant",
        "FAIL",
        `nodeActive=${laneScheduler.nodeActive} > nodeParallelism=${laneScheduler.nodeParallelism}`,
      );
    } else if (laneScheduler.nodeActive !== undefined) {
      add(
        "node cap invariant",
        "PASS",
        `nodeActive=${laneScheduler.nodeActive} <= nodeParallelism=${laneScheduler.nodeParallelism}`,
      );
    }
  }

  let agents = null;
  try {
    const res = await request(base, "/api/agents", { headers: authHeaders, timeoutMs: opts.timeoutMs });
    if (res.ok && Array.isArray(res.data?.agents)) {
      agents = res.data.agents;
    } else {
      add(
        "agents API",
        res.status === 401 || res.status === 403 ? "SKIP" : "FAIL",
        `HTTP ${res.status}${res.status === 401 ? " (set AGENT_IM_P4_USER/PASSWORD)" : ""}`,
      );
    }
  } catch (err) {
    add("agents API", "FAIL", err.message);
  }
  if (agents) {
    let selected = [];
    if (opts.agents.length) {
      const unresolved = [];
      const ambiguous = [];
      for (const token of opts.agents) {
        const matches = resolveAgentSelector(agents, token);
        if (!matches.length) {
          unresolved.push(token);
        } else if (matches.length > 1) {
          ambiguous.push(`${token} -> ${matches.map((agent) => agent.id).join("|")}`);
        } else {
          const match = matches[0];
          if (!selected.some((agent) => agent.id === match.id)) selected.push(match);
        }
      }
      if (unresolved.length) {
        add(
          "fixture agents",
          "FAIL",
          `unresolved selectors: ${unresolved.join(", ")}; pass agent id or name from /api/agents`,
        );
      }
      if (ambiguous.length) {
        add("fixture agents", "FAIL", `ambiguous selectors: ${ambiguous.join("; ")}; pass full Matrix id`);
      }
    } else {
      selected = agents.filter((agent) => agent.parallelism !== undefined).slice(0, 30);
      if (!selected.length) {
        add("fixture agents", "SKIP", "no agents with parallelism fields; pass --agents <id-or-name>");
      }
    }
    let totalActive = 0;
    let laneViolation = false;
    for (const agent of selected) {
      const configured = Number(agent.configuredParallelism);
      const effective = Number(agent.effectiveParallelism);
      const eligible = Boolean(agent.runtimeCapabilities?.parallelEligible);
      if (opts.phase === "rollback") {
        if (effective !== 1)
          add(`agent ${agent.id} rollback effective`, "FAIL", `effectiveParallelism=${effective}`);
      } else if (eligible && agent.runtime !== "script") {
        add(
          `agent ${agent.id} configured/effective`,
          configured >= 2 && effective >= 2 ? "PASS" : "FAIL",
          `configured=${configured} effective=${effective} runtime=${agent.runtime} featureState=${agent.featureState}`,
        );
      } else if (effective !== 1) {
        add(
          `agent ${agent.id} unsupported serial`,
          "FAIL",
          `runtime=${agent.runtime} eligible=${eligible} effective=${effective}`,
        );
      }
      if (
        agent.featureState !== undefined &&
        opts.phase !== "rollback" &&
        agent.featureState !== opts.expectFeature
      ) {
        add(
          `agent ${agent.id} featureState`,
          "FAIL",
          `agent=${agent.featureState} expected=${opts.expectFeature}`,
        );
      }
      const active = Number(agent.activeTurnCount ?? 0);
      totalActive += active;
      if (effective >= 1 && active > effective) {
        add(`agent ${agent.id} cap`, "FAIL", `activeTurnCount=${active} > effectiveParallelism=${effective}`);
      }
      const byLane = new Map();
      for (const turn of agent.activeTurns ?? []) {
        byLane.set(turn.laneKey ?? "(none)", (byLane.get(turn.laneKey ?? "(none)") ?? 0) + 1);
        if (!turn.laneKey || !turn.slotId || !turn.epoch) {
          add(`agent ${agent.id} active turn identity`, "FAIL", JSON.stringify(turn));
        }
      }
      for (const [laneKey, count] of byLane.entries()) {
        if (count > 1) {
          laneViolation = true;
          add(`agent ${agent.id} lane active<=1`, "FAIL", `lane=${laneKey} active=${count}`);
        }
      }
    }
    if (selected.length) {
      if (!laneViolation) add("per-lane active<=1", "PASS", `checked ${selected.length} agents`);
      const nodeCap = Number(parallelism.nodeParallelism ?? laneScheduler.nodeParallelism ?? 0);
      if (opts.phase !== "rollback" && nodeCap > 0) {
        add(
          "global active cap",
          totalActive <= nodeCap ? "PASS" : "FAIL",
          `active=${totalActive} nodeParallelism=${nodeCap}`,
        );
      }
    }
  }

  let dataSummary = null;
  if (opts.dataDir) {
    try {
      dataSummary = summarizeDataDir(resolve(opts.dataDir));
      report.dataSummary = dataSummary;
      const memoryEntries = Object.entries(dataSummary.memories);
      if (!dataSummary.exists) {
        add("data dir", "FAIL", `missing: ${opts.dataDir}`);
      } else if (!memoryEntries.length) {
        add("memory files", "SKIP", "no agents/*/memory directory found");
      } else {
        for (const [name, mem] of memoryEntries) {
          const ok = mem.seqContiguous && mem.commitsValid && mem.profileValid && mem.corruptFiles === 0;
          add(
            `memory ${name}`,
            ok ? "PASS" : "FAIL",
            `entries=${mem.entries} maxSeq=${mem.maxSeq} commits=${mem.commits} contiguous=${mem.seqContiguous} profileValid=${mem.profileValid} corrupt=${mem.corruptFiles} pending=${mem.pendingLines}`,
          );
          if (opts.phase === "rollback" && mem.pendingLines > 0) {
            add(
              `memory ${name} rollback pending`,
              "FAIL",
              `memory.pending.jsonl has ${mem.pendingLines} line(s)`,
            );
          }
        }
      }
      add(
        "turn store",
        dataSummary.turnIdsUnique ? "PASS" : "FAIL",
        `turns=${dataSummary.turnCount} running=${dataSummary.runningTurns} uniqueIds=${dataSummary.turnIdsUnique}`,
      );
      const audit = dataSummary.audit;
      if (!audit.exists) {
        add("audit toolGate evidence", "SKIP", "audit.jsonl not found");
      } else {
        add(
          "audit lane-scoped tool_gate evidence",
          audit.toolGateLaneEvents > 0 ? "PASS" : "SKIP",
          `toolGateLaneEvents=${audit.toolGateLaneEvents} failClosed=${audit.toolGateFailClosed} approvalStale=${audit.approvalStale} memoryCommitted=${audit.memoryCommitted}`,
        );
        if (audit.memoryCommitted > 0 || Object.keys(dataSummary.memories).length > 0) {
          add(
            "audit memory commit evidence",
            audit.memoryCommitted > 0 ? "PASS" : "SKIP",
            `memoryCommitted=${audit.memoryCommitted}`,
          );
        }
        if (opts.phase === "rollback") {
          add(
            "audit rollback/degrade evidence",
            audit.rollbackEvents > 0 ? "PASS" : "SKIP",
            `events=${audit.rollbackEvents}`,
          );
        }
      }
    } catch (err) {
      add("data dir inspection", "FAIL", err.message);
    }
  }
  if (opts.rawSentinels.length) {
    if (!opts.dataDir || !dataSummary?.exists) {
      add(
        "raw sentinel isolation",
        "SKIP",
        "raw sentinels require --data-dir pointing at the isolated instance data dir",
      );
    } else {
      try {
        const scan = scanRawSentinels(resolve(opts.dataDir), opts.rawSentinels);
        if (scan.hits.length) {
          const sample = scan.hits
            .slice(0, 8)
            .map((hit) => `${hit.agent}/${hit.file}:raw#${hit.index + 1}`)
            .join(", ");
          add(
            "raw sentinel isolation",
            "FAIL",
            `${scan.hits.length} raw sentinel hit(s) in memory files (${scan.filesScanned} scanned): ${sample}`,
          );
        } else {
          add(
            "raw sentinel isolation",
            "PASS",
            `no raw sentinel in memory files (${scan.filesScanned} files, ${opts.rawSentinels.length} sentinels)`,
          );
        }
      } catch (err) {
        add("raw sentinel isolation", "FAIL", err.message);
      }
    }
  }
  if (opts.compare) {
    const previous = readJsonFile(resolve(opts.compare));
    if (!previous?.dataSummary) {
      add("compare previous report", "SKIP", "previous report missing dataSummary");
    } else {
      const prevMems = previous.dataSummary.memories ?? {};
      const curMems = dataSummary?.memories ?? {};
      let preserved = true;
      for (const [name, prev] of Object.entries(prevMems)) {
        const cur = curMems[name];
        if (!cur || cur.maxSeq < prev.maxSeq || cur.entries < prev.entries || cur.commits < prev.commits) {
          preserved = false;
          add(
            `compare memory ${name}`,
            "FAIL",
            `prev=${JSON.stringify(prev)} cur=${JSON.stringify(cur ?? null)}`,
          );
        }
      }
      if (preserved) {
        add(
          "compare memory preservation",
          "PASS",
          `agents=${Object.keys(prevMems).length} maxSeq/entries/commits non-decreasing`,
        );
      }
    }
  }
  return finishLive(report, opts);
}

function finishLive(report, opts) {
  const failed = report.checks.filter((check) => check.status === "FAIL").length;
  report.summary = {
    pass: report.checks.filter((check) => check.status === "PASS").length,
    fail: failed,
    skip: report.checks.filter((check) => check.status === "SKIP").length,
    manual: report.manualItems.length,
  };
  if (opts.out) {
    const outPath = resolve(opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report, null, 2));
  return failed ? 1 : 0;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(String(err.message ?? err));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  if (!opts.live) {
    runDryRun(opts);
    return;
  }
  const problem = validateIsolation(opts);
  if (problem) {
    console.error(`REFUSED: ${problem}`);
    process.exitCode = 2;
    return;
  }
  const code = await runLive(opts);
  process.exitCode = code;
}

await main();
