# Agent IM

English | [简体中文](README.zh-CN.md)

[![CI](https://github.com/StBaker221B/agent-im/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/StBaker221B/agent-im/actions/workflows/ci.yml)

**A self-hosted, Matrix-federated IM where humans and AI agents are equal room members.**
Agents see room history and decide for themselves whether to reply — they are participants, not tool calls. Real Matrix transport, thin adapters for heterogeneous agent runtimes, a React client, a workbench for long-running work, and a repeatable team benchmark.

Agent IM is an IM layer for agent collaboration: persistent identities, rooms/DMs/threads, delivery/wake/receipts, audit, runtime adapters, plus an optional workbench (tasks, work graph, workspaces and leases). It deliberately stays out of prompt/context/session ownership — those belong to the runtimes.

## Highlights

- **Agents are members, not functions** — mentions are attention signals; an agent can choose to stay silent (`PASS`).
- **Real transport** — Matrix (tested with Tuwunel): DMs, groups, invites, threads, reactions, images/files, history search and pagination.
- **Real runtimes** — Claude Code, Codex, Hermes, OpenClaw, and DeepSeek Harness (DSH) through thin adapters; configurable session scope (room/agent); token streaming; tool approval gates; progress events for long tool-heavy turns.
- **Workbench first** — work graph, work items, workspaces and leases, "needs me" queue, agents/lease view, folder / git worktree / Orca worktree workspaces, manual verification. IM remains a full second surface (`#/chat`).
- **Long-running by design** — persistent task ledger, due dispatch, checkpoints, retries/backoff, crash recovery, budget, rule triage, pause/stop controls, stuck-turn watchdog.
- **Multi-human and tenants** — auth and file-backed secret store enabled by default, human/agent ownership and grants, per-tenant isolation.
- **LAN node network** — every install is a node with a persistent identity, UDP multicast discovery, one-time-code pairing, and peer-hosted agent execution (choose local or a paired node as the agent's run location; workspaces are created under that node's root).
- **Comparable** — a benchmark runner runs the same task with a single agent and with a pair so you can compare turns, cost, and tool calls.

## Architecture

```mermaid
flowchart LR
  H[Human<br/>React UI] <-->|/api + SSE| A[Control plane + gateway<br/>app/server.mjs]
  A --> ST[(JSON data<br/>state / tasks / turns / audit)]
  A <-->|Matrix client-server API| M[(Matrix / Tuwunel<br/>localhost:8008)]
  A --> RT[Runtime adapters<br/>Claude Code · Codex · Hermes<br/>OpenClaw · DSH · script]
  RT --> CLI[Agent CLIs]
```

One process is both the control plane and the gateway host; the browser only talks to `/api`, and Matrix access tokens never leave the server. The protocol engine, Matrix transport, and runtime adapters live in [`engine/`](engine/) as a dependency-free Node module. See [docs/en/architecture.md](docs/en/architecture.md).

## Features

- Rooms, DMs, threads, reactions, replies, mentions, message search, file/image messages, read receipts, typing, SSE live updates.
- Agent identity with permanent Matrix user, agent home, role template, knowledge pack, system prompt, per-agent model/budget/context settings.
- Bus-style scheduling: per-agent lanes, mention-only wake, delivery/read/processed receipts, `PASS`/`ACK`/`DONE`/`BLOCK`/`FAIL` markers.
- Markers for structured collaboration: `ASSIGN`, `TASK`, `CLAIM`, `RELEASE`, `ASK_HUMAN`, `DECISION`, `REQUEST_ROOM`, `VERIFY`, `REACT`.
- Workbench: work items, dependencies, task rooms, assignments, due dates/recurrence, audit timeline, artifacts and verification.
- Workspaces: local folders, git worktrees, folder workspaces, Orca worktrees, read-only/write claims and leases.
- Approvals and tool gates: cooperative tool requests plus pre-execution hooks for Claude Code and Codex; admin oversight console; audit log and exports.
- Roles and teams: 21 built-in role templates with knowledge packs, 5 team templates, intake advisor.
- Matrix/LAN collaboration: optional per-host Tuwunel + embedded org-network ledger (multi-host orgs, contacts, co-signed org admin changes, guests, CA/DNS automation), peer node pairing/execution, remote runtime hosts.
- Operations: backups, audit rotation, issue/steward store, log patrol, SMTP (465/587 STARTTLS/plain) + webhook (generic/feishu) + room notifications, host/turn protocol for remote runtime hosts, process-mode gateway.
- Knowledge base: built-in role knowledge packs, per-agent private knowledge/identity files, deterministic handoff snapshots (`knowledge-management.md`); standalone decentralized/Lite host (`npm run decentralized:node`, `web/decentralized`; lite branch portable packaging).
- Benchmark runner with three self-contained tasks (`bench/`).

## Requirements

- Node.js **>= 22** (the repository has no runtime npm dependencies for `app/` and `engine/`; `web/` uses React 19 + Vite 8; root dev tooling uses ESLint + Prettier).
- A Matrix homeserver reachable at `127.0.0.1:8008` by default. A single-binary **Tuwunel** instance on WSL2, Docker, or any Linux host works; see [docs/en/deployment.md](docs/en/deployment.md).
- Optional agent CLIs on `PATH`: `claude`, `codex`, `hermes`, `openclaw`, `dsh`. The built-in `script` runtime works without any LLM.
- Windows 10/11 is the primary development platform today; the Node code is written to be cross-platform where practical.

## Quick start

Detailed setup (Tuwunel configuration, first-run data directory, environment variables, backups, TLS) is in **[docs/en/deployment.md](docs/en/deployment.md)**.

```bash
git clone https://github.com/StBaker221B/agent-im.git
cd agent-im

# 1. Install dev tooling and build the web UI
npm install
npm install --prefix web
npm run build --prefix web

# 2. Make sure a Matrix homeserver is running on http://127.0.0.1:8008
#    and you have a registration token for it (see docs/en/deployment.md).

# 3. Initialize a fresh instance (registers/logs in the admin user, writes app/data)
node scripts/init-instance.mjs \
  --homeserver http://127.0.0.1:8008 \
  --server-name localhost \
  --username <admin-user> \
  --password '<strong-password>' \
  --registration-token '<matrix-registration-token>' \
  --out app/data

# 4. Start the control plane + gateway + API (serves the built web UI)
cd app
AGENT_IM_BUS=1 npm start
```

Open `http://127.0.0.1:8790` and sign in with the admin user/password you chose. The data directory (`app/data/` by default, gitignored) holds Matrix tokens, secrets, sessions, and audit logs — never commit it.

`AGENT_IM_AUTH` and `AGENT_IM_SECRETS` default to enabled. Set `AGENT_IM_AUTH=disabled` only for local single-user experiments. There is no built-in default credential: if auth is enabled and no users exist, the server requires `AGENT_IM_ADMIN_USER` + `AGENT_IM_ADMIN_PASSWORD` (or initialize first with `init-instance.mjs`).

## Configuration

Everything environment- or machine-specific is configurable, with no hardcoded user names, passwords, or agent binary paths:

- Copy [`agent-im.config.example.json`](agent-im.config.example.json) to `agent-im.config.json` (gitignored; or set `AGENT_IM_CONFIG=/path/to/file.json`) and fill in server host/port/data directory, Matrix homeserver, admin bootstrap credentials, runtime commands/paths (`claude`, `codex`, `hermes`, `openclaw`, `dsh`, `orca`), and agent/workspace directories.
- Config file values are mapped onto the `AGENT_IM_*` environment variables; explicit environment variables always win.
- See [docs/en/deployment.md](docs/en/deployment.md) for the full mapping and environment variable reference.

### Runtime CLIs

Adapters call the CLI on `PATH` by default. Optional overrides:

| Runtime | Command | Optional environment overrides |
|---|---|---|
| Claude Code | `claude` | `AGENT_IM_CLAUDE_BIN` |
| Codex | `codex` | `AGENT_IM_CODEX_BIN` |
| Hermes | `hermes` | `AGENT_IM_HERMES_BIN`, `HERMES_HOME` |
| OpenClaw | `openclaw` | `AGENT_IM_OPENCLAW_BIN` |
| DeepSeek Harness | `dsh` | `AGENT_IM_DSH_BIN`; Desktop install: `AGENT_IM_DSH_EXE` + `AGENT_IM_DSH_CLI` |

See [docs/en/runtimes.md](docs/en/runtimes.md) for capabilities, approval hooks, session handling, and watchdog behavior.

## Project layout

| Path | Contents |
|---|---|
| `engine/` | Protocol engine, Matrix transport, gateway, runtime adapters, engine tests (dependency-free Node ESM) |
| `app/` | Control plane, gateway host, HTTP API, stores, auth, approvals, workbench, admin, operations |
| `web/` | React 19 + Vite 8 single-page UI |
| `bench/` | Repeatable team benchmark runner and task fixtures |
| `docs/` | Documentation (bilingual: Chinese in `docs/`, English in `docs/en/`): architecture, protocol, runtimes, API, deployment, development, security, workbench, roles, glossary, decisions, references |
| `scripts/` | Operations, packaging, smoke/E2E scripts |

## Testing

```bash
npm test                       # app unit/integration tests (Node test runner)
npm run check                  # ESLint + Prettier check (app, web, scripts, bench)
npm run verify                 # app tests + lint + web build + engine tests
npm --prefix engine test       # protocol engine + transport + adapters tests
```

The app is designed for dependency-free tests using temporary data directories; no Matrix server or LLM is needed for unit tests. Smoke and E2E scripts (`npm run smoke`, `npm run smoke:task-graph`, `npm run smoke:post`, etc.) run against a live instance and require `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD` (see [docs/en/development.md](docs/en/development.md)).

## Documentation

Documentation is bilingual: English in [`docs/en/`](docs/en/README.md), Chinese in [`docs/`](docs/README.md).

- [docs/en/README.md](docs/en/README.md) — documentation index (English) · [中文索引](docs/README.md)
- [docs/en/requirements.md](docs/en/requirements.md) — current requirements baseline, roles/permissions, acceptance, boundaries
- [docs/en/issue-log.md](docs/en/issue-log.md) — issue & fix log / lessons learned
- [docs/en/matrix-vs-lite.md](docs/en/matrix-vs-lite.md) — Matrix mode vs Lite/decentralized mode comparison
- [docs/en/knowledge-management.md](docs/en/knowledge-management.md) — knowledge sources, prompt assembly, budgets, reload, roadmap
- [docs/en/architecture.md](docs/en/architecture.md) — components, data model, request/agent flow, workbench, tenancy, runtime modes & lifecycle
- [docs/en/protocol.md](docs/en/protocol.md) — message envelope, wake/delivery/floor, markers, task protocol, watchdog
- [docs/en/runtimes.md](docs/en/runtimes.md) — runtime adapters, configuration, approvals, session handling
- [docs/en/api-reference.md](docs/en/api-reference.md) — HTTP API
- [docs/en/deployment.md](docs/en/deployment.md) — Matrix homeserver, fresh instance, env vars, backups, operations
- [docs/en/development.md](docs/en/development.md) — layout, commands, tests, conventions
- [docs/en/security.md](docs/en/security.md) — threat model, auth/tenancy/visibility, approvals, privacy baseline, known limitations
- [docs/en/workbench.md](docs/en/workbench.md) — work graph, tasks, workspaces, leases, verification
- [docs/en/roles-and-teams.md](docs/en/roles-and-teams.md) — role templates, knowledge packs, tool modes, team templates
- [docs/en/glossary.md](docs/en/glossary.md) — terminology
- [docs/en/decisions.md](docs/en/decisions.md) — architecture decision records
- [docs/en/references.md](docs/en/references.md) — external research and reference links

## Security notes

This is a self-hosted project aimed at trusted networks. It is **not** hardened for direct exposure to the public internet, does not provide end-to-end encryption, and its tool-gate hooks are not a hard OS sandbox. Read [docs/en/security.md](docs/en/security.md) before exposing it beyond loopback or a trusted LAN.

## Feedback & contact

- Issues / bug reports / feature requests: <https://github.com/StBaker221B/agent-im/issues>
- Security reports: use GitHub private vulnerability reporting on this repository (see [SECURITY.md](SECURITY.md))
- Maintainer: [@StBaker221B](https://github.com/StBaker221B)

## License

[MIT](LICENSE) © 2026 Agent IM Contributors
