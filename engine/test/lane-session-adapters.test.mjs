import test from "node:test";
import assert from "node:assert/strict";
import { spawn as realSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync } from "node:fs";
import { ClaudeAdapter } from "../src/claude-adapter.mjs";
import { CliAdapter } from "../src/cli-adapter.mjs";

function fakeClaudeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => child.emit("exit", 0, "SIGKILL");
  return child;
}

test("ClaudeAdapter forceLaneSession isolates lanes and injects stable identity env", async () => {
  const spawns = [];
  const adapter = new ClaudeAdapter({
    agentId: "@agent:fake",
    sessionScope: "agent",
    spawnFn(command, args, opts) {
      spawns.push({ command, args, env: opts.env });
      return fakeClaudeChild();
    },
    bare: true,
    systemPrompt: "",
  });
  assert.equal(adapter.keyFor({ roomId: "!a", threadId: "main" }), "agent:@agent:fake");
  const ctxA = {
    roomId: "!a",
    threadId: "main",
    laneKey: "@agent:fake|!a|main",
    slotId: "lane-session-1",
    forceLaneSession: true,
  };
  const ctxB = {
    roomId: "!b",
    threadId: "main",
    laneKey: "@agent:fake|!b|main",
    slotId: "lane-session-2",
    forceLaneSession: true,
  };
  const a = await adapter.ensureSession(ctxA);
  const b = await adapter.ensureSession(ctxB);
  assert.equal(a.key, "!a/main");
  assert.equal(b.key, "!b/main");
  assert.notEqual(a, b);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0].env.AGENT_IM_AGENT_ID, "@agent:fake");
  assert.equal(spawns[0].env.AGENT_IM_LANE_KEY, ctxA.laneKey);
  assert.equal(spawns[0].env.AGENT_IM_SLOT_ID, ctxA.slotId);
  assert.equal(spawns[0].env.AGENT_IM_TURN_ID, undefined);
  assert.equal(spawns[1].env.AGENT_IM_LANE_KEY, ctxB.laneKey);
  const sameLaneAgain = await adapter.ensureSession(ctxA);
  assert.equal(sameLaneAgain, a);
  assert.equal(spawns.length, 2);
  const health = await adapter.health();
  assert.deepEqual(
    health.map((item) => [item.laneKey, item.slotId]),
    [
      [ctxA.laneKey, ctxA.slotId],
      [ctxB.laneKey, ctxB.slotId],
    ],
  );
  a.sessionId = "native-a";
  b.sessionId = "native-b";
  await adapter.interrupt(a);
  assert.equal(a.exited, true);
  assert.equal(b.exited, false);
  const resumedA = await adapter.ensureSession(ctxA);
  assert.equal(resumedA.laneKey, ctxA.laneKey);
  assert.equal(resumedA.sessionId, "native-a");
  assert.equal(spawns.length, 3);
  assert.match(spawns[2].args.flat().join(" "), /--resume native-a/);
  assert.equal(spawns[2].env.AGENT_IM_LANE_KEY, ctxA.laneKey);
  assert.equal(spawns[2].env.AGENT_IM_SLOT_ID, ctxA.slotId);
  await adapter.close();
  assert.equal(resumedA.exited, true);
  assert.equal(b.exited, true);
  assert.equal(existsSync(adapter.systemPromptDir), false);
});

test("CliAdapter forceLaneSession gives an agent-scoped runtime per-lane sessions", async () => {
  const envs = [];
  const profile = {
    name: "fake",
    command: process.execPath,
    shell: false,
    promptMode: "stdin",
    buildArgs: () => [
      "-e",
      'process.stdout.write(JSON.stringify({type:"final",text:JSON.stringify({agent:process.env.AGENT_IM_AGENT_ID,lane:process.env.AGENT_IM_LANE_KEY,slot:process.env.AGENT_IM_SLOT_ID,turn:process.env.AGENT_IM_TURN_ID||null})})+"\\n")',
    ],
    parseLine: (line) => {
      const event = JSON.parse(line);
      return event.type === "final" ? [{ type: "turn_end", text: event.text }] : [];
    },
  };
  const adapter = new CliAdapter(profile, {
    agentId: "@agent:fake",
    agentName: "agent",
    sessionScope: "agent",
    spawnFn(command, args, opts) {
      envs.push(opts.env);
      return realSpawn(command, args, opts);
    },
  });
  assert.equal(adapter.keyFor({ roomId: "!a", threadId: "main" }), "agent:@agent:fake");
  const lanes = [
    {
      roomId: "!a",
      threadId: "main",
      laneKey: "@agent:fake|!a|main",
      slotId: "lane-session-1",
      forceLaneSession: true,
    },
    {
      roomId: "!b",
      threadId: "main",
      laneKey: "@agent:fake|!b|main",
      slotId: "lane-session-2",
      forceLaneSession: true,
    },
  ];
  const outputs = [];
  for (const ctx of lanes) {
    const session = await adapter.ensureSession(ctx);
    assert.equal(session.key, `${ctx.roomId}/${ctx.threadId}`);
    for await (const event of adapter.send(session, {
      message: {
        roomId: ctx.roomId,
        threadId: ctx.threadId,
        sender: "@human:fake",
        senderKind: "human",
        mentions: ["@agent:fake"],
        text: "hi",
        createdAt: Date.now(),
      },
      recentMessages: [],
      attention: "direct_mention",
    })) {
      if (event.type === "turn_end") outputs.push(JSON.parse(event.text));
    }
  }
  assert.deepEqual(outputs, [
    {
      agent: "@agent:fake",
      lane: lanes[0].laneKey,
      slot: lanes[0].slotId,
      turn: null,
    },
    {
      agent: "@agent:fake",
      lane: lanes[1].laneKey,
      slot: lanes[1].slotId,
      turn: null,
    },
  ]);
  assert.equal(envs.length, 2);
  const health = await adapter.health();
  assert.equal(new Set(health.map((item) => item.key)).size, 2);
  assert.equal(
    health.every((item) => item.laneKey && item.slotId),
    true,
  );
  const promptDir = adapter.promptDir;
  await adapter.close();
  assert.equal(existsSync(promptDir), false);
});

test("CliAdapter file prompts use unique paths for same-millisecond lanes", async () => {
  const promptPaths = [];
  const adapter = new CliAdapter(
    {
      name: "fake-file",
      command: process.execPath,
      shell: false,
      promptMode: "file",
      buildArgs: ({ promptPath }) => {
        promptPaths.push(promptPath);
        return [];
      },
      parseLine: () => [],
    },
    {
      agentId: "@agent:file",
      spawnFn: () => fakeClaudeChild(),
    },
  );
  const originalNow = Date.now;
  const pending = [];
  Date.now = () => 1_700_000_000_000;
  try {
    const contexts = [
      {
        roomId: "!a",
        threadId: "main",
        laneKey: "@agent:file|!a|main",
        slotId: "lane-session-1",
        forceLaneSession: true,
      },
      {
        roomId: "!b",
        threadId: "main",
        laneKey: "@agent:file|!b|main",
        slotId: "lane-session-2",
        forceLaneSession: true,
      },
    ];
    for (const ctx of contexts) {
      const session = await adapter.ensureSession(ctx);
      pending.push(
        adapter
          .send(session, {
            message: {
              roomId: ctx.roomId,
              threadId: ctx.threadId,
              sender: "@human:fake",
              senderKind: "human",
              mentions: ["@agent:file"],
              text: "hi",
              createdAt: 1,
            },
            recentMessages: [],
            attention: "direct_mention",
          })
          .next(),
      );
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(promptPaths.length, 2);
    assert.notEqual(promptPaths[0], promptPaths[1]);
    assert.equal(existsSync(promptPaths[0]), true);
    assert.equal(existsSync(promptPaths[1]), true);
  } finally {
    Date.now = originalNow;
    await adapter.close();
    await Promise.allSettled(pending);
  }
});

test("CliAdapter ensureSession fails closed and releases transient sessions after close", async () => {
  const adapter = new CliAdapter(
    {
      name: "fake-stdin",
      command: process.execPath,
      shell: false,
      promptMode: "stdin",
      buildArgs: () => [],
      parseLine: () => [],
    },
    {
      agentId: "@agent:closed",
      spawnFn: () => fakeClaudeChild(),
    },
  );
  const ctx = {
    roomId: "!closed",
    threadId: "main",
    laneKey: "@agent:closed|!closed|main",
    slotId: "lane-session-1",
    forceLaneSession: true,
  };
  const session = await adapter.ensureSession(ctx);
  await adapter.releaseSession(session);
  assert.equal(adapter.sessions.has(session.key), false);
  await adapter.close();
  await assert.rejects(() => adapter.ensureSession(ctx), /adapter closed/);
});
