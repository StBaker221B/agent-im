import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { CliAdapter } from "../src/cli-adapter.mjs";
import { asUsage, normalizeClaudeUsage, CLI_RUNTIME_NAMES, CLI_RUNTIMES } from "../src/cli-runtimes.mjs";

function runNode(script, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

function startGate(handler) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : null;
        const out = handler(body, req);
        res.writeHead(out.status ?? 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out.body));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}/gate` });
    });
  });
}

test("CLI_RUNTIME_NAMES exposes codex/hermes/openclaw/dsh", () => {
  assert.deepEqual(CLI_RUNTIME_NAMES.sort(), ["codex", "dsh", "hermes", "openclaw"]);
});

test("codex profile parses thread, message, usage and turn_end", () => {
  const state = { sessionId: null, text: "", usage: null, costUsd: null, error: null };
  const p = CLI_RUNTIMES.codex;
  p.parseLine(JSON.stringify({ type: "thread.started", thread_id: "th-1" }), state);
  p.parseLine(
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "hello" } }),
    state,
  );
  const events = p.parseLine(
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 3 },
    }),
    state,
  );
  assert.equal(state.sessionId, "th-1");
  assert.equal(state.text, "hello");
  assert.deepEqual(events[0], {
    type: "usage",
    usage: {
      input_tokens: 10,
      output_tokens: 2,
      cached_input_tokens: 3,
      cache_read_input_tokens: 3,
      uncached_input_tokens: 7,
    },
    costUsd: null,
    sessionId: "th-1",
  });
  assert.deepEqual(events[1], { type: "turn_end", text: "hello", sessionId: "th-1" });
});

test("codex defaults to workspace-write, not read-only", () => {
  const fresh = CLI_RUNTIMES.codex.buildArgs({});
  const resume = CLI_RUNTIMES.codex.buildArgs({ resumeId: "th-1" });
  for (const args of [fresh, resume]) {
    assert.ok(args.includes("sandbox_mode=workspace-write"));
    assert.ok(args.includes("approval_policy=never"));
    assert.ok(!args.includes("danger-full-access"));
  }
});

test("hermes profile parses text deltas and result", () => {
  const state = { sessionId: null, text: "", usage: null, costUsd: null, error: null };
  const p = CLI_RUNTIMES.hermes;
  p.parseLine(JSON.stringify({ type: "system", subtype: "init", session_id: "" }), state);
  const delta = p.parseLine(JSON.stringify({ type: "text", text: "PO" }), state);
  p.parseLine(JSON.stringify({ type: "text", text: "NG" }), state);
  const end = p.parseLine(
    JSON.stringify({
      type: "result",
      session_id: "local-1",
      exit_code: 0,
      text: "PONG",
      tokens: { input: 11, output: 3, total: 14 },
    }),
    state,
  );
  assert.deepEqual(delta, [{ type: "text_delta", text: "PO" }]);
  assert.equal(state.text, "PONG");
  assert.equal(state.sessionId, "local-1");
  assert.deepEqual(end[1], { type: "turn_end", text: "PONG", sessionId: "local-1" });
});

test("hermes profile surfaces tool_use and tool_result as progress events", () => {
  const state = { sessionId: null, text: "", usage: null, costUsd: null, error: null };
  const p = CLI_RUNTIMES.hermes;
  const use = p.parseLine(
    JSON.stringify({ type: "tool_use", name: "bash", tool_call_id: "call-1", input: { cmd: "ls" } }),
    state,
  );
  const result = p.parseLine(
    JSON.stringify({
      type: "tool_result",
      name: "bash",
      tool_call_id: "call-1",
      output: "a.txt",
      is_error: false,
    }),
    state,
  );
  assert.deepEqual(use, [{ type: "tool_use", id: "call-1", name: "bash", input: { cmd: "ls" } }]);
  assert.deepEqual(result, [{ type: "tool_result", toolUseId: "call-1", output: "a.txt", isError: false }]);
});

test("openclaw profile parses pretty JSON output and cost", () => {
  const state = { sessionId: null, text: "", usage: null, costUsd: null, error: null };
  const stdout = JSON.stringify(
    {
      status: "ok",
      summary: "completed",
      result: {
        payloads: [{ text: "PONG3" }],
        meta: {
          costUsd: 0.0002,
          agentMeta: { sessionId: "oc-1", usage: { input: 3, output: 4, total: 7 } },
        },
      },
    },
    null,
    2,
  );
  const events = CLI_RUNTIMES.openclaw.parseOutput(stdout, state);
  assert.equal(state.text, "PONG3");
  assert.equal(state.sessionId, "oc-1");
  assert.equal(state.costUsd, 0.0002);
  assert.deepEqual(events[2], { type: "turn_end", text: "PONG3", sessionId: "oc-1" });
});

test("dsh profile parses session, text and final", () => {
  const state = { sessionId: null, text: "", usage: null, costUsd: null, error: null };
  const p = CLI_RUNTIMES.dsh;
  p.parseLine(JSON.stringify({ type: "session", sessionId: "session-1" }), state);
  p.parseLine(JSON.stringify({ type: "text", text: "PONG" }), state);
  p.parseLine(
    JSON.stringify({
      type: "status",
      phase: "step_end",
      usage: { inputTokens: 9383, outputTokens: 3, totalTokens: 9386 },
    }),
    state,
  );
  const end = p.parseLine(JSON.stringify({ type: "final", sessionId: "session-1", text: "PONG" }), state);
  assert.equal(state.sessionId, "session-1");
  assert.deepEqual(state.usage, { input_tokens: 9383, output_tokens: 3, total_tokens: 9386 });
  assert.deepEqual(end[1], { type: "turn_end", text: "PONG", sessionId: "session-1" });
});

test("dsh profile surfaces tool_call, tool_result and thinking as progress events", () => {
  const state = { sessionId: null, text: "", usage: null, costUsd: null, error: null };
  const p = CLI_RUNTIMES.dsh;
  const call = p.parseLine(
    JSON.stringify({ type: "tool_call", callId: "c1", tool: "bash", input: { command: "ls" } }),
    state,
  );
  const result = p.parseLine(
    JSON.stringify({ type: "tool_result", callId: "c1", status: "error", result: "boom" }),
    state,
  );
  const thinking = p.parseLine(JSON.stringify({ type: "thinking", text: "hmm" }), state);
  assert.deepEqual(call, [{ type: "tool_use", id: "c1", name: "bash", input: { command: "ls" } }]);
  assert.deepEqual(result, [{ type: "tool_result", toolUseId: "c1", output: "boom", isError: true }]);
  assert.deepEqual(thinking, [{ type: "progress" }]);
});

test("CliAdapter defaults to room-scoped sessions", () => {
  const adapter = new CliAdapter(
    { name: "fake", command: process.execPath },
    { agentId: "@fake:localhost", agentName: "fake", cwd: "." },
  );
  assert.equal(adapter.keyFor({ roomId: "!room:test", threadId: "main" }), "!room:test/main");
});

test("CliAdapter runs a stdin profile and persists the native session id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-cli-test-"));
  const script = join(dir, "fake-cli.mjs");
  writeFileSync(
    script,
    `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      console.log(JSON.stringify({type:"text",text:"hello "}));
      console.log(JSON.stringify({type:"final",sessionId:"fake-1",text:"hello world"}));
    });`,
    "utf8",
  );
  let buildInput = null;
  const profile = {
    name: "fake",
    command: process.execPath,
    promptMode: "stdin",
    buildArgs(input) {
      buildInput = input;
      return [script];
    },
    parseLine(line) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return [];
      }
      if (ev.type === "text") return [{ type: "text_delta", text: ev.text }];
      if (ev.type === "final") {
        return [
          { type: "usage", usage: { input_tokens: 1 }, costUsd: null, sessionId: ev.sessionId },
          { type: "turn_end", text: ev.text, sessionId: ev.sessionId },
        ];
      }
      return [];
    },
  };
  const storePath = join(dir, "sessions.json");
  const adapter = new CliAdapter(profile, {
    agentId: "@fake:localhost",
    agentName: "fake",
    cwd: dir,
    profileName: "consultant",
    sessionScope: "agent",
    sessionStorePath: storePath,
    promptDir: dir,
    turnTimeoutMs: 30_000,
  });
  const session = await adapter.ensureSession({ roomId: "r1", threadId: "main" });
  const events = [];
  for await (const ev of adapter.send(session, {
    message: {
      roomId: "r1",
      threadId: "main",
      sender: "human",
      senderKind: "human",
      mentions: ["fake"],
      text: "hi",
      createdAt: Date.now(),
    },
    recentMessages: [],
    attention: "direct_mention",
  })) {
    events.push(ev);
  }
  await adapter.close();
  assert.deepEqual(
    events.map((ev) => ev.type),
    ["text_delta", "usage", "turn_end"],
  );
  assert.equal(events[2].text, "hello world");
  assert.equal(buildInput.profileName, "consultant");
  const saved = JSON.parse(readFileSync(storePath, "utf8"));
  assert.equal(saved.sessions["agent:@fake:localhost"], "fake-1");
});

test("dsh profile name is passed through buildArgs", () => {
  const args = CLI_RUNTIMES.dsh.buildArgs({ profileName: "creation" });
  assert.equal(args[args.indexOf("--profile") + 1], "creation");
  const fallback = CLI_RUNTIMES.dsh.buildArgs({});
  assert.equal(fallback[fallback.indexOf("--profile") + 1], "headless");
});

test("hermes profile name is passed as a global -p flag before chat", () => {
  const args = CLI_RUNTIMES.hermes.buildArgs({ profileName: "consultant", model: "deepseek-flash" });
  assert.deepEqual(args.slice(0, 3), ["-p", "consultant", "chat"]);
  assert.equal(args[args.indexOf("-m") + 1], "deepseek-flash");
  const fallback = CLI_RUNTIMES.hermes.buildArgs({});
  assert.equal(fallback[0], "chat");
  assert.equal(fallback.includes("-p"), false);
});

test("cli runtimes declare real pre-execution approval capabilities", () => {
  const codex = CLI_RUNTIMES.codex.capabilities.approvalHook;
  assert.equal(codex.supported, true);
  assert.equal(codex.blocking, true);
  assert.equal(codex.autoWire, true);
  assert.equal(codex.event, "PreToolUse");
  assert.match(codex.decisions.ask, /unsupported/);
  assert.equal(codex.trust.bypassFlag, "--dangerously-bypass-hook-trust");

  const hermes = CLI_RUNTIMES.hermes.capabilities.approvalHook;
  assert.equal(hermes.supported, true);
  assert.equal(hermes.autoWire, false);
  assert.equal(hermes.event, "pre_tool_call");

  const dsh = CLI_RUNTIMES.dsh.capabilities.approvalHook;
  assert.equal(dsh.supported, false);
  assert.deepEqual(dsh.flags.approvalPolicy.values, ["ask", "never"]);
  assert.equal(dsh.flags.approvalPolicy.current, "never");

  const openclaw = CLI_RUNTIMES.openclaw.capabilities.approvalHook;
  assert.equal(openclaw.supported, false);
  assert.equal(openclaw.mechanism, "host-exec-approval-policy");

  // The legacy cooperative approval flag is unchanged: no fake pre-exec blocking.
  assert.equal(CLI_RUNTIMES.codex.capabilities.approval, false);
});

test("codex buildArgs only injects approval hook flags when explicitly configured", () => {
  const base = CLI_RUNTIMES.codex.buildArgs({});
  assert.ok(!base.includes("--dangerously-bypass-hook-trust"));
  assert.equal(base.filter((arg) => String(arg).startsWith("hooks.PreToolUse=")).length, 0);

  const args = CLI_RUNTIMES.codex.buildArgs({
    approvalHook: { command: 'node "C:\\hook dir\\approval-hook.mjs"', matcher: "^Bash$", timeoutSec: 10 },
  });
  assert.ok(args.includes("--dangerously-bypass-hook-trust"));
  const config = args.find((arg) => String(arg).startsWith("hooks.PreToolUse="));
  assert.match(config, /^hooks\.PreToolUse=\[\{matcher="\^Bash\$"/);
  assert.match(config, /hooks=\[\{type="command",command="node \\"C:\\\\hook dir\\\\approval-hook\.mjs\\""/);
  assert.match(config, /timeout=10\}\]\}\]$/);
});

test("CliAdapter refuses approval hooks without a real auto-wirable mechanism", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-approval-guard-"));
  assert.throws(
    () =>
      new CliAdapter(CLI_RUNTIMES.dsh, {
        promptDir: dir,
        approvalHook: { url: "http://127.0.0.1:1/gate", token: "secret" },
      }),
    /cannot auto-wire a pre-tool approval hook/,
  );
  assert.throws(
    () =>
      new CliAdapter(CLI_RUNTIMES.codex, {
        promptDir: dir,
        approvalHook: { url: "http://127.0.0.1:1/gate", token: "secret" },
      }),
    /bypassHookTrust: true/,
  );
});

test("generated approval bridge maps the generic callback to Codex and Hermes verdicts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-im-approval-bridge-"));
  let decision = { allow: false, message: "blocked by test" };
  let seen = null;
  const { server, url } = await startGate((body, req) => {
    seen = { body, authorization: req.headers.authorization };
    return { body: decision };
  });
  const adapter = new CliAdapter(CLI_RUNTIMES.codex, {
    promptDir: dir,
    agentId: "@a:localhost",
    approvalHook: {
      url,
      token: "secret",
      agentId: "@a:localhost",
      bypassHookTrust: true,
      timeoutMs: 2000,
    },
  });
  const bridge = join(dir, "approval-hook.mjs");
  const payload = {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "rm -rf /" },
    session_id: "s1",
    tool_use_id: "tu1",
  };
  const laneEnv = {
    ...adapter.env,
    AGENT_IM_LANE_KEY: "@a:localhost|!room:localhost|main",
    AGENT_IM_SLOT_ID: "lane-session-1",
    AGENT_IM_TURN_ID: "child-env-turn-must-not-win",
  };

  const denied = await runNode(bridge, laneEnv, payload);
  assert.equal(denied.code, 0);
  const deniedOut = JSON.parse(denied.stdout);
  assert.equal(deniedOut.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(deniedOut.hookSpecificOutput.permissionDecisionReason, "blocked by test");
  assert.deepEqual(seen, {
    body: {
      agentId: "@a:localhost",
      laneKey: "@a:localhost|!room:localhost|main",
      slotId: "lane-session-1",
      tool: "Bash",
      input: { command: "rm -rf /" },
      toolUseId: "tu1",
      sessionId: "s1",
      runtime: "codex",
    },
    authorization: "Bearer secret",
  });

  decision = { allow: true };
  const allowed = await runNode(bridge, laneEnv, payload);
  assert.equal(allowed.code, 0);
  assert.equal(allowed.stdout.trim(), "");

  decision = { allow: false, reason: "hermes deny" };
  const hermes = await runNode(bridge, { ...laneEnv, AGENT_IM_APPROVAL_WIRE: "hermes" }, payload);
  assert.deepEqual(JSON.parse(hermes.stdout), { decision: "block", reason: "hermes deny" });

  const failedClosed = await runNode(
    bridge,
    { ...laneEnv, AGENT_IM_TOOL_GATE_URL: "http://127.0.0.1:1/gate" },
    payload,
  );
  assert.equal(JSON.parse(failedClosed.stdout).hookSpecificOutput.permissionDecision, "deny");

  const failedOpen = await runNode(
    bridge,
    {
      ...laneEnv,
      AGENT_IM_TOOL_GATE_URL: "http://127.0.0.1:1/gate",
      AGENT_IM_TOOL_GATE_FAIL_OPEN: "1",
    },
    payload,
  );
  assert.equal(failedOpen.code, 0);
  assert.equal(failedOpen.stdout.trim(), "");

  await adapter.close();
  await new Promise((resolve) => server.close(resolve));
});

test("codex and dsh honor per-turn read-only execution", () => {
  const ro = CLI_RUNTIMES.codex.buildArgs({ execution: { readOnly: true } });
  assert.ok(ro.includes("sandbox_mode=read-only"));
  const rw = CLI_RUNTIMES.codex.buildArgs({ execution: { readOnly: false } });
  assert.ok(rw.includes("sandbox_mode=workspace-write"));
  const dsh = CLI_RUNTIMES.dsh.buildArgs({ execution: { readOnly: true } });
  assert.ok(dsh.includes("read-only"));
  const dshWritableRole = CLI_RUNTIMES.dsh.buildArgs({
    role: { readOnly: false },
    execution: { readOnly: true },
  });
  assert.ok(dshWritableRole.includes("read-only"));
});

test("usage normalization preserves cache fields without double counting", () => {
  assert.deepEqual(asUsage({ inputTokens: 100, outputTokens: 5, cacheReadTokens: 80 }), {
    input_tokens: 100,
    output_tokens: 5,
    cache_read_input_tokens: 80,
    uncached_input_tokens: 20,
  });
  assert.deepEqual(
    normalizeClaudeUsage({
      input_tokens: 10,
      cache_read_input_tokens: 90,
      cache_creation_input_tokens: 5,
      output_tokens: 4,
    }),
    {
      input_tokens: 105,
      uncached_input_tokens: 15,
      cache_read_input_tokens: 90,
      cache_creation_input_tokens: 5,
      output_tokens: 4,
    },
  );
});
