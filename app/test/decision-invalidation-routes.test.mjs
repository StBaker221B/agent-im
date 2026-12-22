import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../auth.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const serverScript = resolve(here, "..", "server.mjs");

const HUMAN = "@admin:localhost";
const MEMBER = "@member:localhost";
const AGENT = "@agent:localhost";
const ROOM = "!decisions:localhost";

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

function matrixEvent(id, sender, content, createdAt, extra = {}) {
  return {
    event_id: id,
    sender,
    origin_server_ts: createdAt,
    type: "m.room.message",
    content,
    ...extra,
  };
}

async function startFakeMatrix(seedEvents = [], { failToolApproved = false, slowEvent = null } = {}) {
  const events = seedEvents.map((event) => ({ ...event }));
  let seq = events.length;
  const sent = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && url.pathname.endsWith("/register")) {
      const body = JSON.parse(raw || "{}");
      res.end(
        JSON.stringify({
          user_id: `@${body.username}:localhost`,
          access_token: `token-${body.username}`,
          device_id: "TESTDEVICE",
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/login")) {
      const body = JSON.parse(raw || "{}");
      const username = body.identifier?.user ?? body.user ?? "user";
      res.end(JSON.stringify({ user_id: `@${username}:localhost`, access_token: `token-${username}` }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/account/whoami")) {
      const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const username = token.replace(/^token-/, "") || "admin";
      res.end(JSON.stringify({ user_id: `@${username}:localhost` }));
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) {
      res.end("{}");
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      res.end(JSON.stringify({ next_batch: "s1", rooms: { join: {} }, presence: { events: [] } }));
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/joined_rooms")) {
      res.end(JSON.stringify({ joined_rooms: [ROOM] }));
      return;
    }
    const roomMatch = url.pathname.match(/\/rooms\/([^/]+)\/(joined_members|members)$/);
    if (roomMatch) {
      res.end(
        JSON.stringify(
          roomMatch[2] === "joined_members"
            ? {
                joined: Object.fromEntries([HUMAN, MEMBER, AGENT].map((id) => [id, { display_name: id }])),
              }
            : { chunk: [HUMAN, MEMBER, AGENT].map((id) => ({ state_key: id })) },
        ),
      );
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/messages")) {
      const roomId = decodeURIComponent(url.pathname.split("/rooms/")[1].split("/")[0]);
      const visible = events
        .filter((event) => event._roomId === roomId && !event._hiddenFromPage)
        .sort((a, b) => b.origin_server_ts - a.origin_server_ts);
      res.end(JSON.stringify({ chunk: visible, start: "s0", end: null }));
      return;
    }
    const eventMatch = url.pathname.match(/\/rooms\/([^/]+)\/event\/([^/]+)$/);
    if (req.method === "GET" && eventMatch) {
      const roomId = decodeURIComponent(eventMatch[1]);
      const eventId = decodeURIComponent(eventMatch[2]);
      if (slowEvent && eventId === slowEvent.eventId && !slowEvent.seen) {
        slowEvent.seen = true;
        slowEvent.onRequest?.();
        await slowEvent.wait;
      }
      const found = events.find((event) => event._roomId === roomId && event.event_id === eventId);
      if (!found) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errcode: "M_NOT_FOUND" }));
        return;
      }
      const clean = { ...found };
      delete clean._roomId;
      delete clean._hiddenFromPage;
      res.end(JSON.stringify(clean));
      return;
    }
    const sendMatch = url.pathname.match(/\/rooms\/([^/]+)\/send\/m\.room\.message\/[^/]+$/);
    if (req.method === "PUT" && sendMatch) {
      const roomId = decodeURIComponent(sendMatch[1]);
      const body = JSON.parse(raw || "{}");
      if (failToolApproved && JSON.stringify(body).includes("已批准使用")) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errcode: "M_UNKNOWN", error: "send failed" }));
        return;
      }
      seq += 1;
      const eventId = `$sent-${seq}`;
      const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const senderId = `@${token.replace(/^token-/, "") || "admin"}:localhost`;
      const event = matrixEvent(eventId, senderId, body, Date.now());
      event._roomId = roomId;
      events.push(event);
      sent.push({ roomId, eventId, senderId, content: body });
      res.end(JSON.stringify({ event_id: eventId }));
      return;
    }
    res.end("{}");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port, events, sent };
}

function seedRoomEvents(baseTime = Date.now() - 60_000) {
  const make = (id, sender, content, offset, extra = {}) => ({
    ...matrixEvent(id, sender, content, baseTime + offset),
    _roomId: ROOM,
    ...extra,
  });
  return [
    make(
      "$tool-outside",
      AGENT,
      {
        msgtype: "m.text",
        body: "申请工具：Write（窗口外旧卡）",
        "com.agentim.intent": "tool_request",
        "com.agentim.tool": "Write",
        "com.agentim.schema": "1",
      },
      1_000,
      { _hiddenFromPage: true },
    ),
    make(
      "$ask-1",
      AGENT,
      {
        msgtype: "m.text",
        body: "是否允许我重启服务？",
        "com.agentim.intent": "ask_human",
        "com.agentim.question": "是否允许我重启服务？",
        "com.agentim.schema": "1",
      },
      2_000,
    ),
    make("$status-1", AGENT, { msgtype: "m.text", body: "已完成，现状如下：全部通过" }, 3_000),
    make("$human-1", HUMAN, { msgtype: "m.text", body: "你好" }, 4_000),
    make("$prose-1", AGENT, { msgtype: "m.text", body: "请 @admin 确认是否合并这个 PR" }, 5_000),
    make(
      "$ask-2",
      AGENT,
      {
        msgtype: "m.text",
        body: "是否允许我发布？",
        "com.agentim.intent": "ask_human",
        "com.agentim.schema": "1",
      },
      6_000,
    ),
    make(
      "$tool-1",
      AGENT,
      {
        msgtype: "m.text",
        body: "申请工具：Bash（测试）",
        "com.agentim.intent": "tool_request",
        "com.agentim.tool": "Bash",
        "com.agentim.schema": "1",
      },
      7_000,
    ),
    make(
      "$tool-2",
      AGENT,
      {
        msgtype: "m.text",
        body: "申请工具：Edit（测试）",
        "com.agentim.intent": "tool_request",
        "com.agentim.tool": "Edit",
        "com.agentim.schema": "1",
      },
      8_000,
    ),
    make(
      "$tool-approval",
      AGENT,
      {
        msgtype: "m.text",
        body: "申请工具：Bash（关联审批）",
        "com.agentim.intent": "tool_request",
        "com.agentim.tool": "Bash",
        "com.agentim.turn_id": "$turn-h1",
        "com.agentim.schema": "1",
      },
      9_000,
    ),
    make(
      "$ask-last",
      AGENT,
      {
        msgtype: "m.text",
        body: "最后一条未决问题",
        "com.agentim.intent": "ask_human",
        "com.agentim.schema": "1",
      },
      10_000,
    ),
  ];
}

function writeState(dataDir, matrixPort, { authUsers = false } = {}) {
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
    ownerId: HUMAN,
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
        id: HUMAN,
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        accessToken: "token-admin",
      },
      agents: [agent],
      rooms: [
        {
          id: ROOM,
          kind: "group",
          mode: "discussion",
          name: "Decision Room",
          memberIds: [HUMAN, ...(authUsers ? [MEMBER] : []), AGENT],
          createdAt: now,
        },
      ],
      policy: {},
    }),
  );
  for (const dir of ["agents", "teams", "media", "backups"]) {
    mkdirSync(join(dataDir, dir), { recursive: true });
  }
  return agent;
}

async function api(base, path, { method = "GET", body, token = null, rawBody } = {}) {
  const headers = {};
  if (rawBody !== undefined || body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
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

async function startServer(
  t,
  {
    seedEvents = seedRoomEvents(),
    approvals = null,
    auth = false,
    failToolApproved = false,
    slowEvent = null,
    tasks = null,
  } = {},
) {
  const matrix = await startFakeMatrix(seedEvents, { failToolApproved, slowEvent });
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-di-routes-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  writeState(dataDir, matrix.port, { authUsers: auth });
  if (approvals) {
    writeFileSync(join(dataDir, "approvals.json"), JSON.stringify(approvals));
  }
  if (tasks) {
    writeFileSync(join(dataDir, "tasks.json"), JSON.stringify({ version: 1, tasks }, null, 2));
  }
  let tokens = {};
  if (auth) {
    const authStore = new AuthStore({ dataDir });
    // state human id is @admin:localhost; ensure admin user keeps that id.
    authStore.ensureAdmin({
      id: HUMAN,
      username: "admin",
      password: "admin-password-123",
      displayName: "Admin",
      tenantId: "default",
    });
    const member = authStore.createUser({
      username: "member",
      password: "member-password-123",
      displayName: "Member",
      tenantId: "default",
    });
    const raw = JSON.parse(readFileSync(join(dataDir, "auth.json"), "utf8"));
    const storedMember = raw.users.find((user) => user.id === member.user.id);
    storedMember.matrixId = MEMBER;
    writeFileSync(join(dataDir, "auth.json"), JSON.stringify(raw));
    const fresh = new AuthStore({ dataDir });
    tokens = {
      admin: fresh.login("admin", "admin-password-123").token,
      member: fresh.login("member", "member-password-123").token,
    };
  }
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
  child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(port),
      AGENT_IM_HOST: "127.0.0.1",
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_AUTH: auth ? "enabled" : "disabled",
      AGENT_IM_SECRETS: "disabled",
      AGENT_IM_BUS: "1",
      AGENT_IM_NODE_DISCOVERY: "disabled",
      AGENT_IM_NODE_ENDPOINT: base,
      AGENT_IM_PEER_PING_MS: "0",
      AGENT_IM_TASK_HEARTBEAT_MS: "0",
      AGENT_IM_AGENT_SELF_CHECK_MS: "0",
      ...(auth ? { AGENT_IM_ADMIN_USER: "admin", AGENT_IM_ADMIN_PASSWORD: "admin-password-123" } : {}),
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
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline && !ready) {
    try {
      const res = await api(base, "/api/health");
      ready = res.status === 200 && res.data?.ok === true;
    } catch {
      // starting
    }
    if (!ready) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  assert.equal(ready, true, `server did not become healthy\n${logs.slice(-2000)}`);
  const stateFile = () => JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"));
  const approvalsFile = () => JSON.parse(readFileSync(join(dataDir, "approvals.json"), "utf8"));
  const auditEntries = () =>
    readFileSync(join(dataDir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { base, dataDir, matrix, tokens, stateFile, approvalsFile, auditEntries };
}

test("admin invalidate/restore routes, decision views, reply first-wins and audit", async (t) => {
  const { base, stateFile, auditEntries } = await startServer(t);
  const roomPath = `/api/rooms/${encodeURIComponent(ROOM)}`;
  const invalidatePath = (id) => `${roomPath}/decisions/${encodeURIComponent(id)}/invalidate`;
  const restorePath = (id) => `${roomPath}/decisions/${encodeURIComponent(id)}/restore`;

  // Missing/invalid bodies.
  for (const [id, body] of [
    ["$ask-1", {}],
    ["$ask-1", { basis: "bogus", reason: "x" }],
    ["$ask-1", { basis: "resolved", reason: "   " }],
    ["$ask-1", { basis: "resolved", reason: "x".repeat(201) }],
    ["has space", { basis: "resolved", reason: "x" }],
  ]) {
    const res = await api(base, invalidatePath(id), { method: "POST", body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.data.code, "invalid_request");
  }
  assert.equal(
    (
      await api(base, `/api/rooms/%21missing%3Alocalhost/decisions/%24ask-1/invalidate`, {
        method: "POST",
        body: { basis: "resolved", reason: "x" },
      })
    ).status,
    404,
  );
  const notFound = await api(base, invalidatePath("$missing"), {
    method: "POST",
    body: { basis: "resolved", reason: "x" },
  });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.data.code, "message_not_found");
  for (const id of ["$status-1", "$human-1"]) {
    const res = await api(base, invalidatePath(id), {
      method: "POST",
      body: { basis: "resolved", reason: "x" },
    });
    assert.equal(res.status, 409, id);
    assert.equal(res.data.code, "not_a_decision_card", id);
  }

  // Invalidate own decision as local admin (auth disabled).
  const first = await api(base, invalidatePath("$ask-1"), {
    method: "POST",
    body: { basis: "resolved", reason: "问题已解决：PR 已合并" },
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.idempotent, false);
  assert.equal(first.data.approvalWithdrawPending, false);
  assert.equal(first.data.invalidation.messageId, "$ask-1");
  assert.equal(first.data.invalidation.kind, "ask_human");
  assert.equal(first.data.invalidation.by, HUMAN);
  assert.equal("decisionInvalidations" in first.data, false);
  assert.deepEqual(first.data.decision, {
    state: "invalidated",
    basis: "resolved",
    reason: "问题已解决：PR 已合并",
    by: HUMAN,
    byKind: "local",
    at: first.data.invalidation.at,
  });
  // Idempotent retry keeps first record.
  const repeat = await api(base, invalidatePath("$ask-1"), {
    method: "POST",
    body: { basis: "superseded", reason: "second" },
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.data.idempotent, true);
  assert.equal(repeat.data.invalidation.basis, "resolved");
  assert.equal(repeat.data.invalidation.reason, "问题已解决：PR 已合并");

  // Messages endpoint attaches shared decision; latest message in roomSummary too.
  const messages = await api(base, `${roomPath}/messages`);
  assert.equal(messages.status, 200);
  assert.equal(messages.data.messages.find((item) => item.id === "$ask-1").decision.state, "invalidated");
  const bootstrap = await api(base, "/api/bootstrap");
  const room = bootstrap.data.rooms.find((item) => item.id === ROOM);
  assert.equal(room.lastMessage.id, "$ask-last");
  assert.equal(room.lastMessage.decision, undefined);

  const lastInvalidated = await api(base, invalidatePath("$ask-last"), {
    method: "POST",
    body: { basis: "premise_invalid", reason: "前提不成立" },
  });
  assert.equal(lastInvalidated.status, 200);
  const bootstrap2 = await api(base, "/api/bootstrap");
  const room2 = bootstrap2.data.rooms.find((item) => item.id === ROOM);
  assert.equal(room2.lastMessage.id, "$ask-last");
  assert.equal(room2.lastMessage.decision.state, "invalidated");
  assert.equal(room2.lastMessage.decision.basis, "premise_invalid");
  assert.equal("decisionInvalidations" in room2, false);

  // Restore removes the invalidation and is idempotent.
  const restored = await api(base, restorePath("$ask-1"), { method: "POST", body: {} });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.data, { ok: true, restored: true, decision: null });
  const restoredAgain = await api(base, restorePath("$ask-1"), { method: "POST", body: {} });
  assert.deepEqual(restoredAgain.data, { ok: true, restored: false, decision: null });
  const messages2 = await api(base, `${roomPath}/messages`);
  assert.equal(messages2.data.messages.find((item) => item.id === "$ask-1").decision, undefined);

  // Prose card admin invalidate.
  const prose = await api(base, invalidatePath("$prose-1"), {
    method: "POST",
    body: { basis: "request_gone", reason: "请求已结束" },
  });
  assert.equal(prose.status, 200);
  assert.equal(prose.data.invalidation.kind, "prose");

  // T-DI-09: reply to an invalidated card is an ordinary message, no ledger write, no task resume.
  const replyAfter = await api(base, `${roomPath}/messages`, {
    method: "POST",
    body: { text: "这已经失效了", replyTo: "$ask-last" },
  });
  assert.equal(replyAfter.status, 200);
  const stateAfterInvalidatedReply = stateFile();
  assert.equal(stateAfterInvalidatedReply.decisionAnswers?.[ROOM]?.["$ask-last"], undefined);
  assert.equal(
    auditEntries().some(
      (entry) =>
        entry.kind === "decision_answer_after_invalidation" &&
        entry.messageId === "$ask-last" &&
        entry.by === HUMAN,
    ),
    true,
  );

  // Reply to a pending card reserves+finalizes the shared answer; second human reply does not overwrite.
  const pendingReply = await api(base, `${roomPath}/messages`, {
    method: "POST",
    body: { text: "允许", replyTo: "$ask-2" },
  });
  assert.equal(pendingReply.status, 200);
  let stored = stateFile().decisionAnswers[ROOM]["$ask-2"];
  assert.equal(stored.channel, "reply");
  assert.equal(stored.by, HUMAN);
  assert.equal(stored.replyMessageId, pendingReply.data.eventId);
  const secondReply = await api(base, `${roomPath}/messages`, {
    method: "POST",
    body: { text: "再确认一次", replyTo: "$ask-2" },
  });
  assert.equal(secondReply.status, 200);
  stored = stateFile().decisionAnswers[ROOM]["$ask-2"];
  assert.equal(stored.replyMessageId, pendingReply.data.eventId);
  const answeredView = await api(base, `${roomPath}/messages`);
  assert.deepEqual(answeredView.data.messages.find((item) => item.id === "$ask-2").decision, {
    state: "answered",
    channel: "reply",
    by: HUMAN,
    byKind: "local",
    at: stored.at,
  });
  const invalidateAnswered = await api(base, invalidatePath("$ask-2"), {
    method: "POST",
    body: { basis: "resolved", reason: "late" },
  });
  assert.equal(invalidateAnswered.status, 409);
  assert.equal(invalidateAnswered.data.code, "decision_answered");

  // Audit entries exist and are redacted/safe.
  const audit = auditEntries();
  assert.equal(
    audit.some((entry) => entry.kind === "decision_invalidated" && entry.source === "admin_api"),
    true,
  );
  assert.equal(
    audit.some((entry) => entry.kind === "decision_invalidation_restored"),
    true,
  );
  assert.equal(
    audit.some((entry) => entry.kind === "decision_answer_recorded" && entry.channel === "reply"),
    true,
  );
  assert.equal(JSON.stringify(audit).includes("token-admin"), false);
});

test("T-DI-05/14 parent sender resolution covers admin invalidate and reply reservation", async (t) => {
  const baseTime = Date.now() - 60_000;
  const hiddenParent = (id, sender, body, offset) => ({
    ...matrixEvent(id, sender, { msgtype: "m.text", body }, baseTime + offset),
    _roomId: ROOM,
    _hiddenFromPage: true,
  });
  const replyEvent = (id, parentId, offset) => ({
    ...matrixEvent(
      id,
      AGENT,
      {
        msgtype: "m.text",
        body: "请 @admin 确认是否合并这个 PR",
        "com.agentim.schema": "1",
        "m.relates_to": { "m.in_reply_to": { event_id: parentId } },
      },
      baseTime + offset,
    ),
    _roomId: ROOM,
  });
  const extra = [
    hiddenParent("$parent-agent", AGENT, "agent parent", 11_000),
    hiddenParent("$parent-human", HUMAN, "human parent", 12_000),
    replyEvent("$prose-reply-agent", "$parent-agent", 13_000),
    replyEvent("$prose-reply-human", "$parent-human", 14_000),
    replyEvent("$prose-reply-human-pending", "$parent-human", 15_000),
  ];
  const { base, stateFile, auditEntries, matrix } = await startServer(t, {
    seedEvents: [...seedRoomEvents(baseTime), ...extra],
  });
  const roomPath = `/api/rooms/${encodeURIComponent(ROOM)}`;
  const invalidatePath = (id) => `${roomPath}/decisions/${encodeURIComponent(id)}/invalidate`;

  const agentProseInvalidate = await api(base, invalidatePath("$prose-reply-agent"), {
    method: "POST",
    body: { basis: "resolved", reason: "不应失效" },
  });
  assert.equal(agentProseInvalidate.status, 409);
  assert.equal(agentProseInvalidate.data.code, "not_a_decision_card");
  assert.equal(stateFile().decisionInvalidations?.[ROOM]?.["$prose-reply-agent"], undefined);

  const agentProseReply = await api(base, `${roomPath}/messages`, {
    method: "POST",
    body: { text: "普通回复", replyTo: "$prose-reply-agent" },
  });
  assert.equal(agentProseReply.status, 200);
  assert.equal(stateFile().decisionAnswers?.[ROOM]?.["$prose-reply-agent"], undefined);
  assert.equal(
    auditEntries().some(
      (entry) => entry.kind === "decision_answer_recorded" && entry.messageId === "$prose-reply-agent",
    ),
    false,
  );
  assert.equal(
    auditEntries().some(
      (entry) =>
        entry.kind === "decision_answer_after_invalidation" && entry.messageId === "$prose-reply-agent",
    ),
    false,
  );

  const humanProseReply = await api(base, `${roomPath}/messages`, {
    method: "POST",
    body: { text: "允许", replyTo: "$prose-reply-human" },
  });
  assert.equal(humanProseReply.status, 200);
  const humanStored = stateFile().decisionAnswers?.[ROOM]?.["$prose-reply-human"];
  assert.equal(humanStored?.channel, "reply");
  assert.equal(humanStored?.by, HUMAN);
  assert.equal(humanStored?.replyMessageId, humanProseReply.data.eventId);

  const humanProseInvalidate = await api(base, invalidatePath("$prose-reply-human-pending"), {
    method: "POST",
    body: { basis: "resolved", reason: "管理员强制失效" },
  });
  assert.equal(humanProseInvalidate.status, 200);
  assert.equal(humanProseInvalidate.data.invalidation.kind, "prose");
  assert.equal(
    matrix.sent.some((entry) => entry.content?.body === "普通回复"),
    true,
    "ordinary reply was still sent",
  );
});

test("T-DI-09/14 delayed getEvent reply rechecks invalidation and keeps awaiting task", async (t) => {
  const baseTime = Date.now() - 60_000;
  let releaseEvent;
  const gate = new Promise((resolveGate) => {
    releaseEvent = resolveGate;
  });
  t.after(() => releaseEvent?.());
  let signalArrived;
  const arrived = new Promise((resolveArrived) => {
    signalArrived = resolveArrived;
  });
  const slowEvent = {
    eventId: "$race-slow",
    wait: gate,
    seen: false,
    onRequest: () => signalArrived(),
  };
  const raceEvent = {
    ...matrixEvent(
      "$race-slow",
      AGENT,
      {
        msgtype: "m.text",
        body: "并发慢卡",
        "com.agentim.intent": "ask_human",
        "com.agentim.question": "并发慢卡",
        "com.agentim.schema": "1",
      },
      baseTime + 11_000,
    ),
    _roomId: ROOM,
  };
  const tasks = [
    {
      id: "task-race",
      title: "race slow",
      status: "awaiting",
      owner: AGENT,
      roomId: ROOM,
      createdAt: new Date(baseTime).toISOString(),
      updatedAt: new Date(baseTime).toISOString(),
    },
  ];
  const { base, dataDir, stateFile, auditEntries } = await startServer(t, {
    seedEvents: [...seedRoomEvents(baseTime), raceEvent],
    slowEvent,
    tasks,
  });
  const roomPath = `/api/rooms/${encodeURIComponent(ROOM)}`;
  const replyPromise = api(base, `${roomPath}/messages`, {
    method: "POST",
    body: { text: "回答慢卡", replyTo: "$race-slow" },
  });
  await arrived;
  // Row-level invalidate commits while the reply route is suspended in getEvent.
  const invalidated = await api(
    base,
    `${roomPath}/decisions/${encodeURIComponent("$race-slow")}/invalidate`,
    {
      method: "POST",
      body: { basis: "resolved", reason: "并发期间失效" },
    },
  );
  assert.equal(invalidated.status, 200);
  releaseEvent();
  const reply = await replyPromise;
  assert.equal(reply.status, 200);
  const state = stateFile();
  assert.ok(state.decisionInvalidations?.[ROOM]?.["$race-slow"]);
  assert.equal(state.decisionAnswers?.[ROOM]?.["$race-slow"], undefined);
  const tasksAfter = JSON.parse(readFileSync(join(dataDir, "tasks.json"), "utf8")).tasks ?? [];
  assert.equal(tasksAfter.find((task) => task.id === "task-race")?.status, "awaiting");
  const audit = auditEntries();
  assert.equal(
    audit.some(
      (entry) =>
        entry.kind === "decision_answer_after_invalidation" &&
        entry.messageId === "$race-slow" &&
        entry.by === HUMAN,
    ),
    true,
  );
  assert.equal(
    audit.some((entry) => entry.kind === "decision_answer_recorded" && entry.messageId === "$race-slow"),
    false,
  );
});

test("approve-tool contract, runtimeSync outbox and PATCH revoke route behavior", async (t) => {
  const { base, matrix, stateFile, auditEntries } = await startServer(t);
  const roomPath = `/api/rooms/${encodeURIComponent(ROOM)}`;
  const approvePath = `/api/agents/${encodeURIComponent(AGENT)}/approve-tool`;
  const agentPath = `/api/agents/${encodeURIComponent(AGENT)}`;
  const invalidatePath = (id) => `${roomPath}/decisions/${encodeURIComponent(id)}/invalidate`;
  const confirmMessages = () =>
    matrix.sent.filter((item) => JSON.stringify(item.content).includes("已批准使用"));

  // T-DI-25: messageId required / validated; no side effects.
  for (const [body, code] of [
    [{ roomId: ROOM, tool: "Bash" }, "message_id_required"],
    [{ roomId: ROOM, tool: "Bash", messageId: "" }, "message_id_required"],
    [{ roomId: ROOM, tool: "Bash", messageId: "   " }, "message_id_required"],
    [{ roomId: ROOM, tool: "Bash", messageId: "a b" }, "invalid_request"],
    [{ roomId: ROOM, tool: "Edit", messageId: "$tool-1" }, "decision_target_mismatch"],
    [{ roomId: ROOM, tool: "Bash", messageId: "$ask-1" }, "not_a_decision_card"],
    [{ roomId: ROOM, tool: "Bash", messageId: "$nope" }, "message_not_found"],
  ]) {
    const res = await api(base, approvePath, { method: "POST", body });
    const expectedStatus =
      code === "message_id_required"
        ? 400
        : code === "message_not_found"
          ? 404
          : code === "invalid_request"
            ? 400
            : 409;
    assert.equal(res.status, expectedStatus, JSON.stringify(body));
    assert.equal(res.data.code, code, JSON.stringify(body));
  }
  assert.deepEqual(stateFile().agents[0].approvedTools, []);
  assert.equal(confirmMessages().length, 0);
  assert.equal(stateFile().decisionAnswers?.[ROOM]?.["$tool-1"], undefined);

  // T-DI-21: approve with messageId commits answer + approvedTools + runtimeSync in one save, syncs runtime, sends 1 message.
  const approved = await api(base, approvePath, {
    method: "POST",
    body: { roomId: ROOM, tool: "Bash", messageId: "$tool-1" },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.ok, true);
  assert.equal(approved.data.idempotent, false);
  assert.equal(approved.data.messageId, "$tool-1");
  assert.equal(approved.data.decision.state, "answered");
  assert.equal(approved.data.decision.channel, "approve_tool");
  assert.deepEqual(approved.data.approvedTools, ["Bash"]);
  assert.equal(typeof approved.data.eventId, "string");
  let state = stateFile();
  assert.deepEqual(state.agents[0].approvedTools, ["Bash"]);
  assert.equal(state.agents[0].runtimeRevision, 1);
  assert.equal(state.decisionAnswers[ROOM]["$tool-1"].channel, "approve_tool");
  assert.equal(state.decisionAnswers[ROOM]["$tool-1"].replyMessageId, approved.data.eventId);
  assert.equal(state.decisionOutbox.runtimeSync.length, 0, "runtimeSync converged and cleared");
  const approvedSends = confirmMessages();
  assert.equal(approvedSends.length, 1);
  assert.match(JSON.stringify(approvedSends[0].content), /已批准使用 Bash/);
  assert.equal(
    auditEntries().some(
      (entry) => entry.kind === "decision_answer_recorded" && entry.channel === "approve_tool",
    ),
    true,
  );

  // T-DI-24: repeated click is pure replay: no extra message, no state change, same eventId.
  const replay = await api(base, approvePath, {
    method: "POST",
    body: { roomId: ROOM, tool: "Bash", messageId: "$tool-1" },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.idempotent, true);
  assert.equal(replay.data.eventId, approved.data.eventId);
  assert.deepEqual(replay.data.approvedTools, ["Bash"]);
  assert.equal(confirmMessages().length, 1);
  assert.equal(stateFile().agents[0].runtimeRevision, 1);

  // T-DI-27/T-DI-29: PATCH revoke writes audit, bumps revision, schedules runtimeSync; no-op PATCH is silent.
  const revoked = await api(base, agentPath, {
    method: "PATCH",
    body: { approvedTools: [] },
  });
  assert.equal(revoked.status, 200);
  state = stateFile();
  assert.deepEqual(state.agents[0].approvedTools, []);
  assert.equal(state.agents[0].runtimeRevision, 2);
  assert.equal(state.decisionOutbox.runtimeSync.length, 0);
  let grants = auditEntries().filter((entry) => entry.kind === "agent_tool_granted");
  assert.equal(grants.length, 1);
  assert.deepEqual(grants[0].added, []);
  assert.deepEqual(grants[0].removed, ["Bash"]);
  assert.equal(grants[0].source, "agent_patch");
  assert.equal(grants[0].by, "local");
  const replayAfterRevoke = await api(base, approvePath, {
    method: "POST",
    body: { roomId: ROOM, tool: "Bash", messageId: "$tool-1" },
  });
  assert.equal(replayAfterRevoke.status, 200);
  assert.equal(replayAfterRevoke.data.idempotent, true);
  assert.deepEqual(replayAfterRevoke.data.approvedTools, []);
  assert.equal(stateFile().agents[0].runtimeRevision, 2);
  const noop = await api(base, agentPath, { method: "PATCH", body: { approvedTools: [] } });
  assert.equal(noop.status, 200);
  assert.equal(stateFile().agents[0].runtimeRevision, 2);
  grants = auditEntries().filter((entry) => entry.kind === "agent_tool_granted");
  assert.equal(grants.length, 1, "no-op PATCH must not write audit or bump revision");

  // T-DI-22: window-outside invalidated tool card -> 409 decision_invalidated, no authorization.
  const outsideInvalidate = await api(base, invalidatePath("$tool-outside"), {
    method: "POST",
    body: { basis: "resolved", reason: "旧卡已失效" },
  });
  assert.equal(outsideInvalidate.status, 200);
  const outsideApprove = await api(base, approvePath, {
    method: "POST",
    body: { roomId: ROOM, tool: "Write", messageId: "$tool-outside" },
  });
  assert.equal(outsideApprove.status, 409);
  assert.equal(outsideApprove.data.code, "decision_invalidated");
  assert.deepEqual(stateFile().agents[0].approvedTools, []);
  assert.equal(confirmMessages().length, 1);
  assert.equal(
    auditEntries().some(
      (entry) =>
        entry.kind === "decision_answer_rejected" &&
        entry.source === "approve_tool" &&
        entry.code === "decision_invalidated" &&
        entry.messageId === "$tool-outside",
    ),
    true,
  );

  // Approve then invalidate -> 409 decision_answered.
  const approvedEdit = await api(base, approvePath, {
    method: "POST",
    body: { roomId: ROOM, tool: "Edit", messageId: "$tool-2" },
  });
  assert.equal(approvedEdit.status, 200);
  const invalidateAfterApprove = await api(base, invalidatePath("$tool-2"), {
    method: "POST",
    body: { basis: "resolved", reason: "too late" },
  });
  assert.equal(invalidateAfterApprove.status, 409);
  assert.equal(invalidateAfterApprove.data.code, "decision_answered");
});

test("T-DI-28(d) confirmation send failure is audited, decoupled and never retried", async (t) => {
  const { base, matrix, stateFile, auditEntries } = await startServer(t, {
    failToolApproved: true,
  });
  const approvePath = `/api/agents/${encodeURIComponent(AGENT)}/approve-tool`;
  const body = { roomId: ROOM, tool: "Bash", messageId: "$tool-1" };
  const first = await api(base, approvePath, { method: "POST", body });
  assert.equal(first.status, 200);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.idempotent, false);
  assert.equal(first.data.eventId, null);
  let state = stateFile();
  assert.deepEqual(state.agents[0].approvedTools, ["Bash"]);
  assert.equal(state.agents[0].runtimeRevision, 1);
  assert.equal(state.decisionAnswers[ROOM]["$tool-1"].replyMessageId, null);
  assert.equal(state.decisionOutbox.runtimeSync.length, 0, "authorization persisted and runtime synced");
  assert.equal(
    matrix.sent.some((item) => JSON.stringify(item.content).includes("已批准使用")),
    false,
  );
  const replyFailed = auditEntries().filter(
    (entry) => entry.kind === "decision_answer_reply_failed" && entry.messageId === "$tool-1",
  );
  assert.equal(replyFailed.length, 1);
  assert.equal(replyFailed[0].agentId, AGENT);
  assert.equal(replyFailed[0].tool, "Bash");

  // Replay is pure request replay: no resend, no state change, no retry of the confirmation.
  const replay = await api(base, approvePath, { method: "POST", body });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.idempotent, true);
  assert.equal(replay.data.eventId, null);
  assert.deepEqual(replay.data.approvedTools, ["Bash"]);
  state = stateFile();
  assert.equal(state.agents[0].runtimeRevision, 1);
  assert.equal(state.decisionAnswers[ROOM]["$tool-1"].replyMessageId, null);
  assert.equal(
    matrix.sent.some((item) => JSON.stringify(item.content).includes("已批准使用")),
    false,
  );
  assert.equal(auditEntries().filter((entry) => entry.kind === "decision_answer_reply_failed").length, 1);
});

test("invalidate withdraws linked approval and decide route returns 409 approval_withdrawn", async (t) => {
  const now = Date.now();
  const approvals = {
    version: 1,
    approvals: [
      {
        id: "apr_route_1",
        agentId: AGENT,
        roomId: ROOM,
        threadId: "main",
        turnId: "$turn-h1",
        tool: "Bash",
        risk: "high",
        status: "pending",
        createdAt: new Date(now).toISOString(),
        expiresAt: now + 600_000,
        timeoutAction: "pause",
        decidedBy: null,
        decidedAt: null,
        reason: null,
        choice: null,
      },
    ],
    grants: [],
  };
  const { base, approvalsFile, stateFile, auditEntries } = await startServer(t, { approvals });
  const roomPath = `/api/rooms/${encodeURIComponent(ROOM)}`;
  const invalidated = await api(
    base,
    `${roomPath}/decisions/${encodeURIComponent("$tool-approval")}/invalidate`,
    {
      method: "POST",
      body: { basis: "request_gone", reason: "关联请求已结束" },
    },
  );
  assert.equal(invalidated.status, 200);
  assert.equal(invalidated.data.approvalWithdrawPending, false);
  assert.deepEqual(invalidated.data.invalidation.approvalIds, ["apr_route_1"]);
  assert.equal(approvalsFile().approvals[0].status, "withdrawn");
  assert.equal(approvalsFile().approvals[0].decisionMessageId, "$tool-approval");
  assert.equal(stateFile().decisionOutbox.approvalWithdraw.length, 0);
  assert.equal(
    auditEntries().some((entry) => entry.kind === "approval_withdrawn" && entry.approvalId === "apr_route_1"),
    true,
  );
  const list = await api(base, "/api/approvals?status=pending");
  assert.equal(list.status, 200);
  assert.equal(
    list.data.approvals.some((item) => item.id === "apr_route_1"),
    false,
  );
  const decide = await api(base, "/api/approvals/apr_route_1/decide", {
    method: "POST",
    body: { action: "allow" },
  });
  assert.equal(decide.status, 409);
  assert.equal(decide.data.code, "approval_withdrawn");
  assert.equal(approvalsFile().approvals[0].status, "withdrawn");
  assert.equal(
    auditEntries().some(
      (entry) =>
        entry.kind === "decision_answer_rejected" &&
        entry.source === "approval_decide" &&
        entry.code === "approval_withdrawn",
    ),
    true,
  );
});

test("non-admin members get 403 admin_required on invalidate/restore; admin allowed", async (t) => {
  const { base, tokens } = await startServer(t, { auth: true });
  const roomPath = `/api/rooms/${encodeURIComponent(ROOM)}`;
  const invalidate = (token) =>
    api(base, `${roomPath}/decisions/${encodeURIComponent("$ask-1")}/invalidate`, {
      method: "POST",
      token,
      body: { basis: "resolved", reason: "x" },
    });
  const restore = (token) =>
    api(base, `${roomPath}/decisions/${encodeURIComponent("$ask-1")}/restore`, {
      method: "POST",
      token,
      body: {},
    });
  const memberInvalidate = await invalidate(tokens.member);
  assert.equal(memberInvalidate.status, 403);
  assert.equal(memberInvalidate.data.code, "admin_required");
  const memberRestore = await restore(tokens.member);
  assert.equal(memberRestore.status, 403);
  assert.equal(memberRestore.data.code, "admin_required");
  const anonymous = await invalidate(null);
  assert.equal(anonymous.status, 401);
  const adminInvalidate = await invalidate(tokens.admin);
  assert.equal(adminInvalidate.status, 200);
  assert.equal(adminInvalidate.data.invalidation.byKind, "admin");
  const adminRestore = await restore(tokens.admin);
  assert.equal(adminRestore.status, 200);
  assert.equal(adminRestore.data.restored, true);
});
