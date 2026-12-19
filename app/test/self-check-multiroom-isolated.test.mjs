import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const IDLE = "@idleworker:localhost";
const QUIET = "@quietworker:localhost";
const BYSTANDER = "@bystander:localhost";
const ROOM_A = "!room-a:localhost";
const ROOM_B = "!room-b:localhost";
const ROOM_P = "!room-paused:localhost";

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
  const delivered = new Set();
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
      const match = url.pathname.match(/\/rooms\/([^/]+)\/joined_members$/);
      const roomId = match ? decodeURIComponent(match[1]) : "";
      const joined = { [ADMIN]: { display_name: "Admin" }, [IDLE]: { display_name: "Idle Worker" } };
      if (roomId === ROOM_A) joined[QUIET] = { display_name: "Quiet Worker" };
      else joined[BYSTANDER] = { display_name: "Bystander" };
      res.end(JSON.stringify({ joined }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/joined_rooms")) {
      const rooms = userId === IDLE ? [ROOM_P, ROOM_B, ROOM_A] : [ROOM_A];
      res.end(JSON.stringify({ joined_rooms: rooms }));
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/messages")) {
      res.end(JSON.stringify({ chunk: [], start: "s0", end: null }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      const syncFor = (rooms) => ({ next_batch: "s1", rooms: { join: rooms }, presence: { events: [] } });
      if (userId === IDLE && !delivered.has(userId)) {
        delivered.add(userId);
        const ts = Date.now();
        const makeEvent = (roomId, body, mentions = []) => {
          eventSeq += 1;
          return {
            event_id: `$evt-${eventSeq}`,
            type: "m.room.message",
            sender: ADMIN,
            origin_server_ts: ts,
            room_id: roomId,
            content: {
              msgtype: "m.text",
              body,
              ...(mentions.length ? { "m.mentions": { user_ids: mentions } } : {}),
            },
          };
        };
        const eventP = makeEvent(ROOM_P, "paused room backlog", [IDLE]);
        const eventB = makeEvent(ROOM_B, "active room unread", [IDLE]);
        res.end(
          JSON.stringify(
            syncFor({
              [ROOM_P]: { timeline: { events: [eventP] } },
              [ROOM_B]: { timeline: { events: [eventB] } },
              [ROOM_A]: { timeline: { events: [] } },
            }),
          ),
        );
        return;
      }
      if (userId === QUIET && !delivered.has(userId)) {
        delivered.add(userId);
        res.end(JSON.stringify(syncFor({ [ROOM_A]: { timeline: { events: [] } } })));
        return;
      }
      res.end(JSON.stringify(syncFor({})));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/createRoom")) {
      res.end(JSON.stringify({ room_id: ROOM_A }));
      return;
    }
    if (req.method === "POST" && url.pathname.includes("/join/")) {
      res.end(JSON.stringify({ room_id: ROOM_A }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({}));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

async function waitFor(fn, label, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function auditEvents(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

test("self-check ignores another room's later turn watermark and a paused room's backlog", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-self-check-multiroom-"));
  const matrix = await startFakeMatrix();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((resolveExit) => {
        child.once("exit", resolveExit);
        setTimeout(resolveExit, 2000);
      });
    }
    matrix.server.closeAllConnections?.();
    await new Promise((resolveClose) => matrix.server.close(resolveClose));
    rmSync(dataDir, { recursive: true, force: true });
  });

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
  const room = (id, memberIds, extra = {}) => ({
    id,
    kind: "group",
    name: id,
    mode: "brief",
    memberIds,
    ownerId: ADMIN,
    invitePolicy: "members",
    tenantId: "default",
    speakingMode: "mentions",
    paused: false,
    createdAt: new Date(now).toISOString(),
    lastReadTs: now,
    ...extra,
  });
  const fakeClaudeJs = join(dataDir, "fake-claude.mjs");
  writeFileSync(
    fakeClaudeJs,
    `let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.includes('"type":"user"')) continue;
    process.stdout.write(JSON.stringify({
      type: "result",
      session_id: "fake-claude-selfcheck",
      usage: { input_tokens: 1, output_tokens: 1 },
      total_cost_usd: 0,
    }) + "\\n", () => process.exit(0));
  }
});
`,
    "utf8",
  );
  const fakeClaudeBin =
    process.platform === "win32" ? join(dataDir, "fake-claude.cmd") : join(dataDir, "fake-claude.sh");
  writeFileSync(
    fakeClaudeBin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${fakeClaudeJs}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeJs}" "$@"\n`,
    process.platform === "win32" ? "utf8" : { encoding: "utf8", mode: 0o755 },
  );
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
        // Start paused so the mention is ingested without a normal wake; after
        // resuming, the quiet-room self-check fallback must pick it up.
        agent("idleworker", IDLE, { runtime: "claude", script: null, model: "fake", status: "paused" }),
        agent("quietworker", QUIET),
        { ...agent("bystander", BYSTANDER), status: "paused" },
      ],
      rooms: [
        room(ROOM_A, [ADMIN, IDLE, QUIET]),
        room(ROOM_P, [ADMIN, IDLE, BYSTANDER], { paused: true }),
        room(ROOM_B, [ADMIN, IDLE, BYSTANDER]),
      ],
    }),
  );
  for (const dir of [
    "agents",
    "teams",
    "media",
    "backups",
    "agents/idleworker",
    "agents/quietworker",
    "agents/bystander",
  ]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
  const auth = new AuthStore({ dataDir });
  auth.ensureAdmin({
    id: ADMIN,
    username: "admin",
    password: "admin-password",
    displayName: "Admin",
    tenantId: "default",
  });
  // Seed a completed turn in ROOM_A whose timestamp is in the future relative
  // to the incoming ROOM_B/ROOM_P messages: a global per-agent watermark would
  // wrongly treat those messages as read, while per-room watermarks must not.
  const futureIso = new Date(now + 3_600_000).toISOString();
  writeFileSync(
    join(dataDir, "turns.json"),
    JSON.stringify({
      version: 1,
      turns: [
        {
          id: "turn-seed-a",
          roomId: ROOM_A,
          threadId: "main",
          triggerEventId: "$seed-trigger",
          agentId: IDLE,
          floorVersion: 0,
          status: "sent",
          createdAt: futureIso,
          updatedAt: futureIso,
          sessionId: null,
          outboundEventId: null,
          error: null,
        },
      ],
    }),
  );

  let logs = "";
  child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_IM_HOST: "127.0.0.1",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: "enabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_BUS: "1",
      AGENT_IM_WRITE_RATE_LIMIT: "1000",
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: base,
      AGENT_IM_PEER_PING_MS: "0",
      AGENT_IM_TASK_HEARTBEAT_MS: "0",
      AGENT_IM_AGENT_SELF_CHECK_MS: "2000",
      AGENT_IM_CLAUDE_BIN: fakeClaudeBin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${base}/api/health`);
        return res.ok;
      } catch {
        return false;
      }
    },
    `server ready\n${logs}`,
    15_000,
  );
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin-password" }),
  });
  const loginData = await loginRes.json();
  const resumeRes = await fetch(`${base}/api/agents/${encodeURIComponent(IDLE)}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${loginData.token}`,
    },
    body: JSON.stringify({ status: "active" }),
  });
  assert.equal(resumeRes.status, 200, await resumeRes.text());
  const auditPath = join(dataDir, "audit.jsonl");
  try {
    await waitFor(
      () =>
        auditEvents(auditPath).some(
          (ev) => ev.kind === "self_check_replay" && ev.agentId === IDLE && ev.roomId === ROOM_B,
        ),
      `self-check replay in the active unread room\n${logs}`,
      // Under the full parallel suite the first 5s boot tick can land before the
      // initial sync is ingested; allow the next 30s tick to be observed.
      35_000,
      150,
    );
  } catch (err) {
    console.error("SELFCHECK LOGS\n" + logs);
    throw err;
  }
  await new Promise((r) => setTimeout(r, 1500));
  const audits = auditEvents(auditPath);
  const replays = audits.filter((ev) => ev.kind === "self_check_replay");
  assert.equal(
    replays.some((ev) => ev.agentId === IDLE && ev.roomId === ROOM_P),
    false,
    "paused room must not be chosen for the replay",
  );
  assert.equal(
    replays.some((ev) => ev.agentId === QUIET),
    false,
    "quiet agent has no unread signal",
  );
  assert.equal(
    replays.filter((ev) => ev.agentId === IDLE && ev.roomId === ROOM_B).length,
    1,
    "target replayed once in the active room",
  );
  assert.equal(replays.find((ev) => ev.agentId === IDLE && ev.roomId === ROOM_B)?.reason, "addressed_signal");
  assert.equal(
    audits.some((ev) => ev.kind === "self_check_wake" && ev.reason === "unread_messages"),
    false,
    "legacy synthetic self-check prompt path is retired",
  );
});
