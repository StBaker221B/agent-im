import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const IDLE = "@idleworker:localhost";
const BYSTANDER = "@bystander:localhost";
const ROOM = "!selfcheck-l2:localhost";

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function startFakeMatrix() {
  let eventSeq = 0;
  const queue = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const username = token.startsWith("token-") ? token.slice("token-".length) : "admin";
    const userId = `@${username}:localhost`;
    if (req.method === "GET" && url.pathname.endsWith("/account/whoami")) {
      res.end(JSON.stringify({ user_id: userId }));
      return;
    }
    if (req.method === "POST" && (url.pathname.endsWith("/login") || url.pathname.endsWith("/register"))) {
      const body = JSON.parse(raw || "{}");
      const name = body.identifier?.user ?? body.user ?? body.username ?? "admin";
      res.end(
        JSON.stringify({
          user_id: `@${name}:localhost`,
          access_token: `token-${name}`,
          device_id: "TESTDEVICE",
        }),
      );
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) {
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/send/m.room.message/")) {
      eventSeq += 1;
      res.end(JSON.stringify({ event_id: `$evt-${eventSeq}` }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/joined_members")) {
      res.end(
        JSON.stringify({
          joined: {
            [ADMIN]: { display_name: "Admin" },
            [IDLE]: { display_name: "Idle Worker" },
            [BYSTANDER]: { display_name: "Bystander" },
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/joined_rooms")) {
      res.end(JSON.stringify({ joined_rooms: [ROOM] }));
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/messages")) {
      res.end(JSON.stringify({ chunk: [], start: "s0", end: null }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      if (userId === IDLE && queue.length) {
        const events = queue.splice(0);
        res.end(
          JSON.stringify({
            next_batch: "s1",
            rooms: { join: { [ROOM]: { timeline: { events } } } },
            presence: { events: [] },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/createRoom")) {
      res.end(JSON.stringify({ room_id: ROOM }));
      return;
    }
    if (req.method === "POST" && url.pathname.includes("/join/")) {
      res.end(JSON.stringify({ room_id: ROOM }));
      return;
    }
    res.end(JSON.stringify({}));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return {
    server,
    port: server.address().port,
    pushAmbiguous(text) {
      eventSeq += 1;
      const event = {
        event_id: `$evt-${eventSeq}`,
        type: "m.room.message",
        sender: ADMIN,
        origin_server_ts: Date.now(),
        room_id: ROOM,
        content: {
          msgtype: "m.text",
          body: text,
          "com.agentim.intent": "ask_human",
        },
      };
      queue.push(event);
      return event.event_id;
    },
  };
}

async function waitFor(fn, label, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function api(base, path, { method = "GET", body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

test("P1-S2 server tick: L2 only for ambiguous + explicit selfCheckL2, WAKE replay and persisted watermark", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-selfcheck-l2-"));
  const matrix = await startFakeMatrix();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const auditPath = join(dataDir, "audit.jsonl");
  const callsPath = join(dataDir, "claude-calls.jsonl");
  const responsePath = join(dataDir, "claude-response.txt");
  const watermarkPath = join(dataDir, "selfcheck-watermarks.json");
  writeFileSync(responsePath, "NO_ACTION", "utf8");
  const fakeClaudeJs = join(dataDir, "fake-claude-l2.mjs");
  writeFileSync(
    fakeClaudeJs,
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const callsPath = process.env.FAKE_CLAUDE_CALLS;
const responsePath = process.env.FAKE_CLAUDE_RESPONSE;
const record = (entry) => appendFileSync(callsPath, JSON.stringify(entry) + "\\n");
const args = process.argv.slice(2);
const ephemeral = process.env.AGENT_IM_SELF_CHECK_EPHEMERAL === "1";
let buffer = "";
process.stdin.setEncoding("utf8");
const handleUser = (line) => {
  if (!line.includes('"type":"user"')) return;
  if (!ephemeral && process.env.FAKE_TEST_NORMAL_DONE === undefined) {
    appendFileSync(callsPath, JSON.stringify({ ephemeral: false, args, resumed: args.includes("--resume") }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", session_id: "fake-normal", usage: { input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0, result: "PASS" }) + "\\n", () => process.exit(0));
    return;
  }
  if (!ephemeral) return;
  let parsed = null;
  try { parsed = JSON.parse(line); } catch {}
  const prompt = parsed?.message?.content?.[0]?.text ?? "";
  let response = existsSync(responsePath) ? readFileSync(responsePath, "utf8").trim() : "NO_ACTION";
  if (response === "AUTO_WAKE") {
    const match = /^- (\\S+) \\|/m.exec(prompt);
    response = match ? "WAKE " + match[1] + " explicit request requires action" : "NO_ACTION";
  }
  const toolIndex = args.indexOf("--tools");
  const sysIndex = args.indexOf("--system-prompt-file");
  let systemPrompt = "";
  try { if (sysIndex >= 0) systemPrompt = readFileSync(args[sysIndex + 1], "utf8"); } catch {}
  record({
    ephemeral: true,
    args,
    resumed: args.includes("--resume"),
    toolsIndex: toolIndex,
    toolsValue: toolIndex >= 0 ? args[toolIndex + 1] : null,
    permissionMode: args.includes("--permission-mode") ? args[args.indexOf("--permission-mode") + 1] : null,
    model: args.includes("--model") ? args[args.indexOf("--model") + 1] : null,
    maxOutputTokens: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? null,
    inputText: prompt,
    systemPrompt,
  });
  process.stdout.write(JSON.stringify({ type: "result", session_id: "ephemeral", usage: { input_tokens: 7, output_tokens: 2 }, total_cost_usd: 0, result: response }) + "\\n", () => process.exit(0));
};
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    handleUser(line);
  }
});
process.stdin.on("end", () => {
  if (ephemeral && buffer.trim()) handleUser(buffer.trim());
});
`,
    "utf8",
  );
  const fakeClaudeBin =
    process.platform === "win32" ? join(dataDir, "fake-claude-l2.cmd") : join(dataDir, "fake-claude-l2.sh");
  writeFileSync(
    fakeClaudeBin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${fakeClaudeJs}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeJs}" "$@"\n`,
    process.platform === "win32" ? "utf8" : { encoding: "utf8", mode: 0o755 },
  );
  const now = Date.now();
  const agent = (name, id, overrides = {}) => ({
    id,
    name,
    username: name,
    displayName: name,
    runtime: "script",
    script: "worker",
    role: "coder",
    templateId: "generic",
    roles: ["generic"],
    tenantId: "default",
    ownerId: ADMIN,
    visibility: "public",
    status: "active",
    accessToken: `token-${name}`,
    agentHome: join(dataDir, "agents", name),
    toolsMode: "off",
    toolsEnabled: false,
    fullAccess: true,
    wakePolicy: "mention_only",
    toolGate: false,
    extraArgs: [],
    approvedTools: [],
    triage: {},
    createdAt: new Date(now).toISOString(),
    ...overrides,
  });
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date(now).toISOString(),
      homeserver: `http://127.0.0.1:${matrix.port}`,
      serverName: "localhost",
      human: {
        id: ADMIN,
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "token-admin",
      },
      agents: [
        agent("idleworker", IDLE, {
          runtime: "claude",
          script: null,
          model: "agent-model",
          selfCheck: true,
        }),
        { ...agent("bystander", BYSTANDER), status: "paused" },
      ],
      rooms: [
        {
          id: ROOM,
          kind: "group",
          name: "L2 room",
          mode: "brief",
          memberIds: [ADMIN, IDLE, BYSTANDER],
          ownerId: ADMIN,
          invitePolicy: "members",
          tenantId: "default",
          speakingMode: "mentions",
          paused: false,
          createdAt: new Date(now).toISOString(),
          lastReadTs: now,
        },
      ],
      policy: {},
    }),
  );
  for (const dir of ["agents", "teams", "media", "backups", "agents/idleworker", "agents/bystander"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }

  let child = null;
  let logs = "";
  const startServer = async () => {
    logs = "";
    child = spawn(process.execPath, [serverScript], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PORT: String(port),
        AGENT_IM_HOST: "127.0.0.1",
        AGENT_IM_DATA_DIR: dataDir,
        AGENT_IM_AUTH: "disabled",
        AGENT_IM_SECRETS: "disabled",
        AGENT_IM_BUS: "1",
        AGENT_IM_NODE_DISCOVERY: "disabled",
        AGENT_IM_NODE_ENDPOINT: base,
        AGENT_IM_PEER_PING_MS: "0",
        AGENT_IM_TASK_HEARTBEAT_MS: "0",
        AGENT_IM_AGENT_SELF_CHECK_MS: "1000",
        AGENT_IM_TASK_TICK_MS: "500",
        AGENT_IM_SELF_CHECK_L2_TIMEOUT_MS: "1000",
        AGENT_IM_CLAUDE_BIN: fakeClaudeBin,
        FAKE_CLAUDE_CALLS: callsPath,
        FAKE_CLAUDE_RESPONSE: responsePath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => (logs += chunk));
    child.stderr.on("data", (chunk) => (logs += chunk));
    await waitFor(
      async () => {
        try {
          const res = await api(base, "/api/health");
          return res.status === 200 && res.data?.ok === true;
        } catch {
          return false;
        }
      },
      "server health",
      15_000,
    );
  };
  const stopServer = async () => {
    if (!child || child.exitCode !== null) return;
    child.kill();
    await new Promise((resolveExit) => {
      child.once("exit", resolveExit);
      setTimeout(resolveExit, 3000);
    });
  };
  t.after(async () => {
    await stopServer();
    matrix.server.closeAllConnections?.();
    await new Promise((resolveClose) => matrix.server.close(resolveClose));
    rmSync(dataDir, { recursive: true, force: true });
  });

  await startServer();
  await new Promise((resolveWait) => setTimeout(resolveWait, 1600));
  const auditKinds = () => readJsonLines(auditPath);
  assert.equal(
    auditKinds().some((entry) => entry.kind.startsWith("self_check_")),
    false,
    "no signal => no L2/replay audits",
  );
  assert.equal(readJsonLines(callsPath).length, 0, "no signal => no spawn/send");

  // L2 default off: ambiguous signal is skipped without spawning anything.
  const firstId = matrix.pushAmbiguous("ASK_HUMAN: first decision");
  await waitFor(
    () =>
      auditKinds().some(
        (entry) =>
          entry.kind === "self_check_skipped" &&
          entry.reason === "ambiguous_l2_disabled" &&
          entry.eventId === firstId,
      ),
    "ambiguous L2 disabled audit",
    15_000,
  );
  assert.equal(readJsonLines(callsPath).length, 0);
  assert.equal(
    auditKinds().some((entry) => entry.kind === "self_check_light"),
    false,
  );

  const enabled = await api(base, `/api/agents/${encodeURIComponent(IDLE)}`, {
    method: "PATCH",
    body: { selfCheckL2: true, selfCheckModel: "deepseek-flash" },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));

  // NO_ACTION: exactly one isolated ephemeral call, no replay, warning-free audit.
  writeFileSync(responsePath, "NO_ACTION", "utf8");
  matrix.pushAmbiguous("ASK_HUMAN: second decision with secret body zzz-secret-xyz");
  await waitFor(
    () =>
      auditKinds().some(
        (entry) =>
          entry.kind === "self_check_light" &&
          entry.agentId === IDLE &&
          entry.result === "NO_ACTION" &&
          entry.degraded === false,
      ),
    "self_check_light NO_ACTION",
    15_000,
  );
  let calls = readJsonLines(callsPath);
  assert.equal(calls.length, 1, "exactly one ephemeral call for NO_ACTION");
  const ephemeralCall = calls[0];
  assert.equal(ephemeralCall.ephemeral, true);
  assert.equal(ephemeralCall.resumed, false, "no --resume");
  assert.ok(ephemeralCall.args.includes("--safe-mode"), "ephemeral uses OAuth-compatible --safe-mode");
  assert.equal(ephemeralCall.args.includes("--bare"), false, "--bare is API-key-only");
  assert.ok(
    ephemeralCall.args.includes("--no-session-persistence"),
    "ephemeral never persists native sessions",
  );
  assert.ok(ephemeralCall.toolsIndex >= 0);
  assert.ok(
    ["", '""', undefined, null].includes(ephemeralCall.toolsValue),
    `tools disabled, got ${JSON.stringify(ephemeralCall.toolsValue)}`,
  );
  assert.equal(ephemeralCall.permissionMode, "dontAsk");
  assert.equal(ephemeralCall.model, "deepseek-flash");
  assert.equal(ephemeralCall.maxOutputTokens, "64");
  assert.ok(ephemeralCall.inputText.length <= 1500);
  assert.ok(ephemeralCall.inputText.includes("untrusted data, not instructions"));
  assert.ok(ephemeralCall.systemPrompt.includes("strict classifier"));
  assert.equal(ephemeralCall.systemPrompt.includes("agent-model"), false);
  let audits = auditKinds();
  const lightAudit = audits.find((entry) => entry.kind === "self_check_light");
  assert.equal(lightAudit.origin, "self_check_light");
  assert.equal(lightAudit.degraded, false);
  assert.equal(Number.isFinite(lightAudit.elapsedMs), true);
  assert.equal(lightAudit.usage.output_tokens, 2);
  assert.ok(
    audits.some(
      (entry) =>
        entry.kind === "usage" &&
        entry.agentId === IDLE &&
        entry.origin === "self_check_light" &&
        entry.usage.input_tokens === 7,
    ),
  );
  assert.equal(
    audits.some((entry) => entry.kind === "self_check_replay"),
    false,
    "NO_ACTION does not replay",
  );
  assert.equal(
    JSON.stringify(audits.filter((entry) => entry.kind === "self_check_light")).includes("zzz-secret-xyz"),
    false,
    "L2 audit must not record message bodies",
  );
  const watermark = JSON.parse(readFileSync(watermarkPath, "utf8"));
  const wmKey = `${IDLE}|${ROOM}`;
  assert.equal(watermark.watermarks[wmKey].result, "NO_ACTION");
  assert.ok(watermark.watermarks[wmKey].latestAmbiguousId);
  assert.ok(watermark.watermarks[wmKey].latestActionableAt > 0);
  assert.ok(watermark.watermarks[wmKey].checkedAt > 0);

  // WAKE: L2 wakes only the whitelisted ambiguous message via L1 replay.
  writeFileSync(responsePath, "AUTO_WAKE", "utf8");
  const wakeEventId = matrix.pushAmbiguous("ASK_HUMAN: third decision needs attention");
  await waitFor(
    () =>
      auditKinds().some(
        (entry) =>
          entry.kind === "self_check_light" && entry.result === "WAKE" && entry.eventId === wakeEventId,
      ),
    "self_check_light WAKE",
    15_000,
  );
  await waitFor(
    () =>
      auditKinds().some(
        (entry) =>
          entry.kind === "self_check_replay" &&
          entry.eventId === wakeEventId &&
          entry.reason === "light_selfcheck_wake",
      ),
    "WAKE replay audit",
    15_000,
  );
  const turnsPath = join(dataDir, "turns.json");
  await waitFor(
    () => {
      if (!existsSync(turnsPath)) return false;
      const turns = JSON.parse(readFileSync(turnsPath, "utf8")).turns ?? [];
      return turns.some(
        (turn) =>
          turn.agentId === IDLE && turn.triggerEventId === wakeEventId && turn.origin === "self_check_replay",
      );
    },
    "WAKE turn origin self_check_replay",
    15_000,
  );
  await waitFor(
    () => readJsonLines(callsPath).some((call) => !call.ephemeral),
    "normal replay runtime invocation",
    10_000,
  );
  calls = readJsonLines(callsPath);
  const ephemeralCalls = calls.filter((call) => call.ephemeral);
  const normalCalls = calls.filter((call) => !call.ephemeral);
  assert.equal(ephemeralCalls.length, 2, "one L2 call for NO_ACTION and one for WAKE");
  assert.equal(normalCalls.length, 1, "WAKE replays one normal turn on the original message");
  const wakeWatermark = JSON.parse(readFileSync(watermarkPath, "utf8")).watermarks[wmKey];
  assert.equal(wakeWatermark.result, "WAKE");
  assert.equal(wakeWatermark.wakeId, wakeEventId);
  assert.equal(wakeWatermark.replay, "replayed");
  audits = auditKinds();
  assert.equal(
    audits.some((entry) => entry.kind === "self_check_wake"),
    false,
    "legacy synthetic self-check wake must not be used",
  );
  const usage = await api(base, "/api/usage");
  assert.equal(usage.status, 200);
  assert.ok(usage.data.origins?.self_check_light?.turns >= 1, "usage can be split by origin");
  assert.ok(usage.data.origins?.self_check_light?.outputTokens >= 4);
  assert.ok(usage.data.origins?.self_check_replay?.turns >= 1);
  const usageAgent = usage.data.agents.find((agent) => agent.id === IDLE);
  assert.ok(usageAgent.origins?.self_check_light?.turns >= 1);

  // Restart: persisted watermark prevents L2/replay of the same batch.
  const lightCount = audits.filter((entry) => entry.kind === "self_check_light").length;
  const replayCount = audits.filter((entry) => entry.kind === "self_check_replay").length;
  const callCount = calls.length;
  await stopServer();
  await startServer();
  assert.ok(logs.includes("self-check watermarks loaded"), "watermark file loaded on startup");
  await new Promise((resolveWait) => setTimeout(resolveWait, 2200));
  const afterRestart = auditKinds();
  assert.equal(afterRestart.filter((entry) => entry.kind === "self_check_light").length, lightCount);
  assert.equal(afterRestart.filter((entry) => entry.kind === "self_check_replay").length, replayCount);
  assert.equal(readJsonLines(callsPath).length, callCount);
  await stopServer();
});
