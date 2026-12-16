# Architecture Decision Records (Condensed)

[简体中文](../decisions.md) | English

Records key adopted architecture decisions; new decisions are appended, and history is not rewritten.

## ADR-001 Authentication Enabled by Default, Can Be Disabled Locally

- Decision: `AGENT_IM_AUTH` is enabled by default; no default admin password is built in; the admin is created on first setup via `scripts/init-instance.mjs` or `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD`; the browser only holds an HttpOnly session.
- Rationale: establish account/session boundaries before adding multiple humans; local single-machine use can still disable it with `AGENT_IM_AUTH=disabled`.
- Trade-off: initial setup must explicitly provide admin credentials.

## ADR-002 Each Real Person Has a Separate Matrix Identity

- Decision: when a human user registers, a separate Matrix account (MXID) is created and its token is stored in secrets; service accounts (humans in state) are for internal/service use only and do not appear in member views.
- Rationale: message attribution, read receipts, leave/removal, and audit all require a real sender; a shared Matrix token makes multiple humans unauditable.
- Trade-off: account creation/migration/deletion is complex; Matrix accounts cannot truly be deleted, only soft-deleted.

## ADR-003 Phased C/S, Control Plane Is the Sole Writer of State

- Decision: the control plane owns the Matrix client and rooms/tasks/audit; gateway is the single writer; runtime hosts only execute turns and never touch Matrix tokens. Remote hosts use HTTP polling first, with WSS later.
- Rationale: resolves the boundary where "the employee client is off / the agent runs on the employee's computer", while avoiding two sync writers.
- Trade-off: cross-host migration of turn approvals/sessions/workspaces is not yet complete.

## ADR-004 Data Layer Continues with JSON + Single Writer

- Decision: v1 continues to use JSON files (state/tasks/turns/approvals/audit), written by a single control-plane process; no SQLite/Postgres is introduced.
- Rationale: sufficient for single-machine/intranet scale, with zero dependencies and backup-friendly/human-readable data; introducing a database would add operational surface first.
- Trade-off: migration is required before multi-process/high-concurrency/complex queries; file locks are not transactions.

## ADR-005 Approval State Machine + Tool PreToolUse Pre-Execution Gate (opt-in)

- Decision: `ApprovalStore` persists pending/approved/denied/paused, timeouts, and always-allow; Claude agents can opt in to `toolGate`, which injects a PreToolUse hook via `--settings`; high-risk tools request permission from the control plane before execution, return deny if unapproved, and proceed after approval (consume); Codex connects to the same bridge callback via `-c hooks.PreToolUse=[...]`.
- Limitation: not a hard sandbox; the hook token is in the subprocess environment, so an approved shell tool could theoretically read it and forge requests; Claude non-bare loads user settings/plugins; Hermes requires manual wiring; OpenClaw/DSH cannot block per tool.
- Trade-off: strong isolation/container sandboxes are not yet built in, so we cannot claim "absolute blocking".

## ADR-006 Context Uses handoff+restart Instead of Pretending to Be native compact

- Decision: at turn end, when `autoHandoffPercent` (default 0.9) is reached, write `knowledge/handoff-latest.md` and reset the native session; this can be disabled; cooldown is 30 minutes. A manual `/session/compact` uses the same path.
- Rationale: compact capabilities differ across runtimes; a markdown snapshot is consistent across runtimes and auditable.
- Trade-off: not a lossless compact; the handoff file consumes the knowledge budget.

## ADR-007 Source Protection via Bundling, No Promise of Absolute Hiding

- Decision: the server can use a bundler to produce a minified distribution package without the `app/`/`engine/` source directories; the Windows installer uses Inno Setup to package runtime/web/dist/role-knowledge; JS cannot be absolutely hidden.
- Rationale: meets the requirement of "not exposing source directories to users" while keeping the build maintainable.
- Trade-off: installers are unsigned and not natively compiled; upgrade/rollback/dependency detection must be updated per version.

## ADR-008 Borrow External Structures, Do Not Copy Platforms Wholesale

- Decision: adopt structures such as mailbox/lease, join watermark, Agent Card, artifact refs, and DoR/DoD; do not introduce Temporal/K8s/A2A/MCP buses.
- Rationale: at the current scale, what is needed is clear boundaries and verifiability, not platformization.
- Trade-off: some structural optimizations are not yet implemented; they will be added by priority when needed.

## ADR-009 Agents Share Capabilities; Roles Constrain Tool Boundaries

- Decision: agent identities share the same runtime capabilities; effective boundaries are determined by the role template's `tools.allow` + `readOnly`, the tool mode, and `fullAccess`. `fullAccess` defaults to true (new agents; can be disabled in settings); `toolsMode=off` is an explicit exception (intake / script peer). Claude uses the role tool list; Codex maps `sandbox_mode`; DSH maps `--permission-mode`; Hermes/OpenClaw are determined by their own configurations. High-risk operations such as merge/deploy/delete continue to go through human approval/worktree.
- Rationale: agent-level full access would break the read-only roles of reviewer/verifier; a unified model avoids mismatches between displayed and actual permissions across runtimes.
- Trade-off: remote hosts do not yet pass role metadata; Hermes/OpenClaw have no application-layer hard tool list; headless Codex/DSH have no approval dialogs.

## ADR-010 Agent IM Is the Connection Layer; Liquid Organization Is the Upper Layer

- Decision: Agent IM is responsible only for the connection layer that interconnects agents—persistent identity, membership/addressing, delivery/wake-up, receipts, audit, and runtime adapters. Graph task trees/liquid organization are the upper-layer organization engine; the task ledger continues as the simple execution layer, and the graph is a projection/compiler on top of the ledger; `tasks.mjs` will not be turned into a BPM/DAG engine.
- Rationale: different organizational forms should not be hard-coded into the connection layer; task dependencies + artifact truth + verification gates between agents need a stable connection layer to span runtimes, machines, and organizations.
- Trade-off: two sets of semantics must be maintained (IM primitives vs graph/organization primitives); some graph/organization capabilities are still evolving.

## ADR-011 Progress Events and Watchdog Scope

- Decision: adapters translate tool/reasoning activity into `tool_use`/`tool_result`/`progress` to refresh the platform-level stuck-turn watchdog; the watchdog interrupts only the target agent and verifies that an active turn exists before firing; terminal states such as `ack` clean up live state.
- Rationale: a turn that only runs tools for a long time should not be misjudged as stuck; one stuck agent should not interrupt turns of other agents in the same room; ACK turns do not emit `turn_end` and need an explicit terminal state.
- Trade-off: a single tool execution exceeding the watchdog threshold may still be interrupted; set `AGENT_IM_STUCK_MS` appropriately or split long-running tasks.

## ADR-012 Members Can Create Agents Owned by the Creator

- Decision: `POST /api/agents` is open to all logged-in users (local mode when auth is disabled); `ownerId` is set to the creator and `tenantId` inherits the creator's tenant; `visibility=public` is the default, so all same-tenant members can view, DM, invite, and use the agent, while `private` is limited to the owner/grants; the owner, an admin, or an `admin` grant can manage it; creation writes an `agent_created` audit event.
- Rationale: in multi-human collaboration, members need to create agents for themselves and their teams instead of relying entirely on admins; reusing tenant/visibility/ownership boundaries lets public agents be shared safely.
- Trade-off: member-created agents default to `fullAccess=true`, so member accounts must be treated as trusted users; team templates (`POST /api/team-templates/:id/create`) and the intake advisor (`POST /api/intake`) remain admin/local.

## ADR-013 Single-Installer Nodes with LAN Pairing Execution

- Decision: every installer is a node with a persistent `nodeId`/Ed25519 key (`node.json`); nodes discover each other via UDP multicast by default (configurable) and pair bidirectionally with a one-time 6-digit code + Ed25519 proof, exchanging directional tokens. A paired node can be used as an agent's `hostId=peer:<nodeId>`: the control plane keeps Matrix identity/rooms/tasks/audit, each turn executes on the peer via `POST /api/peer/turn`, and the executing node always resolves its own `AGENT_IM_WORKSPACE_ROOT` (`agents/<name>` or `tasks/<taskId>`) without accepting the initiator's local absolute paths; a background ping tracks peer online/offline status.
- Rationale: satisfies the "one install, no C/S split" LAN collaboration requirement while reusing the existing Matrix/room/task ledger and runtime adapters, avoiding a full P2P/CRDT rewrite up front; raw Matrix federation feasibility was verified with the two-Tuwunel spike.
- Trade-off: peer `toolGate` supports `claude`/`codex` only and requires the control plane's `AGENT_IM_NODE_ENDPOINT` to be reachable from the executing peer (approvals remain on the control plane); explicit workspace-lease tasks remain local runtime host only; cross-node task/approval event streams and offline catch-up, single-installer node packaging, and the federation configuration helper are implemented per ADR-014; `node.json`/`peers.json` must be backed up and protected with the data directory.

## ADR-014 Multi-Node Collaboration V1: Shared Control-Plane Matrix + Peer Execution and Event Mirroring

- Decision: V1 multi-node collaboration uses "shared control-plane Matrix rooms/tasks/approvals/audit + paired-node runtime execution". Nodes join via UDP discovery and one-time pairing codes; agents use `hostId=peer:<nodeId>` to run on a paired node, which creates agent/task subspaces under its own workspace root and routes `claude`/`codex` toolGate callbacks to the control-plane gate. Periodic pings track peer liveness; `task_*`/`approval_*`/`tool_gate` events for peer-hosted agents are queued in durable `peer-outbox.json` and idempotently mirrored via `POST /api/peer/events` into the peer's `peer-inbox.json`, flushing after offline/restart recovery. Two-Tuwunel LAN federation and the certificate/config helper (`scripts/setup-node-federation.mjs`) remain optional tooling rather than the default V1 room/task transport.
- Rationale: fully covers single-installer nodes, discovery, pairing, high-performance execution, node workspace isolation, task/approval event sync, and offline catch-up while reusing the existing single-writer Matrix/task ledger and avoiding per-node homeserver MXID migration, multi-control-plane consistency, and certificate/DNS operational complexity.
- Trade-off: nodes share the control plane's Matrix homeserver by default (automatic cross-homeserver room/task replication is out of V1); independent-homeserver deployments can use the federation helper and wait for a later cross-homeserver replication extension; peer task workspaces use task subspaces, while explicit workspace-lease tasks remain local runtime host only.
