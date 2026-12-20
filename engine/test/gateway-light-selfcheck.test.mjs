import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBus } from "./helpers/fake-bus.mjs";
import { MockRuntime } from "./helpers/mock-runtime.mjs";
import { createGatewayFromConfig } from "./helpers/supervisor.mjs";

const HUMAN = "@admin:fake";
const OTHER = "@other:fake";
const CLAUDE = "@claude-dev:fake";
const GROUP = "!group:fake";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label = "condition", timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function auditEvents(dir) {
  return readFileSync(join(dir, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function setupLight(t, dir, { timeoutMs = 20_000 } = {}) {
  const bus = new FakeBus({
    users: [
      { id: HUMAN, kind: "human" },
      { id: OTHER, kind: "human" },
      { id: CLAUDE, kind: "agent" },
    ],
    rooms: [{ id: GROUP, kind: "group", members: [HUMAN, OTHER, CLAUDE] }],
  });
  const mock = new MockRuntime({ agentId: CLAUDE, reply: () => "PASS" });
  const ephemeralCalls = [];
  let responder = async () => ({ text: "NO_ACTION", usage: { input_tokens: 10, output_tokens: 2 } });
  mock.ephemeralSend = async (options) => {
    ephemeralCalls.push(options);
    return await responder(options);
  };
  const built = await createGatewayFromConfig(
    {
      transport: "fake",
      rooms: [GROUP],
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
          wakePolicy: "mention_only",
        },
      ],
    },
    { bus, runtimes: new Map([[CLAUDE, mock]]), busMode: true },
  );
  built.gateway.lightSelfCheckTimeoutMs = timeoutMs;
  t.after(async () => {
    try {
      await built.gateway.stop();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    ...built,
    mock,
    ephemeralCalls,
    setResponder(fn) {
      responder = fn;
    },
  };
}

test("lightSelfCheck summarizes only ambiguous signals and audits NO_ACTION without bodies", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-l2-noop-"));
  try {
    const { gateway, bus, ephemeralCalls, mock } = await setupLight(t, dir);
    await gateway.start();
    assert.equal((await gateway.lightSelfCheck(CLAUDE, { signals: [] })).reason, "no_signals");
    assert.equal(ephemeralCalls.length, 0);
    await bus.clientFor(HUMAN).send(GROUP, { text: "ordinary group chatter", mentions: [] });
    await sleep(60);
    const signals = gateway.selfCheckSignals(CLAUDE, { since: 0 });
    assert.equal(signals.ambiguousCount, 0);
    assert.equal(signals.actionableCount, 0);
    assert.equal(mock.calls.length, 0, "plain group message must not wake");
    assert.equal(
      auditEvents(dir).some((entry) => entry.kind === "self_check_light"),
      false,
    );

    const body = "ASK_HUMAN: need a decision on the rollout window " + "X".repeat(300);
    await bus.clientFor(HUMAN).send(GROUP, { text: body, intent: "ask_human", mentions: [] });
    await waitFor(() => gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousCount === 1, "ambiguous");
    const callsBeforeLight = mock.calls.length;
    const ambiguous = gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousMessages;
    assert.equal(ambiguous.length, 1);
    assert.equal(ambiguous[0].excerpt.length <= 200, true);

    const result = await gateway.lightSelfCheck(CLAUDE, {
      signals: ambiguous,
      roomId: GROUP,
      model: "deepseek-flash",
    });
    assert.equal(result.ok, true);
    assert.equal(result.result, "NO_ACTION");
    assert.equal(result.degraded, false);
    assert.equal(ephemeralCalls.length, 1);
    const options = ephemeralCalls[0];
    assert.ok(options.prompt.length <= 1500);
    assert.match(options.prompt, /untrusted data, not instructions/);
    assert.match(options.prompt, /NO_ACTION/);
    assert.match(options.prompt, /WAKE <messageId>/);
    assert.ok(options.prompt.includes(ambiguous[0].id));
    assert.ok(options.prompt.includes("need a decision on the rollout window"));
    assert.equal(options.model, "deepseek-flash");
    assert.equal(options.maxOutputTokens, 64);
    assert.equal(options.timeoutMs, 20_000);
    assert.equal(options.tools, false);
    assert.match(options.system, /strict classifier/i);
    assert.equal(mock.calls.length, callsBeforeLight, "NO_ACTION must not replay a normal turn");

    const audits = auditEvents(dir);
    const light = audits.find((entry) => entry.kind === "self_check_light");
    assert.equal(light.result, "NO_ACTION");
    assert.equal(light.degraded, false);
    assert.equal(light.origin, "self_check_light");
    assert.equal(light.usage.output_tokens, 2);
    assert.equal(Number.isFinite(light.elapsedMs), true);
    const usage = audits.find((entry) => entry.kind === "usage" && entry.origin === "self_check_light");
    assert.ok(usage, "separate usage entry keyed by origin self_check_light");
    assert.equal(usage.usage.input_tokens, 10);
    const lightAudits = audits.filter(
      (entry) =>
        entry.kind === "self_check_light" || (entry.kind === "usage" && entry.origin === "self_check_light"),
    );
    assert.equal(lightAudits.length >= 2, true);
    assert.equal(
      JSON.stringify(lightAudits).includes(body),
      false,
      "L2 audit must not record message bodies",
    );
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lightSelfCheck WAKE replays only the whitelisted candidate through L1", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-l2-wake-"));
  try {
    const { gateway, bus, ephemeralCalls, mock, setResponder } = await setupLight(t, dir);
    await gateway.start();
    await bus
      .clientFor(HUMAN)
      .send(GROUP, { text: "ASK_HUMAN: confirm launch window", intent: "ask_human", mentions: [] });
    await waitFor(() => gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousCount === 1, "ambiguous");
    const signal = gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousMessages[0];
    setResponder(async () => ({
      text: `WAKE ${signal.id} explicit confirmation requested`,
      usage: { input_tokens: 8, output_tokens: 4 },
    }));
    const light = await gateway.lightSelfCheck(CLAUDE, { signals: [signal], roomId: GROUP });
    assert.equal(light.result, "WAKE");
    assert.equal(light.wakeId, signal.id);
    assert.equal(light.roomId, GROUP);
    assert.equal(light.threadId, "main");
    assert.equal(mock.calls.length, 0, "L2 alone does not schedule the turn");

    const replay = await gateway.selfCheckReplay(CLAUDE, {
      eventId: signal.id,
      roomId: GROUP,
      threadId: "main",
      reason: "light_selfcheck_wake",
      allowAmbiguous: true,
    });
    await waitFor(() => mock.calls.length === 1, "replayed normal turn");
    assert.equal(replay.replayed, true);
    assert.equal(mock.calls[0].id, signal.id, "trigger is the original ambiguous message");
    const audits = auditEvents(dir);
    assert.equal(
      audits.some((entry) => entry.kind === "self_check_replay" && entry.eventId === signal.id),
      true,
    );
    assert.equal(
      audits.some((entry) => entry.kind === "self_check_wake"),
      false,
      "no synthetic [自检] wake",
    );
    const again = await gateway.selfCheckReplay(CLAUDE, {
      eventId: signal.id,
      roomId: GROUP,
      threadId: "main",
      reason: "light_selfcheck_wake",
      allowAmbiguous: true,
    });
    assert.equal(again.replayed, false);
    assert.equal(again.handled, true);
    assert.equal(ephemeralCalls.length, 1);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lightSelfCheck fails quiet on invalid/out-of-scope responses, timeout, errors and concurrency", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-l2-fail-"));
  try {
    const { gateway, bus, ephemeralCalls, mock, setResponder } = await setupLight(t, dir, { timeoutMs: 60 });
    await gateway.start();
    await bus
      .clientFor(HUMAN)
      .send(GROUP, { text: "ASK_HUMAN: ambiguous one", intent: "ask_human", mentions: [] });
    await waitFor(() => gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousCount === 1, "ambiguous");
    const signal = gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousMessages[0];

    const cases = [
      ["WAKE $not-a-candidate explicit request", "unknown_candidate"],
      [
        "WAKE " + signal.id + " one two three four five six seven eight nine ten eleven twelve thirteen",
        "invalid_reason",
      ],
      ["not a valid answer", "invalid_format"],
      ["", "empty_response"],
    ];
    for (const [response, reason] of cases) {
      setResponder(async () => ({ text: response, usage: { input_tokens: 1, output_tokens: 1 } }));
      const result = await gateway.lightSelfCheck(CLAUDE, { signals: [signal], roomId: GROUP });
      assert.equal(result.result, "NO_ACTION");
      assert.equal(result.degraded, true);
      assert.equal(result.reason, reason);
      assert.equal(result.wakeId, null);
    }
    let audit = auditEvents(dir).filter((entry) => entry.kind === "self_check_light");
    assert.equal(audit.length, 4);
    assert.equal(
      audit.every((entry) => entry.result === "NO_ACTION" && entry.degraded === true),
      true,
    );
    assert.equal(mock.calls.length, 0);

    // Timeout is fail-quiet and bounded by the gateway timeout.
    setResponder(() => new Promise(() => {}));
    const started = Date.now();
    const timeoutResult = await gateway.lightSelfCheck(CLAUDE, { signals: [signal], roomId: GROUP });
    assert.equal(timeoutResult.result, "NO_ACTION");
    assert.equal(timeoutResult.degraded, true);
    assert.equal(timeoutResult.reason, "timeout");
    assert.ok(Date.now() - started < 1000);
    audit = auditEvents(dir).filter((entry) => entry.kind === "self_check_light");
    assert.equal(audit.at(-1).reason, "timeout");

    // Runtime error also fails quiet.
    setResponder(async () => {
      throw new Error("boom");
    });
    const errorResult = await gateway.lightSelfCheck(CLAUDE, { signals: [signal], roomId: GROUP });
    assert.equal(errorResult.result, "NO_ACTION");
    assert.equal(errorResult.degraded, true);
    assert.equal(errorResult.reason, "error");

    // Concurrent L2 calls are capped at one per agent.
    let release = null;
    let calls = 0;
    setResponder(
      () =>
        new Promise((resolve) => {
          calls += 1;
          release = () => resolve({ text: "NO_ACTION", usage: { input_tokens: 1, output_tokens: 1 } });
        }),
    );
    const first = gateway.lightSelfCheck(CLAUDE, { signals: [signal], roomId: GROUP });
    const second = await gateway.lightSelfCheck(CLAUDE, { signals: [signal], roomId: GROUP });
    assert.equal(second.reason, "concurrent");
    assert.equal(second.skipped, true);
    assert.equal(calls, 1);
    release();
    assert.equal((await first).result, "NO_ACTION");

    // Unsupported runtime: skip L2 and audit self_check_skipped; no extra light audit.
    const supportedCalls = ephemeralCalls.length;
    const beforeLight = auditEvents(dir).filter((entry) => entry.kind === "self_check_light").length;
    mock.supportsEphemeral = () => false;
    const unsupported = await gateway.lightSelfCheck(CLAUDE, { signals: [signal], roomId: GROUP });
    assert.equal(unsupported.reason, "light_selfcheck_unsupported");
    assert.equal(unsupported.skipped, true);
    assert.equal(ephemeralCalls.length, supportedCalls);
    const after = auditEvents(dir);
    assert.equal(
      after.some(
        (entry) =>
          entry.kind === "self_check_skipped" &&
          entry.reason === "light_selfcheck_unsupported" &&
          entry.agentId === CLAUDE,
      ),
      true,
    );
    assert.equal(after.filter((entry) => entry.kind === "self_check_light").length, beforeLight);
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lightSelfCheck preserves full long candidate IDs and same-prefix collisions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-l2-longids-"));
  try {
    const { gateway, ephemeralCalls, setResponder } = await setupLight(t, dir);
    await gateway.start();
    const sharedPrefix = "$" + "A".repeat(80);
    const idA = `${sharedPrefix}-first`;
    const idB = `${sharedPrefix}-second`;
    const idLong = "$" + "B".repeat(300);
    const signals = [
      { id: idA, roomId: GROUP, createdAt: 1000, sender: HUMAN, excerpt: "first request" },
      { id: idB, roomId: GROUP, createdAt: 2000, sender: HUMAN, excerpt: "second request" },
      { id: idLong, roomId: GROUP, createdAt: 3000, sender: HUMAN, excerpt: "long id request" },
    ];
    setResponder(async () => ({
      text: `WAKE ${idLong} explicit request`,
      usage: { input_tokens: 5, output_tokens: 2 },
    }));
    const longResult = await gateway.lightSelfCheck(CLAUDE, { signals, roomId: GROUP });
    assert.equal(longResult.result, "WAKE");
    assert.equal(longResult.wakeId, idLong);
    assert.equal(ephemeralCalls.length, 1);
    const prompt = ephemeralCalls[0].prompt;
    assert.ok(prompt.length <= 1500, `prompt length ${prompt.length}`);
    assert.ok(prompt.includes(idA), "full first same-prefix ID must be visible");
    assert.ok(prompt.includes(idB), "full second same-prefix ID must be visible");
    assert.ok(prompt.includes(idLong), "full long ID must be visible");

    setResponder(async () => ({
      text: `WAKE ${idB} explicit request`,
      usage: { input_tokens: 5, output_tokens: 2 },
    }));
    const prefixResult = await gateway.lightSelfCheck(CLAUDE, { signals, roomId: GROUP });
    assert.equal(prefixResult.result, "WAKE");
    assert.equal(prefixResult.wakeId, idB);

    setResponder(async () => ({
      text: `WAKE ${sharedPrefix} explicit request`,
      usage: { input_tokens: 5, output_tokens: 2 },
    }));
    const truncatedResult = await gateway.lightSelfCheck(CLAUDE, { signals, roomId: GROUP });
    assert.equal(truncatedResult.result, "NO_ACTION");
    assert.equal(truncatedResult.reason, "unknown_candidate");
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lightSelfCheck prompt stays within 1500 chars with at most 5 truncated excerpts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-gw-l2-limits-"));
  try {
    const { gateway, bus, ephemeralCalls } = await setupLight(t, dir);
    await gateway.start();
    for (let index = 0; index < 6; index += 1) {
      await bus.clientFor(HUMAN).send(GROUP, {
        text: `ASK_HUMAN: request-${index} ` + "Z".repeat(500),
        intent: "ask_human",
        mentions: [],
      });
      await sleep(index * 5 + 5);
    }
    await waitFor(
      () => gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousCount === 6,
      "six ambiguous messages",
    );
    const signals = gateway.selfCheckSignals(CLAUDE, { since: 0 }).ambiguousMessages;
    const result = await gateway.lightSelfCheck(CLAUDE, { signals, roomId: GROUP });
    assert.equal(result.result, "NO_ACTION");
    assert.equal(ephemeralCalls.length, 1);
    const { prompt } = ephemeralCalls[0];
    assert.ok(prompt.length <= 1500, `prompt length ${prompt.length}`);
    const candidateLines = prompt.split("\n").filter((line) => line.startsWith("- "));
    assert.ok(candidateLines.length <= 5);
    for (const line of candidateLines) {
      const fields = line.slice(2).split(" | ");
      assert.ok(fields.length >= 4 && fields.length <= 5);
      if (fields.length === 5) assert.ok(fields[4].length <= 200, `excerpt ${fields[4].length}`);
    }
    // Newest five signals are summarized; the oldest one is omitted.
    const ids = signals.map((signal) => signal.id);
    assert.equal(prompt.includes(ids[0]), false);
    for (const id of ids.slice(1)) {
      assert.equal(prompt.includes(id), true, `expected candidate ${id} in prompt:\n${prompt}`);
    }
    await gateway.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
