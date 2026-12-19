// Runtime profiles for the generic CliAdapter.
// Each profile knows how to build argv, parse its CLI output, and inject env.
// Keeping profiles separate means a runtime can later be swapped for a
// dedicated adapter without changing the gateway or the control plane.

import "./config.mjs";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Optional explicit binary paths. When unset (or missing), the adapter falls
// back to the command name on PATH (hermes / dsh).
const CODEX_BIN = process.env.AGENT_IM_CODEX_BIN?.trim() || "codex";
const OPENCLAW_BIN = process.env.AGENT_IM_OPENCLAW_BIN?.trim() || "openclaw";
const HERMES_BIN = process.env.AGENT_IM_HERMES_BIN?.trim() || "";
const DSH_BIN = process.env.AGENT_IM_DSH_BIN?.trim() || "dsh";
const DSH_EXE = process.env.AGENT_IM_DSH_EXE?.trim() || "";
// For a Desktop DSH install, point AGENT_IM_DSH_CLI at the cli.js inside
// app.asar and set AGENT_IM_DSH_EXE to the Electron executable.
const DSH_CLI = process.env.AGENT_IM_DSH_CLI?.trim() || "";
const DSH_PROVIDER = process.env.AGENT_IM_DSH_PROVIDER?.trim() || "deepseek-official";
const hasHermesBin = Boolean(HERMES_BIN) && existsSync(HERMES_BIN);
const hasDshExe = Boolean(DSH_EXE) && existsSync(DSH_EXE);
// The CLI lives inside app.asar, so a plain Node existsSync cannot see it;
// the Electron binary can load it (same path the shipped dsh.cmd uses).
const dshArgsPrefix = hasDshExe && DSH_CLI ? ["--expose-internals", DSH_CLI] : [];

function firstNumber(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const value = Number(obj[key]);
    if (obj[key] !== undefined && obj[key] !== null && Number.isFinite(value)) return value;
  }
  return null;
}

// Normalize provider usage into one shape:
//   input_tokens          total prompt tokens (context occupancy)
//   uncached_input_tokens prompt tokens billed as cache miss
//   cache_read_input_tokens / cache_creation_input_tokens (when reported)
// Provider inputs differ: OpenAI/Codex input includes cached tokens, while
// Claude input_tokens excludes cache_read/cache_creation. estimateCost relies on
// uncached_input_tokens to avoid double counting.
export function asUsage(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const input = firstNumber(tokens, ["input", "inputTokens", "input_tokens", "prompt_tokens"]);
  const output = firstNumber(tokens, ["output", "outputTokens", "output_tokens", "completion_tokens"]);
  const total = firstNumber(tokens, ["total", "totalTokens", "total_tokens"]);
  const cacheRead = firstNumber(tokens, [
    "cache_read_input_tokens",
    "cached_input_tokens",
    "cachedInputTokens",
    "cache_read_tokens",
    "cacheReadTokens",
    "prompt_cache_hit_tokens",
  ]);
  const cacheCreation = firstNumber(tokens, [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cacheCreationTokens",
  ]);
  const explicitUncached = firstNumber(tokens, ["uncached_input_tokens", "uncachedInputTokens"]);
  const out = {};
  if (input !== null) out.input_tokens = input;
  if (output !== null) out.output_tokens = output;
  if (total !== null) out.total_tokens = total;
  if (cacheRead !== null) out.cache_read_input_tokens = cacheRead;
  if (cacheCreation !== null) out.cache_creation_input_tokens = cacheCreation;
  if (explicitUncached !== null) {
    out.uncached_input_tokens = explicitUncached;
  } else if (input !== null && (cacheRead !== null || cacheCreation !== null)) {
    // Treat a reported cache value as a subset of input_tokens when it fits
    // (Codex/Hermes-style totals); otherwise input is already uncached (Claude).
    const read = cacheRead ?? 0;
    const creation = cacheCreation ?? 0;
    out.uncached_input_tokens =
      input >= read + creation ? Math.max(0, input - read - creation) : input + creation;
  }
  return out;
}

export function normalizeClaudeUsage(usage) {
  if (!usage || typeof usage !== "object") return usage;
  const uncached = firstNumber(usage, ["input_tokens", "inputTokens"]) ?? 0;
  const cacheRead = firstNumber(usage, ["cache_read_input_tokens"]) ?? 0;
  const cacheCreation = firstNumber(usage, ["cache_creation_input_tokens"]) ?? 0;
  const output = firstNumber(usage, ["output_tokens", "outputTokens"]) ?? 0;
  return {
    ...usage,
    input_tokens: uncached + cacheRead + cacheCreation,
    uncached_input_tokens: uncached + cacheCreation,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    output_tokens: output,
  };
}

function codexApprovalHookConfig({ command, matcher = ".*", timeoutSec = 10 }) {
  const timeout = Math.max(1, Number(timeoutSec) || 10);
  // Codex hook entries use `timeout` (seconds); `timeoutSec` is rejected by
  // current CLI versions (0.175.x) as an unknown configuration field.
  return `hooks.PreToolUse=[{matcher=${JSON.stringify(matcher)},hooks=[{type="command",command=${JSON.stringify(command)},timeout=${timeout}}]}]`;
}

function sanitizeKey(value) {
  return (
    String(value ?? "agent")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "agent"
  );
}

export const CLI_RUNTIMES = {
  codex: {
    name: "codex",
    command: CODEX_BIN,
    promptMode: "stdin",
    capabilities: {
      streaming: true,
      interrupt: true,
      resume: true,
      approval: false,
      tools: false,
      multi_session: true,
      approvalHook: {
        supported: true,
        blocking: true,
        autoWire: true,
        mechanism: "codex-pre-tool-use-hook",
        event: "PreToolUse",
        config: "codex -c hooks.PreToolUse=[...] (hooks feature is stable in 0.162.1)",
        decisions: {
          allow: "bare exit 0, no stdout",
          deny: "hookSpecificOutput.permissionDecision=deny + non-empty reason",
          ask: "unsupported by Codex; never emit (it fails the hook and continues the tool call)",
        },
        trust: {
          required: true,
          bypassFlag: "--dangerously-bypass-hook-trust",
          note: "unreviewed hooks need this flag or persisted /hooks review",
        },
        failSafe: "bridge denies on callback timeout/error; fail-open is explicit opt-in",
      },
    },
    buildArgs({ resumeId, model, approvalHook, role, execution, fullAccess }) {
      // Codex owns its file/sandbox scope. fullAccess is the explicit
      // operator override: no sandbox, network included. Otherwise the role
      // decides (reviewer read-only, coder workspace-write) and a ro lease
      // can only tighten it.
      const full = Boolean(fullAccess);
      const readOnly = full ? false : Boolean(execution?.readOnly || role?.readOnly);
      const args = resumeId
        ? ["exec", "resume", "--json", "--skip-git-repo-check"]
        : ["exec", "--json", "--skip-git-repo-check"];
      args.push(
        "-c",
        `sandbox_mode=${full ? "danger-full-access" : readOnly ? "read-only" : "workspace-write"}`,
        "-c",
        "approval_policy=never",
      );
      if (model) args.push("-m", model);
      if (approvalHook?.command) {
        args.push("--dangerously-bypass-hook-trust");
        args.push("-c", codexApprovalHookConfig(approvalHook));
      }
      if (resumeId) args.push(resumeId);
      args.push("-");
      return args;
    },
    parseLine(line, state) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return [];
      }
      const out = [];
      if (ev.type === "thread.started" && ev.thread_id) {
        state.sessionId = ev.thread_id;
      } else if (ev.type === "item.completed" && ev.item?.type === "agent_message") {
        const text = String(ev.item.text ?? "").trim();
        if (text) {
          state.text = state.text ? `${state.text}\n${text}` : text;
          out.push({ type: "progress" });
          out.push({ type: "message", text });
        }
      } else if (ev.type === "item.started" && ev.item?.type) {
        if (["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(ev.item.type)) {
          out.push({ type: "tool_use", name: ev.item.type, input: ev.item });
        } else {
          out.push({ type: "progress" });
        }
      } else if ((ev.type === "item.updated" || ev.type === "item.completed") && ev.item?.type) {
        out.push({ type: "progress" });
      } else if (ev.type === "turn.completed") {
        const u = ev.usage ?? {};
        const input = firstNumber(u, ["input_tokens", "input"]);
        const cached = firstNumber(u, ["cached_input_tokens", "cache_read_input_tokens"]);
        const output = firstNumber(u, ["output_tokens", "output"]);
        state.usage = {
          ...(input !== null ? { input_tokens: input } : {}),
          ...(output !== null ? { output_tokens: output } : {}),
          ...(cached !== null
            ? {
                cached_input_tokens: cached,
                cache_read_input_tokens: cached,
                uncached_input_tokens: Math.max(0, (input ?? 0) - cached),
              }
            : {}),
        };
        out.push({ type: "usage", usage: state.usage, costUsd: null, sessionId: state.sessionId });
        out.push({ type: "turn_end", text: state.text.trim(), sessionId: state.sessionId });
      } else if (ev.type === "turn.failed" || ev.type === "error") {
        state.error = ev.error?.message ?? ev.message ?? JSON.stringify(ev).slice(0, 500);
      }
      return out;
    },
  },

  hermes: {
    name: "hermes",
    command: hasHermesBin ? HERMES_BIN : HERMES_BIN || "hermes",
    promptMode: "stdin",
    env: {},
    capabilities: {
      streaming: true,
      interrupt: true,
      resume: true,
      approval: false,
      tools: false,
      multi_session: true,
      approvalHook: {
        supported: true,
        blocking: true,
        autoWire: false,
        mechanism: "hermes-shell-pre-tool-call",
        event: "pre_tool_call",
        config: "hooks.pre_tool_call in HERMES_HOME/config.yaml; --accept-hooks or shell-hooks allowlist",
        decisions: {
          allow: "empty {} / no output",
          deny: '{"decision":"block","reason":"..."} or exit 2',
        },
        failSafe: "set fail_closed: true; bridge emits block on callback timeout/error",
        operatorWire:
          "point the hook command at the generated bridge with AGENT_IM_APPROVAL_WIRE=hermes; the adapter does not rewrite HERMES_HOME",
      },
    },
    buildArgs({ resumeId, model, profileName }) {
      // `-p/--profile` is a Hermes global flag consumed before argparse; it
      // must precede the `chat` subcommand. Empty means Hermes' default profile.
      const args = [];
      if (profileName) args.push("-p", String(profileName));
      args.push(
        "chat",
        "--query-file",
        "-",
        "--oneshot",
        "--format",
        "stream-json",
        "--quiet",
        "--source",
        "tool",
      );
      if (resumeId) args.push("--resume", resumeId);
      if (model) args.push("-m", model);
      return args;
    },
    parseLine(line, state) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return [];
      }
      const out = [];
      if (ev.type === "system" && ev.subtype === "init") {
        if (ev.session_id) state.sessionId = ev.session_id;
      } else if (ev.type === "text" && ev.text) {
        state.text += ev.text;
        out.push({ type: "text_delta", text: ev.text });
      } else if (ev.type === "tool_use") {
        out.push({
          type: "tool_use",
          id: ev.tool_call_id ?? null,
          name: ev.name ?? "unknown",
          input: ev.input,
        });
      } else if (ev.type === "tool_result") {
        out.push({
          type: "tool_result",
          toolUseId: ev.tool_call_id ?? null,
          output: ev.output ?? "",
          isError: Boolean(ev.is_error),
        });
      } else if (ev.type === "result") {
        if (ev.session_id) state.sessionId = ev.session_id;
        if (ev.text != null) state.text = ev.text;
        state.usage = asUsage(ev.tokens);
        if (Number(ev.exit_code) !== 0) state.error = `exit_code ${ev.exit_code}`;
        out.push({ type: "usage", usage: state.usage, costUsd: null, sessionId: state.sessionId });
        out.push({ type: "turn_end", text: state.text.trim(), sessionId: state.sessionId });
      } else if (ev.type === "error") {
        state.error = ev.message ?? JSON.stringify(ev).slice(0, 500);
      }
      return out;
    },
  },

  openclaw: {
    name: "openclaw",
    command: OPENCLAW_BIN,
    promptMode: "file",
    capabilities: {
      streaming: false,
      interrupt: true,
      resume: true,
      approval: false,
      tools: false,
      multi_session: true,
      approvalHook: {
        supported: false,
        blocking: true,
        autoWire: false,
        mechanism: "host-exec-approval-policy",
        config: "openclaw approvals / exec-policy; effective security=allowlist, ask=on-miss, fallback=deny",
        reason:
          "`openclaw agent` exposes no per-turn pre-tool callback; internal hooks cover gateway/bootstrap/command/session events, not tool calls",
        failSafe: "existing host exec policy is unchanged; cooperative turn-level approval only",
      },
    },
    buildArgs({ promptPath, agentName, model }) {
      const target = "main";
      const args = [
        "agent",
        "--agent",
        target,
        "--session-key",
        `agent:${target}:agent-im-${sanitizeKey(agentName)}`,
        "--message-file",
        promptPath,
        "--json",
        "--timeout",
        "240",
      ];
      if (model) args.push("--model", model);
      return args;
    },
    parseOutput(stdout, state) {
      const text = stdout.trim();
      if (!text) throw new Error("empty openclaw output");
      const start = text.indexOf("{");
      if (start < 0) throw new Error(`openclaw output is not JSON: ${text.slice(0, 300)}`);
      const payload = JSON.parse(text.slice(start));
      if (payload.status && payload.status !== "ok") {
        state.error = payload.summary ?? payload.status;
        return [];
      }
      const result = payload.result ?? {};
      const reply = (result.payloads ?? [])
        .map((p) => String(p.text ?? ""))
        .filter(Boolean)
        .join("\n")
        .trim();
      state.text = reply;
      state.sessionId = result.meta?.agentMeta?.sessionId ?? state.sessionId;
      state.usage = asUsage(result.meta?.agentMeta?.usage);
      state.costUsd = Number(result.meta?.costUsd ?? result.meta?.agentMeta?.costUsd) || null;
      return [
        { type: "message", text: reply },
        { type: "usage", usage: state.usage, costUsd: state.costUsd, sessionId: state.sessionId },
        { type: "turn_end", text: reply, sessionId: state.sessionId },
      ];
    },
  },

  dsh: {
    name: "dsh",
    // dsh.cmd lives under a path with spaces; spawn the Electron binary in
    // Node mode directly (the shim does the same: ELECTRON_RUN_AS_NODE=1).
    command: hasDshExe ? DSH_EXE : DSH_BIN,
    shell: hasDshExe ? false : undefined,
    env: hasDshExe ? { ELECTRON_RUN_AS_NODE: "1" } : {},
    promptMode: "stdin",
    capabilities: {
      streaming: true,
      interrupt: true,
      resume: true,
      approval: false,
      tools: false,
      multi_session: true,
      approvalHook: {
        supported: false,
        blocking: false,
        autoWire: false,
        mechanism: "permission-flags-only",
        flags: {
          permissionMode:
            "--permission-mode (role-derived: read-only for readOnly roles, workspace-write otherwise)",
          approvalPolicy: { flag: "--approval-policy", values: ["ask", "never"], current: "never" },
        },
        reason:
          "`dsh --dump-config-schema` has permissionMode/approvalPolicy but no pre-tool hook; headless ask has no callback channel",
        failSafe:
          "readOnly roles stay read-only; write roles get workspace-write (cwd only) with approval-policy=never; cooperative turn-level approval only",
      },
    },
    // Keep Agent IM sessions out of ~/.dsh/sessions so the desktop app's
    // history stays clean. DSH's JSONL persistence root is patchable per run.
    prepare({ promptDir, sessionRoot, model }) {
      if (!sessionRoot && !model) return {};
      if (sessionRoot) mkdirSync(sessionRoot, { recursive: true });
      const patchPath = join(promptDir, "dsh-sessions.patch.yml");
      const lines = [];
      if (sessionRoot) {
        const root = String(sessionRoot).replace(/\\/g, "/");
        lines.push(`- id: session-persistence-jsonl\n  config:\n    root: '${root}'`);
      }
      if (model) {
        const value = String(model).replace(/'/g, "''");
        lines.push(
          `- id: agent-default-model\n  config:\n    provider: ${DSH_PROVIDER}\n    model: '${value}'`,
        );
      }
      writeFileSync(patchPath, `${lines.join("\n")}\n`, "utf8");
      return { patchPath };
    },
    buildArgs({ resumeId, patchPath, profileName, role, execution, fullAccess }) {
      const args = [...dshArgsPrefix];
      args.push("--profile", String(profileName || "headless"));
      if (patchPath) args.push("--patch", patchPath);
      // fullAccess removes the DSH preset restriction entirely. Otherwise a
      // ro lease or a read-only role keeps read-only; only a resolved writable
      // role opens workspace-write.
      const full = Boolean(fullAccess);
      const readOnly = full ? false : !role || role.readOnly || execution?.readOnly === true;
      args.push(
        "--json",
        "--permission-mode",
        full ? "danger-full-access" : readOnly ? "read-only" : "workspace-write",
        "--approval-policy",
        "never",
      );
      if (resumeId) args.push("--session-id", resumeId);
      args.push("-");
      return args;
    },
    parseLine(line, state) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return [];
      }
      const out = [];
      if (ev.type === "session" && ev.sessionId) {
        state.sessionId = ev.sessionId;
      } else if (ev.type === "text" && ev.text) {
        state.text += ev.text;
        out.push({ type: "text_delta", text: ev.text });
      } else if (ev.type === "thinking" && ev.text) {
        out.push({ type: "progress" });
      } else if (ev.type === "tool_call") {
        out.push({ type: "tool_use", id: ev.callId ?? null, name: ev.tool ?? "unknown", input: ev.input });
      } else if (ev.type === "tool_result") {
        out.push({
          type: "tool_result",
          toolUseId: ev.callId ?? null,
          output: ev.result ?? "",
          isError: ev.status === "error",
        });
      } else if (ev.type === "status" && ev.phase === "step_end" && ev.usage) {
        state.usage = asUsage(ev.usage);
      } else if (ev.type === "final") {
        if (ev.sessionId) state.sessionId = ev.sessionId;
        if (ev.text != null) state.text = ev.text;
        out.push({ type: "usage", usage: state.usage, costUsd: null, sessionId: state.sessionId });
        out.push({ type: "turn_end", text: state.text.trim(), sessionId: state.sessionId });
      } else if (ev.type === "error") {
        state.error = ev.message ?? JSON.stringify(ev).slice(0, 500);
      }
      return out;
    },
  },
};

export const CLI_RUNTIME_NAMES = Object.keys(CLI_RUNTIMES);

export function cliRuntimeProfile(name) {
  const profile = CLI_RUNTIMES[name];
  if (!profile) throw new Error(`unknown cli runtime: ${name}`);
  return profile;
}
