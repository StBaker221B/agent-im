import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExperienceService } from "../agent-experience.mjs";
import { buildHandoffMarkdown, buildStructuredHandoff } from "../handoff.mjs";
import { MIRROR_MANAGED_HEADER } from "../experience-policy.mjs";
import { createExperienceRuntime } from "../experience-wiring.mjs";
import { TaskStore } from "../tasks.mjs";

const BASE = Date.parse("2026-12-21T00:00:00.000Z");
const BASE_ISO = new Date(BASE).toISOString();
const AGENT = "@alice:test";
const VERIFIER = "@verifier:test";

function makeHome(t, prefix = "agentim-exp-wire-") {
  const home = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function makeTask(id, overrides = {}) {
  const updatedAt = overrides.updatedAt ?? new Date(BASE + 1000).toISOString();
  return {
    id,
    title: overrides.title ?? `任务 ${id}`,
    status: "done",
    owner: AGENT,
    roomId: "!group:test",
    updatedAt,
    checkpoints: [],
    verificationHistory: [],
    ...overrides,
  };
}

function makeService(t, options = {}) {
  const home = options.home ?? makeHome(t);
  const audit = [];
  const issues = [];
  let clock = options.start ?? BASE;
  const tasksRef = { list: options.tasks ?? [] };
  const agents = options.agents ?? [
    { id: AGENT, name: "alice", status: "active" },
    { id: VERIFIER, name: "verifier", status: "active" },
  ];
  const roomKinds = options.roomKinds ?? { "!group:test": "group", "!dm:test": "dm" };
  const service = new ExperienceService({
    agentId: AGENT,
    agentHome: home,
    now: () => clock,
    audit: (event) => audit.push(event),
    isEnabled: options.isEnabled ?? (() => true),
    issues: (issue) => issues.push(issue),
    agents: () => agents,
    roomKinds: typeof roomKinds === "function" ? roomKinds : () => roomKinds,
    tasks: () => tasksRef.list,
  });
  return {
    home,
    service,
    audit,
    issues,
    tasksRef,
    setNow(value) {
      clock = value;
    },
  };
}

test("T-EXP-07 buildStructuredHandoff schema, bounded window, sha256 and 32KiB truncation", () => {
  const now = new Date(BASE + 5000);
  const markdown = "# md";
  const rooms = Array.from({ length: 3 }, (_, roomIndex) => ({
    id: `!room-${roomIndex}:test`,
    roomId: `!room-${roomIndex}:test`,
    name: `Room ${roomIndex}`,
    kind: roomIndex === 0 ? "dm" : "group",
    messages: Array.from({ length: 12 }, (_, messageIndex) => ({
      id: `msg:${roomIndex}:${messageIndex}`,
      createdAt: new Date(BASE + roomIndex * 1000 + messageIndex).toISOString(),
      sender: "@admin:test",
      kind: "human",
      text: `  hello-${roomIndex}-${messageIndex}  `,
    })),
  }));
  const tasks = Array.from({ length: 35 }, (_, index) => ({
    id: `task-${index}`,
    title: `Task ${index}`,
    status: index % 2 ? "blocked" : "done",
    dueAt: "2026-12-25T00:00:00.000Z",
    acceptance: { text: "tests pass" },
    roomId: "!group:test",
    updatedAt: new Date(BASE + index).toISOString(),
  }));
  const structured = buildStructuredHandoff({
    agent: { id: AGENT, name: "alice", displayName: "Alice" },
    rooms,
    tasks,
    reason: "manual",
    percent: 0.42,
    now,
    handoffMarkdownName: "handoff-test.md",
    handoffMarkdown: markdown,
  });
  assert.equal(structured.schema, "agentim/handoff/1");
  assert.equal(structured.generatedAt, now.toISOString());
  assert.equal(structured.agentId, AGENT);
  assert.equal(structured.reason, "manual");
  assert.equal(structured.percent, 0.42);
  assert.equal(structured.handoffMarkdown, "handoff-test.md");
  assert.equal(structured.handoffMarkdownSha256, createHash("sha256").update(markdown).digest("hex"));
  assert.equal(structured.openTasks.length, 30);
  assert.equal(structured.openTasks[0].title, "Task 0");
  assert.equal(structured.openTasks[0].acceptance.text, "tests pass");
  assert.equal(structured.rooms.length, 3);
  assert.equal(structured.rooms[0].kind, "dm");
  assert.equal(structured.rooms[0].messages.length, 10);
  assert.equal(structured.rooms[0].messages[0].text, "hello-0-2");
  assert.ok(structured.rooms[0].messages[0].text.length <= 500);
  assert.equal(structured.rooms[0].messages[0].senderKind, "human");
  assert.equal(structured.stats.openTasks, 30);
  assert.equal(structured.stats.rooms, 3);
  assert.equal(structured.stats.messages, 30);
  assert.equal(structured.sourceIds.taskIds.length, 30);
  assert.equal(structured.sourceIds.messageIds.length, 30);
  assert.equal(structured.truncated, false);
  assert.ok(Buffer.byteLength(JSON.stringify(structured), "utf8") <= 32 * 1024);

  const huge = buildStructuredHandoff({
    agent: { id: AGENT, name: "alice" },
    rooms: Array.from({ length: 20 }, (_, roomIndex) => ({
      id: `!r${roomIndex}:test`,
      name: `R${roomIndex}`,
      kind: "group",
      messages: Array.from({ length: 10 }, (_, messageIndex) => ({
        id: `msg:${roomIndex}:${messageIndex}`,
        createdAt: new Date(BASE + roomIndex * 10 + messageIndex).toISOString(),
        sender: "@admin:test",
        senderKind: "human",
        text: `m${roomIndex}-${messageIndex}-${"y".repeat(500)}`,
      })),
    })),
    tasks: [],
    now,
    handoffMarkdownName: "handoff-huge.md",
    handoffMarkdown: "md",
  });
  assert.equal(huge.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(huge), "utf8") <= 32 * 1024);
  assert.ok(huge.stats.messages <= 200);
  assert.equal(huge.sourceIds.messageIds.length, huge.stats.messages);
  assert.equal(buildHandoffMarkdown({ agent: { name: "a" }, now }).includes("Handoff snapshot"), true);
});

test("T-EXP-07/15 T2 task outcomes: templates, self-pollution, retry idempotency, cancelled/recurring skip, DM privacy", async (t) => {
  const runtime = makeService(t);
  const { service } = runtime;
  const task = makeTask("task-1", {
    updatedAt: new Date(BASE + 1000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 900).toISOString(), text: "agent DONE: 完成登录修复" }],
  });
  const first = await service.observeTaskOutcome({
    agentId: AGENT,
    task,
    outcome: "done",
    summary: "完成登录修复",
    triggerKey: `task:task-1:done:${task.updatedAt}`,
  });
  assert.equal(first.action, "create");
  assert.equal(first.item.origin, "task_outcome");
  assert.equal(first.item.status, "candidate");
  assert.equal(first.item.confidence, 0.55);
  assert.equal(first.item.key, "task:task-1:outcome");
  assert.equal(first.item.summary, "任务「任务 task-1」完成（未验收）：完成登录修复");
  assert.equal(first.item.sources[0].type, "task");
  assert.equal(first.item.sources[0].id, "task:task-1");
  assert.equal(first.item.sources[0].principal, `agent:${AGENT}`);
  assert.equal(service.list().items.length, 1);
  assert.equal(service.store.version, 1);

  const duplicate = await service.observeTaskOutcome({
    agentId: AGENT,
    task,
    outcome: "done",
    summary: "完成登录修复",
    triggerKey: `task:task-1:done:${task.updatedAt}`,
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(service.store.version, 1);
  assert.equal(service.list().items[0].evidenceCount, 1);

  for (let retry = 2; retry <= 6; retry += 1) {
    const retried = {
      ...task,
      updatedAt: new Date(BASE + retry * 1000).toISOString(),
    };
    const result = await service.observeTaskOutcome({
      agentId: AGENT,
      task: retried,
      outcome: "done",
      summary: "完成登录修复",
      triggerKey: `task:task-1:done:${retried.updatedAt}`,
    });
    assert.equal(result.action, "merge");
  }
  const polluted = service.list().items.find((item) => item.key === "task:task-1:outcome");
  assert.equal(polluted.evidenceCount, 6);
  assert.equal(polluted.confidence, 0.55);
  assert.equal(polluted.status, "candidate");
  assert.deepEqual(polluted.corroborators, []);

  const blockedTask = makeTask("task-2", {
    status: "blocked",
    updatedAt: new Date(BASE + 2000).toISOString(),
  });
  const blocked = await service.observeTaskOutcome({
    agentId: AGENT,
    task: blockedTask,
    outcome: "blocked",
    summary: "等待接口",
    triggerKey: `task:task-2:blocked:${blockedTask.updatedAt}`,
  });
  assert.equal(blocked.item.key, "task:task-2:failure");
  assert.equal(blocked.item.summary, "任务「任务 task-2」阻塞：等待接口");
  const failedTask = makeTask("task-3", {
    status: "failed",
    updatedAt: new Date(BASE + 3000).toISOString(),
  });
  const failed = await service.observeTaskOutcome({
    agentId: AGENT,
    task: failedTask,
    outcome: "failed",
    summary: "构建失败",
    triggerKey: `task:task-3:failed:${failedTask.updatedAt}`,
  });
  assert.equal(failed.item.key, "task:task-3:failure");
  assert.equal(failed.item.summary, "任务「任务 task-3」失败：构建失败");

  const skipped = await service.observeTaskOutcome({
    agentId: AGENT,
    task: makeTask("task-cancelled", { status: "cancelled" }),
    outcome: "done",
    summary: "不应入账",
  });
  assert.equal(skipped.skipped, true);
  const recurring = await service.observeTaskOutcome({
    agentId: AGENT,
    task: makeTask("task-recurring", { intervalMinutes: 5 }),
    outcome: "done",
    summary: "循环任务不入账",
  });
  assert.equal(recurring.skipped, true);
  const notOwner = await service.observeTaskOutcome({
    agentId: AGENT,
    task: makeTask("task-other", { owner: VERIFIER }),
    outcome: "done",
    summary: "其他 agent 的任务",
  });
  assert.equal(notOwner.skipped, true);
  const noSummary = await service.observeTaskOutcome({
    agentId: AGENT,
    task: makeTask("task-empty"),
    outcome: "done",
    summary: "   ",
  });
  assert.equal(noSummary.skipped, true);

  const dmTask = makeTask("task-dm", {
    roomId: "!dm:test",
    updatedAt: new Date(BASE + 4000).toISOString(),
  });
  const dmResult = await service.observeTaskOutcome({
    agentId: AGENT,
    task: dmTask,
    outcome: "done",
    summary: "私聊任务结果",
  });
  assert.equal(dmResult.item.scope, "room");
  assert.equal(dmResult.item.roomId, "!dm:test");
  assert.equal(dmResult.item.sensitivity, "private");
  assert.equal(service.snapshot({ roomId: "!group:test" }).text.includes("私聊任务结果"), false);
  await service.approve(dmResult.item.id, { by: "user:alice" });
  assert.equal(service.snapshot({ roomId: "!group:test" }).text.includes("私聊任务结果"), false);
  assert.equal(service.snapshot({ roomId: "!dm:test" }).text.includes("私聊任务结果"), true);

  const auditText = JSON.stringify(runtime.audit);
  for (const body of ["完成登录修复", "等待接口", "构建失败", "私聊任务结果"]) {
    assert.equal(auditText.includes(body), false, body);
  }
});

test("T-EXP-07/05 T3 verification: independent pass/fail, self-verification defense, state-key replacement, stable sources", async (t) => {
  const runtime = makeService(t);
  const { service } = runtime;
  const task = makeTask("task-verify", {
    status: "done",
    updatedAt: new Date(BASE + 5000).toISOString(),
  });
  const atPass = new Date(BASE + 5100).toISOString();
  const pass = await service.observeVerification({
    agentId: AGENT,
    task,
    planned: {
      action: "pass",
      failures: 0,
      verification: { verdict: "pass", evidence: null, at: atPass, by: "user:alice" },
    },
    by: "user:alice",
  });
  assert.equal(pass.action, "create");
  assert.equal(pass.item.origin, "verified_outcome");
  assert.equal(pass.item.status, "active");
  assert.equal(pass.item.confidence, 0.8);
  assert.equal(pass.item.key, "task:task-verify:verify");
  assert.equal(pass.item.summary, "任务「任务 task-verify」验收通过（验收人 user:alice）：已完成");
  assert.equal(
    pass.item.sources.some((source) => source.id === `verify:task-verify:${atPass}`),
    true,
  );
  const verifySource = pass.item.sources.find((source) => source.type === "verify");
  assert.equal(verifySource.principal, "user:alice");
  assert.equal(verifySource.id, `verify:task-verify:${atPass}`);
  assert.equal(pass.trigger, `verify:task-verify:${atPass}`);
  const duplicate = await service.observeVerification({
    agentId: AGENT,
    task,
    planned: {
      action: "pass",
      failures: 0,
      verification: { verdict: "pass", evidence: null, at: atPass, by: "user:alice" },
    },
    by: "user:alice",
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(service.store.version, 1);

  const selfTask = makeTask("task-self", {
    updatedAt: new Date(BASE + 6000).toISOString(),
  });
  const selfAt = new Date(BASE + 6100).toISOString();
  const selfResult = await service.observeVerification({
    agentId: AGENT,
    task: selfTask,
    planned: {
      action: "pass",
      failures: 0,
      verification: { verdict: "pass", evidence: null, at: selfAt, by: AGENT },
    },
    by: AGENT,
  });
  assert.equal(selfResult.item.origin, "verified_outcome");
  assert.equal(selfResult.item.status, "candidate");
  assert.equal(selfResult.item.confidence, 0.8);
  assert.equal(selfResult.item.flags.includes("needs_review"), true);
  assert.equal(selfResult.item.corroborators.includes(`agent:${AGENT}`), false);
  assert.equal(
    runtime.audit.some(
      (event) =>
        event.kind === "experience_candidate" &&
        event.itemId === selfResult.item.id &&
        event.reason === "self_verification",
    ),
    true,
  );

  const missingByTask = makeTask("task-missing-by", {
    updatedAt: new Date(BASE + 7000).toISOString(),
  });
  const missingAdd = new Date(BASE + 7100).toISOString();
  const missingBy = await service.observeVerification({
    agentId: AGENT,
    task: missingByTask,
    planned: {
      action: "pass",
      failures: 0,
      verification: { verdict: "pass", evidence: null, at: missingAdd, by: null },
    },
    by: null,
  });
  assert.equal(missingBy.item.status, "candidate");
  assert.equal(missingBy.item.flags.includes("needs_review"), true);

  const failAt1 = new Date(BASE + 8000).toISOString();
  const fail1 = await service.observeVerification({
    agentId: AGENT,
    task: { ...selfTask, updatedAt: new Date(BASE + 8000).toISOString() },
    planned: {
      action: "fail",
      failures: 1,
      blocked: false,
      verification: { verdict: "fail", evidence: null, at: failAt1, by: "user:alice" },
    },
    by: "user:alice",
  });
  assert.equal(fail1.action, "supersede");
  assert.equal(fail1.item.status, "active");
  assert.equal(fail1.item.summary, "任务「任务 task-self」验收失败（第 1 次）：验收未通过");
  assert.equal(service.list().items.find((item) => item.id === selfResult.item.id).status, "superseded");
  const failAt2 = new Date(BASE + 9000).toISOString();
  const fail2 = await service.observeVerification({
    agentId: AGENT,
    task: { ...selfTask, updatedAt: new Date(BASE + 9000).toISOString() },
    planned: {
      action: "fail",
      failures: 2,
      blocked: true,
      verification: { verdict: "fail", evidence: null, at: failAt2, by: "user:alice" },
    },
    by: "user:alice",
  });
  assert.equal(fail2.action, "supersede");
  assert.equal(fail2.item.summary, "任务「任务 task-self」验收失败（第 2 次，已阻断）：验收未通过");
  const passAt2 = new Date(BASE + 10000).toISOString();
  const passAgain = await service.observeVerification({
    agentId: AGENT,
    task: { ...selfTask, updatedAt: new Date(BASE + 10000).toISOString() },
    planned: {
      action: "pass",
      failures: 0,
      verification: { verdict: "pass", evidence: null, at: passAt2, by: VERIFIER },
    },
    by: VERIFIER,
  });
  assert.equal(passAgain.action, "supersede");
  assert.equal(passAgain.item.status, "active");
  assert.equal(
    passAgain.item.sources.some((source) => source.type === "verify"),
    true,
  );
  assert.equal(
    passAgain.item.sources.find((source) => source.id === `verify:task-self:${passAt2}`).principal,
    `agent:${VERIFIER}`,
  );
  const oldFails = service
    .list({ status: "superseded", limit: 500 })
    .items.filter((item) => item.key === "task:task-self:verify");
  assert.equal(oldFails.length >= 1, true);

  const dmVerifyTask = makeTask("task-dm-verify", {
    roomId: "!dm:test",
    updatedAt: new Date(BASE + 11000).toISOString(),
  });
  const dmVerifyAt = new Date(BASE + 11100).toISOString();
  const dmVerify = await service.observeVerification({
    agentId: AGENT,
    task: dmVerifyTask,
    planned: {
      action: "pass",
      failures: 0,
      verification: { verdict: "pass", evidence: null, at: dmVerifyAt, by: "user:alice" },
    },
    by: "user:alice",
  });
  assert.equal(dmVerify.item.scope, "room");
  assert.equal(dmVerify.item.roomId, "!dm:test");
  assert.equal(dmVerify.item.sensitivity, "private");
  assert.equal(service.snapshot({ roomId: "!group:test" }).text.includes("task-dm-verify"), false);
  assert.equal(service.snapshot({ roomId: "!dm:test" }).text.includes("task-dm-verify"), true);

  const auditText = JSON.stringify(runtime.audit);
  for (const forbidden of ["验收通过", "验收失败", "验收人", "user:alice"]) {
    assert.equal(auditText.includes(forbidden), false, forbidden);
  }
});

test("T-EXP-07 handoff catch-up paginates 120 tasks, persists cursor, resumes after restart and advances watermark only at completion", async (t) => {
  const home = makeHome(t);
  const tasks = Array.from({ length: 120 }, (_, index) => {
    const status = index % 3 === 0 ? "blocked" : index % 3 === 1 ? "failed" : "done";
    const marker = status === "done" ? "DONE" : status === "blocked" ? "BLOCK" : "FAIL";
    const updatedAt = new Date(BASE + 1000 * (index + 1)).toISOString();
    return makeTask(`task-${String(index).padStart(3, "0")}`, {
      status,
      title: `批量任务 ${index}`,
      updatedAt,
      checkpoints: [{ ts: updatedAt, text: `agent ${marker}: 第 ${index} 个任务结果` }],
    });
  });
  const handoffAt = new Date(BASE + 10 * 60_000).toISOString();
  const handoffPath = "/tmp/handoff-120.json";
  const firstRuntime = makeService(t, { home, tasks });
  const first = await firstRuntime.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: handoffPath,
    structured: { generatedAt: handoffAt },
    reason: "manual",
  });
  assert.equal(first.processed, 50);
  assert.equal(first.completed, false);
  assert.equal(first.catchup.processed, 50);
  assert.equal(first.catchup.remaining, 70);
  assert.equal(firstRuntime.service.store.version, 50);
  assert.equal(firstRuntime.service.store.meta().lastHandoffAt, BASE_ISO);
  const cursor = firstRuntime.service.store.meta().catchup;
  assert.equal(cursor.beforeAt, handoffAt);
  assert.equal(cursor.cursorId, "task-049");
  assert.equal(cursor.cursorUpdatedAt, tasks[49].updatedAt);
  assert.equal(
    firstRuntime.audit.some((event) => event.kind === "experience_catchup" && event.completed === false),
    true,
  );
  const auditEvent = firstRuntime.audit.find((event) => event.kind === "experience_catchup");
  assert.equal(auditEvent.processed, 50);
  assert.equal(auditEvent.completed, false);
  assert.equal(JSON.stringify(firstRuntime.audit).includes("第 0 个任务结果"), false);

  const secondRuntime = makeService(t, { home, tasks });
  assert.equal(secondRuntime.service.store.meta().catchup.cursorId, "task-049");
  const second = await secondRuntime.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: handoffPath,
    structured: { generatedAt: handoffAt },
    reason: "manual",
  });
  assert.equal(second.processed, 50);
  assert.equal(second.completed, false);
  assert.equal(secondRuntime.service.store.version, 100);
  assert.equal(secondRuntime.service.store.meta().lastHandoffAt, BASE_ISO);
  assert.equal(secondRuntime.service.store.meta().catchup.cursorId, "task-099");
  assert.equal(secondRuntime.service.store.meta().catchup.cursorUpdatedAt, tasks[99].updatedAt);

  const thirdRuntime = makeService(t, { home, tasks });
  const third = await thirdRuntime.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: handoffPath,
    structured: { generatedAt: handoffAt },
    reason: "manual",
  });
  assert.equal(third.processed, 20);
  assert.equal(third.completed, true);
  // 120 outcome events + 20 capacity-expiry events (candidate cap is 100).
  assert.equal(thirdRuntime.service.store.version, 140);
  assert.equal(thirdRuntime.service.store.meta().lastHandoffAt, handoffAt);
  assert.equal(thirdRuntime.service.store.meta().catchup, null);
  const allItems = thirdRuntime.service.list({ limit: 500 }).items;
  assert.equal(allItems.length, 120);
  assert.equal(allItems.filter((item) => item.status === "candidate").length, 100);
  assert.equal(
    allItems.filter((item) => item.status === "expired" && item.retiredReason === "capacity").length,
    20,
  );
  const lastAudit = thirdRuntime.audit.find((event) => event.kind === "experience_catchup");
  assert.equal(lastAudit.completed, true);
  assert.equal(lastAudit.processed, 20);
  assert.equal(lastAudit.remaining, 0);
  const triggers = thirdRuntime.service.store.meta().triggers;
  assert.equal(Object.keys(triggers).filter((key) => key.startsWith("task:")).length, 120);
  assert.equal(triggers[`handoff:handoff-120.json`]?.result, "committed");

  const duplicate = await thirdRuntime.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: handoffPath,
    structured: { generatedAt: handoffAt },
    reason: "manual",
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.processed ?? 0, 0);
  assert.equal(thirdRuntime.service.store.version, 140);
});

test("T-EXP-07 catch-up dedupes T2 pre-committed triggers, skips empty/cancelled/recurring, and picks up later tasks", async (t) => {
  const runtime = makeService(t);
  const { service } = runtime;
  const preTask = makeTask("task-pre", {
    updatedAt: new Date(BASE + 1000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 1000).toISOString(), text: "agent DONE: 预先提交" }],
  });
  await service.observeTaskOutcome({
    agentId: AGENT,
    task: preTask,
    outcome: "done",
    summary: "预先提交",
    triggerKey: `task:task-pre:done:${preTask.updatedAt}`,
  });
  const noSummaryTask = makeTask("task-skip", {
    updatedAt: new Date(BASE + 2000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 2000).toISOString(), text: "dispatched at x" }],
  });
  const cancelled = makeTask("task-cancelled", {
    status: "cancelled",
    updatedAt: new Date(BASE + 3000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 3000).toISOString(), text: "agent DONE: 取消" }],
  });
  const recurring = makeTask("task-recurring", {
    intervalMinutes: 10,
    updatedAt: new Date(BASE + 4000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 4000).toISOString(), text: "agent DONE: 循环" }],
  });
  const future = makeTask("task-future", {
    updatedAt: new Date(BASE + 9000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 9000).toISOString(), text: "agent DONE: 未来任务" }],
  });
  const normal = makeTask("task-normal", {
    updatedAt: new Date(BASE + 5000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 5000).toISOString(), text: "agent DONE: 正常任务" }],
  });
  runtime.tasksRef.list = [preTask, noSummaryTask, cancelled, recurring, future, normal];
  const beforeAt = new Date(BASE + 6000).toISOString();
  const result = await service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-skip.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(result.processed, 2);
  assert.equal(result.catchup.skipped, 1);
  assert.equal(result.completed, true);
  assert.equal(service.store.version, 2);
  assert.equal(service.list({ limit: 500 }).items.length, 2);
  assert.equal(
    service.list({ limit: 500 }).items.some((item) => item.key.includes("task-skip")),
    false,
  );
  assert.equal(
    service.list({ limit: 500 }).items.some((item) => item.key.includes("task-cancelled")),
    false,
  );
  assert.equal(
    service.list({ limit: 500 }).items.some((item) => item.key.includes("task-recurring")),
    false,
  );
  assert.equal(
    service.list({ limit: 500 }).items.some((item) => item.key.includes("task-future")),
    false,
  );
  const preItem = service.list({ limit: 500 }).items.find((item) => item.key === "task:task-pre:outcome");
  assert.equal(preItem.evidenceCount, 1);
  assert.equal(service.store.meta().lastHandoffAt, beforeAt);

  const laterAt = new Date(BASE + 12000).toISOString();
  const later = await service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-later.json",
    structured: { generatedAt: laterAt },
    reason: "manual",
  });
  assert.equal(later.processed, 1);
  assert.equal(later.completed, true);
  assert.equal(service.store.version, 3);
  assert.equal(service.store.meta().lastHandoffAt, laterAt);
  assert.equal(
    service.list({ limit: 500 }).items.some((item) => item.key === "task:task-future:outcome"),
    true,
  );
});

test("T-EXP-07 catch-up partial failure stops cursor, retries idempotently and resumes without loss", async (t) => {
  const home = makeHome(t);
  const tasks = Array.from({ length: 10 }, (_, index) => {
    const updatedAt = new Date(BASE + 1000 * (index + 1)).toISOString();
    return makeTask(`task-fail-${index}`, {
      status: "done",
      title: `失败注入任务 ${index}`,
      updatedAt,
      checkpoints: [{ ts: updatedAt, text: `agent DONE: 失败注入结果 ${index}` }],
    });
  });
  const beforeAt = new Date(BASE + 60_000).toISOString();
  const runtime = makeService(t, { home, tasks });
  const originalAppend = runtime.service.store.appendEvents.bind(runtime.service.store);
  let appendCalls = 0;
  runtime.service.store.appendEvents = (...args) => {
    appendCalls += 1;
    if (appendCalls === 7) throw new Error("injected disk failure");
    return originalAppend(...args);
  };
  const failedRun = await runtime.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-fail.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(failedRun.processed, 6);
  assert.equal(failedRun.completed, false);
  assert.equal(failedRun.failed, true);
  assert.equal(runtime.service.store.version, 6);
  assert.equal(runtime.service.store.meta().lastHandoffAt, BASE_ISO);
  assert.equal(runtime.service.store.meta().catchup.cursorId, "task-fail-5");
  assert.equal(runtime.service.store.meta().catchup.cursorUpdatedAt, tasks[5].updatedAt);
  assert.equal(runtime.service.store.triggerRecord("handoff:handoff-fail.json"), null);
  const failedAudit = runtime.audit.find((event) => event.kind === "experience_catchup");
  assert.equal(failedAudit.completed, false);
  assert.equal(failedAudit.processed, 6);
  assert.equal(failedAudit.remaining, 4);

  runtime.service.store.appendEvents = originalAppend;
  const resumedRuntime = makeService(t, { home, tasks });
  const resumed = await resumedRuntime.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-fail.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(resumed.processed, 4);
  assert.equal(resumed.completed, true);
  assert.equal(resumedRuntime.service.store.version, 10);
  assert.equal(resumedRuntime.service.store.meta().lastHandoffAt, beforeAt);
  assert.equal(resumedRuntime.service.store.meta().catchup, null);
  assert.equal(resumedRuntime.service.store.triggerRecord("handoff:handoff-fail.json")?.result, "committed");
  const outcomeItems = resumedRuntime.service
    .list({ limit: 500 })
    .items.filter((item) => item.key.startsWith("task:task-fail-"));
  assert.equal(outcomeItems.length, 10);
  const allTriggers = Object.keys(resumedRuntime.service.store.meta().triggers).filter((key) =>
    key.startsWith("task:task-fail-"),
  );
  assert.equal(allTriggers.length, 10);
});

test("T-EXP-07 catch-up verification extraction skips stale outcome, handles self-verification and dedupes verify trigger", async (t) => {
  const runtime = makeService(t);
  const { service } = runtime;
  const passAt = new Date(BASE + 1500).toISOString();
  const verifiedTask = makeTask("task-catch-verify", {
    updatedAt: new Date(BASE + 2000).toISOString(),
    checkpoints: [{ ts: new Date(BASE + 1000).toISOString(), text: "agent DONE: 先完成" }],
    verificationHistory: [
      { verdict: "fail", evidence: null, at: new Date(BASE + 1200).toISOString(), by: "user:alice" },
      { verdict: "pass", evidence: null, at: passAt, by: "user:alice" },
    ],
    verification: { verdict: "pass", evidence: null, at: passAt, by: "user:alice" },
    verificationFailures: 1,
  });
  const selfAt = new Date(BASE + 3500).toISOString();
  const selfTask = makeTask("task-catch-self", {
    updatedAt: new Date(BASE + 4000).toISOString(),
    verificationHistory: [{ verdict: "pass", evidence: null, at: selfAt, by: AGENT }],
    verification: { verdict: "pass", evidence: null, at: selfAt, by: AGENT },
  });
  runtime.tasksRef.list = [verifiedTask, selfTask];
  const beforeAt = new Date(BASE + 10_000).toISOString();
  const result = await service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-verify.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(result.processed, 2);
  assert.equal(result.completed, true);
  const items = service.list({ limit: 500 }).items;
  const verifyItem = items.find((item) => item.key === "task:task-catch-verify:verify");
  assert.equal(verifyItem.status, "active");
  assert.equal(verifyItem.origin, "verified_outcome");
  assert.equal(
    verifyItem.sources.some((source) => source.id === `verify:task-catch-verify:${passAt}`),
    true,
  );
  assert.equal(verifyItem.summary, "任务「任务 task-catch-verify」验收通过（验收人 user:alice）：已完成");
  assert.equal(
    items.some((item) => item.key === "task:task-catch-verify:outcome"),
    false,
  );
  const selfItem = items.find((item) => item.key === "task:task-catch-self:verify");
  assert.equal(selfItem.status, "candidate");
  assert.equal(selfItem.flags.includes("needs_review"), true);
  assert.equal(service.store.triggerRecord(`verify:task-catch-verify:${passAt}`)?.result, "committed");
  assert.equal(service.store.triggerRecord(`verify:task-catch-self:${selfAt}`)?.result, "committed");
});

test("T-EXP-15/10 runtime env gate: disabled zero files/no hooks, enabled first ledger, mirror migration and audit", async (t) => {
  const storeWith = (home, extra = {}) => {
    const agent = {
      id: AGENT,
      name: "alice",
      displayName: "Alice",
      status: "active",
      agentHome: home,
      ...extra,
    };
    return {
      agents: [agent],
      rooms: [],
      agent: (id) => (id === AGENT ? agent : null),
    };
  };
  const offHome = makeHome(t, "agentim-exp-off-");
  const offAudit = [];
  const offRuntime = createExperienceRuntime({
    dataDir: offHome,
    store: storeWith(offHome),
    audit: (event) => offAudit.push(event),
    enabled: false,
    tasks: () => [],
    now: () => BASE,
  });
  assert.equal(offRuntime.enabled, false);
  assert.deepEqual(readdirSync(offHome), []);
  const offTask = makeTask("task-off");
  const offOutcome = await offRuntime.observeTaskOutcome({
    agentId: AGENT,
    task: offTask,
    outcome: "done",
    summary: "关闭态不应写入",
  });
  assert.equal(offOutcome.skipped, true);
  const offHandoff = await offRuntime.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-off.json",
    structured: { generatedAt: new Date(BASE + 1000).toISOString() },
    reason: "manual",
  });
  assert.equal(offHandoff.skipped, true);
  assert.equal(existsSync(join(offHome, "memory")), false);
  assert.equal(existsSync(join(offHome, "knowledge")), false);
  assert.equal(offAudit.length, 0);

  const onHome = makeHome(t, "agentim-exp-on-");
  const onAudit = [];
  const onRuntime = createExperienceRuntime({
    dataDir: onHome,
    store: storeWith(onHome),
    audit: (event) => onAudit.push(event),
    enabled: true,
    tasks: () => [],
    now: () => BASE,
  });
  assert.equal(onRuntime.enabled, true);
  const snapshot = JSON.parse(readFileSync(join(onHome, "memory", "experience.json"), "utf8"));
  assert.equal(snapshot.version, 0);
  assert.equal(snapshot.baseVersion, 0);
  assert.equal(snapshot.epoch, 1);
  assert.equal(snapshot.meta.catchup, null);
  assert.equal(snapshot.meta.lastHandoffAt, BASE_ISO);
  const result = await onRuntime.observeTaskOutcome({
    agentId: AGENT,
    task: makeTask("task-on", { updatedAt: new Date(BASE + 1000).toISOString() }),
    outcome: "done",
    summary: "启用态写入",
  });
  assert.equal(result.action, "create");
  assert.equal(onRuntime.stats(AGENT).active + onRuntime.stats(AGENT).candidate, 1);
  assert.equal(JSON.stringify(onAudit).includes("启用态写入"), false);

  const legacyHome = makeHome(t, "agentim-exp-migrate-");
  mkdirSync(join(legacyHome, "knowledge"), { recursive: true });
  const legacyPath = join(legacyHome, "knowledge", "auto-experience.md");
  writeFileSync(legacyPath, "# My old user knowledge\nkeep me\n", "utf8");
  const legacyAudit = [];
  const legacyRuntime = createExperienceRuntime({
    dataDir: legacyHome,
    store: storeWith(legacyHome),
    audit: (event) => legacyAudit.push(event),
    enabled: true,
    tasks: () => [],
    now: () => BASE,
  });
  assert.equal(existsSync(legacyPath), false);
  const migratedPath = join(legacyHome, "knowledge", "auto-experience.user.md");
  assert.equal(existsSync(migratedPath), true);
  assert.equal(readFileSync(migratedPath, "utf8"), "# My old user knowledge\nkeep me\n");
  assert.equal(
    legacyAudit.some(
      (event) =>
        event.kind === "knowledge_migrated" &&
        event.from === "auto-experience.md" &&
        event.to === "auto-experience.user.md",
    ),
    true,
  );
  const service = legacyRuntime.serviceFor(AGENT);
  await service.add({ kind: "fact", key: "migrate:one", summary: "迁移后镜像" }, { by: "local" });
  assert.equal(
    readFileSync(join(legacyHome, "knowledge", "auto-experience.md"), "utf8").startsWith(
      MIRROR_MANAGED_HEADER,
    ),
    true,
  );
  assert.equal(readFileSync(migratedPath, "utf8"), "# My old user knowledge\nkeep me\n");
  assert.equal(
    legacyRuntime.services
      .get(AGENT)
      ?.store?.items?.()
      .some((item) => item.key === "migrate:one"),
    true,
  );

  const collisionHome = makeHome(t, "agentim-exp-collision-");
  mkdirSync(join(collisionHome, "knowledge"), { recursive: true });
  writeFileSync(join(collisionHome, "knowledge", "auto-experience.md"), "legacy 1\n", "utf8");
  writeFileSync(join(collisionHome, "knowledge", "auto-experience.user.md"), "existing user\n", "utf8");
  const collisionAudit = [];
  createExperienceRuntime({
    dataDir: collisionHome,
    store: storeWith(collisionHome),
    audit: (event) => collisionAudit.push(event),
    enabled: true,
    tasks: () => [],
    now: () => BASE,
  });
  assert.equal(
    readFileSync(join(collisionHome, "knowledge", "auto-experience.user.md"), "utf8"),
    "existing user\n",
  );
  assert.equal(existsSync(join(collisionHome, "knowledge", "auto-experience.md")), false);
  const migratedEvent = collisionAudit.find((event) => event.kind === "knowledge_migrated");
  assert.match(migratedEvent.to, /^auto-experience\.user\..+\.md$/);
  assert.equal(readFileSync(join(collisionHome, "knowledge", migratedEvent.to), "utf8"), "legacy 1\n");
});

const here = dirname(fileURLToPath(import.meta.url));
const serverScript = resolve(here, "..", "server.mjs");
const SERVER_AGENT = "@worker:localhost";
const SERVER_ADMIN = "@admin:localhost";
const SERVER_ROOM = "!experience-room:localhost";
const SERVER_SYSTEM = "@agentim-system:localhost";

async function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function startFakeMatrix(t) {
  const tokens = new Map([
    ["human-token", SERVER_ADMIN],
    ["agent-token", SERVER_AGENT],
    ["system-token", SERVER_SYSTEM],
  ]);
  let eventSeq = 0;
  const sent = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const user = tokens.get(token) ?? null;
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname.endsWith("/account/whoami")) {
      if (!user) return send(401, { errcode: "M_UNKNOWN_TOKEN" });
      return send(200, { user_id: user });
    }
    if (req.method === "POST" && url.pathname.endsWith("/login")) {
      return send(200, {
        user_id: SERVER_ADMIN,
        access_token: "human-token",
        device_id: "DEV",
      });
    }
    if (req.method === "PUT" && url.pathname.includes("/profile/")) return send(200, {});
    if (req.method === "GET" && url.pathname.endsWith("/joined_rooms")) {
      return send(200, { joined_rooms: [SERVER_ROOM] });
    }
    if (req.method === "GET" && url.pathname.includes("/messages")) {
      return send(200, { chunk: [], start: "s0", end: null });
    }
    if (req.method === "GET" && url.pathname.endsWith("/sync")) {
      return send(200, { next_batch: "s1", rooms: { join: {} }, presence: { events: [] } });
    }
    if (req.method === "POST" && url.pathname.endsWith("/createRoom")) {
      return send(200, { room_id: SERVER_ROOM });
    }
    if (req.method === "POST" && url.pathname.includes("/join/")) {
      return send(200, { room_id: SERVER_ROOM });
    }
    const roomMatch = url.pathname.match(
      /\/rooms\/([^/]+)\/(joined_members|members|invite|leave|send\/m\.room\.message\/[^/]+)/,
    );
    if (roomMatch) {
      const action = roomMatch[2];
      if (action === "joined_members") {
        return send(200, {
          joined: {
            [SERVER_ADMIN]: { display_name: "Admin" },
            [SERVER_AGENT]: { display_name: "Worker" },
            [SERVER_SYSTEM]: { display_name: "系统通知" },
          },
        });
      }
      if (action === "members") {
        return send(200, {
          chunk: [SERVER_ADMIN, SERVER_AGENT, SERVER_SYSTEM].map((id) => ({ state_key: id })),
        });
      }
      if (action === "invite") return send(200, {});
      if (action === "leave") return send(200, {});
      if (action.startsWith("send/m.room.message/")) {
        eventSeq += 1;
        sent.push({ sender: user, content: JSON.parse(raw || "{}") });
        return send(200, { event_id: `$evt-${eventSeq}` });
      }
    }
    return send(200, {});
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
  });
  return { server, port: server.address().port, sent };
}

function writeServerFixture(dataDir, matrixPort, { legacyMirror = false } = {}) {
  const now = new Date().toISOString();
  const agent = {
    id: SERVER_AGENT,
    name: "worker",
    username: "worker",
    displayName: "Worker",
    runtime: "script",
    script: "worker",
    role: "coder",
    templateId: "generic",
    roles: ["generic"],
    tenantId: "default",
    ownerId: SERVER_ADMIN,
    visibility: "public",
    status: "active",
    driver: "external",
    accessToken: "agent-token",
    agentHome: join(dataDir, "agents", "worker"),
    toolsMode: "off",
    toolsEnabled: false,
    fullAccess: false,
    wakePolicy: "mention_only",
    toolGate: false,
    extraArgs: [],
    approvedTools: [],
    triage: {},
    createdAt: now,
  };
  mkdirSync(join(dataDir, "agents", "worker", "knowledge"), { recursive: true });
  if (legacyMirror) {
    writeFileSync(
      join(dataDir, "agents", "worker", "knowledge", "auto-experience.md"),
      "# Legacy human knowledge\nkeep this content\n",
      "utf8",
    );
  }
  for (const dir of ["teams", "media", "backups"]) mkdirSync(join(dataDir, dir), { recursive: true });
  writeFileSync(
    join(dataDir, "state.json"),
    JSON.stringify({
      version: 1,
      createdAt: now,
      homeserver: `http://127.0.0.1:${matrixPort}`,
      serverName: "localhost",
      human: {
        id: SERVER_ADMIN,
        name: "admin",
        displayName: "Admin",
        tenantId: "default",
        secrets: { accessToken: "human.accessToken" },
      },
      systemIdentity: {
        version: 1,
        id: SERVER_SYSTEM,
        localpart: "agentim-system",
        displayName: "系统通知",
        enabled: true,
        secrets: { accessToken: "system.accessToken", password: "system.password" },
      },
      agents: [agent],
      policy: {},
      rooms: [
        {
          id: SERVER_ROOM,
          kind: "group",
          name: "Experience room",
          mode: "brief",
          memberIds: [SERVER_ADMIN, SERVER_AGENT],
          ownerId: SERVER_ADMIN,
          leaderId: SERVER_ADMIN,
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
          id: SERVER_ADMIN,
          username: "admin",
          displayName: "Admin",
          role: "admin",
          tenantId: "default",
          status: "active",
          createdAt: now,
          passwordHash: "x",
        },
      ],
    }),
  );
}

async function startServerFixture(
  t,
  {
    learning,
    legacyMirror = false,
    corruptLedger = false,
    terminalTask = false,
    gatewayMode = "inprocess",
  } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "agentim-exp-server-"));
  const matrix = await startFakeMatrix(t);
  writeServerFixture(dataDir, matrix.port, { legacyMirror });
  if (corruptLedger || terminalTask) {
    const home = join(dataDir, "agents", "worker");
    if (corruptLedger) {
      const setup = new ExperienceService({
        agentId: SERVER_AGENT,
        agentHome: home,
        now: () => BASE,
        isEnabled: () => true,
      });
      await setup.add({ kind: "fact", key: "fact:host-1", summary: "宿主只读基准一" }, { by: "local" });
      await setup.add({ kind: "fact", key: "fact:host-2", summary: "宿主只读基准二" }, { by: "local" });
      const logPath = join(home, "memory", "experience.log.jsonl");
      const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      writeFileSync(logPath, `${lines[0]}\n`, "utf8");
    }
    if (terminalTask) {
      const taskPath = join(dataDir, "tasks.json");
      const taskStore = new TaskStore(taskPath);
      const created = taskStore.create({
        title: "宿主只读恢复任务",
        description: "host issue store integration",
        owner: SERVER_AGENT,
        roomId: SERVER_ROOM,
        createdBy: SERVER_ADMIN,
      });
      const raw = JSON.parse(readFileSync(taskPath, "utf8"));
      const stored = raw.tasks.find((task) => task.id === created.id);
      const updatedAt = new Date().toISOString();
      stored.status = "done";
      stored.updatedAt = updatedAt;
      stored.updatedBy = SERVER_AGENT;
      stored.completedAt = updatedAt;
      stored.checkpoints = [
        ...(stored.checkpoints ?? []),
        { ts: updatedAt, by: SERVER_AGENT, text: "agent DONE: 宿主只读恢复结果" },
      ];
      writeFileSync(taskPath, JSON.stringify(raw, null, 2));
    }
  }
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
          resolveExit();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  child = spawn(process.execPath, [serverScript, "--port", String(port)], {
    env: {
      ...process.env,
      AGENT_IM_DATA_DIR: dataDir,
      AGENT_IM_ROLE: "mesh",
      AGENT_IM_SECRETS: "file",
      AGENT_IM_AUTH: "disabled",
      AGENT_IM_ORG_NETWORK: "0",
      AGENT_IM_TASK_TICK_MS: "500",
      AGENT_IM_LEARNING: learning,
      AGENT_IM_GATEWAY: gatewayMode,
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
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return { base, dataDir, matrix, logs: () => logs };
    } catch {
      // starting
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
  }
  throw new Error(`server health timeout: ${logs.slice(-500)}`);
}

async function waitForCondition(fn, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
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

test("S2 real server: env off zero learning files/no structured handoff; env on handoff JSON + T2/T3 hooks + mirror migration", async (t) => {
  // 1) Disabled mode: zero new files, no structured JSON/experience side effects.
  const off = await startServerFixture(t, { learning: "0", legacyMirror: true });
  const offAgent = join(off.dataDir, "agents", "worker");
  assert.equal(existsSync(join(offAgent, "memory", "experience.json")), false);
  assert.equal(existsSync(join(offAgent, "knowledge", "auto-experience.user.md")), false);
  assert.equal(
    readFileSync(join(offAgent, "knowledge", "auto-experience.md"), "utf8").includes("Legacy"),
    true,
  );
  const offHandoff = await fetch(
    `${off.base}/api/agents/${encodeURIComponent(SERVER_AGENT)}/session/handoff`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  );
  assert.equal(offHandoff.status, 200);
  const offHandoffBody = await offHandoff.json();
  assert.equal(offHandoffBody.experience, undefined);
  assert.equal(offHandoffBody.structuredArchivePath, undefined);
  const offArchives = readdirSync(join(offAgent, "handoff-archive"));
  assert.equal(
    offArchives.some((name) => name.endsWith(".md")),
    true,
  );
  assert.equal(
    offArchives.some((name) => name.endsWith(".json")),
    false,
  );
  assert.equal(existsSync(join(offAgent, "memory", "experience.json")), false);
  assert.equal(existsSync(join(offAgent, "knowledge", "auto-experience.user.md")), false);

  // 2) Enabled mode: first ledger + migration + handoff JSON + T2/T3 hooks + audit.
  const on = await startServerFixture(t, { learning: "1", legacyMirror: true });
  const agentHome = join(on.dataDir, "agents", "worker");
  const ledgerPath = join(agentHome, "memory", "experience.json");
  assert.equal(existsSync(ledgerPath), true);
  const initial = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(initial.version, 0);
  assert.equal(initial.baseVersion, 0);
  assert.equal(initial.epoch, 1);
  assert.equal(initial.meta.catchup, null);
  assert.ok(initial.meta.lastHandoffAt);
  assert.equal(existsSync(join(agentHome, "knowledge", "auto-experience.user.md")), true);
  assert.equal(
    readFileSync(join(agentHome, "knowledge", "auto-experience.user.md"), "utf8").includes("Legacy"),
    true,
  );
  const auditPath = join(on.dataDir, "audit.jsonl");
  await waitForCondition(
    () => readJsonLines(auditPath).some((entry) => entry.kind === "knowledge_migrated"),
    "knowledge_migrated audit",
  );

  const handoffRes = await fetch(
    `${on.base}/api/agents/${encodeURIComponent(SERVER_AGENT)}/session/handoff`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  );
  assert.equal(handoffRes.status, 200);
  const handoff = await handoffRes.json();
  assert.ok(handoff.archivePath && existsSync(handoff.archivePath));
  assert.ok(handoff.structuredArchivePath && existsSync(handoff.structuredArchivePath));
  assert.equal(handoff.structuredArchivePath.endsWith(".json"), true);
  const structured = JSON.parse(readFileSync(handoff.structuredArchivePath, "utf8"));
  assert.equal(structured.schema, "agentim/handoff/1");
  assert.equal(structured.agentId, SERVER_AGENT);
  assert.equal(
    structured.handoffMarkdownSha256,
    createHash("sha256").update(readFileSync(handoff.archivePath, "utf8")).digest("hex"),
  );
  assert.equal(handoff.experience.version, 0);
  assert.equal(handoff.experience.proposed, 0);
  assert.equal(handoff.experience.completed, true);
  const handoffAudit = readJsonLines(auditPath).find((entry) => entry.kind === "session_handoff");
  assert.equal(handoffAudit.structuredArchivePath, handoff.structuredArchivePath);
  assert.equal(handoffAudit.structuredTruncated, false);

  // T2: external-driver agent API DONE -> task outcome candidate.
  const tokenRes = await fetch(`${on.base}/api/agents/${encodeURIComponent(SERVER_AGENT)}/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "experience-e2e", scopes: ["agent:send", "agent:read"] }),
  });
  assert.equal(tokenRes.status, 201);
  const { token } = await tokenRes.json();
  const createTaskRes = await fetch(`${on.base}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "实现经验钩子",
      description: "desc",
      owner: SERVER_AGENT,
      roomId: SERVER_ROOM,
    }),
  });
  assert.equal(createTaskRes.status, 200);
  const doneTask = await createTaskRes.json();
  const doneSend = await fetch(`${on.base}/api/agent/v1/rooms/${encodeURIComponent(SERVER_ROOM)}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: "DONE: 完成钩子实现", taskId: doneTask.id }),
  });
  assert.ok([200, 201].includes(doneSend.status), await doneSend.text());
  await waitForCondition(() => {
    const snap = JSON.parse(readFileSync(ledgerPath, "utf8"));
    return snap.items.some(
      (item) =>
        item.key === `task:${doneTask.id}:outcome` &&
        item.origin === "task_outcome" &&
        item.status === "candidate",
    );
  }, "T2 task outcome item");

  // T3: acceptance task -> external DONE awaiting -> admin verify pass -> verified_outcome active.
  const verifyTaskRes = await fetch(`${on.base}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "验收任务",
      description: "desc",
      owner: SERVER_AGENT,
      roomId: SERVER_ROOM,
      acceptance: "tests pass",
    }),
  });
  assert.equal(verifyTaskRes.status, 200);
  const verifyTask = await verifyTaskRes.json();
  const dispatchRes = await fetch(`${on.base}/api/tasks/${verifyTask.id}/dispatch`, { method: "POST" });
  assert.equal(dispatchRes.status, 200, await dispatchRes.text());
  const awaitSend = await fetch(`${on.base}/api/agent/v1/rooms/${encodeURIComponent(SERVER_ROOM)}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: "DONE: 等待验收", taskId: verifyTask.id }),
  });
  assert.ok([200, 201].includes(awaitSend.status), await awaitSend.text());
  await waitForCondition(async () => {
    const res = await fetch(`${on.base}/api/tasks/${verifyTask.id}`);
    if (!res.ok) return false;
    const data = await res.json();
    return data.task?.status === "awaiting";
  }, "task awaiting verification");
  const verifyRes = await fetch(`${on.base}/api/tasks/${verifyTask.id}/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict: "pass", evidence: ["test output"] }),
  });
  assert.equal(verifyRes.status, 200, await verifyRes.text());
  await waitForCondition(() => {
    const snap = JSON.parse(readFileSync(ledgerPath, "utf8"));
    return snap.items.some(
      (item) =>
        item.key === `task:${verifyTask.id}:verify` &&
        item.origin === "verified_outcome" &&
        item.status === "active" &&
        item.confidence === 0.8,
    );
  }, "T3 verified outcome item");
  const finalSnap = JSON.parse(readFileSync(ledgerPath, "utf8"));
  const verifyItem = finalSnap.items.find((item) => item.key === `task:${verifyTask.id}:verify`);
  assert.equal(
    verifyItem.sources.some((source) => source.id === verifyItem.sources.find((s) => s.type === "verify").id),
    true,
  );
  assert.equal(
    verifyItem.sources.find((source) => source.type === "verify").id.startsWith(`verify:${verifyTask.id}:`),
    true,
  );
  assert.equal(
    verifyItem.sources.some((source) => source.id.startsWith("audit:")),
    false,
  );
  const entries = readJsonLines(auditPath);
  assert.equal(
    entries.some((entry) => entry.kind === "experience_extract_error"),
    false,
  );
  assert.equal(
    entries.some((entry) => entry.kind === "experience_candidate" || entry.kind === "experience_activated"),
    true,
  );
  const auditText = JSON.stringify(entries);
  for (const body of ["完成钩子实现", "等待验收", "验收通过", "test output"]) {
    assert.equal(auditText.includes(body), false, body);
  }
  assert.equal(on.logs().includes("human-token"), false);
});

test("T-EXP-07 structured handoff hard 32KiB cap with 30 legal 2000-char task acceptances and titles", () => {
  const tasks = Array.from({ length: 30 }, (_, index) => ({
    id: `task-hard-${index}`,
    title: `任务标题${index}-${"题".repeat(1900)}`,
    status: "pending",
    dueAt: new Date(BASE + index).toISOString(),
    acceptance: `验收标准 ${index} ${"验".repeat(2000)}`,
    roomId: "!group:test",
    updatedAt: new Date(BASE + index).toISOString(),
  }));
  const structured = buildStructuredHandoff({
    agent: { id: AGENT, name: "alice" },
    rooms: [],
    tasks,
    reason: "manual",
    now: new Date(BASE),
    handoffMarkdownName: "handoff-hard.md",
    handoffMarkdown: "md",
  });
  assert.equal(structured.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(structured), "utf8") <= 32 * 1024);
  assert.ok(structured.openTasks.length <= 30);
  assert.ok(structured.openTasks.length > 0);
  assert.equal(structured.stats.openTasks, structured.openTasks.length);
  assert.equal(structured.sourceIds.taskIds.length, structured.openTasks.length);
  assert.equal(
    structured.openTasks.every((task) => typeof task.acceptance === "string"),
    true,
  );

  const objectAcceptance = buildStructuredHandoff({
    agent: { id: AGENT, name: "alice" },
    rooms: Array.from({ length: 20 }, (_, roomIndex) => ({
      id: `!room-${roomIndex}:test`,
      name: "R".repeat(200),
      kind: "group",
      messages: Array.from({ length: 10 }, (_, m) => ({
        id: `m:${roomIndex}:${m}`,
        createdAt: new Date(BASE + m).toISOString(),
        sender: "@admin:test",
        kind: "human",
        text: "长消息".repeat(500),
      })),
    })),
    tasks: Array.from({ length: 30 }, (_, index) => ({
      id: `task-obj-${index}`,
      title: `T${index}-${"x".repeat(1900)}`,
      status: "pending",
      acceptance: { text: `A${index}-${"y".repeat(2000)}`, notes: ["z".repeat(1000)] },
      roomId: "!group:test",
      updatedAt: new Date(BASE + index).toISOString(),
    })),
    reason: "manual",
    now: new Date(BASE),
    handoffMarkdownName: "handoff-hard-object.md",
    handoffMarkdown: "md",
  });
  assert.equal(objectAcceptance.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(objectAcceptance), "utf8") <= 32 * 1024);
  assert.equal(objectAcceptance.stats.openTasks, objectAcceptance.openTasks.length);
  assert.equal(objectAcceptance.stats.rooms, objectAcceptance.rooms.length);
  assert.equal(objectAcceptance.sourceIds.messageIds.length, objectAcceptance.stats.messages);
});

test("T-EXP-07 read-only corrupt ledger (snapshot ahead) handoff catch-up writes pending candidates and issue (no watermark advance)", async (t) => {
  const home = makeHome(t);
  const original = makeService(t, { home });
  await original.service.add(
    { kind: "fact", key: "fact:corrupt-1", summary: "损坏前事实一" },
    { by: "local" },
  );
  await original.service.add(
    { kind: "fact", key: "fact:corrupt-2", summary: "损坏前事实二" },
    { by: "local" },
  );
  const logPath = join(home, "memory", "experience.log.jsonl");
  const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  // Snapshot v2 with only the first log event present: loader fails closed read-only.
  writeFileSync(logPath, `${lines[0]}\n`, "utf8");
  const updatedAt = new Date(BASE + 1000).toISOString();
  const task = makeTask("task-readonly-catchup", {
    title: "只读待合并任务",
    updatedAt,
    checkpoints: [{ ts: updatedAt, text: "agent DONE: 只读恢复待合并结果" }],
  });
  const corrupted = makeService(t, { home, tasks: [task] });
  assert.equal(corrupted.service.store.readOnly, true);
  assert.equal(
    corrupted.audit.some((event) => event.kind === "experience_recovered"),
    true,
  );
  const beforeAt = new Date(BASE + 5000).toISOString();
  const result = await corrupted.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-readonly.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(result.readOnly, true);
  assert.equal(result.failed, false);
  assert.equal(result.processed, 1);
  assert.equal(result.pending, 1);
  assert.equal(corrupted.service.store.readOnly, true);
  assert.equal(corrupted.service.store.meta().lastHandoffAt, BASE_ISO);
  const pendingPath = join(home, "memory", "experience.pending.jsonl");
  assert.equal(existsSync(pendingPath), true);
  const pendingEntries = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingEntries.length, 1);
  assert.equal(pendingEntries[0].trigger, `task:task-readonly-catchup:done:${updatedAt}`);
  assert.equal(pendingEntries[0].reason, "read_only");
  assert.equal(pendingEntries[0].candidate.key, "task:task-readonly-catchup:outcome");
  assert.equal(pendingEntries[0].candidate.summary.includes("只读恢复待合并结果"), true);
  assert.equal(
    corrupted.issues.some((issue) => issue.code === "experience_read_only" && issue.agentId === AGENT),
    true,
  );
  assert.equal(
    corrupted.audit.some(
      (event) => event.kind === "experience_commit_failed" && event.reason === "read_only",
    ),
    true,
  );
  // A repeated call is idempotent for pending candidates (same trigger not duplicated).
  const repeat = await corrupted.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-readonly.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(repeat.pending, 0);
  assert.equal(repeat.processed, 0);
  assert.equal(repeat.remaining, 0);
  const pendingAgain = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingAgain.length, 1);
});

test("T-EXP-07 read-only catch-up resumes across >50 tasks calls until all candidates are pending", async (t) => {
  const home = makeHome(t);
  const original = makeService(t, { home });
  await original.service.add(
    { kind: "fact", key: "fact:ro-batch-1", summary: "只读批量基准一" },
    { by: "local" },
  );
  await original.service.add(
    { kind: "fact", key: "fact:ro-batch-2", summary: "只读批量基准二" },
    { by: "local" },
  );
  const logPath = join(home, "memory", "experience.log.jsonl");
  const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  writeFileSync(logPath, `${lines[0]}\n`, "utf8");
  const tasks = Array.from({ length: 60 }, (_, index) => {
    const updatedAt = new Date(BASE + 1000 * (index + 1)).toISOString();
    return makeTask(`task-ro-${String(index).padStart(2, "0")}`, {
      title: `只读批量任务 ${index}`,
      updatedAt,
      checkpoints: [{ ts: updatedAt, text: `agent DONE: 只读批量结果 ${index}` }],
    });
  });
  const corrupted = makeService(t, { home, tasks });
  assert.equal(corrupted.service.store.readOnly, true);
  const beforeAt = new Date(BASE + 10 * 60_000).toISOString();
  const first = await corrupted.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-ro-batch.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(first.readOnly, true);
  assert.equal(first.processed, 50);
  assert.equal(first.pending, 50);
  assert.equal(first.remaining, 10);
  assert.equal(first.completed, false);
  const pendingPath = join(home, "memory", "experience.pending.jsonl");
  assert.equal(readFileSync(pendingPath, "utf8").split("\n").filter(Boolean).length, 50);
  const second = await corrupted.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-ro-batch.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(second.readOnly, true);
  assert.equal(second.processed, 10);
  assert.equal(second.pending, 10);
  assert.equal(second.remaining, 0);
  assert.equal(second.completed, false);
  const pendingEntries = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingEntries.length, 60);
  const triggers = new Set(pendingEntries.map((entry) => entry.trigger));
  assert.equal(triggers.size, 60);
  assert.equal(triggers.has(`task:task-ro-00:done:${tasks[0].updatedAt}`), true);
  assert.equal(triggers.has(`task:task-ro-59:done:${tasks[59].updatedAt}`), true);
  assert.equal(corrupted.issues.filter((issue) => issue.code === "experience_read_only").length, 60);
  assert.equal(corrupted.service.store.meta().lastHandoffAt, BASE_ISO);
  const third = await corrupted.service.observeHandoff({
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-ro-batch.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  });
  assert.equal(third.processed, 0);
  assert.equal(third.pending, 0);
  assert.equal(third.remaining, 0);
});

test("T-EXP-07 read-only catch-up resumes past a long no-candidate prefix instead of rescanning it", async (t) => {
  const home = makeHome(t);
  const original = makeService(t, { home });
  await original.service.add(
    { kind: "fact", key: "fact:skip-prefix-1", summary: "跳过前缀基准一" },
    { by: "local" },
  );
  await original.service.add(
    { kind: "fact", key: "fact:skip-prefix-2", summary: "跳过前缀基准二" },
    { by: "local" },
  );
  const logPath = join(home, "memory", "experience.log.jsonl");
  const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  writeFileSync(logPath, `${lines[0]}\n`, "utf8");
  const skippedTasks = Array.from({ length: 55 }, (_, index) => {
    const updatedAt = new Date(BASE + 1000 * (index + 1)).toISOString();
    return makeTask(`task-skip-${String(index).padStart(2, "0")}`, {
      title: `无摘要任务 ${index}`,
      updatedAt,
    });
  });
  const actionableTasks = Array.from({ length: 5 }, (_, index) => {
    const updatedAt = new Date(BASE + 1000 * (56 + index)).toISOString();
    return makeTask(`task-skip-action-${index}`, {
      title: `前缀后有摘要任务 ${index}`,
      updatedAt,
      checkpoints: [{ ts: updatedAt, text: `agent DONE: 前缀后结果 ${index}` }],
    });
  });
  const tasks = [...skippedTasks, ...actionableTasks];
  const corrupted = makeService(t, { home, tasks });
  assert.equal(corrupted.service.store.readOnly, true);
  const beforeAt = new Date(BASE + 10 * 60_000).toISOString();
  const request = {
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-ro-skip-prefix.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  };
  const results = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const result = await corrupted.service.observeHandoff(request);
    results.push(result);
    if (result.remaining === 0) break;
  }
  assert.equal(results.at(-1).remaining, 0);
  assert.equal(
    results.reduce((sum, result) => sum + result.skipped, 0),
    55,
  );
  assert.equal(
    results.reduce((sum, result) => sum + result.processed, 0),
    5,
  );
  const pendingPath = join(home, "memory", "experience.pending.jsonl");
  const pendingEntries = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingEntries.length, 5);
  assert.deepEqual(
    new Set(pendingEntries.map((entry) => entry.trigger)),
    new Set(actionableTasks.map((task) => `task:${task.id}:done:${task.updatedAt}`)),
  );
  const catchupStatePath = join(home, "memory", "experience.catchup.json");
  assert.equal(existsSync(catchupStatePath), true);
  const stateAfter = JSON.parse(readFileSync(catchupStatePath, "utf8"));
  assert.equal(stateAfter.catchup, null);
  assert.equal(stateAfter.lastHandoffAt, beforeAt);
  const repeat = await corrupted.service.observeHandoff(request);
  assert.equal(repeat.processed, 0);
  assert.equal(repeat.skipped, 0);
  assert.equal(repeat.pending, 0);
  assert.equal(repeat.remaining, 0);
});

test("T-EXP-07 read-only catch-up stops explicitly at pending capacity without evicting earlier candidates", async (t) => {
  const home = makeHome(t);
  const original = makeService(t, { home });
  await original.service.add({ kind: "fact", key: "fact:cap-1", summary: "容量基准一" }, { by: "local" });
  await original.service.add({ kind: "fact", key: "fact:cap-2", summary: "容量基准二" }, { by: "local" });
  const logPath = join(home, "memory", "experience.log.jsonl");
  const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  writeFileSync(logPath, `${lines[0]}\n`, "utf8");
  const tasks = Array.from({ length: 260 }, (_, index) => {
    const updatedAt = new Date(BASE + 1000 * (index + 1)).toISOString();
    return makeTask(`task-cap-${String(index).padStart(3, "0")}`, {
      title: `容量任务 ${index}`,
      updatedAt,
      checkpoints: [{ ts: updatedAt, text: `agent DONE: 容量结果 ${index}` }],
    });
  });
  const corrupted = makeService(t, { home, tasks });
  assert.equal(corrupted.service.store.readOnly, true);
  const beforeAt = new Date(BASE + 10 * 60_000).toISOString();
  const request = {
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-ro-pending-cap.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  };
  const results = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await corrupted.service.observeHandoff(request);
    results.push(result);
    if (result.capacityFull) break;
  }
  const stopped = results.at(-1);
  assert.equal(stopped.capacityFull, true);
  assert.equal(stopped.remaining, 60);
  const pendingPath = join(home, "memory", "experience.pending.jsonl");
  const pendingEntries = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingEntries.length, 200);
  const triggers = new Set(pendingEntries.map((entry) => entry.trigger));
  assert.equal(triggers.size, 200);
  assert.equal(triggers.has(`task:task-cap-000:done:${tasks[0].updatedAt}`), true);
  assert.equal(triggers.has(`task:task-cap-199:done:${tasks[199].updatedAt}`), true);
  assert.equal(triggers.has(`task:task-cap-200:done:${tasks[200].updatedAt}`), false);
  assert.equal(triggers.has(`task:task-cap-259:done:${tasks[259].updatedAt}`), false);
  assert.equal(
    corrupted.issues.some((issue) => issue.code === "experience_pending_full"),
    true,
  );
  const catchupState = JSON.parse(readFileSync(join(home, "memory", "experience.catchup.json"), "utf8"));
  assert.equal(catchupState.catchup.cursorId, tasks[199].id);
  const again = await corrupted.service.observeHandoff(request);
  assert.equal(again.processed, 0);
  assert.equal(again.pending, 0);
  assert.equal(again.remaining, 60);
  assert.equal(again.capacityFull, true);
  const pendingAgain = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingAgain.length, 200);
  assert.deepEqual(new Set(pendingAgain.map((entry) => entry.trigger)), triggers);
});

test("T-EXP-07 read-only catch-up keeps its cursor on transient pending write failure and retries after recovery", async (t) => {
  const home = makeHome(t);
  const original = makeService(t, { home });
  await original.service.add(
    { kind: "fact", key: "fact-ro-io-1", summary: "只读 I/O 基准一" },
    { by: "local" },
  );
  await original.service.add(
    { kind: "fact", key: "fact-ro-io-2", summary: "只读 I/O 基准二" },
    { by: "local" },
  );
  const logPath = join(home, "memory", "experience.log.jsonl");
  const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  writeFileSync(logPath, `${lines[0]}\n`, "utf8");
  const tasks = [
    makeTask("task-ro-io-0", {
      title: "只读 I/O 任务零",
      updatedAt: new Date(BASE + 1000).toISOString(),
      checkpoints: [{ ts: new Date(BASE + 1000).toISOString(), text: "agent DONE: 只读 I/O 结果零" }],
    }),
    makeTask("task-ro-io-1", {
      title: "只读 I/O 任务一",
      updatedAt: new Date(BASE + 2000).toISOString(),
      checkpoints: [{ ts: new Date(BASE + 2000).toISOString(), text: "agent DONE: 只读 I/O 结果一" }],
    }),
  ];
  const corrupted = makeService(t, { home, tasks });
  assert.equal(corrupted.service.store.readOnly, true);
  const pendingPath = join(home, "memory", "experience.pending.jsonl");
  const catchupStatePath = join(home, "memory", "experience.catchup.json");
  const originalWritePending = corrupted.service.store.writePending.bind(corrupted.service.store);
  let writeCalls = 0;
  let failPending = true;
  corrupted.service.store.writePending = (record) => {
    writeCalls += 1;
    if (failPending && writeCalls >= 2) {
      throw Object.assign(new Error("injected pending write I/O failure"), { code: "EIO" });
    }
    return originalWritePending(record);
  };
  const beforeAt = new Date(BASE + 10 * 60_000).toISOString();
  const request = {
    agentId: AGENT,
    structuredArchivePath: "/tmp/handoff-ro-io-failure.json",
    structured: { generatedAt: beforeAt },
    reason: "manual",
  };
  const failedRun = await corrupted.service.observeHandoff(request);
  assert.equal(failedRun.readOnly, true);
  assert.equal(failedRun.failed, true);
  assert.equal(failedRun.processed, 1);
  assert.equal(failedRun.pending, 1);
  assert.equal(failedRun.remaining, 1);
  const pendingAfterFailure = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingAfterFailure.length, 1);
  assert.equal(pendingAfterFailure[0].trigger, `task:task-ro-io-0:done:${tasks[0].updatedAt}`);
  const stateAfterFailure = JSON.parse(readFileSync(catchupStatePath, "utf8"));
  assert.equal(stateAfterFailure.catchup.cursorId, tasks[0].id);
  assert.equal(stateAfterFailure.catchup.cursorUpdatedAt, tasks[0].updatedAt);
  assert.equal(stateAfterFailure.lastHandoffAt, BASE_ISO);
  assert.equal(corrupted.service.store.meta().lastHandoffAt, BASE_ISO);
  assert.equal(
    corrupted.audit.some(
      (event) => event.kind === "experience_commit_failed" && event.reason === "read_only_pending",
    ),
    true,
  );
  // Still failing: the cursor must stay put and the earlier pending entry must not duplicate.
  const stillFailing = await corrupted.service.observeHandoff(request);
  assert.equal(stillFailing.failed, true);
  assert.equal(stillFailing.processed, 0);
  assert.equal(stillFailing.pending, 0);
  assert.equal(stillFailing.remaining, 1);
  const stateStillFailing = JSON.parse(readFileSync(catchupStatePath, "utf8"));
  assert.equal(stateStillFailing.catchup.cursorId, tasks[0].id);
  assert.equal(stateStillFailing.lastHandoffAt, BASE_ISO);
  assert.equal(readFileSync(pendingPath, "utf8").split("\n").filter(Boolean).length, 1);
  // After the transient I/O failure clears, the skipped task is retried and pending is complete.
  failPending = false;
  const recovered = await corrupted.service.observeHandoff(request);
  assert.equal(recovered.failed, false);
  assert.equal(recovered.processed, 1);
  assert.equal(recovered.pending, 1);
  assert.equal(recovered.remaining, 0);
  const pendingAfterRecovery = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingAfterRecovery.length, 2);
  assert.deepEqual(
    new Set(pendingAfterRecovery.map((entry) => entry.trigger)),
    new Set(tasks.map((task) => `task:${task.id}:done:${task.updatedAt}`)),
  );
  const stateAfterRecovery = JSON.parse(readFileSync(catchupStatePath, "utf8"));
  assert.equal(stateAfterRecovery.catchup, null);
  assert.equal(stateAfterRecovery.lastHandoffAt, beforeAt);
});

test("S2 real host: createHost wires IssueStore and read-only handoff catch-up creates visible issue + pending", async (t) => {
  const fixture = await startServerFixture(t, {
    learning: "1",
    corruptLedger: true,
    terminalTask: true,
  });
  const agentHome = join(fixture.dataDir, "agents", "worker");
  const ledgerPath = join(agentHome, "memory", "experience.json");
  const before = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(before.version, 2);
  const handoffRes = await fetch(
    `${fixture.base}/api/agents/${encodeURIComponent(SERVER_AGENT)}/session/handoff`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  );
  assert.equal(handoffRes.status, 200);
  const handoff = await handoffRes.json();
  assert.equal(handoff.experience.version, 2);
  assert.equal(handoff.experience.completed, false);
  const pendingPath = join(agentHome, "memory", "experience.pending.jsonl");
  const issuesPath = join(fixture.dataDir, "issues.json");
  await waitForCondition(
    () => existsSync(pendingPath) && existsSync(issuesPath),
    "host read-only pending and issues",
  );
  const pendingEntries = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingEntries.length, 1);
  assert.equal(pendingEntries[0].reason, "read_only");
  assert.equal(pendingEntries[0].candidate.key.startsWith("task:"), true);
  assert.equal(pendingEntries[0].candidate.key.endsWith(":outcome"), true);
  const issueData = JSON.parse(readFileSync(issuesPath, "utf8"));
  const issue = issueData.issues.find((entry) => entry.source === "experience");
  assert.ok(issue, JSON.stringify(issueData));
  assert.equal(issue.severity, "high");
  assert.equal(issue.details.code, "experience_read_only");
  assert.equal(issue.details.agentId, SERVER_AGENT);
  assert.equal(issue.message.includes("read-only"), true);
  assert.equal(issue.message.includes("宿主只读恢复结果"), false);
  const issueRes = await fetch(`${fixture.base}/api/issues`);
  assert.equal(issueRes.status, 200);
  const issueBody = await issueRes.json();
  assert.equal(
    issueBody.issues.some((entry) => entry.id === issue.id),
    true,
  );
  const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(after.version, 2);
  assert.equal(after.meta.lastHandoffAt, before.meta.lastHandoffAt);
  const audit = readJsonLines(join(fixture.dataDir, "audit.jsonl"));
  assert.equal(
    audit.some((entry) => entry.kind === "experience_commit_failed" && entry.reason === "read_only"),
    true,
  );
  assert.equal(JSON.stringify(audit).includes("宿主只读恢复结果"), false);
  assert.equal(JSON.stringify(issueData).includes("宿主只读恢复结果"), false);
});

test("S2 process host: parent experience runtime is wired to IssueStore for read-only handoff catch-up", async (t) => {
  const fixture = await startServerFixture(t, {
    learning: "1",
    corruptLedger: true,
    terminalTask: true,
    gatewayMode: "process",
  });
  const agentHome = join(fixture.dataDir, "agents", "worker");
  const ledgerPath = join(agentHome, "memory", "experience.json");
  const before = JSON.parse(readFileSync(ledgerPath, "utf8"));
  const handoffRes = await fetch(
    `${fixture.base}/api/agents/${encodeURIComponent(SERVER_AGENT)}/session/handoff`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  );
  const handoffText = await handoffRes.text();
  assert.equal(handoffRes.status, 200, `${fixture.logs()}\n${handoffText}`);
  const handoff = JSON.parse(handoffText);
  assert.equal(handoff.experience.version, before.version);
  assert.equal(handoff.experience.completed, false);
  const pendingPath = join(agentHome, "memory", "experience.pending.jsonl");
  const issuesPath = join(fixture.dataDir, "issues.json");
  await waitForCondition(
    () => existsSync(pendingPath) && existsSync(issuesPath),
    "process host read-only pending and issues",
  );
  const pendingEntries = readFileSync(pendingPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(pendingEntries.length, 1);
  assert.equal(pendingEntries[0].reason, "read_only");
  const issueData = JSON.parse(readFileSync(issuesPath, "utf8"));
  const issue = issueData.issues.find((entry) => entry.source === "experience");
  assert.ok(issue, JSON.stringify(issueData));
  assert.equal(issue.severity, "high");
  assert.equal(issue.details.code, "experience_read_only");
  assert.equal(issue.details.agentId, SERVER_AGENT);
  const issueRes = await fetch(`${fixture.base}/api/issues`);
  assert.equal(issueRes.status, 200);
  const issueBody = await issueRes.json();
  assert.equal(
    issueBody.issues.some((entry) => entry.id === issue.id),
    true,
  );
  const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(after.version, before.version);
  assert.equal(after.meta.lastHandoffAt, before.meta.lastHandoffAt);
});
