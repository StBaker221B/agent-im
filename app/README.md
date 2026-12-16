# Agent IM Server (Control Plane + Gateway Host)

English | [简体中文](README.zh-CN.md)

A single Node process handles all of: HTTP API, SSE real-time events, static web hosting, auth/tenants/permissions, rooms and messages, tasks/workspaces/approvals/audit, and the gateway host (Matrix sync + runtime adapter scheduling).

- [Architecture](../docs/en/architecture.md) · [Protocol](../docs/en/protocol.md) · [API](../docs/en/api-reference.md) · [Deployment](../docs/en/deployment.md) · [Runtimes](../docs/en/runtimes.md)

## Running

Prerequisites:

1. Node.js ≥ 22;
2. Matrix homeserver (default `127.0.0.1:8008`, e.g. Tuwunel, see [Deployment](../docs/en/deployment.md));
3. `scripts/init-instance.mjs` has been run (or a usable `app/data/state.json` exists).

```bash
cd app
AGENT_IM_BUS=1 npm start                  # http://127.0.0.1:8790
npm start -- --port 8890                  # if the port is in use
```

You can also use `scripts/start-agent-im.ps1` (Windows + WSL Tuwunel) from the repo root, or `scripts/init-instance.mjs` to initialize a fresh data directory.

**Do not run two apps at once**: a given agent token can only have one sync client, otherwise replies will be duplicated.

Configuration can be supplied via `agent-im.config.json` or `AGENT_IM_*` environment variables (example: `agent-im.config.example.json`, loader: `engine/src/config.mjs`). There are no built-in usernames/passwords or runtime paths.

## Data Directory

Defaults to `app/data/` (override with `AGENT_IM_DATA_DIR`); it is gitignored, contains sensitive information, and must not be committed:

| File/Directory | Contents |
|---|---|
| `state.json` | humans/agents (tokens stored as references only), rooms, policy, workspaces, teams |
| `secrets.json` | Matrix tokens, passwords, etc. (protected by file permissions) |
| `auth.json` | App users (password hashes), sessions, roles, tenants |
| `tasks.json` | Persistent task ledger and work graph projection |
| `turns.json` | Turn receipts: status, trace, tool calls, usage |
| `approvals.json` / `hosts.json` / `issues.json` / `artifacts.json` | Approvals, remote hosts, issues, artifacts |
| `gateway-state.json` | Per-agent sync since, processed events, lastTs |
| `audit.jsonl` | Append-only audit log (3 rotated copies retained) |
| `agents/<name>/` | Agent home: workspace, sessions, knowledge, artifacts |
| `media/` | Room image/file cache |
| `backups/` | Automatic/manual backups |

Reset/recreate: stop the service, clear the data directory, then re-run `node scripts/init-instance.mjs ... --out app/data --force` (or delete `state.json` and similar files). Users/rooms already registered on the Matrix side are not deleted automatically.

## Key Environment Variables

| Variable | Description |
|---|---|
| `PORT` / `--port` | Listen port (default 8790) |
| `AGENT_IM_DATA_DIR` | Data directory (default `app/data`) |
| `AGENT_IM_AGENTS_DIR` / `AGENT_IM_WORKTREES_DIR` / `AGENT_IM_TEAMS_DIR` / `AGENT_IM_SNAPSHOTS_DIR` | Agent home / worktree / team workspace / snapshot root directories |
| `AGENT_IM_CLAUDE_BIN` / `AGENT_IM_CODEX_BIN` / `AGENT_IM_HERMES_BIN` / `AGENT_IM_OPENCLAW_BIN` / `AGENT_IM_DSH_BIN` | Runtime executable paths/commands |
| `AGENT_IM_HOST` / `PORT` / `AGENT_IM_WEB_DIST` | Listen address / port / web build directory |
| `AGENT_IM_BUS=1` | Enable bus mode (mention-only, per-agent parallelism; default in start scripts) |
| `AGENT_IM_AUTH` | Enabled by default; `disabled` turns off auth (local experiments only) |
| `AGENT_IM_SECRETS` | File secret store enabled by default; `disabled` turns it off |
| `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD` | Username/password for the admin created on first startup when auth is enabled and no users exist (required, no defaults) |
| `AGENT_IM_REGISTRATION` / `AGENT_IM_REGISTRATION_CODE` | Registration policy: `open` / `invite` / `closed` |
| `AGENT_IM_STUCK_MS` | Stuck watchdog (no progress) threshold, default 360000ms |
| `AGENT_IM_BACKUP_KEY` | 64-char hex, enables AES-256-GCM backup encryption |
| `AGENT_IM_DSH_EXE` / `AGENT_IM_DSH_CLI` / `AGENT_IM_DEFAULT_MODEL` | DSH Desktop path / default model (see [Runtimes](../docs/en/runtimes.md)) |

See the [Deployment documentation](../docs/en/deployment.md) for the full list and operational notes.

## Module Overview

- `server.mjs` — HTTP routes, SSE, permissions/tenants, rooms/messages, tasks/approvals/admin console/audit, static hosting
- `gateway-host.mjs` — wires up Engine/Gateway/MatrixClient/runtime adapters, bridges turn events
- `store.mjs` / `secrets.mjs` / `auth.mjs` / `tenants.mjs` — persistent state, secret store, auth, tenants
- `tasks.mjs` / `task-graph.mjs` / `task-wiring.mjs` / `task-projection.mjs` — task ledger and work graph
- `workspaces.mjs` / `worktrees.mjs` / `orca-workspaces.mjs` / `execution-context.mjs` — workspaces and execution context
- `approvals.mjs` / `tool-gate.mjs` / `approval-policy.mjs` — approval state machine and tool gate
- `role-templates.mjs` / `team-templates.mjs` / `role-knowledge/` — role and team templates
- `admin-*.mjs` — admin console (room list/detail/members/pause/dissolve, Oversight)
- `backups.mjs` / `audit-log.mjs` / `issues.mjs` / `log-patrol.mjs` / `notify.mjs` — operations and observability
- `host-turns.mjs` / `remote-runtime.mjs` / `hosts.mjs` — remote runtime host protocol
- `test/` — unit/integration tests (Node test runner)
