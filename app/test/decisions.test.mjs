import { test } from "node:test";
import assert from "node:assert/strict";
import * as decisionsModule from "../../web/src/lib/decisions.js";
import {
  DECISION_DISMISS_CHUNK_SIZE,
  TRAY_VISIBLE,
  chunkDecisionIds,
  classifyProseDecision,
  composeDecisionTray,
  decisionChoices,
  decisionState,
  decisionWaitLabel,
  dismissDecisionChunks,
  extractDecisionOptions,
  filterPendingDecisions,
  isDecisionTerminal,
  looksLikeDecision,
  proseDecisionVerdict,
} from "../../web/src/lib/decisions.js";

test("T-F1 existing prose decisions still behave", () => {
  assert.equal(looksLikeDecision("请 @erin 确认两点：范围是否指桌面端或内容缩放；目标分辨率是多少。"), true);
  assert.equal(looksLikeDecision("如果实际指图片缩放，请 @erin 纠正。"), true);
  assert.equal(looksLikeDecision("已完成，现状如下：两个测试都通过了。"), false);
  assert.deepEqual(decisionChoices("请 @erin 确认两点：范围是否指桌面端或内容缩放。"), []);
  assert.deepEqual(decisionChoices("需要你批准我执行这个命令。"), [
    { key: "允许", text: "允许" },
    { key: "不允许", text: "不允许" },
  ]);
  assert.deepEqual(extractDecisionOptions("A. 桌面端\nB. 内容缩放"), [
    { key: "A", text: "桌面端" },
    { key: "B", text: "内容缩放" },
  ]);
});

test("T-F2 descriptive mentions of a human do not create decision cards", () => {
  for (const text of [
    "风险：待 @Admin 确认是否修复",
    "合并与重启由 @Admin 决定",
    "等 @Admin 确认后",
    "需 @Admin 确认",
    "（待 @Admin 确认，见文末）",
  ]) {
    const result = classifyProseDecision(text);
    assert.equal(result.kind, "descriptive", text);
    assert.equal(looksLikeDecision(text), false, text);
  }
});

test("T-F3 status/completion openers are status even with ask-like endings", () => {
  for (const text of [
    "执行完毕：所有检查通过。",
    "现状（只读核对）：暂无新增问题。",
    "进度：单测已通过。",
    "已收到并确认执行，正文夹带待 @Admin 拍板。",
    "DONE: 已完成并推送\n正文里是否需要你确认是否合并？",
    "已完成。需要你确认是否合并。",
    "BLOCK: 需要你批准后继续",
  ]) {
    const result = classifyProseDecision(text);
    assert.equal(result.kind, "status", text);
    assert.equal(looksLikeDecision(text), false, text);
  }
});

test("T-F4 strong requests ask and past-tense allow does not", () => {
  for (const text of ["需要你决定 A/B", "请给一句：X / Y", "是否允许我重启服务", "please approve"]) {
    assert.equal(classifyProseDecision(text).kind, "ask", text);
    assert.equal(looksLikeDecision(text), true, text);
  }
  assert.notEqual(classifyProseDecision("已允许我执行这个命令。").kind, "ask");
  assert.equal(looksLikeDecision("已允许我执行这个命令。"), false);
});

test("T-F5 addressed asks are ask while descriptive prefixes stay descriptive", () => {
  assert.equal(classifyProseDecision("请 @Admin 确认是否合并").kind, "ask");
  assert.equal(classifyProseDecision("@Admin 请确认是否合并").kind, "ask");
  const descriptive = classifyProseDecision("待 @Admin 确认是否合并");
  assert.equal(descriptive.kind, "descriptive");
  assert.equal(descriptive.matched.includes("@Admin"), true);
});

// R-DECISION-FP-01: synthetic sanitized fixture modeled on the historical
// status post (PR #20 era) that still triggered an allow/disallow prose card.
// No local paths, real room ids or private conversation data are included.
const FP01_STATUS_FIXTURE = [
  "已接手并核对现场：",
  "- 已完成：检查项 A / B",
  "- 待本人确认：检查项 C",
  "- 风险（待 @Admin 决定）：请 @Admin 决定是否修复后续项",
].join("\n");

test("T-FP01 status/plan narrative mentions do not create prose decision cards", () => {
  const samples = [
    FP01_STATUS_FIXTURE,
    "风险（待 @Admin 决定）\n请 @Admin 决定是否修复后续项",
    "@Admin\n风险（待 @Admin 决定）\n请 @Admin 决定是否修复后续项",
    "风险（待 @Admin 决定）/ 请 @Admin 决定是否修复后续项",
    "风险（待 @Admin 决定）：请 @Admin 决定是否修复后续项",
    "风险（待 admin 决定）/请 admin 决定是否修复后续项",
    "待确认事项尚未清零，请 @Admin 决定是否上线",
    "待确认事项还未处理完毕，请 @Admin 决定是否上线",
    "待确认事项未完成，请 @Admin 决定是否上线",
    "待确认事项仍待确认，请 @Admin 决定是否上线",
    "风险待 @Admin 决定，已到最后阶段，请 @Admin 决定是否修复后续项",
    "风险待 @Admin 决定，已记录但尚未处理，请 @Admin 决定是否修复后续项",
    "待 @Admin 决定，已收到部分回复，请 @Admin 决定是否继续",
    "待确认事项已部分完成，请 @Admin 决定是否上线",
    "待确认事项已完成部分检查，请 @Admin 决定是否上线",
    "计划：\n- 已核对\n- 待本人确认\n- 风险（待 @Admin 决定）/ 请 @Admin 决定是否修复后续项",
    "计划：\n1. 已核对现状\n2. 风险（待 @Admin 决定）\n3. 暂不合并，请 @Admin 决定是否修复",
    "当前处理：\n- 风险（待 @Admin 决定）/ 请 @Admin 决定是否修复后续项",
  ];
  for (const text of samples) {
    const result = classifyProseDecision(text);
    assert.notEqual(result.kind, "ask", text);
    assert.equal(looksLikeDecision(text), false, text);
    assert.equal(
      proseDecisionVerdict(
        { text, mentions: ["@Admin:localhost"] },
        { humanId: "@Admin:localhost", agentIds: ["@rsi-lead:localhost"] },
      ).show,
      false,
      text,
    );
  }
});

test("T-FP01 direct requests to humans still ask after the narrative filter", () => {
  for (const text of [
    "请 @Admin 决定是否修复这个缺陷",
    "请 @Admin 确认是否合并",
    "@Admin 请确认是否合并",
    "更新：请 @Admin 决定是否合并",
    "风险：数据库可能损坏，需要你决定 A/B",
    "风险项已经解除，需要你决定是否继续 A/B",
    "待确认事项已全部解决。\n请 @Admin 决定是否上线",
    "需要确认已经完成。\n请 @Admin 决定是否合并",
    "风险已经决定不继续。\n请 @Admin 确认是否恢复",
    "待确认事项已全部解决，请 @Admin 决定是否上线",
    "待确认事项已清零，请 @Admin 决定是否上线",
    "待确认事项已处理完毕，请 @Admin 决定是否上线",
    "待确认事项已处理完，请 @Admin 决定是否上线",
    "待确认事项已经清零，请 @Admin 决定是否上线",
    "待确认事项已办结，请 @Admin 决定是否上线",
    "需要确认已经完成，请 @Admin 决定是否合并",
    "风险：是否允许我执行修复",
    "如果实际指图片缩放，请 @erin 纠正。",
    "请 @Admin 确认是否采用以下方案：\nA. 方案一\nB. 方案二",
    "需要你批准我执行这个命令。",
    "需要你决定 A/B",
  ]) {
    assert.equal(classifyProseDecision(text).kind, "ask", text);
    assert.equal(looksLikeDecision(text), true, text);
    assert.equal(
      proseDecisionVerdict(
        { text, mentions: ["@Admin:localhost"] },
        { humanId: "@Admin:localhost", agentIds: ["@rsi-lead:localhost"] },
      ).show,
      true,
      text,
    );
  }
});

test("T-F6 mention gate reports to-agent and reply-to-agent", () => {
  const humanId = "@admin:localhost";
  const agentIds = ["@rsi-lead:localhost", "@rsi-coder:localhost"];
  const leading = proseDecisionVerdict(
    {
      text: "@rsi-lead @rsi-coder 请确认这些改动",
      mentions: ["@admin:localhost", "@rsi-lead:localhost", "@rsi-coder:localhost"],
    },
    { humanId, agentIds },
  );
  assert.deepEqual(leading, { show: false, reason: "to-agent" });

  const addressedAgent = proseDecisionVerdict(
    { text: "请 @rsi-coder 确认这些改动", mentions: ["@rsi-coder:localhost", "@admin:localhost"] },
    { humanId, agentIds },
  );
  assert.deepEqual(addressedAgent, { show: false, reason: "to-agent" });

  const replyToAgent = proseDecisionVerdict(
    { text: "请确认是否合并", replyTo: "$agent-message" },
    { humanId, agentIds, replyParentSender: "@rsi-lead:localhost" },
  );
  assert.deepEqual(replyToAgent, { show: false, reason: "reply-to-agent" });

  const toHuman = proseDecisionVerdict(
    { text: "请 @erin 确认两点：范围与分辨率", mentions: ["@erin:localhost"] },
    { humanId, agentIds },
  );
  assert.deepEqual(toHuman, { show: true, reason: "ask" });

  const humanLeading = proseDecisionVerdict(
    { text: "@Admin 请确认是否合并", mentions: ["@admin:localhost"] },
    { humanId, agentIds },
  );
  assert.deepEqual(humanLeading, { show: true, reason: "ask" });
});

test("T-F7 fenced code blocks and quote lines are stripped before matching", () => {
  const text = "报告如下：\n```md\n请 @Admin 确认\n```\n> 请 @Admin 确认\n> 是否允许重启";
  const result = classifyProseDecision(text);
  assert.equal(result.kind, "none");
  assert.deepEqual(proseDecisionVerdict({ text }, { humanId: "@admin:localhost", agentIds: [] }), {
    show: false,
    reason: "none",
  });
});

test("T-DI-01 TTL is removed: old pending cards stay active and dismissable", () => {
  assert.equal("DECISION_TTL_MS" in decisionsModule, false);
  const now = Date.parse("2026-12-19T10:00:00.000Z");
  const cards = [
    { kind: "prose", message: { id: "$old-prose", createdAt: now - 2 * 60 * 60_000 } },
    { kind: "ask_human", message: { id: "$old-ask", createdAt: now - 25 * 60 * 60_000 } },
    { kind: "tool", message: { id: "$old-tool", createdAt: now - 30 * 24 * 60 * 60_000 } },
  ];
  const tray = composeDecisionTray(cards, { now });
  assert.deepEqual(
    tray.active.map((card) => card.message.id),
    ["$old-prose", "$old-ask", "$old-tool"],
  );
  assert.deepEqual(tray.dismissIds, ["$old-prose", "$old-ask", "$old-tool"]);
  assert.equal("expired" in tray, false);
  assert.equal("expiredCount" in tray, false);
  assert.equal(tray.hiddenTotal, 0);
});

test("T-DI-02 neutral wait label never affects tray counts", () => {
  const now = Date.parse("2026-12-19T10:00:00.000Z");
  assert.equal(decisionWaitLabel(now - 59 * 60_000, now), "");
  assert.equal(decisionWaitLabel(now - 60 * 60_000, now), "已等待 1 小时");
  assert.equal(decisionWaitLabel(now - 5 * 60 * 60_000, now), "已等待 5 小时");
  assert.equal(decisionWaitLabel(now - 47 * 60 * 60_000, now), "已等待 47 小时");
  assert.equal(decisionWaitLabel(now - 48 * 60 * 60_000, now), "已等待 2 天");
  assert.equal(decisionWaitLabel(0, now), "");
  const cards = [
    { kind: "ask_human", message: { id: "$old", createdAt: now - 72 * 60 * 60_000 } },
    { kind: "prose", message: { id: "$new", createdAt: now - 10_000 } },
  ];
  const tray = composeDecisionTray(cards, { now });
  assert.equal(tray.active.length, 2);
  assert.equal(tray.visibleActive.length, 2);
});

test("T-F9 tray visible limit, folding counts and dismiss ids", () => {
  assert.equal(TRAY_VISIBLE, 3);
  const now = Date.parse("2026-12-19T10:00:00.000Z");
  const activeCards = Array.from({ length: 7 }, (_, index) => ({
    kind: "prose",
    message: { id: `a${index}`, createdAt: now - index * 1_000 },
  }));
  const tray = composeDecisionTray(activeCards);
  assert.equal(tray.active.length, 7);
  assert.deepEqual(
    tray.visibleActive.map((card) => card.message.id),
    ["a0", "a1", "a2"],
  );
  assert.equal(tray.hiddenActiveCount, 4);
  assert.equal(tray.hiddenTotal, 4);
  assert.deepEqual(tray.dismissIds, ["a0", "a1", "a2", "a3", "a4", "a5", "a6"]);
});

test("T-DI-17 terminal messages are filtered from pending cards and legacy fallback stays", () => {
  const now = Date.parse("2026-12-19T10:00:00.000Z");
  assert.deepEqual(decisionState({ decision: { state: "invalidated", basis: "resolved" } }), {
    state: "invalidated",
    basis: "resolved",
  });
  assert.equal(decisionState({}), null);
  assert.equal(isDecisionTerminal({ decision: { state: "answered" } }), true);
  assert.equal(isDecisionTerminal({}), false);

  const messages = [
    {
      id: "$ask-invalidated",
      sender: "@a:localhost",
      intent: "ask_human",
      text: "是否允许重启？",
      createdAt: now,
      decision: { state: "invalidated", basis: "resolved", reason: "done", by: "@a:localhost" },
    },
    {
      id: "$ask-answered",
      sender: "@a:localhost",
      intent: "ask_human",
      text: "是否允许重启？",
      createdAt: now,
      decision: { state: "answered", channel: "reply", by: "@admin:localhost" },
    },
    {
      id: "$ask-pending",
      sender: "@a:localhost",
      intent: "ask_human",
      text: "是否允许重启？",
      createdAt: now,
    },
    {
      id: "$ask-open",
      sender: "@a:localhost",
      intent: "ask_human",
      text: "是否允许重启？",
      createdAt: now - 1000,
    },
    {
      id: "$ask-dismissed",
      sender: "@a:localhost",
      intent: "ask_human",
      text: "是否允许重启？",
      createdAt: now,
    },
    {
      id: "$ask-legacy",
      sender: "@a:localhost",
      intent: "ask_human",
      text: "是否允许重启？",
      createdAt: now,
    },
    { id: "$reply-legacy", sender: "@admin:localhost", replyTo: "$ask-legacy", text: "允许", createdAt: now },
    { id: "$ask-reply", sender: "@admin:localhost", replyTo: "$ask-pending", text: "允许", createdAt: now },
    {
      id: "$tool-approved",
      sender: "@a:localhost",
      intent: "tool_request",
      tool: "Bash",
      text: "申请工具：Bash",
      createdAt: now,
    },
    {
      id: "$tool-full",
      sender: "@full:localhost",
      intent: "tool_request",
      tool: "Bash",
      text: "申请工具：Bash",
      createdAt: now,
    },
    {
      id: "$tool-pending",
      sender: "@a:localhost",
      intent: "tool_request",
      tool: "Write",
      text: "申请工具：Write",
      createdAt: now,
    },
    { id: "$room", sender: "@a:localhost", intent: "room_request", text: "创建私聊", createdAt: now },
    { id: "$self", sender: "@admin:localhost", intent: "ask_human", text: "mine", createdAt: now },
  ];
  const agentsById = new Map([
    ["@a:localhost", { toolsMode: "template", approvedTools: ["Bash"] }],
    ["@full:localhost", { toolsMode: "full", approvedTools: [] }],
  ]);
  const pending = filterPendingDecisions(messages, {
    humanId: "@admin:localhost",
    agentsById,
    agentIds: ["@a:localhost", "@full:localhost"],
    messageById: new Map(messages.map((message) => [message.id, message])),
    dismissedDecisions: ["$ask-dismissed"],
  });
  assert.deepEqual(
    pending.map((card) => [card.kind, card.message.id]),
    [
      ["ask_human", "$ask-open"],
      ["tool", "$tool-pending"],
    ],
  );
});

test("F3 dismiss-all chunks ids at 200 and stops on the first failed chunk", async () => {
  assert.equal(DECISION_DISMISS_CHUNK_SIZE, 200);
  assert.deepEqual(chunkDecisionIds([]), []);
  assert.deepEqual(
    chunkDecisionIds(["$a"]).map((chunk) => chunk.length),
    [1],
  );
  assert.deepEqual(
    chunkDecisionIds(Array.from({ length: 200 }, (_, index) => `$m${index}`)).map((chunk) => chunk.length),
    [200],
  );
  const ids = Array.from({ length: 401 }, (_, index) => `$m${index}`);
  const chunks = chunkDecisionIds(ids);
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [200, 200, 1],
  );
  assert.deepEqual(chunks.flat(), ids);
  const ids601 = Array.from({ length: 601 }, (_, index) => `$m${index}`);
  assert.deepEqual(
    chunkDecisionIds(ids601).map((chunk) => chunk.length),
    [200, 200, 200, 1],
  );

  const calls = [];
  const success = await dismissDecisionChunks(ids, async (chunk) => {
    calls.push(chunk.length);
    return true;
  });
  assert.deepEqual(success, { ok: true, completed: 3, total: 3 });
  assert.deepEqual(calls, [200, 200, 1]);

  const failedCalls = [];
  const stopped = await dismissDecisionChunks(ids, async (chunk) => {
    failedCalls.push(chunk.length);
    return failedCalls.length !== 2;
  });
  assert.deepEqual(stopped, { ok: false, completed: 1, total: 3 });
  assert.deepEqual(failedCalls, [200, 200], "must not submit chunks after the first failure");

  const thrown = await dismissDecisionChunks(
    ["$a", "$b"],
    async (chunk) => {
      if (chunk[0] === "$b") throw new Error("network down");
      return true;
    },
    { chunkSize: 1 },
  );
  assert.deepEqual(thrown, { ok: false, completed: 1, total: 2 });
});

test("T-F10 tray ordering is newest-first with id tiebreak", () => {
  const now = Date.parse("2026-12-19T10:00:00.000Z");
  const sameTime = now - 1_000;
  const cards = [
    { kind: "prose", message: { id: "$b", createdAt: sameTime } },
    { kind: "prose", message: { id: "$a", createdAt: sameTime } },
    { kind: "prose", message: { id: "$c", createdAt: sameTime } },
    { kind: "prose", message: { id: "$new", createdAt: now - 10 } },
  ];
  const tray = composeDecisionTray(cards);
  assert.deepEqual(
    tray.active.map((card) => card.message.id),
    ["$new", "$a", "$b", "$c"],
  );
  assert.deepEqual(tray.dismissIds, ["$new", "$a", "$b", "$c"]);
  assert.equal(tray.hiddenTotal, 1);
  assert.equal(tray.hiddenActiveCount, 1);
});
