import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ClaudeAdapter } from "../src/claude-adapter.mjs";

function fakeEphemeralChild({ response = "NO_ACTION", hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.received = "";
  child.stdin.on("data", (chunk) => {
    child.received += chunk.toString();
    if (hang) return;
    if (!child.received.includes('"type":"user"')) return;
    if (child.responded) return;
    child.responded = true;
    child.stdout.write(
      JSON.stringify({
        type: "result",
        session_id: "ephemeral-session",
        usage: { input_tokens: 12, output_tokens: 3 },
        total_cost_usd: 0,
        result: response,
      }) + "\n",
    );
  });
  child.kill = () => {
    child.killed = true;
    child.emit("exit", 0, "SIGKILL");
  };
  return child;
}

for (const bare of [true, false]) {
  test(`ClaudeAdapter ephemeralSend spawns an isolated one-shot process with tools off (bare=${bare})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentim-claude-ephemeral-test-"));
    try {
      const sessionFile = join(dir, "sessions", "claude.json");
      const spawns = [];
      const child = fakeEphemeralChild({ response: "WAKE $evt-1 explicit request" });
      const spawnFn = (command, args, opts) => {
        spawns.push({ command, args, opts });
        return child;
      };
      const adapter = new ClaudeAdapter({
        command: "claude",
        cwd: dir,
        spawnFn,
        bare,
        model: "agent-model",
        systemPrompt: "LONG AGENT SYSTEM PROMPT",
        sessionStorePath: sessionFile,
        extraArgs: ["--dangerously-skip-permissions"],
        turnTimeoutMs: 5000,
      });
      assert.equal(adapter.supportsEphemeral(), true);
      assert.equal(adapter.capabilities().supportsEphemeral, true);
      const result = await adapter.ephemeralSend({
        prompt: "P".repeat(3000),
        system: "small classifier system",
        model: "light-model",
        maxOutputTokens: 64,
        timeoutMs: 500,
        tools: false,
      });
      assert.equal(result.text, "WAKE $evt-1 explicit request");
      assert.equal(result.usage.output_tokens, 3);
      assert.equal(result.usage.input_tokens, 12);
      assert.equal(spawns.length, 1);
      const { command, args, opts } = spawns[0];
      const commandLine = [command, ...args].join(" ");
      assert.equal(commandLine.includes("--resume"), false, "no resume flag");
      assert.equal(commandLine.includes("--dangerously-skip-permissions"), false, "no inherited extra args");
      assert.equal(commandLine.includes("--bare"), true, "ephemeral always uses --bare");
      assert.equal(
        commandLine.includes("--no-session-persistence"),
        true,
        "ephemeral never persists native sessions",
      );
      assert.ok(commandLine.includes("--tools"));
      assert.ok(commandLine.includes('""') || args.some((arg) => arg === ""), "empty tools list passed");
      assert.equal(commandLine.includes("--model light-model"), true);
      assert.match(commandLine, /--system-prompt-file/);
      assert.equal(opts.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "64");
      assert.equal(opts.env.AGENT_IM_SELF_CHECK_EPHEMERAL, "1");
      const systemPathMatch = /--system-prompt-file\s+("[^"]+"|\S+)/.exec(commandLine);
      assert.ok(systemPathMatch, "system prompt file path present");
      const payload = JSON.parse(child.received.trim());
      assert.equal(payload.message.content[0].text.length, 1500, "input prompt capped at 1500 chars");
      assert.equal(adapter.sessions.size, 0, "ephemeral call is not in session map");
      assert.equal(adapter.nativeIds.size, 0, "native session ids untouched");
      assert.equal(existsSync(sessionFile), false, "session store untouched");
      // The system prompt file is temporary and cleaned up after the call; only
      // the adapter's own long system prompt file remains.
      assert.equal(readFileSync(adapter.systemPromptPath, "utf8"), "LONG AGENT SYSTEM PROMPT");
      rmSync(join(dir, "sessions"), { recursive: true, force: true });
      await adapter.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("ClaudeAdapter ephemeralSend enforces timeout and cleans up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentim-claude-ephemeral-timeout-"));
  try {
    let childRef = null;
    const spawnFn = () => {
      childRef = fakeEphemeralChild({ hang: true });
      return childRef;
    };
    const adapter = new ClaudeAdapter({
      command: "claude",
      cwd: dir,
      spawnFn,
      systemPrompt: "agent prompt",
    });
    const started = Date.now();
    await assert.rejects(
      () => adapter.ephemeralSend({ prompt: "hi", timeoutMs: 40 }),
      (err) => err.code === "light_selfcheck_timeout",
    );
    assert.ok(Date.now() - started < 2000);
    assert.equal(childRef.killed, true);
    await adapter.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
