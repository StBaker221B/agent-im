import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ClaudeAdapter, claudeArgsFor, executionKey } from "../src/claude-adapter.mjs";

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.on("data", (chunk) => {
    if (!String(chunk).includes('"type":"user"')) return;
    child.stdout.write(
      JSON.stringify({
        type: "result",
        session_id: "native-1",
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: 0,
      }) + "\n",
    );
    setImmediate(() => child.emit("exit", 0, null));
  });
  child.kill = () => child.emit("exit", 0, "SIGKILL");
  return child;
}

function envelope() {
  return {
    message: {
      roomId: "!r:hs",
      threadId: "main",
      sender: "@human:hs",
      senderKind: "human",
      mentions: ["@claude:hs"],
      text: "hi",
      createdAt: Date.now(),
    },
    recentMessages: [],
    attention: "direct_mention",
  };
}

test("claudeArgsFor appends per-turn extra args", () => {
  const args = claudeArgsFor({ bare: true, model: "m", resumeId: "s1", extraArgs: ["--tools", ""] });
  assert.ok(args.includes("--tools"));
  assert.ok(args.includes("s1"));
  assert.ok(args.includes("--bare"));
  assert.ok(args.includes("m"));
});

test("executionKey changes with cwd or extra args", () => {
  assert.notEqual(executionKey({ cwd: "a" }), executionKey({ cwd: "b" }));
  assert.notEqual(executionKey({ cwd: "a", extraArgs: [] }), executionKey({ cwd: "a", extraArgs: ["--x"] }));
});

test("a cwd change respawns the Claude process in the new cwd", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "agentim-claude-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "agentim-claude-b-"));
  try {
    const spawns = [];
    const spawnFn = (command, args, opts) => {
      spawns.push(opts.cwd);
      return fakeChild();
    };
    const adapter = new ClaudeAdapter({
      command: "claude",
      cwd: dirA,
      spawnFn,
      bare: true,
      systemPrompt: "",
      turnTimeoutMs: 5000,
    });
    const ctx = { roomId: "!r:hs", threadId: "main" };
    const sessionA = await adapter.ensureSession(ctx, { cwd: dirA, extraArgs: [] });
    for await (const _event of adapter.send(sessionA, envelope(), { cwd: dirA, extraArgs: [] })) {
      // consume the turn
    }
    const session = await adapter.ensureSession(ctx, { cwd: dirB, extraArgs: [] });
    for await (const _event of adapter.send(session, envelope(), { cwd: dirB, extraArgs: [] })) {
      // consume the turn
    }
    assert.deepEqual(spawns, [dirA, dirB]);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
