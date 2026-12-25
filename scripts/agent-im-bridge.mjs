#!/usr/bin/env node
// Resident bridge for external agents (Codex / Hermes / DSH / custom command).
//
// Polls the Agent API inbox (`/wait`), builds a room prompt, invokes a local
// runtime CLI, posts the reply back to the room and acknowledges the inbox
// event. The agent token comes from AGENT_IM_AGENT_TOKEN or --config; it is
// never printed or written to disk.
//
// Usage:
//   AGENT_IM_URL=http://127.0.0.1:8790 AGENT_IM_AGENT_TOKEN=aim_agt_... \
//     node scripts/agent-im-bridge.mjs --runtime codex [--cwd dir] [--max-events N]

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentApiCall, loadClientConfig } from "./agent-im-client.mjs";

function parseBridgeArgs(args) {
  const values = new Set(["runtime", "command", "cwd", "max-events", "timeout", "poll-timeout"]);
  const flags = new Set(["once", "quiet", "no-session"]);
  const out = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    if (flags.has(name)) {
      out[name] = true;
    } else if (values.has(name)) {
      const value = args[i + 1];
      if (value === undefined)
        throw Object.assign(new Error(`missing value for --${name}`), { code: "invalid_args" });
      out[name] = value;
      i += 1;
    }
  }
  return out;
}

function log(message) {
  process.stdout.write(`[agent-im-bridge] ${message}\n`);
}

function runCommand(
  command,
  args,
  { cwd, input, timeoutMs = 300_000, shell = false, cancelRef = null } = {},
) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: cwd || process.cwd(),
        shell,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cancelRef) cancelRef.kill = null;
      if (err) reject(err);
      else resolve(value);
    };
    const killProcess = () => {
      try {
        if (process.platform === "win32" && child?.pid) {
          spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `taskkill /PID ${child.pid} /T /F`], {
            windowsHide: true,
            stdio: "ignore",
          });
        } else if (child?.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child?.kill("SIGKILL");
          }
        } else {
          child?.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    };
    const stopChild = () => {
      killProcess();
      try {
        child?.stdout?.destroy?.();
        child?.stderr?.destroy?.();
        child?.stdin?.destroy?.();
      } catch {
        // ignore
      }
    };
    if (cancelRef) {
      cancelRef.kill = () => {
        cancelRef.interrupted = true;
        stopChild();
        finish(Object.assign(new Error("runtime interrupted"), { code: "runtime_interrupted" }));
      };
    }
    const timer = setTimeout(() => {
      stopChild();
      finish(Object.assign(new Error("runtime timed out"), { code: "runtime_timeout" }));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    child.on("error", (err) => finish(err));
    child.on("exit", (code, signal) => {
      if (code === 0) finish(null, { stdout, stderr });
      else
        finish(
          Object.assign(new Error(`runtime exited code=${code} signal=${signal}: ${stderr.slice(-500)}`), {
            code: "runtime_failed",
          }),
        );
    });
    try {
      child.stdin?.on("error", () => {});
      child.stdin?.end(input ?? "");
    } catch {
      // ignore
    }
  });
}

function extractRuntimeReply(runtime, stdout) {
  const text = String(stdout ?? "");
  if (runtime === "codex" || runtime === "command") return text.trim();
  if (runtime === "hermes" || runtime === "dsh") {
    let combined = "";
    let resultText = null;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === "text" && ev.text) combined += ev.text;
        else if (
          (ev.type === "result" || ev.type === "final" || ev.type === "message") &&
          typeof ev.text === "string"
        ) {
          resultText = ev.text;
        } else if (typeof ev.message === "string" && ev.type !== "error") {
          resultText = ev.message;
        }
      } catch {
        // ignore non-JSON log line
      }
    }
    return (resultText ?? combined).trim();
  }
  return text.trim();
}

function runtimeCommand(runtime, opts) {
  if (opts.command || runtime === "command") {
    if (!opts.command)
      throw Object.assign(new Error("--command is required for runtime=command"), { code: "invalid_args" });
    return { command: opts.command, args: [], shell: true, parseAs: "command" };
  }
  if (runtime === "codex") {
    return {
      command: process.env.AGENT_IM_CODEX_BIN || "codex",
      args: ["exec", "--skip-git-repo-check", "-"],
      shell: process.platform === "win32",
      parseAs: "codex",
    };
  }
  if (runtime === "hermes") {
    return {
      command: process.env.AGENT_IM_HERMES_BIN || "hermes",
      args: [
        "chat",
        "--query-file",
        "-",
        "--oneshot",
        "--format",
        "stream-json",
        "--quiet",
        "--source",
        "tool",
      ],
      shell: process.platform === "win32",
      parseAs: "hermes",
    };
  }
  if (runtime === "dsh") {
    return {
      command: process.env.AGENT_IM_DSH_BIN || "dsh",
      args: [
        "--profile",
        "headless",
        "--json",
        "--permission-mode",
        "workspace-write",
        "--approval-policy",
        "never",
        "-",
      ],
      shell: process.platform === "win32",
      parseAs: "dsh",
    };
  }
  throw Object.assign(new Error(`unsupported runtime: ${runtime}`), { code: "invalid_runtime" });
}

async function buildRoomPrompt(config, event, me) {
  const eventPrompt = String(event.prompt ?? "").trim();
  if (eventPrompt) {
    return `你是 Agent IM 外部 Agent ${me?.agent?.id ?? ""}。\n请处理以下自动化/系统触发任务：\n${eventPrompt}\n\n只输出需要发回房间的回复正文。`;
  }
  let messages = [];
  try {
    const res = await agentApiCall(config, `/rooms/${encodeURIComponent(event.roomId)}/messages?limit=40`);
    messages = Array.isArray(res?.messages) ? res.messages : [];
  } catch {
    messages = [];
  }
  let trigger = messages.find((m) => m.id === event.eventId) ?? null;
  let slice = messages;
  if (trigger) {
    const index = messages.findIndex((m) => m.id === event.eventId);
    slice = messages.slice(Math.max(0, index - 20), index + 1);
  } else {
    slice = messages.slice(-20);
  }
  const lines = slice
    .filter((m) => m && !m.redacted && String(m.text ?? "").trim())
    .map(
      (m) =>
        `[${m.kind === "human" || m.senderKind === "human" ? "人类" : m.kind || "成员"}] ${m.senderName || m.sender || "?"}: ${m.text}`,
    );
  const triggerLine = trigger
    ? `\n当前触发消息：${trigger.senderName || trigger.sender}: ${trigger.text}`
    : "";
  return `你是 Agent IM 外部 Agent ${me?.agent?.id ?? ""}，正在参与一个群聊。以下是最近对话：\n${lines.join("\n")}${triggerLine}\n\n请以你自己的身份回复当前触发消息。只输出要发送到房间的回复正文，不要输出思考过程或代码块标记。`;
}

function sessionFilePath(agentId) {
  const dir = process.env.AGENT_IM_BRIDGE_STATE_DIR || join(tmpdir(), "agent-im-bridge");
  mkdirSync(dir, { recursive: true });
  const key = createHash("sha256")
    .update(String(agentId || "unknown"))
    .digest("hex")
    .slice(0, 24);
  return join(dir, `session-${key}.json`);
}

function loadSessionHistory(filePath) {
  try {
    if (!existsSync(filePath)) return [];
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return Array.isArray(raw?.turns) ? raw.turns.slice(-8) : [];
  } catch {
    return [];
  }
}

function saveSessionHistory(filePath, turns) {
  try {
    writeFileSync(filePath, JSON.stringify({ version: 1, turns: turns.slice(-8) }, null, 2) + "\n");
    try {
      chmodSync(filePath, 0o600);
    } catch {
      /* best effort */
    }
  } catch {
    // session history is best effort
  }
}

function withSessionContext(prompt, turns) {
  if (!turns.length) return prompt;
  const lines = turns.map(
    (t) => `用户/事件: ${String(t.prompt ?? "").slice(0, 500)}\n回复: ${String(t.reply ?? "").slice(0, 500)}`,
  );
  return `以下是本 Agent 之前的对话摘要（用于保持上下文连续）：\n${lines.join("\n---\n")}\n\n${prompt}`;
}

async function main() {
  const loaded = loadClientConfig(process.argv.slice(2));
  const opts = parseBridgeArgs(loaded.args);
  const runtime = String(opts.runtime || process.env.AGENT_IM_BRIDGE_RUNTIME || "codex").toLowerCase();
  const spec = runtimeCommand(runtime, opts);
  const maxEvents = opts["max-events"] !== undefined ? Math.max(1, Number(opts["max-events"]) || 1) : 0;
  const pollTimeout = Math.min(30, Math.max(1, Number(opts["poll-timeout"] ?? opts.timeout ?? 20) || 20));
  const quiet = Boolean(opts.quiet);
  const who = await agentApiCall(loaded, "/whoami");
  if (!quiet) log(`bridge ready runtime=${runtime} agent=${who?.agent?.id ?? "?"}`);
  let cursor = null;
  let controlCursor = 0;
  let handled = 0;
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  const pollControl = async () => {
    let res;
    try {
      res = await agentApiCall(loaded, `/control?after=${encodeURIComponent(String(controlCursor))}`);
    } catch {
      return [];
    }
    if (res?.nextCursor !== undefined) {
      const next = Number(res.nextCursor);
      if (Number.isFinite(next)) controlCursor = next;
    }
    return Array.isArray(res?.events) ? res.events : [];
  };
  const startControlWatcher = (onInterrupt) => {
    let stopped = false;
    let timer = null;
    const tick = async () => {
      if (stopped) return;
      const events = await pollControl();
      for (const event of events) {
        if (event?.type === "interrupt") onInterrupt(event);
      }
      if (!stopped) timer = setTimeout(tick, 200);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Drain stale control directives queued before this bridge started.
  await pollControl();
  while (!stopping && (!maxEvents || handled < maxEvents)) {
    const query = new URLSearchParams({ timeout: String(pollTimeout) });
    if (cursor) query.set("after", cursor);
    let result;
    try {
      result = await agentApiCall(loaded, `/wait?${query.toString()}`);
    } catch (err) {
      if (stopping) break;
      if (!quiet) log(`wait failed: ${err.message}; retrying`);
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (result?.nextCursor) cursor = result.nextCursor;
    const events = Array.isArray(result?.events) ? result.events : [];
    if (!events.length) {
      if (opts.once) break;
      continue;
    }
    let interruptedBatch = false;
    for (const event of events) {
      if (stopping || (maxEvents && handled >= maxEvents)) break;
      if (interruptedBatch) {
        const restId = String(event.eventId ?? "");
        if (restId) {
          await agentApiCall(loaded, `/inbox/${encodeURIComponent(restId)}/ack`, {
            method: "POST",
            body: { status: "skipped" },
          }).catch(() => {});
        }
        handled += 1;
        continue;
      }
      if (event.status && event.status !== "pending") continue;
      const eventId = String(event.eventId ?? "");
      try {
        if (!eventId) continue;
        const basePrompt = await buildRoomPrompt(loaded, event, who);
        const sessionPath = sessionFilePath(who?.agent?.id ?? "agent");
        const sessionTurns = opts["no-session"] ? [] : loadSessionHistory(sessionPath);
        const prompt = withSessionContext(basePrompt, sessionTurns);
        const runStartedAt = Date.now();
        const cancelRef = { kill: null, interrupted: false };
        const stopWatcher = startControlWatcher((controlEvent) => {
          if (typeof controlEvent.at === "number" && controlEvent.at < runStartedAt - 1000) return;
          if (controlEvent.roomId && event.roomId && controlEvent.roomId !== event.roomId) return;
          cancelRef.interrupted = true;
          cancelRef.kill?.();
        });
        let stdout = "";
        let runError = null;
        try {
          ({ stdout } = await runCommand(spec.command, spec.args, {
            cwd: opts.cwd || process.cwd(),
            input: prompt,
            timeoutMs: Math.max(30_000, Number(process.env.AGENT_IM_BRIDGE_TIMEOUT_MS || 300_000)),
            shell: spec.shell,
            cancelRef,
          }));
        } catch (err) {
          runError = err;
        } finally {
          stopWatcher();
        }
        if (cancelRef.interrupted || runError?.code === "runtime_interrupted") {
          await agentApiCall(loaded, `/inbox/${encodeURIComponent(eventId)}/ack`, {
            method: "POST",
            body: { status: "skipped" },
          }).catch(() => {});
          handled += 1;
          interruptedBatch = true;
          if (!quiet) log(`interrupted event=${eventId} room=${event.roomId}`);
          continue;
        }
        if (runError) throw runError;
        const reply = extractRuntimeReply(spec.parseAs, stdout);
        if (!opts["no-session"] && reply) {
          saveSessionHistory(sessionPath, [...sessionTurns, { prompt: basePrompt, reply, at: Date.now() }]);
        }
        if (reply) {
          await agentApiCall(loaded, `/rooms/${encodeURIComponent(event.roomId)}/messages`, {
            method: "POST",
            body: { text: reply, threadId: event.threadId || "main" },
            headers: { "Idempotency-Key": `bridge-${who?.agent?.id ?? "agent"}-${eventId}` },
          });
        }
        await agentApiCall(loaded, `/inbox/${encodeURIComponent(eventId)}/ack`, {
          method: "POST",
          body: { status: reply ? "processed" : "skipped" },
        });
        handled += 1;
        if (!quiet) log(`handled event=${eventId} room=${event.roomId} replyChars=${reply.length}`);
      } catch (err) {
        if (!quiet) log(`event=${eventId} failed: ${err.message}`);
        try {
          await agentApiCall(loaded, `/inbox/${encodeURIComponent(eventId)}/ack`, {
            method: "POST",
            body: { status: "skipped" },
          });
        } catch {
          // best effort
        }
        handled += 1;
      }
    }
  }
  if (!quiet) log(`bridge stopped handled=${handled}`);
}

main().catch((err) => {
  process.stderr.write(`[agent-im-bridge] ERROR: ${err?.message ?? String(err)}\n`);
  process.exitCode = 1;
});
