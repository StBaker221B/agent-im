import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBus } from "./helpers/fake-bus.mjs";
import { MockRuntime } from "./helpers/mock-runtime.mjs";
import { ScriptPeer, scripts } from "../src/script-peer.mjs";
import { createGatewayFromConfig } from "./helpers/supervisor.mjs";
import { TurnStore } from "../../app/turns.mjs";

const HUMAN = "@admin:fake";
const CLAUDE = "@claude-dev:fake";
const PEER = "@script-peer:fake";
const GROUP = "!group:fake";
const DM = "!dm:fake";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label = "condition", timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function makeConfig(dir) {
  return {
    transport: "fake",
    rooms: [GROUP, DM],
    humans: [HUMAN],
    quietWindowMs: 80,
    maxTurnMs: 2000,
    syncTimeoutMs: 20,
    tickMs: 20,
    statePath: join(dir, "state.json"),
    auditPath: join(dir, "audit.jsonl"),
    agents: [
      {
        id: CLAUDE,
        runtime: "claude",
        roles: ["coder"],
        domains: ["auth"],
        speakMode: "volunteer",
        wakePolicy: "mention_or_reply",
      },
      {
        id: PEER,
        runtime: "script",
        script: "reviewer",
        roles: ["reviewer"],
        domains: ["review"],
        speakMode: "volunteer",
        wakePolicy: "mention_or_reply",
      },
    ],
  };
}

function makeUsersRooms() {
  return {
    users: [
      { id: HUMAN, kind: "human" },
      { id: CLAUDE, kind: "agent" },
      { id: PEER, kind: "agent" },
    ],
    rooms: [
      { id: GROUP, members: [HUMAN, CLAUDE, PEER] },
      { id: DM, members: [HUMAN, PEER] },
    ],
  };
}

async function setup(
  dir,
  {
    mockReply,
    beforeReply = null,
    logPath = null,
    turnStore = null,
    onTurnEnd = null,
    onTaskCreate = null,
    onTaskDone = null,
    onTaskClaim = null,
    onTaskRelease = null,
    onTaskBlocked = null,
    onTaskFailed = null,
    onArtifact = null,
    onDecisionInvalidate = null,
    onRoomRequest = null,
    onRoomInvite = null,
    onEvent = null,
    roomMetaProvider = null,
    usage = null,
    busMode = false,
    audit = null,
    autoReplay = false,
    autoReplayIntervalMs = 15_000,
    autoRetry = false,
    autoRetryIntervalMs = 30_000,
    maxAutoRetries = 1,
    requireToolGate = false,
    runtimes: runtimeOverrides = null,
    executionProvider = null,
    onLeaseRenew = null,
    onLeaseRelease = null,
    leaseRenewMs = undefined,
  } = {},
) {
  const { users, rooms } = makeUsersRooms();
  const bus = new FakeBus({ users, rooms, logPath });
  const mock = new MockRuntime({
    agentId: CLAUDE,
    reply: mockReply ?? (() => "PASS"),
    beforeReply,
    usage,
  });
  const peer = new ScriptPeer({ agentId: PEER, handler: scripts.reviewer });
  const runtimes = new Map([
    [CLAUDE, mock],
    [PEER, peer],
    ...(runtimeOverrides ? [...runtimeOverrides] : []),
  ]);
  const config = makeConfig(dir);
  config.autoReplay = autoReplay;
  config.autoReplayIntervalMs = autoReplayIntervalMs;
  config.autoRetry = autoRetry;
  config.autoRetryIntervalMs = autoRetryIntervalMs;
  config.maxAutoRetries = maxAutoRetries;
  config.requireToolGate = requireToolGate;
  const built = await createGatewayFromConfig(config, {
    bus,
    runtimes,
    turnStore,
    onTurnEnd,
    onTaskCreate,
    onTaskDone,
    onTaskClaim,
    onTaskRelease,
    onTaskBlocked,
    onTaskFailed,
    onArtifact,
    onDecisionInvalidate,
    onRoomRequest,
    onRoomInvite,
    onEvent,
    roomMetaProvider,
    busMode,
    audit,
    executionProvider,
    onLeaseRenew,
    onLeaseRelease,
    leaseRenewMs,
  });
  return { ...built, bus, mock, peer, config };
}

test("onTurnEnd receives the turn usage after a dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-end-"));
  try {
    const ended = [];
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "收到",
      usage: { input_tokens: 1234, output_tokens: 12 },
      onTurnEnd: (event) => ended.push(event),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev hi", mentions: [CLAUDE] });
    await waitFor(() => ended.length > 0, "turn end callback");
    assert.equal(ended[0].agentId, CLAUDE);
    assert.equal(ended[0].usage.input_tokens, 1234);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ARTIFACT marker calls the onArtifact callback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-artifact-"));
  try {
    const artifacts = [];
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "ARTIFACT: pr https://example/pr/1 | PR 1",
      onArtifact: (payload) => {
        artifacts.push(payload);
        return { kind: payload.kind, ref: payload.ref, title: payload.title };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 交付", mentions: [CLAUDE] });
    await waitFor(() => artifacts.length > 0, "artifact callback");
    assert.equal(artifacts[0].agentId, CLAUDE);
    assert.equal(artifacts[0].kind, "pr");
    assert.equal(artifacts[0].ref, "https://example/pr/1");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-DI-15 INVALIDATE_DECISION marker is side-effect only and never sends a room message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-invalidate-"));
  try {
    const calls = [];
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "INVALIDATE_DECISION: $evt-1 basis=resolved reason=问题已解决",
      onDecisionInvalidate: (payload) => {
        calls.push(payload);
        return { ok: true };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 自检", mentions: [CLAUDE] });
    await waitFor(() => calls.length > 0, "decision invalidate callback");
    assert.deepEqual(calls[0], {
      agentId: CLAUDE,
      roomId: GROUP,
      threadId: "main",
      messageId: "$evt-1",
      basis: "resolved",
      reason: "问题已解决",
    });
    await sleep(120);
    const agentMessages = bus.events.filter((event) => event.sender === CLAUDE);
    assert.equal(agentMessages.length, 0, "marker-only reply must not post a room message");
    assert.equal(calls.length, 1);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-DI-15 prose + INVALIDATE_DECISION sends only the original prose", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-invalidate-prose-"));
  try {
    const calls = [];
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "已经处理完。\nINVALIDATE_DECISION: $evt-2 basis=superseded reason=新方案已上线",
      onDecisionInvalidate: (payload) => {
        calls.push(payload);
        return { ok: true };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 自检", mentions: [CLAUDE] });
    await waitFor(() => calls.length > 0, "decision invalidate callback");
    await waitFor(
      () => bus.events.some((event) => event.sender === CLAUDE && event.text.includes("已经处理完。")),
      "prose message",
    );
    const agentMessages = bus.events.filter((event) => event.sender === CLAUDE);
    assert.equal(agentMessages.length, 1);
    assert.equal(agentMessages[0].text.includes("INVALIDATE_DECISION"), false);
    assert.equal(agentMessages[0].text.includes("basis="), false);
    assert.equal(calls[0].messageId, "$evt-2");
    assert.equal(calls[0].basis, "superseded");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-DI-15 callback failure is audited and does not block prose delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-invalidate-err-"));
  try {
    const entries = [];
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "普通正文\nINVALIDATE_DECISION: $evt-3 basis=resolved reason=x",
      onDecisionInvalidate: () => {
        throw new Error("callback exploded");
      },
      audit: {
        write(entry) {
          entries.push(entry);
        },
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 自检", mentions: [CLAUDE] });
    await waitFor(
      () => bus.events.some((event) => event.sender === CLAUDE && event.text.includes("普通正文")),
      "prose message",
    );
    assert.equal(
      entries.some((entry) => entry.kind === "decision_invalidate_error" && entry.agentId === CLAUDE),
      true,
    );
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TASK marker forwards parentId/acceptance/kind to onTaskCreate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-task-"));
  try {
    const created = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "TASK: 检查 | parent=task-a | acceptance=全绿 | kind=verify",
      onTaskCreate: (payload) => {
        created.push(payload);
        return { id: "task-new", title: payload.title };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 登记任务", mentions: [CLAUDE] });
    await waitFor(() => created.length > 0, "task create callback");
    assert.equal(created[0].agentId, CLAUDE);
    assert.equal(created[0].title, "检查");
    assert.equal(created[0].parentId, "task-a");
    assert.equal(created[0].acceptance, "全绿");
    assert.equal(created[0].kind, "verify");

    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("已记录任务")), "task success reply");
    assert.ok(thread.messages.some((m) => m.text.includes("task-new")));
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rejected TASK marker replies with a failure, not success", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-task-fail-"));
  try {
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "TASK: 坏任务 | parent=missing",
      onTaskCreate: () => {
        throw new Error("parent task not found");
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 登记任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("任务未记录")), "task failure reply");
    const reply = thread.messages.find((m) => m.text.includes("任务未记录"));
    assert.match(reply.text, /任务未记录：创建未生效/);
    // Raw handler errors stay in the audit, never in the room.
    assert.doesNotMatch(reply.text, /parent task not found/);
    assert.equal(
      thread.messages.some((m) => m.text.includes("已记录任务")),
      false,
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /task_create_error/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a TASK marker that persists nothing replies with a failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-task-null-"));
  try {
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "TASK: 空任务",
      onTaskCreate: () => null,
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 登记任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("任务未记录")), "task failure reply");
    const reply = thread.messages.find((m) => m.text.includes("任务未记录"));
    assert.match(reply.text, /任务未记录：创建未生效/);
    assert.equal(
      thread.messages.some((m) => m.text.includes("已记录任务")),
      false,
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /task_create_rejected/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLAIM marker persists through onTaskClaim and does not wake anyone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-claim-"));
  try {
    const calls = [];
    let claimed = null;
    const { gateway, bus, engine, mock } = await setup(dir, {
      mockReply: () => "CLAIM: task-a",
      onTaskClaim: (payload) => {
        calls.push(payload);
        claimed = { id: "task-saved", assignee: payload.agentId };
        return { task: claimed };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 认领任务", mentions: [CLAUDE] });
    // The reply names the persisted id, not the marker id.
    await waitFor(() => thread.messages.some((m) => m.text.includes("已认领任务 task-saved")), "claim reply");
    assert.equal(
      thread.messages.some((m) => m.text.includes("已认领任务 task-a")),
      false,
    );
    assert.deepEqual(calls[0], {
      agentId: CLAUDE,
      roomId: GROUP,
      threadId: "main",
      taskId: "task-a",
      claimEpoch: null,
    });
    assert.equal(claimed.assignee, CLAUDE);
    // The callback persists the claim; the agent is already in a turn, so no
    // second dispatch/turn happens.
    assert.equal(mock.calls.length, 1);
    assert.equal(thread.messages.length, 2);
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.doesNotMatch(audit, /task_claim_error/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed CLAIM replies sanitized and audits task_claim_error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-claim-fail-"));
  try {
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "CLAIM: task-a",
      onTaskClaim: () => {
        throw new Error("task is claimed by @other:raw-internal");
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 认领任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("认领失败")), "claim failure reply");
    const reply = thread.messages.find((m) => m.text.includes("认领失败"));
    assert.match(reply.text, /认领失败：/);
    assert.doesNotMatch(reply.text, /raw-internal|claimed by @other/);
    assert.equal(
      thread.messages.some((m) => m.text.includes("已认领任务")),
      false,
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /task_claim_error/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a CLAIM result without a persisted task id is a failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-claim-noid-"));
  try {
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "CLAIM: task-a",
      onTaskClaim: () => ({ ok: true }),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 认领任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("认领失败")), "claim no-id reply");
    assert.equal(
      thread.messages.some((m) => m.text.includes("已认领任务")),
      false,
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /no persisted task id/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty CLAIM id is rejected without calling the callback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-claim-empty-"));
  try {
    let called = 0;
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "CLAIM:",
      onTaskClaim: () => {
        called += 1;
        return { task: { id: "task-a" } };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 认领任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("认领失败")), "empty claim reply");
    assert.match(thread.messages.find((m) => m.text.includes("认领失败")).text, /缺少任务 id/);
    assert.equal(called, 0);
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /task_claim_error/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RELEASE marker calls onTaskRelease and replies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-release-"));
  try {
    const calls = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "RELEASE: task-a",
      onTaskRelease: (payload) => {
        calls.push(payload);
        return { task: { id: payload.taskId, claim: null } };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 释放任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("已释放任务 task-a")), "release reply");
    assert.deepEqual(calls[0], {
      agentId: CLAUDE,
      roomId: GROUP,
      threadId: "main",
      taskId: "task-a",
      claimEpoch: null,
    });
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RELEASE on an unclaimed task is a no-op", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-release-noop-"));
  let gateway = null;
  try {
    const context = await setup(dir, {
      mockReply: () => "RELEASE: task-a",
      onTaskRelease: () => ({ task: { id: "task-a" }, noop: true, reason: "not_claimed" }),
    });
    gateway = context.gateway;
    const { bus, engine } = context;
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 释放任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("无需释放")), "release no-op reply");
    const reply = thread.messages.find((m) => m.text.includes("无需释放"));
    assert.match(reply.text, /任务未认领，无需释放/);
    assert.doesNotMatch(reply.text, /释放失败/);
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.doesNotMatch(audit, /task_release_error/);
  } finally {
    await gateway?.stop?.().catch?.(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed RELEASE replies sanitized and audits task_release_error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-release-fail-"));
  try {
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "RELEASE: task-a",
      onTaskRelease: () => {
        throw new Error("not the claimant: raw-internal");
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 释放任务", mentions: [CLAUDE] });
    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.some((m) => m.text.includes("释放失败")), "release failure reply");
    const reply = thread.messages.find((m) => m.text.includes("释放失败"));
    assert.match(reply.text, /释放失败：/);
    assert.doesNotMatch(reply.text, /raw-internal|not the claimant/);
    assert.equal(
      thread.messages.some((m) => m.text.includes("已释放任务")),
      false,
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /task_release_error/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an injected audit writer receives gateway events with ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-audit-"));
  try {
    const entries = [];
    const audit = { write: (entry) => entries.push(entry) };
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "TASK: 注入审计 | parent=task-a",
      onTaskCreate: () => ({ id: "task-audit" }),
      audit,
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 登记任务", mentions: [CLAUDE] });
    await waitFor(() => entries.some((entry) => entry.kind === "task_create"), "injected audit task_create");
    const created = entries.find((entry) => entry.kind === "task_create");
    assert.equal(created.agentId, CLAUDE);
    assert.equal(created.taskId, "task-audit");
    const inbound = entries.find((entry) => entry.kind === "inbound");
    assert.equal(inbound.roomId, GROUP);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multiple line-leading TASK markers create every task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-multi-task-"));
  try {
    const created = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "先说明一下。\n\nTASK: 第一个 | acceptance=全绿\nTASK: 第二个 | | parent=task-a",
      onTaskCreate: (payload) => {
        created.push(payload);
        return { id: `task-${created.length}`, title: payload.title };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 登记两个任务", mentions: [CLAUDE] });
    await waitFor(() => created.length === 2, "two task create callbacks");
    assert.deepEqual(
      created.map((item) => item.title),
      ["第一个", "第二个"],
    );
    assert.equal(created[0].acceptance, "全绿");
    assert.equal(created[1].parentId, "task-a");
    const thread = engine.getThread(GROUP, "main");
    await waitFor(
      () =>
        thread.messages.some(
          (m) => m.text.includes("已记录任务") && m.text.includes("task-1") && m.text.includes("task-2"),
        ),
      "combined task receipts",
    );
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLAIM and RELEASE markers are both applied in message order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-claim-release-"));
  try {
    const calls = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "先说明\nCLAIM: task-a\nRELEASE: task-b",
      onTaskClaim: (payload) => {
        calls.push(`claim:${payload.taskId}`);
        return { task: { id: payload.taskId } };
      },
      onTaskRelease: (payload) => {
        calls.push(`release:${payload.taskId}`);
        return { task: { id: payload.taskId } };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 认领再释放", mentions: [CLAUDE] });
    await waitFor(
      () =>
        thread.messages.some(
          (m) => m.text.includes("已认领任务 task-a") && m.text.includes("已释放任务 task-b"),
        ),
      "claim+release receipts",
    );
    assert.deepEqual(calls, ["claim:task-a", "release:task-b"]);
    assert.equal(thread.messages.length, 2);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLAIM and DONE markers both apply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-claim-done-"));
  try {
    const claims = [];
    const done = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "CLAIM: task-a\nDONE: 完成了",
      onTaskClaim: (payload) => {
        claims.push(payload);
        return { task: { id: payload.taskId } };
      },
      onTaskDone: (payload) => {
        done.push(payload);
        return { id: payload.taskId, status: "done" };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 认领并完成",
      mentions: [CLAUDE],
      taskId: "task-current",
      taskOwner: CLAUDE,
    });
    await waitFor(() => done.length === 1, "done callback");
    await waitFor(
      () => thread.messages.some((m) => m.text.includes("已认领任务 task-a") && m.text.includes("完成了")),
      "claim+done reply",
    );
    assert.equal(claims[0].taskId, "task-a");
    assert.equal(done[0].taskId, "task-current");
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.doesNotMatch(audit, /reply_actions_dropped/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a task marker after DONE is still created and the reorder is audited", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-done-task-"));
  try {
    const created = [];
    const done = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "DONE: 完成了\nTASK: 后置任务",
      onTaskCreate: (payload) => {
        created.push(payload);
        return { id: "task-after", title: payload.title };
      },
      onTaskDone: (payload) => {
        done.push(payload);
        return { id: payload.taskId, status: "done" };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 完成并登记后续",
      mentions: [CLAUDE],
      taskId: "task-current",
      taskOwner: CLAUDE,
    });
    await waitFor(() => created.length === 1 && done.length === 1, "done + task side effect");
    await waitFor(
      () => thread.messages.some((m) => m.text.includes("已记录任务：后置任务") && m.text.includes("完成了")),
      "done+task reply",
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /reply_actions_reordered/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all reply markers are applied without a hard cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-marker-cap-"));
  try {
    const created = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => Array.from({ length: 7 }, (_, index) => `TASK: t${index}`).join("\n"),
      onTaskCreate: (payload) => {
        created.push(payload);
        return { id: `task-${created.length}`, title: payload.title };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 登记很多任务", mentions: [CLAUDE] });
    await waitFor(() => created.length === 7, "all seven task callbacks");
    assert.equal(
      thread.messages.some((m) => m.text.includes("未处理")),
      false,
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.doesNotMatch(audit, /reply_markers_truncated/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PASS plus TASK receipts does not auto-close the task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-pass-task-"));
  try {
    const created = [];
    const done = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "TASK: 已完成 PASS 报告\nPASS",
      onTaskCreate: (payload) => {
        created.push(payload);
        return { id: "task-new", title: payload.title };
      },
      onTaskDone: (payload) => {
        done.push(payload);
        return { id: payload.taskId, status: "done" };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 登记并结束",
      mentions: [CLAUDE],
      taskId: "task-current",
      taskOwner: CLAUDE,
    });
    await waitFor(() => created.length === 1, "task callback");
    await waitFor(
      () => thread.messages.some((m) => m.text.includes("已记录任务：已完成 PASS 报告")),
      "task receipt message",
    );
    await sleep(150);
    assert.equal(done.length, 0);
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.doesNotMatch(audit, /task_auto_done/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a trailing DECISION survives alongside a TASK marker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-task-decision-"));
  try {
    const created = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "TASK: 决策任务\nDECISION: 继续吗？ | 是 | 否",
      onTaskCreate: (payload) => {
        created.push(payload);
        return { id: "task-decision", title: payload.title };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 登记并确认", mentions: [CLAUDE] });
    await waitFor(() => created.length === 1, "task callback");
    await waitFor(
      () => thread.messages.some((m) => m.text.includes("继续吗？") && m.text.includes("已记录任务")),
      "task + decision reply",
    );
    const reply = thread.messages.find((m) => m.text.includes("继续吗？"));
    assert.equal(reply.intent, "ask_human");
    assert.match(reply.text, /已记录任务/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("group @mention chains to peer, a PASS turn adds no message, then quiescence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-"));
  try {
    const { gateway, engine, bus, mock } = await setup(dir, {
      mockReply: (envelope, n) =>
        n === 1 ? "方案：JWT + refresh token。@script-peer 你 review 一下。" : "PASS",
    });
    await gateway.start();
    const human = bus.clientFor(HUMAN);
    await human.send(GROUP, { text: "@claude-dev 登录怎么做？", mentions: [CLAUDE] });

    const thread = engine.getThread(GROUP, "main");
    await waitFor(() => thread.messages.length >= 3, "3 messages");
    await waitFor(() => thread.quiescent, "quiescence");

    assert.equal(thread.messages.length, 3);
    assert.equal(thread.messages[0].sender, HUMAN);
    assert.equal(thread.messages[1].sender, CLAUDE);
    assert.match(thread.messages[1].text, /@script-peer/);
    assert.equal(thread.messages[2].sender, PEER);
    assert.equal(mock.calls.length, 2);
    assert.equal(thread.states.get(CLAUDE), "idle");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a 2-person room treats every message as a direct mention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-"));
  try {
    const { gateway, engine, bus } = await setup(dir);
    await gateway.start();
    const human = bus.clientFor(HUMAN);
    await human.send(DM, { text: "在吗？" });

    const thread = engine.getThread(DM, "main");
    await waitFor(() => thread.messages.length >= 2, "dm reply");
    await waitFor(() => thread.quiescent, "dm quiescence");
    assert.equal(thread.messages[1].sender, PEER);
    assert.match(thread.messages[1].text, /@admin/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ambient message does not wake; requestFloor produces a volunteer turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-"));
  try {
    const { gateway, engine, bus, mock } = await setup(dir, {
      mockReply: (envelope) =>
        envelope.message.text.includes("volunteer") ? "我主动补充一句：先做最小版。" : "PASS",
    });
    await gateway.start();
    const human = bus.clientFor(HUMAN);
    await human.send(GROUP, { text: "volunteer: 还有补充吗？" });
    await sleep(120);

    const thread = engine.getThread(GROUP, "main");
    assert.equal(thread.messages.length, 1, "ambient message wakes nobody");
    assert.equal(mock.calls.length, 0);

    await gateway.requestFloor(CLAUDE, { roomId: GROUP });
    await waitFor(() => thread.messages.length >= 2, "volunteer message");
    await waitFor(() => thread.quiescent, "quiescence");
    assert.equal(thread.messages[1].sender, CLAUDE);
    assert.match(thread.messages[1].text, /主动补充/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart does not re-run consumed messages and processes the missed one once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-"));
  const logPath = join(dir, "bus.jsonl");
  try {
    const first = await setup(dir, {
      logPath,
      mockReply: (envelope, n) =>
        n === 1 ? "方案：JWT + refresh token。@script-peer 你 review 一下。" : "PASS",
    });
    await first.gateway.start();
    const human = first.bus.clientFor(HUMAN);
    await human.send(GROUP, { text: "@claude-dev 登录怎么做？", mentions: [CLAUDE] });
    const thread1 = first.engine.getThread(GROUP, "main");
    await waitFor(() => thread1.quiescent, "first quiescence");
    assert.equal(first.mock.calls.length, 2);

    await first.gateway.stop();
    await sleep(15);
    await human.send(GROUP, { text: "重启后这条还要回吗？@claude-dev", mentions: [CLAUDE] });
    const missedId = first.bus.events.at(-1).id;

    const { users, rooms } = makeUsersRooms();
    const bus2 = new FakeBus({ users, rooms, logPath });
    const mock2 = new MockRuntime({ agentId: CLAUDE, reply: () => "PASS" });
    const peer2 = new ScriptPeer({ agentId: PEER, handler: scripts.reviewer });
    const built2 = await createGatewayFromConfig(makeConfig(dir), {
      bus: bus2,
      runtimes: new Map([
        [CLAUDE, mock2],
        [PEER, peer2],
      ]),
    });
    await built2.gateway.start();
    await waitFor(() => mock2.calls.length >= 1, "missed message processed");
    const thread2 = built2.engine.getThread(GROUP, "main");
    await waitFor(() => thread2.quiescent, "second quiescence");

    assert.equal(mock2.calls.length, 1);
    assert.equal(mock2.calls[0].id, missedId);
    assert.ok(!mock2.calls.some((c) => c.id !== missedId), "no old message re-run");
    assert.ok(
      thread2.messages.some((m) => m.id === missedId),
      "missed message in transcript",
    );
    await built2.gateway.stop();
    await bus2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a completed turn writes a sent receipt and audit turnId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-turn-"));
  const turnStore = new TurnStore(join(dir, "turns.json"));
  try {
    const { gateway, bus } = await setup(dir, { mockReply: () => "收到", turnStore });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 收到请回复", mentions: [CLAUDE] });
    await waitFor(() => turnStore.list({ status: "sent" }).length === 1, "sent receipt");
    const [turn] = turnStore.list({ status: "sent" });
    assert.equal(turn.agentId, CLAUDE);
    assert.ok(turn.outboundEventId);
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.ok(audit.some((entry) => entry.kind === "outbound" && entry.turnId === turn.id));
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a runtime error writes a failed receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-turn-"));
  const turnStore = new TurnStore(join(dir, "turns.json"));
  try {
    const { gateway, bus } = await setup(dir, {
      mockReply: () => {
        throw new Error("boom");
      },
      turnStore,
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 触发错误", mentions: [CLAUDE] });
    await waitFor(() => turnStore.list({ status: "failed" }).length === 1, "failed receipt");
    assert.equal(turnStore.list({ status: "failed" })[0].agentId, CLAUDE);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup marks a stale running receipt unknown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-turn-"));
  try {
    const first = new TurnStore(join(dir, "turns.json"));
    const turn = first.create({ roomId: GROUP, triggerEventId: "$stale", agentId: CLAUDE });
    first.update(turn.id, { status: "running" });
    const future = new TurnStore(join(dir, "turns.json"), { now: () => Date.now() + 31 * 60_000 });
    const { gateway } = await setup(dir, { turnStore: future });
    await gateway.start();
    assert.equal(future.get(turn.id).status, "unknown");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup marks a fresh running receipt unknown before syncing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-turn-"));
  try {
    const store = new TurnStore(join(dir, "turns.json"));
    const turn = store.create({ roomId: GROUP, triggerEventId: "$fresh", agentId: CLAUDE });
    store.update(turn.id, { status: "running" });
    const { gateway } = await setup(dir, { turnStore: new TurnStore(join(dir, "turns.json")) });
    await gateway.start();
    assert.equal(gateway.turnStore.get(turn.id).status, "unknown");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an agent attached after startup is not woken by a pre-join event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-join-"));
  const room = "!late:fake";
  const late = "@late-peer:fake";
  try {
    const bus = new FakeBus({
      users: [
        { id: HUMAN, kind: "human" },
        { id: CLAUDE, kind: "agent" },
        { id: late, kind: "agent" },
      ],
      rooms: [{ id: room, members: [HUMAN] }],
    });
    const config = {
      transport: "fake",
      rooms: [],
      humans: [HUMAN],
      quietWindowMs: 50,
      maxTurnMs: 1000,
      syncTimeoutMs: 20,
      tickMs: 20,
      statePath: join(dir, "state.json"),
      auditPath: join(dir, "audit.jsonl"),
      agents: [
        {
          id: CLAUDE,
          runtime: "script",
          script: "reviewer",
          roles: ["coder"],
          domains: ["auth"],
          speakMode: "volunteer",
          wakePolicy: "mention_or_reply",
        },
      ],
    };
    const built = await createGatewayFromConfig(config, { bus });
    await built.gateway.start();
    const human = bus.clientFor(HUMAN);

    // Nobody is in the room yet, so this event is only seen when the late
    // agent's first sync replays it after joining.
    const pre = await human.send(room, {
      text: "@late-peer 这条在入群前",
      mentions: [late],
      threadId: "root1",
    });
    await sleep(10);
    bus.rooms.get(room).members.push(late);
    const lateRuntime = new MockRuntime({ agentId: late, reply: () => "收到" });
    await built.gateway.addAgent({
      agentId: late,
      client: bus.clientFor(late),
      runtime: lateRuntime,
      profile: {
        roles: ["reviewer"],
        domains: ["review"],
        speakMode: "volunteer",
        wakePolicy: "mention_or_reply",
      },
    });

    await waitFor(() => built.engine.rooms.has(room), "room discovered");
    await waitFor(
      () => built.engine.getThread(room, "root1")?.messages.some((m) => m.id === pre.eventId),
      "pre-join event recorded",
    );
    await sleep(100);
    assert.equal(lateRuntime.calls.length, 0, "pre-join event must not wake the new agent");

    const post = await human.send(room, {
      text: "@late-peer 这条在入群后",
      mentions: [late],
      threadId: "root1",
    });
    await waitFor(() => lateRuntime.calls.length >= 1, "post-join wake");
    assert.equal(lateRuntime.calls[0].id, post.eventId);
    await built.gateway.stop();
    await bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a DM wakes its agent peer without an explicit mention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-dm-wake-"));
  try {
    const { users, rooms } = makeUsersRooms();
    rooms.find((room) => room.id === DM).members = [HUMAN, CLAUDE];
    const bus = new FakeBus({ users, rooms });
    const mock = new MockRuntime({ agentId: CLAUDE, reply: () => "dm reply" });
    const config = makeConfig(dir);
    config.agents = [config.agents[0]];
    const built = await createGatewayFromConfig(config, {
      bus,
      runtimes: new Map([[CLAUDE, mock]]),
      busMode: true,
      roomMetaProvider: (roomId) =>
        roomId === DM ? { kind: "dm", speakingMode: "all" } : { kind: "group", speakingMode: "all" },
    });
    await built.gateway.start();
    await bus.clientFor(HUMAN).send(DM, { text: "ping without mention" });
    await waitFor(() => mock.calls.length === 1, "DM peer wake");
    await built.gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mentions speaking mode silences unaddressed group messages but keeps DM peer wake", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-mentions-"));
  try {
    const { users, rooms } = makeUsersRooms();
    rooms.find((room) => room.id === DM).members = [HUMAN, CLAUDE];
    const bus = new FakeBus({ users, rooms });
    const mock = new MockRuntime({ agentId: CLAUDE, reply: () => "reply" });
    const config = makeConfig(dir);
    config.agents = [{ ...config.agents[0], wakePolicy: "human_all" }];
    const built = await createGatewayFromConfig(config, {
      bus,
      runtimes: new Map([[CLAUDE, mock]]),
      busMode: true,
      roomMetaProvider: (roomId) =>
        roomId === DM
          ? { kind: "dm", speakingMode: "mentions" }
          : { kind: "group", speakingMode: "mentions" },
    });
    await built.gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "unaddressed group message" });
    await sleep(150);
    assert.equal(mock.calls.length, 0, "mentions mode ignores unaddressed group messages");
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev please answer", mentions: [CLAUDE] });
    await waitFor(() => mock.calls.length === 1, "explicit mention wake");
    await bus.clientFor(HUMAN).send(DM, { text: "ping without mention" });
    await waitFor(() => mock.calls.length === 2, "DM peer wake under mentions mode");
    await built.gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unaddressed human messages stay silent in multi-human rooms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-multihuman-"));
  const HUMAN2 = "@guest:fake";
  try {
    const { users, rooms } = makeUsersRooms();
    users.push({ id: HUMAN2, kind: "human" });
    rooms.find((room) => room.id === GROUP).members = [HUMAN, HUMAN2, CLAUDE];
    const bus = new FakeBus({ users, rooms });
    const mock = new MockRuntime({ agentId: CLAUDE, reply: () => "answer" });
    const config = makeConfig(dir);
    config.humans = [HUMAN, HUMAN2];
    config.agents = [{ ...config.agents[0], wakePolicy: "human_all" }];
    const built = await createGatewayFromConfig(config, {
      bus,
      runtimes: new Map([[CLAUDE, mock]]),
    });
    await built.gateway.start();
    await bus.clientFor(HUMAN2).send(GROUP, { text: "human to human, no agent needed" });
    await sleep(150);
    assert.equal(mock.calls.length, 0, "no agent wakes without @/reply/task");
    assert.equal(built.engine.getThread(GROUP, "main").messages.length, 1);
    await bus.clientFor(HUMAN2).send(GROUP, {
      text: "@claude-dev please answer",
      mentions: [CLAUDE],
    });
    await waitFor(() => mock.calls.length === 1, "explicit mention reply");
    await built.gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a room first seen with two members upgrades to group after joins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-kind-"));
  try {
    const { users, rooms } = makeUsersRooms();
    rooms.find((r) => r.id === GROUP).members = [HUMAN, CLAUDE];
    const bus = new FakeBus({ users, rooms });
    const mock = new MockRuntime({ agentId: CLAUDE, reply: () => "reply" });
    const config = makeConfig(dir);
    config.agents = [{ ...config.agents[0], wakePolicy: "human_all" }];
    const built = await createGatewayFromConfig(config, {
      bus,
      runtimes: new Map([[CLAUDE, mock]]),
      busMode: true,
      roomMetaProvider: () => ({ kind: "group", speakingMode: "mentions" }),
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const room = built.engine.rooms.get(GROUP);
    assert.equal(room.kind, "dm", "a room discovered with two members starts as a DM");
    bus.rooms.get(GROUP).members.push(PEER);
    await built.gateway.syncRoom(GROUP);
    assert.equal(room.kind, "group", "growing past two members upgrades the room kind");
    await bus.clientFor(HUMAN).send(GROUP, { text: "unaddressed message" });
    await sleep(150);
    assert.equal(mock.calls.length, 0, "the upgraded room no longer treats every agent as mentioned");
    await built.gateway.stop();
    await bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-thread mailboxes stay independent when one agent works two threads in a room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-mailbox-"));
  try {
    let gatewayRef = null;
    const seen = [];
    const { gateway, engine, bus } = await setup(dir, {
      mockReply: (envelope) => {
        seen.push({
          threadId: envelope.message.threadId,
          mailbox: gatewayRef.mailboxState(GROUP, envelope.message.threadId),
        });
        return envelope.message.threadId === "main" ? "main answer" : "thread answer";
      },
    });
    gatewayRef = gateway;
    await gateway.start();
    const human = bus.clientFor(HUMAN);
    await human.send(GROUP, { text: "@claude-dev main task", mentions: [CLAUDE] });
    const main = engine.getThread(GROUP, "main");
    await waitFor(() => main.messages.length >= 2, "main reply");

    await human.send(GROUP, {
      text: "@claude-dev thread task",
      mentions: [CLAUDE],
      threadId: "root1",
    });
    await waitFor(() => (engine.getThread(GROUP, "root1")?.messages.length ?? 0) >= 2, "thread reply");
    const branch = engine.getThread(GROUP, "root1");

    assert.equal(main.messages[1].text, "@admin main answer");
    assert.equal(branch.messages[1].text, "@admin thread answer");
    assert.equal(seen.length, 2);
    for (const sample of seen) {
      assert.equal(sample.mailbox.holder, CLAUDE, "the turn sees its own thread lease");
      assert.ok(sample.mailbox.lease?.id, "the turn carries a fencing token");
    }
    const mainMailbox = gateway.mailboxState(GROUP, "main");
    const branchMailbox = gateway.mailboxState(GROUP, "root1");
    assert.equal(mainMailbox.granted, 1);
    assert.equal(branchMailbox.granted, 1);
    assert.equal(mainMailbox.holder, null);
    assert.equal(branchMailbox.holder, null);
    assert.equal(mainMailbox.lease, null);
    assert.equal(branchMailbox.lease, null);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a turn error blocks its task-bound message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-taskblock-"));
  try {
    const blocked = [];
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const built = await setup(dir, {
      busMode: true,
      turnStore,
      mockReply: () => {
        throw new Error("boom");
      },
      onTaskBlocked: (payload) => {
        blocked.push(payload);
        return { ...payload, status: "blocked" };
      },
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev task-bound",
      mentions: [CLAUDE],
      taskId: "task-boom",
      taskOwner: CLAUDE,
    });
    await waitFor(() => blocked.length === 1, "task blocked");
    assert.equal(blocked[0].taskId, "task-boom");
    assert.equal(blocked[0].agentId, CLAUDE);
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === eventId)?.status ===
        "failed",
      "failed inbox",
    );
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requireToolGate allows fullAccess agents without toolGate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-toolgate-fullaccess-"));
  try {
    const built = await setup(dir, { busMode: true, requireToolGate: true });
    const agent = built.engine.agents.get(CLAUDE);
    agent.toolsMode = "template";
    agent.toolsEnabled = true;
    agent.toolGate = false;
    agent.fullAccess = true;
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev full access",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === eventId && item.status === "processed"),
      "fullAccess turn processed",
    );
    assert.ok(built.mock.calls.length >= 1, "fullAccess agent must run");
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requireToolGate blocks tool-enabled unprotected runtimes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-toolgate-"));
  try {
    const built = await setup(dir, { busMode: true, requireToolGate: true });
    const agent = built.engine.agents.get(CLAUDE);
    agent.toolsMode = "template";
    agent.toolsEnabled = true;
    agent.runtime = "script";
    agent.toolGate = false;
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev tools",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some(
            (item) =>
              item.eventId === eventId && item.status === "skipped" && item.reason === "unprotected_tools",
          ),
      "blocked inbox",
    );
    assert.equal(built.mock.calls.length, 0, "blocked agent must not run");
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.match(audit, /unprotected_tools_blocked/);
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("editing a running turn marks its trace stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-revise-stale-"));
  try {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const built = await setup(dir, { busMode: true, turnStore, beforeReply: () => gate });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev original",
      mentions: [CLAUDE],
    });
    await waitFor(() => built.mock.calls.length === 1, "turn running");
    const turn = turnStore.findByTrigger({
      roomId: GROUP,
      threadId: "main",
      triggerEventId: eventId,
      agentId: CLAUDE,
    });
    assert.ok(turn);
    await built.bus.edit(HUMAN, GROUP, eventId, "@claude-dev edited", { mentions: [CLAUDE] });
    await waitFor(
      () => turnStore.get(turn.id).trace?.context?.revisionStale === true,
      "revision stale marked",
    );
    release();
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === eventId && item.status === "processed"),
      "turn processed",
    );
    assert.equal(turnStore.get(turn.id).trace.context.revisionStale, true);
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("turn trace records schema and context metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-trace-"));
  try {
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const built = await setup(dir, { busMode: true, turnStore });
    built.mock.emitPrompt = true;
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev trace",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === eventId && item.status === "processed"),
      "turn processed",
    );
    const turn = turnStore.findByTrigger({
      roomId: GROUP,
      threadId: "main",
      triggerEventId: eventId,
      agentId: CLAUDE,
    });
    assert.equal(turn.trace.schemaVersion, 1);
    assert.equal(turn.trace.context.triggerEventId, eventId);
    assert.equal(turn.trace.context.agentId, CLAUDE);
    assert.ok(turn.trace.context.recentCount >= 1);
    assert.equal(turn.trace.prompt, "mock prompt");
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ordinary DONE/BLOCK/FAIL markers invoke task callbacks without taskId and audit resolved ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-reply-bind-"));
  try {
    const replies = ["DONE: 完成普通汇报", "BLOCK: 等待外部依赖", "FAIL: 执行失败", "DONE: 显式任务完成"];
    const calls = { done: [], blocked: [], failed: [] };
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => replies.shift() ?? "PASS",
      onTaskDone: (payload) => {
        calls.done.push(payload);
        return {
          id: payload.taskId ?? "task-resolved-done",
          status: "done",
        };
      },
      onTaskBlocked: (payload) => {
        calls.blocked.push(payload);
        return {
          id: payload.taskId ?? "task-resolved-blocked",
          status: "blocked",
        };
      },
      onTaskFailed: (payload) => {
        calls.failed.push(payload);
        return {
          id: payload.taskId ?? "task-resolved-failed",
          status: "failed",
        };
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 普通完成汇报",
      mentions: [CLAUDE],
    });
    await waitFor(() => calls.done.length === 1, "done callback without taskId");
    assert.equal(calls.done[0].taskId, undefined);
    assert.equal(calls.done[0].roomId, GROUP);
    await waitFor(
      () =>
        thread.messages.some((message) => message.sender === CLAUDE && message.text.includes("完成普通汇报")),
      "done reply delivered",
    );
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 阻塞汇报",
      mentions: [CLAUDE],
    });
    await waitFor(() => calls.blocked.length === 1, "blocked callback without taskId");
    assert.equal(calls.blocked[0].taskId, undefined);
    assert.equal(calls.blocked[0].roomId, GROUP);
    await waitFor(
      () =>
        thread.messages.some((message) => message.sender === CLAUDE && message.text.includes("等待外部依赖")),
      "blocked reply delivered",
    );
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 失败汇报",
      mentions: [CLAUDE],
    });
    await waitFor(() => calls.failed.length === 1, "failed callback without taskId");
    assert.equal(calls.failed[0].taskId, undefined);
    assert.equal(calls.failed[0].roomId, GROUP);
    await waitFor(
      () => thread.messages.some((message) => message.sender === CLAUDE && message.text.includes("执行失败")),
      "failed reply delivered",
    );
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 显式任务完成",
      mentions: [CLAUDE],
      taskId: "task-explicit",
      taskOwner: CLAUDE,
    });
    await waitFor(() => calls.done.length === 2, "explicit taskId wins");
    assert.equal(calls.done[1].taskId, "task-explicit");
    await waitFor(
      () =>
        thread.messages.some((message) => message.sender === CLAUDE && message.text.includes("显式任务完成")),
      "explicit done reply delivered",
    );
    const audits = readFileSync(join(dir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const doneAudits = audits.filter((entry) => entry.kind === "task_done");
    assert.deepEqual(doneAudits.map((entry) => entry.taskId).sort(), ["task-explicit", "task-resolved-done"]);
    assert.ok(
      audits.some((entry) => entry.kind === "task_blocked" && entry.taskId === "task-resolved-blocked"),
    );
    assert.ok(
      audits.some((entry) => entry.kind === "task_failed" && entry.taskId === "task-resolved-failed"),
    );
    assert.equal(
      audits.some(
        (entry) => ["task_done", "task_blocked", "task_failed"].includes(entry.kind) && !entry.taskId,
      ),
      false,
    );
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unresolved or stale task marker callbacks do not emit task transition audits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-reply-unbound-"));
  try {
    const calls = [];
    const { gateway, bus, engine } = await setup(dir, {
      mockReply: () => "DONE: 没有可绑定任务",
      onTaskDone: (payload) => {
        calls.push(payload);
        return null;
      },
    });
    await gateway.start();
    const thread = engine.getThread(GROUP, "main");
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev 汇报",
      mentions: [CLAUDE],
    });
    await waitFor(() => calls.length === 1, "done callback invoked");
    assert.equal(calls[0].taskId, undefined);
    assert.equal(calls[0].roomId, GROUP);
    await waitFor(
      () =>
        thread.messages.some(
          (message) => message.sender === CLAUDE && message.text.includes("没有可绑定任务"),
        ),
      "ordinary reply still posted when unbound",
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
    assert.doesNotMatch(audit, /"kind":"task_done"/);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a strong task completion message auto-closes the task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-autodone-"));
  try {
    const done = [];
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "已落盘 commit abc1234，PASS，worktree clean",
      onTaskDone: (payload) => {
        done.push(payload);
        return { id: payload.taskId, status: "done" };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev deliver",
      mentions: [CLAUDE],
      taskId: "task-1",
      taskOwner: CLAUDE,
    });
    await waitFor(() => done.length === 1, "auto task done");
    assert.equal(done[0].taskId, "task-1");
    assert.equal(done[0].agentId, CLAUDE);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a partial task report does not auto-close the task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-autodone-neg-"));
  try {
    const done = [];
    const { gateway, bus } = await setup(dir, {
      mockReply: () => "已落盘 commit abc1234，但尚未完成，下一步继续",
      onTaskDone: (payload) => {
        done.push(payload);
        return { id: payload.taskId, status: "done" };
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev deliver partial",
      mentions: [CLAUDE],
      taskId: "task-2",
      taskOwner: CLAUDE,
    });
    await sleep(150);
    assert.equal(done.length, 0);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupting a bus turn prevents its late reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-bus-interrupt-"));
  const turnStore = new TurnStore(join(dir, "turns.json"));
  try {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const { gateway, bus, mock } = await setup(dir, {
      turnStore,
      busMode: true,
      beforeReply: () => gate,
      mockReply: () => "late reply must not be sent",
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev slow task", mentions: [CLAUDE] });
    await waitFor(() => mock.calls.length === 1, "bus turn started");
    const result = await gateway.interruptTurn({
      roomId: GROUP,
      threadId: "main",
      agentId: CLAUDE,
      by: HUMAN,
    });
    assert.equal(result.ok, true);
    release();
    await waitFor(() => turnStore.list({ status: "failed" }).length === 1, "interrupted receipt");
    await sleep(100);
    assert.equal(bus.events.filter((event) => event.sender === CLAUDE).length, 0, "late bus reply is fenced");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interrupt during a turn fences the reply: no send, stale_reply audit, failed receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-fence-"));
  const turnStore = new TurnStore(join(dir, "turns.json"));
  try {
    const { gateway, engine, bus, mock } = await setup(dir, {
      turnStore,
      mockReply: () => {
        engine.interrupt(GROUP, "main", HUMAN);
        return "this must not be sent";
      },
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev interrupt me", mentions: [CLAUDE] });
    await waitFor(() => turnStore.list({ status: "failed" }).length === 1, "failed receipt");

    const thread = engine.getThread(GROUP, "main");
    assert.equal(thread.messages.length, 1, "only the human message is in the transcript");
    assert.equal(mock.calls.length, 1);
    assert.equal(
      bus.events.filter((ev) => ev.sender === CLAUDE).length,
      0,
      "the fenced reply never reaches the transport",
    );
    const audit = readFileSync(join(dir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const stale = audit.find((entry) => entry.kind === "stale_reply");
    assert.ok(stale, "stale_reply is audited");
    assert.match(stale.reason, /stale lease/);
    assert.ok(stale.leaseId, "the audit records the fenced lease");
    assert.equal(gateway.mailboxState(GROUP, "main").holder, HUMAN);
    assert.equal(gateway.mailboxState(GROUP, "main").lease, null);

    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncRoom watermarks only new members and removal clears their state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-sync-"));
  try {
    const { users, rooms } = makeUsersRooms();
    rooms.find((r) => r.id === GROUP).members = [HUMAN, CLAUDE];
    const bus = new FakeBus({ users, rooms });
    const built = await createGatewayFromConfig(makeConfig(dir), {
      bus,
      runtimes: new Map([
        [CLAUDE, new MockRuntime({ agentId: CLAUDE })],
        [PEER, new MockRuntime({ agentId: PEER })],
      ]),
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const room = built.engine.rooms.get(GROUP);
    const thread = built.engine.getThread(GROUP, "main");
    assert.equal(room.joinedAt.get(CLAUDE), 0, "pre-existing member keeps the default watermark");

    bus.rooms.get(GROUP).members.push(PEER);
    await built.gateway.syncRoom(GROUP);
    assert.ok(room.members.includes(PEER));
    assert.ok(room.joinedAt.get(PEER) > room.joinedAt.get(CLAUDE), "new member gets a join watermark");
    assert.equal(thread.states.get(PEER), "idle");
    assert.deepEqual(
      room.membershipChanges.map((change) => [change.action, change.id]),
      [["join", PEER]],
      "syncRoom records a join",
    );

    built.engine.requestFloor(GROUP, "main", CLAUDE);
    built.engine.requestFloor(GROUP, "main", PEER);
    assert.equal(thread.floor.holder, CLAUDE);
    assert.ok(thread.floor.queue.some((item) => item.agentId === PEER));

    built.gateway.removeRoomMember(GROUP, PEER);
    assert.ok(!room.members.includes(PEER));
    assert.ok(!room.joinedAt.has(PEER));
    assert.ok(!thread.states.has(PEER));
    assert.ok(!thread.floor.queue.some((item) => item.agentId === PEER));
    assert.equal(thread.floor.holder, CLAUDE);
    assert.deepEqual(
      room.membershipChanges.map((change) => [change.action, change.id]),
      [
        ["join", PEER],
        ["leave", PEER],
      ],
      "removeRoomMember records a leave",
    );

    built.gateway.removeRoomMember(GROUP, CLAUDE);
    assert.equal(thread.floor.holder, null);
    assert.ok(!thread.states.has(CLAUDE));
    await built.gateway.stop();
    await bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("periodic member refresh captures Matrix-side join and leave", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-refresh-"));
  try {
    const { users, rooms } = makeUsersRooms();
    rooms.find((r) => r.id === GROUP).members = [HUMAN, CLAUDE];
    const bus = new FakeBus({ users, rooms });
    const built = await createGatewayFromConfig(makeConfig(dir), {
      bus,
      runtimes: new Map([
        [CLAUDE, new MockRuntime({ agentId: CLAUDE })],
        [PEER, new MockRuntime({ agentId: PEER })],
      ]),
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const room = built.engine.rooms.get(GROUP);
    assert.deepEqual([...room.members].sort(), [HUMAN, CLAUDE].sort());

    built.gateway.memberRefreshMs = 10;
    built.gateway.lastMemberRefreshAt = 0;
    bus.rooms.get(GROUP).members = [HUMAN, PEER];

    await waitFor(
      () => room.members.includes(PEER) && !room.members.includes(CLAUDE),
      "Matrix-side join and leave",
    );
    assert.deepEqual(
      room.membershipChanges.map((change) => [change.action, change.id]),
      [
        ["leave", CLAUDE],
        ["join", PEER],
      ],
    );
    await built.gateway.stop();
    await bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("edits and redactions update the agent transcript without waking anyone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-revise-"));
  try {
    const built = await setup(dir);
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const thread = built.engine.getThread(GROUP, "main");
    const { eventId } = await built.bus.send(HUMAN, GROUP, { text: "@claude-dev original" });
    await waitFor(() => thread.messages.length >= 1, "message");
    await waitFor(() => thread.quiescent, "quiescence");
    const callsBefore = built.mock.calls.length;

    await built.bus.edit(HUMAN, GROUP, eventId, "@claude-dev edited", { mentions: [CLAUDE] });
    await waitFor(
      () => thread.messages.find((message) => message.id === eventId)?.text === "@claude-dev edited",
      "edit applied",
    );
    await sleep(150);
    assert.equal(thread.messages.length, 1, "an edit is not a new message");
    assert.equal(built.mock.calls.length, callsBefore, "an edit must not wake the mentioned agent");

    await built.bus.redact(HUMAN, GROUP, eventId);
    await waitFor(
      () => thread.messages.find((message) => message.id === eventId)?.redacted === true,
      "redaction applied",
    );
    const redacted = thread.messages.find((message) => message.id === eventId);
    assert.equal(redacted.text, "");
    assert.deepEqual(redacted.mentions, []);
    await sleep(100);
    assert.equal(built.mock.calls.length, callsBefore, "a redaction must not wake anyone");

    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offline agent messages persist in the inbox and replay once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-inbox-"));
  try {
    const built = await setup(dir, { busMode: true });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    built.gateway.runtimes.delete(CLAUDE);

    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev while offline",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === eventId && item.status === "pending"),
      "pending inbox",
    );
    assert.equal(built.mock.calls.length, 0, "offline agent must not run");
    await built.gateway.stop();

    // Restart: the durable inbox must survive the gateway process.
    const secondMock = new MockRuntime({ agentId: CLAUDE, reply: () => "PASS" });
    const secondPeer = new ScriptPeer({ agentId: PEER, handler: scripts.reviewer });
    const second = await createGatewayFromConfig(makeConfig(dir), {
      bus: built.bus,
      runtimes: new Map([
        [CLAUDE, secondMock],
        [PEER, secondPeer],
      ]),
      busMode: true,
    });
    await second.gateway.start();
    await waitFor(() => second.engine.rooms.has(GROUP), "room after restart");
    const pending = second.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === eventId);
    assert.equal(pending?.status, "pending", "inbox survives restart");

    const firstReplay = await second.gateway.replayInbox({ agentId: CLAUDE });
    assert.equal(firstReplay.replayed, 1);
    await waitFor(() => secondMock.calls.length >= 1, "replayed turn");
    await waitFor(
      () =>
        second.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === eventId)?.status ===
        "processed",
      "inbox processed after replay",
    );

    const secondReplay = await second.gateway.replayInbox({ agentId: CLAUDE });
    assert.equal(secondReplay.replayed, 0, "processed messages are not replayed");
    await second.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale read inbox records reconcile to failed and retry once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-retry-"));
  try {
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const built = await setup(dir, { busMode: true, turnStore });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev crash",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === eventId && item.status === "processed"),
      "initial processed turn",
    );

    // Simulate a crash after "read" but before the turn receipt settled.
    const record = built.gateway.inbox.get(`${CLAUDE}\n${eventId}`);
    assert.ok(record, "inbox record exists");
    record.status = "read";
    record.reason = null;
    const turn = turnStore.findByTrigger({
      roomId: GROUP,
      threadId: "main",
      triggerEventId: eventId,
      agentId: CLAUDE,
    });
    assert.ok(turn, "turn receipt exists");
    turn.status = "unknown";
    turn.error = "stale after restart";
    turnStore.save();

    assert.equal(built.gateway.reconcileInbox(), 1);
    assert.equal(record.status, "failed");
    assert.equal(record.reason, "stale after restart");

    const callsBefore = built.mock.calls.length;
    const result = await built.gateway.replayInbox({ agentId: CLAUDE, eventId });
    assert.equal(result.replayed, 1);
    await waitFor(() => built.mock.calls.length >= callsBefore + 1, "replayed stale turn");
    await waitFor(() => record.status === "processed", "retry processed");
    assert.equal(turnStore.get(turn.id).attempts, 1);
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivery receipts persist across a gateway restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-delivery-"));
  try {
    const built = await setup(dir, { busMode: true });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev receipt",
      mentions: [CLAUDE],
    });
    await waitFor(() => built.gateway.deliveryFor(eventId)?.[CLAUDE] === "processed", "processed delivery");
    const before = built.gateway.deliveryFor(eventId);
    assert.equal(before[CLAUDE], "processed");
    await built.gateway.stop();

    const secondMock = new MockRuntime({ agentId: CLAUDE, reply: () => "PASS" });
    const secondPeer = new ScriptPeer({ agentId: PEER, handler: scripts.reviewer });
    const second = await createGatewayFromConfig(makeConfig(dir), {
      bus: built.bus,
      runtimes: new Map([
        [CLAUDE, secondMock],
        [PEER, secondPeer],
      ]),
      busMode: true,
    });
    const persisted = second.gateway.deliveryFor(eventId);
    assert.deepEqual(persisted, before, "delivery statuses survive restart");
    await second.gateway.start();
    await second.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-agent lane backpressure leaves overflow pending for replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-backpressure-"));
  try {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const built = await setup(dir, { busMode: true, beforeReply: () => gate });
    built.gateway.maxLaneDepth = 1;
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");

    const first = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev first",
      mentions: [CLAUDE],
    });
    await waitFor(() => built.mock.calls.length === 1, "first turn started");
    const second = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev second",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some(
            (item) =>
              item.eventId === second.eventId && item.status === "pending" && item.reason === "queue_full",
          ),
      "overflow pending",
    );
    assert.equal(built.mock.calls.length, 1, "overflow must not start a turn");

    release();
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === first.eventId)
          ?.status === "processed",
      "first turn processed",
    );
    await waitFor(() => !built.gateway.busLaneDepth.has(CLAUDE), "lane drained");

    const replay = await built.gateway.replayInbox({ agentId: CLAUDE, eventId: second.eventId });
    assert.equal(replay.replayed, 1);
    await waitFor(() => built.mock.calls.length >= 2, "overflow replayed");
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === second.eventId)
          ?.status === "processed",
      "overflow processed",
    );
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autoReplay opt-in drains a pending inbox once a runtime is available", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-autoreplay-"));
  try {
    const built = await setup(dir, {
      busMode: true,
      autoReplay: true,
      autoReplayIntervalMs: 0,
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    built.gateway.runtimes.delete(CLAUDE);

    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev auto replay",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === eventId && item.status === "pending"),
      "pending while offline",
    );
    assert.equal(built.mock.calls.length, 0, "offline agent must not run");

    built.gateway.runtimes.set(CLAUDE, built.mock);
    await waitFor(() => built.mock.calls.length >= 1, "auto replayed");
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === eventId)?.status ===
        "processed",
      "auto replay processed",
    );
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autoRetry opt-in retries a failed turn once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-autoretry-"));
  try {
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const built = await setup(dir, {
      busMode: true,
      turnStore,
      autoRetry: true,
      autoRetryIntervalMs: 0,
      maxAutoRetries: 1,
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev auto retry",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === eventId && item.status === "processed"),
      "initial processed turn",
    );

    const record = built.gateway.inbox.get(`${CLAUDE}\n${eventId}`);
    assert.ok(record, "inbox record exists");
    record.status = "failed";
    record.reason = "test failure";
    record.attempts = 0;
    const turn = turnStore.findByTrigger({
      roomId: GROUP,
      threadId: "main",
      triggerEventId: eventId,
      agentId: CLAUDE,
    });
    assert.ok(turn, "turn receipt exists");
    turn.status = "unknown";
    turn.error = "test failure";
    turnStore.save();

    const before = built.mock.calls.length;
    await waitFor(() => built.mock.calls.length >= before + 1, "auto retried");
    await waitFor(() => record.status === "processed", "retry processed");
    assert.equal(record.attempts, 1);
    assert.equal(turnStore.get(turn.id).attempts, 1);
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACK acknowledges a message without posting a room message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-ack-"));
  try {
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const acks = [];
    const built = await setup(dir, {
      busMode: true,
      turnStore,
      onEvent: (event) => {
        if (event.type === "ack") acks.push(event);
      },
      mockReply: (envelope) => `ACK: ${envelope.message.id}`,
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const before = built.gateway.engine.getThread(GROUP, "main").messages.length;
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev ack this",
      mentions: [CLAUDE],
    });
    await waitFor(() => acks.length === 1, "ack event");
    assert.equal(acks[0].messageId, eventId);
    assert.equal(built.gateway.engine.getThread(GROUP, "main").messages.length, before + 1);
    const turn = turnStore.findByTrigger({
      roomId: GROUP,
      threadId: "main",
      triggerEventId: eventId,
      agentId: CLAUDE,
    });
    assert.equal(turn?.status, "sent");
    assert.equal(turn?.outboundEventId, null);
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === eventId)?.status ===
        "processed",
      "ack processed inbox",
    );
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external ACK marker matches gateway ACK event, delivery and inbox-close semantics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-ack-parity-"));
  try {
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const acks = [];
    const built = await setup(dir, {
      busMode: true,
      turnStore,
      onEvent: (event) => {
        if (event.type === "ack") acks.push(event);
      },
      mockReply: (envelope) => `ACK: ${envelope.message.id}`,
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const thread = built.engine.getThread(GROUP, "main");
    const initialMessages = thread.messages.length;
    const gwTrigger = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev ack gateway",
      mentions: [CLAUDE],
    });
    await waitFor(() => acks.length === 1 && acks[0].messageId === gwTrigger.eventId, "gateway ack");
    assert.equal(thread.messages.length, initialMessages + 1, "gateway ACK posts no room message");
    const gwTurn = turnStore.findByTrigger({
      roomId: GROUP,
      threadId: "main",
      triggerEventId: gwTrigger.eventId,
      agentId: CLAUDE,
    });
    assert.equal(gwTurn?.status, "sent");
    assert.equal(gwTurn?.outboundEventId, null);
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === gwTrigger.eventId)
          ?.status === "processed",
      "gateway ACK closes inbox",
    );
    assert.equal(built.gateway.deliveryFor(gwTrigger.eventId)?.[CLAUDE], "processed");

    assert.equal(built.gateway.setDriver(CLAUDE, "external").ok, true);
    const extTrigger = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev ack external",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === extTrigger.eventId)
          ?.reason === "external_driver",
      "external wake pending",
    );
    const beforeExtAck = thread.messages.length;
    const result = await built.gateway.externalSend(CLAUDE, {
      roomId: GROUP,
      text: `ACK: ${extTrigger.eventId}`,
      correlationId: "ext-ack-1",
    });
    assert.equal(result.action, "ack");
    assert.equal(result.sent, false);
    assert.equal(result.eventId, null);
    await waitFor(() => acks.length === 2, "external ack event");
    assert.equal(acks[1].messageId, extTrigger.eventId);
    assert.equal(acks[1].agentId, acks[0].agentId);
    assert.equal(acks[1].roomId, acks[0].roomId);
    assert.equal(acks[1].threadId, acks[0].threadId);
    assert.equal(acks[1].turnId, null);
    assert.equal(thread.messages.length, beforeExtAck, "external ACK posts no room message");
    assert.equal(built.gateway.deliveryFor(extTrigger.eventId)?.[CLAUDE], "processed");
    assert.equal(
      built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === extTrigger.eventId)
        ?.status,
      "processed",
    );
    assert.equal(
      turnStore.findByTrigger({
        roomId: GROUP,
        threadId: "main",
        triggerEventId: extTrigger.eventId,
        agentId: CLAUDE,
      }),
      null,
      "external driver ACK creates no turn",
    );
    const auditLines = readFileSync(join(dir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const ackAudits = auditLines.filter((entry) => entry.kind === "message_ack");
    assert.deepEqual(
      ackAudits.map((entry) => entry.messageId),
      [gwTrigger.eventId, extTrigger.eventId],
    );
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto replay skips external-driver pending inbox but manual replay still runs it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-external-replay-"));
  try {
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const built = await setup(dir, {
      busMode: true,
      turnStore,
      autoReplay: true,
      autoReplayIntervalMs: 50,
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    assert.equal(built.gateway.setDriver(CLAUDE, "external").ok, true);
    const { eventId } = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev queued while external",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === eventId)?.reason ===
        "external_driver",
      "external pending inbox",
    );
    assert.equal(built.gateway.setDriver(CLAUDE, "gateway").ok, true);
    await sleep(300);
    assert.equal(built.mock.calls.length, 0, "auto replay must not start a turn");
    assert.equal(
      turnStore.findByTrigger({
        roomId: GROUP,
        threadId: "main",
        triggerEventId: eventId,
        agentId: CLAUDE,
      }),
      null,
    );
    const record = built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === eventId);
    assert.equal(record.status, "pending");
    assert.equal(record.reason, "external_driver");
    const auto = await built.gateway.replayInbox({
      agentId: CLAUDE,
      statuses: ["pending"],
      reason: "auto_replay",
    });
    assert.equal(auto.replayed, 0);
    assert.equal(auto.skipped, 0);
    assert.equal(built.mock.calls.length, 0);
    const manual = await built.gateway.replayInbox({
      agentId: CLAUDE,
      eventId,
      reason: "replay",
    });
    assert.equal(manual.replayed, 1, JSON.stringify(manual));
    await waitFor(() => built.mock.calls.length === 1, "manual replay starts turn");
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto replay is not starved by protected external pending rows ahead of the limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-external-replay-starvation-"));
  try {
    const built = await setup(dir, { busMode: true });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    assert.equal(built.gateway.setDriver(CLAUDE, "external").ok, true);
    const protectedIds = [];
    for (let index = 0; index < 10; index += 1) {
      const { eventId } = await built.bus.send(HUMAN, GROUP, {
        text: `@claude-dev protected external ${index}`,
        mentions: [CLAUDE],
      });
      protectedIds.push(eventId);
    }
    await waitFor(() => {
      const pending = built.gateway.inboxList({ agentId: CLAUDE, status: "pending" });
      return pending.length === 10 && pending.every((record) => record.reason === "external_driver");
    }, "10 protected external pending rows");
    assert.equal(built.gateway.setDriver(CLAUDE, "gateway").ok, true);
    built.gateway.drainingAgents.add(CLAUDE);
    let normalId;
    try {
      const sent = await built.bus.send(HUMAN, GROUP, {
        text: "@claude-dev normal pending behind protected rows",
        mentions: [CLAUDE],
      });
      normalId = sent.eventId;
      await waitFor(
        () =>
          built.gateway.inboxList({ agentId: CLAUDE }).find((record) => record.eventId === normalId)
            ?.status === "pending",
        "normal pending row",
      );
    } finally {
      built.gateway.drainingAgents.delete(CLAUDE);
    }
    const first = await built.gateway.replayInbox({
      agentId: CLAUDE,
      limit: 10,
      statuses: ["pending"],
      reason: "auto_replay",
    });
    assert.equal(first.replayed, 1, JSON.stringify(first));
    await waitFor(() => built.mock.calls.length === 1, "normal pending replayed");
    const after = built.gateway.inboxList({ agentId: CLAUDE });
    for (const id of protectedIds) {
      const record = after.find((item) => item.eventId === id);
      assert.equal(record.status, "pending");
      assert.equal(record.reason, "external_driver");
    }
    const second = await built.gateway.replayInbox({
      agentId: CLAUDE,
      limit: 10,
      statuses: ["pending"],
      reason: "auto_replay",
    });
    assert.equal(second.replayed, 0, "repeated auto_replay stays starved-free");
    assert.equal(built.mock.calls.length, 1);
    const manual = await built.gateway.replayInbox({
      agentId: CLAUDE,
      eventId: protectedIds[0],
      reason: "replay",
    });
    assert.equal(manual.replayed, 1, JSON.stringify(manual));
    await waitFor(() => built.mock.calls.length === 2, "manual replay of protected row");
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ingress queue waits when pendingQueue reaches maxQueueDepth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-queue-"));
  try {
    const built = await setup(dir, { busMode: true });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    built.gateway.maxQueueDepth = 1;
    built.gateway.pendingQueue = 1;
    assert.deepEqual(built.gateway.queueState(), { pending: 1, max: 1 });

    const wait = built.gateway.waitForQueueSlot();
    const early = await Promise.race([wait.then(() => "done"), sleep(80).then(() => "waiting")]);
    assert.equal(early, "waiting");
    built.gateway.pendingQueue = 0;
    await wait;
    assert.deepEqual(built.gateway.queueState(), { pending: 0, max: 1 });
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("messages arriving while a turn runs coalesce to the latest trigger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-coalesce-"));
  try {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const built = await setup(dir, { busMode: true, beforeReply: () => gate });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");

    const first = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev first",
      mentions: [CLAUDE],
    });
    await waitFor(() => built.mock.calls.length === 1, "first turn started");
    const second = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev second",
      mentions: [CLAUDE],
    });
    const third = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev third",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === second.eventId && item.reason === "coalesced"),
      "second coalesced",
    );
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some(
            (item) =>
              item.eventId === third.eventId && item.status === "pending" && item.reason === "coalesced",
          ),
      "third pending",
    );
    assert.equal(built.mock.calls.length, 1, "coalesced messages must not start extra turns");

    release();
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === third.eventId)
          ?.status === "processed",
      "latest trigger processed",
    );
    assert.equal(built.mock.calls.length, 2, "only one follow-up turn runs");
    await waitFor(
      () =>
        built.gateway.inboxList({ agentId: CLAUDE }).find((item) => item.eventId === first.eventId)
          ?.status === "processed",
      "first processed",
    );
    await built.gateway.stop();
    await built.bus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("human direct @ mentions survive coalescing and are listed for per-item replies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-direct-mention-coalesce-"));
  let built = null;
  let release = null;
  try {
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const envelopes = [];
    built = await setup(dir, {
      busMode: true,
      beforeReply: () => gate,
      mockReply: (envelope) => {
        envelopes.push(envelope);
        return "收到";
      },
    });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");

    const first = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev first question",
      mentions: [CLAUDE],
    });
    await waitFor(() => built.mock.calls.length === 1, "first turn started");
    const second = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev second question",
      mentions: [CLAUDE],
    });
    const third = await built.bus.send(HUMAN, GROUP, {
      text: "@claude-dev third question",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .some((item) => item.eventId === second.eventId && item.status === "pending"),
      "second protected pending",
    );
    const inboxMid = built.gateway.inboxList({ agentId: CLAUDE });
    assert.equal(
      inboxMid.find((item) => item.eventId === second.eventId)?.reason,
      "coalesced",
      "human direct mention stays pending instead of skipped",
    );
    assert.equal(
      inboxMid.find((item) => item.eventId === third.eventId)?.reason,
      "coalesced",
      "third direct mention stays pending",
    );
    let coalescedEvent = null;
    await waitFor(() => {
      try {
        const rows = readFileSync(join(dir, "audit.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        coalescedEvent = rows.find(
          (event) => event.kind === "turn_coalesced" && event.eventId === third.eventId,
        );
        return Boolean(coalescedEvent);
      } catch {
        return false;
      }
    }, "turn_coalesced audit recorded");
    assert.equal(coalescedEvent.protectedMentions, 2);
    assert.deepEqual(coalescedEvent.protectedEventIds, [second.eventId, third.eventId]);

    release();
    await waitFor(() => built.mock.calls.length === 2, "one coalesced follow-up turn");
    await waitFor(
      () =>
        built.gateway
          .inboxList({ agentId: CLAUDE })
          .filter((item) => [second.eventId, third.eventId].includes(item.eventId))
          .every((item) => item.status === "processed"),
      "follow-up processed",
    );
    const followUp = envelopes[1];
    assert.equal(followUp.message.id, third.eventId, "latest direct mention is the trigger");
    assert.deepEqual(
      (followUp.pendingDirectMentions ?? []).map((item) => item.id),
      [second.eventId, third.eventId],
      "unanswered human direct mentions are captured for the follow-up",
    );
    const processed = built.gateway.inboxList({ agentId: CLAUDE });
    for (const eventId of [first.eventId, second.eventId, third.eventId]) {
      assert.equal(processed.find((item) => item.eventId === eventId)?.status, "processed");
    }
  } finally {
    release?.();
    if (built) {
      await built.gateway.stop().catch(() => {});
      await built.bus.close().catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("turn execution is passed to the runtime and recorded in the trace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-exec-"));
  try {
    const seen = [];
    const runtime = {
      async ensureSession() {
        return { key: "s" };
      },
      async *send(session, envelope, execution) {
        seen.push(execution);
        yield { type: "turn_end", text: "PASS" };
      },
      async interrupt() {},
      async close() {},
      async health() {
        return [];
      },
    };
    const turnStore = new TurnStore(join(dir, "turns.json"));
    const { gateway, bus } = await setup(dir, {
      runtimes: new Map([[CLAUDE, runtime]]),
      turnStore,
      executionProvider: ({ agentId }) => ({
        execution: {
          taskId: "task-1",
          workspaceId: "ws",
          cwd: "/tmp/ws",
          mode: "rw",
          claimEpoch: 3,
          readOnly: false,
          extraArgs: [],
        },
        claimantAgentId: agentId,
        blocker: null,
      }),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev go",
      mentions: [CLAUDE],
      taskId: "task-1",
    });
    await waitFor(() => seen.length > 0, "execution passed to runtime");
    assert.equal(seen[0].cwd, "/tmp/ws");
    assert.equal(seen[0].claimEpoch, 3);
    await waitFor(
      () => turnStore.list({ agentId: CLAUDE, limit: 1 })[0]?.trace?.context?.workspaceId === "ws",
      "trace context",
    );
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bystander failure does not block the claimed task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-bystander-"));
  try {
    const blocked = [];
    const events = [];
    const failing = {
      async ensureSession() {
        return { key: "p" };
      },
      async *send() {
        throw new Error("boom");
      },
      async interrupt() {},
      async close() {},
      async health() {
        return [];
      },
    };
    const { gateway, bus } = await setup(dir, {
      runtimes: new Map([[PEER, failing]]),
      onTaskBlocked: (payload) => {
        blocked.push(payload);
        return { id: payload.taskId };
      },
      onEvent: (event) => events.push(event),
      executionProvider: () => ({ execution: null, claimantAgentId: CLAUDE, blocker: null }),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@script-peer review",
      mentions: [PEER],
      taskId: "task-1",
    });
    await waitFor(
      () => events.some((event) => event.type === "turn_failed" && event.agentId === PEER),
      "peer failure",
    );
    assert.equal(blocked.length, 0);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lease renewal fires during a long turn and release fires on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-lease-"));
  try {
    const renewals = [];
    const releases = [];
    const failing = {
      async ensureSession() {
        return { key: "s" };
      },
      async *send() {
        await sleep(35);
        throw new Error("boom");
      },
      async interrupt() {},
      async close() {},
      async health() {
        return [];
      },
    };
    const { gateway, bus } = await setup(dir, {
      runtimes: new Map([[CLAUDE, failing]]),
      leaseRenewMs: 10,
      executionProvider: () => ({
        execution: {
          taskId: "task-1",
          workspaceId: "ws",
          cwd: "/tmp/ws",
          mode: "rw",
          claimEpoch: 5,
          readOnly: false,
          extraArgs: [],
        },
        claimantAgentId: CLAUDE,
        blocker: null,
      }),
      onLeaseRenew: (payload) => renewals.push(payload),
      onLeaseRelease: (payload) => releases.push(payload),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev go",
      mentions: [CLAUDE],
      taskId: "task-1",
    });
    await waitFor(() => releases.length > 0, "lease release");
    assert.ok(renewals.length >= 2);
    assert.equal(releases[0].taskId, "task-1");
    assert.equal(releases[0].claimEpoch, 5);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task actions carry the execution claim epoch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-epoch-"));
  try {
    const done = [];
    const runtime = {
      async ensureSession() {
        return { key: "s" };
      },
      async *send() {
        yield { type: "turn_end", text: "DONE: ok" };
      },
      async interrupt() {},
      async close() {},
      async health() {
        return [];
      },
    };
    const { gateway, bus } = await setup(dir, {
      runtimes: new Map([[CLAUDE, runtime]]),
      onTaskDone: (payload) => {
        done.push(payload);
        return { id: payload.taskId, status: "done" };
      },
      executionProvider: () => ({
        execution: {
          taskId: "task-1",
          workspaceId: "ws",
          cwd: "/tmp/ws",
          mode: "rw",
          claimEpoch: 3,
          readOnly: false,
          extraArgs: [],
        },
        claimantAgentId: CLAUDE,
        blocker: null,
      }),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev finish",
      mentions: [CLAUDE],
      taskId: "task-1",
    });
    await waitFor(() => done.length > 0, "task done callback");
    assert.equal(done[0].claimEpoch, 3);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed lease renewal fails the turn and releases the lease", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-leaselost-"));
  try {
    const releases = [];
    const runtime = {
      async ensureSession() {
        return { key: "s" };
      },
      async *send() {
        yield { type: "text_delta", text: "working" };
        await sleep(20);
        yield { type: "turn_end", text: "late" };
      },
      async interrupt() {},
      async close() {},
      async health() {
        return [];
      },
    };
    const { gateway, bus } = await setup(dir, {
      runtimes: new Map([[CLAUDE, runtime]]),
      executionProvider: () => ({
        execution: {
          taskId: "task-1",
          workspaceId: "ws",
          cwd: "/tmp/ws",
          mode: "rw",
          claimEpoch: 1,
          readOnly: false,
          extraArgs: [],
        },
        claimantAgentId: CLAUDE,
        blocker: null,
      }),
      onLeaseRenew: async () => {
        throw new Error("stale lease");
      },
      onLeaseRelease: (payload) => releases.push(payload),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev go",
      mentions: [CLAUDE],
      taskId: "task-1",
    });
    await waitFor(() => releases.length > 0, "lease release");
    assert.equal(releases[0].reason, "lease_lost");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a synchronous failed lease renewal fails the turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-leaselost-sync-"));
  try {
    const releases = [];
    const runtime = {
      async ensureSession() {
        return { key: "s" };
      },
      async *send() {
        yield { type: "text_delta", text: "working" };
      },
      async interrupt() {},
      async close() {},
      async health() {
        return [];
      },
    };
    const { gateway, bus } = await setup(dir, {
      runtimes: new Map([[CLAUDE, runtime]]),
      executionProvider: () => ({
        execution: {
          taskId: "task-1",
          workspaceId: "ws",
          cwd: "/tmp/ws",
          mode: "rw",
          claimEpoch: 1,
          readOnly: false,
          extraArgs: [],
        },
        claimantAgentId: CLAUDE,
        blocker: null,
      }),
      onLeaseRenew: () => ({ ok: false, error: "stale lease" }),
      onLeaseRelease: (payload) => releases.push(payload),
    });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev go",
      mentions: [CLAUDE],
      taskId: "task-1",
    });
    await waitFor(() => releases.length > 0, "lease release");
    assert.equal(releases[0].reason, "lease_lost");
    await gateway.stop();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may hold the child's cwd briefly.
    }
  }
});

test("room_ready audit keeps its own kind instead of the room kind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-room-ready-"));
  try {
    const events = [];
    const { gateway } = await setup(dir, {
      audit: { write: (event) => events.push(event) },
    });
    await gateway.start();
    await waitFor(() => events.some((event) => event.kind === "room_ready"), "room_ready audit");
    const ready = events.filter((event) => event.kind === "room_ready");
    assert.ok(ready.some((event) => event.roomId === GROUP && event.roomKind === "group"));
    assert.ok(ready.some((event) => event.roomId === DM && event.roomKind === "dm"));
    assert.equal(
      events.some((event) => event.kind === "dm" || event.kind === "group"),
      false,
      "room kind must not shadow the audit event kind",
    );
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent DM room seed is sent by the gateway, syncs membership and wakes the mentioned target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-room-seed-"));
  const NEW_ROOM = "!agent-dm:fake";
  let busRef = null;
  let racePrepared = false;
  try {
    const { gateway, bus, engine } = await setup(dir, {
      busMode: true,
      // Simulate the creation race: the gateway discovers the room while only
      // the creator and requester are joined, then the target joins later.
      beforeReply: async (envelope) => {
        if (envelope.message.roomId !== GROUP || racePrepared) return;
        racePrepared = true;
        busRef.rooms.set(NEW_ROOM, {
          id: NEW_ROOM,
          kind: "dm",
          name: "私聊-script-peer",
          members: [HUMAN, CLAUDE],
        });
        busRef.append({ roomId: NEW_ROOM, sender: HUMAN, text: "early-room-discovery" });
        const deadline = Date.now() + 2000;
        while (!(engine.rooms.has(NEW_ROOM) && engine.rooms.get(NEW_ROOM).members.length === 2)) {
          if (Date.now() > deadline) throw new Error("gateway did not discover the partial room");
          await sleep(10);
        }
        busRef.rooms.get(NEW_ROOM).members.push(PEER);
      },
      mockReply: (envelope) =>
        envelope.message.roomId === GROUP ? "REQUEST_ROOM: dm @script-peer hello peer" : "PASS",
      roomMetaProvider: (roomId) =>
        roomId === NEW_ROOM
          ? {
              kind: engine.rooms.get(NEW_ROOM)?.kind === "dm" ? "dm" : "group",
              speakingMode: "lead",
              leaderId: CLAUDE,
            }
          : null,
      onRoomRequest: async () => ({
        room: { id: NEW_ROOM, name: "私聊-script-peer" },
        existing: false,
        seed: { text: "hello peer", mentions: [PEER], intent: "chat" },
      }),
    });
    busRef = bus;
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev open a DM", mentions: [CLAUDE] });
    await waitFor(
      () =>
        bus.events.some((ev) => ev.roomId === NEW_ROOM && ev.sender === CLAUDE && ev.text === "hello peer"),
      "agent seed message sent through the gateway",
    );
    await waitFor(
      () => bus.events.some((ev) => ev.roomId === NEW_ROOM && ev.sender === PEER),
      "mentioned target woken by the seed",
    );
    const seed = bus.events.find(
      (ev) => ev.roomId === NEW_ROOM && ev.sender === CLAUDE && ev.text === "hello peer",
    );
    assert.deepEqual(seed.mentions, [PEER]);
    // The engine transcript contains both the seed and the target's reply.
    const thread = engine.getThread(NEW_ROOM, "main");
    assert.ok(thread.messages.some((msg) => msg.sender === CLAUDE && msg.text === "hello peer"));
    assert.ok(thread.messages.some((msg) => msg.sender === PEER));
    assert.equal(
      bus.events.filter((ev) => ev.roomId === NEW_ROOM && ev.sender === CLAUDE && ev.text === "hello peer")
        .length,
      1,
      "seed must not be duplicated by the agent echo skip",
    );
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repeated REQUEST_ROOM into an existing DM sends the reason and wakes the target again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-room-seed-existing-"));
  const NEW_ROOM = "!agent-dm-existing:fake";
  let busRef = null;
  let created = false;
  let requests = 0;
  try {
    const { gateway, bus, engine } = await setup(dir, {
      busMode: true,
      mockReply: (envelope) => {
        if (envelope.message.roomId !== GROUP) return "PASS";
        requests += 1;
        return requests === 1
          ? "REQUEST_ROOM: dm @script-peer hello peer"
          : "REQUEST_ROOM: dm @script-peer follow up";
      },
      roomMetaProvider: (roomId) =>
        roomId === NEW_ROOM ? { kind: "group", speakingMode: "lead", leaderId: CLAUDE } : null,
      onRoomRequest: async () => {
        if (!created) {
          created = true;
          busRef.rooms.set(NEW_ROOM, {
            id: NEW_ROOM,
            kind: "group",
            name: "私聊-script-peer",
            members: [HUMAN, CLAUDE, PEER],
          });
        }
        return {
          room: { id: NEW_ROOM, name: "私聊-script-peer" },
          existing: requests > 1,
          seed: {
            text: requests === 1 ? "hello peer" : "follow up",
            mentions: [PEER],
            intent: "chat",
          },
        };
      },
    });
    busRef = bus;
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev open a DM", mentions: [CLAUDE] });
    await waitFor(
      () =>
        bus.events.some((ev) => ev.roomId === NEW_ROOM && ev.sender === CLAUDE && ev.text === "hello peer"),
      "first seed sent",
    );
    await waitFor(
      () => bus.events.some((ev) => ev.roomId === NEW_ROOM && ev.sender === PEER),
      "first target wake",
    );
    const peerRepliesBefore = bus.events.filter((ev) => ev.roomId === NEW_ROOM && ev.sender === PEER).length;
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev follow up in the DM", mentions: [CLAUDE] });
    await waitFor(
      () =>
        bus.events.some((ev) => ev.roomId === NEW_ROOM && ev.sender === CLAUDE && ev.text === "follow up"),
      "second seed sent to existing room",
    );
    await waitFor(
      () =>
        bus.events.filter((ev) => ev.roomId === NEW_ROOM && ev.sender === PEER).length > peerRepliesBefore,
      "target woken again by the repeated REQUEST_ROOM",
    );
    const claudeSeeds = bus.events.filter((ev) => ev.roomId === NEW_ROOM && ev.sender === CLAUDE);
    assert.deepEqual(
      claudeSeeds.map((ev) => ev.text),
      ["hello peer", "follow up"],
    );
    assert.deepEqual(
      claudeSeeds.map((ev) => ev.mentions),
      [[PEER], [PEER]],
    );
    assert.equal(engine.rooms.has(NEW_ROOM), true);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("human text @ fallback resolves room members when m.mentions is empty and does not guess ambiguous aliases", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-mention-fallback-"));
  try {
    const { gateway, bus, engine, mock } = await setup(dir, { mockReply: () => "收到" });
    engine.agents.get(CLAUDE).displayName = "Claude Dev";
    engine.agents.get(CLAUDE).role = "coder";
    engine.agents.get(CLAUDE).roles = ["coder"];
    engine.agents.get(PEER).displayName = "Peer Reviewer";
    engine.agents.get(PEER).role = "reviewer";
    engine.agents.get(PEER).roles = ["reviewer"];
    await gateway.start();
    // Display-name alias resolves when unique.
    await bus.clientFor(HUMAN).send(GROUP, { text: "@Claude Dev please check" });
    await waitFor(() => mock.calls.length > 0, "display-name mention wakes claude");
    // Role alias resolves when unique.
    const afterDisplay = mock.calls.length;
    await bus.clientFor(HUMAN).send(GROUP, { text: "@coder take a look" });
    await waitFor(() => mock.calls.length > afterDisplay, "role alias wakes claude");
    // Duplicate display name and duplicate role alias are ambiguous: no guess.
    engine.agents.get(CLAUDE).displayName = "Pilot";
    engine.agents.get(PEER).displayName = "Pilot";
    engine.agents.get(PEER).role = "coder";
    engine.agents.get(PEER).roles = ["coder", "reviewer"];
    const callsBefore = mock.calls.length;
    await bus.clientFor(HUMAN).send(GROUP, { text: "@Pilot ping" });
    await bus.clientFor(HUMAN).send(GROUP, { text: "@coder ping" });
    await sleep(150);
    assert.equal(mock.calls.length, callsBefore, "ambiguous aliases must not wake anyone");
    assert.equal(
      bus.events.some((ev) => ev.sender === PEER),
      false,
      "ambiguous aliases must not wake the other agent either",
    );
    // Unique Matrix localpart still resolves even with duplicate display names.
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev localpart ping" });
    await waitFor(() => mock.calls.length > callsBefore, "unique localpart still resolves");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a DM trigger coalesced while the agent is busy in another room still runs once idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-cross-room-coalesce-"));
  const AGENT_DM = "!agent-dm-claude:fake";
  const auditEvents = [];
  let releaseGroup;
  const groupGate = new Promise((resolve) => {
    releaseGroup = resolve;
  });
  let groupStarted = false;
  try {
    const { gateway, bus } = await setup(dir, {
      busMode: true,
      audit: { write: (event) => auditEvents.push(event) },
      beforeReply: async (envelope) => {
        if (envelope.message.roomId === GROUP && !groupStarted) {
          groupStarted = true;
          await groupGate;
        }
      },
      mockReply: (envelope) =>
        envelope.message.roomId === GROUP
          ? "group done"
          : envelope.message.roomId === AGENT_DM
            ? "dm reply"
            : "PASS",
    });
    bus.rooms.set(AGENT_DM, { id: AGENT_DM, kind: "dm", name: "claude dm", members: [HUMAN, CLAUDE] });
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev slow task", mentions: [CLAUDE] });
    await waitFor(() => groupStarted, "group turn started");
    // While CLAUDE is busy in GROUP, a DM message wakes CLAUDE in another room.
    await bus.clientFor(HUMAN).send(AGENT_DM, { text: "hello in dm", mentions: [] });
    await waitFor(
      () =>
        auditEvents.some(
          (ev) => ev.kind === "turn_coalesced" && ev.roomId === AGENT_DM && ev.agentId === CLAUDE,
        ),
      "DM trigger coalesced while busy",
    );
    releaseGroup();
    await waitFor(
      () =>
        bus.events.some(
          (ev) =>
            ev.roomId === AGENT_DM && ev.sender === CLAUDE && String(ev.text ?? "").includes("dm reply"),
        ),
      "coalesced DM turn runs after the busy room turn",
      5000,
    );
    await waitFor(
      () =>
        bus.events.some(
          (ev) => ev.roomId === GROUP && ev.sender === CLAUDE && String(ev.text ?? "").includes("group done"),
        ),
      "group turn completed",
    );
    await gateway.stop();
  } finally {
    releaseGroup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("self-check signals classify addressed/ambiguous and L1 replay uses the original trigger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-self-check-"));
  const auditEvents = [];
  const turnStore = new TurnStore(join(dir, "turns.json"));
  let replayedEnvelope = null;
  let gatewayRef = null;
  try {
    const { gateway, bus, mock } = await setup(dir, {
      busMode: true,
      turnStore,
      audit: { write: (event) => auditEvents.push(event) },
      mockReply: (envelope) => {
        replayedEnvelope = envelope;
        return "PASS";
      },
    });
    gatewayRef = gateway;
    await gateway.start();
    assert.equal(gateway.selfCheckSignals(CLAUDE, { since: 0 }).count, 0, "no signals initially");
    const deprecated = await gateway.selfCheck(CLAUDE, { roomId: GROUP, reason: "unread_messages" });
    assert.equal(deprecated.woken, false);
    assert.equal(deprecated.reason, "deprecated");
    const scriptReplay = await gateway.selfCheckReplay(PEER, { eventId: "missing", roomId: GROUP });
    assert.equal(scriptReplay.replayed, false);
    assert.equal(scriptReplay.reason, "script_runtime");

    await bus.clientFor(HUMAN).send(GROUP, { text: "ambient status update", mentions: [] });
    await waitFor(
      () => gateway.selfCheckSignals(CLAUDE, { since: 0 }).count === 1,
      "unread message recorded as a signal",
    );
    const signals = gateway.selfCheckSignals(CLAUDE, { since: 0 });
    assert.equal(signals.count, 1);
    assert.equal(signals.mentions, 0);
    assert.equal(signals.actionableCount, 0);
    assert.equal(signals.addressedCount, 0);
    assert.equal(signals.ambiguousCount, 0);
    assert.equal(signals.roomDetails[0].actionable, 0);
    assert.equal(signals.roomDetails[0].addressed, 0);
    assert.equal(signals.roomDetails[0].ambiguous, 0);
    assert.equal(signals.roomDetails[0].lastMessageAt > 0, true);
    assert.deepEqual(signals.rooms, [GROUP]);
    assert.equal(signals.latest.text, "ambient status update");
    assert.equal(gateway.selfCheckSignals(CLAUDE, { since: signals.latest.createdAt }).count, 0);
    assert.equal(mock.calls.length, 0, "silent message did not wake the agent normally");
    const ambientId = signals.latest.id;
    const ignoredAmbient = await gateway.selfCheckReplay(CLAUDE, {
      eventId: ambientId,
      roomId: GROUP,
      threadId: "main",
    });
    assert.equal(ignoredAmbient.replayed, false);
    assert.equal(ignoredAmbient.reason, "not_addressed");

    // Another agent's request without an @ is ambiguous (L2-only), never L1.
    await bus.clientFor(HUMAN).send(GROUP, {
      text: "anyone can help?",
      mentions: [],
      intent: "ask_human",
    });
    await waitFor(
      () => gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousCount === 1,
      "ambiguous request classified",
    );
    const ambiguousSignals = gateway.selfCheckSignals(CLAUDE, { since: 0 });
    assert.equal(ambiguousSignals.addressedCount, 0);
    assert.equal(ambiguousSignals.ambiguousCount, 1);
    assert.equal(ambiguousSignals.roomDetails[0].addressed, 0);
    assert.equal(ambiguousSignals.roomDetails[0].ambiguous, 1);
    const ambiguousId = ambiguousSignals.ambiguousMessages[0].id;
    const ignoredAmbiguous = await gateway.selfCheckReplay(CLAUDE, {
      eventId: ambiguousId,
      roomId: GROUP,
      threadId: "main",
    });
    assert.equal(ignoredAmbiguous.replayed, false);
    assert.equal(ignoredAmbiguous.reason, "not_addressed");
    assert.equal(mock.calls.length, 0, "no LLM request without an addressed signal");
    assert.equal(
      bus.events.some((ev) => ev.sender === CLAUDE || ev.sender === PEER),
      false,
      "no agent replied to ambient/ambiguous messages",
    );

    // Ingest a direct mention while the agent is paused so no turn is created;
    // resuming leaves an addressed unread message that L1 replays once.
    gateway.engine.agents.get(CLAUDE).paused = true;
    const mention = await bus.clientFor(HUMAN).send(GROUP, {
      text: "please handle this",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        gateway
          .inboxList({ agentId: CLAUDE })
          .some((record) => record.eventId === mention.eventId && record.status === "skipped"),
      "paused ingest skipped without a turn",
    );
    gateway.engine.agents.get(CLAUDE).paused = false;
    const addressed = gateway.selfCheckSignals(CLAUDE, { since: 0 });
    assert.equal(addressed.addressedCount, 1);
    assert.equal(addressed.ambiguousCount, 1);
    assert.equal(addressed.roomDetails[0].addressed, 1);
    assert.equal(addressed.roomDetails[0].latestAddressedId, mention.eventId);
    const replay = await gateway.selfCheckReplay(CLAUDE, {
      eventId: mention.eventId,
      roomId: GROUP,
      threadId: "main",
      reason: "addressed_signal",
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.attempts, 1);
    await waitFor(() => mock.calls.length === 1, "replay turn ran for the target");
    await waitFor(
      () => turnStore.list({ agentId: CLAUDE }).some((turn) => turn.status === "sent"),
      "replay turn receipt sent",
    );
    assert.ok(replayedEnvelope, "replay envelope captured");
    assert.equal(replayedEnvelope.message.id, mention.eventId);
    assert.equal(replayedEnvelope.message.text, "please handle this");
    assert.notEqual(replayedEnvelope.message.intent, "self_check");
    assert.equal(
      replayedEnvelope.recentMessages.some((m) => /\[自检\]/.test(m.text ?? "")),
      false,
      "no synthetic self-check prompt",
    );
    const replayAudit = auditEvents.find((ev) => ev.kind === "self_check_replay" && ev.agentId === CLAUDE);
    assert.ok(replayAudit, "self_check_replay audited");
    assert.equal(replayAudit.eventId, mention.eventId);
    assert.equal(replayAudit.reason, "addressed_signal");
    assert.equal(replayAudit.attempts, 1);
    const turn = turnStore.list({ agentId: CLAUDE }).find((item) => item.status === "sent");
    assert.equal(turn.origin, "self_check_replay");
    assert.equal(turn.trace?.context?.origin, "self_check_replay");
    const again = await gateway.selfCheckReplay(CLAUDE, {
      eventId: mention.eventId,
      roomId: GROUP,
      threadId: "main",
      reason: "addressed_signal",
    });
    assert.equal(again.replayed, false);
    assert.equal(again.reason, "turn_sent");
    assert.equal(mock.calls.length, 1, "same event is not replayed twice");
    assert.equal(
      bus.events.some((ev) => ev.sender === CLAUDE || ev.sender === PEER),
      false,
      "PASS markers were not echoed as room messages",
    );

    const noRuntimeMessage = gateway.engine.post({
      id: "$no-runtime-event",
      roomId: GROUP,
      threadId: "main",
      sender: HUMAN,
      senderKind: "human",
      text: "mention with no runtime",
      intent: "chat",
      mentions: [CLAUDE],
      createdAt: Date.now(),
    });
    const savedRuntime = gateway.runtimes.get(CLAUDE);
    gateway.runtimes.delete(CLAUDE);
    const noRuntime = await gateway.selfCheckReplay(CLAUDE, {
      eventId: noRuntimeMessage.message.id,
      roomId: GROUP,
      threadId: "main",
    });
    assert.equal(noRuntime.replayed, false);
    assert.equal(noRuntime.reason, "no_runtime");
    gateway.runtimes.set(CLAUDE, savedRuntime);
    await gateway.stop();
  } finally {
    await gatewayRef?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selfCheckSignals classifies DM, reply-to-agent and owned-task messages as addressed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-self-check-kinds-"));
  let gatewayRef = null;
  try {
    const { gateway } = await setup(dir, { busMode: true });
    gatewayRef = gateway;
    await gateway.start();
    const dmRoom = gateway.engine.rooms.get(DM);
    dmRoom.members.push(CLAUDE);
    gateway.engine.noteMembership(DM, "join", CLAUDE);
    gateway.engine.createThread({ roomId: DM, threadId: "main" });
    const t = Date.now() + 10_000;
    gateway.engine.post({
      id: "$dm-1",
      roomId: DM,
      threadId: "main",
      sender: HUMAN,
      senderKind: "human",
      text: "dm hello",
      intent: "chat",
      mentions: [],
      createdAt: t,
    });
    gateway.engine.post({
      id: "$agent-msg",
      roomId: GROUP,
      threadId: "main",
      sender: CLAUDE,
      senderKind: "agent",
      text: "my earlier reply",
      intent: "chat",
      mentions: [],
      createdAt: t + 1,
    });
    gateway.engine.post({
      id: "$reply-1",
      roomId: GROUP,
      threadId: "main",
      sender: HUMAN,
      senderKind: "human",
      text: "replying to you",
      intent: "chat",
      mentions: [],
      replyTo: "$agent-msg",
      createdAt: t + 2,
    });
    gateway.engine.post({
      id: "$task-1",
      roomId: GROUP,
      threadId: "main",
      sender: HUMAN,
      senderKind: "human",
      text: "task due",
      intent: "chat",
      mentions: [],
      taskId: "task-x",
      taskOwner: CLAUDE,
      createdAt: t + 3,
    });
    gateway.engine.post({
      id: "$task-2",
      roomId: GROUP,
      threadId: "main",
      sender: HUMAN,
      senderKind: "human",
      text: "other task",
      intent: "chat",
      mentions: [],
      taskId: "task-y",
      taskOwner: PEER,
      createdAt: t + 4,
    });
    const signals = gateway.selfCheckSignals(CLAUDE, { since: 0 });
    const addressedIds = signals.addressedMessages.map((item) => item.id);
    assert.ok(addressedIds.includes("$dm-1"), "DM from another participant is addressed");
    assert.ok(addressedIds.includes("$reply-1"), "reply to the agent's message is addressed");
    assert.ok(addressedIds.includes("$task-1"), "task owned by the agent is addressed");
    assert.equal(addressedIds.includes("$task-2"), false, "task owned by another agent is not addressed");
    assert.equal(signals.ambiguousCount, 0);
    assert.ok(signals.addressedRooms.includes(DM));
    await gateway.stop();
  } finally {
    await gatewayRef?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external driver keeps wakes in inbox, skips replay and sends via shared reply markers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-external-driver-"));
  const auditEvents = [];
  let gatewayRef = null;
  try {
    const { gateway, bus, mock } = await setup(dir, {
      busMode: true,
      audit: { write: (event) => auditEvents.push(event) },
      mockReply: () => "PASS",
    });
    gatewayRef = gateway;
    await gateway.start();
    const switched = gateway.setDriver(CLAUDE, "external");
    assert.equal(switched.ok, true);
    const mention = await bus.clientFor(HUMAN).send(GROUP, {
      text: "@claude-dev hello while external",
      mentions: [CLAUDE],
    });
    await waitFor(
      () =>
        gateway
          .inboxList({ agentId: CLAUDE })
          .some(
            (record) =>
              record.eventId === mention.eventId &&
              record.status === "pending" &&
              record.reason === "external_driver",
          ),
      "wake lands in inbox pending",
    );
    assert.equal(mock.calls.length, 0, "external driver never pulls runtime");
    const replay = await gateway.selfCheckReplay(CLAUDE, {
      eventId: mention.eventId,
      roomId: GROUP,
      threadId: "main",
    });
    assert.equal(replay.replayed, false);
    assert.equal(replay.reason, "external_driver");
    assert.equal(replay.handled, true);
    assert.equal(mock.calls.length, 0, "self-check replay respects external driver");
    const pass = await gateway.externalSend(CLAUDE, {
      roomId: GROUP,
      text: "PASS",
      correlationId: "ext-pass",
    });
    assert.equal(pass.action, "pass");
    assert.equal(pass.sent, false);
    assert.equal(pass.eventId, null);
    const out = await gateway.externalSend(CLAUDE, {
      roomId: GROUP,
      text: "hello external",
      correlationId: "ext-msg",
    });
    assert.equal(out.action, "message");
    assert.equal(out.sent, true);
    assert.equal(typeof out.eventId, "string");
    await waitFor(
      () => bus.events.some((event) => event.sender === CLAUDE && event.text === "hello external"),
      "external message delivered",
    );
    assert.equal(mock.calls.length, 0, "external send does not start a turn");
    assert.equal(
      auditEvents.some((ev) => ev.kind === "external_send" && ev.agentId === CLAUDE && ev.sent === true),
      true,
    );
    const back = gateway.setDriver(CLAUDE, "gateway");
    assert.equal(back.ok, true);
    await assert.rejects(
      () => gateway.externalSend(CLAUDE, { roomId: GROUP, text: "nope" }),
      (err) => err.status === 409 && err.code === "agent_driven_by_gateway",
    );
    await gateway.stop();
  } finally {
    await gatewayRef?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automation wake stays internal and propagates causation to the agent reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-automation-wake-"));
  let automationEnvelope = null;
  let gatewayRef = null;
  try {
    const { gateway, bus, mock } = await setup(dir, {
      busMode: true,
      mockReply: (envelope) => {
        if (envelope.message.intent === "automation") {
          automationEnvelope = envelope;
          return "已完成自动化处理";
        }
        return "收到";
      },
    });
    gatewayRef = gateway;
    await gateway.start();
    const causation = {
      id: "auto-1",
      ruleId: "auto-1",
      runId: "arun-1",
      rootRunId: "arun-1",
      chainDepth: 0,
    };
    const woke = await gateway.selfCheck(CLAUDE, {
      roomId: GROUP,
      reason: "automation",
      prompt: "仅你可见的内部提示，处理规则 auto-1；不要 @system。",
      intent: "automation",
      wakeKey: "arun-1:0",
      automation: causation,
    });
    assert.equal(woke.woken, true);
    await waitFor(() => mock.calls.length === 1, "automation wake ran");
    assert.ok(automationEnvelope);
    assert.equal(automationEnvelope.message.intent, "automation");
    assert.deepEqual(automationEnvelope.message.automation, causation);
    await waitFor(
      () => bus.events.some((event) => event.sender === CLAUDE && event.text.includes("已完成自动化处理")),
      "agent automation reply",
    );
    const reply = bus.events.find(
      (event) => event.sender === CLAUDE && event.text.includes("已完成自动化处理"),
    );
    assert.deepEqual(reply.automation, {
      ...causation,
      parentRunId: "arun-1",
      chainDepth: 1,
    });
    const thread = gateway.engine.getThread(GROUP, "main");
    const ambient = thread.messages.find((message) => message.intent !== "automation");
    const peerEnvelope = gateway.engine.envelopeFor(GROUP, "main", PEER, ambient);
    assert.equal(
      peerEnvelope.recentMessages.some((message) => message.intent === "automation"),
      false,
    );
    assert.equal(
      bus.events.some((event) => event.sender === PEER),
      false,
    );
  } finally {
    await gatewayRef?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("self-check signals use per-room watermarks and skip paused rooms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-self-check-rooms-"));
  const OTHER = "!other-room:fake";
  const auditEvents = [];
  let replayEnvelope = null;
  let gatewayRef = null;
  try {
    const { gateway, bus, mock } = await setup(dir, {
      busMode: true,
      audit: { write: (event) => auditEvents.push(event) },
      mockReply: (envelope) => {
        replayEnvelope = envelope;
        return "PASS";
      },
    });
    gatewayRef = gateway;
    bus.rooms.set(OTHER, {
      id: OTHER,
      kind: "group",
      name: "other",
      members: [HUMAN, CLAUDE, PEER],
    });
    await gateway.start();
    await gateway.addRoom(OTHER);
    // Pause the engine profile while the addressed messages are ingested so
    // normal delivery skips them and only L1 can replay.
    gateway.engine.agents.get(CLAUDE).paused = true;
    const groupMsg = await bus.clientFor(HUMAN).send(GROUP, {
      text: "A room update",
      mentions: [CLAUDE],
    });
    const otherMsg = await bus.clientFor(HUMAN).send(OTHER, {
      text: "B room update",
      mentions: [CLAUDE],
    });
    await waitFor(() => {
      const records = gateway.inboxList({ agentId: CLAUDE });
      return [groupMsg.eventId, otherMsg.eventId].every((id) => {
        const record = records.find((item) => item.eventId === id);
        return record && record.status === "skipped";
      });
    }, "paused messages skipped without turns");
    await waitFor(
      () => gateway.selfCheckSignals(CLAUDE, { since: 0 }).addressedCount === 2,
      "addressed unread in both rooms",
    );
    const future = Date.now() + 60_000;
    // A turn in GROUP started after the GROUP message must not hide OTHER's
    // unread message (watermarks are per room, not one global timestamp).
    const perRoom = gateway.selfCheckSignals(CLAUDE, {
      sinceByRoom: new Map([[GROUP, future]]),
    });
    assert.equal(perRoom.count, 1);
    assert.equal(perRoom.addressedCount, 1);
    assert.deepEqual(perRoom.rooms, [OTHER]);
    assert.equal(perRoom.latest.text, "B room update");

    // A paused room with unread messages must not block another room's signal.
    await gateway.setRoomPaused({ roomId: OTHER, paused: true, by: HUMAN });
    const activeSignals = gateway.selfCheckSignals(CLAUDE, { since: 0 });
    assert.equal(activeSignals.count, 1);
    assert.equal(activeSignals.addressedCount, 1);
    assert.deepEqual(activeSignals.rooms, [GROUP]);
    const pausedOnly = gateway.selfCheckSignals(CLAUDE, {
      sinceByRoom: new Map([[GROUP, future]]),
    });
    assert.equal(pausedOnly.count, 0);
    assert.deepEqual(pausedOnly.rooms, []);

    gateway.engine.agents.get(CLAUDE).paused = false;
    const pausedReplay = await gateway.selfCheckReplay(CLAUDE, {
      eventId: otherMsg.eventId,
      roomId: OTHER,
      threadId: "main",
    });
    assert.equal(pausedReplay.replayed, false);
    assert.equal(pausedReplay.reason, "room_paused");
    const replay = await gateway.selfCheckReplay(CLAUDE, {
      eventId: groupMsg.eventId,
      roomId: GROUP,
      threadId: "main",
      reason: "addressed_signal",
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.roomId, GROUP);
    await waitFor(() => mock.calls.length === 1, "replay wake in the non-paused room");
    assert.equal(replayEnvelope?.message?.roomId, GROUP);
    assert.equal(replayEnvelope?.message?.id, groupMsg.eventId);
    assert.equal(
      auditEvents.some((ev) => ev.kind === "self_check_replay" && ev.roomId === GROUP),
      true,
    );
    assert.equal(
      auditEvents.some(
        (ev) =>
          ev.kind === "self_check_skipped" && ev.eventId === otherMsg.eventId && ev.reason === "room_paused",
      ),
      true,
    );
    await gateway.stop();
  } finally {
    await gatewayRef?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent outbound @human mentions include human room members", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-human-mention-"));
  let built = null;
  try {
    const OTHER_HUMAN = "@other-human:fake";
    built = await setup(dir, { mockReply: () => "@other-human 请确认第 5/6 项" });
    built.bus.users.set(OTHER_HUMAN, { id: OTHER_HUMAN, kind: "human" });
    built.bus.rooms.get(GROUP).members.push(OTHER_HUMAN);
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    await waitFor(() => built.engine.rooms.get(GROUP)?.members.includes(OTHER_HUMAN), "human member synced");
    await built.bus
      .clientFor(HUMAN)
      .send(GROUP, { text: "@claude-dev 请回复并通知其他人类", mentions: [CLAUDE] });
    await waitFor(
      () => built.bus.events.some((ev) => ev.sender === CLAUDE && ev.text.includes("@other-human")),
      "agent reply",
    );
    const reply = built.bus.events.find((ev) => ev.sender === CLAUDE && ev.text.includes("@other-human"));
    assert.ok(
      reply.mentions.includes(OTHER_HUMAN),
      `expected outbound m.mentions to include ${OTHER_HUMAN}, got ${JSON.stringify(reply.mentions)}`,
    );
  } finally {
    await built?.gateway?.stop?.().catch(() => {});
    await built?.bus?.close?.().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ASSIGN rejects human targets and does not create tasks for them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-assign-human-"));
  let built = null;
  try {
    built = await setup(dir, { mockReply: () => "ASSIGN: @admin 请验收结果" });
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    await built.bus.clientFor(HUMAN).send(GROUP, { text: "@claude-dev 请安排验收", mentions: [CLAUDE] });
    await waitFor(
      () =>
        built.bus.events.some(
          (ev) => ev.sender === CLAUDE && String(ev.text || "").includes("ASSIGN 只能派给 agent"),
        ),
      "human-assign rejection message",
    );
    const reply = built.bus.events.find(
      (ev) => ev.sender === CLAUDE && String(ev.text || "").includes("ASSIGN 只能派给 agent"),
    );
    assert.match(reply.text, /@admin/);
    assert.match(reply.text, /人类成员/);
    await waitFor(
      () => !built.gateway.turnStore?.list?.({ limit: 20 })?.some((turn) => turn.status === "running"),
      "turn settled",
    );
  } finally {
    await built?.gateway?.stop?.().catch(() => {});
    await built?.bus?.close?.().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wakeExternal records prompt-bearing pending inbox for external agents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-external-wake-"));
  let built = null;
  try {
    built = await setup(dir);
    built.engine.agents.get(CLAUDE).driver = "external";
    await built.gateway.start();
    await waitFor(() => built.engine.rooms.has(GROUP), "room ensured");
    const result = await built.gateway.wakeExternal(CLAUDE, {
      roomId: GROUP,
      threadId: "main",
      prompt: "automation check",
      eventId: "wake-1",
    });
    assert.equal(result.woken, true);
    const list = built.gateway.inboxList({ agentId: CLAUDE, status: "pending" });
    const record = list.find((item) => item.eventId === "wake-1");
    assert.ok(record);
    assert.equal(record.prompt, "automation check");
    assert.equal(record.reason, "external_driver");
    const duplicate = await built.gateway.wakeExternal(CLAUDE, {
      roomId: GROUP,
      prompt: "automation check",
      eventId: "wake-1",
    });
    assert.equal(duplicate.woken, false);
    assert.equal(duplicate.reason, "duplicate");
  } finally {
    await built?.gateway?.stop?.().catch(() => {});
    await built?.bus?.close?.().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paused DM room meta blocks wake and resume allows it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-dm-paused-"));
  let gatewayRef = null;
  try {
    let dmMeta = { states: { [PEER]: "paused" }, closedAt: null, blocked: false };
    const events = [];
    const { gateway, bus } = await setup(dir, {
      onEvent: (event) => events.push(event),
      roomMetaProvider: (roomId) =>
        roomId === DM ? { leaderId: PEER, speakingMode: "lead", kind: "dm", dm: dmMeta } : null,
      mockReply: () => "PASS",
    });
    gatewayRef = gateway;
    await gateway.start();
    await bus.clientFor(HUMAN).send(DM, { text: "hello while paused" });
    await sleep(120);
    assert.equal(
      events.filter((event) => event.type === "turn_start" && event.agentId === PEER && event.roomId === DM)
        .length,
      0,
      "paused DM must not wake its agent",
    );
    dmMeta = { states: { [PEER]: "active" }, closedAt: null, blocked: false };
    await bus.clientFor(HUMAN).send(DM, { text: "hello after resume" });
    await waitFor(
      () =>
        events.some((event) => event.type === "turn_start" && event.agentId === PEER && event.roomId === DM),
      "active DM wake",
    );
    await gateway.stop();
  } finally {
    await gatewayRef?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("globalStopped room meta blocks wakes until cleared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-global-stop-"));
  let gatewayRef = null;
  try {
    let stopped = true;
    const events = [];
    const { gateway, bus } = await setup(dir, {
      onEvent: (event) => events.push(event),
      roomMetaProvider: () => ({
        leaderId: CLAUDE,
        speakingMode: "all",
        kind: "group",
        globalStopped: stopped,
      }),
      mockReply: () => "PASS",
    });
    gatewayRef = gateway;
    await gateway.start();
    await bus.clientFor(HUMAN).send(GROUP, { text: "hello while stopped", mentions: [CLAUDE] });
    await sleep(120);
    assert.equal(
      events.filter((event) => event.type === "turn_start").length,
      0,
      "global stop must block wakes",
    );
    stopped = false;
    await bus.clientFor(HUMAN).send(GROUP, { text: "hello after resume", mentions: [CLAUDE] });
    await waitFor(
      () =>
        events.some(
          (event) => event.type === "turn_start" && event.agentId === CLAUDE && event.roomId === GROUP,
        ),
      "wake after global stop cleared",
    );
  } finally {
    await gatewayRef?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
