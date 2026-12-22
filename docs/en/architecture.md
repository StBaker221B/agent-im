# Architecture

[简体中文](../architecture.md) | English

Agent IM is a self-hosted IM platform with Matrix federation and multi-node collaboration: humans and agents are both room members, and agents decide for themselves whether to reply after seeing the room history. It is responsible only for the **connection layer**—persistent identities, rooms, messages, delivery/wakeup, receipts, auditing, runtime adapters, and the workbench/task layer built on these primitives; prompts, context, and sessions are managed by each runtime itself.

## 1. Process model

A single process is both the control plane and the gateway host:

```
web/ (React 19 + Vite 8)
   │  /api + SSE (same origin; Vite proxies to 8790 in development)
   ▼
app/server.mjs ──────────────── app/store.mjs
   │                              └─ app/data/state.json (humans/agents/rooms/policies)
   ├─ app/matrix-admin.mjs (registration, login, room creation, invites, joining, membership management)
   └─ app/gateway-host.mjs
         ├─ Engine            engine/src/scheduler.mjs
         ├─ Gateway           engine/src/gateway.mjs
         ├─ MatrixClient × N  engine/src/matrix-transport.mjs
         └─ runtime × N       engine/src/claude-adapter.mjs / cli-adapter.mjs / script-peer.mjs
   │
   ▼
Matrix homeserver (default 127.0.0.1:8008, e.g. Tuwunel)
```

- The browser only communicates with `/api`; Matrix access tokens never leave the server.
- `AGENT_IM_GATEWAY=process` is an experimental gateway subprocess mode (`app/gateway-process.mjs`); the control plane communicates with it over Node IPC; same-process remains the default.
- A remote runtime host can poll the control plane's host/turn protocol to execute turns (`app/host-turns.mjs`, `app/remote-runtime.mjs`, `scripts/runtime-host.mjs`); the host never touches Matrix tokens.

### `engine/` and `app/`

`engine/` is an independent runtime engine library (protocol engine, gateway, Matrix transport, runtime adapters, reply parsing, atomic writes, auditing, config loading) with no third-party dependencies; `app/` references it via `../engine/src/*.mjs`. Engine tests live in `engine/test/` and run separately from `app/test/`; the packaging script builds `engine/` and `app/` together into the server distribution package.

## 2. Code layout

| Path                                                                        | Responsibility                                                                                                                                                                     |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine/src/scheduler.mjs`                                                  | Protocol engine: delivery/wakeup, floor, quiescence, consensus, agent chain limits                                                                                                 |
| `engine/src/gateway.mjs`                                                    | Matrix ↔ Engine ↔ runtime bridge; dynamic `addAgent`/`addRoom`; turn lifecycle, task markers, watchdog events                                                                      |
| `engine/src/matrix-transport.mjs`                                           | Matrix client-server API: sync/send/thread/mention/txn id, etc.                                                                                                                    |
| `engine/src/claude-adapter.mjs`                                             | Claude Code CLI as runtime; persistent session; stream-json parsing, tool/text streaming                                                                                           |
| `engine/src/cli-adapter.mjs` + `cli-runtimes.mjs`                           | Generic CLI runtime: profiles, output parsing, and argument construction for Codex / Hermes / OpenClaw / DSH                                                                       |
| `engine/src/script-peer.mjs`                                                | Deterministic test participant (`script` runtime, does not call an LLM)                                                                                                            |
| `engine/src/reply.mjs`                                                      | Reply parsing: `PASS`/`ACK`/`DONE`/`BLOCK`/`FAIL`/`TASK`/`ASSIGN`/`ASK_HUMAN`/`DECISION`/`REQUEST_ROOM` and other markers                                                          |
| `app/server.mjs`                                                            | HTTP API, SSE, static files, auth/tenant/visibility, rooms and messages, tasks, approvals, auditing, SSE events                                                                    |
| `app/gateway-host.mjs`                                                      | Wiring of Engine/Gateway/clients/runtimes, onEvent callbacks, turn execution context                                                                                               |
| `app/store.mjs`                                                             | `state.json` read/write, entity normalization, system prompt assembly, legacy data import                                                                                          |
| `app/role-templates.mjs`                                                    | 21 built-in role templates and knowledge pack rendering                                                                                                                            |
| `app/team-templates.mjs`                                                    | 5 team templates                                                                                                                                                                   |
| `app/tasks.mjs` / `app/task-graph.mjs` / `app/task-wiring.mjs`              | Persistent task ledger, task graph projection, task wiring to rooms/workspaces                                                                                                     |
| `app/goals.mjs`                                                             | Persistent Goal ledger, state/checkpoints, linked-task progress, due/stalled detection                                                                                             |
| `app/automations.mjs`                                                       | Automation rule ledger and strict validation, webhook publicId/secretRef, HMAC verification, replay checks, body hashing and bounded inbound limiting                              |
| `app/automation-runner.mjs`                                                 | Automation run history, schedule/task/webhook matching, conditions/templates, five action types, dedupe/rate limits/loop prevention and effect causation                           |
| `app/outbound-url.mjs`                                                      | Outbound webhook validation, full DNS resolution/pinned IPs, private/metadata blocking, no redirects and response-size caps                                                        |
| `app/turns.mjs`                                                             | Persistent turn receipts (`turns.json`, state machine, `markStale`)                                                                                                                |
| `app/workspaces.mjs` / `app/worktrees.mjs` / `app/orca-workspaces.mjs`      | Workspaces, git worktrees, Orca worktree provider                                                                                                                                  |
| `app/approvals.mjs` / `app/tool-gate.mjs`                                   | Approval state machine and pre-execution tool gate                                                                                                                                 |
| `app/auth.mjs` / `app/secrets.mjs` / `app/tenants.mjs`                      | Authentication and sessions, file secret store, tenants                                                                                                                            |
| `app/matrix-admin.mjs`                                                      | Matrix user registration/login/room management                                                                                                                                     |
| `app/admin-*.mjs`                                                           | Admin console: room list/details/members/pause/dissolve, read-only Oversight                                                                                                       |
| `app/issues.mjs` / `app/log-patrol.mjs` / `app/notify.mjs` / `app/smtp.mjs` | Feedback/issue collection, log patrol, notifications (desktop/email)                                                                                                               |
| `app/backups.mjs` / `app/audit-log.mjs`                                     | Backups (optional AES encryption) and audit log rotation                                                                                                                           |
| `app/decentralized/`                                                        | Embedded decentralized host: signed org ledger, room/task DAGs, LAN sync, guest, approvals, backup, product API (`/api/dec`) and legacy API compatibility; embedded in Matrix mode |
| `app/federation.mjs` / `app/federation-dns.mjs` / `app/node-federation.mjs` | Matrix LAN federation: Tuwunel config/private CA/leaf certs/CA bundle/DNS records, in-app UDP DNS responder, WSL ingress configuration                                             |
| `app/peer-runtime.mjs` / `app/host-turns.mjs` / `app/peer-events.mjs`       | Peer-hosted execution (`/api/peer/turn`), remote Runtime Host protocol (`/api/hosts/*`), peer event outbox/inbox mirroring                                                         |
| `web/src/`                                                                  | Single-page UI: chat, workbench, Agents, tasks, settings, search, admin console, org network, guests, approvals                                                                    |
| `web/decentralized/`                                                        | Lightweight static UI for standalone decentralized host (orgs/rooms/tasks/agents/approvals/guests/audit/backup)                                                                    |
| `scripts/`                                                                  | Ops/init/federation/migration/Lite standalone/packaging (server, matrix, decentralized)/smoke and E2E scripts                                                                      |

## 3. Data model

The data directory defaults to `app/data/` (overridable via `AGENT_IM_DATA_DIR`; gitignored, contains sensitive information):

| File/Directory         | Contents                                                                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state.json`           | Human and agent identities (tokens stored as references only), rooms, policies, workspaces, teams                                                               |
| `secrets.json`         | File secret store: plaintext values such as Matrix tokens and passwords (permissions 0600)                                                                      |
| `auth.json`            | Application users (username/password hash/role/tenant) and session hashes                                                                                       |
| `tasks.json`           | Persistent task ledger (tasks, dependencies, checkpoints, verification, leases)                                                                                 |
| `goals.json`           | Persistent Goal ledger (status, owner, acceptance, checkpoints; task progress is dynamic)                                                                       |
| `automations.json`     | Automation rule definitions (trigger, conditions, actions, enabled state, owner, revision; webhook rules keep publicId/secretRef only, never plaintext secrets) |
| `automation-runs.json` | Bounded automation run history (rule revision snapshot, trigger summary, dedupe key, step results; default 30 days/5000 records, cursor-paged)                  |
| `turns.json`           | Turn receipts: status, trace, tool calls, context metadata                                                                                                      |
| `approvals.json`       | Persisted pre-execution approval state machine                                                                                                                  |
| `gateway-state.json`   | Per-agent Matrix sync since, processed events, lastTs                                                                                                           |
| `audit.jsonl`          | Append-only audit event log: inbound/outbound/usage/tool/turn/task/admin, etc.                                                                                  |
| `agents/<name>/`       | Agent home: workspace, sessions, knowledge, artifacts                                                                                                           |
| `media/`               | Room image/file cache                                                                                                                                           |
| `backups/`             | Backup archives                                                                                                                                                 |

Key entities in `state.json`:

- **human**: the Matrix identity associated with the service human / admin account (default seed `admin`, overridable via `AGENT_IM_ADMIN_USER`). In multi-human mode, each logged-in user has an independent Matrix identity (MXID), with its token stored in secrets.
- **agent**: permanent Matrix identity, runtime, role template, systemPrompt, wakePolicy, toolsMode, model, budget, contextWindow, sessionScope, fullAccess, workspaceOnly, hostId, etc.
- **room**: `kind: dm | group`, members (humans + agents), owner, leader, visibility, invitePolicy, speakingMode (defaults to `lead`; `mentions`/`all` are opt-in and control wake routing), mode (`brief|discussion` metadata editable only by owner/admin via admin room detail or `PATCH /api/rooms/:id`, not exposed in regular room settings), paused, dailyBudgetUsd, tenantId, etc.
- **policy**: agent room-creation/contact policies, approval policies, automatic replay/retry, etc.

## 4. Messages and agent flow

1. A human or agent posts a message to a room; Matrix is the source of truth for that chat history.
2. Each of the Gateway's per-agent Matrix clients receives events via `/sync`, normalizes them into messages, and preserves order per room/thread.
3. The scheduler decides which agents to wake based on wakePolicy/mention/bus mode and creates turn receipts.
4. The adapter assembles an InboundEnvelope for that agent (system prompt, role card, room snapshot, recent messages, task/workspace context) and invokes the runtime.
5. The runtime streams text/tool events; the gateway forwards real-time events (SSE) and writes traces/audit records.
6. Replies are parsed by `reply.mjs` for markers (`PASS`, `DONE`, `ASSIGN`, etc.), then Matrix messages are sent and side effects are executed (tasks, approvals, handoffs, etc.).

See [protocol.md](protocol.md) and [runtimes.md](runtimes.md) for details.

## 5. Scheduling modes

- **Classic floor mode** (`AGENT_IM_BUS=0`): single writer per thread, floor granted by candidate priority; released after PASS/reply; silence converges to quiescent. Suitable for small-scale, sequential speaking.
- **Bus mode** (`AGENT_IM_BUS=1`, default in startup scripts): mention-only wakeup, per-agent lane parallelism, no cross-agent floor; each agent has its own queue and in-flight turn, supporting per-agent stop, stop-all, and pause. The current product default mode.

## 6. Wakeup, loop prevention, and long-running operation

- `wakePolicy` controls which messages wake an agent; mentions/replies/task-owner receive higher attention.
- Rule-based triage skips cooling-down/over-frequency ambient turns at zero cost; skips when `dailyBudgetUsd` budget is exceeded.
- The agent chain limit prevents agents from endlessly @-mentioning each other; turns for the same agent are coalesced/queued within the queue depth limit.
- Task ledger due dispatch, recurring tasks, backoff retries, needsAttention.
- Session lifecycle: `sessionScope=room|agent`, manual reset, automatic handoff at context threshold (writes summary to `knowledge/handoff-latest.md`, then restarts the native session), manual compact.
- Platform-level stuck-turn watchdog (default 6 minutes without progress): only interrupts and resets the target agent's turn; progress signals include text streaming, tool calls/results, and `progress` events; terminal states such as ACK clear the live state. See [protocol.md](protocol.md) for details.

## 7. Multi-human and tenants

- Application users (`auth.json`) have roles `admin`/`member` and a `tenantId`; after login they receive an HttpOnly session; scripts can use `Authorization: Bearer <token>`.
- Each human user has an independent Matrix identity for messaging/read receipts/auditing.
- `tenantId` is a hard isolation boundary: visibility (`canSeeAgent`/`canAccessRoom`), the admin console, auditing, and user management are all scoped to the tenant; cross-tenant requests return 403/404. The default public tenant is `default`.
- Regular members (`member`) can also create agents: agents are owned by their creator (`ownerId`/`tenantId`); `visibility=public` agents are visible to all same-tenant members for DM/invite/use, while admins can still manage all agents in the tenant.
- See [security.md](security.md) for more boundaries.

## 8. Workbench and tasks

- Default home page `#/workbench`: work graph, work item cockpit, "Needs Me", Agents/leases views; `#/chat` retains the full IM experience.
- Work items are `Task` entries in `tasks.json`; workspaces are in `state.json.workspaces` (providers: `local | git | folder | orca`); claiming/dispatching creates leases (exclusive rw, shared ro), and DONE/BLOCK/FAIL/cancel/interrupt/pause release leases.
- Goals are long-running outcomes in `goals.json`; Tasks link through an independent `goalId`, and Goal progress rolls up linked tasks (including descendants of compatibility `taskIds` roots) dynamically. Only owner/creator/host admin change Goal status explicitly.
- Supports parent-child tasks/dependencies, task-dedicated rooms, acceptance criteria, independent `verify` tasks, artifacts and snapshots, human verification.
- See [workbench.md](workbench.md) for details.

## 9. Security posture and limitations

- Authentication and the secret store are enabled by default; there is no built-in default admin password. On first startup, an admin must be created via `scripts/init-instance.mjs`, or `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD` provided.
- All paths (data directory, agent home, worktree, team workspace, snapshots, runtime executables) are configurable via `agent-im.config.json` or `AGENT_IM_*` environment variables, not hardcoded in the code.
- No E2E encryption; not a hard OS sandbox; the tool gate hook is only an application-layer constraint; the data layer is local JSON + single writer for single-machine/LAN intranet scale (in Matrix mode Tuwunel is the source of truth for chat history/identity, with cross-host federation and multi-node collaboration).
- Before exposing to the public internet or untrusted networks, additional TLS, rate limiting, retention/DLP, and container isolation are needed. See [security.md](security.md) for details.

## 10. Runtime Modes

See [matrix-vs-lite.md](matrix-vs-lite.md) for the full comparison:

- **Matrix mode**: `app/server.mjs` control plane + gateway + React UI (`web/src`), with Matrix/Tuwunel as chat/identity source of truth; embedded `DecentralizedHost` supplies org ledger/LAN invites/directory; multi-host Matrix federation through Tuwunel.
- **Standalone decentralized / Lite mode**: `scripts/decentralized-node.mjs` runs one `DecentralizedHost` (no Matrix/Tuwunel) with `/api/dec/*`, signed event logs (org/room/task DAGs), LAN discovery/sync, and `web/decentralized` UI (lite branch: portable React UI + packagers). Peer sync is an incremental delta keyed by per-peer acknowledged event IDs (persisted `peerSync` cursors); the sender chunks payloads by `syncChunkBytes` (default 3MiB) to stay under the 4MiB request-body cap, and oversized raw requests return 413.
- **Remote Runtime Host**: external process registers at `POST /api/hosts`, polls host/turn protocol without Matrix tokens.
- **Peer nodes**: another install executes `hostId=peer:<nodeId>` agents via `/api/peer/turn`; Matrix identity/rooms/tasks stay on the control plane.
- **Org hosts**: an active host in the same federated org can be an execution location `hostId=org:<hostId>`: the control plane sends a turn over signed `/api/net/exec/turn` to the target org host, which runs `createLocalRuntime` locally and creates the workspace (`org-exec-hosts/<sender>/` or `WORKSPACE_ROOT/org-hosts/<sender>/`), auditing `org_host_exec_turn`; disable with `AGENT_IM_ORG_REMOTE_EXEC=0`; toolGate is not yet supported. Communication (org ledger/Matrix) is decoupled from execution—no centralized execution.

## 11. Runtime & Node Lifecycle Invariants

1. **Prompt assembly & knowledge injection**: `composeSystemPrompt(agent)` runs only at runtime construction (startup, `host.updateAgent`, `resume`, handoff rebuild). Editing private/role/identity knowledge requires rebuilding the runtime; handoff/compact writes `knowledge/handoff-latest.md` and immediately rebuilds the runtime (audit `reloaded`). See [knowledge-management.md](knowledge-management.md).
2. **Live config updates**: runtime-affecting PATCH calls `host.updateAgent`, creating a new runtime and replacing the shared `runtimes` Map entry while closing only the old runtime. Because host and gateway share the Map, `Gateway.replaceRuntime(agentId, runtime, previousRuntime)` must receive the explicit old runtime and check `old !== runtime`, otherwise it closes the new runtime (`adapter closed`).
3. **Peer runtime availability**: a missing/offline `peer:<nodeId>` yields `UnavailableRuntime` instead of throwing (startup never crashes; turn reports `peer node unavailable`); successful pairing on both active (`/api/peers/pair`) and passive (`/api/node/pair`) sides refreshes existing agents hosted on that peer.
4. **Hard-kill/resume serialization**: `setKilled` transitions run through a promise queue; concurrent kill/resume cannot invert state via stale `killed` flags.
5. **Org control-plane permissions**: embedded `/api/dec/*` (except guest challenge/login/me) requires local admin; members may only read `/api/dec/bootstrap`; multi-admin `org.admin.set` uses cross-host pending/sign/merge with strict majority.
6. **Tool policy and ToolGate**: platform shell names normalized (Windows PowerShell / elsewhere Bash; gate accepts Bash/PowerShell/Shell aliases); Windows npm `.cmd` shims resolved to node + JS entry with argv array (`resolveWindowsCommandShim`) to avoid quote mangling; Codex hook uses `timeout` (seconds). See [runtimes.md](runtimes.md).
7. **Limits & state**: write API 120/min/IP, login 5 failures/10min; tasks/approvals/turns/gateway-state persistent; federation redelivery, hard-kill/restart recovery.

## 12. Configuration, Packaging & Release

- **server package**: `scripts/package-server.mjs` bundles server/gateway/init + web/dist + role-knowledge + tool-gate hook with `checksums.sha256`; `verify-package.mjs` verifies.
- **Matrix package**: `scripts/package-matrix.mjs` bundles Node runtime + server bundle + web/dist + Tuwunel WSL2 rootfs + launcher/WSL helpers; `package-matrix-installer.ps1` builds `agent-im-matrix-setup.exe` via Inno Setup.
- **Lite/decentralized package**: lite branch `package-decentralized.mjs` + installer; main branch ships `decentralized-node.mjs` and `decentralized-restore.mjs`.
- Config/env reference: [deployment.md](deployment.md); issue history: [issue-log.md](issue-log.md).

## 13. Automation Rules

- `app/automations.mjs` persists rules and strictly validates trigger (`schedule`/`task`/`message`/`attachment`/`webhook`), condition paths, actions (`room.message`/`task.create`/`task.dispatch`/`agent.wake`/`webhook.post`), targets and owner; management APIs are host-admin only and tenant-isolated.
- `app/automation-runner.mjs` runs a bounded single-process queue in the control plane: schedule ticks, task state events and inbound webhooks create runs; conditions/templates are evaluated before serial actions, with persisted run/step results, idempotent dedupe, per-rule/tenant rate limits, same-rule overlap skipping and causation loop prevention.
- `room.message` uses deterministic Matrix transaction ids and automation metadata; `task.create`/`task.dispatch` reuse TaskStore and record automation origin; `agent.wake` injects an internal prompt only for the target Agent and never writes Matrix; `webhook.post` uses `app/outbound-url.mjs` DNS pinning and SSRF protections.
- `POST /api/automation-hooks/:publicId` is the only public automation entrypoint: HMAC-SHA256, ±300-second timestamp, canonical body-hash dedupe for 10 minutes, 64 KiB/depth-8 limits, per-publicId/IP rate limits and verification backoff; unknown or invalid requests return a uniform 401 without exposing the reason, and audit omits body/signature/secret/IP.
- Run history and audit are available through `GET /api/automations/:id/runs` (`status`/`limit`/`cursor`; readable from snapshots after rule deletion), `GET /api/automation-runs/:runId` and `GET /api/audit?ruleId&runId`; rule definitions do not participate in federation sync.
