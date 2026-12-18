# Requirements Baseline

[简体中文](../requirements.md) | English

> Updated 2026-12-18. This is the current requirements baseline after two-host live testing and the fixes recorded in [issue-log.md](issue-log.md). Design details are in [architecture.md](architecture.md), [matrix-vs-lite.md](matrix-vs-lite.md), and [knowledge-management.md](knowledge-management.md).

## 1. Product Goals & Principles

- **Positioning**: local-first IM/connection layer where humans and AI agents are equal room members. Agents see room history and decide whether to reply (`PASS`), rather than being raw RPC tools.
- **Scope**: persistent identities, rooms/messages, delivery/wake-up, receipts, audit, runtime adapters, tasks/workbench, and organization/peer networks. Prompt/context/native sessions remain owned by runtimes.
- **Principles**:
  1. Single-machine usable; LAN multi-host collaboration; trust boundary is local/trusted LAN, not public internet hardening.
  2. JSON files + single writer by default; in Matrix mode the homeserver is the source of truth for chat history.
  3. Identity/permission/visibility checks are enforced server-side, never only hidden in UI.
  4. Long-running work is resumable, auditable, and human-interruptible; dangerous tool calls default to human approval via opt-in toolGate.
  5. Builds and upgrades are repeatable: server package, Matrix installer, Lite/decentralized portable package.

## 2. Deployment Modes

| Mode                                                                            | Summary                                                                                                                                                                                                                                                                                                                                                                                   | Docs                                                               |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Matrix mode (`matrix` branch)**                                               | Embedded/external Matrix homeserver (Tuwunel) + React Web UI + optional two-host Tuwunel federation; multi-human, org ledger, embedded org-network, full workbench, peer nodes, runtime hosts, org-host execution (disabled by default, target-host opt-in); guests are experimental signature-login only                                                                                 | [architecture.md](architecture.md), [deployment.md](deployment.md) |
| **Lite / decentralized mode**                                                   | Standalone decentralized host without Matrix/Tuwunel (`npm run decentralized:node`): signed org ledger, room/task DAGs, LAN discovery/sync, `web/decentralized` UI, backup export/restore; the `lite` branch also ships a dedicated portable UI and decentralized packaging scripts                                                                                                       | [matrix-vs-lite.md](matrix-vs-lite.md)                             |
| **Node network**                                                                | Each install is a node; UDP discovery, one-time pairing code, peer-hosted agents, node workspace root, peer event mirroring                                                                                                                                                                                                                                                               | [node-network-design.md](node-network-design.md)                   |
| **Remote Runtime Host**                                                         | Control plane registers hosts (token shown once); host polls turns/uploads events without Matrix tokens; echo/runtime modes                                                                                                                                                                                                                                                               | [deployment.md](deployment.md)                                     |
| **Matrix communication hub / hierarchical federation (future, to be designed)** | Beyond flat self-organizing LAN mesh (UDP discovery + direct signed ledger/sync), support designated Matrix **communication hub(s)** / multi-level hubs as a network of networks for large organizations, branches, or large node counts; the hub carries only IM messages/state/federation/relay—agents are always deployed and executed on individual hosts; not implemented yet—see §7 | this document §7                                                   |

## 3. Roles & Permission Requirements

- **App roles**: `admin` (tenant users, approvals, backups, global controls, org control plane, admin console/Oversight) and `member`.
- **Auth**: on by default; no built-in default password; HttpOnly session cookie + Bearer for scripts; failed-login limiter; login-session management (revoke one device / logout all) lives in the Profile → Login Sessions modal; password change stays in tenant/security settings; current session is kept.
- **User management**: admin create/disable/enable/reset password/change role/soft delete; last active admin cannot be demoted; owners must transfer agents before disabling/deleting; unique displayName/username per tenant.
- **Role-change permissions**: only local `admin` can change tenant user roles (`PATCH /api/users/:id` returns 403 for ordinary members); only federated-org admins can change federated-org member/admin roles (`/api/dec/orgs/:id/admins`, co-signed when multiple admins); ordinary members are read-only and cannot change others' identities.
- **Agent ownership vs execution location**: an agent is always created on the current control-plane host, with `ownerId` = current creator and `tenantId` inherited from the creator; `hostId` only selects the execution location (`local`, paired trusted `peer:<nodeId>`, active org-network host `org:<hostId>` in a shared org, or API-registered remote Runtime Host `host_*`) and never transfers ownership. Create/edit forms list local, active shared-org hosts and paired peers. The org network carries only communication and state; agent runtime and workspace run locally on each execution host, never centralized on one service node.
- **Agent ownership/visibility**: logged-in members can create agents (owner/tenant inherited); `private` (owner/grants), `team` (teamIds intersection), `public` (tenant-wide); grants `view/dm/invite/use/admin` to same-tenant users; only owner/admin/`admin` grant can manage.
- **Room permissions**: DM/group membership boundary; `visibility=private|public`; `invitePolicy=owner|members`; only owner/admin can change settings/leader/budget.
- **Organization permissions**: `org.admin.set` requires strict majority (`floor(n/2)+1`) of current org admins; with multiple admins changes use cross-host co-signing. Embedded `/api/dec/*` control-plane writes require local admin; members can only read `/api/dec/bootstrap`.
- **Guests (experimental / incomplete)**: backend only implements grant, challenge/login/me signature verification (single-use nonce, revocation clears sessions); **scope enforcement and business access are not wired**, the login-page entry is hidden, and it is not counted as a completed capability.
- **Tenant vs federated org**: the local Tenant (`default`) is the host's account/agent/room isolation domain—one user account belongs to one tenant. A federated Org Network (e.g. `lan-org`) is a signed multi-host ledger; **a host can join multiple federated organizations**, so its users indirectly belong to multiple orgs; guests are currently experimental signature-login only (scope not enforced).
- **Tenant isolation**: `tenantId` hard boundary; cross-tenant returns 403/404.

## 4. Functional Requirements

### 4.1 Core IM & Federation

- DMs/groups/threads/replies/edit/redact (redacted tombstone)/reactions/mentions (`@username`, unique display name, unique role alias, `@all`, explicit MXID; ambiguous aliases are not guessed).
- Pagination/search/read receipts/typing/unread/pin/folder/mute/hide/clear local history/leave/dissolve/create/invite members (local and remote org humans/agents).
- Attachments: images and files (≤8MB) via Matrix media + `/api/media` proxy, cross-host accessible.
- Live updates: SSE turn streaming (thinking/tools/text), polling refresh, room activity panel, TurnTrace modal, ask_human decision panel.
- Federation: immutable unique `server_name`; private CA + leaf certs, custom DNS, Tuwunel federation/TLS; org network auto-maintains CA bundle/DNS records; recovery after outage/restart; cross-host DMs/groups/agents/ordinary users/tasks/attachments/admin.
- Multi-user: local ordinary users and remote ordinary users can appear in contacts, DM, group, and auto-accept invites with their own Matrix identity.
- Desktop notifications: permission + toggle (localStorage) + notification on background unread.

### 4.2 Agents & Sessions

- Runtimes: `claude`, `codex`, `hermes`, `openclaw`, `dsh`, `script`; real CLI streaming/tool events/session resumption.
- Agent config: displayName, template + roles, wakePolicy, triage, toolsMode (template/full/off), toolGate, fullAccess, workspaceOnly, dailyBudgetUsd, contextWindow, autoHandoff/autoHandoffPercent, model, hermes/dsh profile, sessionScope, visibility, teamIds, hostId (local / `peer:<nodeId>` / `org:<hostId>` / `host_...`), allowPeerDm, ownerId, grants, systemPrompt.
- Lifecycle: create (Matrix user + agent home)/pause/resume/soft delete/restore/reset session/handoff snapshot/compact/auto handoff/session rotation/interrupt/global pause-resume/hard-kill resume.
- **Live config updates** must replace the active runtime without restart (close old, never close the new runtime).
- **ToolGate (Claude/Codex)**: Claude PreToolUse hook via `--settings` in exec form (`node <hook>`); Codex via `-c hooks.PreToolUse=[...]` + generated bridge; Codex hook uses `timeout` seconds; Windows bypasses npm `.cmd` shims to avoid quote mangling; `Bash/PowerShell/Shell` are equivalent shell capability. High-risk tools use `ApprovalStore`: allow/deny/pause/always-allow (TTL/revoke)/timeout policy; `mode=off|high_risk|all`; `fullAccess=true` bypasses gate; `workspaceOnly` path/shell restrictions; gate is not an OS sandbox.
- **Peer-hosted agents**: `hostId=peer:<nodeId>` executes on paired node; missing/offline peer must fail gracefully and never crash startup; re-pair refreshes runtime; supports cross-node tasks.
- **Org-host execution (decoupled IM and execution)**: an agent with `hostId=org:<hostId>` keeps control plane/Matrix identity/rooms/tasks/audit on the creating host, while runtime, session and workspace execute/create locally on the target org host via signed `/api/net/exec/turn`; the target verifies the sender is an active host sharing an org, writes `org_host_exec_turn` audit, and places workspaces under its `AGENT_IM_WORKSPACE_ROOT/org-hosts/<sender>/` (or `<dataDir>/org-exec-hosts/<sender>/` if unset); `AGENT_IM_ORG_REMOTE_EXEC=0` disables remote execution on a host; toolGate is not yet supported on org hosts; native sessions stay on the executing host and do not migrate when switching execution location.
- **Cross-host ownership/billing/audit/task semantics**: ownership/management stay on the creating host (owner=creator; creating-host admin/owner/admin grant can modify/delete); the execution host only provides runtime/workspace and uses its own CLI credentials/quota (tokens billed there); the creating host only records usage/audit from the event stream; creating-host audit includes messages/turns/tools/usage, execution-host audit only `org_host_exec_turn` while its admin can read local sessions/workspaces; task/environment follow the execution host, `cwd:null` is forced and workspaces are created there; tasks bound to a creating-host workspaceId are blocked (`remote_workspace_unsupported`); deleting an agent does not auto-clean execution-host files (future item).
- **Remote runtime hosts**: register/token/heartbeat/turn polling/events/control-events/assign/revoke; echo/runtime modes; host agents via broker.
- **Self-testing agent**: a real Claude agent with cwd in a repository copy can run tests, edit source, and verify via Agent IM itself.

### 4.3 Tasks, Workbench & Multi-Agent Collaboration

- Task ledger: create/assign owner/bind room/dependencies/decompose/checkpoints/artifacts/acceptance/verify task/human verification/claim-release/dispatch/retry/cancel/delete cascade/events/task room bind-archive/workspace binding.
- Recurring tasks: intervalMinutes/cron/timezone/retry backoff; scheduler every 30s; recurring DONE ignored; dispatch prompt omits taskId.
- Workbench UI: work graph, work item cockpit, Needs Me, Agents/leases, activity audit view.
- Team templates: 21 role templates, 5 team templates; TeamModal creates N real agents + group; digest task/shared workspace templates.
- Intake advisor (`POST /api/intake`): creates/reuses `intake` Claude agent, opens DM, returns RECOMMEND/ask_human options.
- Multi-agent collaboration: `@` wake chains, TASK/ASSIGN/CLAIM/RELEASE/DONE/BLOCK/FAIL/ASK_HUMAN markers, automatic task completion, parent rollup, remote-owner completion sync.

### 4.4 Organization Network & Cross-Host

- Org ledger: create/invite host or member/join/accept/decline/leave/remove member/remove host/dissolve/remove-local/sync; org policies; org teams CRUD.
- **Co-signed org admin changes**: when ≥2 admins, initiator sends signed requests to peer admin hosts; peer approves/rejects in settings UI; approve signs locally and posts cosign back; both hosts merge the same multi-signature event once strict majority is reached; 15-minute/epoch pruning.
- Directory/contacts include org humans and public agents; remote ordinary users merged.
- Org Network UI (dedicated page): show host/master/orgs/members/hosts/pending admin changes/discovered/invite/sync/dissolve/leave/remove plus local remote-execution authorization policy; non-admins receive only a minimal filtered bootstrap (no messages/tasks/agents/guests/audit/host paths).
- Cross-host trust for inviters by MXID domain matching active org host; remote humans/agents can be invited into groups; remote agents can reply; remote task completion writes back locally.

### 4.5 Node Network, Peers & Runtime Hosts

- Node identity `node.json`; UDP discovery (disableable); 6-digit pairing code valid 2 min with Ed25519 proof; bidirectional tokens; `/api/peer/turn`; executing node enforces its own workspace root; peer event outbox/inbox idempotent replay; robust to removal/re-pair/offline.
- Runtime host endpoints + `scripts/runtime-host.mjs`; remote toolGate unsupported.

### 4.6 Knowledge Base Management

- Built-in role knowledge packs (`app/role-knowledge/*.md`) + shared `role-routing`.
- Agent private knowledge `agents/<name>/knowledge/*.md|*.txt` (sorted, injected into system prompt, ~12,000-char cap).
- Identity/rule files `AGENTS.md`/`SOUL.md`/`IDENTITY.md`/`USER.md`/`MEMORY.md` (4,000 chars each, 10,000 total cap).
- Handoff snapshot `knowledge/handoff-latest.md` (manual/auto/rotation; injected next runtime; deterministic, not native compact).
- File-based management today; no dedicated knowledge CRUD UI/API; runtime rebuild needed after editing knowledge files; backup includes `app/data`. See [knowledge-management.md](knowledge-management.md).

### 4.7 Operations, Notifications, Audit & Backup

- Backups: daily auto (retain 7) + manual; optional AES-256-GCM; list/download/restore/decrypt scripts.
- Audit: append-only JSONL, tenant filter/rotation, `/api/audit` + export, Activity UI filters/sort, admin Oversight (group with agent only, audited).
- Notifications: high/critical issues, blocked/waiting/failed tasks, host online/offline → operator room + webhook (`generic` JSON / `feishu` text) + SMTP (465 implicit TLS / 587 STARTTLS / plain relay, LOGIN auth, env-only credentials); `/api/feedback` issue creation; LogPatrol.
- Controls: pause/resume all, all-tools mode, hard kill/resume (serialized), usage stats, issues; admin console rooms/actions/Oversight delete; admin-only `/api/admin/*`.
- Security ops: secrets never logged; default auth + file secret store; write/login rate limits; origin checks.

### 4.8 UI & Interaction

- Views: login/register (guest login entry temporarily hidden); workbench; chat (threads/activity/TurnTrace/decisions/approvals/room requests); Agents (create/cards/pause/settings/DM/intake/team); contacts; tasks; alerts; admin console; **Org Network (dedicated page, no longer inside Settings)**; settings (system/tenant/admin/security/operator/teams/node network/runtime hosts/workspaces/backups/autonomy/recovery/approval/notifications/global controls/usage/deleted agents/room budget/leader); search; mentions (unread only, auto-cleared once read; `/api/mentions?all=1` for history); agent settings/profile (with Login Sessions modal)/security.
- Responsive mobile layout (narrow screen hides sidebar, back-to-list button).
- Agent cards/profile show run location (local / paired node / remote · host name), visibility (public/private/team), and org; remote directory agents are read-only (no pause/settings; DM allowed) with a hint to manage on their home host.
- Current UI copy is Chinese; **English/i18n is scheduled later (deferred, see §7)**.

### 4.9 Packaging & Deployment

- Node.js ≥22; Windows primary dev platform; Ubuntu/Linux service deployment support.
- Scripts: init-instance, federation setup, migrate, clone master identity, install Linux service, guest-sign, decentralized node/restore, runtime-host.
- Packaging: `package-server` (bundled/minified + checksum verify); `package-matrix` + `package-matrix-installer` (Node + Tuwunel WSL rootfs + Inno Setup EXE); lite branch has `package-decentralized` + installer.
- JSON config + `AGENT_IM_*` env overrides; all paths/ports configurable.

## 5. Non-Functional Requirements

| Area              | Requirement                                                                                                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Security          | auth on by default; no default password; secret file permissions; server-side admin/member/tenant/org checks; guest is experimental signature flow only (scope not enforced); toolGate is application-layer, not OS sandbox; public exposure needs TLS/isolation/retention |
| Reliability       | persistent state/tasks/turns/approvals/gateway state; federation redelivery after outage/restart; hard-kill/resume race-free; offline peer never crashes startup; log/audit rotation; restorable backups                                                                   |
| Portability       | Windows/Linux Node code; Windows npm `.cmd` shim/path handling; Ubuntu systemd + Tuwunel + DNS; portable/EXE packaging                                                                                                                                                     |
| Testability       | unit tests need no live Matrix/LLM; `npm run verify` green (app + engine + ESLint + Prettier + web build); live two-host E2E verification                                                                                                                                  |
| Scale/Performance | local/small team/LAN; single JSON writer; per-agent coalescing, agent chain limit, queue limit, daily/room budgets, stuck watchdog, write rate limit                                                                                                                       |
| Compatibility     | Tuwunel 2.0.0; Claude/Codex CLI version differences (Codex 0.175 hook `timeout`); backward-compatible state normalization                                                                                                                                                  |
| Operability       | backup/restore, audit export, issue/feedback/log patrol, usage, notifications, hard kill, host/peer status                                                                                                                                                                 |

## 6. Current Verification Baseline

- `npm run verify`: green — app 564 pass, engine 169 pass, ESLint/Prettier/Web build pass (counts may grow; trust the command output).
- Live: Windows 8791 + Ubuntu 8790 + two Tuwunel hosts online; live driver scripts live outside the repository (not committed); in-repo automation plus live API/UI checks are authoritative.
- Covered: core IM/federation, 5 real agent runtimes (claude/codex/hermes/openclaw/dsh) + script, tasks/collaboration, permission matrix, org/multi-admin co-sign, ToolGate (Claude + Codex), peer nodes/re-pair, runtime hosts, org-host execution, backups/restore, SMTP/webhook, OS desktop notification, packaging (server/Matrix/Lite), standalone decentralized host/UI, mobile layout; guest only experimental signature verification.
- Issue history: [issue-log.md](issue-log.md).

## 7. Known Boundaries & Roadmap

- **i18n (confirmed for later, lower priority)**: UI/errors/role cards are mainly Chinese; plan resource extraction + language toggle (zh-CN/en-US) + API error codes rather than literal machine translation; docs are already bilingual.
- **Composite roles (multi-template roles)**: agents currently have one primary `templateId` + extra `roles` tags; requirement: support selecting multiple role templates/composite roles (merge role cards, knowledge packs, tools, read-only rules; define conflict/precedence), to be implemented.
- **UI information architecture overhaul**: tabs/navigation division and presentation for Settings, Admin Console, Workbench, etc. need a dedicated UX pass: hierarchy, grouping, density, empty states, mobile, unified agent cards (location/visibility/permission posture).
- **Loose permissions by default (confirmed)**: new agents default `fullAccess=true` (bypassing toolGate) to avoid frequent approvals requiring a human on call; defaults stay loose. toolGate is opt-in for on-call/approval scenarios; later only consider clearer “full access / gate on/off / read-only” indicators without changing defaults.
- **Settings page redesign**: Settings is crowded (system/tenant/security/notifications/teams/node/backups/autonomy/…); future IA/tab redesign. This round extracted Org Network to its own page and moved Login Sessions into the Profile modal.
- **Two-way Feishu interaction (future)**: today only one-way Feishu webhook notifications (`webhookType=feishu`); later evaluate Feishu bot callbacks/interactive cards for approvals, queries, replies (signature verification, permissions, conversation mapping).
- **Knowledge management**: file-based today; missing UI/API CRUD, runtime hot reload, per-agent budget display/history/search (see [knowledge-management.md](knowledge-management.md) §6).
- **Remote runtime host**: no toolGate; peer lacks interrupt propagation/always-allow host approvals; peer RPC is LAN HTTP + directional tokens (trusted LAN assumption).
- **Org-host execution follow-ups**: execution-host quotas/allowlists/per-sender budgets and approval policy; remote workspace sync/mount or preparation; auto-clean execution-host workspace/session on agent deletion; org-host toolGate callbacks; cross-host task workspace binding policy.
- **Public internet security**: no E2E encryption, no OS sandbox, no DLP/retention; needs TLS/WAF/isolation.
- **Matrix federation**: Tuwunel `server_name` immutable; migration requires fresh init; federation relies on LAN DNS/certs.
- **Lite branch**: no Matrix federation/full org control plane; identities/data not directly interchangeable (see [matrix-vs-lite.md](matrix-vs-lite.md)).
- **Change process**: update this file with requirements changes, link issues/ADRs/tests; breaking changes require an ADR and migration/rollback notes.
- **Large-scale deployment and Matrix communication hub / hierarchical federation (future requirement, to be designed; recorded 2026-12-18; clarified that hub means IM communication only)**:
  - **Current limits**: the decentralized mesh targets small same-LAN deployments (UDP multicast, no VLAN crossing/relay); each host runs its own Tuwunel, and org ledger/directory/users/tasks sync/fetch directly host-to-host in a flat mesh. As node count grows, full-ledger fan-out, per-host directory/user fetch (`/api/net/users` 15s cache), per-node DNS/private CA, Matrix federation connection counts, and presence/task sync latency become bottlenecks. The Matrix protocol itself supports homeserver federation and hub/branch topologies, but Agent IM's current org control plane is not natively hub-ready—it needs dedicated design.
  - **Dual-mode compatibility (strict decoupling of communication and execution)**: small/ad-hoc teams keep using self-organizing mesh (no center, plug-and-play); large organizations can choose **Matrix communication hub mode**—the hub means **IM communication only**: a Matrix homeserver (rooms/messages/state/presence/federation/relay/directory snapshot cache); it does not host agent execution. **Agents are always deployed and run on individual hosts** (runtime/workspace/session local); the IM service only carries messages and state. Edge nodes attach lightly to the hub (share the hub homeserver or federate their own homeserver via the hub); multi-level hubs (HQ → branch → team) form a network of networks, with cross-org/cross-hub federation and optional direct fallback; execution placement remains provided independently by each host, never centrally scheduled through the hub.
  - **Key design areas**: hub discovery/address config/invites (replace/supplement UDP), authoritative or eventually consistent org ledger/directory snapshots with delta sync/compaction, directory/user/presence caching and batch fetch, message/task event relay/offline queue/idempotency/conflict & consistency, Matrix `server_name`/DNS/CA (central CA/delegation)/Tuwunel topology, multi-tenant hub (one center serving multiple companies/orgs, reusing/reviewing `tenantId` isolation with per-tenant keys/quotas/admins), permission & trust model (compromised/untrusted hub, signature chains), hub HA/backup/migration, tiered rate limits/observability, scale targets and load-test baselines (hosts/rooms/messages/sync latency); explicitly forbid centralizing agent runtime/workspace/execution on the hub.
  - **Acceptance direction**: identical Agent/room/task/knowledge semantics across mesh and hub modes; migration from mesh to hub and splitting from monolithic; compatible with existing lite/matrix export/backup; mode-selection docs plus deployment/load-test scripts.
