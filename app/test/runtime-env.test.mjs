import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeAgentEnv, applyAgentEnvPolicy } from "../runtime-env.mjs";

test("sanitizeAgentEnv strips parent-session model aliases and nested markers", () => {
  const env = sanitizeAgentEnv({
    ANTHROPIC_MODEL: "deepseek-flash[1m]",
    ANTHROPIC_BASE_URL: "https://example.invalid",
    ANTHROPIC_AUTH_TOKEN: "tok",
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: "s1",
    AGENT_IM_TOOL_GATE_TOKEN: "gate",
    AGENT_IM_BUS: "1",
  });
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, "https://example.invalid");
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "tok");
  assert.equal(env.AGENT_IM_TOOL_GATE_TOKEN, "gate");
  assert.equal(env.AGENT_IM_BUS, "1");
});

test("applyAgentEnvPolicy removes only policy keys in place", () => {
  const env = {
    ANTHROPIC_MODEL: "deepseek-flash[1m]",
    ANTHROPIC_BASE_URL: "https://example.invalid",
    CLAUDECODE: "1",
    PATH: "C:/bin",
  };
  const removed = applyAgentEnvPolicy(env);
  assert.deepEqual(removed.sort(), ["ANTHROPIC_MODEL", "CLAUDECODE"].sort());
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, "https://example.invalid");
  assert.equal(env.PATH, "C:/bin");
});
