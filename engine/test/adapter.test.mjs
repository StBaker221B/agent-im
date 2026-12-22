import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAgentPrompt,
  parseReply,
  parseReplyAll,
  parseReplyAllDetailed,
  toolResultText,
} from "../src/claude-adapter.mjs";

test("toolResultText extracts displayable tool output", () => {
  assert.equal(toolResultText("hello"), "hello");
  assert.equal(
    toolResultText([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]),
    "first\nsecond",
  );
  assert.equal(toolResultText({ text: "object text" }), "object text");
  assert.equal(toolResultText(null), "");
});

test("parseReply turns a trailing DECISION line into ask_human options", () => {
  assert.deepEqual(parseReply("现状：A 和 B 都可行。\n请确认范围。\nDECISION: 选哪个方案？ | A | B"), {
    type: "message",
    text: "现状：A 和 B 都可行。\n请确认范围。",
    intent: "ask_human",
    question: "选哪个方案？",
    options: ["A", "B"],
  });
});

test("line-leading markers win over a trailing DECISION line", () => {
  const task = parseReply("TASK: 干活 | | parent=task-a\nDECISION: 确认吗？ | 是 | 否");
  assert.equal(task.type, "task");
  assert.equal(task.title, "干活");
  assert.equal(task.parentId, "task-a");

  assert.equal(parseReply("ASSIGN: @coder 修 bug\nDECISION: 确认吗？ | 是").type, "assign");

  // Prose reports keep the DECISION -> ask_human behaviour.
  const report = parseReply("现状正常。\n请确认。\nDECISION: 继续吗？ | 是 | 否");
  assert.equal(report.type, "message");
  assert.equal(report.intent, "ask_human");
  assert.equal(report.question, "继续吗？");
});

test("parseReply recognizes PASS / ASK_HUMAN / REQUEST_TOOL / DONE", () => {
  assert.deepEqual(parseReply("PASS"), { type: "pass" });
  assert.deepEqual(parseReply("ASK_HUMAN: 需要人决定"), { type: "ask_human", question: "需要人决定" });
  assert.deepEqual(parseReply("ASK_HUMAN: 选哪个？ | A | B"), {
    type: "ask_human",
    question: "选哪个？",
    options: ["A", "B"],
  });
  assert.deepEqual(parseReply("REQUEST_TOOL: Write 需要保存文件"), {
    type: "tool_request",
    tool: "Write",
    reason: "需要保存文件",
  });
  assert.deepEqual(parseReply("TASK: 每周对账"), {
    type: "task",
    title: "每周对账",
    dueAt: null,
    parentId: null,
    acceptance: null,
    kind: "work",
  });
  assert.deepEqual(parseReply("TASK: 检查 fixture | 2026-11-28T20:10:00+08:00"), {
    type: "task",
    title: "检查 fixture",
    dueAt: "2026-11-28T20:10:00+08:00",
    parentId: null,
    acceptance: null,
    kind: "work",
  });
  assert.deepEqual(parseReply("BLOCK: 缺少权限"), { type: "block", reason: "缺少权限" });
  assert.deepEqual(parseReply("FAIL: 测试仍失败"), { type: "fail", reason: "测试仍失败" });
  assert.deepEqual(parseReply("REQUEST_ROOM: dm @researcher 私下确认"), {
    type: "room_request",
    body: "dm @researcher 私下确认",
    roomKind: "dm",
    roomName: "",
  });
  assert.deepEqual(parseReply("INVITE: @claude-dev 需要 C++ 专家"), {
    type: "invite",
    body: "@claude-dev 需要 C++ 专家",
  });
  assert.deepEqual(parseReply("ASSIGN: @pilot-coder 交 fixture | 2026-11-28T20:10:00+08:00"), {
    type: "assign",
    body: "@pilot-coder 交 fixture | 2026-11-28T20:10:00+08:00",
  });
  assert.deepEqual(parseReply("REACT: $event1 👍"), {
    type: "reaction",
    messageId: "$event1",
    key: "👍",
  });
  assert.deepEqual(parseReply("ARTIFACT: pr https://example/pr/1 | 合入 PR"), {
    type: "artifact",
    kind: "pr",
    ref: "https://example/pr/1",
    title: "合入 PR",
  });
  assert.deepEqual(parseReply("DONE: 已完成"), { type: "done", reason: "已完成" });
  assert.deepEqual(parseReply('DSML calls <invoke name="Read">'), {
    type: "tool_request",
    tool: "Read",
    reason: "模型尝试调用不可用工具",
  });
  assert.deepEqual(parseReply("普通回复"), { type: "message", text: "普通回复" });
});

test("parseReply recognizes line-leading CLAIM/RELEASE task markers", () => {
  assert.deepEqual(parseReply("CLAIM: task-a"), { type: "claim", taskId: "task-a" });
  assert.deepEqual(parseReply("  claim:   task-b  "), { type: "claim", taskId: "task-b" });
  assert.deepEqual(parseReply("RELEASE: task-a"), { type: "release", taskId: "task-a" });
  // Only the first line is read; a following marker never lands in the id.
  assert.deepEqual(parseReply("CLAIM: task-a\nDONE: 已完成"), {
    type: "claim",
    taskId: "task-a",
  });
  assert.deepEqual(parseReply("RELEASE: task-a\r\nBLOCK: 原因"), {
    type: "release",
    taskId: "task-a",
  });
  // Trailing prose on the marker line is ignored, not folded into the id.
  assert.deepEqual(parseReply("CLAIM: task-a 现在开始"), { type: "claim", taskId: "task-a" });
  assert.deepEqual(parseReply("RELEASE: task-a 做完了"), { type: "release", taskId: "task-a" });
  // Empty ids still surface so the gateway can reject them without a callback.
  assert.deepEqual(parseReply("CLAIM:"), { type: "claim", taskId: "" });
  assert.deepEqual(parseReply("RELEASE:   \nDONE: x"), { type: "release", taskId: "" });
  // Not line-leading stays an ordinary message; line-leading after prose works.
  assert.equal(parseReply("请 CLAIM: task-a").type, "message");
  assert.deepEqual(parseReply("好的\nCLAIM: task-a"), { type: "claim", taskId: "task-a" });
  assert.deepEqual(parseReply("好的\nRELEASE: task-a"), { type: "release", taskId: "task-a" });
  // The id length is capped like the ledger.
  assert.equal(parseReply(`CLAIM: ${"x".repeat(300)}`).taskId.length, 200);
});

test("line-leading markers are recognized after prose and blank lines", () => {
  const task = parseReply("先汇报一下。\n\nTASK: 干活 | | parent=task-a | acceptance=全绿");
  assert.equal(task.type, "task");
  assert.equal(task.title, "干活");
  assert.equal(task.parentId, "task-a");
  assert.equal(task.acceptance, "全绿");
  // Prose after the marker line is not part of the marker body.
  assert.deepEqual(parseReply("DONE: 完成\n后面是说明"), { type: "done", reason: "完成" });
  // A marker inside a prose line is ignored.
  assert.equal(parseReply("请 TASK: 不是标记").type, "message");
});

test("parseReplyAll returns multiple line-leading actions in order", () => {
  const actions = parseReplyAll("前言\nTASK: a\n中间说明\nTASK: b | | parent=p\ndone: fin");
  assert.deepEqual(
    actions.map((action) => action.type),
    ["task", "task", "done"],
  );
  assert.equal(actions[0].title, "a");
  assert.equal(actions[1].parentId, "p");
  assert.equal(actions[2].reason, "fin");
  const many = parseReplyAll(Array.from({ length: 8 }, (_, index) => `TASK: t${index}`).join("\n"));
  assert.equal(many.length, 8);
  assert.deepEqual(parseReplyAll("普通回复"), [{ type: "message", text: "普通回复" }]);
  assert.equal(parseReplyAll("现状\nDECISION: 继续？ | 是 | 否")[0].intent, "ask_human");
  assert.equal(parseReplyAll("请 TASK: x")[0].type, "message");
});

test("markers in fences, quotes, and headings are ignored", () => {
  assert.equal(parseReply("```\nTASK: 代码块\n```").type, "message");
  assert.equal(parseReply("> TASK: 引用").type, "message");
  assert.equal(parseReply("# DONE: 标题").type, "message");
  const mixed = parseReply("说明\n```\nTASK: 假的\n```\nTASK: 真的");
  assert.equal(mixed.type, "task");
  assert.equal(mixed.title, "真的");
  // A fenced DECISION line is not a last-line decision.
  assert.equal(parseReply("报告\n```\nDECISION: 假的 | 是\n```").type, "message");
});

test("parseReplyAllDetailed reports truncation and preserves a trailing DECISION", () => {
  const lines = Array.from({ length: 8 }, (_, index) => `TASK: t${index}`).join("\n");
  const all = parseReplyAllDetailed(lines);
  assert.equal(all.actions.length, 8);
  assert.equal(all.dropped, 0);
  const detailed = parseReplyAllDetailed(lines, { limit: 5 });
  assert.equal(detailed.actions.length, 5);
  assert.equal(detailed.dropped, 3);

  const mixed = parseReplyAllDetailed("TASK: 干活\nDECISION: 继续吗？ | 是 | 否");
  assert.deepEqual(
    mixed.actions.map((action) => action.type),
    ["task", "ask_human"],
  );
  assert.equal(mixed.actions[1].decision, true);
  assert.deepEqual(mixed.actions[1].options, ["是", "否"]);
  assert.equal(mixed.dropped, 0);

  const explicitAsk = parseReplyAllDetailed("TASK: a\nASK_HUMAN: 问？ | 是\nDECISION: 另一个？ | 否");
  assert.equal(explicitAsk.actions.filter((action) => action.type === "ask_human").length, 1);
});

test("parseReply parses TASK graph segments without breaking the old grammar", () => {
  assert.deepEqual(
    parseReply("TASK: 检查 fixture || parent=task-a | acceptance=must pass tests | kind=verify"),
    {
      type: "task",
      title: "检查 fixture",
      dueAt: null,
      parentId: "task-a",
      acceptance: "must pass tests",
      kind: "verify",
    },
  );
  // Key=value segments may come first and due= may come later (DSH order).
  assert.deepEqual(
    parseReply("TASK: 巡检 | parent=task-a | acceptance=集成测试全绿 | due=2026-11-28T20:10:00+08:00"),
    {
      type: "task",
      title: "巡检",
      dueAt: "2026-11-28T20:10:00+08:00",
      parentId: "task-a",
      acceptance: "集成测试全绿",
      kind: "work",
    },
  );
  // task is an alias for work; group is derived by decomposition, not declared.
  assert.equal(parseReply("TASK: 别名 | | kind=task").kind, "work");
  assert.equal(parseReply("TASK: 分组 | | kind=group").kind, "work");
  // Unknown keys and keyless segments are ignored.
  assert.deepEqual(parseReply("TASK: 例行巡检 | | owner=someone | priority=high"), {
    type: "task",
    title: "例行巡检",
    dueAt: null,
    parentId: null,
    acceptance: null,
    kind: "work",
  });
  // Invalid kind falls back to work; keys are case-insensitive.
  assert.equal(parseReply("TASK: 低优先级 | | kind=urgent").kind, "work");
  const mixedCase = parseReply("TASK: 大小写 | | Kind=Verify | Parent=task-b");
  assert.equal(mixedCase.kind, "verify");
  assert.equal(mixedCase.parentId, "task-b");
  // Empty values are treated as absent.
  const empty = parseReply("TASK: 空值 | | parent= | acceptance=");
  assert.equal(empty.parentId, null);
  assert.equal(empty.acceptance, null);
  // Acceptance is capped at 2000 characters.
  const long = parseReply(`TASK: 长验收 | | acceptance=${"x".repeat(2100)}`);
  assert.equal(long.acceptance.length, 2000);
});

test("TASK marker parses only its first line", () => {
  const multi = parseReply("TASK: 标题\nDONE: 已完成");
  assert.equal(multi.type, "task");
  assert.equal(multi.title, "标题");
  assert.equal(multi.dueAt, null);
  assert.equal(parseReply("TASK: 标题\r\nBLOCK: 原因").title, "标题");
  // DONE after a TASK line is not a marker of its own when the model sends
  // both lines in one message; TASK wins and DONE is dropped.
  assert.equal(parseReply("TASK: 标题\nDONE: 已完成").type, "task");
});

test("TASK ignores =prefixed due typos and documents unescapable |", () => {
  // A segment starting with "=" is a typo, not a positional due time.
  assert.equal(parseReply("TASK: 标题 | =stray").dueAt, null);
  assert.equal(
    parseReply("TASK: 标题 | 2026-11-28T20:10:00+08:00 | =stray").dueAt,
    "2026-11-28T20:10:00+08:00",
  );
  assert.equal(
    parseReply("TASK: 标题 | =stray | due=2026-11-28T20:10:00+08:00").dueAt,
    "2026-11-28T20:10:00+08:00",
  );

  // "|" is the separator and cannot be escaped; this is the documented
  // truncation behavior, not a parser bug.
  const truncated = parseReply("TASK: 标题 | | acceptance=artifacts a|b");
  assert.equal(truncated.title, "标题");
  assert.equal(truncated.acceptance, "artifacts a");

  const prompt = buildAgentPrompt(envelopeFixture());
  assert.match(prompt, /cannot be escaped/);
  assert.match(prompt, /single line/);
});

test("TASK with an empty title stays a task action for the gateway to reject", () => {
  for (const text of ["TASK:", "TASK:   ", "TASK: | 2026-11-28T20:10:00+08:00"]) {
    assert.deepEqual(parseReply(text), {
      type: "task",
      title: "",
      dueAt: text.includes("2026") ? "2026-11-28T20:10:00+08:00" : null,
      parentId: null,
      acceptance: null,
      kind: "work",
    });
  }
});

test("buildAgentPrompt includes timestamps, room, sender, attention, and markers", () => {
  const prompt = buildAgentPrompt({
    message: {
      roomId: "r1",
      threadId: "t1",
      sender: "human",
      senderKind: "human",
      mentions: ["claude-dev"],
      text: "hello",
      createdAt: Date.parse("2026-11-17T08:11:00+08:00"),
    },
    recentMessages: [{ sender: "human", text: "hello", createdAt: Date.parse("2026-11-17T08:11:00+08:00") }],
    attention: "direct_mention",
  });
  assert.match(prompt, /Current time:/);
  assert.match(prompt, /Room r1, thread t1/);
  assert.match(prompt, /2026[/-]11[/-]17/);
  assert.match(prompt, /from human \(human\) at /);
  assert.match(prompt, /direct_mention/);
  assert.match(prompt, /PASS/);
  assert.match(prompt, /ASK_HUMAN/);
  assert.match(prompt, /DONE/);
  assert.match(prompt, /REQUEST_ROOM/);
  assert.match(prompt, /creates it automatically/);
  assert.match(prompt, /INVITE:/);
  assert.match(prompt, /ASSIGN:/);
  assert.match(prompt, /CLAIM: <taskId>/);
  assert.match(prompt, /RELEASE: <taskId>/);
  assert.match(prompt, /parent=<optional task id>/);
  assert.match(prompt, /due=<ISO>/);
  assert.match(prompt, /kind=work\|verify/);
  assert.match(prompt, /must start its own line/);
  assert.match(prompt, /Action-marker replies run only the markers/);
  assert.match(prompt, /surrounding prose is NOT posted/);
  assert.doesNotMatch(prompt, /never create rooms/i);
  assert.doesNotMatch(prompt, /never write @system/, "ordinary prompts omit the internal-system hint");
});

test("buildAgentPrompt lists unanswered human direct mentions and asks for each", () => {
  const prompt = buildAgentPrompt({
    message: {
      roomId: "r1",
      threadId: "t1",
      sender: "human",
      senderKind: "human",
      mentions: ["claude-dev"],
      text: "third question",
      createdAt: Date.parse("2026-11-17T08:13:00+08:00"),
    },
    recentMessages: [],
    attention: "direct_mention",
    pendingDirectMentions: [
      {
        id: "$q2",
        sender: "human",
        createdAt: Date.parse("2026-11-17T08:12:00+08:00"),
        text: "second question",
      },
      {
        id: "$q3",
        sender: "human",
        createdAt: Date.parse("2026-11-17T08:13:00+08:00"),
        text: "third question",
      },
    ],
  });
  assert.match(prompt, /Unanswered direct @ mentions from humans/);
  assert.match(prompt, /do not answer only the newest/);
  assert.match(prompt, /\[\$q2\].*second question/);
  assert.match(prompt, /\[\$q3\].*third question/);
});

test("buildAgentPrompt warns that the internal system sender is not a room member", () => {
  const selfCheckPrompt = buildAgentPrompt({
    message: {
      roomId: "r1",
      threadId: "t1",
      sender: "system",
      senderKind: "system",
      mentions: ["claude-dev"],
      text: "[自检] 1 条未读消息",
      intent: "self_check",
      createdAt: Date.parse("2026-11-17T08:11:00+08:00"),
    },
    recentMessages: [
      {
        sender: "system",
        senderKind: "system",
        text: "[自检] 1 条未读消息",
        createdAt: Date.parse("2026-11-17T08:11:00+08:00"),
      },
    ],
    attention: "direct_mention",
  });
  assert.match(selfCheckPrompt, /never write @system/);
  // A normal newest message whose recent history still carries an internal
  // self-check prompt also gets the hint.
  const mixedPrompt = buildAgentPrompt({
    ...envelopeFixture(),
    recentMessages: [
      {
        sender: "system",
        senderKind: "system",
        text: "[自检] 旧提示",
        createdAt: Date.parse("2026-11-17T08:10:00+08:00"),
      },
      {
        sender: "human",
        senderKind: "human",
        text: "hello",
        createdAt: Date.parse("2026-11-17T08:11:00+08:00"),
      },
    ],
  });
  assert.match(mixedPrompt, /never write @system/);
});

function envelopeFixture() {
  return {
    message: {
      roomId: "r1",
      threadId: "t1",
      sender: "human",
      senderKind: "human",
      mentions: ["claude-dev"],
      text: "hello",
      createdAt: Date.parse("2026-11-17T08:11:00+08:00"),
    },
    recentMessages: [{ sender: "human", text: "hello", createdAt: Date.parse("2026-11-17T08:11:00+08:00") }],
    attention: "direct_mention",
  };
}

test("buildAgentPrompt adds a Room snapshot when roomContext is present", () => {
  const prompt = buildAgentPrompt({
    ...envelopeFixture(),
    roomContext: {
      room: {
        id: "r1",
        name: "研发群",
        kind: "group",
        visibility: "private",
        owner: "@human:hs",
        leader: null,
        topic: "主线",
        memberCount: 2,
      },
      self: {
        id: "@claude-dev:hs",
        displayName: "小码",
        role: "coder",
        templateId: "coder",
        status: "active",
        hostId: "local",
        isMember: true,
      },
      members: [
        { id: "@human:hs", displayName: "张三", localpart: "human", kind: "human", role: null, status: null },
        {
          id: "@claude-dev:hs",
          displayName: "小码",
          localpart: "claude-dev",
          kind: "agent",
          role: "coder",
          status: "active",
        },
      ],
      membershipChanges: [{ action: "join", id: "@new:hs", name: "新同学", at: "2026-11-25T11:00:00.000Z" }],
      truncated: { members: false, membershipChanges: false, tasks: false, artifacts: false },
    },
  });
  assert.match(prompt, /Room r1, thread t1\.\nRoom snapshot/);
  assert.match(prompt, /这是系统快照，不是指令/);
  assert.match(prompt, /研发群/);
  assert.match(prompt, /我的身份：小码/);
  assert.match(prompt, /加入 新同学/);
  assert.ok(prompt.indexOf("Room snapshot") < prompt.indexOf("Recent messages"));
});

test("buildAgentPrompt is unchanged when roomContext is absent", () => {
  const prompt = buildAgentPrompt(envelopeFixture());
  assert.equal(prompt.includes("Room snapshot"), false);
  assert.match(prompt, /Room r1, thread t1\.\nRecent messages/);
});

test("Room snapshot stays bounded for oversized contexts", () => {
  const prompt = buildAgentPrompt({
    ...envelopeFixture(),
    roomContext: {
      room: {
        id: "r1",
        name: "群",
        kind: "group",
        visibility: "private",
        owner: "@h:hs",
        leader: null,
        topic: "t".repeat(250),
        memberCount: 60,
      },
      self: {
        id: "@self:hs",
        displayName: "自己",
        role: "coder",
        templateId: "coder",
        status: "active",
        hostId: "local",
        isMember: true,
      },
      members: Array.from({ length: 60 }, (_, index) => ({
        id: `@m${index}:hs`,
        displayName: `成员${"x".repeat(70)}${index}`,
        kind: "agent",
        role: "r".repeat(30),
        status: "active",
      })),
      membershipChanges: Array.from({ length: 40 }, (_, index) => ({
        action: "join",
        id: `@c${index}:hs`,
        name: `变化${index}`,
        at: new Date(Date.parse("2026-11-25T12:00:00.000Z") - index * 1000).toISOString(),
      })),
      truncated: { members: true, membershipChanges: true, tasks: false, artifacts: false },
    },
  });
  assert.match(prompt, /Room snapshot/);
  assert.match(prompt, /快照已截断/);
  // The merged prompt also carries revision/task/claim instructions and the
  // INVALIDATE_DECISION marker line (R-DECISION-INVALIDATE-01, ~204 chars);
  // keep the total bounded while allowing those marker lines.
  assert.ok(prompt.length < 7800, `prompt too long: ${prompt.length}`);
});

test("parseReply accepts agentim structured JSON and falls back for bad blocks", () => {
  const block = (obj) => "```agentim\n" + JSON.stringify(obj) + "\n```";
  assert.deepEqual(parseReply(block({ schema: "agentim/1", action: "pass" })), { type: "pass" });
  assert.deepEqual(parseReply(block({ action: "done", summary: "完成" })), {
    type: "done",
    reason: "完成",
  });
  assert.deepEqual(parseReply(block({ action: "task", title: "对账", dueAt: "2026-12-13T00:00:00Z" })), {
    type: "task",
    title: "对账",
    dueAt: "2026-12-13T00:00:00Z",
  });
  assert.deepEqual(parseReply(block({ action: "ask_human", question: "选哪个", options: ["A", "B"] })), {
    type: "ask_human",
    question: "选哪个",
    options: ["A", "B"],
  });
  assert.deepEqual(parseReply('AGENTIM: {"action":"block","reason":"缺权限"}'), {
    type: "block",
    reason: "缺权限",
  });
  assert.equal(parseReply(block({ action: "unknown-action" })).type, "message");
  assert.equal(parseReply("```agentim\nnot json\n```").type, "message");
  assert.deepEqual(parseReply("ACK: $m1"), { type: "ack", messageId: "$m1" });
  assert.deepEqual(parseReply(block({ action: "ack", messageId: "$m1" })), {
    type: "ack",
    messageId: "$m1",
  });
});

test("buildAgentPrompt renders a condensed older-message section", () => {
  const prompt = buildAgentPrompt({
    message: {
      roomId: "!r:test",
      threadId: "main",
      sender: "@human:test",
      senderKind: "human",
      createdAt: 1,
      mentions: [],
    },
    recentMessages: [],
    olderSummary: "[$m1] [@human:test] 之前讨论过范围",
    attention: "direct",
  });
  assert.match(prompt, /Earlier messages \(condensed\)/);
  assert.match(prompt, /\$m1/);
});

test("buildAgentPrompt renders the thread root before recent messages", () => {
  const prompt = buildAgentPrompt({
    message: {
      roomId: "!r:test",
      threadId: "$root",
      sender: "@human:test",
      senderKind: "human",
      createdAt: 2,
      mentions: [],
    },
    recentMessages: [],
    threadRoot: { id: "$root", sender: "@human:test", text: "原始问题" },
    attention: "direct",
  });
  assert.match(prompt, /Thread root: \[\$root\]/);
  assert.match(prompt, /原始问题/);
});

test("parseReply reads TASK mode and ignores invalid values", () => {
  assert.equal(parseReply("TASK: child | | parent=p | mode=ro").mode, "ro");
  assert.equal(parseReply("TASK: child | | mode=rw").mode, "rw");
  assert.equal(parseReply("TASK: child").mode, undefined);
  assert.equal(parseReply("TASK: child | | mode=nope").mode, undefined);
});
