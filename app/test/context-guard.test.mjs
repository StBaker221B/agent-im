import test from "node:test";
import assert from "node:assert/strict";
import {
  autoHandoffDecision,
  contextPercentOf,
  contextWindowForModel,
  sessionRotationDecision,
} from "../context-guard.mjs";

test("contextPercentOf uses input tokens and ignores unknown windows", () => {
  assert.equal(contextPercentOf({ input_tokens: 50 }, 100), 0.5);
  assert.equal(contextPercentOf({ input_tokens: 200 }, 100), 1);
  assert.equal(contextPercentOf({ input_tokens: 50 }, 0), null);
  assert.equal(contextPercentOf(null, 100), null);
});

test("auto handoff respects threshold, opt-out and cooldown", () => {
  const agent = { contextWindow: 100, autoHandoffPercent: 0.9 };
  assert.equal(autoHandoffDecision({ agent, usage: { input_tokens: 89 } }).due, false);
  assert.equal(autoHandoffDecision({ agent, usage: { input_tokens: 90 } }).due, true);
  assert.equal(
    autoHandoffDecision({ agent: { ...agent, autoHandoff: false }, usage: { input_tokens: 90 } }).due,
    false,
  );
  assert.equal(
    autoHandoffDecision({ agent, usage: { input_tokens: 90 }, now: 1000, lastAt: 950, cooldownMs: 100 }).due,
    false,
  );
  assert.equal(
    autoHandoffDecision({ agent, usage: { input_tokens: 90 }, now: 2000, lastAt: 950, cooldownMs: 100 }).due,
    true,
  );
});

test("session rotation is opt-in and runtime-agnostic", () => {
  // Long-running deployments must not be capped by default.
  assert.equal(sessionRotationDecision({ agent: {}, turns: 9999, ageMs: 86_400_000 }).due, false);
  assert.equal(
    sessionRotationDecision({ agent: { maxSessionTurns: 40 }, turns: 40 }).reason,
    "max_session_turns",
  );
  assert.equal(
    sessionRotationDecision({
      agent: { maxSessionAgeMs: 2 * 60 * 60_000 },
      turns: 1,
      ageMs: 2 * 60 * 60_000,
    }).reason,
    "max_session_age",
  );
  assert.equal(sessionRotationDecision({ agent: { maxSessionTurns: 3 }, turns: 3 }).due, true);
  assert.equal(sessionRotationDecision({ agent: { autoHandoff: false }, turns: 999 }).due, false);
});

test("contextWindowForModel uses conservative per-model defaults", () => {
  assert.equal(contextWindowForModel("claude-sonnet-4-5"), 200_000);
  assert.equal(contextWindowForModel("claude-opus-4-1"), 200_000);
  assert.equal(contextWindowForModel("deepseek-flash"), 128_000);
  assert.equal(contextWindowForModel("gpt-5-codex"), 272_000);
  assert.equal(contextWindowForModel("mystery-model"), 200_000);
  assert.equal(contextWindowForModel("", { fallback: 64_000 }), 64_000);
});
