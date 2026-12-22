import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { automationWebhookSignature } from "../automations.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const serverScript = resolve(here, "..", "server.mjs");
const ADMIN = "@admin:localhost";
const U2 = "@u2:localhost";
const AGENT = "@agent:localhost";
const EXT = "@external:localhost";
const OTHER = "@other:localhost";
const EXTRA = "@extra:localhost";
const INTAKE = "@intake:localhost";
const SYSTEM = "@agentim-system:localhost";
const ROOM = "!control-path:localhost";
const TOKENS = new Map([
  ["human-token", ADMIN],
  ["u2-token", U2],
  ["agent-token", AGENT],
  ["external-token", EXT],
  ["other-token", OTHER],
  ["extra-token", EXTRA],
  ["intake-token", INTAKE],
  ["system-token", SYSTEM],
]);

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function waitFor(fn, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function createFakeMatrix() {
  const members = new Map([[ROOM, new Set([ADMIN, U2, AGENT, EXT])]]);
  const sent = [];
  const calls = { join: [], leave: [], invite: [] };
  const events = new Map([
    [
      `${ROOM}|$tool-card-1`,
      {
        event_id: "$tool-card-1",
        sender: AGENT,
        origin_server_ts: Date.now(),
        type: "m.room.message",
        content: {
          msgtype: "m.text",
          body: "申请工具：Bash（测试）",
          "com.agentim.intent": "tool_request",
          "com.agentim.tool": "Bash",
          "com.agentim.schema": "1",
        },
      },
    ],
  ]);
  let roomSeq = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const user = TOKENS.get(token) ?? null;
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname.endsWith("/account/whoami")) {
      if (!user) return send(401, { errcode: "M_UNKNOWN_TOKEN" });
      return send(200, { user_id: user });
    }
    if (req.method === "POST" && url.pathname.endsWith("/login")) {
      const body = JSON.parse(raw || "{}");
      const name = body.identifier?.user ?? body.username ?? "admin";
      return send(200, {
        user_id: `@${name}:localhost`,
        access_token: "human-token",
        device_id: "DEV",
      });
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) return send(200, {});
    if (req.method === "POST" && url.pathname.endsWith("/createRoom")) {
      roomSeq += 1;
      const roomId = `!created-${roomSeq}:localhost`;
      const set = new Set();
      if (user) set.add(user);
      members.set(roomId, set);
      return send(200, { room_id: roomId });
    }
    if (req.method === "GET" && url.pathname.endsWith("/joined_rooms")) {
      const joined = [...members.entries()]
        .filter(([, set]) => user && set.has(user))
        .map(([roomId]) => roomId);
      return send(200, { joined_rooms: joined });
    }
    if (req.method === "GET" && url.pathname.includes("/messages")) {
      return send(200, { chunk: [], start: "s0", end: null });
    }
    const eventMatch = url.pathname.match(/\/rooms\/([^/]+)\/event\/([^/]+)$/);
    if (req.method === "GET" && eventMatch) {
      const key = `${decodeURIComponent(eventMatch[1])}|${decodeURIComponent(eventMatch[2])}`;
      const event = events.get(key);
      if (!event) return send(404, { errcode: "M_NOT_FOUND" });
      return send(200, event);
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      return send(200, { next_batch: "s1", rooms: { join: {} }, presence: { events: [] } });
    }
    if (req.method === "POST" && url.pathname.includes("/join/")) {
      const roomId = decodeURIComponent(url.pathname.split("/join/")[1] ?? ROOM);
      const set = members.get(roomId) ?? new Set();
      members.set(roomId, set);
      if (user) set.add(user);
      calls.join.push({ roomId, user, token });
      return send(200, { room_id: roomId });
    }
    const roomMatch = url.pathname.match(
      /\/rooms\/([^/]+)\/(joined_members|members|invite|join|leave|send\/m\.room\.message\/[^/]+)/,
    );
    if (roomMatch) {
      const roomId = decodeURIComponent(roomMatch[1]);
      const action = roomMatch[2];
      const set = members.get(roomId) ?? new Set();
      members.set(roomId, set);
      if (action === "joined_members") {
        return send(200, {
          joined: Object.fromEntries([...set].map((id) => [id, { display_name: id }])),
        });
      }
      if (action === "members") {
        return send(200, { chunk: [...set].map((id) => ({ state_key: id })) });
      }
      if (action === "invite") {
        calls.invite.push({ roomId, by: user, raw: JSON.parse(raw || "{}") });
        return send(200, {});
      }
      if (action.startsWith("join")) {
        calls.join.push({ roomId, user, token });
        if (user) set.add(user);
        return send(200, { room_id: roomId });
      }
      if (action === "leave") {
        calls.leave.push({ roomId, user });
        if (user) set.delete(user);
        return send(200, {});
      }
      if (action.startsWith("send/m.room.message/")) {
        if (user === SYSTEM && !set.has(SYSTEM)) {
          return send(403, { errcode: "M_FORBIDDEN", error: "not in room" });
        }
        sent.push({ roomId, sender: user, content: JSON.parse(raw || "{}") });
        return send(200, { event_id: `$evt-${sent.length}` });
      }
    }
    send(200, {});
  });
  return { server, sent, calls, members };
}

function writeFixture(dataDir, matrixPort) {
  const now = new Date().toISOString();
  const agent = {
    id: AGENT,
    name: "agent",
    username: "agent",
    displayName: "Agent One",
    runtime: "script",
    script: "worker",
    role: "coder",
    templateId: "generic",
    roles: ["generic"],
    tenantId: "default",
    ownerId: ADMIN,
    visibility: "public",
    status: "active",
    accessToken: "agent-token",
    agentHome: join(dataDir, "agents", "agent"),
    toolsMode: "off",
    toolsEnabled: false,
    fullAccess: false,
    wakePolicy: "mentions",
    toolGate: false,
    extraArgs: [],
    approvedTools: [],
    triage: {},
    createdAt: now,
  };
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: now,
      homeserver: `http://127.0.0.1:${matrixPort}`,
      serverName: "localhost",
      human: {
        id: ADMIN,
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        secrets: { accessToken: "human.accessToken" },
      },
      systemIdentity: {
        version: 1,
        id: SYSTEM,
        localpart: "agentim-system",
        displayName: "系统通知",
        enabled: true,
        secrets: { accessToken: "system.accessToken", password: "system.password" },
      },
      agents: [
        agent,
        {
          ...agent,
          id: EXT,
          name: "external",
          username: "external",
          displayName: "External One",
          driver: "external",
          accessToken: "external-token",
          agentHome: join(dataDir, "agents", "external"),
        },
        {
          ...agent,
          id: OTHER,
          name: "other",
          username: "other",
          displayName: "Other",
          accessToken: "other-token",
          agentHome: join(dataDir, "agents", "other"),
        },
        {
          ...agent,
          id: EXTRA,
          name: "extra",
          username: "extra",
          displayName: "Extra",
          accessToken: "extra-token",
          agentHome: join(dataDir, "agents", "extra"),
        },
        {
          ...agent,
          id: INTAKE,
          name: "intake",
          username: "intake",
          displayName: "需求顾问",
          runtime: "script",
          script: "reviewer",
          role: "facilitator",
          templateId: "facilitator",
          roles: ["facilitator", "intake", "需求评估"],
          accessToken: "intake-token",
          agentHome: join(dataDir, "agents", "intake"),
        },
      ],
      policy: {
        agentRooms: "open",
        operator: { roomId: ROOM },
      },
      rooms: [
        {
          id: ROOM,
          kind: "group",
          name: "Control room",
          mode: "brief",
          memberIds: [ADMIN, U2, AGENT, EXT],
          ownerId: ADMIN,
          leaderId: AGENT,
          invitePolicy: "members",
          tenantId: "default",
          speakingMode: "mentions",
          paused: false,
          createdAt: now,
          lastReadTs: 0,
        },
      ],
    }),
  );
  writeFileSync(
    join(dataDir, "secrets.json"),
    JSON.stringify({
      version: 1,
      secrets: {
        "human.accessToken": "human-token",
        [`user.${U2}.accessToken`]: "u2-token",
        "system.accessToken": "system-token",
        "system.password": "system-password",
      },
    }),
  );
  writeFileSync(
    join(dataDir, "auth.json"),
    JSON.stringify({
      version: 1,
      sessions: [],
      users: [
        {
          id: ADMIN,
          username: "admin",
          displayName: "Admin",
          role: "admin",
          tenantId: "default",
          status: "active",
          createdAt: now,
          passwordHash: "x",
        },
        {
          id: U2,
          username: "u2",
          displayName: "U2",
          role: "member",
          tenantId: "default",
          status: "active",
          createdAt: now,
          passwordHash: "x",
        },
      ],
    }),
  );
  for (const name of ["agent", "external", "other", "extra", "intake"]) {
    mkdirSync(join(dataDir, "agents", name), { recursive: true });
  }
  for (const dir of ["teams", "media", "backups"]) mkdirSync(join(dataDir, dir), { recursive: true });
}

test("real C1-C10 business send paths use the system identity and concurrent C7 leave serializes last-human guard", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-control-paths-"));
  const matrix = createFakeMatrix();
  await new Promise((resolveListen) => matrix.server.listen(0, "127.0.0.1", resolveListen));
  const matrixPort = matrix.server.address().port;
  writeFixture(dataDir, matrixPort);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [serverScript, "--port", String(port)], {
    env: {
      ...process.env,
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_ROLE: "mesh",
      AGENT_IM_SECRETS: "file",
      AGENT_IM_AUTH: "disabled",
      AGENT_IM_ORG_NETWORK: "0",
      AGENT_IM_TASK_TICK_MS: "500",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  t.after(async () => {
    if (child.exitCode === null) {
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
  await waitFor(async () => {
    try {
      const res = await fetch(`${base}/api/health`);
      return res.ok;
    } catch {
      return false;
    }
  }, "server health");

  // Real C3 path: approve-tool HTTP endpoint (messageId is required since v3).
  const approved = await fetch(`${base}/api/agents/${encodeURIComponent(AGENT)}/approve-tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ roomId: ROOM, tool: "Bash", messageId: "$tool-card-1" }),
  });
  assert.equal(approved.status, 200);
  await waitFor(
    () => matrix.sent.some((item) => item.content["com.agentim.system_event"] === "tool_approved"),
    "C3 tool_approved send",
  );
  const toolApproved = matrix.sent.find(
    (item) => item.content["com.agentim.system_event"] === "tool_approved",
  );
  assert.equal(toolApproved.sender, SYSTEM);
  assert.equal(toolApproved.content["com.agentim.actor"]?.kind, "human");
  assert.match(String(toolApproved.content.body), /（操作人：Admin）/);

  // Real C6/C8 paths: active due goal triggers checkGoalAttention -> room reminder + operator notify room message.
  const goalRes = await fetch(`${base}/api/goals`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Due goal",
      roomId: ROOM,
      dueAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  });
  assert.equal(goalRes.status, 200);
  await waitFor(
    () =>
      matrix.sent.some((item) => item.content["com.agentim.system_event"] === "goal_attention") &&
      matrix.sent.some(
        (item) =>
          item.content["com.agentim.system_event"] === "operator_notify" &&
          item.content["com.agentim.intent"] === "system_notice" &&
          String(item.content.body).includes("Goal 需要关注"),
      ),
    "C6 goal_attention and C8 operator_notify sends",
  );
  const goalReminder = matrix.sent.find(
    (item) => item.content["com.agentim.system_event"] === "goal_attention",
  );
  assert.equal(goalReminder.sender, SYSTEM);
  assert.equal(goalReminder.content["com.agentim.actor"]?.kind, "human");
  const goalOperator = matrix.sent.find(
    (item) =>
      item.content["com.agentim.system_event"] === "operator_notify" &&
      String(item.content.body).includes("Goal 需要关注"),
  );
  assert.equal(goalOperator.sender, SYSTEM);
  assert.equal(goalOperator.content["com.agentim.actor"]?.kind, "human");
  assert.equal(goalOperator.content["m.mentions"]?.user_ids?.length ?? 0, 0);

  // Real C1 path: POST /api/tasks then dispatch (two tasks prove repeated sends reuse the room join).
  let firstTaskId = null;
  for (const title of ["C1 task one", "C1 task two"]) {
    const created = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, description: "desc", owner: AGENT, roomId: ROOM }),
    });
    assert.equal(created.status, 200);
    const task = await created.json();
    if (!firstTaskId) firstTaskId = task.id;
    const dispatched = await fetch(`${base}/api/tasks/${task.id}/dispatch`, { method: "POST" });
    assert.equal(dispatched.status, 200);
  }
  await waitFor(
    () =>
      matrix.sent.filter((item) => item.content["com.agentim.system_event"] === "task_dispatch").length === 2,
    "two C1 task_dispatch sends",
  );
  const dispatches = matrix.sent.filter(
    (item) => item.content["com.agentim.system_event"] === "task_dispatch",
  );
  assert.equal(
    dispatches.every((item) => item.sender === SYSTEM),
    true,
  );
  assert.equal(
    dispatches.every((item) => item.content["com.agentim.actor"]?.id === ADMIN),
    true,
  );
  assert.equal(
    dispatches.every((item) => item.content["com.agentim.actor"]?.kind === "human"),
    true,
  );
  assert.equal(
    dispatches.every((item) => String(item.content.body).includes("发起人：Admin")),
    true,
  );
  assert.equal(
    dispatches.every((item) => item.content["m.mentions"]?.user_ids?.includes(AGENT)),
    true,
  );
  assert.equal(matrix.calls.join.filter((item) => item.user === SYSTEM).length, 1);

  // Duplicate dispatch of an already-active task is rejected without another send.
  const sendCountBeforeDuplicate = matrix.sent.length;
  const duplicate = await fetch(`${base}/api/tasks/${firstTaskId}/dispatch`, { method: "POST" });
  assert.notEqual(duplicate.status, 200);
  await sleep(150);
  assert.equal(matrix.sent.length, sendCountBeforeDuplicate);

  // Real agent API + external driver: deterministic business entry for C2/C4/C5
  // without depending on a second gateway runtime turn.
  const tokenRes = await fetch(`${base}/api/agents/${encodeURIComponent(EXT)}/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "s2-e2e", scopes: ["agent:send", "agent:read"] }),
  });
  assert.equal(tokenRes.status, 201);
  const { token: externalToken } = await tokenRes.json();
  const externalSay = async (roomId, text, extra = {}) => {
    const res = await fetch(`${base}/api/agent/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${externalToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text, ...extra }),
    });
    return { status: res.status, body: await res.json() };
  };
  const intentOf = (item) => item.content["com.agentim.intent"] ?? "chat";

  // Real C2 path: external agent completes a task via agent API DONE -> task_notify.
  const c2TaskRes = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "C2 task", description: "desc", owner: EXT, roomId: ROOM }),
  });
  assert.equal(c2TaskRes.status, 200);
  const c2Task = await c2TaskRes.json();
  const c2Done = await externalSay(ROOM, "DONE: C2 completed", { taskId: c2Task.id });
  assert.ok([200, 201].includes(c2Done.status), JSON.stringify(c2Done.body));
  await waitFor(
    () => matrix.sent.some((item) => item.content["com.agentim.system_event"] === "task_notify"),
    "C2 task_notify send",
  );
  const taskNotify = matrix.sent.find((item) => item.content["com.agentim.system_event"] === "task_notify");
  assert.equal(taskNotify.sender, SYSTEM);
  assert.equal(taskNotify.content["com.agentim.actor"]?.id, ADMIN);
  assert.equal(taskNotify.content["com.agentim.actor"]?.kind, "human");
  assert.equal(taskNotify.content["m.mentions"]?.user_ids?.includes(ADMIN), true);
  assert.equal(intentOf(taskNotify), "chat");
  assert.match(String(taskNotify.content.body), new RegExp(`@Admin .*${c2Task.id}.*已完成`));
  const c2Duplicate = await externalSay(ROOM, "DONE: C2 duplicate", { taskId: c2Task.id });
  assert.ok([200, 201].includes(c2Duplicate.status), JSON.stringify(c2Duplicate.body));
  await sleep(150);
  assert.equal(
    matrix.sent.filter((item) => item.content["com.agentim.system_event"] === "task_notify").length,
    1,
  );

  // Real C4 path: external agent REQUEST_ROOM -> server room callback -> room_seed.
  const c4Request = await externalSay(ROOM, 'REQUEST_ROOM: group "Auto Group" @other');
  assert.ok([200, 201].includes(c4Request.status), JSON.stringify(c4Request.body));
  await waitFor(
    () => matrix.sent.some((item) => item.content["com.agentim.system_event"] === "room_seed"),
    "C4 room_seed send",
  );
  const roomSeed = matrix.sent.find((item) => item.content["com.agentim.system_event"] === "room_seed");
  assert.equal(roomSeed.sender, SYSTEM);
  assert.equal(roomSeed.content["com.agentim.actor"]?.id, EXT);
  assert.equal(roomSeed.content["com.agentim.actor"]?.kind, "agent");
  assert.equal(roomSeed.content["m.mentions"]?.user_ids?.includes(EXT), true);
  assert.equal(intentOf(roomSeed), "status");
  assert.match(String(roomSeed.content.body), /Auto Group/);
  const c4Duplicate = await externalSay(ROOM, 'REQUEST_ROOM: group "Auto Group" @other');
  assert.ok([200, 201].includes(c4Duplicate.status), JSON.stringify(c4Duplicate.body));
  await sleep(150);
  assert.equal(
    matrix.sent.filter((item) => item.content["com.agentim.system_event"] === "room_seed").length,
    1,
  );

  // Real C5 path: external agent INVITE -> server invite callback -> invite_nudge.
  const c5Invite = await externalSay(ROOM, "INVITE: @extra please join");
  assert.ok([200, 201].includes(c5Invite.status), JSON.stringify(c5Invite.body));
  await waitFor(
    () => matrix.sent.some((item) => item.content["com.agentim.system_event"] === "invite_nudge"),
    "C5 invite_nudge send",
  );
  const inviteNudge = matrix.sent.find((item) => item.content["com.agentim.system_event"] === "invite_nudge");
  assert.equal(inviteNudge.sender, SYSTEM);
  assert.equal(inviteNudge.content["com.agentim.actor"]?.id, EXT);
  assert.equal(inviteNudge.content["com.agentim.actor"]?.kind, "agent");
  assert.equal(inviteNudge.content["m.mentions"]?.user_ids?.includes(EXT), true);
  assert.equal(intentOf(inviteNudge), "status");
  assert.match(String(inviteNudge.content.body), /已邀请 Extra/);
  const c5Duplicate = await externalSay(ROOM, "INVITE: @extra please join");
  assert.ok([200, 201].includes(c5Duplicate.status), JSON.stringify(c5Duplicate.body));
  await sleep(150);
  assert.equal(
    matrix.sent.filter((item) => item.content["com.agentim.system_event"] === "invite_nudge").length,
    1,
  );

  // Real C9 path: signed automation webhook -> automation_message; duplicate event id is idempotent.
  const autoRes = await fetch(`${base}/api/automations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Hook Rule",
      trigger: { type: "webhook" },
      actions: [
        {
          type: "room.message",
          config: { roomId: ROOM, textTemplate: "自动化：{{trigger.webhook.payload.msg}}" },
        },
      ],
    }),
  });
  assert.equal(autoRes.status, 200);
  const autoBody = await autoRes.json();
  const rawHook = JSON.stringify({ msg: "hello" });
  const hookTs = String(Date.now());
  const hookSig = automationWebhookSignature(autoBody.webhookSecret, hookTs, rawHook);
  const hookRequest = () =>
    fetch(`${base}/api/automation-hooks/${autoBody.webhookPublicId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-agentim-timestamp": hookTs,
        "x-agentim-signature": hookSig,
        "x-agentim-event-id": "s2b-evt-1",
      },
      body: rawHook,
    });
  const hookRes = await hookRequest();
  assert.equal(hookRes.status, 200);
  await waitFor(
    () => matrix.sent.some((item) => item.content["com.agentim.system_event"] === "automation_message"),
    "C9 automation_message send",
  );
  const automationMsg = matrix.sent.find(
    (item) => item.content["com.agentim.system_event"] === "automation_message",
  );
  assert.equal(automationMsg.sender, SYSTEM);
  assert.equal(automationMsg.content["com.agentim.actor"]?.id, `automation:${autoBody.automation.id}`);
  assert.equal(automationMsg.content["com.agentim.actor"]?.kind, "automation");
  assert.equal(automationMsg.content["com.agentim.actor"]?.name, "Hook Rule");
  assert.equal(automationMsg.content["m.mentions"]?.user_ids?.length ?? 0, 0);
  assert.equal(intentOf(automationMsg), "chat");
  assert.match(String(automationMsg.content.body), /自动化：hello/);
  const hookDuplicate = await hookRequest();
  assert.equal(hookDuplicate.status, 200);
  assert.equal((await hookDuplicate.json()).duplicate, true);
  await sleep(150);
  assert.equal(
    matrix.sent.filter((item) => item.content["com.agentim.system_event"] === "automation_message").length,
    1,
  );

  // Real C10 path: POST /api/intake -> intake_prompt; repeated call reuses the same DM.
  const intakeRequest = () =>
    fetch(`${base}/api/intake`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ problem: "请评估这个需求并给出建议方案" }),
    });
  const intakeRes = await intakeRequest();
  assert.equal(intakeRes.status, 200);
  const intakeBody = await intakeRes.json();
  await waitFor(
    () => matrix.sent.some((item) => item.content["com.agentim.system_event"] === "intake_prompt"),
    "C10 intake_prompt send",
  );
  const intakeMsg = matrix.sent.find((item) => item.content["com.agentim.system_event"] === "intake_prompt");
  assert.equal(intakeMsg.sender, SYSTEM);
  assert.equal(intakeMsg.content["com.agentim.actor"]?.id, ADMIN);
  assert.equal(intakeMsg.content["com.agentim.actor"]?.kind, "human");
  assert.equal(intakeMsg.content["m.mentions"]?.user_ids?.includes(intakeBody.agent.id), true);
  assert.equal(intentOf(intakeMsg), "chat");
  assert.match(String(intakeMsg.content.body), /请评估这个需求并给出建议方案/);
  const intakeAgain = await intakeRequest();
  assert.equal(intakeAgain.status, 200);
  const intakeAgainBody = await intakeAgain.json();
  assert.equal(intakeAgainBody.room.id, intakeBody.room.id);
  assert.equal(intakeAgainBody.agent.id, intakeBody.agent.id);
  await waitFor(
    () =>
      matrix.sent.filter((item) => item.content["com.agentim.system_event"] === "intake_prompt").length === 2,
    "second C10 intake_prompt send",
  );
  const intakeMsgs = matrix.sent.filter(
    (item) => item.content["com.agentim.system_event"] === "intake_prompt",
  );
  assert.equal(
    intakeMsgs.every((item) => item.sender === SYSTEM),
    true,
  );
  assert.equal(
    intakeMsgs.every((item) => item.content["com.agentim.actor"]?.id === ADMIN),
    true,
  );
  assert.equal(
    intakeMsgs.every((item) => item.content["com.agentim.actor"]?.kind === "human"),
    true,
  );
  assert.equal(
    intakeMsgs.every((item) => item.content["m.mentions"]?.user_ids?.includes(intakeBody.agent.id)),
    true,
  );
  assert.equal(
    intakeMsgs.every((item) => intentOf(item) === "chat"),
    true,
  );
  assert.equal(
    matrix.calls.join.filter((item) => item.roomId === intakeBody.room.id && item.user === SYSTEM).length,
    1,
  );

  // Real concurrent C7 leave path: remove both humans at once.
  const [leaveAdmin, leaveU2] = await Promise.all([
    fetch(`${base}/api/rooms/${encodeURIComponent(ROOM)}/members/${encodeURIComponent(ADMIN)}`, {
      method: "DELETE",
    }),
    fetch(`${base}/api/rooms/${encodeURIComponent(ROOM)}/members/${encodeURIComponent(U2)}`, {
      method: "DELETE",
    }),
  ]);
  assert.equal(leaveAdmin.status, 200);
  assert.equal(leaveU2.status, 200);
  await waitFor(async () => {
    const state = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
    const room = state.rooms.find((item) => item.id === ROOM);
    return room?.paused === true && !room.memberIds.includes(ADMIN) && !room.memberIds.includes(U2);
  }, "room paused after both humans leave");
  const state = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
  const room = state.rooms.find((item) => item.id === ROOM);
  assert.equal(room.memberIds.includes(SYSTEM), false);
  assert.equal(matrix.members.get(ROOM).has(SYSTEM), true, "system identity must still be in the room");
  const notices = matrix.sent.filter((item) => item.content["com.agentim.system_event"] === "room_notice");
  assert.ok(notices.length >= 2);
  assert.equal(
    notices.every((item) => item.sender === SYSTEM),
    true,
  );
  assert.equal(
    notices.every((item) => item.content["com.agentim.actor"]?.kind === "human"),
    true,
  );
  assert.equal(
    notices.some((item) => String(item.content.body).startsWith("系统：")),
    false,
  );
  assert.equal(
    notices.some((item) => String(item.content.body).includes("已自动暂停")),
    true,
  );
  const audit = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  assert.equal(audit.includes("control_message_sent"), true);
  assert.equal(audit.includes("human-token"), false);
  assert.equal(audit.includes("system-token"), false);
  assert.equal(logs.includes("system-token"), false);
  assert.equal(logs.includes("system-password"), false);
  assert.equal(audit.includes("control_identity_leave_guard_failed"), false);
});
