import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRoomContext, createHost } from "../gateway-host.mjs";
import { formatAgentAwareness } from "../agent-awareness.mjs";

const HUMAN = "@human:hs";
const DEV = "@dev:hs";
const OTHER = "@other:hs";
const GONE = "@gone:hs";
const ROOM = "!dev:hs";
const NOW = Date.parse("2026-11-26T12:00:00.000Z");

function makeStore() {
  const agents = [
    {
      id: DEV,
      name: "dev",
      displayName: "小码",
      role: "coder",
      templateId: "coder",
      status: "active",
      visibility: "private",
      runtime: "script",
      script: "reviewer",
      accessToken: "syt_agent_secret",
      cwd: "C:\\Users\\secret\\dev",
    },
    {
      id: OTHER,
      name: "other",
      displayName: "小另",
      role: "reviewer",
      templateId: "reviewer",
      status: "paused",
      visibility: "public",
      runtime: "script",
      script: "reviewer",
      accessToken: "syt_agent_secret",
      cwd: "C:\\Users\\secret\\other",
    },
    {
      id: GONE,
      name: "gone",
      displayName: "旧成员",
      role: "coder",
      templateId: "coder",
      status: "deleted",
      visibility: "private",
      runtime: "script",
      script: "reviewer",
      accessToken: "syt_agent_secret",
    },
  ];
  const rooms = [
    {
      id: ROOM,
      name: "研发群",
      kind: "group",
      visibility: "private",
      ownerId: HUMAN,
      leaderId: OTHER,
      topic: "主线开发",
      // Stale control-plane copy: the engine room has one more member.
      memberIds: [HUMAN, DEV],
      accessToken: "syt_room_secret",
    },
  ];
  return {
    human: { id: HUMAN, displayName: "张三" },
    homeserver: "http://127.0.0.1:8008",
    policy: {},
    agents,
    rooms,
    agent(id) {
      return agents.find((agent) => agent.id === id) ?? null;
    },
    room(id) {
      return rooms.find((room) => room.id === id) ?? null;
    },
  };
}

test("room snapshot follows current engine membership and wires optional providers", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-im-host-awareness-"));
  try {
    const store = makeStore();
    const taskCalls = [];
    const artifactCalls = [];
    const host = await createHost({
      store,
      dataDir,
      taskProvider: (args) => {
        taskCalls.push(args);
        return [
          {
            id: "task_1",
            title: "对账",
            status: "active",
            ownerId: args.agentId,
            dueAt: "2026-11-27T09:00:00.000Z",
          },
        ];
      },
      artifactProvider: (args) => {
        artifactCalls.push(args);
        return [{ id: "art_1", kind: "pr", ref: "https://example/pr/1", title: "合入 PR" }];
      },
      log: () => {},
    });

    host.engine.addRoom({ id: ROOM, members: [HUMAN, DEV] });
    // What syncRoom does after a Matrix-side join: engine membership changes
    // first; the child store room.memberIds stays stale in process mode.
    host.engine.addRoomMember(ROOM, OTHER);

    const context = host.engine.roomContextProvider({
      roomId: ROOM,
      agentId: DEV,
      membershipChanges: [{ action: "join", id: OTHER, name: "小另", at: "2026-11-26T11:00:00.000Z" }],
    });

    assert.equal(context.room.memberCount, 3);
    assert.deepEqual(
      context.members.map((member) => member.id),
      [OTHER, DEV, HUMAN],
      "members come from the engine room and keep display-name order",
    );
    assert.equal(context.self.isMember, true);
    assert.equal(context.room.name, "研发群");
    assert.equal(context.room.kind, "group");
    assert.equal(context.room.visibility, "private");
    assert.equal(context.room.topic, "主线开发");
    assert.equal(context.room.leader, OTHER);
    assert.equal(context.room.owner, HUMAN);
    assert.deepEqual(
      context.directory.map((agent) => agent.id),
      [OTHER, DEV],
      "directory lists active agents, including ones outside the room, and drops deleted agents",
    );
    assert.equal(context.tasks[0].id, "task_1");
    assert.equal(context.artifacts[0].id, "art_1");
    assert.deepEqual(taskCalls.at(-1), { roomId: ROOM, agentId: DEV });
    assert.deepEqual(artifactCalls.at(-1), { roomId: ROOM, agentId: DEV });

    const block = formatAgentAwareness(context);
    assert.match(block, /房间：研发群（group \/ private），成员 3/);
    assert.match(block, /可联系 agents（2）：/);
    assert.match(block, /加入 小另/);
    assert.match(block, /进行中的任务（1）：/);
    assert.match(block, /最近产物（1）：/);

    const serialized = JSON.stringify(context);
    assert.equal(serialized.includes("syt_agent_secret"), false);
    assert.equal(serialized.includes("syt_room_secret"), false);
    assert.equal(serialized.includes("C:\\\\Users\\\\secret"), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("explicit scheduler member ids override a stale store roster", () => {
  const store = makeStore();
  const context = buildRoomContext({
    store,
    roomId: ROOM,
    agentId: DEV,
    memberIds: [HUMAN, OTHER],
    membershipChanges: [{ action: "leave", id: DEV, at: "2026-11-26T11:00:00.000Z" }],
    now: NOW,
  });

  assert.equal(context.room.memberCount, 2);
  assert.deepEqual(
    context.members.map((member) => member.id),
    [OTHER, HUMAN],
  );
  assert.equal(context.self.isMember, false);
  assert.equal(context.membershipChanges[0].action, "leave");
});

test("provider failures leave the snapshot usable", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-im-host-awareness-err-"));
  try {
    const host = await createHost({
      store: makeStore(),
      dataDir,
      taskProvider: () => {
        throw new Error("task store unavailable");
      },
      artifactProvider: () => "not an array",
      log: () => {},
    });
    host.engine.addRoom({ id: ROOM, members: [HUMAN, DEV] });
    const context = host.engine.roomContextProvider({ roomId: ROOM, agentId: DEV });
    assert.equal(context.room.memberCount, 2);
    assert.equal("tasks" in context, false);
    assert.equal("artifacts" in context, false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("decisionProvider receives visible messages and renders pending decisions", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "agent-im-host-awareness-dec-"));
  try {
    const calls = [];
    const host = await createHost({
      store: makeStore(),
      dataDir,
      decisionProvider: (args) => {
        calls.push(args);
        return {
          items: [
            {
              id: "$evt-1",
              kind: "ask_human",
              summary: "是否允许重启？",
              createdAt: "2026-11-25T11:00:00.000Z",
            },
          ],
          total: 1,
          truncated: false,
        };
      },
      log: () => {},
    });
    host.engine.addRoom({ id: ROOM, members: [HUMAN, DEV] });
    const messages = [
      {
        id: "$evt-1",
        sender: DEV,
        threadId: "main",
        intent: "ask_human",
        text: "是否允许重启？",
        createdAt: Date.parse("2026-11-25T11:00:00.000Z"),
      },
    ];
    const context = host.engine.roomContextProvider({ roomId: ROOM, agentId: DEV, messages });
    assert.deepEqual(calls.at(-1), { roomId: ROOM, agentId: DEV, messages });
    assert.equal(context.pendingDecisions.length, 1);
    assert.equal(context.truncated.pendingDecisions, false);
    assert.match(formatAgentAwareness(context), /你名下的未决询问（1 条；/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
