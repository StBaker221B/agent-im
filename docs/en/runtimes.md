# Runtime Adapter

[简体中文](../runtimes.md) | English

Agent IM does not own the prompt/context/session; it only hands the agent's turn to an external CLI runtime via a thin adapter. The `script` runtime is a built-in deterministic test participant (does not call a model).

## 1. Supported Runtimes

| runtime id | Name             | Adapter                           | Default command | Description                                                                    |
| ---------- | ---------------- | --------------------------------- | --------------- | ------------------------------------------------------------------------------ |
| `claude`   | Claude Code      | `engine/src/claude-adapter.mjs`   | `claude`        | stream-json, long-lived session/resume, tool approval hook                     |
| `codex`    | Codex            | `CliAdapter` + `cli-runtimes.mjs` | `codex`         | `codex exec --json`, one process per turn, persistent session id per thread    |
| `hermes`   | Hermes           | `CliAdapter`                      | `hermes`        | `hermes chat --query-file - --oneshot --format stream-json`                    |
| `openclaw` | OpenClaw         | `CliAdapter`                      | `openclaw`      | non-streaming `--json` output, `--timeout 240`                                 |
| `dsh`      | DeepSeek Harness | `CliAdapter`                      | `dsh`           | `--json` streaming events, supports read-only/workspace-write permission modes |
| `script`   | Script Peer      | `engine/src/script-peer.mjs`      | —               | for deterministic testing (reviewer etc.), no LLM cost                         |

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

| Capability                     | claude                                | codex                                                         | hermes                                   | openclaw                                   | dsh                                                                |
| ------------------------------ | ------------------------------------- | ------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| Streaming text                 | Yes (partial `text_delta`)            | message events (not token-by-token)                           | `text` events                            | No (full JSON)                             | `text` events                                                      |
| Tool progress events           | `tool_use` / `tool_result`            | `tool_use` (`item.started`)                                   | `tool_use` / `tool_result`               | None                                       | `tool_use` / `tool_result`                                         |
| Reasoning/heartbeat `progress` | `thinking_delta`                      | item updates                                                  | —                                        | —                                          | `thinking`                                                         |
| Session resume                 | `--resume` + persistent session       | thread id                                                     | `--resume`                               | session-key                                | `--session-id`                                                     |
| Pre-execution approval hook    | Yes (PreToolUse, opt-in)              | Yes (PreToolUse, auto-wire)                                   | Requires manual wiring (`pre_tool_call`) | Not supported (relies on host exec policy) | Not supported (permission mode only)                               |
| Permission modes               | `--allowedTools` / read-only tool set | `sandbox_mode=read-only\|workspace-write\|danger-full-access` | Determined by Hermes config              | Determined by OpenClaw config              | `--permission-mode read-only\|workspace-write\|danger-full-access` |

### Progress Events and Watchdog

All adapters translate observable activity into platform events: `text_delta`, `tool_use`, `tool_result`, `progress`. These events refresh the last-activity time of the stuck-turn watchdog (default 6 minutes), preventing long turns that only run tools from being falsely flagged as stuck; `progress` is not shown to users and is not written into reply text. OpenClaw currently produces non-streaming output, so there are no progress events mid-turn; it is bounded by the CLI's own `--timeout 240` (below the 6-minute watchdog threshold).

### Approvals and Tool Gating (ToolGate)

ToolGate is an application-level **pre-execution** gate: before running a tool, the CLI calls `/api/agent-tools/gate`, which returns allow/deny/pending approval. Only `claude`/`codex` auto-wire; `fullAccess=true` (default for new agents) bypasses the gate; `workspaceOnly` additionally rejects paths outside the workspace and shell; `mode=off|high_risk|all`, `highRiskApprover`, `timeoutAction=pause|deny`, `alwaysAllowTtlMs` are configured in Settings → Approval. Approval UI lives in Alerts (allow/deny/pause/always-allow-in-room) and in-room decision cards.

- **Claude Code**: when `toolGate` is on (and `fullAccess=false`), `gateway-host` writes `tool-gate-settings.json` (PreToolUse hook) and passes `--settings`. The hook is configured in **exec form** `command: process.execPath, args: [<module-relative scripts/claude-tool-gate.mjs>]`, independent of Git Bash/shell, and resolved relative to `gateway-host.mjs` (not dataDir-relative). It calls `/api/agent-tools/gate`; when an approval is created or found pending, the hook holds the current turn and polls the same `approvalId` until approval, denial, pause, stale/cancellation, or timeout. Approval consumes exactly that `approvalId` once and allows one execution without losing the tool call when the turn would otherwise end early; denial/stale/timeout returns `permissionDecision=deny`, and cancellation or epoch changes still fail closed with `409 approval_stale`. Only non-waiting legacy calls receive the control-plane “approved tool …” wake message, avoiding a duplicate turn while a hook is already waiting. Always-allow persists per agent+room+tool with revocation.
- **Codex**: `CliAdapter` generates `approval-hook.mjs` in `promptDir` and injects `-c hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command=...,timeout=N}]}]` plus `--dangerously-bypass-hook-trust` (Codex 0.175 uses `timeout` seconds and rejects `timeoutSec` as unknown). On **Windows**, `codex` is usually an npm `codex.cmd` shim; `CliAdapter` resolves the `%dp0%\...js` entry and spawns `node.exe` directly with an argv array to avoid cmd.exe double-parsing of quoted hook TOML; non-JS `.cmd/.bat` still fall back to cmd.exe.
- **Shell tool aliases**: Claude exposes `PowerShell` on Windows, the Codex hook reports `Bash` on every platform, and some CLIs may send `Shell`. Tool policy/approvals/read-only checks treat `Bash`/`PowerShell`/`Shell` as one shell capability (platform-normalized templates; alias matching in gate allowlist/approvedTools). Other tools match by exact name.
- **Read-only templates**: reviewer/verifier etc. in non-full mode only allow simple read-only shell commands (PowerShell cmdlet allowlist; POSIX read-only command allowlist on non-Windows); `fullAccess` unlocks write tools/full shell.
- **Hermes**: supports `pre_tool_call` shell hooks, but operators must manually point `HERMES_HOME/config.yaml` at the generated bridge and accept hook trust.
- **OpenClaw / DSH**: no blocking per-tool callback; governed by their permission/execution policies.
- **Remote/peer**: remote Runtime Host does not support toolGate yet; `peer:` claude/codex toolGate calls back to the control plane gate (must be reachable from the executing node).
  - Org hosts (`hostId=org:<hostId>`) also run the runtime locally on the executing host via signed `/api/net/exec/turn`; toolGate is not yet supported (rejected when enabling), and an offline execution host fails the turn.
- **Limits**: application-layer gate, not an OS sandbox; hook token is in the child env and an agent approved for arbitrary shell could forge requests; Claude non-bare loads user settings/plugins. See [security.md](security.md).

## 4. Session Lifecycle

- Each adapter maintains an in-memory session table and persists the native session id to `agents/<name>/sessions/<runtime>.json`, so it can resume after the gateway restarts.
- `POST /api/agents/:id/session/reset`: clear the native session (the next turn starts a new session).
- `POST /api/agents/:id/session/compact`: deterministic compact — writes a summary of recent messages/tasks to `knowledge/handoff-latest.md` and then restarts the session; it is not a provider-native compact.
- Automatic handoff: when turn usage reaches `autoHandoffPercent` (default 0.9) and `autoHandoff` is enabled, performs the same summarize + restart, with a default 30-minute cooldown.
- `contextWindow` defaults to 0 (disables app-side context alerts/automatic handoff); when explicitly set to a positive number, context percentage and alerts are enabled.

## 5. Processes and Cleanup

- Non-Claude CLI runtimes start one process per turn (prompt passed via stdin, stdout parsed as JSON/JSONL) and exit when done; interruption/timeout kills the process tree (`taskkill /T` on Windows).
- The Claude adapter uses a long-lived process mode, resuming as needed; interruption is done by killing the child process.
- The agent home's `workspace/`, `knowledge/`, and `sessions/` are initialized when the agent is first created; markdown files in `knowledge/` (and identity files) are concatenated when the runtime's system prompt is built (see [knowledge-management.md](knowledge-management.md)).
- **Live config updates**: saving runtime-affecting fields triggers `host.updateAgent` → new runtime → `Gateway.replaceRuntime(agentId, runtime, oldRuntime)` without process restart (see [architecture.md](architecture.md) §11).
- **Handoff/compact**: writes `knowledge/handoff-latest.md`, clears the native session, and rebuilds the runtime so the next turn's system prompt includes the summary.

## 6. Testing and Mocks

- `engine/test/cli-runtimes.test.mjs` covers argument construction, event parsing, approval bridging, and permission modes for the codex/hermes/openclaw/dsh profiles.
- The `script` runtime (`engine/src/script-peer.mjs`) provides deterministic reviewer/responder output, suitable for demos and integration tests, with no model cost.
