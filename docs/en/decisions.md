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

## ADR-015 Embedded Org-Network Control Plane Is Local-Admin Only

- Decision: `/api/dec/*` (except guest `challenge`/`login`/`me`) requires a local admin session; ordinary members may only `GET /api/dec/bootstrap`. UI hides org management/guest/dissolve/export controls based on `auth.user.role`.
- Rationale: the embedded org host signs/acts as the local master; allowing any logged-in member to call `/api/dec/*` let them create/dissolve orgs, grant guests, export backups, or trigger sync.
- Cost: org administration requires a local admin (multi-admin orgs then use ledger co-signing); members see read-only org overview.

## ADR-016 Cross-Host Co-Signed Org Admin Changes

- Decision: keep the ledger's strict-majority rule for `org.admin.set`. With ≥2 admins, the initiator builds deterministic unsigned event + requestId, signs it, and sends a signed peer request to `/api/net/orgs/:id/admin-change/request` on other admin hosts. Peers approve/reject in Settings → pending admin changes; on approve they sign locally and post `/api/net/orgs/:id/admin-change/cosign` back; whichever side reaches `orgAdminThreshold` merges the same multi-signature event and persists it; reject uses `/reject`. Pending requests persist in host state and are pruned after 15 minutes or an epoch change.
- Rationale: fixes the deadlock where promoting a second admin locked the admin set, while preserving quorum safety; single-admin orgs still finalize locally.
- Cost: admin changes require other admin hosts online/approving; depends on registered host endpoints and signature verification; product API/UI must expose pending list and approve/reject.

## ADR-017 Runtime Lifecycle Invariants (live update / peer availability / hard-kill serialization)

- Decision:
  1. Runtime-affecting agent updates call `host.updateAgent`, build a new runtime, and atomically replace the shared `runtimes` Map entry via `Gateway.replaceRuntime(agentId, runtime, oldRuntime)`, closing only the old runtime. Because host and gateway share the Map, the old reference must be passed explicitly and guarded by `old !== runtime`.
  2. `peer:` agents with missing/inactive peers get an `UnavailableRuntime` (turns fail clearly) instead of crashing startup; successful pairing on either side refreshes runtimes for agents on that peer with new tokens.
  3. `setKilled` transitions are serialized through a promise queue so concurrent kill/resume cannot invert state using stale `killed` flags.
- Rationale: direct lessons from live failures (config not hot-applied, `adapter closed`, startup crash, re-pair 401, hard-kill race).
- Cost: host/gateway must honor shared-Map rules; offline peers fail turns gracefully; hard-kill/resume waits for the previous transition.

## ADR-018 Cross-Platform CLI Rules (shell tool names / Windows .cmd shim / Codex hook)

- Decision:
  1. Platform shell tool is `platformShellTool()` (PowerShell on Windows, Bash elsewhere); templates/approvedTools/allowlists normalize per platform; the gate treats `Bash/PowerShell/Shell` as one shell capability; read-only templates have simple PowerShell/Bash command allowlists.
  2. On Windows, when a CLI command resolves to an npm `.cmd/.bat` shim that simply runs a node JS entry, `CliAdapter` spawns `process.execPath` + JS path + argv array directly (single libuv quoting layer), avoiding cmd.exe double-parsing of quoted hook TOML; non-JS shims fall back to cmd.exe.
  3. Codex hook config emits `timeout=<seconds>` (Codex 0.175 schema; `timeoutSec` is rejected).
  4. Claude hook uses a module-relative script path and exec form `command: process.execPath, args:[hook]`, independent of dataDir layout or Git Bash.
- Rationale: live Windows/Linux tests exposed tool-name, shell runner, npm shim, and CLI schema differences breaking ToolGate/basic runs; centralize rules in `tool-policy.mjs`/`cli-adapter.mjs`/`cli-runtimes.mjs` with tests.
- Cost: new CLI runtimes/tools must define platform naming/shim behavior; `fullAccess=true` still bypasses ToolGate.

## ADR-019 Notification Channels & SMTP STARTTLS

- Decision: Operator notifications support room message, webhook (`generic` JSON / `feishu` text; `policy.operator.webhookType` validated/persisted), and SMTP email. SMTP supports 465 implicit TLS, 587 STARTTLS (upgrade after EHLO, re-EHLO + AUTH LOGIN), and plain internal relay; credentials only from `AGENT_IM_SMTP_*` env, never state/logs/prompts; notification failures do not block issue/task flows.
- Rationale: admins don't watch Web UI constantly; alerts should reach existing channels/mailboxes; standard 587 relays require STARTTLS; clarify outbound boundary and credential handling.
- Cost: webhook targets are admin-configured (may be public; admin evaluates egress); no inbound mail/IMAP/cert pinning; attempts are not a persistent retry queue (issues themselves are persistent).

## ADR-020 Matrix and Lite (Decentralized) Modes Coexist

- Decision: Matrix mode is the main line (merged into the `main` branch on 2026-12-19; the old centralized line is preserved as the `centralized` branch and tag `centralized-final-2026-12-19`) with Matrix/Tuwunel mode + embedded org-network + full React UI + admin/ops/peer/runtime-host; it also keeps standalone `scripts/decentralized-node.mjs`, `decentralized-restore.mjs`, and `web/decentralized` UI (default web dir for standalone). The lite branch maintains the decentralized portable React UI and `package:decentralized`/installer. Capability/data/selection boundaries are documented in [matrix-vs-lite.md](matrix-vs-lite.md); data directories are not mixed.
- Rationale: serve both full Matrix collaboration and zero-dependency portable decentralized nodes; keep docs/maintenance mode-specific.
- Cost: shared code changes need cross-mode verification; two UIs/data models exist and migration uses per-mode backup/restore.

## ADR-021 Keep Loose Permissions by Default; ToolGate Is Opt-In

- Decision: new agents keep `fullAccess=true` by default (bypassing toolGate and role read-only constraints); defaults are not tightened. Scenarios needing human on-call approval explicitly disable fullAccess and enable toolGate (`AGENT_IM_REQUIRE_TOOL_GATE=1` can enforce). Later changes only improve “full access / gate on/off / read-only” indicators, not defaults.
- Rationale: frequent approvals require a human on call and slow automation; current deployments are trusted-LAN, automation-first.
- Cost: broad default tool permissions; security relies on network boundaries, opt-in gating, and audit logs.

## ADR-022 Separate Tenant vs Federated Organization Concepts; Dedicated Org Network Page

- Decision: clarify Local Tenant (`default`: per-host account/agent/room isolation) vs Federated Org Network (`lan-org`: multi-host signed ledger) as two layers. Move Org Network out of Settings into a dedicated page; rename tenant section to Local Tenant, role badges to tenant admin, buttons to set tenant admin/member; federated roles are federated-org admin/org member. Move Login Sessions out of Settings into the Profile → Login Sessions modal; full Settings redesign is a backlog item.
- Rationale: both layers being called “organization” confused ownership and permissions; piling sessions/admin controls into Settings made it cluttered.
- Cost: one more page and modal; legacy UI scripts relying on old Settings button copy need selector updates (API paths unchanged).

## ADR-023 Decouple Communication from Agent Execution; Org Hosts as Execution Locations; IM Hub Carries Communication Only

- Decision: IM/org network (including a future Matrix hub) carries only messages, state, federation, relay, and directory snapshots—not agent runtime/workspace/execution. Agents stay deployed and run locally on individual hosts; the control plane stays on the creating host (owner=creator, Matrix identity/rooms/tasks/audit local). An active host in the same federated org may serve as an execution location via signed `/api/net/exec/turn` with `hostId=org:<hostId>`; the executor verifies shared org membership, forces local cwd resolution, audits `org_host_exec_turn`, and can be disabled with `AGENT_IM_ORG_REMOTE_EXEC=0`; toolGate is not yet supported. A future Matrix communication hub hosts communication only (homeserver/messages/state/relay/cache), never centralized execution.
- Rationale: the user requires that after org networking, other org hosts are visible/usable, while insisting agent deployment stays decoupled from IM and execution is never centralized on a hub.
- Cost: org member hosts are trusted control-plane peers (can execute agents within their shared org); switching execution host does not migrate native sessions; remote toolGate unsupported; org ledger/execution placement still needs UI/policy refinement (per-host switch, quotas, approvals).

## ADR-024 Security Defaults and Trust Boundaries After the Review Remediation (2026-12-18)

- Decision: standalone decentralized nodes bind loopback by default; non-loopback requires `AGENT_IM_DEC_API_TOKEN` with Bearer checks; online backup export returns no private keys; corrupted state fails closed and is preserved as `.corrupt-*`; org snapshot sync runs only between active shared-org hosts, filtered sender-side by target membership, with removed hosts receiving events only up to their removal; org-host remote execution is disabled by default and requires target-host admin opt-in + sender allowlist (env override allowed), with config whitelist sanitization and concurrency caps; guests are downgraded to experimental signature-only flow with the login entry removed; invitations/org events/signed requests require signatures, nonce+query binding, and embedded-mode rate buckets keyed by peer host.
- Rationale: the two 2026-12-18 review reports confirmed standalone exposure/private-key export, sync leakage and post-removal delivery, open-room join impersonation, overstated guest capability, silent corrupt-state overwrite, ghost directory entries and stuck failed tasks.
- Cost: LAN standalone use requires an explicit token; org remote execution requires per-target authorization/allowlist; online export can no longer migrate identity private keys (full migration uses offline data-dir copy or internal backup with identities); protocol changes require matching versions on both ends; incremental/cursor sync, CA pinning and other scale/trust hardening remain follow-ups.

## ADR-025 Self-Check Narrowed to One-Shot Quiet-Room Fallback; Layered Retention Before Context Auto-Governance

- Decision: keep self-check as an opt-in fallback (default off or explicit per-agent enable; add UI toggle, reuse backend `selfCheck`/`selfCheckMs`). Trigger only when the agent is fully idle, the room has been quiet ≥10 minutes, and an actionable signal exists (@/reply/request/human DM/ready task); at most one check per room message watermark per quiet window, no repeats without new messages; self-check must not carry the full long-lived native session (prefer server-side reconciliation and replaying the specific message/task; LLM judgment must use a compact summary/lightweight model/ephemeral session). Fix missed DM/mention/task wakes at the root via reliable delivery/inbox/receipt/replay (historical DM bugs fixed in IM-18/21/23/25). Before enabling context auto-governance, provide three retention layers: raw messages/tasks/audit + archived old sessions, archived handoff snapshots + automatic memory extraction, and agent-level long-term/private knowledge/shared memory; add knowledge UI/API, budgets, versioning and search. Normalize usage cache fields and correct pricing semantics.
- Rationale: 5-minute default + any-unread self-check + long-lived general agents with huge context produced many costly cache-hit requests (~CNY 98 window, 204 self-check wakes); reset/handoff without external retention would lose details. 99% cache hit shows caching is fine—the levers are trigger frequency and context lifecycle.
- Cost: larger fallback latency and reliance on explicit delivery/replay; handoff archive/auto-memory/knowledge UI/shared-memory integration require development; the four general test agents' configuration is handled separately by admin.

- Implementation progress (2026-12-19): P0 usage/cache accounting and pricing, P1 quiet-room one-shot self-check + UI toggle/threshold, P2 new-agent auto-handoff/model-window defaults + handoff archive + knowledge CRUD/reload API/UI are implemented and pass app 692/engine 242 tests plus lint/build; P3 deferred; lightweight self-check context, automatic memory extraction and shared-memory integration remain follow-ups (see requirements §9 and issue-log). P1-S1 (L0/L1 deterministic replay) and P1-S2 (L2 light judgment: explicit `selfCheckL2` + `selfCheckModel`, `ClaudeAdapter.ephemeralSend` isolated short session/no resume/tools off, `Gateway.lightSelfCheck` summary and strict whitelist parsing with fail-quiet, tick calling L2 only for ambiguous + explicit opt-in with WAKE replaying only the candidate, atomic `selfcheck-watermarks.json` persisted and loaded at startup, usage split by origin) are implemented with T1–T8 test coverage (see requirements §9 and issue-log).

## ADR-026 Complete Matrix Hub Implementation: Communication-Only Redline, Signed Relay, Mandatory Anchors and Offline CA

- Decision: implement R-HUB-01 end-to-end per `docs/design/matrix-hub.md` and `docs/design/matrix-hub-refinement.md`: `AGENT_IM_ROLE=mesh|edge|hub`; a hub is a standalone communication process enforcing the redline (no Store/runtime/exec/workspace/peer/toolGate; non-hub API returns 403 `hub_role_forbidden`); control-plane events use `X-AgentIM-Host/Ts/Nonce/Sig`, a `hubSeq/headHash` chain and signed `hubHead`; edges join only through the `HubClient` `shadow→primary→degraded→mesh-only` state machine with mesh fallback retained; anchors combine admin-signed `hub.checkpoint` and mesh `hub.head.observed` exchanges to detect rollback/equivocation/omission and auto-degrade; the org ledger gains `org.hub.set`, `hub.checkpoint`, `org.ca.*`, `org.host.cert(.revoke)` events (unknown events remain rejected, so ledgers with hub events cannot downgrade to older binaries); root CA stays offline, delegated CA with `pathLenConstraint=0` + `nameConstraints` lives in a separate issuer, leaves last 90 days with 7-day dual-pin rotation; Mode F uses a strict SNI L4 relay and a local split-TLS pinning gateway (outbound/inbound); multi-level is a same-org tree (≤3 hub levels, single parent, non-overlapping scopes, loop/hop limits); hub backup/restore preserves hubId/epoch/queues without CA keys; edge hub state files are part of control-plane backups.
- Rationale: large organizations/branches need communication aggregation and offline queues while execution stays distributed; signatures prove single-event authenticity only, so completeness must rely on independent anchors rather than treating the hub as a source of truth; isolating CA keys from the hub limits compromise impact to availability/metadata.
- Cost: independent issuer/offline root CA and Mode F gateway operations; ledgers containing hub events cannot downgrade to older binaries and only support same-version rollback to mesh-only; v1 has no E2EE and Mode S delegates room plaintext/Matrix tokens to a trusted hub; real scale and RTO must still be measured with `hub-loadtest.mjs` on target hardware.

## ADR-027 Hub Auto-Adoption and Mode Ownership Design Direction (R-HUB-AUTO-01; details pending admin confirmation)

- Decision (design default, see `docs/design/hub-auto-adoption.md`): after an existing mesh org starts one hub, an **active org admin** enters the hub endpoint + a one-time pairing code displayed by the hub in the existing edge UI, completes TLS/public-key challenge and explicit confirmation, then signs `org.hub.set` (and a new `org.hub.policy`: `autoAdopt`/`adoptionPolicy`/`newHostDefaultMode`/`allowModeS`) and sends an org-ledger bootstrap snapshot to the hub for verification/caching; only active org admins may register a hub, the hub cannot self-sign, and discovery never auto-joins. Once joined, all active edges in the org auto-discover the hub from the ledger, use ledger-authenticated attach (no one-time invite), upload backlog into staging, and auto-promote to primary after clean reconciliation (safe-auto, no 24h wait); while primary is healthy full mesh sync is paused and mesh remains fallback/anchor only; hub failure/anchor expiry/divergence/epoch-stale automatically resumes full mesh and degrades, and stable recovery returns to primary. S/F ownership: hub deployment config advertises capabilities only (shared homeserver = Mode S; CA/relay/gateway = Mode F), not a hub-global mode; edges already running their own Tuwunel/non-localhost `server_name` are forced to F (cannot flip to S in place); new edges default to F and may choose S only when the hub has modeS and org policy `allowModeS=true`; control-plane auto-adoption is independent of S/F. The hub needs a minimal local ops console (status/pairing/attached hosts/queue/audit/backup/relay/CA status, no Agent/room/task/execution UI), while org-level configuration lives in the existing edge Web UI (R-HUB-UI-01). First auto-adoption without a checkpoint may promote under admin-signed registration trust but is marked `hub_trust_bootstrap`/`hub_trust_degraded` and prompts for an initial checkpoint. Companion `R-HUB-SCALE-01` requires real large-node-count testing at 50/200/500+ edges comparing mesh vs hub-primary and backfilling baselines.
- Rationale: the design intent is "start one hub, join it to the org, and existing lag/slow transfer is resolved directly", so adoption must be automatic and truly stop dual-running full mesh; Mode S is irreversible and hubs must not self-authorize, so explicit admin confirmation and ledger signatures are mandatory; S/F actually depends on each edge's Matrix identity facts plus hub capability and must not be decided unilaterally by the hub.
- Cost: new pairing/bootstrap protocols, `org.hub.policy` ledger event, ledger-auth attach, auto-adoption with mesh pause/resume integration, minimal hub ops UI and edge settings page; new ledger events require version upgrade gating; large-scale real testing and auto-adoption are not yet implemented/measured (see design doc §10 open items).

- Revision (admin feedback 2026-12-23): joining an org now uses a member-style invite flow—an active org admin creates a one-time hub invite in the edge UI (creation is authorization), and the hub operator reviews org/fingerprint in the hub UI and clicks Agree once; manual endpoint+pairing-code input on edge and a second admin confirmation are removed. Default S/F direction adjusted: new edges default to S when the hub has shared HS and policy allows; existing edges with their own Tuwunel/server_name remain forced to F; the final default will be calibrated by S/F real-scale comparison in R-HUB-SCALE-01. Mode F still benefits from hub control-plane relay (ledger/directory/task/presence/offline queue/anchors) and relay/CA reachability, but room messages are not aggregated by the hub; see the revised `docs/design/hub-auto-adoption.md`.

## ADR-028 Fully Bidirectional S/F Switching: Permanent Local Identity/Data Anchor + Hub Room Mirror (Revises Old Shared-HS S Default)

- Decision (requested by admin 2026-12-23; see `docs/design/hub-auto-adoption.md` §4): every edge (including existing mesh edges and the first admin edge that necessarily exists before any hub) permanently keeps local Tuwunel, Matrix signing keys/DB, `server_name`/MXID and complete local room data; S/F is no longer a homeserver/Matrix-ID change but a room-data mirror policy: S = local remains authoritative and complete (works offline independently) + incremental sync of room events/message index/media metadata into a hub room mirror/cache (hub sees a plaintext copy; explicit consent, reversible); F = room data stays local/federated with hub handling only control plane and CA/relay/fed-gateway. Arbitrary F↔S switching: F→S incrementally uploads history by per-room cursor/event id and verifies; S→F stops mirroring immediately without touching local data; while the hub is offline an S edge keeps sending/reading with its original MXID/local Tuwunel and falls back to mesh; after hub recovery it uploads missing deltas by cursor/digest and resumes S with no duplicates/loss. The old "no local Tuwunel, accounts on hub shared HS, irreversible S" semantics is no longer the default and remains only as an optional non-default `S-thin` for brand-new lightweight nodes; changing MXID format cannot solve the binding between `@localpart:server_name` and the homeserver keys/DB, so it is not used. Ownership: hub config only advertises reversible-S mirror capability and F capability; org admin sets `allowModeS`/default mode; each edge owner chooses and switches both ways within policy; new edges default to S when hub has mirror capability and policy allows, with the final default calibrated by R-HUB-SCALE-01 S/F tests.
- Rationale: the admin pointed out an org always has a locally deployed admin edge before any hub, and an S edge needs its own Matrix ID/data when the hub fails and must be able to return to S after recovery; anchoring identity/authoritative data locally is the only way to make switching truly reversible without a single point of failure.
- Cost: S keeps local Tuwunel and gives up the ultra-light no-local-Tuwunel S-thin; the hub under S carries room mirror sync/storage/index load and plaintext boundary (consent/quota/retention); adds room mirror sync, cursor/digest/idempotent catch-up and S/F switching UI; implementation and large-scale S/F comparison remain queued.

## ADR-029 S/F Redefined: Unified Fixed Hub Capabilities, Single Authoritative Storage and Migration-Based Bidirectional Switching (Supersedes ADR-028 Dual-Write Mirror)

- Decision (admin feedback 2026-12-23; see `docs/design/hub-auto-adoption.md` §4 third revision): (1) every normal hub uniformly ships/supports S (shared homeserver) and F (own homeserver federation + CA/relay/fed-gateway); no hub lacks S/F due to deployment or env vars; deployment configures ports/certs/capacity only and org policy decides whether a mode is used. (2) Single authoritative copy at steady state, no local+hub dual-write/continuous mirror: S stores room data/accounts only on the hub shared HS; S edges run no local Tuwunel and keep no room DB, only protocol cache/outbox; F stores room data only in edge local Tuwunel and the hub handles control plane only without room plaintext. (3) Bidirectional S/F switching uses controlled migration: write-freeze window/outbox, export/import/verify, switch clients, freeze/delete old authority after confirmation, rollback on failure; temporary transfer during migration only, single copy afterwards. Default M1 shared HS ↔ own HS changes Matrix ID/room ownership (Agent IM logical IDs stay; history archived/migrated); if identical MXID is mandatory, optional M2 uses stable per-edge server_name and migrates Tuwunel DB/keys (non-default; hub per-edge instance scaling worse). (4) When hub is offline under S, room messages are temporarily unavailable/outbox retries while control-plane mesh fallback and local agents continue; branches requiring hub-offline room autonomy choose F; per-edge local copies are not used because that doubles consumption and contradicts the hub offload goal.
- Rationale: admin pointed out that local+hub mirroring stores/transmits each message twice, turning S into pure overhead and violating the core goal of reducing IM burden and scaling cost; hub capabilities also must not be missing per deployment.
- Cost: S makes the hub a room-plane single point (relies on backup/restore/HA); S/F switching is non-zero-downtime and by default involves MXID/room migration; migration tools and UI warnings are required; ADR-028 dual-write mirror design is obsolete.

## ADR-030 Validate Hub Benefit First: Minimal Core Comparison Before Full S/F Implementation

- Decision (admin 2026-12-23): before fully implementing auto-adoption/unified S/F/migration, use a minimal core prototype to compare mesh vs hub at 10/50/100/500/1000/5000 nodes covering control plane + minimal room-message path; produce a definite conclusion (benefit/no benefit/regression/applicable scale/default mode), then decide whether to invest in full R-HUB-MODE-01/AUTO-01 implementation.
- Rationale: avoid discovering after full implementation that hub-centric networking brings no benefit or regresses; calibrate new-edge default S/F and hub applicability with empirical data.
- Cost: full S/F implementation is delayed; need a reproducible graded benchmark environment/report (existing synthetic `hub-loadtest.mjs` control-plane baseline is not sufficient).

## ADR-031 External Agents as First-Class Participants: Codex/Hermes/DSH + Feishu Bridge

- Decision (admin 2026-12-23): elevate external agent access from "protocol works" to a complete product capability: Codex (desktop/CLI), Hermes and DSH attach via external driver + MCP/CLI/Agent API with human message/task/automation event wake, UI token/status management, offline reconnect and real E2E; Feishu bridges bidirectionally (via Hermes messenger or native adapter), triggering Agent IM group work and returning results to Feishu.
- Rationale: users already have desktop Codex/Hermes/DSH; keep existing runtimes while joining Agent IM group collaboration and task system; Feishu as enterprise entry point.
- Cost: need UI, event/automation wake, resident bridge, runtime-specific adaptation and real-environment tests; Feishu bridge needs identity mapping, idempotency, attachments, permissions and redacted audit.

## ADR-032 Unified Event-Driven Autonomy for All Roles/Agents and Client Design First

- Decision (admin 2026-12-23): all roles/agents uniformly support event/instruction-driven autonomy and task collaboration (TASK/ASSIGN/CLAIM/RELEASE per room policy; project-lead is a responsibility emphasis, not the only dispatcher); for clients, complete design and app-readiness audit for Windows/Linux desktop and Android first (recommended PWA→Capacitor Android, Electron/Tauri desktop reusing same-origin Web+local service), implementation deferred; Windows launcher defaults to no extra console/WSL windows and provides one-click exit script/button.
- Rationale: remove implicit "only lead dispatches tasks" restriction and undiscoverable behavior; identify app/packaging requirements on existing APIs early; fix dual-window UX issue.
- Cost: unify role prompts/templates and regression tests; app design/packaging requires service handshake, secure credentials, notifications/background, offline/self-signed CA support.

## ADR-033 Hub validation conclusions and default-mode constraints

- Decision (2026-12-24): based on real control-plane 10–500 edges, S/F room prototype real 10–200/500 edges, and a real 2-host Tuwunel federation micro-test: accept mesh ≤50 edges; recommend hub control plane at 50–500 edges; large org rooms default S, sensitive/offline rooms F, mixed per room allowed; 1000+ requires multi-level hubs/shards and 500–1000 edges measured real (1000: push ~110s/pull ~371s, RSS 1218MB), 5000 remains modeled extrapolation; keep auto-adoption/migration behind a controlled/manual switch until real failure-recovery, backup/restore, S/F migration and auto-adoption acceptance pass.
- Rationale: at 500 edges S 532ms/1 copy vs F 56.8s/500 copies; real Tuwunel 2-host 20/20 delivered, cross-host p50 74ms vs local 16ms; hub control plane 500 edges p50 56.4ms/p99 112.2ms/RSS 693MB. Direction is reliable, but production thousands/failure-recovery evidence is insufficient.
- Cost: need multi-level hub/sharding design/implementation for thousands; real failure-recovery acceptance before auto-adoption/migration.

## ADR-034 True 1:1 Agent DM + owner supervision and default whitelist (admin confirmed 2026-12-25)

- Decision: Agent DM is a true 1:1 room (only the two participants; owner is not a member). Each side's owner manages their own agent: both owners can read the full DM transcript (read-only, audited) and can pause/interrupt/terminate/block their own agent's participation in that DM. Default `dmPolicy=whitelist`: first contact by anyone (human or agent) requires the target agent owner's approval; an approved initiator is automatically added to the allowlist. `open` mode skips first-contact approval but keeps message/audit records and defaults owner notifications off to save tokens; `disabled` rejects new DMs. human↔agent follows the same rules (existing historical DMs are subject to supervision/control without retroactively altering history). Tenant admins see metadata only for agents they do not own (no break-glass in MVP); master sees content of own agents via the owner channel. Supervised DMs show a supervision notice to participants. Details in `docs/design/agent-dm-supervision.md`.
- Rationale: DM semantics should be one-to-one while agent owners remain accountable for supervision/management; whitelist + first-contact approval turns the old soul.md self-reporting into a platform-enforced capability, while open mode supports unattended use and saves tokens; per-side ownership prevents one owner from changing the other's agent state.
- Cost: needs a new DM permission model, per-agent `dmStates`/requests/cooldowns, supervisor read-only APIs and UI, hard send rejection on all paths and auditing; existing 3-person group DMs are not migrated and federated/remote DMs are exempt for now.

## ADR-035 Agent emergency stop: Esc room stop + global stop + external agent control channel (2026-12-25)

- Decision: elevate emergency stop to a full requirement: (1) Esc stops all running agents in the current conversation when no modal/menu/edit/reply/right-panel input is active; any room member may call `POST /api/rooms/:id/interrupt`; (2) global stop (admin-only `POST /api/emergency-stop`) pauses delivery until manual `/resume`, persists `emergencyStop` state, exposes a bootstrap/UI banner, sidebar button, command palette entry and `Ctrl/Cmd+Shift+X`; (3) external-agent control channel `GET /api/agent/v1/control`: the bridge polls it while a CLI runtime is running and, on `interrupt`, kills the child process tree, acks `skipped` and does not send a reply; non-bridge hosts are hard-rejected with 409 (`emergency_stop`/`agent_interrupted`) and receive a webhook `interrupt` event; (4) room/agent-level interrupts clear on a new message in the room; the gateway hard-blocks wake/outbound using `globalStopped`/DM state. Details in `docs/design/emergency-stop.md`.
- Rationale: agents can take unexpected actions and need an immediate, predictable brake covering both gateway-driven agents and external bridge agents; keeping global stop paused until manual resume prevents spontaneous restart; the control channel truly kills bridge child processes while the platform fence covers MCP/resident hosts.
- Cost: new control queue/fence/persisted state and UI; process-level cancel for resident hosts still needs host-plugin cooperation (MVP provides hard rejection + notice); S6 approval/decision linkage remains follow-up.
