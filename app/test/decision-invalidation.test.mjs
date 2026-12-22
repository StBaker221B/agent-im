import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store.mjs";
import { ApprovalStore } from "../approvals.mjs";
import {
  applyDecisionEffects,
  applyDecisionEffectsSync,
  approveToolDecision,
  decisionApprovalGuard,
  decisionBlockedForApproval,
  decisionContext,
  decisionKindOf,
  findLinkedApprovals,
  invalidateDecision,
  isAnsweredByApproval,
  pendingDecisionsForAgent,
  reserveDecisionAnswer,
  restoreDecisionInvalidation,
  resolveApproveToolTarget,
  resolveReplyParentSender,
  toolFromRequest,
} from "../decision-invalidation.mjs";
import { buildAgentAwareness, formatAgentAwareness } from "../agent-awareness.mjs";
import { childDecisionAwareness } from "../gateway-process.mjs";
import { buildAgentPrompt, parseReplyAll, parseStructuredReply } from "../../engine/src/reply.mjs";

const HUMAN = "@admin:localhost";
const AGENT = "@a:localhost";
const OTHER = "@b:localhost";
const ROOM = "!r:localhost";
const OTHER_ROOM = "!other:localhost";

function baseState(extra = {}) {
  return {
    version: 1,
    homeserver: "http://127.0.0.1:1",
    serverName: "localhost",
    human: {
      id: HUMAN,
      name: "admin",
      displayName: "Admin",
      tenantId: "default",
      accessToken: "human-token",
    },
    agents: [
      {
        id: AGENT,
        name: "a",
        displayName: "Agent A",
        runtime: "script",
        templateId: "generic",
        accessToken: "a-token",
        status: "active",
        approvedTools: [],
      },
      {
        id: OTHER,
        name: "b",
        displayName: "Agent B",
        runtime: "script",
        templateId: "generic",
        accessToken: "b-token",
        status: "active",
        approvedTools: [],
      },
    ],
    rooms: [
      {
        id: ROOM,
        kind: "group",
        mode: "discussion",
        name: "Room",
        memberIds: [HUMAN, AGENT, OTHER],
        createdAt: new Date().toISOString(),
      },
      {
        id: OTHER_ROOM,
        kind: "group",
        mode: "discussion",
        name: "Other",
        memberIds: [HUMAN],
        createdAt: new Date().toISOString(),
      },
    ],
    policy: {},
    ...extra,
  };
}

function makeEnv(t, { state = baseState(), now = () => 1_700_000_000_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentim-di-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  mkdirSync(join(dir, "agents"), { recursive: true });
  const store = new Store({ dataDir: dir });
  const approvals = new ApprovalStore({
    path: join(dir, "approvals.json"),
    now,
    isBlocked: (approval) => decisionBlockedForApproval({ store, approval }),
  });
  const audits = [];
  const writeAudit = (entry) => audits.push(entry);
  const room = store.room(ROOM);
  const ctx = decisionContext(store, room);
  const reload = () => ({
    store: new Store({ dataDir: dir }),
    approvals: new ApprovalStore({ path: join(dir, "approvals.json"), now }),
    dir,
  });
  const makeHost = () => {
    const updates = [];
    return {
      updates,
      async updateAgent(agent) {
        updates.push(structuredClone(agent));
      },
    };
  };
  return {
    dir,
    store,
    approvals,
    audits,
    writeAudit,
    room,
    ctx,
    now,
    reload,
    makeHost,
    statePath: join(dir, "state.json"),
    approvalsPath: join(dir, "approvals.json"),
  };
}

function at(id, overrides = {}) {
  return {
    id,
    sender: AGENT,
    senderKind: "agent",
    threadId: "main",
    intent: "ask_human",
    text: "是否允许我重启服务？",
    createdAt: 1_000,
    ...overrides,
  };
}

function toolAt(id, overrides = {}) {
  return at(id, {
    intent: "tool_request",
    tool: "Bash",
    text: "申请工具：Bash（需要执行命令）",
    ...overrides,
  });
}

function invalidateAs(env, event, options = {}) {
  const isAdmin = options.admin === true;
  const actor = options.actor ?? (isAdmin ? { id: HUMAN, byKind: "admin" } : { id: AGENT, byKind: "agent" });
  return invalidateDecision({
    store: env.store,
    approvals: env.approvals,
    roomId: options.roomId ?? ROOM,
    messageId: options.messageId ?? event?.id ?? "$missing",
    target: event,
    actor,
    basis: options.basis ?? "resolved",
    reason: options.reason ?? "问题已解决",
    source: options.source ?? (isAdmin ? "admin_api" : "agent_marker"),
    recentMessages: options.recentMessages ?? [],
    now: options.now ?? 1_700_000_000_000,
    ctx: options.ctx ?? env.ctx,
    writeAudit: options.writeAudit ?? env.writeAudit,
  });
}

test("T-DI-03/T-DI-20 marker grammar, structured action and prompt", () => {
  const bases = ["resolved", "premise_invalid", "superseded", "request_gone"];
  for (const basis of bases) {
    const actions = parseReplyAll(`INVALIDATE_DECISION: $evt-1 basis=${basis} reason=问题已解决`);
    assert.deepEqual(actions, [
      {
        type: "invalidate_decision",
        messageId: "$evt-1",
        basis,
        reason: "问题已解决",
      },
    ]);
  }
  for (const bad of [
    "INVALIDATE_DECISION: oops",
    "INVALIDATE_DECISION: $evt-1 basis=resolved",
    "INVALIDATE_DECISION: $evt-1 reason=缺 basis",
  ]) {
    const [action] = parseReplyAll(bad);
    assert.equal(action.type, "invalidate_decision", bad);
    assert.equal(action.invalid, true, bad);
    assert.equal(action.messageId, "", bad);
  }
  const [badBasis] = parseReplyAll("INVALIDATE_DECISION: $evt-1 basis=bogus reason=理由");
  assert.equal(badBasis.type, "invalidate_decision");
  assert.equal(badBasis.basis, "bogus");
  const [blankReason] = parseReplyAll("INVALIDATE_DECISION: $evt-1 basis=resolved reason=   ");
  assert.equal(blankReason.type, "invalidate_decision");
  assert.equal(blankReason.reason, "");

  // Marker + prose: the parser still recognizes the marker action; the
  // gateway preserves the surrounding prose as the outbound message.
  const mixed = parseReplyAll("已经处理完。\nINVALIDATE_DECISION: $evt-1 basis=resolved reason=完成");
  assert.deepEqual(
    mixed.map((item) => item.type),
    ["invalidate_decision"],
  );

  const structured = parseStructuredReply(
    '```agentim\n{"schema":"agentim/1","action":"invalidate_decision","messageId":"$evt-2","basis":"superseded","reason":"新方案"}\n```',
  );
  assert.deepEqual(structured, {
    type: "invalidate_decision",
    messageId: "$evt-2",
    basis: "superseded",
    reason: "新方案",
  });
  const invalidStructured = parseStructuredReply(
    'AGENTIM: {"schema":"agentim/1","action":"invalidate_decision","basis":"resolved"}',
  );
  assert.equal(invalidStructured.type, "invalidate_decision");
  assert.equal(invalidStructured.messageId, "");

  const prompt = buildAgentPrompt({
    message: { roomId: ROOM, threadId: "main", sender: HUMAN, senderKind: "human", createdAt: 1 },
    attention: "direct",
  });
  assert.match(
    prompt,
    /INVALIDATE_DECISION: <messageId> basis=<resolved\|premise_invalid\|superseded\|request_gone>/,
  );
  assert.match(prompt, /Supported actions: .*invalidate_decision/);
});

test("T-DI-04/05/06/07 core invalidate: permissions, shared state, idempotency, restore", (t) => {
  const env = makeEnv(t);
  const ask = at("$ask-1");
  const prose = at("$prose-1", {
    intent: "chat",
    text: "请 @admin 确认是否合并这个 PR",
    createdAt: 1_100,
  });
  const ctxWithHuman = { ...env.ctx, humanIds: [HUMAN], humanId: HUMAN };
  assert.equal(decisionKindOf(ask, env.ctx), "ask_human");
  assert.equal(decisionKindOf(toolAt("$tool-kind"), env.ctx), "tool");
  assert.equal(decisionKindOf(prose, ctxWithHuman), "prose");
  assert.equal(
    decisionKindOf(toolAt("$x", { tool: null, text: "申请工具：Write（理由）" }), env.ctx),
    "tool",
  );
  assert.equal(toolFromRequest("申请工具：Write（理由）"), "Write");
  assert.equal(
    decisionKindOf(at("$status", { intent: "chat", text: "已完成，现状如下：全部通过" }), env.ctx),
    null,
  );
  assert.equal(decisionKindOf(at("$roomreq", { intent: "room_request" }), env.ctx), null);
  assert.equal(decisionKindOf(at("$thread", { threadId: "$root" }), env.ctx), null);
  assert.equal(decisionKindOf(at("$human-msg", { sender: HUMAN, senderKind: "human" }), env.ctx), null);
  const proseToAgent = at("$prose-to-agent", {
    intent: "chat",
    text: "请 @b 确认是否合并这个 PR",
    createdAt: 1_150,
  });
  assert.equal(
    decisionKindOf(proseToAgent, env.ctx),
    null,
    "prose addressed only to agent is not a human decision",
  );
  assert.equal(
    decisionKindOf(at("$prose-leading-agent", { intent: "chat", text: "@b 请确认是否合并" }), env.ctx),
    null,
  );

  // Owner invalidates own card.
  const result = invalidateAs(env, ask, { reason: "PR 已合并" });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.idempotent, false);
  assert.equal(result.approvalWithdrawPending, false);
  assert.deepEqual(result.invalidation, {
    messageId: "$ask-1",
    kind: "ask_human",
    basis: "resolved",
    reason: "PR 已合并",
    by: AGENT,
    byKind: "agent",
    at: 1_700_000_000_000,
    approvalIds: [],
  });
  assert.deepEqual(result.decision, {
    state: "invalidated",
    basis: "resolved",
    reason: "PR 已合并",
    by: AGENT,
    byKind: "agent",
    at: 1_700_000_000_000,
  });
  const raw = env.store.decisionInvalidation(ROOM, "$ask-1");
  assert.ok(raw, "invalidations are stored room-scoped");
  const successAudit = env.audits.find((entry) => entry.kind === "decision_invalidated");
  assert.equal(successAudit.source, "agent_marker");
  assert.equal(successAudit.decisionKind, "ask_human");
  assert.equal(successAudit.messageId, "$ask-1");
  assert.equal(JSON.stringify(successAudit).includes("human-token"), false);

  // Idempotent retry keeps the first record.
  const retry = invalidateAs(env, ask, { basis: "superseded", reason: "另一个理由", now: 1_700_000_100_000 });
  assert.equal(retry.ok, true);
  assert.equal(retry.idempotent, true);
  assert.equal(retry.invalidation.reason, "PR 已合并");
  assert.equal(retry.invalidation.basis, "resolved");
  assert.equal(retry.invalidation.at, 1_700_000_000_000);

  // Shared state persists across restart for every viewer.
  const reloaded = env.reload();
  assert.deepEqual(reloaded.store.decisionStateOf(ROOM, "$ask-1"), result.decision);

  // Unauthorized variants do not mutate state.
  const otherAttempt = invalidateAs(env, ask, { actor: { id: OTHER, byKind: "agent" } });
  assert.equal(otherAttempt.ok, false);
  assert.equal(otherAttempt.code, "not_owner");
  const rejected = env.audits.filter((entry) => entry.kind === "decision_invalidate_rejected");
  assert.equal(rejected.at(-1).reason, "not_owner");
  assert.equal(rejected.at(-1).source, "agent_marker");

  const newAsk = at("$ask-2");
  const notFound = invalidateAs(env, null, { messageId: "$missing" });
  assert.equal(notFound.code, "message_not_found");
  assert.equal(env.audits.at(-1).reason, "not_found");

  const crossRoom = invalidateAs(env, newAsk, { roomId: OTHER_ROOM });
  assert.equal(crossRoom.ok, false);
  assert.equal(crossRoom.code, "not_member");
  assert.equal(env.store.decisionInvalidation(ROOM, "$ask-2"), null);

  const nonDecision = invalidateAs(env, at("$skip", { intent: "room_request" }));
  assert.equal(nonDecision.code, "not_a_decision_card");
  assert.equal(env.audits.at(-1).reason, "not_decision");
  const nonDecision2 = invalidateAs(env, at("$skip2", { intent: "chat", text: "已完成，现状如下：OK" }));
  assert.equal(nonDecision2.code, "not_a_decision_card");
  const threadTarget = invalidateAs(env, at("$skip3", { threadId: "$root" }));
  assert.equal(threadTarget.code, "not_a_decision_card");
  const humanTarget = invalidateAs(env, at("$skip4", { sender: HUMAN, senderKind: "human" }));
  assert.equal(humanTarget.code, "not_owner");

  // Admin force + non-admin rejected + admin sees non-decision 409.
  const adminTarget = at("$admin-ask");
  const nonAdmin = invalidateAs(env, adminTarget, {
    actor: { id: "@user:localhost", byKind: "human" },
    source: "admin_api",
  });
  assert.equal(nonAdmin.status, 403);
  assert.equal(nonAdmin.code, "admin_required");
  const admin = invalidateAs(env, adminTarget, { admin: true, reason: "管理员强制失效" });
  assert.equal(admin.ok, true);
  assert.equal(admin.invalidation.by, HUMAN);
  assert.equal(admin.invalidation.byKind, "admin");
  assert.equal(env.audits.filter((e) => e.kind === "decision_invalidated").at(-1).source, "admin_api");
  const adminNonDecision = invalidateAs(env, at("$human2", { sender: HUMAN }), { admin: true });
  assert.equal(adminNonDecision.status, 409);
  assert.equal(adminNonDecision.code, "not_a_decision_card");

  // Invalid input validation.
  for (const [patch, code] of [
    [{ basis: "bogus" }, "invalid_request"],
    [{ reason: "   " }, "invalid_request"],
    [{ reason: "x".repeat(201) }, "invalid_request"],
    [{ messageId: "has space" }, "invalid_request"],
  ]) {
    const event = at("$bad-input");
    const res = invalidateAs(env, event, patch);
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.equal(res.code, code);
    assert.equal(env.audits.at(-1).reason, "bad_marker");
  }

  // Prose decision can be invalidated by admin (prose rule uses room humanIds).
  const proseResult = invalidateAs(env, prose, { admin: true, now: 1_700_000_200_000 });
  assert.equal(proseResult.ok, true);
  assert.equal(proseResult.invalidation.kind, "prose");

  // Restore only removes the invalidation record; it is idempotent.
  const restore = restoreDecisionInvalidation({
    store: env.store,
    room: env.room,
    messageId: "$ask-1",
    actor: { id: HUMAN, byKind: "admin" },
    now: 1_700_000_300_000,
    writeAudit: env.writeAudit,
  });
  assert.deepEqual(restore, { ok: true, status: 200, restored: true, decision: null });
  assert.equal(env.store.decisionInvalidation(ROOM, "$ask-1"), null);
  const restoreAgain = restoreDecisionInvalidation({
    store: env.store,
    room: env.room,
    messageId: "$ask-1",
    actor: { id: HUMAN, byKind: "admin" },
    writeAudit: env.writeAudit,
  });
  assert.deepEqual(restoreAgain, { ok: true, status: 200, restored: false, decision: null });
  const restoreAudit = env.audits.find((e) => e.kind === "decision_invalidation_restored");
  assert.equal(restoreAudit.previousBasis, "resolved");
  assert.equal(restoreAudit.previousBy, AGENT);
  assert.equal(restoreAudit.by, HUMAN);
  const nonAdminRestore = restoreDecisionInvalidation({
    store: env.store,
    room: env.room,
    messageId: "$ask-2",
    actor: { id: "@user:localhost", byKind: "human" },
  });
  assert.equal(nonAdminRestore.status, 403);
  assert.equal(nonAdminRestore.code, "admin_required");
});

test("T-DI-05/14 parent sender resolution applies prose reply-to-agent rule in core and server", (t) => {
  const env = makeEnv(t);
  const parentAgent = { id: "$parent-agent", sender: AGENT, createdAt: 900 };
  const parentHuman = { id: "$parent-human", sender: HUMAN, createdAt: 901 };
  const proseReplyAgent = at("$prose-reply-agent", {
    intent: "chat",
    text: "请 @admin 确认是否合并这个 PR",
    replyTo: parentAgent.id,
    createdAt: 1_500,
  });
  const proseReplyHuman = at("$prose-reply-human", {
    intent: "chat",
    text: "请 @admin 确认是否合并这个 PR",
    replyTo: parentHuman.id,
    createdAt: 1_600,
  });
  assert.equal(
    resolveReplyParentSender({ event: { replyTo: "$p" }, messages: [{ id: "$p", sender: AGENT }] }),
    AGENT,
  );
  assert.equal(resolveReplyParentSender({ event: { replyTo: "$p" }, messages: [], explicit: HUMAN }), HUMAN);
  assert.equal(resolveReplyParentSender({ event: { replyTo: "$p" }, messages: [] }), null);
  assert.equal(resolveReplyParentSender({ event: {}, messages: [{ id: "$p", sender: AGENT }] }), null);
  assert.equal(
    decisionKindOf(proseReplyAgent, { ...env.ctx, replyParentSender: AGENT }),
    null,
    "prose replying to an agent is not a decision card",
  );
  assert.equal(decisionKindOf(proseReplyHuman, { ...env.ctx, replyParentSender: HUMAN }), "prose");

  // Core resolves the parent from recentMessages when no explicit sender is supplied.
  const agentReply = invalidateAs(env, proseReplyAgent, {
    recentMessages: [parentAgent, parentHuman],
  });
  assert.equal(agentReply.ok, false);
  assert.equal(agentReply.status, 409);
  assert.equal(agentReply.code, "not_a_decision_card");
  assert.equal(env.audits.at(-1).reason, "not_decision");
  assert.equal(env.store.decisionInvalidation(ROOM, proseReplyAgent.id), null);

  // Explicit resolved sender wins (server getEvent fallback for parents outside the page).
  const humanReply = invalidateDecision({
    store: env.store,
    approvals: env.approvals,
    roomId: ROOM,
    messageId: proseReplyHuman.id,
    target: proseReplyHuman,
    actor: { id: HUMAN, byKind: "admin" },
    basis: "resolved",
    reason: "管理员强制失效",
    source: "admin_api",
    recentMessages: [],
    replyParentSender: HUMAN,
    now: 1_700_000_000_000,
    ctx: env.ctx,
    writeAudit: env.writeAudit,
  });
  assert.equal(humanReply.ok, true);
  assert.equal(humanReply.invalidation.kind, "prose");

  const agentReplyForced = invalidateDecision({
    store: env.store,
    approvals: env.approvals,
    roomId: ROOM,
    messageId: proseReplyAgent.id,
    target: proseReplyAgent,
    actor: { id: HUMAN, byKind: "admin" },
    basis: "resolved",
    reason: "不应写入",
    source: "admin_api",
    recentMessages: [],
    replyParentSender: AGENT,
    now: 1_700_000_000_100,
    ctx: env.ctx,
    writeAudit: env.writeAudit,
  });
  assert.equal(agentReplyForced.ok, false);
  assert.equal(agentReplyForced.code, "not_a_decision_card");
  assert.equal(env.store.decisionInvalidation(ROOM, proseReplyAgent.id), null);
});

test("T-DI-08/T-DI-18 answered -> invalidate 409 and legacy answer backfill", (t) => {
  const env = makeEnv(t);
  const ask = at("$answered-ask");
  const reserved = reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: "$answered-ask",
    actor: { id: HUMAN, byKind: "admin" },
    channel: "reply",
    at: 2_000,
  });
  assert.equal(reserved.created, true);
  assert.equal(env.store.decisionAnswer(ROOM, "$answered-ask").replyMessageId, null);
  env.store.finalizeDecisionAnswer(ROOM, "$answered-ask", "$reply-evt");
  assert.equal(env.store.decisionAnswer(ROOM, "$answered-ask").replyMessageId, "$reply-evt");
  assert.deepEqual(env.store.decisionStateOf(ROOM, "$answered-ask"), {
    state: "answered",
    channel: "reply",
    by: HUMAN,
    byKind: "admin",
    at: 2_000,
  });
  const conflict = invalidateAs(env, ask);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, "decision_answered");
  assert.equal(env.store.decisionInvalidation(ROOM, "$answered-ask"), null);
  assert.equal(env.audits.at(-1).reason, "answered");

  // Legacy human reply (no ledger entry yet) -> 409 + backfilled decisionAnswers.
  const legacyAsk = at("$legacy-ask");
  const legacyReply = {
    id: "$legacy-reply",
    sender: HUMAN,
    replyTo: "$legacy-ask",
    text: "允许",
    createdAt: 2_500,
  };
  const legacy = invalidateAs(env, legacyAsk, { recentMessages: [legacyReply] });
  assert.equal(legacy.status, 409);
  assert.equal(legacy.code, "decision_answered");
  const backfilled = env.store.decisionAnswer(ROOM, "$legacy-ask");
  assert.equal(backfilled.channel, "reply");
  assert.equal(backfilled.by, HUMAN);
  assert.equal(backfilled.replyMessageId, "$legacy-reply");
  assert.equal(backfilled.at, 2_500);

  // Legacy approved tool counts as answered.
  const agent = env.store.agent(AGENT);
  agent.approvedTools = ["Write"];
  env.store.save();
  const toolAsk = toolAt("$legacy-tool", { tool: "Write", text: "申请工具：Write" });
  const toolConflict = invalidateAs(env, toolAsk);
  assert.equal(toolConflict.status, 409);
  assert.equal(toolConflict.code, "decision_answered");
  assert.equal(env.store.decisionAnswer(ROOM, "$legacy-tool")?.channel, "approve_tool");
  assert.equal(env.store.decisionInvalidation(ROOM, "$legacy-tool"), null);
});

test("T-DI-10/T-DI-11 linked approvals: withdrawn, decided conflict and guards", (t) => {
  const env = makeEnv(t);
  const target = toolAt("$tool-linked", { turnId: "$turn-1", tool: "Bash" });
  const pending = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-1",
    tool: "Bash",
    risk: "high",
  });
  const paused = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-1",
    tool: "Bash",
    risk: "high",
  });
  env.approvals.decide(paused.id, { action: "pause", by: HUMAN });
  const unrelated = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-other",
    tool: "Bash",
    risk: "high",
  });
  const linked = findLinkedApprovals({
    approvals: env.approvals,
    roomId: ROOM,
    target,
    messageId: target.id,
  });
  assert.deepEqual(linked.withdrawable.map((item) => item.id).sort(), [pending.id, paused.id].sort());

  const result = invalidateAs(env, target, { basis: "request_gone", reason: "关联请求已结束" });
  assert.equal(result.ok, true);
  assert.deepEqual([...result.invalidation.approvalIds].sort(), [pending.id, paused.id].sort());
  assert.equal(env.approvals.get(pending.id).status, "withdrawn");
  assert.equal(env.approvals.get(paused.id).status, "withdrawn");
  assert.equal(env.approvals.get(pending.id).decisionMessageId, target.id);
  assert.equal(env.approvals.get(unrelated.id).status, "pending");
  assert.equal(env.store.decisionOutbox.approvalWithdraw.length, 0);
  assert.equal(env.audits.filter((entry) => entry.kind === "approval_withdrawn").length, 2);
  const withdrawnAudit = env.audits.find((entry) => entry.kind === "approval_withdrawn");
  assert.equal(withdrawnAudit.source, "outbox");
  assert.equal(withdrawnAudit.messageId, target.id);

  // `decide` never rewrites withdrawn approvals; guards block them.
  const rewrites = env.approvals.decide(pending.id, { action: "allow", by: HUMAN });
  assert.equal(rewrites.status, "withdrawn");
  assert.equal(
    decisionApprovalGuard({ store: env.store, approvals: env.approvals, approval: pending }).blocked,
    true,
  );
  assert.equal(
    decisionApprovalGuard({ store: env.store, approvals: env.approvals, approval: pending }).code,
    "approval_withdrawn",
  );
  // Tool after invalidation -> 409 decision_invalidated, no authorization.
  const agent = env.store.agent(AGENT);
  const resolved = resolveApproveToolTarget({
    room: env.room,
    agentId: AGENT,
    tool: "Bash",
    messageId: target.id,
    target,
  });
  assert.equal(resolved.ok, true);
  const afterInvalidate = approveToolDecision({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    tool: "Bash",
    target,
    by: HUMAN,
    byKind: "admin",
    now: 3_000,
    extraArgs: ["x"],
    writeAudit: env.writeAudit,
  });
  assert.equal(afterInvalidate.ok, false);
  assert.equal(afterInvalidate.status, 409);
  assert.equal(afterInvalidate.code, "decision_invalidated");
  assert.deepEqual(agent.approvedTools, []);
  assert.equal(env.store.decisionOutbox.runtimeSync.length, 0);
  const rejectedAudit = env.audits.filter((entry) => entry.kind === "decision_answer_rejected").at(-1);
  assert.equal(rejectedAudit.source, "approve_tool");
  assert.equal(rejectedAudit.code, "decision_invalidated");

  // Explicitly linked approval already approved/denied -> 409 approval_already_decided.
  const decidedApproval = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-2",
    tool: "Write",
    risk: "high",
    decisionMessageId: "$explicit-ask",
  });
  env.approvals.decide(decidedApproval.id, { action: "allow", by: HUMAN });
  const explicitTarget = at("$explicit-ask", { turnId: "$turn-2" });
  const explicitConflict = invalidateAs(env, explicitTarget);
  assert.equal(explicitConflict.status, 409);
  assert.equal(explicitConflict.code, "approval_already_decided");
  assert.equal(env.store.decisionInvalidation(ROOM, "$explicit-ask"), null);
  assert.equal(env.approvals.get(decidedApproval.id).status, "approved");

  // Restore keeps withdrawn approval withdrawn (no resurrection).
  const restore = restoreDecisionInvalidation({
    store: env.store,
    room: env.room,
    messageId: target.id,
    actor: { id: HUMAN, byKind: "admin" },
    writeAudit: env.writeAudit,
  });
  assert.equal(restore.restored, true);
  assert.equal(restore.decision, null);
  assert.equal(env.approvals.get(pending.id).status, "withdrawn");
});

test("T-DI-12 outbox crash injection, mirror replay and reconcile conflict", async (t) => {
  const env = makeEnv(t);

  // (a) approval withdraw write fails -> commit stays, outbox retained, guard blocks; replay heals.
  const targetA = toolAt("$crash-a", { turnId: "$turn-a" });
  const approvalA = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-a",
    tool: "Bash",
    risk: "high",
  });
  env.approvals.withdraw = () => {
    throw new Error("approvals disk full");
  };
  const resultA = invalidateAs(env, targetA);
  assert.equal(resultA.ok, true);
  assert.equal(resultA.status, 200);
  assert.equal(resultA.approvalWithdrawPending, true);
  assert.ok(env.store.decisionInvalidation(ROOM, targetA.id));
  assert.equal(env.store.decisionOutbox.approvalWithdraw.length, 1);
  assert.equal(env.approvals.get(approvalA.id).status, "pending");
  assert.equal(
    env.audits.some(
      (entry) => entry.kind === "decision_outbox_apply_failed" && entry.op === "approval_withdraw",
    ),
    true,
  );
  assert.equal(decisionBlockedForApproval({ store: env.store, approval: approvalA }), true);
  assert.equal(decisionApprovalGuard({ store: env.store, approval: approvalA }).code, "approval_withdrawn");
  delete env.approvals.withdraw;
  const restartedA = env.reload();
  const replayedA = await applyDecisionEffects({
    store: restartedA.store,
    approvals: restartedA.approvals,
    writeAudit: env.writeAudit,
    now: 1_700_000_400_000,
  });
  assert.equal(replayedA.approvalWithdraw, 1);
  assert.equal(restartedA.approvals.get(approvalA.id).status, "withdrawn");
  assert.equal(restartedA.store.decisionOutbox.approvalWithdraw.length, 0);
  const replayAgain = await applyDecisionEffects({
    store: restartedA.store,
    approvals: restartedA.approvals,
    writeAudit: env.writeAudit,
  });
  assert.equal(replayAgain.approvalWithdraw, 0);
  assert.equal(restartedA.store.decisionOutbox.approvalWithdraw.length, 0);

  // (b) approval decision mirror write fails -> approvals.outbox retained; replay backfills.
  const mirrorAsk = at("$mirror-ask", { intent: "ask_human", turnId: "$turn-mirror" });
  assert.ok(mirrorAsk);
  const approvalB = restartedA.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-mirror",
    tool: "Write",
    risk: "high",
    decisionMessageId: mirrorAsk.id,
  });
  restartedA.approvals.decide(approvalB.id, { action: "allow", by: HUMAN });
  assert.equal(restartedA.approvals.outboxEntries().length, 1);
  restartedA.store.recordDecisionAnswer = () => {
    throw new Error("state disk full");
  };
  await applyDecisionEffects({
    store: restartedA.store,
    approvals: restartedA.approvals,
    writeAudit: env.writeAudit,
    now: 1_700_000_500_000,
  });
  assert.equal(restartedA.approvals.outboxEntries().length, 1);
  assert.equal(restartedA.store.decisionAnswer(ROOM, mirrorAsk.id), null);
  assert.equal(
    env.audits.some(
      (entry) => entry.kind === "decision_outbox_apply_failed" && entry.op === "decision_answer",
    ),
    true,
  );
  delete restartedA.store.recordDecisionAnswer;
  const mirrored = await applyDecisionEffects({
    store: restartedA.store,
    approvals: restartedA.approvals,
    writeAudit: env.writeAudit,
    now: 1_700_000_500_000,
  });
  assert.equal(mirrored.decisionAnswer, 1);
  assert.equal(restartedA.approvals.outboxEntries().length, 0);
  const mirroredAnswer = restartedA.store.decisionAnswer(ROOM, mirrorAsk.id);
  assert.equal(mirroredAnswer.channel, "approval_decide");
  assert.equal(mirroredAnswer.by, HUMAN);
  assert.equal(restartedA.store.decisionStateOf(ROOM, mirrorAsk.id).state, "answered");
  const mirroredAgain = await applyDecisionEffects({
    store: restartedA.store,
    approvals: restartedA.approvals,
    writeAudit: env.writeAudit,
  });
  assert.equal(mirroredAgain.decisionAnswer, 0);
  // approval_decide mirror is a valid first answer: invalidate now returns 409 decision_answered.
  const mirrorConflictAttempt = invalidateDecision({
    store: restartedA.store,
    approvals: restartedA.approvals,
    roomId: ROOM,
    messageId: mirrorAsk.id,
    target: mirrorAsk,
    actor: { id: AGENT, byKind: "agent" },
    basis: "resolved",
    reason: "late",
    source: "agent_marker",
    ctx: decisionContext(restartedA.store, restartedA.store.room(ROOM)),
    writeAudit: env.writeAudit,
  });
  assert.equal(mirrorConflictAttempt.status, 409);
  assert.equal(mirrorConflictAttempt.code, "decision_answered");
  assert.equal(restartedA.store.decisionInvalidation(ROOM, mirrorAsk.id), null);

  // Mirror conflict: decision got invalidated before approval-answer mirror applied.
  const conflictAsk = at("$mirror-conflict");
  invalidateAs(
    {
      ...env,
      store: restartedA.store,
      approvals: restartedA.approvals,
      room: restartedA.store.room(ROOM),
      ctx: decisionContext(restartedA.store, restartedA.store.room(ROOM)),
    },
    conflictAsk,
    { admin: true, reason: "先失效" },
  );
  const approvalConflict = restartedA.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-conflict",
    tool: "Bash",
    risk: "high",
    decisionMessageId: conflictAsk.id,
  });
  restartedA.approvals.decide(approvalConflict.id, { action: "deny", by: HUMAN });
  await applyDecisionEffects({
    store: restartedA.store,
    approvals: restartedA.approvals,
    writeAudit: env.writeAudit,
  });
  assert.equal(restartedA.store.decisionStateOf(ROOM, conflictAsk.id).state, "invalidated");
  assert.equal(restartedA.store.decisionAnswer(ROOM, conflictAsk.id), null);
  assert.equal(
    env.audits.some(
      (entry) =>
        entry.kind === "decision_invalidation_reconcile_conflict" && entry.approvalId === approvalConflict.id,
    ),
    true,
  );
  assert.equal(restartedA.approvals.outboxEntries().length, 0);

  // (c) commit save fails before commit -> nothing happened on disk, approval stays decidable.
  const envC = makeEnv(t);
  const targetC = toolAt("$before-commit", { turnId: "$turn-c" });
  const approvalC = envC.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-c",
    tool: "Bash",
    risk: "high",
  });
  const originalSaveC = envC.store.save.bind(envC.store);
  envC.store.save = () => {
    throw new Error("state disk full");
  };
  assert.throws(() => invalidateAs(envC, targetC), /state disk full/);
  // Failed commit must not leak mutations into the live process: neither the
  // invalidation nor the withdraw outbox entry may block approvals or be
  // flushed by a later unrelated save.
  assert.equal(envC.store.decisionInvalidation(ROOM, targetC.id), null);
  assert.equal(envC.store.decisionStateOf(ROOM, targetC.id), null);
  assert.equal(envC.store.decisionOutbox.approvalWithdraw.length, 0);
  assert.equal(envC.approvals.get(approvalC.id).status, "pending");
  assert.equal(envC.approvals.get(approvalC.id).decisionMessageId, null);
  assert.equal(decisionBlockedForApproval({ store: envC.store, approval: approvalC }), false);
  assert.equal(decisionApprovalGuard({ store: envC.store, approval: approvalC }).blocked, false);
  const decidedInMemoryC = envC.approvals.decide(approvalC.id, { action: "allow", by: HUMAN });
  assert.equal(decidedInMemoryC.status, "approved");
  envC.store.save = originalSaveC;
  envC.store.save();
  const restartedC = envC.reload();
  assert.equal(restartedC.store.decisionInvalidation(ROOM, targetC.id), null);
  assert.equal(restartedC.store.decisionOutbox.approvalWithdraw.length, 0);
  assert.equal(restartedC.approvals.get(approvalC.id).status, "approved");

  // Same rollback contract for answer/approve-tool commits and runtime bumps.
  const envC2 = makeEnv(t);
  const targetC2 = toolAt("$before-commit-answer", { turnId: "$turn-c2" });
  const agentC2 = envC2.store.agent(AGENT);
  const beforeToolsC2 = [...(agentC2.approvedTools ?? [])];
  const beforeExtraC2 = agentC2.extraArgs;
  const beforeRevC2 = agentC2.runtimeRevision;
  const beforeReadC2 = envC2.room.lastReadTs;
  const originalSaveC2 = envC2.store.save.bind(envC2.store);
  envC2.store.save = () => {
    throw new Error("state disk full");
  };
  assert.throws(
    () =>
      envC2.store.recordDecisionAnswerAndApproveTool(
        ROOM,
        targetC2.id,
        {
          by: HUMAN,
          byKind: "admin",
          at: 1_700_000_600_000,
          channel: "approve_tool",
          replyMessageId: null,
        },
        { agentId: AGENT, tool: "Bash", extraArgs: ["--x"], outboxId: "out_c2" },
      ),
    /state disk full/,
  );
  assert.equal(envC2.store.decisionAnswer(ROOM, targetC2.id), null);
  assert.equal(envC2.store.decisionOutbox.runtimeSync.length, 0);
  assert.deepEqual(agentC2.approvedTools, beforeToolsC2);
  assert.equal(agentC2.extraArgs, beforeExtraC2);
  assert.equal(agentC2.runtimeRevision, beforeRevC2);
  assert.equal(envC2.room.lastReadTs, beforeReadC2);
  assert.throws(
    () =>
      envC2.store.recordDecisionAnswer(ROOM, "$answer-save-fail", {
        by: HUMAN,
        byKind: "admin",
        at: 1_700_000_601_000,
        channel: "reply",
        replyMessageId: null,
      }),
    /state disk full/,
  );
  assert.equal(envC2.store.decisionAnswer(ROOM, "$answer-save-fail"), null);
  assert.throws(
    () => envC2.store.bumpAgentRuntime(AGENT, { reason: "agent_patch", outboxId: "out_bump_fail" }),
    /state disk full/,
  );
  assert.equal(agentC2.runtimeRevision, beforeRevC2);
  assert.equal(envC2.store.decisionOutbox.runtimeSync.length, 0);
  assert.throws(
    () =>
      envC2.store.invalidateDecision(
        ROOM,
        "$invalidation-save-fail",
        {
          messageId: "$invalidation-save-fail",
          kind: "ask_human",
          basis: "resolved",
          reason: "save failed",
          by: HUMAN,
          byKind: "admin",
          at: 1_700_000_602_000,
        },
        { withdrawApprovalIds: [] },
      ),
    /state disk full/,
  );
  envC2.store.save = originalSaveC2;
  // An unrelated later save must not flush any failed mutation to disk.
  envC2.store.save();
  const restartedC2 = envC2.reload();
  assert.equal(restartedC2.store.decisionAnswer(ROOM, targetC2.id), null);
  assert.equal(restartedC2.store.decisionAnswer(ROOM, "$answer-save-fail"), null);
  assert.equal(restartedC2.store.decisionInvalidation(ROOM, "$invalidation-save-fail"), null);
  assert.equal(restartedC2.store.decisionOutbox.runtimeSync.length, 0);
  assert.equal(restartedC2.store.decisionOutbox.approvalWithdraw.length, 0);
  assert.equal(restartedC2.store.agent(AGENT).runtimeRevision, beforeRevC2);

  // ApprovalStore writes also roll back in-memory state if the file write fails,
  // and decide() consults the invalidation guard before mutating.
  const envC3 = makeEnv(t);
  const approvalC3 = envC3.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-c3",
    tool: "Bash",
    risk: "high",
  });
  const goodApprovalsPath = envC3.approvals.path;
  envC3.approvals.path = join(envC3.dir, "approvals.json", "nested.json");
  assert.throws(() => envC3.approvals.withdraw({ ids: [approvalC3.id], by: AGENT, reason: "rollback" }));
  assert.equal(envC3.approvals.get(approvalC3.id).status, "pending");
  envC3.approvals.path = goodApprovalsPath;
  envC3.store.invalidateDecision(
    ROOM,
    "$guard-direct",
    {
      messageId: "$guard-direct",
      kind: "tool",
      basis: "resolved",
      reason: "guard direct",
      by: AGENT,
      byKind: "agent",
      at: 1_700_000_700_000,
    },
    { withdrawApprovalIds: [approvalC3.id] },
  );
  assert.equal(envC3.approvals.get(approvalC3.id).status, "pending");
  // Outbox pending: direct ApprovalStore.decide() must be a no-op (guard).
  const directDecidePending = envC3.approvals.decide(approvalC3.id, { action: "allow", by: HUMAN });
  assert.equal(directDecidePending.status, "pending");
  assert.equal(
    envC3.approvals.outboxEntries().some((entry) => entry.approvalId === approvalC3.id),
    false,
  );
  // Once the withdraw applies, decide() still refuses to rewrite withdrawn.
  envC3.approvals.withdraw({ ids: [approvalC3.id], by: AGENT, reason: "applied" });
  assert.equal(envC3.approvals.get(approvalC3.id).status, "withdrawn");
  const directDecideWithdrawn = envC3.approvals.decide(approvalC3.id, { action: "allow", by: HUMAN });
  assert.equal(directDecideWithdrawn.status, "withdrawn");

  // (d) replay sees already-decided approval -> keeps decision, audits conflict, clears entry.
  const envD = makeEnv(t);
  const targetD = toolAt("$replay-conflict", { turnId: "$turn-d" });
  const approvalD = envD.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-d",
    tool: "Bash",
    risk: "high",
  });
  envD.approvals.withdraw = () => {
    throw new Error("withdraw failed");
  };
  invalidateAs(envD, targetD);
  delete envD.approvals.withdraw;
  envD.approvals.records().find((item) => item.id === approvalD.id).status = "approved";
  applyDecisionEffectsSync({
    store: envD.store,
    approvals: envD.approvals,
    writeAudit: envD.writeAudit,
  });
  assert.equal(envD.approvals.get(approvalD.id).status, "approved");
  assert.equal(envD.store.decisionOutbox.approvalWithdraw.length, 0);
  assert.equal(
    envD.audits.some(
      (entry) =>
        entry.kind === "decision_invalidation_reconcile_conflict" && entry.approvalId === approvalD.id,
    ),
    true,
  );
});

test("T-DI-13 old-state compatibility, no pruning at 501 and removeRoom cleanup", (t) => {
  const oldState = baseState({
    roomPrefs: {
      [HUMAN]: {
        [ROOM]: { pinnedAt: null, folder: null, dismissedDecisions: ["$keep-me"] },
      },
    },
  });
  delete oldState.agents[0].runtimeRevision;
  const dir = mkdtempSync(join(tmpdir(), "agentim-di-old-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "state.json"), JSON.stringify(oldState));
  mkdirSync(join(dir, "agents"), { recursive: true });
  const store = new Store({ dataDir: dir });
  assert.deepEqual(store.state.decisionInvalidations, {});
  assert.deepEqual(store.state.decisionAnswers, {});
  assert.deepEqual(store.state.decisionOutbox, { approvalWithdraw: [], runtimeSync: [] });
  assert.equal(store.agent(AGENT).runtimeRevision, 0);
  assert.equal(store.decisionStateOf(ROOM, "$anything"), null);
  assert.deepEqual(
    store.state.roomPrefs[HUMAN][ROOM].dismissedDecisions,
    ["$keep-me"],
    "dismissedDecisions semantics unchanged",
  );
  const persisted = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.ok(persisted.decisionInvalidations);
  assert.ok(persisted.decisionAnswers);
  assert.ok(persisted.decisionOutbox);
  assert.equal(persisted.roomPrefs[HUMAN][ROOM].dismissedDecisions[0], "$keep-me");

  // 501 invalidations: none pruned, first/last survive restart.
  for (let index = 0; index < 501; index += 1) {
    store.invalidateDecision(ROOM, `$d-${index}`, {
      messageId: `$d-${index}`,
      kind: "ask_human",
      basis: "resolved",
      reason: `reason ${index}`,
      by: AGENT,
      byKind: "agent",
      at: 1_000 + index,
      approvalIds: [],
    });
  }
  const reopened = new Store({ dataDir: dir });
  const invalidations = reopened.decisionInvalidations[ROOM];
  assert.equal(Object.keys(invalidations).length, 501);
  assert.equal(reopened.decisionStateOf(ROOM, "$d-0").state, "invalidated");
  assert.equal(reopened.decisionStateOf(ROOM, "$d-500").state, "invalidated");
  assert.equal(reopened.decisionInvalidation(ROOM, "$d-0").reason, "reason 0");

  // removeRoom cleans both ledgers and outbox entries for that room only.
  reopened.recordDecisionAnswer(ROOM, "$a-1", {
    by: HUMAN,
    byKind: "admin",
    at: 5,
    channel: "reply",
    replyMessageId: null,
  });
  reopened.recordDecisionAnswer(OTHER_ROOM, "$other-a", {
    by: HUMAN,
    byKind: "admin",
    at: 5,
    channel: "reply",
    replyMessageId: null,
  });
  reopened.decisionOutbox.approvalWithdraw.push(
    { id: "out-room", approvalId: "apr_x", roomId: ROOM, messageId: "$d-0" },
    { id: "out-other", approvalId: "apr_y", roomId: OTHER_ROOM, messageId: "$other" },
  );
  reopened.decisionOutbox.runtimeSync.push(
    { id: "rt-room", agentId: AGENT, minRevision: 1, reason: "agent_patch", roomId: ROOM },
    { id: "rt-other", agentId: AGENT, minRevision: 2, reason: "agent_patch", roomId: OTHER_ROOM },
  );
  reopened.removeRoom(ROOM);
  assert.equal(reopened.decisionInvalidations[ROOM], undefined);
  assert.equal(reopened.decisionAnswers[ROOM], undefined);
  assert.ok(reopened.decisionAnswers[OTHER_ROOM]?.["$other-a"]);
  assert.equal(
    reopened.decisionOutbox.approvalWithdraw.some((entry) => entry.roomId === ROOM),
    false,
  );
  assert.equal(
    reopened.decisionOutbox.runtimeSync.some((entry) => entry.roomId === ROOM),
    false,
  );
  assert.equal(
    reopened.decisionOutbox.approvalWithdraw.some((entry) => entry.roomId === OTHER_ROOM),
    true,
  );
  assert.equal(
    reopened.decisionOutbox.runtimeSync.some((entry) => entry.roomId === OTHER_ROOM),
    true,
  );
});

test("T-DI-14/T-DI-26 first-wins answer vs invalidate and shared answered state", (t) => {
  const env = makeEnv(t);
  const askA = at("$race-a");
  const first = reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: askA.id,
    actor: { id: HUMAN, byKind: "admin" },
    channel: "reply",
    at: 10,
  });
  assert.equal(first.created, true);
  const second = reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: askA.id,
    actor: { id: "@u2:localhost", byKind: "human" },
    channel: "reply",
    at: 11,
  });
  assert.equal(second.ok, false);
  assert.equal(second.existing.by, HUMAN);
  assert.equal(env.store.decisionAnswer(ROOM, askA.id).by, HUMAN);
  const invalidateAfterAnswer = invalidateAs(env, askA);
  assert.equal(invalidateAfterAnswer.status, 409);
  assert.equal(invalidateAfterAnswer.code, "decision_answered");
  assert.equal(env.store.decisionStateOf(ROOM, askA.id).state, "answered");
  assert.equal(env.store.decisionInvalidation(ROOM, askA.id), null);

  const askB = at("$race-b");
  const invalidatedFirst = invalidateAs(env, askB);
  assert.equal(invalidatedFirst.ok, true);
  const reserveAfterInvalidate = reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: askB.id,
    actor: { id: HUMAN, byKind: "admin" },
    channel: "reply",
    at: 12,
  });
  assert.equal(reserveAfterInvalidate.ok, false);
  assert.equal(reserveAfterInvalidate.created, false);
  assert.ok(reserveAfterInvalidate.invalidated);
  assert.equal(env.store.decisionAnswer(ROOM, askB.id), null);
  assert.equal(env.store.decisionStateOf(ROOM, askB.id).state, "invalidated");

  // Reservation rollback only applies while replyMessageId is null.
  const askC = at("$race-c");
  reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: askC.id,
    actor: { id: HUMAN, byKind: "admin" },
    channel: "reply",
    at: 13,
  });
  const rolledBack = env.store.clearDecisionAnswerReservation(ROOM, askC.id);
  assert.equal(rolledBack.ok, true);
  assert.equal(env.store.decisionAnswer(ROOM, askC.id), null);
  reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: askC.id,
    actor: { id: HUMAN, byKind: "admin" },
    channel: "reply",
    at: 14,
  });
  env.store.finalizeDecisionAnswer(ROOM, askC.id, "$reply-c");
  const lateRollback = env.store.clearDecisionAnswerReservation(ROOM, askC.id);
  assert.equal(lateRollback.ok, false);
  assert.equal(env.store.decisionAnswer(ROOM, askC.id).replyMessageId, "$reply-c");

  // Same shared decision view regardless of viewer (answered or invalidated).
  assert.deepEqual(env.store.decisionStateOf(ROOM, askA.id), {
    state: "answered",
    channel: "reply",
    by: HUMAN,
    byKind: "admin",
    at: 10,
  });
});

test("T-DI-16 process-mode child awareness reads parent-owned decision ledgers from disk", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-di-child-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const messages = [
    at("$child-pending", { createdAt: 1_000 }),
    at("$child-invalidated", { createdAt: 1_100 }),
    at("$child-answered", { createdAt: 1_200 }),
    at("$child-approval-answered", { createdAt: 1_250 }),
  ];
  const state = baseState({
    decisionInvalidations: {
      [ROOM]: {
        "$child-invalidated": {
          messageId: "$child-invalidated",
          kind: "ask_human",
          basis: "resolved",
          reason: "done",
          by: AGENT,
          byKind: "agent",
          at: 2_000,
          approvalIds: [],
        },
      },
    },
    decisionAnswers: {
      [ROOM]: {
        "$child-answered": {
          by: HUMAN,
          byKind: "admin",
          at: 2_100,
          channel: "reply",
          replyMessageId: null,
        },
      },
    },
  });
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(
    join(dir, "approvals.json"),
    JSON.stringify({
      version: 1,
      approvals: [
        {
          id: "apr_child_answered",
          agentId: AGENT,
          roomId: ROOM,
          turnId: "$turn-child",
          tool: "Bash",
          risk: "high",
          status: "approved",
          decisionMessageId: "$child-approval-answered",
          createdAt: new Date(1_000).toISOString(),
          decidedBy: HUMAN,
          decidedAt: new Date(1_300).toISOString(),
        },
      ],
      grants: [],
      outbox: [],
    }),
  );
  const awareness = childDecisionAwareness(dir, { roomId: ROOM, agentId: AGENT, messages });
  assert.deepEqual(
    awareness.items.map((item) => item.id),
    ["$child-pending"],
  );
  assert.equal(awareness.total, 1);
  assert.equal(awareness.truncated, false);
  // Missing files/rooms fail closed instead of throwing inside the child.
  assert.equal(
    childDecisionAwareness(join(dir, "missing"), { roomId: ROOM, agentId: AGENT, messages }),
    null,
  );
  assert.equal(childDecisionAwareness(dir, { roomId: "!none:localhost", agentId: AGENT, messages }), null);
});

test("T-DI-16 pendingDecisionsForAgent list, ordering, limit and awareness rendering", async (t) => {
  const env = makeEnv(t);
  const agent = env.store.agent(AGENT);
  agent.approvedTools = ["Write"];
  agent.toolsMode = "template";
  env.store.save();
  const now = 10 * 60 * 60_000;
  const oldAsk = at("$p-oldest", { createdAt: now - 6 * 60 * 60_000, question: "是否允许我重启服务？" });
  const invalidatedAsk = at("$p-invalidated", { createdAt: now - 5 * 60 * 60_000 });
  const answeredAsk = at("$p-answered", { createdAt: now - 4 * 60 * 60_000 });
  const prose = at("$p-prose", {
    intent: "chat",
    text: "请 @admin 确认是否合并这个 PR",
    createdAt: now - 3 * 60 * 60_000,
  });
  const toolPending = toolAt("$p-tool-bash", { tool: "Bash", createdAt: now - 2 * 60 * 60_000 });
  const toolApproved = toolAt("$p-tool-write", { tool: "Write", createdAt: now - 1_000 });
  const secretAsk = at("$p-secret", {
    intent: "ask_human",
    question: "token=supersecret 是否允许执行？",
    createdAt: now - 90 * 60_000,
  });
  const otherOwned = at("$p-other-agent", { sender: OTHER, createdAt: now - 8 * 60 * 60_000 });
  const ownProseToAgent = at("$p-to-agent", {
    intent: "chat",
    text: "请 @b 确认这个方案",
    createdAt: now - 7 * 60 * 60_000,
  });
  const nonMain = at("$p-thread", { threadId: "$root", createdAt: now - 7 * 60 * 60_000 });
  const legacyReplied = at("$p-legacy-reply", { createdAt: now - 7 * 60 * 60_000 });
  const legacyReply = {
    id: "$p-human-reply",
    sender: HUMAN,
    replyTo: legacyReplied.id,
    text: "允许",
    createdAt: now - 6 * 60 * 60_000,
  };
  const statusMsg = at("$p-status", {
    intent: "chat",
    text: "已完成，现状如下：全部通过",
    createdAt: now - 1,
  });
  const secondAsk = at("$p-second", { createdAt: now - 120 * 60_000 });
  const thirdAsk = at("$p-third", { createdAt: now - 60 * 60_000 });
  const approvalAnsweredAsk = at("$p-approval-answer", { createdAt: now - 30 * 60_000 });
  const approvalImplicitTool = toolAt("$p-tool-approval", {
    tool: "Edit",
    turnId: "$turn-approval-implicit",
    createdAt: now - 45 * 60_000,
  });
  const messages = [
    oldAsk,
    invalidatedAsk,
    answeredAsk,
    prose,
    toolPending,
    toolApproved,
    secretAsk,
    otherOwned,
    ownProseToAgent,
    nonMain,
    legacyReplied,
    legacyReply,
    statusMsg,
    secondAsk,
    thirdAsk,
    approvalAnsweredAsk,
    approvalImplicitTool,
  ];
  invalidateAs(env, invalidatedAsk, { admin: true, now });
  reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: answeredAsk.id,
    actor: { id: HUMAN, byKind: "admin" },
    channel: "reply",
    at: now,
  });

  // Approvals approved/denied but whose state mirror has not applied yet (e.g.
  // state save failed) must still hide the decision from the pending list.
  const explicitApproval = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-approval-explicit",
    tool: "Bash",
    risk: "high",
    decisionMessageId: approvalAnsweredAsk.id,
  });
  env.approvals.decide(explicitApproval.id, { action: "allow", by: HUMAN });
  const implicitApproval = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-approval-implicit",
    tool: "Edit",
    risk: "high",
  });
  env.approvals.decide(implicitApproval.id, { action: "deny", by: HUMAN });
  const originalRecordAnswer = env.store.recordDecisionAnswer.bind(env.store);
  env.store.recordDecisionAnswer = () => {
    throw new Error("mirror state write failed");
  };
  await applyDecisionEffects({
    store: env.store,
    approvals: env.approvals,
    writeAudit: env.writeAudit,
    now,
    messagesFor: async () => messages,
  });
  env.store.recordDecisionAnswer = originalRecordAnswer;
  assert.equal(env.store.decisionAnswer(ROOM, approvalAnsweredAsk.id), null);
  assert.equal(env.store.decisionAnswer(ROOM, approvalImplicitTool.id), null);
  assert.equal(env.approvals.outboxEntries().length, 2);
  assert.equal(
    isAnsweredByApproval({
      approvals: env.approvals,
      roomId: ROOM,
      target: approvalAnsweredAsk,
      messageId: approvalAnsweredAsk.id,
    }),
    true,
  );
  const withoutApprovalsFallback = pendingDecisionsForAgent({
    store: env.store,
    approvals: null,
    room: env.room,
    agent,
    messages,
    now,
    limit: 100,
    ctx: { ...env.ctx, humanIds: [HUMAN], humanId: HUMAN },
  });
  const withoutApprovalsIds = withoutApprovalsFallback.items.map((item) => item.id);
  assert.equal(withoutApprovalsIds.includes(approvalAnsweredAsk.id), true);
  assert.equal(withoutApprovalsIds.includes(approvalImplicitTool.id), true);

  const all = pendingDecisionsForAgent({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    messages,
    now,
    limit: 100,
    ctx: { ...env.ctx, humanIds: [HUMAN], humanId: HUMAN },
  });
  const allIds = all.items.map((item) => item.id);
  assert.equal(allIds.includes(invalidatedAsk.id), false);
  assert.equal(allIds.includes(answeredAsk.id), false);
  assert.equal(allIds.includes(toolApproved.id), false);
  assert.equal(allIds.includes(otherOwned.id), false);
  assert.equal(allIds.includes(ownProseToAgent.id), false);
  assert.equal(allIds.includes(nonMain.id), false);
  assert.equal(allIds.includes(legacyReplied.id), false);
  assert.equal(allIds.includes(statusMsg.id), false);
  assert.equal(allIds.includes(approvalAnsweredAsk.id), false);
  assert.equal(allIds.includes(approvalImplicitTool.id), false);
  assert.deepEqual(allIds, [oldAsk.id, prose.id, secondAsk.id, toolPending.id, secretAsk.id, thirdAsk.id]);
  const sortedTimes = all.items.map((item) => item.createdAt);
  assert.deepEqual(
    sortedTimes,
    [...sortedTimes].sort((a, b) => a - b),
    "oldest first",
  );
  const kinds = Object.fromEntries(all.items.map((item) => [item.id, item.kind]));
  assert.equal(kinds[oldAsk.id], "ask_human");
  assert.equal(kinds[prose.id], "prose");
  assert.equal(kinds[toolPending.id], "tool");
  const secretItem = all.items.find((item) => item.id === secretAsk.id);
  assert.equal(secretItem.summary.includes("supersecret"), false);
  assert.match(secretItem.summary, /token=\[redacted\]/);
  assert.equal(all.truncated, false);

  const limited = pendingDecisionsForAgent({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    messages,
    now,
    limit: 5,
    ctx: { ...env.ctx, humanIds: [HUMAN], humanId: HUMAN },
  });
  assert.equal(limited.items.length, 5);
  assert.equal(limited.truncated, true);
  assert.equal(limited.items[0].id, oldAsk.id);
  assert.equal(limited.items.length, 5);

  const awarenessInput = {
    room: {
      id: ROOM,
      name: "Room",
      kind: "group",
      ownerId: HUMAN,
      leaderId: null,
      memberIds: [HUMAN, AGENT, OTHER],
    },
    self: { id: AGENT, displayName: "Agent A", role: "coder", templateId: "generic", status: "active" },
    members: [
      { id: HUMAN, displayName: "Admin", kind: "human" },
      { id: AGENT, displayName: "Agent A", kind: "agent" },
      { id: OTHER, displayName: "Agent B", kind: "agent" },
    ],
    pendingDecisions: limited,
    now,
  };
  const withPending = buildAgentAwareness(awarenessInput);
  assert.equal(withPending.pendingDecisions.length, 5);
  assert.equal(withPending.truncated.pendingDecisions, true);
  const rendered = formatAgentAwareness(withPending);
  assert.match(rendered, /你名下的未决询问（5 条，已截断；/);
  assert.equal(rendered.includes("[id $p-oldest]"), true);
  assert.match(rendered, /\[ask_human\] .*小时前/);
  assert.equal(rendered.includes("supersecret"), false);
  assert.ok(Array.from(rendered).length <= 3000);

  const withoutPending = buildAgentAwareness({ ...awarenessInput, pendingDecisions: null });
  assert.equal("pendingDecisions" in withoutPending, false);
  assert.equal("pendingDecisions" in withoutPending.truncated, false);
});

test("T-DI-21..25/27 approveToolDecision: validation, atomic commit, replay and conflicts", (t) => {
  const env = makeEnv(t);
  const agent = env.store.agent(AGENT);
  const target = toolAt("$tool-1", { turnId: "$turn-1" });
  const valid = resolveApproveToolTarget({
    room: env.room,
    agentId: AGENT,
    tool: "Bash",
    messageId: target.id,
    target,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.tool, "Bash");
  const missingId = resolveApproveToolTarget({
    room: env.room,
    agentId: AGENT,
    tool: "Bash",
    messageId: "",
    target,
  });
  assert.equal(missingId.status, 400);
  assert.equal(missingId.code, "message_id_required");
  const blankId = resolveApproveToolTarget({
    room: env.room,
    agentId: AGENT,
    tool: "Bash",
    messageId: "   ",
    target,
  });
  assert.equal(blankId.code, "message_id_required");
  assert.equal(
    resolveApproveToolTarget({ room: env.room, agentId: AGENT, tool: "Bash", messageId: "a b", target }).code,
    "invalid_request",
  );
  assert.equal(
    resolveApproveToolTarget({
      room: env.room,
      agentId: AGENT,
      tool: "Bash",
      messageId: "x".repeat(201),
      target,
    }).code,
    "invalid_request",
  );
  assert.equal(
    resolveApproveToolTarget({
      room: env.room,
      agentId: AGENT,
      tool: "Bash",
      messageId: "$missing",
      target: null,
    }).code,
    "message_not_found",
  );
  assert.equal(
    resolveApproveToolTarget({
      room: env.room,
      agentId: AGENT,
      tool: "Bash",
      messageId: target.id,
      target: { ...target, intent: "ask_human" },
    }).code,
    "not_a_decision_card",
  );
  assert.equal(
    resolveApproveToolTarget({
      room: env.room,
      agentId: AGENT,
      tool: "Bash",
      messageId: target.id,
      target: { ...target, sender: OTHER },
    }).code,
    "not_a_decision_card",
  );
  assert.equal(
    resolveApproveToolTarget({
      room: env.room,
      agentId: AGENT,
      tool: "Bash",
      messageId: target.id,
      target: { ...target, threadId: "$root" },
    }).code,
    "not_a_decision_card",
  );
  assert.equal(
    resolveApproveToolTarget({
      room: env.room,
      agentId: AGENT,
      tool: "Write",
      messageId: target.id,
      target,
    }).code,
    "decision_target_mismatch",
  );
  const fallbackTarget = toolAt("$tool-fallback", { tool: null, text: "申请工具：Write（理由）" });
  const fallback = resolveApproveToolTarget({
    room: env.room,
    agentId: AGENT,
    tool: "Write",
    messageId: fallbackTarget.id,
    target: fallbackTarget,
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.tool, "Write");

  // Atomic commit: one store.save() writes answer + approvedTools + extraArgs + revision + runtimeSync.
  let saves = 0;
  const originalSave = env.store.save.bind(env.store);
  env.store.save = () => {
    saves += 1;
    return originalSave();
  };
  const approved = approveToolDecision({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    tool: "Bash",
    target,
    by: HUMAN,
    byKind: "admin",
    now: 3_000,
    extraArgs: ["--extra"],
    outboxId: "out_approve_1",
    writeAudit: env.writeAudit,
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.idempotent, false);
  assert.equal(saves, 1, "approve-tool commit is a single save");
  assert.deepEqual(approved.approvedTools, ["Bash"]);
  assert.equal(approved.runtimeRevision, 1);
  assert.deepEqual(agent.extraArgs, ["--extra"]);
  assert.equal(agent.runtimeRevision, 1);
  assert.deepEqual(approved.decision, {
    state: "answered",
    channel: "approve_tool",
    by: HUMAN,
    byKind: "admin",
    at: 3_000,
  });
  let answer = env.store.decisionAnswer(ROOM, target.id);
  assert.equal(answer.channel, "approve_tool");
  assert.equal(answer.replyMessageId, null);
  const runtimeEntry = env.store.decisionOutbox.runtimeSync.find((entry) => entry.id === "out_approve_1");
  assert.deepEqual(
    {
      agentId: runtimeEntry.agentId,
      minRevision: runtimeEntry.minRevision,
      reason: runtimeEntry.reason,
      tool: runtimeEntry.tool,
      roomId: runtimeEntry.roomId,
      messageId: runtimeEntry.messageId,
    },
    {
      agentId: AGENT,
      minRevision: 1,
      reason: "approve_tool",
      tool: "Bash",
      roomId: ROOM,
      messageId: target.id,
    },
  );
  const recordedAudits = env.audits.filter((entry) => entry.kind === "decision_answer_recorded");
  assert.equal(recordedAudits.length, 1);
  assert.equal(recordedAudits[0].channel, "approve_tool");

  // Invalidating after approve-tool -> 409 decision_answered, no invalidation.
  const invalidateAfter = invalidateAs(env, target);
  assert.equal(invalidateAfter.status, 409);
  assert.equal(invalidateAfter.code, "decision_answered");
  assert.equal(env.store.decisionInvalidation(ROOM, target.id), null);

  // Replay is pure: after revoke it does not resurrect the tool or add outbox entries.
  env.store.finalizeDecisionAnswer(ROOM, target.id, "$confirm-1");
  agent.approvedTools = [];
  env.store.save();
  const replay = approveToolDecision({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    tool: "Bash",
    target,
    by: HUMAN,
    byKind: "admin",
    now: 4_000,
    extraArgs: ["--extra"],
    outboxId: "out_approve_2",
    writeAudit: env.writeAudit,
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.eventId, "$confirm-1");
  assert.deepEqual(replay.approvedTools, []);
  assert.deepEqual(agent.approvedTools, []);
  assert.equal(env.store.decisionOutbox.runtimeSync.length, 1);
  assert.equal(env.audits.filter((entry) => entry.kind === "decision_answer_recorded").length, 1);
  assert.equal(env.store.decisionInvalidation(ROOM, target.id), null);

  // Answered through another channel -> 409 decision_answered.
  const replyAnswered = toolAt("$tool-reply-answered");
  reserveDecisionAnswer({
    store: env.store,
    roomId: ROOM,
    messageId: replyAnswered.id,
    actor: { id: HUMAN, byKind: "admin" },
    channel: "reply",
    at: 4_100,
  });
  const afterReply = approveToolDecision({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    tool: "Bash",
    target: replyAnswered,
    by: HUMAN,
    byKind: "admin",
    now: 4_200,
    extraArgs: [],
    writeAudit: env.writeAudit,
  });
  assert.equal(afterReply.status, 409);
  assert.equal(afterReply.code, "decision_answered");
  assert.deepEqual(agent.approvedTools, []);

  // Invalidated target -> 409 decision_invalidated, approval list unchanged.
  const invalidatedTarget = toolAt("$tool-invalidated");
  invalidateAs(env, invalidatedTarget);
  const afterInvalidation = approveToolDecision({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    tool: "Bash",
    target: invalidatedTarget,
    by: HUMAN,
    byKind: "admin",
    now: 4_300,
    extraArgs: [],
    writeAudit: env.writeAudit,
  });
  assert.equal(afterInvalidation.status, 409);
  assert.equal(afterInvalidation.code, "decision_invalidated");
  assert.deepEqual(agent.approvedTools, []);

  // Implicitly linked approval already decided -> 409 decision_answered.
  const implicitTarget = toolAt("$tool-implicit", { turnId: "$turn-implicit" });
  const implicitApproval = env.approvals.create({
    agentId: AGENT,
    roomId: ROOM,
    turnId: "$turn-implicit",
    tool: "Bash",
    risk: "high",
  });
  env.approvals.decide(implicitApproval.id, { action: "allow", by: HUMAN });
  const afterImplicitDecided = approveToolDecision({
    store: env.store,
    approvals: env.approvals,
    room: env.room,
    agent,
    tool: "Bash",
    target: implicitTarget,
    by: HUMAN,
    byKind: "admin",
    now: 4_400,
    extraArgs: [],
    writeAudit: env.writeAudit,
  });
  assert.equal(afterImplicitDecided.status, 409);
  assert.equal(afterImplicitDecided.code, "decision_answered");
  assert.deepEqual(agent.approvedTools, []);
});
