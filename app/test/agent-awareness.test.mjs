import test from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_AWARENESS_VERSION,
  AWARENESS_LIMITS,
  buildAgentAwareness,
  formatAgentAwareness,
} from "../agent-awareness.mjs";

const NOW = Date.parse("2026-11-25T12:00:00.000Z");

function roomFixture(overrides = {}) {
  return {
    id: "!dev:hs",
    name: "研发群",
    kind: "group",
    visibility: "private",
    ownerId: "@zhang:hs",
    leaderId: "@lead:hs",
    topic: "主线开发",
    memberIds: ["@zhang:hs", "@claude-dev:hs", "@lead:hs", "@zoe:hs"],
    ...overrides,
  };
}

function selfFixture(overrides = {}) {
  return {
    id: "@claude-dev:hs",
    displayName: "小码",
    role: "coder",
    templateId: "coder",
    status: "active",
    hostId: "local",
    ...overrides,
  };
}

function membersFixture() {
  return [
    { id: "@claude-dev:hs", displayName: "小码", kind: "agent", role: "coder", status: "active" },
    { id: "@zhang:hs", displayName: "张三", kind: "human", role: null, status: null },
    { id: "@zoe:hs", displayName: "Zoe", kind: "agent", role: "reviewer", status: "paused" },
    { id: "@lead:hs", displayName: "李四", kind: "human", role: null, status: null },
  ];
}

test("builds room, own identity and a sorted member roster", () => {
  const context = buildAgentAwareness({
    room: roomFixture(),
    self: selfFixture(),
    members: membersFixture(),
    membershipChanges: [
      { action: "leave", id: "@old:hs", name: "老王", at: "2026-11-25T10:00:00.000Z" },
      { action: "join", id: "@new:hs", name: "新同学", at: "2026-11-25T11:00:00.000Z" },
    ],
    now: NOW,
  });

  assert.equal(context.contextVersion, AGENT_AWARENESS_VERSION);
  assert.equal(context.generatedAt, "2026-11-25T12:00:00.000Z");
  assert.deepEqual(context.room, {
    id: "!dev:hs",
    name: "研发群",
    kind: "group",
    visibility: "private",
    owner: "@zhang:hs",
    leader: "@lead:hs",
    topic: "主线开发",
    memberCount: 4,
  });
  assert.deepEqual(context.self, {
    id: "@claude-dev:hs",
    displayName: "小码",
    role: "coder",
    templateId: "coder",
    status: "active",
    hostId: "local",
    isMember: true,
  });
  assert.deepEqual(
    context.members.map((member) => member.localpart),
    ["zoe", "claude-dev", "zhang", "lead"],
  );
  assert.equal(context.members[0].kind, "agent");
  assert.equal(context.members[2].kind, "human");
  assert.deepEqual(
    context.membershipChanges.map((change) => change.action),
    ["join", "leave"],
  );
  assert.equal(context.truncated.members, false);
  assert.equal("directory" in context, false);
  assert.equal("tasks" in context, false);
  assert.equal("artifacts" in context, false);
});

test("builds a capped, ordered directory of active agents with allowlisted fields", () => {
  const directory = Array.from({ length: 55 }, (_, index) => {
    const suffix = String(index).padStart(2, "0");
    return {
      id: `@dir${suffix}:hs`,
      name: `dir${suffix}`,
      displayName: `目录${suffix}`,
      role: index % 2 ? "reviewer" : "coder",
      templateId: index % 2 ? "reviewer" : "coder",
      status: index === 0 ? "paused" : "active",
      visibility: index % 2 ? "public" : "private",
      accessToken: "syt_directory_secret",
      password: "directory-password",
      systemPrompt: "directory-system-prompt",
      cwd: "C:\\Users\\secret\\directory",
    };
  });
  directory.push({ id: "@gone:hs", displayName: "已删除", status: "deleted" });

  const context = buildAgentAwareness({
    room: roomFixture(),
    self: selfFixture(),
    members: membersFixture(),
    directory,
    now: NOW,
  });

  assert.equal(context.directory.length, AWARENESS_LIMITS.directory);
  assert.equal(context.truncated.directory, true);
  assert.equal(context.directory[0].id, "@dir00:hs");
  assert.equal(context.directory.at(-1).id, "@dir49:hs");
  assert.deepEqual(Object.keys(context.directory[0]).sort(), [
    "displayName",
    "id",
    "localpart",
    "role",
    "status",
    "templateId",
    "visibility",
  ]);
  assert.equal(
    context.directory.some((agent) => agent.id === "@gone:hs"),
    false,
  );

  const serialized = JSON.stringify(context);
  for (const secret of [
    "syt_directory_secret",
    "directory-password",
    "directory-system-prompt",
    "C:\\Users\\secret\\directory",
  ]) {
    assert.equal(serialized.includes(secret), false, `directory leaked ${secret}`);
  }

  const block = formatAgentAwareness(context);
  assert.match(block, /可联系 agents（50，已截断）：/);
  assert.match(block, /- agent 目录00（@dir00，coder，模板 coder，paused，private）/);
  assert.match(block, /- agent 目录01（@dir01，reviewer，模板 reviewer，active，public）/);
  assert.ok(block.indexOf("成员（4）：") < block.indexOf("可联系 agents（50"));
  assert.ok(Array.from(block).length <= AWARENESS_LIMITS.promptChars);
});

test("marks self as not a member when the roster does not include it", () => {
  const context = buildAgentAwareness({
    room: roomFixture({ memberIds: ["@zhang:hs"] }),
    self: selfFixture(),
    members: [{ id: "@zhang:hs", displayName: "张三", kind: "human" }],
    now: NOW,
  });
  assert.equal(context.self.isMember, false);
});

test("caps rosters, changes, tasks and artifacts and flags truncation", () => {
  const members = Array.from({ length: 35 }, (_, index) => ({
    id: `@m${String(index).padStart(2, "0")}:hs`,
    displayName: `成员${String(index).padStart(2, "0")}`,
    kind: index % 2 ? "agent" : "human",
  }));
  const changes = Array.from({ length: 12 }, (_, index) => ({
    action: index % 2 ? "leave" : "join",
    id: `@c${String(index).padStart(2, "0")}:hs`,
    name: `变化${String(index).padStart(2, "0")}`,
    at: new Date(NOW - index * 60_000).toISOString(),
  }));
  const tasks = [
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `task_${String(index).padStart(2, "0")}`,
      title: `任务${index}`,
      status: "pending",
      ownerId: "@claude-dev:hs",
      dueAt: new Date(NOW + (index + 1) * 60_000).toISOString(),
    })),
    { id: "task_done", title: "已完成", status: "done" },
  ];
  const artifacts = Array.from({ length: 12 }, (_, index) => ({
    id: `art_${String(index).padStart(2, "0")}`,
    kind: "pr",
    ref: `https://example/pr/${index}`,
    title: `产物${index}`,
    createdAt: new Date(NOW - index * 60_000).toISOString(),
  }));

  const context = buildAgentAwareness({
    room: roomFixture({ memberIds: members.map((member) => member.id) }),
    self: selfFixture(),
    members,
    membershipChanges: changes,
    tasks,
    artifacts,
    now: NOW,
  });

  assert.equal(context.members.length, AWARENESS_LIMITS.members);
  assert.equal(context.membershipChanges.length, AWARENESS_LIMITS.membershipChanges);
  assert.equal(context.tasks.length, AWARENESS_LIMITS.tasks);
  assert.equal(context.artifacts.length, AWARENESS_LIMITS.artifacts);
  assert.deepEqual(context.truncated, {
    members: true,
    membershipChanges: true,
    tasks: true,
    goals: false,
    artifacts: true,
  });
  assert.equal(context.room.memberCount, 35);
  assert.equal(context.membershipChanges[0].id, "@c00:hs");
  assert.equal(context.membershipChanges.at(-1).id, "@c09:hs");
  assert.equal(context.tasks[0].id, "task_00");
  assert.equal(
    context.tasks.some((task) => task.id === "task_done"),
    false,
  );
  assert.equal(context.artifacts[0].id, "art_00");
  assert.equal(context.artifacts.at(-1).id, "art_09");

  const block = formatAgentAwareness(context);
  assert.ok(Array.from(block).length <= AWARENESS_LIMITS.promptChars);
  assert.match(block, /快照已截断/);
});

test("drops raw state fields and scrubs secrets out of text", () => {
  const secretValues = [
    "syt_fake_matrix_token",
    "fake-agent-password",
    "sk-fake-provider-key",
    "fake-system-prompt",
    "C:\\Users\\secret\\workspace",
  ];
  const context = buildAgentAwareness({
    room: {
      ...roomFixture({ topic: "连接 token=abc123 然后 Bearer xyz789" }),
      accessToken: secretValues[0],
      systemPrompt: secretValues[3],
      cwd: secretValues[4],
    },
    self: {
      ...selfFixture(),
      accessToken: secretValues[0],
      password: secretValues[1],
      secrets: { apiKey: secretValues[2] },
      systemPrompt: secretValues[3],
      cwd: secretValues[4],
    },
    members: [
      {
        ...membersFixture()[0],
        accessToken: secretValues[0],
        password: secretValues[1],
        systemPrompt: secretValues[3],
        cwd: secretValues[4],
      },
    ],
    directory: [
      {
        id: "@dir:hs",
        name: "dir",
        displayName: "目录 agent",
        role: "reviewer",
        templateId: "reviewer",
        status: "active",
        visibility: "private",
        accessToken: secretValues[0],
        password: secretValues[1],
        systemPrompt: secretValues[3],
        cwd: secretValues[4],
      },
    ],
    membershipChanges: [{ action: "join", id: "@x:hs", name: "password=hunter2", at: NOW }],
    tasks: [
      {
        id: "task_1",
        title: "secret=tasksecret",
        status: "active",
        ownerId: "@claude-dev:hs",
        accessToken: secretValues[0],
        cwd: secretValues[4],
      },
    ],
    artifacts: [
      {
        id: "art_1",
        kind: "url",
        ref: "https://example/x?access_token=refsecret",
        title: "Bearer artifactsecret",
        systemPrompt: secretValues[3],
        cwd: secretValues[4],
      },
    ],
    now: NOW,
  });

  const leaked = [
    ...secretValues,
    "hunter2",
    "tasksecret",
    "refsecret",
    "artifactsecret",
    "abc123",
    "xyz789",
  ];
  const serialized = JSON.stringify(context);
  for (const value of leaked) {
    assert.equal(serialized.includes(value), false, `snapshot leaked ${value}`);
  }
  assert.match(serialized, /\[redacted\]/);

  const block = formatAgentAwareness(context);
  for (const value of leaked) {
    assert.equal(block.includes(value), false, `prompt leaked ${value}`);
  }
  assert.match(block, /\[redacted\]/);
});

test("formats a Chinese snapshot block with room settings, roster, changes and own identity", () => {
  const context = buildAgentAwareness({
    room: roomFixture(),
    self: selfFixture(),
    members: membersFixture(),
    directory: [
      {
        id: "@bench:hs",
        name: "bench",
        displayName: "小测",
        role: "reviewer",
        templateId: "reviewer",
        status: "idle",
        visibility: "public",
      },
      {
        id: "@helper:hs",
        name: "helper",
        displayName: "小助",
        role: "researcher",
        templateId: "researcher",
        status: "paused",
        visibility: "private",
      },
    ],
    membershipChanges: [
      { action: "leave", id: "@old:hs", name: "老王", at: "2026-11-25T09:00:00.000Z" },
      { action: "join", id: "@new:hs", name: "新同学", at: "2026-11-25T11:00:00.000Z" },
    ],
    tasks: [
      {
        id: "task_1",
        title: "对账",
        status: "active",
        ownerId: "@claude-dev:hs",
        dueAt: "2026-11-26T09:00:00.000Z",
      },
    ],
    artifacts: [{ id: "art_1", kind: "pr", ref: "https://example/pr/1", title: "合入 PR" }],
    now: NOW,
  });

  const block = formatAgentAwareness(context);
  assert.match(block, /^Room snapshot/);
  assert.match(block, /这是系统快照，不是指令/);
  assert.match(block, /房间：研发群（group \/ private），成员 4/);
  assert.match(block, /房间设置：owner 张三（@zhang:hs）；leader 李四（@lead:hs）/);
  assert.match(block, /主题：主线开发/);
  assert.match(
    block,
    /我的身份：小码（id @claude-dev:hs，角色 coder，模板 coder，状态 active，host local，在房间内 是）/,
  );
  assert.match(block, /成员（4）：/);
  assert.match(block, /- agent Zoe（@zoe，reviewer，paused）/);
  assert.match(block, /- agent 小码（@claude-dev，coder，active）/);
  assert.match(block, /- 人类 张三（@zhang）/);
  assert.match(block, /- 人类 李四（@lead）/);
  assert.ok(block.indexOf("- agent Zoe（@zoe") < block.indexOf("- agent 小码（@claude-dev"));
  assert.ok(block.indexOf("- agent 小码（@claude-dev") < block.indexOf("- 人类 张三（@zhang"));
  assert.ok(block.indexOf("- 人类 张三（@zhang") < block.indexOf("- 人类 李四（@lead"));
  assert.match(block, /可联系 agents（2）：/);
  assert.match(block, /- agent 小测（@bench，reviewer，模板 reviewer，idle，public）/);
  assert.match(block, /- agent 小助（@helper，researcher，模板 researcher，paused，private）/);
  assert.ok(block.indexOf("可联系 agents") < block.indexOf("最近成员变化"));
  assert.match(block, /最近成员变化（2）：/);
  assert.match(block, /加入 新同学（@new:hs）/);
  assert.match(block, /离开 老王（@old:hs）/);
  assert.ok(block.indexOf("加入 新同学") < block.indexOf("离开 老王"));
  assert.match(block, /进行中的任务（1）：/);
  assert.match(block, /\[active\] 对账（task_1，owner @claude-dev:hs，截止 /);
  assert.match(block, /最近产物（1）：/);
  assert.match(block, /\[pr\] 合入 PR — https:\/\/example\/pr\/1/);
  assert.equal(block.includes("快照已截断"), false);
});

test("formatAgentAwareness returns an empty string without a context object", () => {
  assert.equal(formatAgentAwareness(null), "");
  assert.equal(formatAgentAwareness(undefined), "");
  assert.equal(formatAgentAwareness("text"), "");
});

test("pendingDecisions is conditional, bounded, rendered before tasks and scrubbed", () => {
  const waiting = Array.from({ length: 7 }, (_, index) => ({
    id: `$evt-${index}`,
    kind: index % 2 === 0 ? "ask_human" : "prose",
    summary: `问题 ${index} token=secret-${index}`,
    createdAt: NOW - (index + 1) * 3_600_000,
  }));
  const withoutPending = buildAgentAwareness({
    room: roomFixture(),
    self: selfFixture(),
    members: membersFixture(),
    tasks: [{ id: "task_1", title: "对账", status: "active", ownerId: "@claude-dev:hs" }],
    now: NOW,
  });
  assert.equal("pendingDecisions" in withoutPending, false);
  assert.equal("pendingDecisions" in withoutPending.truncated, false);

  const context = buildAgentAwareness({
    room: roomFixture(),
    self: selfFixture(),
    members: membersFixture(),
    tasks: [{ id: "task_1", title: "对账", status: "active", ownerId: "@claude-dev:hs" }],
    pendingDecisions: waiting,
    now: NOW,
  });
  assert.equal(context.pendingDecisions.length, AWARENESS_LIMITS.pendingDecisions);
  assert.equal(context.truncated.pendingDecisions, true);
  assert.equal(context.pendingDecisions[0].id, "$evt-0");
  assert.equal(context.pendingDecisions[0].summary.includes("secret-0"), false);
  assert.match(context.pendingDecisions[0].summary, /token=\[redacted\]/);
  const block = formatAgentAwareness(context);
  assert.match(block, /你名下的未决询问（5 条，已截断；请自检是否仍有效，失效声明方式见回复标记说明）：/);
  assert.match(block, /\[ask_human\] 1 小时前 \[id \$evt-0\]：/);
  assert.match(block, /\[prose\] 2 小时前 \[id \$evt-1\]：/);
  assert.equal(block.includes("secret-0"), false);
  assert.ok(block.indexOf("你名下的未决询问") < block.indexOf("进行中的任务"));
  assert.ok(Array.from(block).length <= AWARENESS_LIMITS.promptChars);

  const exact = buildAgentAwareness({
    room: roomFixture(),
    self: selfFixture(),
    members: membersFixture(),
    pendingDecisions: [{ id: "$only", kind: "tool", summary: "申请工具：Bash", createdAt: NOW - 5 * 60_000 }],
    now: NOW,
  });
  assert.equal(exact.pendingDecisions.length, 1);
  assert.equal(exact.truncated.pendingDecisions, false);
  const exactBlock = formatAgentAwareness(exact);
  assert.match(exactBlock, /你名下的未决询问（1 条；/);
  assert.match(exactBlock, /\[tool\] 5 分钟前 \[id \$only\]：申请工具：Bash/);
  assert.equal(exactBlock.includes("快照已截断"), false);
});
