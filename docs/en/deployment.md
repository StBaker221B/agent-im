# Deployment & Operations

[简体中文](../deployment.md) | English

This document covers: Matrix homeserver (Tuwunel recommended), first-time initialization, startup, environment variables, authentication and secrets, backup and restore, log auditing, troubleshooting, and upgrades.

## 1. Components and Ports

| Component                   | Default location             | Port             | Description                                    |
| --------------------------- | ---------------------------- | ---------------- | ---------------------------------------------- |
| Matrix homeserver (Tuwunel) | WSL2 / Docker / Linux host   | `127.0.0.1:8008` | Source of truth for chat history and identity  |
| Agent IM app                | `app/server.mjs` (Node ≥ 22) | `127.0.0.1:8790` | Control plane + gateway + runtime + static Web |
| Web dev server (optional)   | `web/` (Vite)                | `127.0.0.1:5173` | Development only, proxies `/api` to 8790       |

- Binds to loopback only by default (a safe default). For LAN access from other hosts: set `AGENT_IM_HOST=0.0.0.0` (or a specific interface IP) and add the browser URL to `AGENT_IM_ALLOWED_ORIGINS` (e.g. `http://192.168.1.12:8790`, comma-separated); matching Host headers are allowed too; LAN requests whose Host equals the local interface address the connection arrived on (e.g. http://172.19.16.172:8790) are accepted automatically without `AGENT_IM_ALLOWED_ORIGINS`, while custom domains/reverse proxies still need that variable. Browsers only contact the app on 8790; Tuwunel on 8008 only needs to be reachable by the app on this host and does not need to be exposed.
- For intranet access, put it behind a TLS-terminating reverse proxy; do not expose 8790/8008 directly to the public internet.
- **Do not run two app instances at the same time**: the same agent token allows only one sync client, otherwise replies will be duplicated.

## 2. Matrix homeserver

Deploy a Matrix client-server API either way (`server_name` is recommended to stay `localhost` for local development). Below is a single-binary Tuwunel example on WSL2 (Docker or a Linux host works equivalently with the same config):

```bash
# In a WSL2 Ubuntu distro (as root)
mkdir -p /etc/tuwunel /var/lib/tuwunel
TOKEN=$(head -c 32 /dev/urandom | base64)
cat > /etc/tuwunel/tuwunel.toml <<EOF
[global]
server_name = "localhost"
database_path = "/var/lib/tuwunel"

[global.http.listen]
address = ["127.0.0.1"]
port = 8008

[global.registration]
enable = true
token = "$TOKEN"

[global.federation]
enable = false
EOF
/opt/tuwunel/usr/sbin/tuwunel -c /etc/tuwunel/tuwunel.toml
```

- Note the registration token (`$TOKEN`); you need it for first-time initialization. After creating users, you can disable registration or keep the token to add people later.
- `server_name` determines the MXID domain (e.g. `@admin:localhost`); **do not change it after the first start**.
- Verify: `curl http://127.0.0.1:8008/_matrix/client/versions` should return JSON.
- Run in the background (WSL): `nohup /opt/tuwunel/usr/sbin/tuwunel -c /etc/tuwunel/tuwunel.toml > /var/log/tuwunel.log 2>&1 &`. Note that ordinary background processes may be reclaimed when the WSL session exits; use `setsid -f` or start via Task Scheduler/a service.
- The Windows convenience script `scripts/start-agent-im.ps1` lets you configure the WSL distro, Tuwunel executable/config/log paths, and ports via arguments or environment variables (`-Distro`/`AGENT_IM_WSL_DISTRO`, `-TuwunelBin`/`AGENT_IM_TUWUNEL_BIN`, `-TuwunelConfig`/`AGENT_IM_TUWUNEL_CONFIG`, `-MatrixPort`, `-Port`); by default it starts the app with `AGENT_IM_BUS=1`.

## 3. Configuration File (Optional)

All deployment-environment-related configuration can be written into a JSON config file, avoiding hardcoding duplicates in code or shell:

```bash
cp agent-im.config.example.json agent-im.config.json   # ignored by .gitignore
# or use AGENT_IM_CONFIG=/path/to/config.json to point to any location
```

The config file supports: `server` (host/port/dataDir/webDist/allowedOrigins), `matrix` (homeserver/serverName), `auth` (adminUser/adminPassword), `runtimes` (command or executable path for claude/codex/hermes/openclaw/dsh/orca, defaultModel), `paths` (agentHomes/worktrees/teamWorkspaces/snapshots), `scripts` (baseUrl/browserPath).

The loader `engine/src/config.mjs` maps config items to the corresponding `AGENT_IM_*` environment variables; **explicit environment variables take precedence over the config file**; relative paths in the config file are resolved relative to the directory containing the config file. When there is no config file, environment variables and built-in generic defaults are used.

## 4. First-Time Initialization

`scripts/init-instance.mjs` is the first step of a clean deployment: register/log in the admin Matrix account, write secrets, create an empty `state.json` and empty task/turn/approval stores (no example users/rooms/tasks are imported).

```bash
node scripts/init-instance.mjs \
  --homeserver http://127.0.0.1:8008 \
  --server-name localhost \
  --username <admin-user> \
  --password '<strong-password>' \
  --registration-token '<TOKEN>' \
  --out app/data
```

`--username` and `--password` are required; no default account is used. Arguments also support environment-variable forms (`AGENT_IM_HOMESERVER`, `AGENT_IM_USERNAME`, `AGENT_IM_PASSWORD`, `AGENT_IM_REGISTRATION_TOKEN`, `AGENT_IM_OUT`, etc.). `--out` must be an empty directory or you must add `--force`.

## 5. Startup

```bash
cd app
AGENT_IM_BUS=1 npm start
# or specify a port: npm start -- --port 8890  /  PORT=8890 npm start
```

Build Web first (or use the prebuilt `web/dist` artifacts):

```bash
npm --prefix web install
npm --prefix web run build
```

Open `http://127.0.0.1:8790` and log in with the admin account. Health check: `GET /api/health`.

Logs: `app/data/server.log`, `app/data/server.err.log` (when started via script); when run directly in the foreground, output goes to the terminal.

### Graceful Restart

After changing code, prefer pausing agents / waiting for in-flight turns to finish before restarting (`scripts/restart-agent-im.mjs`; set `AGENT_IM_ADMIN_PASSWORD` / `AGENT_IM_ADMIN_USER` to log in to the API). Using `Stop-Process` directly interrupts in-flight turns; after restart, turn state becomes `unknown` and is not automatically replayed.

## 6. Common Environment Variables

| Variable                                                                                                            | Default                                                   | Description                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                                                                              | `8790`                                                    | Control plane/API port (also `--port`/config `server.port`)                                                                                                                                     |
| `AGENT_IM_HOST`                                                                                                     | `127.0.0.1`                                               | Listen address (config `server.host`)                                                                                                                                                           |
| `AGENT_IM_CONFIG`                                                                                                   | —                                                         | Optional JSON config file path (defaults to looking for `./agent-im.config.json`)                                                                                                               |
| `AGENT_IM_WEB_DIST`                                                                                                 | `web/dist`                                                | Static Web build directory                                                                                                                                                                      |
| `AGENT_IM_DATA_DIR`                                                                                                 | `app/data`                                                | Data directory (state/secrets/tokens, etc.)                                                                                                                                                     |
| `AGENT_IM_WORKSPACE_ROOT`                                                                                           | — (unset keeps the existing agentHome/workspace behavior) | Node-level workspace root (config `paths.workspaceRoot`): agent default `<root>/agents/<name>/`, non-recurring tasks auto-create `<root>/tasks/<taskId>/`; also applies to remote runtime hosts |
| `AGENT_IM_BUS`                                                                                                      | `0` (startup script sets `1`)                             | `1` enables bus mode; serial by default. Production parallelism also requires the P3-T4 gate                                                                                                  |
| `AGENT_IM_AGENT_PARALLELISM`                                                                                        | `2`                                                       | Default `configuredParallelism` for new agents (1–64); script forced to 1; actual `effectiveParallelism` is gate/node-cap controlled                                                 |
| `AGENT_IM_AGENT_PARALLELISM_MAX`                                                                                    | `4`                                                       | Default maximum for agent `parallelism`; may be raised up to protection ceiling 64 and must be ≥ default; invalid env refuses startup                                                       |
| `AGENT_IM_NODE_PARALLELISM`                                                                                         | `4`                                                       | Node-wide concurrency protection cap (1–1024); enforced by LaneScheduler when the production gate is open                                                                                   |
| `AGENT_IM_LANE_SCHEDULER`                                                                                           | `off`                                                     | Host env accepts only `off / production / rollback`; `mock` is retained for direct in-process Gateway tests and is forced to off/effective=1 with `mock_mode_internal_only` when supplied through host env. `production` opens only when every P3-T4 gate passes; otherwise effectiveParallelism stays 1. `rollback` forces serial mode |
| `AGENT_IM_SHARED_MEMORY`                                                                                            | `0` (off)                                                 | `1` enables the per-agent shared-memory broker (`<agentHome>/memory/memory.log.jsonl`, `profile.json`, `memory.commits.json`, `memory.snapshot.json`); also a required production gate; off creates/writes nothing and keeps existing logs |
| `AGENT_IM_REQUIRE_TOOL_GATE`                                                                                        | `0`                                                       | `1` requires tool protection; P3-T4 production also requires turnStore/lane identity resolution and stays serial if this gate is missing                                                   |
| `AGENT_IM_RUNTIME_DRAIN_TIMEOUT_MS`                                                                                 | `5000`                                                    | Maximum runtime-replace/rollback drain wait in milliseconds; on timeout only active slots are interrupted while waiting/coalesced/inbox work is preserved                                                          |
| `AGENT_IM_AUTH`                                                                                                     | enabled                                                   | `disabled`/`0` disables authentication (local single-user only)                                                                                                                                 |
| `AGENT_IM_SECRETS`                                                                                                  | enabled                                                   | `disabled` disables the file secret store                                                                                                                                                       |
| `AGENT_IM_ADMIN_USER`                                                                                               | — (required, or created by init-instance)                 | Username for creating the admin on first start when auth is enabled and no users exist                                                                                                          |
| `AGENT_IM_ADMIN_PASSWORD`                                                                                           | — (required, or created by init-instance)                 | Password for creating the admin on first start; no built-in default password                                                                                                                    |
| `AGENT_IM_SESSION_TTL_HOURS`                                                                                        | `0` (no expiry)                                           | Login session expiry in hours (max 720)                                                                                                                                                         |
| `AGENT_IM_REGISTRATION`                                                                                             | `open`                                                    | `invite`/`closed` controls self-registration                                                                                                                                                    |
| `AGENT_IM_REGISTRATION_CODE`                                                                                        | —                                                         | Invitation code for invite mode                                                                                                                                                                 |
| `AGENT_IM_ALLOWED_ORIGINS`                                                                                          | —                                                         | Extends allowed Origins and matching Host headers (comma-separated, e.g. `http://192.168.1.12:8790`)                                                                                            |
| `AGENT_IM_SECURE_COOKIES`                                                                                           | `0`                                                       | Set to `1` behind an HTTPS reverse proxy                                                                                                                                                        |
| `AGENT_IM_WRITE_RATE_LIMIT`                                                                                         | `120`/minute/IP                                           | Write API rate limit                                                                                                                                                                            |
| `AGENT_IM_SEARCH_RATE_LIMIT`                                                                                        | `120`/minute/user                                         | `GET /api/search` per-principal rate limit; over limit returns 429 + Retry-After                                                                                                                 |
| `AGENT_IM_SEARCH_CONCURRENCY`                                                                                       | `2`                                                       | Per-principal concurrent searches; over limit returns 429 + Retry-After                                                                                                                          |
| `AGENT_IM_STUCK_MS`                                                                                                 | `360000` (6 minutes)                                      | Stuck watchdog threshold (no progress)                                                                                                                                                          |
| `AGENT_IM_TURN_TIMEOUT_MS`                                                                                          | `0` (unlimited)                                           | Per-turn wall-clock limit (overridable per agent)                                                                                                                                               |
| `AGENT_IM_BACKUP_KEY`                                                                                               | —                                                         | 64 hex chars, enables backup AES-256-GCM encryption                                                                                                                                             |
| `AGENT_IM_AUDIT_MAX_BYTES`                                                                                          | 50MB                                                      | `audit.jsonl` rotation threshold (keeps 3 files)                                                                                                                                                |
| `AGENT_IM_TLS_CERT` / `AGENT_IM_TLS_KEY`                                                                            | —                                                         | Enable HTTPS directly (optional; TLS is usually terminated by a reverse proxy)                                                                                                                  |
| `AGENT_IM_SMTP_*`                                                                                                   | —                                                         | Email notifications (HOST/PORT/USER/PASS/FROM/TO/SECURE/TIMEOUT_MS); supports 465 implicit TLS, 587 STARTTLS (auto-upgrade), plain internal relay, AUTH LOGIN; env-only secrets                 |
| `AGENT_IM_CLAUDE_BIN` / `AGENT_IM_CODEX_BIN` / `AGENT_IM_HERMES_BIN` / `AGENT_IM_OPENCLAW_BIN` / `AGENT_IM_DSH_BIN` | each runtime command name                                 | Runtime executable overrides (see [runtimes.md](runtimes.md))                                                                                                                                   |
| `AGENT_IM_DSH_EXE` / `AGENT_IM_DSH_CLI` / `AGENT_IM_DSH_PROVIDER`                                                   | — / `deepseek-official`                                   | DSH Desktop path / DSH default provider (model patch)                                                                                                                                           |
| `AGENT_IM_DEFAULT_MODEL`                                                                                            | — (no default if unset)                                   | Default model for non-Claude runtimes when no model is specified                                                                                                                                |
| `AGENT_IM_AGENTS_DIR` / `AGENT_IM_WORKTREES_DIR` / `AGENT_IM_TEAMS_DIR` / `AGENT_IM_SNAPSHOTS_DIR`                  | `<dataDir>/agents` etc.                                   | Agent home, worktree, team workspace, and workspace snapshot directories                                                                                                                        |
| `AGENT_IM_ORCA_CLI`                                                                                                 | `orca`                                                    | Command used by the Orca workspace provider                                                                                                                                                     |
| `AGENT_IM_NODE_NAME`                                                                                                | hostname                                                  | Node display name (stored in `<dataDir>/node.json` when first generated)                                                                                                                        |
| `AGENT_IM_NODE_ENDPOINT`                                                                                            | first non-virtual IPv4 + `PORT`                           | Address other nodes use to reach this node, e.g. `http://192.168.1.12:8790` (set explicitly on multi-NIC/tunneled hosts)                                                                        |
| `AGENT_IM_NODE_DISCOVERY`                                                                                           | enabled                                                   | `disabled`/`0` disables UDP multicast node discovery                                                                                                                                            |
| `AGENT_IM_DISCOVERY_ADDRESS`                                                                                        | `239.255.42.99`                                           | Node discovery multicast address                                                                                                                                                                |
| `AGENT_IM_DISCOVERY_PORT`                                                                                           | `47890`                                                   | Node discovery UDP port (must be allowed by the firewall)                                                                                                                                       |
| `AGENT_IM_DISCOVERY_INTERVAL_MS`                                                                                    | `5000`                                                    | Beacon interval                                                                                                                                                                                 |
| `AGENT_IM_DISCOVERY_TTL_MS`                                                                                         | `15000`                                                   | Time without heartbeat before a peer is considered offline                                                                                                                                      |
| `AGENT_IM_PEER_PING_MS`                                                                                             | `15000`                                                   | Paired-peer health check interval (`0`/`disabled` turns off); failures mark the peer `offline`, inbound calls or a successful ping restore `active`                                             |
| `AGENT_IM_ORG_EXEC_MAX_CONCURRENT`                                                                                  | `4`                                                       | Per-sender concurrent remote-turn limit on this host; excess requests return 429                                                                                                                |
| `AGENT_IM_ORG_EXEC_RUNTIME_TTL_MS`                                                                                  | `1800000`                                                 | Idle TTL for org remote-execution runtimes (minimum 60s); only non-leased instances are pruned, and shutdown closes the whole pool                                                          |
| `AGENT_IM_TASK_HEARTBEAT_MS`                                                                                        | `300000`                                                  | Idle-agent task heartbeat cooldown in milliseconds (`0` disables); each scheduler pass redispatches at most one unscheduled pending task per idle owner, with actual granularity bounded by the 30s scheduler tick                              |
| `AGENT_IM_GOAL_STALL_MS`                                                                                            | `86400000`                                                | Idle time for an active Goal to trigger a stalled reminder in milliseconds (minimum 60s); reminder only sets needsAttention and never changes Goal status                                                                                         |
| `AGENT_IM_AGENT_SELF_CHECK_MS`                                                                                      | `300000`                                                  | Idle-agent self-check cooldown in milliseconds (minimum 30s; `0` disables; actual granularity bounded by the 30s scheduler tick); wakes an idle agent once when it has unread messages/@ or ready tasks, never without a signal; override per agent with `selfCheck`/`selfCheckMs` |
| `AGENT_IM_AUTOMATION_MAX_RUNS`                                                                                      | `5000`                                                    | Maximum records in `automation-runs.json` (minimum 100; active runs are never evicted)                                                                                                                            |
| `AGENT_IM_AUTOMATION_RUN_RETENTION_MS`                                                                              | `2592000000`                                              | Retention for terminal automation runs in milliseconds (default 30 days)                                                                                                                                       |
| `AGENT_IM_AUTOMATION_WEBHOOK_ALLOWLIST`                                                                             | —                                                         | Optional comma-separated exact `host:port` entries explicitly allowing trusted-LAN private webhook targets; loopback/link-local/metadata remain blocked                                                          |
| `AGENT_IM_UPLOAD_MAX_MB`                                                                                            | `25`                                                      | Per-attachment size limit in MB (1–200), shared by audio/video/image/file uploads; larger payloads return 400; chunked upload totals are bounded by the same limit                                    |
| `AGENT_IM_UPLOAD_TTL_MS`                                                                                            | `900000`                                                  | Expiry for unfinished chunked upload sessions in milliseconds (minimum 60s); expired sessions/buffers are cleaned up by the periodic sweep                                                          |
| `AGENT_IM_UPLOAD_SWEEP_MS`                                                                                          | `30000`                                                   | Periodic chunked-upload session sweep interval in milliseconds (1s–60s); removes sessions older than the TTL                                                                    |
| `AGENT_IM_UPLOAD_MAX_SESSIONS`                                                                                      | `20`                                                      | Global cap on concurrent chunked upload sessions; when full, new init returns 429 without evicting other sessions                                                              |
| `AGENT_IM_UPLOAD_MAX_SESSIONS_PER_USER`                                                                             | `4`                                                       | Per-user cap on concurrent chunked upload sessions; when full, new init returns 429 without affecting other users                                                              |

Full list can be found by searching the code for `AGENT_IM_`.

**Parallelism and production activation**: defaults are `laneSchedulerMode=off`,
`featureState=p0_config_only`, and `effectiveParallelism=1`. `configuredParallelism`
is only configuration, not proof of active parallelism. Production parallelism is
allowed only after admin approval and a restart: (1) in the UI, an admin toggles
Settings → Automation & notifications → Parallel execution (persists
`state.policy.parallelismMode` as `production` or `off`; takes effect after restart;
`production` implies BUS, shared memory and tool-gate prerequisites); (2) env vars
(compatibility/emergency rollback): `AGENT_IM_BUS=1`, `AGENT_IM_LANE_SCHEDULER=production`,
`AGENT_IM_SHARED_MEMORY=1`, `AGENT_IM_REQUIRE_TOOL_GATE=1`; `AGENT_IM_LANE_SCHEDULER=rollback`
always takes precedence. Gateway additionally requires
`featureState=p3_production`, shared-memory `snapshot+ingestTurn`, TurnStore,
cost-budget checks, and node/queue protection. Any missing prerequisite keeps
`effectiveParallelism=1` and reports `missing`/`blockedReason` under
`/api/health.laneScheduler`. Only local runtimes supporting `multi_session && interrupt`
can actually run more than one slot; script, remote, peer, and org runtimes lacking
either capability degrade to 1. `/api/agents` and `/api/health` expose configured and
effective values separately. Under `AGENT_IM_REQUIRE_TOOL_GATE=1`, tool-enabled agents without `toolGate` are skipped (`unprotected_tools_blocked`); `fullAccess=true` is an explicit admin trust decision that bypasses toolGate by design and is therefore allowed in production parallel mode too (the admin accepts concurrent tool side effects). Protected non-fullAccess agents still need `claude`/`codex` + `toolGate` or `toolsMode=off`. Invalid `AGENT_IM_*PARALLELISM*` env refuses startup;
invalid agent API values return 400.

**Emergency rollback**: do not enable parallelism on production directly; rehearse in an
isolated instance first. While production is active, admin first calls
`POST /api/admin/parallelism/rollback` (optional `{reason,timeoutMs}`): Gateway blocks new
slots, waits or interrupts active work on timeout, and preserves waiting/coalesced/pending
inbox plus `agentHome/memory/`. After the `restartRequired:true` response, set
`AGENT_IM_LANE_SCHEDULER=rollback` (or `off`) and restart. Starting in `rollback` reports
`featureState=rollback`, `effectiveMode=off`, and `effectiveParallelism=1`; memory, queues,
and turn history are never deleted. On startup in durable `rollback` mode, retained `pending`
inbox records (including drain-preserved protected/coalesced triggers) are replayed once through
the serial bus without manual intervention, after which new serial messages continue normally.
Activation and the durable rollback mode take effect only after restart.

**Shared memory (Slice D) note**: each turn captures its start snapshot's `memoryVersion`
as the turn's `baseVersion` and commits through the single write entry
`MemoryBroker.ingestTurn`; log entries, commit records, and audits persist `baseVersion`.
If memory advanced before commit, entries still append in order with `baseVersionStale`, and
a later entry for the same key records `supersedes`. `sharedMemory=null` (feature off via
`AGENT_IM_SHARED_MEMORY`), `enabled:false`, a broker missing `snapshot`/`ingestTurn`, or
`MemoryBroker.close()` must all fail the memory gate: in both `mock` and `production`
Gateway forces `effectiveParallelism=1`, reports `shared_memory` in
`/api/health.laneScheduler.missing`, sets `blockedReason` to `shared_memory_disabled` /
`shared_memory_unavailable` / `memory_broker_closed` (mirrored in `memoryGateReason`), and
writes a one-shot `parallel_degraded` audit. A closed broker also rejects new commits
(`status=skipped, reason=broker_closed` plus
`memory_commit_failed{error=memory_broker_closed}`) without deleting existing logs. Mock
tests that need parallelism must explicitly inject a usable broker.

**Slice C (P2a) note**: the lane-session registry and capability gate are merged;
`mock` is for internal/MockRuntime tests, while `production` must pass P3-T4. Any
blocked production request keeps the legacy serial flow and `effectiveParallelism=1`.
Parallel eligibility requires both `multi_session &&
interrupt`; script and remote/peer/org runtimes missing either capability degrade
to 1 with an audit event. Persistent Claude/CLI processes receive only stable
`AGENT_IM_AGENT_ID`, `AGENT_IM_LANE_KEY`, and `AGENT_IM_SLOT_ID` variables, never
`AGENT_IM_TURN_ID`; interrupt resumes the native session id for that lane. The code
requires a restart to load; actual production parallelism is controlled by P3-T4.

**Slice E (P2c) note**: ToolGate hooks send only stable `agentId`, `laneKey`,
and `slotId`; they neither forward nor trust a child-process `turnId`. On the
mock lane path, Gateway's `activeTurnByLane` resolves the unique `turnId/epoch`
for `agentId+laneKey` and validates slot↔lane ownership plus lease freshness.
Missing lanes, mismatched slots, ambiguity, or canceled turns fail closed, and
old pending/approved requests become `stale` with an `approval_stale` audit.
The default `off`/blocked serial path keeps the legacy agent-only lookup; after
the production gate opens, resolution is lane-scoped. The code requires a restart
to load and defaults to `effectiveParallelism=1`.

**Slice F (P3-T1/T2/T3) note**: selfCheck appends an internal prompt only when every
lane for the agent is idle; automation `agent.wake` targets its room/thread lane,
dedupes by `runId:actionIndex`, and preserves internal-only visibility plus
causation/loop suppression. Cancellation supports exact `turnId` or `scope=agent`,
and room pause covers every thread. Runtime replacement blocks new dispatch, drains
active lanes, interrupts only on timeout, closes the old runtime, and replays pending
work. TurnStore now persists `parallelism/errorCode/usage/costUsd`; audits add
`turn_started/turn_finished/turn_interrupted`; `/api/agents` exposes
`activeTurns/activeTurnCount`; `/api/health.laneScheduler` exposes active/waiting/
coalesced and node-cap metrics. The P3-T4 gate is off by default, so production stays
`effectiveParallelism=1`; the code requires a restart to load.

## 7. Authentication, Accounts, and Secrets

- Auth is on by default; there is no built-in default admin account/password. Recommended to initialize with `init-instance.mjs`; if `auth.json` is empty and no users exist, the server requires both `AGENT_IM_ADMIN_USER` and `AGENT_IM_ADMIN_PASSWORD`, otherwise it refuses to start and prints a hint.
- Change the password on the settings page under "Account Security" (keeps the current session, revokes others). Forgot password: stop the app, delete `auth.json` (it will recreate admin/session; Matrix identity is unchanged), set a new password, and restart. See [api-reference.md](api-reference.md) for user management and login sessions.
- `secrets.json` stores Matrix tokens/passwords etc.; `state.json` only stores references. The first migration automatically backs up to `state.pre-secrets-*.json.bak`; missing references cause startup to be refused. To roll back, restore `state.json` from the old backup and you can start with `AGENT_IM_SECRETS=disabled`.
- Secret files and backups are protected as credentials (Unix 0600 / Windows ACL); do not commit them to version control.
- Sessions have no TTL by default; set `AGENT_IM_SESSION_TTL_HOURS` to enable expiry.

## 8. Backup and Restore

- On startup, if the latest backup is older than 24 hours, automatically back up to `app/data/backups/agentim-<timestamp>/`, keeping the latest 7.
- Manual backup: settings page "Backup → Back Up Now" or `POST /api/admin/backup` (admin).
- The backup includes state/tasks/goals/automations/automation-runs/turns/approvals/auth/secrets/gateway-state/node/peers/peer-events; it excludes audit (export with `GET /api/audit/export`).
- Optional encryption: set `AGENT_IM_BACKUP_KEY` and backups are `.enc` (AES-256-GCM, key is not in the backup). Decrypt: `AGENT_IM_BACKUP_KEY=... npm run restore:decrypt -- <backup-dir> <out-dir>`.
- Restore: stop app → back up current `app/data` → copy the target backup files back into `app/data` (keeping the corresponding secrets) → start → run the health check and `npm run smoke`.

## 9. Auditing and Logs

- Audit is appended to `app/data/audit.jsonl`; `GET /api/audit` supports filtering by kind/agentId/turnId/taskId/roomId/eventId, and `/api/audit/export` downloads JSONL (admin, filtered by tenant).
- On startup, if `audit.jsonl` exceeds the threshold (default 50MB), it is rotated to `audit.jsonl.<ISO>`, keeping 3 files.
- `/api/alerts` aggregates pending approvals, tasks needing attention, unknown turns, context/budget alerts, etc.; admins can see system log counts.
- Logs: `app/data/server.log` (application stdout), `server.err.log` (stderr), gateway logs, Tuwunel logs; `scripts/agent-im-watch.ps1` provides a simple supervision/monitoring example for Windows.

## 10. Troubleshooting

| Symptom                              | Check                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| 401 unauthorized                     | Whether you are logged in / session expired; `/api/auth/me`; log in again or check `auth.json`                                        |
| 429                                  | Login 5 times/10 minutes; write API rate limit; check `Retry-After`                                                                   |
| gateway not running                  | `server.log`/`server.err.log`; whether the Matrix token is valid; whether Tuwunel 8008 is reachable                                   |
| Duplicate replies                    | Whether multiple apps are syncing at once; keep only one                                                                              |
| secrets missing                      | Restore from `secrets.json` or a backup; do not edit state.json by hand                                                               |
| Media 403                            | Not logged in or not a member of the room (`/api/media` requires login + `canAccessRoom`)                                             |
| workspace 400                        | The workspace path must be an existing absolute directory                                                                             |
| Tasks not dispatched                 | Whether the owner is paused, whether dependencies are complete, `dueAt` time, blocked/needsAttention                                  |
| Approvals don't block tools          | Only Claude/Codex have pre-execution hooks wired; other runtimes are cooperative (see [runtimes.md](runtimes.md))                     |
| Agent interrupted after long silence | Check `turn_stalled` in `audit.jsonl` and `server.log`; confirm whether the runtime emits progress events; adjust `AGENT_IM_STUCK_MS` |
| Backup failure                       | Disk permissions/space; check startup logs                                                                                            |

## 11. Upgrades

```bash
git pull
npm install
npm --prefix web install && npm --prefix web run build
npm run verify
```

1. Stop the app (or graceful restart); 2. Back up `app/data`; 3. Deploy new code and build Web; 4. Start; 5. Verify `/api/health`, gateway running, run `npm run smoke`; 6. Watch state/auth/secrets migration logs.

## 12. Remote Runtime Hosts

The control plane can register external runtime hosts (`POST /api/hosts`, host token is shown only once); hosts pull turns via `GET /api/hosts/:id/turns/next`, report events via `POST /api/hosts/:id/turns/:turnId/events`, and poll approval decisions via `GET /api/hosts/:id/control-events`. Example clients: `scripts/runtime-host.mjs` and `app/remote-runtime.mjs`; hosts never see the Matrix token.

## 13. LAN Node Network (one installer as a node)

Every installer can serve as a local control plane/UI and as an execution node callable by other nodes (no separate runtime-host install needed):

1. On first start, `<dataDir>/node.json` stores a persistent `nodeId` (`node_...`) and Ed25519 keypair; set `AGENT_IM_NODE_NAME` for the display name and `AGENT_IM_NODE_ENDPOINT` for the reachable `http://ip:port` on multi-NIC hosts.
2. Nodes advertise on UDP multicast `239.255.42.99:47890` by default and discover peers in the same subnet (`AGENT_IM_NODE_DISCOVERY=disabled` disables; discovery does not imply trust). Allow that UDP port in firewalls; use manual pairing across subnets or when multicast is blocked.
3. An admin generates a one-time 6-digit pairing code (valid 2 minutes) in Settings → Node Network, then enters the peer address + code on the other node to complete bidirectional pairing (Ed25519 proof + directional tokens stored in `peers.json`).
4. When creating/editing an agent, choose the **run location** (local / paired node): with `hostId=peer:<nodeId>`, the control plane keeps Matrix identity, rooms, tasks, and audit; each turn executes on the peer via `POST /api/peer/turn`. The peer creates `<root>/peers/<initiator>/agents/<agent>/` using its own `AGENT_IM_WORKSPACE_ROOT` (fallback `<dataDir>/peer-hosts/<initiator>/`) and never accepts the initiator's local absolute path; turns carrying a `taskId` use `<root>/peers/<initiator>/tasks/<taskId>/`.
5. Limits: an offline peer's agents/turns are unavailable (tasks stay pending/blocked); peer agents support `toolGate` for `claude`/`codex` (the executing node calls back the control plane's `peerUrl/api/agent-tools/gate`, so the control plane must be reachable from the peer and approvals remain in the control-plane UI/ApprovalStore); explicit workspace-lease tasks remain local runtime host only; native sessions live on the executing node and do not migrate when switching run location.
6. Cross-node task/approval events: `task_*`/`approval_*`/`tool_gate` audit events related to peer-hosted agents are queued in `peer-outbox.json` and delivered via `POST /api/peer/events` into the peer's `peer-inbox.json` (idempotent by event id). Events stay queued while the peer is offline/restarting and flush on peer ping recovery, server startup, or inbound peer calls. Admins can inspect received events via `GET /api/peer/events`.

### 13.1 Org-host Execution (`hostId=org:<hostId>`)

- Active hosts in the same federated org appear in the create/edit Agent "execution location" selector (`bootstrap.orgHosts`). The agent is still created on the current host (owner = creator); runtime/workspace execute/create locally on the target host via signed `POST /api/net/exec/turn`.
- The target verifies `X-AgentIM-Host/Ts/Sig` and shared-org membership (`sharedOrgIds`), forces `cwd:null`, and creates workspaces under `AGENT_IM_WORKSPACE_ROOT/org-hosts/<sender>/agents/<agent>/` (or `<dataDir>/org-exec-hosts/<sender>/agents/<agent>/` if unset); every turn writes `org_host_exec_turn` audit.
- Disabled by default: the target host admin must enable in Org Network → This host as execution node and select allowed sender hosts; `AGENT_IM_ORG_REMOTE_EXEC=0/1` force off/on (env override wins). The executor whitelists agentConfig, caps per-sender concurrency; toolGate is not yet supported; offline execution host fails the turn without blocking other agents; the org network is communication/state only and never centralizes agent execution.
- **Ownership & management**: the agent record, Matrix identity, `ownerId` (creator) and `tenantId` stay on creating host A; A's owner, tenant admin, or users with `admin` grant can modify/delete it; ordinary users follow visibility/grants. Execution host B has no local agent record and cannot manage it in B's Agents UI; B's admin only has infrastructure-level control (`AGENT_IM_ORG_REMOTE_EXEC=0`, leaving/removing the org host, stopping the service, cleaning local files).
- **Credentials & token billing**: the runtime process runs on B using **B's local CLI login/API key/environment** (A's env and credentials are not sent to B); model tokens/quota are billed to B's account/plan. A only records usage/cost estimates from the event stream for A-side budgets/audit display—it is not billing ownership and does not charge A's credentials. Per-agent/per-sender quotas or allowlists on B are not enforced yet (future requirement).
- **Audit visibility**: A's audit/TurnTrace includes messages, turns, tool calls and usage (visible to A's admin/owner); B's audit only records `org_host_exec_turn` (sender hostId/agentId/runtime), but B's admin can read system prompts, sessions and workspace files under local `org-exec-hosts/<A hostId>/...`; therefore hosts in the same org must be trusted.
- **Tasks & environment (use B's environment)**: OS, installed CLIs/tools, network, filesystem and cwd are all B's; A forces `cwd:null` and B creates `<B_WORKSPACE_ROOT>/org-hosts/<A hostId>/agents/<agent>/` (or `<dataDir>/org-exec-hosts/<A hostId>/...`), with `<...>/tasks/<taskId>/` for task-bound turns. **A task bound to A's workspaceId/path is blocked on A (`remote_workspace_unsupported`)** rather than silently running in an empty remote directory; prompts/scripts hardcoding A's absolute paths fail on B. Put repos/files on B (or shared storage) for such tasks, or run them locally.
- **Deletion**: deletion runs on A (leave rooms, soft-delete record, remove runtime); B's workspace/session files are not cleaned automatically (remote cleanup API is a future item); B being offline does not block deletion on A.

## 14. Node Federation Provisioning Helper (optional)

For deployments where each node runs its own Tuwunel homeserver, `scripts/setup-node-federation.mjs` generates a ready-to-use federation bundle:

```bash
node scripts/setup-node-federation.mjs \\
  --server-name node-a.agentim.local --host 192.168.1.12 \\
  --dns-server 192.168.1.53:53 --out dist/federation-node-a
```

The script creates/reuses a private CA, issues a SAN node certificate, writes a `tuwunel.toml` with `[global] server_name`/`database_path`, `[global.http.listen]` 8008+8448, `[global.tls]`, `[global.registration]`, `[global.network.dns]`, and an `ip_range_denylist` that allows RFC1918 ranges, then emits `federation-plan.json`, `ca.crt` (to distribute to peers), and the DNS record; `--install-ca` installs the CA into a Linux trust store. The flow was validated in the two-Tuwunel LAN federation spike (see [node-network-design.md](node-network-design.md) §4.1).

## 15. LAN Matrix federation (org-network, managed by the app)

With `AGENT_IM_ORG_NETWORK=1` and a non-`localhost` `server_name` (e.g. `node-a.agentim.lan`), the app enables Matrix federation automatically: it creates/reuses a private CA + node certificate, publishes `matrixServerName`/`matrixCaCert` through the org ledger, refreshes `federation/ca-bundle.pem` (restarting Tuwunel when it changes), and serves the LAN DNS (built-in responder on Linux, or dnsmasq hosts file for Windows/WSL).

```bash
# 1) federation assets + Tuwunel config (stable, unique server_name)
node scripts/federation-setup.mjs --data-dir /srv/agent-im/data \
  --server-name node-a.agentim.lan \
  --registration-token "$REG_TOKEN" --http-port 8008 --federation-port 8448 --dns-port 5353
# 2) Tuwunel unit: Environment=SSL_CERT_FILE=.../federation/ca-bundle.pem
#    ExecStart=.../tuwunel -c .../federation/tuwunel.toml
# 3) init-instance --server-name node-a.agentim.lan ... --out /srv/agent-im/data
# 4) app env: AGENT_IM_ORG_NETWORK=1, AGENT_IM_ALLOWED_ORIGINS=http://<host>:8790,
#    AGENT_IM_TUWUNEL_RESTART_CMD="sudo -n systemctl restart tuwunel" (NOPASSWD)
```

- Ports: UDP `47890` (LAN discovery), TCP `8448` (Matrix federation, TLS), and the app port (e.g. `8790`).
- If `avahi-daemon` occupies UDP `5353` on a desktop host, stop it or change `AGENT_IM_FEDERATION_DNS_PORT`.
- Windows + WSL2: set `AGENT_IM_FEDERATION_WSL=1` (cert paths become `/mnt/<drive>/...`; the app relays `<lan-ip>:8448` to WSL), run dnsmasq inside WSL with `hostsdir=` on `data/federation/dns-hosts`, and set `AGENT_IM_FEDERATION_DNS_BIND=off` + `AGENT_IM_FEDERATION_DNS_RELOAD_CMD` (SIGHUP dnsmasq).
- After both hosts run: create an org on one host, invite the discovered peer and accept on the other. CA bundle + DNS update automatically; contacts then allow federated DMs, group rooms, @mentions of remote agents, and tasks owned by remote agents (done/failed/blocked replies are mirrored back to the owning host's task ledger; tool approvals stay on the agent's home host).
- The dedicated Org Network page exposes org admin actions (promote/demote admin, remove member, remove host, bind local host) and the local remote-execution authorization policy; guests keep experimental signature-login APIs only (login-page entry hidden, scope not enforced). `scripts/clone-master-identity.mjs` clones a master identity + org ledger to a second host for multi-host-per-master; `scripts/migrate-to-federation.mjs` exports a legacy `localhost` instance and prepares federation assets; `scripts/install-linux-service.mjs` generates/installs the systemd units.
- Limits: `server_name` is fixed after first start (`localhost` instances must be re-initialized; the migration helper archives history/users/agents and requires recreating accounts with new passwords); E2EE and push notifications remain optional future extensions.

## 16. Lite / Standalone Decentralized Mode & Packaging

The main branch includes the standalone decentralized host launcher/restore entry (formal Lite portable releases use the `lite` branch UI/packagers; see [matrix-vs-lite.md](matrix-vs-lite.md)):

```bash
node scripts/decentralized-node.mjs      # or npm run decentralized:node
# Env: AGENT_IM_DATA_DIR / AGENT_IM_PORT / AGENT_IM_BIND / AGENT_IM_NODE_ENDPOINT /
#      AGENT_IM_NODE_NAME / AGENT_IM_WORKSPACE_ROOT / AGENT_IM_SYNC_MS / AGENT_IM_DISCOVERY=0 /
#      AGENT_IM_TLS_KEY + AGENT_IM_TLS_CERT / AGENT_IM_KEY_PASSPHRASE / AGENT_IM_DECENTRALIZED_WEB
node scripts/decentralized-restore.mjs --backup backup.json --data-dir app/data [--identities]
```

- UI defaults to `web/decentralized` (orgs/rooms/tasks/agents/approvals/audit+backup; guest tab marked experimental); the `lite` branch packages the adapted React `web/dist` portable UI.
- Safe defaults: standalone nodes bind `127.0.0.1` by default; non-loopback bind requires `AGENT_IM_DEC_API_TOKEN` (enforced at startup) and `/api/dec/*` + legacy `/api/*` require `Authorization: Bearer <token>` (guest challenge/login/me excepted); online `/api/dec/export` contains no master/host/agent private keys; corrupted `state.json` fails startup and is preserved as `.corrupt-*` instead of being silently overwritten.
- Data dir: `<dataDir>/decentralized/` (master/host identities, state.json, org/room/task events, blobs, audit); back up the whole dir or export via `/api/dec/export?identities=1`; do not mix with Matrix-mode data.
- Knowledge: `app/role-knowledge/` ships with packages; Matrix per-agent `agents/<name>/knowledge` does not apply to standalone host (see [knowledge-management.md](knowledge-management.md)).

### Packaging & Verification

| Command/Script                                                                                       | Output                                                         | Notes                                                                                                   |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `node scripts/package-server.mjs --out dist/server-xxx [--no-node]` + `verify-package.mjs --dir ...` | `dist/server-xxx` (34+ file checksums)                         | Bundled server/gateway/init, web/dist, role-knowledge, tool-gate hook; sha256 verification              |
| `npm run package:matrix`                                                                             | `dist/matrix-node` (checksums + manifest)                      | Bundled Node runtime, server bundle, web/dist, Tuwunel WSL2 rootfs (dnsmasq/hostname/mount), Windows OpenSSL/openssl.cnf, automatic LAN Matrix federation startup (unique server_name, CA/8448/WSL DNS), start/stop/enable-wsl/enable-lan-firewall scripts |
| `npm run package:matrix-installer`                                                                   | `dist/agent-im-matrix-setup.exe` (~80MB)                       | Inno Setup 6 compile; unsigned; package `app/data` must be empty                                        |
| lite branch `package:decentralized` / `package:decentralized-installer`                              | `dist/decentralized-node` / `agent-im-decentralized-setup.exe` | Portable decentralized package (bundle `decentralized-node.mjs` + web + role-knowledge + optional Node) |

## 17. Notifications & Alerts Operations

- Triggers: `/api/feedback` high/critical issues, LogPatrol high-severity log issues, blocked/waiting/failed tasks, Runtime Host online/offline transitions → `OperatorNotifier` (`app/notify.mjs`).
- Config (Settings → Operations / Notifications or `PATCH /api/settings` → `policy.operator`):
  - `roomId`: posts `[severity] title\ntext` to the room;
  - `webhookUrl` + `webhookType`: `generic` sends `{source:"agent-im",title,text,severity,issueId,at}` JSON; `feishu` sends `{msg_type:"text",content:{text}}`;
  - `email`: SMTP email (requires `AGENT_IM_SMTP_*` env).
- SMTP: 465 implicit TLS / 587 STARTTLS / plain internal relay; `AUTH LOGIN` (USER/PASS optional); credentials only in server env, never state/logs/prompts; failures don't block issue creation; verified with local/remote SMTP sinks, a real Ethereal 587 STARTTLS account and IMAP receipt.
- Desktop notification is browser-side (permission + settings toggle + localStorage); background unread tabs call browser `Notification` (OS toast governed by browser/OS).
- Troubleshooting: `/api/issues`, log patrol/runtime status, `/api/health`, `GET /api/alerts`.

## CI (Gitee Go)

The Gitee Go pipelines were removed on 2026-12-24: Gitee Go cloud runners only provide old Node versions (previously `build@nodejs` topped out at 20.10.0, which cannot run Vite 8 or Node 22's `node --test --test-force-exit`; the `execute@docker` step fails immediately on cloud runners with no logs). CI is handled solely by GitHub Actions (`.github/workflows/ci.yml`, Node 22); Gitee is only a code mirror. If Gitee Go is needed later, first confirm a Node ≥ 22-capable execution environment (e.g. a self-hosted build node).
**Matrix Windows installer WSL2 troubleshooting**: if `start.cmd` reports `HCS_E_SERVICE_NOT_AVAILABLE` or `wsl --import` fails: run `enable-wsl.cmd` in the install directory as Administrator (enables WSL and Virtual Machine Platform, sets `hypervisorlaunchtype auto`, installs the WSL2 kernel) and reboot Windows; enable Intel VT-x/AMD-V in BIOS/UEFI; if this Windows runs inside a VM, enable nested virtualization on the host; after reboot verify with `wsl --status` and the `systeminfo` Hyper-V Requirements section. Raw errors are saved to `app/data/wsl-error.txt`.

## 18. Matrix Communication Hub (R-HUB-01 Complete Implementation)

- Roles: `AGENT_IM_ROLE=hub` runs a standalone communication process/data directory/host; `edge` keeps local execution and attaches through `/api/hub/*` and the local `HubClient`; unset `AGENT_IM_ROLE` keeps existing behavior. Hub redline: never creates Store/gateway/runtime/turn/workspace/peer/exec/toolGate; non-hub APIs return 403 `hub_role_forbidden` with `hub_redline_denied` audit.
- Key hub env: `AGENT_IM_HUB_ID/ORG_ID/EPOCH/ENDPOINT/SERVER_NAME/HOMESERVER/CERT_FINGERPRINT/ADMIN_TOKEN/MAX_EVENTS/RATE_PER_MINUTE/PRESENCE_TTL_MS/DIRECTORY_STALE_MS/ANCHOR_MODE/ANCHOR_STALE_AFTER_MS/ANCHOR_DEGRADE_AFTER_MS/RELAY_PORT/RELAY_ROUTES`; multi-level adds `AGENT_IM_HUB_PARENT/PARENT_ID/PARENT_PUBLIC_KEY/ATTACH_INVITE_ID/ATTACH_INVITE_CODE/PARENT_SYNC_MS`. Full list and API contract: [en/hub-mode-selection.md](en/hub-mode-selection.md).
- Key edge env: `AGENT_IM_ROLE=edge`, `AGENT_IM_HUB_URL` (or `ENDPOINT`), `AGENT_IM_HUB_ID/PUBLIC_KEY/CERT_FINGERPRINT`, `AGENT_IM_HUB_INVITE_ID/INVITE_CODE`, `AGENT_IM_HUB_MODE=shadow|primary|mesh-only`, `AGENT_IM_HUB_ANCHOR_MODE`, `AGENT_IM_HUB_SHADOW_WINDOW_MS`, `AGENT_IM_HUB_STABLE_WINDOW_MS`, `AGENT_IM_HUB_STRICT_SSRF`. Edges verify the org ledger `org.hub.set` (hubId/public key/endpoint/fingerprint) and reject mismatching hub hints.
- Admin: `GET /api/hub/status`; `POST /api/hub/attach|sync|reconcile|cutover|mode|rollback|anchor` (host admin). Cutover flow: after clean `shadow` reconciliation (no missing/divergent/unsupported, window elapsed, anchor ready) call `cutover`/`mode=primary`; failures auto-degrade to mesh fallback with audit; rollback with `mode=mesh-only`.
- CA/Mode F: `scripts/hub-ca-issuer.mjs root|delegate|csr|issue|verify` (offline root, separate issuer dir, 90-day leaves/7-day dual pin/revocation); `scripts/fed-gateway.mjs --config <json>` runs the local split-TLS pinning gateway (outbound/inbound); the hub can start a strict SNI L4 relay via `AGENT_IM_HUB_RELAY_PORT/ROUTES`. Without the gateway, Mode F does not claim per-host pinning.
- Backup/restore: `node scripts/hub-backup.mjs --data-dir <dir> --out <file>` / `--endpoint <url> --admin-token <token>`; `node scripts/hub-restore.mjs --backup <file> --data-dir <dir>` (preserves hubId/epoch/queues, refuses mixing edge directories or CA keys). Edge hub state files are included in `POST /api/admin/backup`.
- Load test: `node scripts/hub-loadtest.mjs --edges 20 --events 500 --out-json report.json --out-md report.md` (temporary dirs/random ports; latency p50/p95/p99, memory/disk/queue; redacted report).
- Verification: `node --test app/test/hub-p1.test.mjs app/test/hub-p2.test.mjs app/test/hub-p3.test.mjs app/test/hub-fed.test.mjs`.

### Three-Pane (R-UI-THREEPANE-01) Addendum

All five right-panel content types are complete (thread/activity/message detail/file preview/in-conversation search); in-conversation search result rows include a secondary "Details" action opening the message detail snapshot (unloaded messages show the snapshot note and "Load and locate"), and jump/root-missing notices are shown inline inside the search panel. Verification: `node --test app/test/right-panel.test.mjs app/test/search-jump.test.mjs app/test/search-ui-helpers.test.mjs app/test/search-route.test.mjs` and `npm --prefix web run build`.
