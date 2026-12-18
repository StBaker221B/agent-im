# Decentralized Personal-Host Organization Network Design

[简体中文](../decentralized-org-design.md) | English

> **Historical design/planning document (some status statements are outdated).** Current implementation status and known limits are authoritative in [requirements.md](requirements.md), [issue-log.md](issue-log.md), and [decisions.md](decisions.md). As of 2026-12-18: the matrix branch has org ledger, LAN discovery, invite/join, org/host management (dedicated Org Network page), Matrix public agent directory publishing, contacts, and cross-host Matrix room federation (M2 done); **Guest keeps experimental signature-login verification only (scope not wired, login entry hidden)**; org-host remote execution is disabled by default and requires target-host authorization; snapshot sync is filtered by shared orgs and room membership on sender and receiver sides.

## 1. Goals and Boundaries

**Scenario**

- Every employee computer installs Agent IM (one installation = one host).
- Some hosts are dedicated agent compute nodes and also install Agent IM.
- Hosts discover, pair and join the company organization (tenant) on the same LAN.
- Tasks, messages and organization relations flow inside the company network without a central server.
- Agents have `private / team / public` visibility; different tenants are isolated by default.

**V1 scope**

- Same-L2 LAN discovery only (UDP multicast); no cross-VLAN, no relay. Public/cross-subnet deployment is designed later.
- Organization ledger, directory, room events and task events are stored locally and synced with signatures on member hosts.
- No anonymous guests; guest design is documented but implementation comes later.
- The existing Matrix single-control-plane mode stays as legacy.

## 2. Roles and Identity Model

| Concept       | Definition                                                                                | ID prefix   |
| ------------- | ----------------------------------------------------------------------------------------- | ----------- |
| Host          | One Agent IM installation: host key, data dir, runtime, workspace, audit                  | `host_`     |
| Master        | Human identity that owns/controls a host; may own multiple hosts                          | `user_`     |
| User / Member | A human identity's membership in a tenant                                                 | `user_`     |
| Guest         | A non-master human accessing another host's resources; authenticated, authorized, audited | `user_`     |
| Tenant Admin  | Organization management role inside a tenant; cannot control host-local data              | role record |
| Agent         | Agent belonging to a home host; has owner, runtime, workspace, access policy              | `agent_`    |

- Master is not a machine-local admin role. A single-person host logs in as master; local admin/member distinction is removed.
- Human identity keys (`user_`) are separate from host keys (`host_`): `hostCert` binds `hostId`, `hostPublicKey`, `masterId`, endpoint, name, issuedAt and is signed by the master key.
- One master can bind multiple hosts via `org.host.bind`; old hosts can be revoked.
- Browser access: opening host A's Web UI from a browser on machine B is a session on host A as A's master; logging into host B's UI with A's identity is a guest session on B (requires B master's authorization; master private key stays on A's devices).

## 3. LAN Discovery, Join and Pairing Verification

- Hosts use the existing `engine/src/node-discovery.mjs` UDP multicast beacon (default `239.255.42.99:47890`) with public metadata only (`hostId`, name, endpoint, version, fingerprint). No member/agent/room/private data.
- Discovery is not trust; joining requires a signed invite and pairing proof.
- Org creation: founder signs `org.genesis` (name, founder, initial admins, policy); `orgId = genesis.id`; the creator host binds itself with `org.host.bind`. The founder is the initial admin.
- Invite: admin signs `org.invite` (invitee identity, expiry, optional `codeHash = sha256("agentim-invite-v1\n" + orgId + "\n" + inviteeId + "\n" + code)`).
- Join path:
  1. New master calls `POST /api/net/join` on the inviter with `orgId`, `inviteId`, code, invitee public identity and host info.
  2. Inviter checks invite exists/unused/not expired/invitee matches/code hash matches and returns the org ledger snapshot.
  3. New host reduces the ledger, creates `org.member.join` signed by the master (including host info and master-signed `hostCert`), posts it to `/api/net/orgs/:orgId/events`.
  4. Any member host verifies and replicates the event; `reduceOrg` marks member/host active and invite used.
  5. New host gets the full ledger and host endpoints; it discovers/connects to peers and starts auto-sync.
  6. Joining the org means joining the org messaging network: rooms, directory, public agents and task dispatch become available.

## 4. Tenant Organization Ledger

- Every member host stores the full event set and reduces it locally; no authority host is required; any member can serve the ledger to new/offline hosts.
- Events: `v`, `orgId`, `type`, `actor`, `epoch`, `lamport`, `parents[]`, `ts`, `data`, `id` (canonical JSON SHA-256), `sig` (Ed25519).
- Types: `org.genesis`, `org.invite`, `org.member.join/leave/remove`, `org.host.bind/remove`, `org.admin.set` (multi-sig epoch certificate), `org.team.*`, `org.policy.update`.
- Ordinary admin events need one active admin signature at the current epoch. `org.admin.set` requires a strict majority (`floor(n/2)+1`) of current admins as a multi-sig certificate targeting `epoch+1`; targets must be active members; at least one admin must remain.
- Concurrent events are reduced in DAG topological order with deterministic `(lamport, ts, id)` tie-break; invalid/expired/unauthorized events are rejected; events with missing parents stay pending.
- No super-weight host: the ledger is replicated on every member host; admins are human identities, not machines; host offline only affects its local users/agents.
- Known limitation: data already synced to removed members cannot be physically erased remotely; room key rotation/E2EE can improve this later.

## 5. Directory and Public Agents

- Each host publishes a host-key-signed snapshot (`orgId`, `hostId`, `masterId`, endpoint, `seq`, `updatedAt`, agent cards).
- Only `public`/`team` agents are serialized; `private` agents never enter the snapshot.
- Visibility is tenant-scoped (`private` / `team` / `public`); different tenants are isolated.
- Access policy: `callers` (`tenant` default / `team` / `allowlist`), `approval` (`none` default for public / `first` / `always`), `rateLimitPerMinute`, `concurrency` (reserved).
- Receivers verify signature, active host in org state, and newer `seq/updatedAt`; stale/forged snapshots are ignored.

## 6. Decentralized Rooms

- A room is a member set plus a signed causal event DAG stored in full on every member host. There is no primary/replica host concept.
- `roomId = genesis.id`; genesis is signed by the creator and includes owner, initial human/agent members (with public keys and homeHost), tenantId and settings.
- Events: `room.member.invite/join/leave/remove`, `room.owner.transfer`, `room.settings.update`, `room.message.send/edit/redact`, `room.reaction`, `room.receipt`, `room.dissolve`.
- Existing room features map to events: DM/group, thread/reply/mention/taskId/artifacts, edit/redact, reactions, delivery/read/processed receipts, settings/leader/pause/invitePolicy, membership changes, owner transfer, dissolve tombstone. Media currently stores artifact metadata; content-addressed blob replication is V4.
- Sync and offline: member hosts exchange/push events over HTTP; events created while a peer is offline remain on the sender/member hosts; peers catch up from any online member when connected. Without relays, delivery waits until hosts can connect.
- A host stores a room only when its master or one of its agents (`homeHost`) is a genesis member, invitee or joined member; non-member hosts do not store the room.

## 7. Task Ledger and Liquid-Organization DAG

- Task events are signed by the task's authority host. Authority starts at the creator host and moves to the assigned agent's home host (`task.assigned`); `task.authority.transfer` is also supported. Stale authority events are rejected.
- Event types: `task.created`, `task.decomposed`, `task.updated`, `task.assigned`, `task.authority.transfer`, `task.claimed`, `task.renewed`, `task.released`, `task.status`, `task.completed`, `task.cancelled`, `task.verified`.
- Preserves liquid-organization semantics: `parentId` tree + `dependsOn` DAG, max depth 8, max 20 children per decomposition, kinds `task/group/verify`, statuses `pending/active/awaiting/blocked/failed/done/cancelled`, eligibility (pending, no blocking active claim, deps done, children done, parent not terminal, claimable kind, bound room), claim lease + `claimEpoch`, acceptance artifacts, workspace mode tightening, decomposition/verification.
- Cross-host execution: A creates/decomposes → assigns to agent on C (`task.assigned`, authority moves to C) → C's worker claims/renews/executes/completes → events replicate back to A and other members. If C is offline its tasks stay pending/active and no other host may write them.

## 8. Agent Execution and Public Policy

- `DecentralizedHost.registerAgent` registers a local `agent_` identity with owner, org, runtime/script/CLI, model, systemPrompt, visibility, teams and access policy.
- `processAgents()`:
  - scans rooms where local agents are active members for new messages mentioning them (`mentions`, `@name`, or DM);
  - checks caller is an active org member and passes the agent's `access` policy;
  - runs through existing runtime adapters (`scripts/host-adapters.mjs` `createLocalRuntime`: claude/codex/hermes/openclaw/dsh/script) using the host workspaceRoot `<root>/agents/<name>/`;
  - posts the reply as a room message signed by the agent identity; handles pending tasks assigned to the local agent (claim → run → complete with artifacts when required).
- Dedicated public agent nodes can configure `access.approval="none"`, `fullAccess=true`, `toolGate=false` for unattended tenant calls. `first/always` are intentionally not auto-executed until an approval UI exists. Existing agent settings remain configurable.

## 9. Host Sovereignty vs Tenant Admin

- Master controls local keys, runtime, workspace, local agents, access policy, audit/usage, which tenants to join, local guest grants and retention.
- Tenant admin controls members, invites, teams, roles, admin quorum and org policy; it cannot directly read/write other hosts' files/audit/keys or edit their agent configs.
- Raw local audit/usage is not force-synced; org-level reports can later be signed aggregates authorized by the host master.

## 10. Guest (Designed, Implementation Deferred)

- Guests are authenticated human identities (`user_`), never anonymous; accessing B's UI as A is a guest session on B.
- B's master grants scope (time, rooms, public agents, quotas), records it in B's local audit and may revoke it.
- Recommended authentication: A signs B's nonce with the master key on A's device; B verifies the public key from the directory and issues a short-lived guest session. The master private key never leaves A's devices.
- A guest is not B's admin/master; tenant admin powers stay attached to A's human identity and only affect tenant ledger operations.

## 11. Storage, API and Sync Protocol

- Local `<dataDir>/decentralized/`: `master.json`, `host.json` (identity keys; production must encrypt/protect them), `state.json` (org/room/task events, directory snapshots, agents, handled messages, peers).
- HTTP API: `GET /api/net/info`, `POST /api/net/join`, `GET/POST /api/net/orgs/:orgId/events`, `GET /api/net/snapshot`, `POST /api/net/sync`.
- Auto-sync: `startSyncLoop` periodically syncs with peer endpoints, active org host endpoints and discovered peers; `syncNow` runs it manually.
- Launcher: `npm run decentralized:node` (`scripts/decentralized-node.mjs`) configured through `AGENT_IM_DATA_DIR`, `AGENT_IM_PORT`, `AGENT_IM_BIND`, `AGENT_IM_NODE_ENDPOINT`, `AGENT_IM_NODE_NAME`, `AGENT_IM_WORKSPACE_ROOT`, `AGENT_IM_SYNC_MS`, `AGENT_IM_DISCOVERY`; the same entry serves the decentralized Web UI in `web/decentralized/` (orgs, rooms, tasks, agents, approvals, guests, audit/backup). Supports HTTPS via `AGENT_IM_TLS_KEY`/`AGENT_IM_TLS_CERT` and at-rest AES-256-GCM encryption of master/host/agent private keys via `AGENT_IM_KEY_PASSPHRASE`. `scripts/decentralized-restore.mjs --backup <file> --data-dir <dir> [--identities]` restores/migrates backups.
- Product API (`/api/dec/*`): `bootstrap`, `sync`, `orgs` (create/join/invite/teams/policy/remove member or host), `directory`, `agents` (register/update/remove), `rooms` (create/members/settings/messages/edit/redact/reactions/receipts/dissolve), `rooms/:id/tasks` (create/decompose/assign/claim/renew/release/status/complete/cancel/verify/transfer-authority), `approvals` (list/decide), `blobs` (upload/download), `guests` (grant/revoke/challenge/login/session), `audit` (events/signed summary), `export`/`import`. The legacy Matrix control plane remains reachable through `npm start`; the two modes are independent.
- Security: per-address HTTP rate limiting (1200 requests/minute window), 4MB request-body cap, optional encrypted identities/agents at rest, signed host sync requests and org-scoped filtering described above.
- Security boundary:
  - every event is Ed25519-signed and verified during reduction;
  - `/api/net/sync` and `/api/net/snapshot` require a signed request from an active org host (`X-AgentIM-Host/Ts/Sig`) with timestamp-window and body-digest checks; non-members/forged signatures get 401/403;
  - snapshot exchange is filtered by shared orgs: only org/room/task/directory data for orgs where the sender host is active in the local ledger is exchanged;
  - optional HTTPS (TLS), encrypted private keys at rest (AES-256-GCM+scrypt), per-address HTTP rate limiting and request-body caps are implemented; public deployment is a separate design.

## 12. Feasibility Validation

`app/test/decentralized-core.test.mjs`, `app/test/decentralized-network.test.mjs` and `app/test/decentralized-product.test.mjs` cover signed events/multi-sig/tamper detection; org genesis/invite with code hash/join/multi-host/admin quorum/rejections; room lifecycle, out-of-order pending events, invite/join/remove/dissolve; task DAG decomposition/claims/cross-host authority/verification; directory visibility; real HTTP multi-host flows; persistence across restart; auto-sync loop; UDP LAN discovery; public agent worker replies and cross-host task execution; product API/UI static serving; approvals (none/first/always + denial); rate limiting; blob replication; guest challenge login/revocation; signed audit summary; backup export/import; private-key encryption at rest.

Multi-admin `org.admin.set` changes are co-signed across peer admin hosts (`app/test/org-admin-cosign.test.mjs`): a local admin proposal is delivered over signed host requests (`/api/net/orgs/:id/admin-change/{request,cosign,reject}`), the peer admin approves or rejects it from the Org Network page, and signatures are combined into the strict-majority ledger event on both hosts.

## 13. Version Roadmap

| Version | Scope                                                                                                                                                                                                                                                        | Status                                                                                                                          |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| V0      | Design doc, core protocol libraries, feasibility tests                                                                                                                                                                                                       | Done on this branch                                                                                                             |
| V1      | Identity/org ledger/invite-join/directory/HTTP sync (signed host requests + org scoping)/LAN discovery/persistence/host API                                                                                                                                  | Core done + tested                                                                                                              |
| V2      | Full room DAG adaptation + local agent worker (script/CLI runtimes) + task/liquid-org DAG                                                                                                                                                                    | Core done + tested                                                                                                              |
| V3      | Decentralized mode entry: `npm run decentralized:node` serves host + UI, `/api/dec/*` product API, org/rooms/tasks/agents/approvals/guests/audit backup screens, backup export/import + restore script, legacy Matrix coexistence                            | Done                                                                                                                            |
| V4      | Public agent approvals (none/first/always)/rate limits, concurrency config field (saved only, not enforced), attachment blob replication, signed audit summaries, authenticated guest challenge/login only (scope not wired), backup/restore/migration tools | Partial: concurrency enforcement/guest scope/online private-key export were adjusted per 2026-12-18 review or remain follow-ups |
| V5      | Security hardening: optional HTTPS (TLS), encrypted private keys at rest (AES-256-GCM+scrypt), HTTP rate limiting, signed host sync requests + org scoping; key rotation via new host bind + old host removal workflow; public deployment strategy separate  | Done                                                                                                                            |

The large change remains uncommitted and unpushed in the `feat/decentralized-org` worktree.

## 14. Pending Requirements

### Workspace Root Change and Migration (designed, implementation deferred)

- Host-level `workspaceRoot` is configurable in Settings and persisted; default is `<dataDir>/decentralized`.
- Safe default: existing agents record their own workspace root when created/first used; changing host default root only affects newly created agents/tasks, leaving existing agents' cwd/context/files intact.
- Explicit "migrate workspaces" flow (deferred): requires no active turns/leases; write handoff summaries first; copy/move old agents/tasks directories with verification; update recorded roots; reset native sessions of migrated agents (context cannot be guaranteed across cwd changes in Claude/Hermes/etc.); keep old-directory backup and support rollback.
- Local draft UI/API changes exist in the working tree and should be adjusted to this safe design after confirmation.

## 15. Contacts Directory (Automatic Within a Tenant) and Deferred Teams

Within the same organization/tenant the contacts directory is derived automatically, with no manual friend requests:

- **Humans**: projected from active members in the organization ledger (displayName, username/name, member ID, hosts, admin flag); private data is excluded and tenants are isolated;
- **Agents**: projected from host-signed directory snapshots; only visible `public`/`team` agents appear, `private` agents are excluded;
- **Isolation**: grouped by organization; multi-org users see organization labels; users without an org see an empty state guiding them to create/join one;
- **Actions**: DM a member or agent directly (reuse/create a DM room whose events sync to member hosts); organization members also appear in the new-chat picker;
- **Sync**: membership follows the org ledger, agents follow directory snapshots; removed members / private agents disappear automatically;
- **Presence**: V1 shows hosts/endpoints; online presence via discovery/heartbeat is a later enhancement.

Implementation: `publicOrgState.members` includes `name`; `/api/bootstrap` returns `humans` and `orgs`; DM member resolution searches all joined orgs; new `ContactsView` with All/Members/Agents tabs, search and DM actions. Team/group UI is hidden in decentralized mode for V1 (organizations already provide the tenant boundary); backend event types remain reserved.

## 16. Matrix Mode Mapping (Full Adaptation)

Decentralization/self-organizing applies to the whole Agent IM; Matrix mode is not a legacy single-control-plane exception. It shares the decentralized control plane and uses Matrix/Tuwunel as the room/message transport:

- Shared signed organization ledger + host network (`DecentralizedHost`) embedded in the Matrix server; `/api/net/*` proxied with host signatures, `/api/dec/*` requires a Matrix login session;
- Matrix tenant organization V1 (`/api/org`, role update with last-admin guard) plus self-organizing org network UI (create org, LAN discovered hosts, invite/accept banner, org members/hosts, dissolve/leave/remove);
- Matrix public/team agents are mapped to directory cards and periodically published as signed directory snapshots for joined orgs; private agents are never published;
- Contacts view lists local tenant members and public/team agents; org members/hosts are listed in the Org Network page (cross-host Matrix DM/room federation is implemented);
- Bundled installer includes Node, Matrix server, web UI and minimal WSL2 Tuwunel rootfs;
- Tests: `app/test/matrix-org.test.mjs` plus the shared `decentralized-*.test.mjs` suites run on the Matrix branch.

M2+: Matrix room federation across hosts (server_name, LAN DNS/private CA/TLS, Tuwunel federation), org-member ↔ Matrix account federation mapping, remote agent/task execution, multi-org isolation and legacy migration.
