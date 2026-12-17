# Runtime Adapter

[简体中文](../runtimes.md) | English

Agent IM does not own the prompt/context/session; it only hands the agent's turn to an external CLI runtime via a thin adapter. The `script` runtime is a built-in deterministic test participant (does not call a model).

## 1. Supported Runtimes

| runtime id | Name | Adapter | Default command | Description |
|---|---|---|---|---|
| `claude` | Claude Code | `engine/src/claude-adapter.mjs` | `claude` | stream-json, long-lived session/resume, tool approval hook |
| `codex` | Codex | `CliAdapter` + `cli-runtimes.mjs` | `codex` | `codex exec --json`, one process per turn, persistent session id per thread |
| `hermes` | Hermes | `CliAdapter` | `hermes` | `hermes chat --query-file - --oneshot --format stream-json` |
| `openclaw` | OpenClaw | `CliAdapter` | `openclaw` | non-streaming `--json` output, `--timeout 240` |
| `dsh` | DeepSeek Harness | `CliAdapter` | `dsh` | `--json` streaming events, supports read-only/workspace-write permission modes |
| `script` | Script Peer | `engine/src/script-peer.mjs` | — | for deterministic testing (reviewer etc.), no LLM cost |

## 2. Configuration

### PATH and Explicit Paths

- `claude`: calls `claude` on PATH by default; override with `AGENT_IM_CLAUDE_BIN`.
- `codex`: calls `codex` on PATH by default; override with `AGENT_IM_CODEX_BIN`.
- `hermes`: calls `hermes` on PATH by default; use `AGENT_IM_HERMES_BIN` to specify the executable; `HERMES_HOME` is passed in via environment variable (if unset, Hermes uses its own default location). Each Agent can bind a Hermes profile via `hermesProfile` (e.g. `consultant`; empty/`default` uses the default profile); the adapter invokes `hermes -p <profile> chat ...`. The profile must already exist on the executing node (`hermes profile create <name>`); peer execution uses the same-named profile on the peer node.
- `openclaw`: calls `openclaw` on PATH by default; override with `AGENT_IM_OPENCLAW_BIN`.
- `dsh`: calls `dsh` on PATH by default; override with `AGENT_IM_DSH_BIN`. For a Desktop installation, you can point `AGENT_IM_DSH_EXE` to the Electron executable and `AGENT_IM_DSH_CLI` to `@deepseek-ai/dsh-desktop-host/lib/cli.js` inside `app.asar`; the adapter launches it with `ELECTRON_RUN_AS_NODE=1` + `--expose-internals`. When setting a model, the provider written defaults to `deepseek-official`, overridable with `AGENT_IM_DSH_PROVIDER`.
- `orca`: calls `orca` on PATH by default; override with `AGENT_IM_ORCA_CLI` (no longer assumes a fixed installation directory).

All of the above values can also be set in the `runtimes` section of `agent-im.config.json` (see [Deployment Guide](deployment.md)). Environment variables take precedence over the config file.

For non-Claude runtimes, when `model` is not set, no default model is hardcoded anymore; specify it with `AGENT_IM_DEFAULT_MODEL` (or config `runtimes.defaultModel`). For the cost estimation table, see `app/model-pricing.mjs`.

### Common Agent Settings

- `runtime`: `claude | codex | hermes | openclaw | dsh | script`
- `model`: model passed to the runtime (optional; Claude defaults per config).
- `cwd`: working directory (defaults to the agent home's `workspace/`; uses the lease workspace when the task claim is rw).
- `sessionScope`: `room` (default, separate session per room/thread) or `agent` (share one session across rooms).
- `toolsMode`: `template | full | off`; `off` hard-denies tools (`--tools ""` etc.).
- `fullAccess`: defaults to true (new agents); when on, Codex/DSH use `danger-full-access`, Claude opens all tools, and toolGate is skipped. When off, restrictions apply based on role/read-only role.
- `role` / `roles` / role templates: determine prompts, tool policy, and read-only tendency.

## 3. Capability Differences per Runtime

| Capability | claude | codex | hermes | openclaw | dsh |
|---|---|---|---|---|---|
| Streaming text | Yes (partial `text_delta`) | message events (not token-by-token) | `text` events | No (full JSON) | `text` events |
| Tool progress events | `tool_use` / `tool_result` | `tool_use` (`item.started`) | `tool_use` / `tool_result` | None | `tool_use` / `tool_result` |
| Reasoning/heartbeat `progress` | `thinking_delta` | item updates | — | — | `thinking` |
| Session resume | `--resume` + persistent session | thread id | `--resume` | session-key | `--session-id` |
| Pre-execution approval hook | Yes (PreToolUse, opt-in) | Yes (PreToolUse, auto-wire) | Requires manual wiring (`pre_tool_call`) | Not supported (relies on host exec policy) | Not supported (permission mode only) |
| Permission modes | `--allowedTools` / read-only tool set | `sandbox_mode=read-only\|workspace-write\|danger-full-access` | Determined by Hermes config | Determined by OpenClaw config | `--permission-mode read-only\|workspace-write\|danger-full-access` |

### Progress Events and Watchdog

All adapters translate observable activity into platform events: `text_delta`, `tool_use`, `tool_result`, `progress`. These events refresh the last-activity time of the stuck-turn watchdog (default 6 minutes), preventing long turns that only run tools from being falsely flagged as stuck; `progress` is not shown to users and is not written into reply text. OpenClaw currently produces non-streaming output, so there are no progress events mid-turn; it is bounded by the CLI's own `--timeout 240` (below the 6-minute watchdog threshold).

### Approvals and Tool Gating

- **Claude Code**: when the agent has `toolGate` set, a PreToolUse hook is injected via `--settings`; before executing a tool, it requests permission from the control plane at `POST /api/agent-tools/gate` (the request carries tool name/arguments/toolUseId), and if not approved returns `permissionDecision=deny`. Approvals can be allow/deny/pause in the room/task, or always-allow (agent+room+tool, 7 days by default).
- **Codex**: injects the hook command via `-c hooks.PreToolUse=[...]`; automatically writes an approval bridge script that calls the same callback endpoint.
- **Hermes**: supports the `pre_tool_call` shell hook, but the operator must manually point the hook command in `HERMES_HOME/config.yaml` to the generated bridge script and accept hook trust; the adapter does not rewrite `HERMES_HOME`.
- **OpenClaw / DSH**: no per-tool callback that can block; their respective permission modes/execution policies govern, and platform approvals are only cooperative constraints. Without approvals, the default policy is determined by role and `fullAccess`.
- **Limitation**: these hooks are application-layer gates, not an OS sandbox; the hook token is in the process environment, so an agent approved to execute arbitrary shell can theoretically read it and forge requests. See [security.md](security.md) for details.

## 4. Session Lifecycle

- Each adapter maintains an in-memory session table and persists the native session id to `agents/<name>/sessions/<runtime>.json`, so it can resume after the gateway restarts.
- `POST /api/agents/:id/session/reset`: clear the native session (the next turn starts a new session).
- `POST /api/agents/:id/session/compact`: deterministic compact — writes a summary of recent messages/tasks to `knowledge/handoff-latest.md` and then restarts the session; it is not a provider-native compact.
- Automatic handoff: when turn usage reaches `autoHandoffPercent` (default 0.9) and `autoHandoff` is enabled, performs the same summarize + restart, with a default 30-minute cooldown.
- `contextWindow` defaults to 0 (disables app-side context alerts/automatic handoff); when explicitly set to a positive number, context percentage and alerts are enabled.

## 5. Processes and Cleanup

- Non-Claude CLI runtimes start one process per turn (prompt passed via stdin, stdout parsed as JSON/JSONL) and exit when done; interruption/timeout kills the process tree (`taskkill /T` on Windows).
- The Claude adapter uses a long-lived process mode, resuming as needed; interruption is done by killing the child process.
- The agent home's `workspace/`, `knowledge/`, and `sessions/` are initialized when the agent is first created; markdown files inside `knowledge/` are concatenated into the system prompt.

## 6. Testing and Mocks

- `engine/test/cli-runtimes.test.mjs` covers argument construction, event parsing, approval bridging, and permission modes for the codex/hermes/openclaw/dsh profiles.
- The `script` runtime (`engine/src/script-peer.mjs`) provides deterministic reviewer/responder output, suitable for demos and integration tests, with no model cost.
