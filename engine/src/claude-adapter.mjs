// Claude Code stream-json adapter for Agent IM.
// One long-lived CLI process per session (room/thread); kill+resume on interrupt.
// No external deps. Windows: spawned through cmd.exe /c because claude is a .cmd shim.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFileSync, readFileSync, mkdirSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { buildAgentPrompt, parseReply, parseReplyAll, parseReplyAllDetailed } from "./reply.mjs";
import { normalizeClaudeUsage } from "./cli-runtimes.mjs";

export { buildAgentPrompt, parseReply, parseReplyAll, parseReplyAllDetailed };

const DEFAULT_SYSTEM_PROMPT = `You are an IM participant agent. You see room messages and reply as yourself.
Be concise. Follow the response markers in the user message.
Do not use tools unless the user explicitly asks for work that needs them.`;

function quoteArg(arg) {
  const s = String(arg);
  if (s === "") return '""';
  if (!/[\s"]/u.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/** Extract displayable text from a Claude tool_result content payload. */
export function toolResultText(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content.slice(0, 6000);
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.type === "text" ? part.text : ""))
      .filter(Boolean)
      .join("\n")
      .slice(0, 6000);
  }
  if (content?.text) return String(content.text).slice(0, 6000);
  try {
    return JSON.stringify(content).slice(0, 6000);
  } catch {
    return "";
  }
}

function createQueue() {
  const items = [];
  const waiters = [];
  let ended = false;
  let error = null;
  return {
    push(value) {
      if (ended) return;
      if (waiters.length) waiters.shift()({ value, done: false });
      else items.push(value);
    },
    end() {
      if (ended) return;
      ended = true;
      while (waiters.length) waiters.shift()({ value: undefined, done: true });
    },
    fail(err) {
      error = err;
      this.end();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (items.length) {
          yield items.shift();
          continue;
        }
        if (ended) {
          if (error) throw error;
          return;
        }
        const next = await new Promise((resolve) => waiters.push(resolve));
        if (next.done) {
          if (error) throw error;
          return;
        }
        yield next.value;
      }
    },
  };
}

export function claudeArgsFor({
  bare = true,
  model = null,
  resumeId = null,
  extraArgs = [],
  systemPromptPath = null,
} = {}) {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...(bare ? ["--bare"] : []),
    "--disable-slash-commands",
    "--strict-mcp-config",
  ];
  if (systemPromptPath) args.push("--system-prompt-file", systemPromptPath);
  if (model) args.push("--model", model);
  if (resumeId) args.push("--resume", resumeId);
  args.push(...(Array.isArray(extraArgs) ? extraArgs : []));
  return args;
}

export function executionKey(execution) {
  if (!execution) return "";
  return `${execution.cwd ?? ""}\u0000${JSON.stringify(execution.extraArgs ?? [])}`;
}

export class ClaudeAdapter {
  constructor(opts = {}) {
    this.command = opts.command ?? "claude";
    this.cwd = opts.cwd ?? process.cwd();
    this.spawnFn = opts.spawnFn ?? spawn;
    this.model = opts.model;
    this.systemPrompt = opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 180_000;
    this.extraArgs = opts.extraArgs ?? [];
    // --bare skips settings/hooks. A PreToolUse gate must run without --bare.
    this.bare = opts.bare !== false;
    this.env = { ...process.env, ...(opts.env ?? {}) };
    this.sessions = new Map();
    this.closed = false;
    this.agentId = opts.agentId ?? "agent";
    // "room" (default) keeps one session per room/thread; "agent" keeps one
    // session for the whole agent so the same person remembers every room.
    this.sessionScope = opts.sessionScope ?? "room";
    this.sessionStorePath = opts.sessionStorePath ?? null;
    this.nativeIds = this.#loadSessionStore();

    this.systemPromptDir = mkdtempSync(join(tmpdir(), "agent-im-claude-"));
    this.systemPromptPath = join(this.systemPromptDir, "system-prompt.txt");
    writeFileSync(this.systemPromptPath, this.systemPrompt, "utf8");
  }

  /** Persisted thread -> native session id, so a gateway restart can --resume. */
  #loadSessionStore() {
    if (!this.sessionStorePath) return new Map();
    try {
      const raw = JSON.parse(readFileSync(this.sessionStorePath, "utf8"));
      return new Map(Object.entries(raw?.sessions ?? {}));
    } catch (err) {
      if (err?.code !== "ENOENT") {
        // A corrupt/mid-write store should not prevent startup; the next turn
        // starts a fresh native session instead of resuming.
        console.error(`[claude-adapter] ignoring unreadable session store: ${err.message}`);
      }
      return new Map();
    }
  }

  #saveSessionStore() {
    if (!this.sessionStorePath) return;
    const dir = dirname(this.sessionStorePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.sessionStorePath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ sessions: Object.fromEntries(this.nativeIds) }, null, 2), "utf8");
    renameSync(tmp, this.sessionStorePath);
  }

  #rememberSession(key, sessionId) {
    if (!sessionId) return;
    if (this.nativeIds.get(key) === sessionId) return;
    this.nativeIds.set(key, sessionId);
    this.#saveSessionStore();
  }

  capabilities() {
    return {
      streaming: true, // partial text_delta events via --include-partial-messages
      interrupt: true, // kill + resume
      resume: true,
      approval: true, // cooperative REQUEST_TOOL / human approval flow
      tools: true,
      multi_session: true, // one CLI process per room/thread
      supportsEphemeral: true,
    };
  }

  supportsEphemeral() {
    return true;
  }

  async health() {
    return [...this.sessions.values()].map((s) => ({
      key: s.key,
      laneKey: s.laneKey ?? null,
      slotId: s.slotId ?? null,
      pid: s.child?.pid,
      alive: Boolean(s.child && !s.exited),
      sessionId: s.sessionId,
      stderr: s.stderr.slice(-500),
    }));
  }

  keyFor(ctx) {
    if (ctx?.forceLaneSession) return `${ctx.roomId}/${ctx.threadId}`;
    if (this.sessionScope === "agent") return `agent:${this.agentId}`;
    return `${ctx.roomId}/${ctx.threadId}`;
  }

  async ensureSession(ctx, execution = null) {
    return this.#ensureForExecution(ctx, execution);
  }

  #ensureForExecution(ctx, execution = null) {
    if (this.closed) throw new Error("adapter closed");
    const key = this.keyFor(ctx);
    const existing = this.sessions.get(key);
    const wanted = executionKey(execution);
    if (existing?.child && !existing.exited) {
      if (existing.executionKey === wanted) return existing;
      this.#kill(existing);
      return this.#spawn(ctx, existing.sessionId ?? this.nativeIds.get(key), execution);
    }
    return this.#spawn(ctx, existing?.sessionId ?? this.nativeIds.get(key), execution);
  }

  #spawn(ctx, resumeId, execution = null) {
    const key = this.keyFor(ctx);
    const cwd = execution?.cwd ?? this.cwd;
    const extraArgs = [...this.extraArgs, ...(execution?.extraArgs ?? [])];
    const args = claudeArgsFor({
      bare: this.bare,
      model: this.model,
      resumeId,
      extraArgs,
      systemPromptPath: this.systemPromptPath,
    });

    const useShell = process.platform === "win32";
    const env = {
      ...this.env,
      AGENT_IM_AGENT_ID: this.agentId,
      ...(ctx.laneKey ? { AGENT_IM_LANE_KEY: ctx.laneKey } : {}),
      ...(ctx.slotId ? { AGENT_IM_SLOT_ID: ctx.slotId } : {}),
    };
    const child = useShell
      ? this.spawnFn(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", [this.command, ...args].map(quoteArg).join(" ")],
          {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          },
        )
      : this.spawnFn(this.command, args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });

    const session = {
      key,
      child,
      sessionId: resumeId ?? null,
      exited: false,
      pending: null,
      stderr: "",
      rl: null,
      cwd,
      execution: execution ? { ...execution } : null,
      executionKey: executionKey(execution),
      ctx: {
        roomId: ctx.roomId,
        threadId: ctx.threadId,
        laneKey: ctx.laneKey ?? null,
        slotId: ctx.slotId ?? null,
        forceLaneSession: Boolean(ctx.forceLaneSession),
      },
      laneKey: ctx.laneKey ?? null,
      slotId: ctx.slotId ?? null,
      forceLaneSession: Boolean(ctx.forceLaneSession),
    };

    session.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    session.rl.on("line", (line) => this.#onLine(session, line));
    child.stderr.on("data", (d) => {
      session.stderr += d.toString();
      if (session.stderr.length > 20_000) session.stderr = session.stderr.slice(-20_000);
    });
    child.on("error", (err) => {
      session.exited = true;
      if (session.pending) {
        session.pending.queue.fail(new Error(`claude spawn error: ${err.message}`));
        session.pending = null;
      }
    });
    child.on("exit", (code, signal) => {
      session.exited = true;
      if (session.pending) {
        session.pending.queue.fail(
          new Error(`claude exited code=${code} signal=${signal}\n${session.stderr.slice(-3000)}`),
        );
        session.pending = null;
      }
    });

    this.sessions.set(key, session);
    return session;
  }

  async *send(sessionRef, envelope, execution = null) {
    const ctx = { roomId: envelope.message.roomId, threadId: envelope.message.threadId };
    let session =
      sessionRef?.child && !sessionRef.exited ? sessionRef : this.sessions.get(sessionRef?.key ?? "");
    if (!session) {
      session = this.#ensureForExecution(
        {
          ...ctx,
          laneKey: sessionRef?.laneKey ?? ctx.laneKey,
          slotId: sessionRef?.slotId ?? ctx.slotId,
          forceLaneSession: Boolean(sessionRef?.forceLaneSession ?? ctx.forceLaneSession),
        },
        execution,
      );
    }
    if (session.pending) throw new Error("a turn is already in progress for this session");

    const queue = createQueue();
    const turn = {
      queue,
      sessionId: session.sessionId,
      text: [],
      tools: [],
      usage: null,
      cost: null,
      seenText: new Set(),
    };
    session.pending = turn;

    const timer =
      this.turnTimeoutMs > 0
        ? setTimeout(() => {
            if (session.pending === turn) {
              queue.fail(new Error(`claude turn timeout after ${this.turnTimeoutMs}ms`));
              session.pending = null;
              this.#kill(session);
            }
          }, this.turnTimeoutMs)
        : null;

    const prompt = buildAgentPrompt(envelope);
    yield { type: "prompt", text: prompt };
    session.child.stdin.write(
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: prompt }] },
      }) + "\n",
    );

    try {
      for await (const ev of queue) yield ev;
    } finally {
      if (timer) clearTimeout(timer);
      if (session.pending === turn) session.pending = null;
    }
  }

  /**
   * One-shot isolated call for light self-check judgment: fresh process, no
   * --resume, no reads/writes of the native session store, tools disabled,
   * small caller-provided system prompt, single turn, bounded input/output and
   * timeout. The process is not registered in this.sessions and its temp
   * system prompt is removed after the call.
   */
  async ephemeralSend({
    prompt = "",
    system = "",
    model = null,
    maxOutputTokens = 64,
    timeoutMs = 20_000,
    tools = false,
  } = {}) {
    if (this.closed) throw new Error("adapter closed");
    const inputText = String(prompt ?? "").slice(0, 1500);
    const outputLimit = Math.max(1, Math.min(1024, Math.floor(Number(maxOutputTokens) || 64)));
    const timeout = Math.max(1, Math.min(120_000, Math.floor(Number(timeoutMs) || 20_000)));
    const tempDir = mkdtempSync(join(tmpdir(), "agent-im-claude-ephemeral-"));
    const systemPath = join(tempDir, "system-prompt.txt");
    writeFileSync(systemPath, String(system ?? ""), "utf8");
    // Ephemeral isolation is independent of the normal adapter config. Use
    // --safe-mode (OAuth/keychain-compatible: disables CLAUDE.md, skills,
    // plugins, hooks, MCP servers, custom commands/agents and other
    // customizations) because --bare only accepts API keys/apiKeyHelper and
    // never reads OAuth/keychain, which would fail quiet for OAuth-only agents.
    // Also never resume, never persist the one-shot session, and force tools off.
    const args = claudeArgsFor({
      bare: false,
      model: model ?? this.model ?? null,
      resumeId: null,
      extraArgs: ["--safe-mode", "--no-session-persistence", "--tools", "", "--permission-mode", "dontAsk"],
      systemPromptPath: systemPath,
    });
    const env = {
      ...this.env,
      AGENT_IM_AGENT_ID: this.agentId,
      AGENT_IM_SELF_CHECK_EPHEMERAL: "1",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(outputLimit),
    };
    const useShell = process.platform === "win32";
    let child;
    try {
      child = useShell
        ? this.spawnFn(
            process.env.ComSpec || "cmd.exe",
            ["/d", "/s", "/c", [this.command, ...args].map(quoteArg).join(" ")],
            {
              cwd: this.cwd,
              env,
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            },
          )
        : this.spawnFn(this.command, args, {
            cwd: this.cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
    } catch (err) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
      throw err;
    }
    return await new Promise((resolve, reject) => {
      let settled = false;
      let text = "";
      let usage = null;
      let costUsd = null;
      let stderr = "";
      const started = Date.now();
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const timer = setTimeout(() => {
        const err = new Error(`claude ephemeral timeout after ${timeout}ms`);
        err.code = "light_selfcheck_timeout";
        finish(err);
      }, timeout);
      const cleanup = () => {
        clearTimeout(timer);
        try {
          rl.close();
        } catch {}
        try {
          child.stdin?.destroy?.();
        } catch {}
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {}
      };
      const finish = (err, payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#killChild(child);
        if (err) reject(err);
        else resolve(payload);
      };
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (ev.type === "assistant") {
          for (const block of ev.message?.content ?? []) {
            if (block?.type === "text" && block.text) text += block.text;
          }
          return;
        }
        if (ev.type === "result") {
          if (!text && typeof ev.result === "string") text = ev.result;
          usage = normalizeClaudeUsage(ev.usage ?? null);
          costUsd = ev.total_cost_usd ?? null;
          if (ev.is_error) {
            finish(new Error("claude ephemeral result error"));
            return;
          }
          finish(null, {
            text: String(text).trim(),
            usage,
            costUsd,
            durationMs: Date.now() - started,
          });
          return;
        }
        if (ev.type === "error") {
          finish(new Error(`claude ephemeral error: ${JSON.stringify(ev).slice(0, 500)}`));
        }
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 4000) stderr = stderr.slice(-4000);
      });
      child.on("error", (err) => finish(new Error(`claude ephemeral spawn error: ${err.message}`)));
      child.on("exit", (code, signal) => {
        if (settled) return;
        if (code === 0 && text) {
          finish(null, {
            text: String(text).trim(),
            usage,
            costUsd,
            durationMs: Date.now() - started,
          });
          return;
        }
        finish(
          new Error(
            `claude ephemeral exited code=${code} signal=${signal}${stderr ? `\n${stderr.slice(-500)}` : ""}`,
          ),
        );
      });
      try {
        child.stdin?.on?.("error", () => {});
        const payload =
          JSON.stringify({
            type: "user",
            message: { role: "user", content: [{ type: "text", text: inputText }] },
          }) + "\n";
        if (tools === false) {
          // tools are disabled by argv above; the flag is accepted for API
          // symmetry and to reject callers that expect tool access here.
        }
        if (child.stdin?.end) child.stdin.end(payload);
        else child.stdin?.write?.(payload);
      } catch (err) {
        finish(err);
      }
    });
  }

  #onLine(session, line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      // CLI may print non-JSON warnings to stdout; keep them for debugging.
      return;
    }

    if (ev.type === "system" && ev.subtype === "init") {
      session.sessionId = ev.session_id ?? session.sessionId;
      this.#rememberSession(session.key, session.sessionId);
      return;
    }
    if (ev.type === "system" && String(ev.subtype ?? "").startsWith("hook")) return;
    if (ev.type === "system" && String(ev.subtype ?? "").startsWith("rate_limit")) return;

    const turn = session.pending;
    if (!turn) return;

    if (ev.type === "stream_event") {
      const inner = ev.event;
      if (inner?.type === "content_block_delta" && inner.delta?.type === "text_delta" && inner.delta.text) {
        turn.queue.push({ type: "text_delta", text: inner.delta.text });
      } else if (
        inner?.type === "content_block_delta" &&
        inner.delta?.type === "thinking_delta" &&
        inner.delta.thinking
      ) {
        turn.queue.push({ type: "progress" });
      }
      return;
    }

    if (ev.type === "assistant") {
      const blocks = ev.message?.content ?? [];
      for (const block of blocks) {
        if (block.type === "text" && block.text) {
          const key = `${ev.message?.id}:${block.text}`;
          if (!turn.seenText.has(key)) {
            turn.seenText.add(key);
            turn.text.push(block.text);
            turn.queue.push({ type: "message", text: block.text });
          }
        } else if (block.type === "tool_use") {
          const tool = { type: "tool_use", name: block.name, input: block.input, id: block.id };
          turn.tools.push(tool);
          turn.queue.push(tool);
        }
      }
      return;
    }

    if (ev.type === "user") {
      const blocks = ev.message?.content ?? [];
      for (const block of blocks) {
        if (block.type === "tool_result") {
          turn.queue.push({
            type: "tool_result",
            toolUseId: block.tool_use_id,
            isError: block.is_error ?? false,
            output: toolResultText(block.content),
          });
        }
      }
      return;
    }

    if (ev.type === "result") {
      turn.sessionId = ev.session_id ?? turn.sessionId;
      session.sessionId = turn.sessionId ?? session.sessionId;
      this.#rememberSession(session.key, session.sessionId);
      turn.usage = normalizeClaudeUsage(ev.usage ?? null);
      turn.cost = ev.total_cost_usd ?? null;
      turn.queue.push({
        type: "usage",
        usage: turn.usage,
        costUsd: turn.cost,
        sessionId: turn.sessionId,
        isError: Boolean(ev.is_error),
        durationMs: ev.duration_ms,
      });
      turn.queue.push({
        type: "turn_end",
        sessionId: turn.sessionId,
        text: turn.text.join("").trim(),
        isError: Boolean(ev.is_error),
      });
      turn.queue.end();
      session.pending = null;
      return;
    }

    if (ev.type === "error") {
      turn.queue.fail(new Error(`claude error: ${JSON.stringify(ev).slice(0, 2000)}`));
      session.pending = null;
    }
  }

  async interrupt(sessionRef) {
    const session = sessionRef?.child ? sessionRef : this.sessions.get(sessionRef?.key ?? "");
    if (!session) return;
    if (session.pending) {
      const turn = session.pending;
      session.pending = null;
      turn.queue.fail(new Error("interrupted"));
    }
    this.#kill(session);
  }

  async resume(sessionRef) {
    const session = sessionRef?.child ? sessionRef : this.sessions.get(sessionRef?.key ?? "");
    if (!session) throw new Error("unknown session");
    const ctx = session.ctx ?? {
      roomId: session.key.split("/")[0],
      threadId: session.key.split("/").slice(1).join("/"),
    };
    const execution = session.execution ?? null;
    this.#kill(session);
    return this.#spawn(ctx, session.sessionId, execution);
  }

  async releaseSession(sessionRef) {
    if (sessionRef?.key) this.sessions.delete(sessionRef.key);
  }

  #kill(session) {
    try {
      session.rl?.close();
    } catch {}
    this.#killChild(session.child);
    session.exited = true;
  }

  #killChild(child) {
    try {
      if (process.platform === "win32" && child?.pid) {
        spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `taskkill /PID ${child.pid} /T /F`], {
          windowsHide: true,
        });
      } else {
        child?.kill("SIGKILL");
      }
    } catch {}
  }

  /** Drop every native session so the next turn starts with a fresh context. */
  async resetSessions() {
    for (const session of this.sessions.values()) this.#kill(session);
    this.sessions.clear();
    this.nativeIds.clear();
    if (this.sessionStorePath) {
      mkdirSync(dirname(this.sessionStorePath), { recursive: true });
      writeFileSync(this.sessionStorePath, JSON.stringify({ sessions: {} }, null, 2), "utf8");
    }
  }

  async close() {
    this.closed = true;
    for (const session of this.sessions.values()) this.#kill(session);
    rmSync(this.systemPromptDir, { recursive: true, force: true });
  }
}
