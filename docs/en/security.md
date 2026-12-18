# Security & Privacy Baseline

[简体中文](../security.md) | English

Agent IM is currently intended for **local single-machine or trusted intranet** deployments and is not a hardened public-internet product. This document lists assets, trust boundaries, implemented protections, the privacy baseline, and what is explicitly not protected or still incomplete.

## 1. Assets and Trust Boundaries

| Asset                           | Location                                                | Protection                                                                                          |
| ------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Matrix access token / passwords | `app/data/secrets.json` (or pre-migration `state.json`) | File permissions (0600/ACL), directory gitignored; not sent to clients, not written outside backups |
| App users and sessions          | `app/data/auth.json`                                    | Password hashes, session token hashes, HttpOnly cookie / Bearer                                     |
| Message and room content        | Matrix homeserver (loopback by default)                 | Matrix account permissions; no E2E encryption (readable server-side)                                |
| Audit logs                      | `app/data/audit.jsonl`                                  | Readable/exportable by admins only; filtered by tenant                                              |
| Approval/task/workspace data    | `app/data/*.json`, `workspaces/`                        | Single writer on the control plane; workspace path boundary checks                                  |
| Backups                         | `app/data/backups/`                                     | Optional AES-256-GCM encryption (`AGENT_IM_BACKUP_KEY`)                                             |

Trust boundaries:

- **Human users**: `admin` (manages users/reviews/backups/global pause within the tenant) and `member`.
- **Agents**: treated as external/semi-trusted by default; can execute tools and access workspaces; constrained by roles/tool modes/fullAccess/approvals.
- **Runtime hosts**: separate process/machine; only hold a host token to execute turns and never touch the Matrix token.
- **Model providers**: agent prompts/context are sent to the selected runtime/model provider; this is the data egress boundary.

## 2. Threats and Current Status

| #   | Threat                                           | Current Status                                                                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | Unauthorized API access                          | Auth on by default; only public entry points (health, auth config/me/login, registration when enabled, `/api/dec/guest/{challenge,login,me}`, etc.) skip session; other `/api/*` require session/role checks; Host/Origin restricted to loopback/5173, extendable with `AGENT_IM_ALLOWED_ORIGINS` |
| T2  | Credential/backup leakage                        | Secrets file permission protection; optional backup encryption; logs/audit never write tokens; no built-in default administrator password (first start requires one to be provided explicitly or created by init-instance)                                                                        |
| T3  | Session hijacking/CSRF/XSS                       | HttpOnly cookie, sessions support revocation/expiry (optional); write API rate limiting; `AGENT_IM_SECURE_COOKIES=1` for HTTPS reverse proxies                                                                                                                                                    |
| T4  | Cross-tenant/room data leakage                   | All visibility helpers are scoped by tenant; cross-tenant returns 403/404; SSE filtered per connection by visibility; admin read-only Oversight has separate auditing                                                                                                                             |
| T5  | Agent tool abuse/prompt injection                | Role tool policies + tool modes + approvals/tool gate (enforceable for Claude/Codex); **not a hard sandbox**                                                                                                                                                                                      |
| T6  | Malicious/compromised agent                      | Agents can only act through Matrix and the API; the control plane has owner/grants and auditing; however, processes on the same host have the same OS permissions, with no OS-level isolation                                                                                                     |
| T7  | Privilege escalation/unauthorized administration | admin/owner/grant checks; accounts bound to a human or owning agents cannot be directly disabled/deleted; cross-tenant rejected                                                                                                                                                                   |
| T8  | Cost/resource DoS                                | Daily budget `dailyBudgetUsd`, chain limits, queue depth, rule triage, write API rate limiting, login rate limiting                                                                                                                                                                               |
| T9  | Data egress/provider boundary                    | No automatic DLP; context sent to runtimes/models is left for the operator to assess; Matrix tokens are not handed to runtimes by default                                                                                                                                                         |
| T10 | Backup/migration/upgrade                         | Automatic backup on startup (24h), 7 copies retained, optional encryption; see [deployment.md](deployment.md) for the restore procedure                                                                                                                                                           |

## 3. Authentication, Tenants, and Visibility

- **Authentication**: enabled by default (`AGENT_IM_AUTH=disabled` is for local single-user experiments only). Browsers use an HttpOnly session cookie; scripts use `Authorization: Bearer <token>`. Login failures are rate-limited at 5/10 minutes; write APIs default to 120/minute/IP.
- **Users**: each logged-in user has a separate Matrix identity (MXID); app users are soft-deleted (`status=deleted`); Matrix accounts are retained due to Matrix API limitations, but their sessions are revoked and they leave rooms.
- **Tenants**: `tenantId` is a hard isolation boundary. `canSeeAgent` (tenant + admin/owner/visibility/grant), `canAccessRoom` (tenant + membership), `canManageAgent`, `canInviteAgent`; denied access writes an `access_deny` audit event.
- **Agent creation/ownership**: any logged-in user (including `member`) may create agents; `ownerId` is the creator and `tenantId` inherits the creator's tenant. `public` agents are visible to all same-tenant members and allow DM/invite/use; `private` agents are limited to the owner/grants; only the owner, an admin, or an `admin` grant can modify/delete them; cross-tenant access is denied.
- **Room visibility**: `public` / `team` / `private` directory rules; private chat content is excluded from general directory search; admin Oversight is limited to group rooms with agent members, and opening it writes an audit event.
- **Media**: the media proxy is currently admin-only (member-level room↔mxc mapping is incomplete).
- **Node network**: UDP discovery beacons do not establish trust; pairing requires an admin-generated one-time code + Ed25519 proof, and directional tokens are stored in `peers.json` after pairing. `/api/peer/*` only accepts paired nodes and forces `cwd` to resolve locally on the executing node; peer `toolGate` (claude/codex) calls back the control plane's `api/agent-tools/gate`, so its address must be reachable from paired peers; protect `node.json` (private key) and `peers.json` (tokens) together with `app/data`. Missing/offline peers use an unavailable runtime stub (startup never crashes); re-pairing refreshes runtimes and rotates tokens.
- **Org-host remote execution**: `/api/net/exec/turn|info` only accepts Ed25519-signed requests (`X-AgentIM-Host/Ts/Sig`, 10-minute window) from an active host sharing an org (`sharedOrgIds(sender)` non-empty); the executing host validates `agentConfig` and forces `cwd: null` (workspace resolved locally); `AGENT_IM_ORG_REMOTE_EXEC=0` disables it; each execution writes `org_host_exec_turn` audit; toolGate is rejected for now by the control plane. Org member hosts are trusted control-plane peers—do not admit untrusted hosts into an org.
- **Organization control plane (embedded `/api/dec/*`)**: except guest challenge/login/me, requires a local admin session; ordinary members may only GET `/api/dec/bootstrap`, preventing them from creating/dissolving orgs, granting guests, exporting backups, or triggering sync. Ledger `org.admin.set` requires a strict majority of current org admins; multi-admin changes use cross-host signed request/approval/cosign merging—a lone master cannot change the admin set unilaterally.
- **Cross-host org trust**: Matrix federation invites are accepted only from senders whose MXID domain matches an active org host `matrixServerName` (or configured host master); remote ordinary users/agents come from the org directory. Federation certs/CA/DNS are generated/refreshed by the embedded org-network; protect `app/data/federation/` with the data directory.
- **Guests**: admins grant an org member `user_` public key with scope/expiry; login requires signing a single-use nonce; revoking a grant immediately clears guest sessions; guests do not use the local admin/master identity and only access granted org/room/agent scope.
- **Node network V1 hardening backlog**: peer RPC uses plaintext LAN HTTP + directional bearer tokens (pairing proofs are Ed25519, but later calls have no TLS/mTLS/certificate pinning/replay protection); UDP discovery beacons are unsigned and multicast defaults to the default interface (multi-NIC/cross-subnet needs manual pairing); `node.json`/`peers.json` rely on file permissions (extra Windows ACLs recommended); remote peer turns do not propagate cancel/interrupt; the event outbox is capped at 5000 with no dead-letter alert UI; `AGENT_IM_GATEWAY=process` does not support peer-hosted agents. These scenarios are for trusted LANs only until TLS/signing/key protection and cancel/cleanup policies are added for production.

## 4. Tool and Execution Security

- **Tool modes**: `template` (role-recommended tools), `off` (hard-deny tools); `fullAccess` defaults to true (new agents); when enabled, the runtime gets full/dangerous permissions and bypasses the tool gate; it can be turned off in Agent settings so Claude/Codex/DSH fall back to role/read-only constraints. Member-created agents also default to `fullAccess=true`, so `member` accounts should be limited to trusted users; turn off `fullAccess` in Agent settings or use tool gates when stricter boundaries are needed.
- **Approvals / ToolGate**: `ApprovalStore` persists pending/approved/denied/paused, timeouts (pause default), and always-allow grants (agent+room+tool, default 7-day TTL); Alerts UI supports allow/deny/pause/always-allow/revoke. Claude Code gets a module-relative exec-form hook (`node <hook>`) via `--settings`; Codex gets `-c hooks.PreToolUse=[...]` (current CLI field `timeout` seconds; Windows npm `.cmd` shims are resolved to node+JS direct spawn to avoid quote mangling) plus a generated bridge; both call `/api/agent-tools/gate`. Gate matches `Bash/PowerShell/Shell` as platform shell aliases; `fullAccess=true` bypasses the gate; Hermes needs manual hook wiring; OpenClaw/DSH have no per-tool callback; remote runtime hosts do not support toolGate yet.
- **Notification/outbound credentials**: SMTP credentials come only from `AGENT_IM_SMTP_*` env (465 implicit TLS, 587 STARTTLS, plain internal relay; AUTH LOGIN), never stored in state/logs/prompts; operator webhook URL lives in `state.json.policy.operator` (can target internal/public endpoints) and payload includes title/text/issueId/severity—avoid sensitive query params in the URL; webhook/SMTP are outbound boundaries controlled by admins.
- **Workspace boundaries**: workspace paths must be existing absolute directories within the allowed range; git worktree / snapshot / cleanup perform path-escape checks; leases distinguish exclusive rw from shared ro.
- **Execution boundary limitations**: the hook token is in the child process environment, so an agent approved to run arbitrary shells can theoretically read it and forge requests; Claude non-bare mode loads user settings/plugins; isolation varies across runtimes. For strong isolation in production, run the app and runtime in containers/VMs and pair with policies such as `AGENT_IM_REQUIRE_TOOL_GATE=1`.

## 5. Privacy and Data Retention

- Data classification guidance: public; internal (rooms/tasks/audit); sensitive (credentials, secrets, backups); restricted (personal/customer data). Agent IM does not perform content-level DLP by default.
- Defaults: all data under `app/data/` is local; audit logs and messages have no retention limit, and deletion is a soft delete (at the status/visibility level) without physical erasure.
- Backups contain state/tasks/turns/approvals/auth/secrets/gateway-state and should be stored as sensitive files; `AGENT_IM_BACKUP_KEY` is not saved with backups.
- Egress boundary: prompts/context are sent to the configured runtime CLI and model provider; confirm the provider's data usage terms and compliance requirements before use. Local models or proxies can be chosen.
- **Knowledge content**: `agents/<name>/knowledge`, identity files, and role packs enter the model prompt every turn (same external boundary as runtime/vendor); do not store keys/PII. Management is file-based with no separate knowledge CRUD audit today; handoff/compact writes `session_handoff` audit (with `reloaded`). See [knowledge-management.md](knowledge-management.md).
- Not implemented: automatic retention/erasure/export, DLP, end-to-end encryption, cross-border/provider evaluation procedures.

## 6. Explicitly Not Protected (v0/v1)

- Lateral access across the same host's filesystem by an agent that already has shell privileges;
- The full threat model of public-internet exposure (requires TLS termination, WAF/rate limiting, audit retention, strong isolation);
- Matrix federation or E2EE scenarios with third-party Matrix clients;
- Social engineering/prompt injection consequences caused by untrusted runtime hosts or malicious model output;
- Multi-process or malicious local-user attacks on the same host (local JSON files are unencrypted).

> Conclusion: by default this is suitable for scenarios with a local/trusted intranet, trusted employees, and admin-auditable operations; before exposing it externally or to untrusted multi-user environments, add TLS, strong isolation, access control, and data retention/deletion policies.
