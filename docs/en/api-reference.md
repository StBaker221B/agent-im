# HTTP API Reference

[简体中文](../api-reference.md) | English

- Status: matches the current HTTP interface in `app/server.mjs`; intended for client/script integration.
- Conventions: JSON; errors uniformly `{error}`; status codes `400/401/403/404/409/429/500`.
- Auth: auth on by default. Browsers use an HttpOnly session cookie; scripts use `Authorization: Bearer <token>`.
- Public endpoints: `GET /api/health`, `GET /api/auth/me`, `GET /api/auth/config`, `POST /api/auth/login`.
- Host/Origin: by default only accepts `127.0.0.1`/`localhost`/`5173`; extend with `AGENT_IM_ALLOWED_ORIGINS`.
- Write APIs (POST/PATCH/DELETE) are rate-limited per IP at 120 requests/minute by default; exceeding the limit returns 429.

## 1. Auth / Accounts

| Method | Path                     | Description                                                                                                                                                                 |
| ------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/auth/me`           | `{enabled, user}`; public                                                                                                                                                   |
| GET    | `/api/auth/config`       | `{enabled, registration:{mode,requiresInvite,codeConfigured}}`; public                                                                                                      |
| POST   | `/api/auth/login`        | `{username,password}` → `{user,token,expiresAt}` + Set-Cookie; 401 on failure; rate limit 5/10 minutes → 429                                                                |
| POST   | `/api/auth/register`     | `{username,password,displayName,inviteCode?}`; creates app user + separate Matrix identity; 403 when `AGENT_IM_REGISTRATION=closed`; validates invite code in `invite` mode |
| POST   | `/api/auth/logout`       | Revoke the current session + clear the cookie                                                                                                                               |
| GET    | `/api/auth/sessions`     | Current user's session list (id/createdAt/expiresAt/current)                                                                                                                |
| POST   | `/api/auth/password`     | `{currentPassword,newPassword}`; keeps the current session, revokes others                                                                                                  |
| POST   | `/api/auth/logout-all`   | Revoke all sessions of the current user                                                                                                                                     |
| DELETE | `/api/auth/sessions/:id` | Revoke the specified session                                                                                                                                                |

### User Management (admin)

| Method | Path             | Description                                                                                                           |
| ------ | ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/users`     | User list (status/role/tenant); returns only the caller's tenant                                                      |
| POST   | `/api/users`     | `{username,password,displayName,role,tenantId}`; cross-tenant 403                                                     |
| PATCH  | `/api/users/:id` | `{password}` reset / `{status:active\|disabled\|deleted}`; users that own agents or are bound to a human are rejected |
| DELETE | `/api/users/:id` | Soft delete; same restrictions as above                                                                               |
| GET    | `/api/tenants`   | Current tenant (admin sees only their own tenant; with auth off returns all)                                          |

## 2. Layout / Directory

| Method   | Path                             | Description                                                                                            |
| -------- | -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| GET      | `/api/bootstrap`                 | rooms (by membership), agents (by visibility), presence, policy, unread                                |
| GET/POST | `/api/presence`                  | Same-tenant humans (online/away/offline) and agent status; heartbeat `{status:"online"\|"away"}`       |
| GET      | `/api/directory?q=`              | Search visible agent cards                                                                             |
| GET      | `/api/rooms/directory?q=`        | General directory: joined + public/team visible rooms; private rooms are not searchable by non-members |
| GET      | `/api/agents/:id/card`           | Agent card v1 (cardVersion/trust/skills/owner/visibility/security)                                     |
| GET      | `/api/role-templates`            | Role template list                                                                                     |
| GET      | `/api/team-templates`            | Team template list                                                                                     |
| POST     | `/api/team-templates/:id/create` | Create team (admin/local); `{prefix,groupName}`                                                        |

## 3. Agents

| Method      | Path                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST        | `/api/agents`                     | Create (authenticated user/local): `{username,displayName,runtime,templateId,toolsMode,dailyBudgetUsd,cwd,roles,systemPrompt,visibility,hostId,...}`; registers a Matrix user and attaches; `ownerId` is the creator and `tenantId` inherits the creator's tenant; `visibility=public` is accessible to all same-tenant members; `hostId` may be `local` or a paired node `peer:<nodeId>`; returns `ownerId`/`tenantId`/`visibility`/`hostId` |
| PATCH       | `/api/agents/:id`                 | owner/admin/admin-grant; supports displayName/templateId/tools/budget/context/model/sessionScope/visibility/hostId/allowPeerDm/ownerId/grants/status/triage/systemPrompt/workspaceOnly/fullAccess etc.                                                                                                                                                                                                                                        |
| DELETE      | `/api/agents/:id`                 | Soft delete; 409 if running                                                                                                                                                                                                                                                                                                                                                                                                                   |
| GET         | `/api/agents/deleted`             | Deleted agent list (admin)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| POST        | `/api/agents/:id/restore`         | Restore a deleted agent (must be re-invited to rooms after restore)                                                                                                                                                                                                                                                                                                                                                                           |
| GET         | `/api/agents/:id/grants`          | owner/admin; grant list                                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST        | `/api/agents/:id/approve-tool`    | Persistent single-tool approval                                                                                                                                                                                                                                                                                                                                                                                                               |
| POST        | `/api/agents/:id/session/reset`   | Clear the native session                                                                                                                                                                                                                                                                                                                                                                                                                      |
| POST        | `/api/agents/:id/session/compact` | Deterministic summary + restart session                                                                                                                                                                                                                                                                                                                                                                                                       |
| POST        | `/api/agents/:id/session/handoff` | Manual handoff (writes `handoff-latest.md` and restarts the session)                                                                                                                                                                                                                                                                                                                                                                          |
| POST/DELETE | `/api/agents/:id/worktree`        | Create/remove a git worktree                                                                                                                                                                                                                                                                                                                                                                                                                  |
| POST        | `/api/agents/:id/worktree/merge`  | Manual merge confirmation                                                                                                                                                                                                                                                                                                                                                                                                                     |
| GET         | `/api/inbox?agentId&status&limit` | Persistent inbox (pending/read/processed/skipped/failed/undeliverable); admin/local                                                                                                                                                                                                                                                                                                                                                           |
| POST        | `/api/agents/:id/inbox/replay`    | `{limit,eventId}`; manually replay pending/failed inbox events                                                                                                                                                                                                                                                                                                                                                                                |

## 4. Rooms / Messages / Media

| Method | Path                                 | Description                                                                                                                                                          |
| ------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/rooms`                         | `{kind:"dm"\|"group",name,agentId\|agentIds}`; DM requires the `dm` grant, inviting an agent to a group requires the `invite` grant (public/team/owner/admin exempt) |
| PATCH  | `/api/rooms/:id`                     | `{visibility?,invitePolicy?,speakingMode?,mode?,leaderId?,dailyBudgetUsd?}`; owner/admin                                                                             |
| DELETE | `/api/rooms/:id`                     | Delete a room (tenant-scoped; writes a `room_delete` audit event)                                                                                                    |
| POST   | `/api/rooms/:id/members`             | `{agentIds,userIds}`; agents need invite capability; humans need admin/room owner and an existing MXID                                                               |
| DELETE | `/api/rooms/:id/members/:agentId`    | Remove an agent (409 if running)                                                                                                                                     |
| GET    | `/api/rooms/:id/messages?from&limit` | History pagination (Matrix end token); messages include `turnId`/`schemaVersion`/`correlationId`/delivery/envelope                                                   |
| POST   | `/api/rooms/:id/messages`            | `{text,replyTo,threadId}`; must be a room member                                                                                                                     |
| GET    | `/api/rooms/:id/threads/:rootId`     | Thread messages                                                                                                                                                      |
| POST   | `/api/rooms/:id/reactions`           | `{messageId,key}`                                                                                                                                                    |
| DELETE | `/api/rooms/:id/reactions/:id`       | Revoke a reaction                                                                                                                                                    |
| POST   | `/api/rooms/:id/upload`              | `{filename,contentType,data(base64)}` (≤8MB)                                                                                                                         |
| POST   | `/api/rooms/:id/typing`              | `{typing}`; forwards Matrix typing; room members only                                                                                                                |
| POST   | `/api/rooms/:id/read`                | `{ts,eventId}`; marks read and sends a Matrix `m.read` receipt                                                                                                       |
| POST   | `/api/rooms/:id/interrupt`           | Stops the current turn of one agent or all agents (see Workbench/Stop)                                                                                               |
| GET    | `/api/media?uri=mxc://...`           | Media proxy (currently admin-only)                                                                                                                                   |
| GET    | `/api/search?q&limit&cursor`         | Searches messages only in accessible rooms; prefers Matrix full-text search, falls back to a bounded scan on failure                                                 |

## 5. Task Ledger / Workbench

| Method | Path                                      | Description                                                                                                                                                     |
| ------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/tasks`                              | Filtered by visibility                                                                                                                                          |
| POST   | `/api/tasks`                              | `{title,description,owner,roomId,dueAt,intervalMinutes,cron,timezone,maxRetries,retryBackoffMinutes,priority,dependsOn[],parentId,acceptance,...}`; admin/local |
| PATCH  | `/api/tasks/:id`                          | Update whitelisted fields (title/description/owner/roomId/dueAt/interval/cron/timezone/needs attention/status etc.); internal fields 400                        |
| DELETE | `/api/tasks/:id`                          | Delete a task; `?cascade=1` cascades to child tasks; active/claimed/depended-on 409                                                                             |
| GET    | `/api/tasks/:id/events`                   | Checkpoints + audit timeline; `task.questions` records multiple ASK_HUMAN questions                                                                             |
| POST   | `/api/tasks/:id/questions/:index/resolve` | Marks one ASK_HUMAN question as answered; once the last one is resolved the task returns to pending and is due immediately                                      |
| POST   | `/api/tasks/:id/checkpoints`              | Append a `{text}` checkpoint                                                                                                                                    |
| POST   | `/api/tasks/:id/dispatch`                 | Manual dispatch; 409 if dependencies are not done                                                                                                               |
| POST   | `/api/tasks/:id/retry`                    | Reset failed/blocked/cancelled and dispatch immediately                                                                                                         |
| POST   | `/api/tasks/:id/claim` / `release`        | Claim/release a task (cooperative; normally triggered by agent markers)                                                                                         |

## 6. Pre-Execution Approval

| Method | Path                                        | Description                                                                                                  |
| ------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| GET    | `/api/approvals?status=`                    | admin/local; filtered by visibility                                                                          |
| POST   | `/api/approvals`                            | `{agentId,roomId,tool,risk,options,timeoutMs,timeoutAction,...}`; admin/local                                |
| POST   | `/api/approvals/:id/decide`                 | `{action:"allow"\|"deny"\|"pause",reason,choice,alwaysAllow}`; admin, agent owner, and room owner can decide |
| GET    | `/api/approvals/grants`                     | Always-allow grant list for rooms                                                                            |
| DELETE | `/api/approvals/grants?agentId&roomId&tool` | Revoke an always-allow grant                                                                                 |

- State machine: `pending → approved | denied | paused`; timeout defaults to `paused` (configurable to `deny`).
- always-allow scope: agent + room + tool, default 7-day TTL.

## 7. Alerts / Usage / Audit / Turns / Logs

| Method | Path                                                                   | Description                                                                                                                                          |
| ------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/alerts`                                                          | 24h requests, pending/paused approvals, tasks needing attention, unknown turns, revisions, context 70/85%, budget, security, inbox, admin log counts |
| GET    | `/api/usage`                                                           | turns/USD/owners for visible agents; non-Claude estimates (`~`); includes `contextPercent`                                                           |
| GET    | `/api/audit?kind&agentId&turnId&taskId&roomId&eventId&limit&order=asc` | admin/local; returns only this tenant's events; filters the most recent 5000 lines                                                                   |
| GET    | `/api/audit/export`                                                    | admin/local; downloads `audit.jsonl` filtered by tenant                                                                                              |
| GET    | `/api/turns?status&limit`                                              | Turn receipt list; admin/local                                                                                                                       |
| GET    | `/api/turns/:id`                                                       | Turn details (including trace/prompt/context); admin/owner                                                                                           |
| GET    | `/api/turns/:id/events`                                                | Replays associated audit events by turnId (asc)                                                                                                      |
| POST   | `/api/turns/:id/discard`                                               | Unknown turns only                                                                                                                                   |
| POST   | `/api/turns/:id/retry`                                                 | unknown/failed; manually replays the original trigger (counts attempts)                                                                              |
| GET    | `/api/logs/summary`                                                    | Server/audit log aggregation; admin/local                                                                                                            |

## 8. Operations / Admin Console / Configuration

| Method       | Path                                             | Description                                                                                                                  |
| ------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| GET          | `/api/health`                                    | Public; `{ok,running,killed,rooms[],uptimeSec,rssMb}`; rooms is empty for anonymous requests when auth is on                 |
| GET          | `/api/events`                                    | SSE; filtered per user visibility; includes `id`, supports `Last-Event-ID/since` replay of the most recent 200 events        |
| GET/POST     | `/api/workspaces`                                | List/register (an existing absolute directory)                                                                               |
| PATCH/DELETE | `/api/workspaces/:id`                            | Update name/quota (`quotaBytes=0` unlimited)/delete record only, not files                                                   |
| GET          | `/api/workspaces/usage`                          | Usage and `overQuota` per workspace                                                                                          |
| POST         | `/api/workspaces/:id/snapshot`                   | Bounded copy to `workspace-snapshots/`, can register an artifact                                                             |
| GET/POST     | `/api/admin/backups`                             | Backup list / back up now (admin/local)                                                                                      |
| POST         | `/api/admin/backup`                              | Back up now                                                                                                                  |
| GET          | `/api/admin/rooms?q=`                            | Full room metadata (admin console list); admin/local                                                                         |
| GET          | `/api/admin/rooms/:id`                           | Room details: room/viewer/oversight/members/settings/tasks/activity/candidates; DM activity is empty; metadata whitelist     |
| GET          | `/api/admin/rooms/:id/messages?limit=50&before=` | Audit-style read-only Oversight: group rooms with agent members only; DM returns 403; reads write `admin_room_messages_view` |
| PATCH        | `/api/admin/rooms/:id`                           | Room settings (validates all fields before writing; writes audit)                                                            |
| POST         | `/api/admin/rooms/:id/owner`                     | Transfer ownership (group chats only; target must be same tenant, active, have a matrixId, and be in the room)               |
| POST         | `/api/admin/rooms/:id/members`                   | Batch add users/agents (max 20; partial success returns 207)                                                                 |
| DELETE       | `/api/admin/rooms/:id/members/:memberId`         | Remove a member (DM 400; writes audit)                                                                                       |
| POST         | `/api/admin/rooms/:id/join`                      | Explicitly join the room as the current admin                                                                                |
| POST         | `/api/admin/pause-all`                           | `{paused}`; globally pause/resume agents                                                                                     |
| POST         | `/api/admin/kill`                                | `{kill}`; hard kill/restore gateway sync and runtime                                                                         |
| PATCH        | `/api/settings`                                  | policy (agentRooms/agentContact/approval/autoReplay/autoRetry/maxAutoRetries); admin/local                                   |
| POST         | `/api/intake`                                    | Requirements advisor; admin/local                                                                                            |
| GET          | `/api/hosts` / `POST /api/hosts`                 | Register/list runtime hosts (host token shown only once)                                                                     |
| GET          | `/api/hosts/:id/turns/next`                      | host token; fetch the next turn                                                                                              |
| POST         | `/api/hosts/:id/turns/:turnId/events`            | host token; report events (message/text_delta/tool_use/tool_result/turn_end etc.)                                            |
| GET          | `/api/hosts/:id/control-events`                  | host token; poll approval/control events (`?ack=` / `?since=`)                                                               |
| POST         | `/api/agent-tools/gate`                          | Tool gate callback (Bearer toolGateToken): `{agentId,tool,input,toolUseId,sessionId}` → `{allow,reason,approvalId,message}`  |
| GET          | `/api/issues` / `GET /api/feedback`              | Issue/feedback store (admin/local or subject to permissions)                                                                 |

## 9. Permission Summary

- Agent creation: any logged-in user (including `member`; local mode when auth is disabled) may create agents; the creator becomes `ownerId` and `tenantId` inherits the creator's tenant. `visibility=public` is visible to all same-tenant members and allows DM/invite/use; `private` is limited to the owner/grants.
- `canSeeAgent`: tenant + admin/owner/visibility/grant.
- `canAccessRoom`: tenant + `room.memberIds` match.
- `canManageAgent`: admin/owner/`admin` grant.
- `canInviteAgent`: public/team/owner/admin/`invite` grant.
- Cross-tenant requests are always rejected; denied access writes an `access_deny` audit event (method/path/userId/reason/resource id).
- The admin console `/api/admin/rooms*` uses a unified audit gate: with auth off, local requests pass; logged-in non-admins write `access_deny(admin_only)` then get 403; cross-tenant or nonexistent rooms uniformly return 404.

## 10. General Limitations and Incomplete Work

- API versioning / OpenAPI schema not yet provided; write rate limiting is keyed by IP rather than split by user/tenant.
- The media proxy is currently admin-only; member-level room↔mxc mapping is incomplete.
- Inbox auto-catch-up, undeliverable notification UI, and replay for classic floor mode are not fully implemented.
- Some experimental/internal debug script endpoints may change between versions.

## 11. Node Network (LAN discovery / pairing / remote execution)

| Method | Path                     | Description                                                                                                                                                                                                                                                                                          |
| ------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/node`              | admin/local; returns this node's `{nodeId,name,publicKey,fingerprint,endpoint}`, paired nodes, discovered LAN nodes (UDP multicast), and `discoveryEnabled`                                                                                                                                          |
| POST   | `/api/node/pairing-code` | admin/local; generates a one-time 6-digit pairing code (valid 2 minutes), returns `{code,expiresAt,ttlMs}`                                                                                                                                                                                           |
| POST   | `/api/node/pair`         | public endpoint protected by pairing code + Ed25519 proof; accepts a peer pairing request and returns this node's info + reverse token/proof                                                                                                                                                         |
| GET    | `/api/peers`             | admin/local; paired node list (does not return tokens)                                                                                                                                                                                                                                               |
| POST   | `/api/peers/pair`        | admin/local; `{endpoint,code}` pairs with the target node and stores bidirectional credentials                                                                                                                                                                                                       |
| DELETE | `/api/peers/:nodeId`     | admin/local; remove a paired node                                                                                                                                                                                                                                                                    |
| POST   | `/api/peer/unpair`       | peer auth; revokes this node's record when the peer removes the pairing                                                                                                                                                                                                                              |
| POST   | `/api/peer/ping`         | peer auth (`X-AgentIM-Node` + Bearer token); returns node info                                                                                                                                                                                                                                       |
| POST   | `/api/peer/events`       | peer auth; receives the cross-node task/approval event stream (idempotent by event id into `peer-inbox.json`), returns `{accepted,acceptedIds,duplicates}`                                                                                                                                           |
| GET    | `/api/peer/events`       | admin/local; list peer events received by this node (latest `limit`)                                                                                                                                                                                                                                 |
| POST   | `/api/peer/turn`         | peer auth; executes a remote agent turn **on this node** and returns an NDJSON event stream (`agentConfig.cwd` is always resolved against this node's workspace; supports `toolGate` for claude/codex with `toolGate:{url,token}` in the body pointing to the control-plane `/api/agent-tools/gate`) |

- A paired node can be used as an agent's `hostId`: `peer:<nodeId>` (supported by `POST /api/agents` / `PATCH /api/agents/:id`);
- `GET /api/bootstrap` returns `node` (local public info) and `nodePeers` (paired node summaries) for host selection in the UI.

## 12. Recent Corrections / Additions & Permissions (2026-12 baseline)

- **Embedded org network `/api/dec/*`**: except guest `POST /api/dec/guest/challenge`, `POST /api/dec/guest/login`, `GET /api/dec/guest/me`, all `/api/dec/*` require a local **admin** session when auth is on (non-admin 403); ordinary members may only `GET /api/dec/bootstrap`. Org endpoints: `POST /api/dec/orgs`, `POST /api/dec/orgs/:id/{invite-host,invite,sync,dissolve,leave,remove-local,hosts/bind}`, org teams CRUD, `PATCH /api/dec/orgs/:id/policy`, `DELETE /api/dec/orgs/:id/{members/:memberId,hosts/:hostId}`, `POST /api/dec/invitations/:id/{accept,decline}`, guest grants, `GET /api/dec/export`, `POST /api/dec/import`, `GET /api/dec/audit`.
- **Co-signed admin changes**: `POST /api/dec/orgs/:id/admins` finalizes immediately for a single admin; with multiple admins it returns `{pending:true,request,threshold}` and notifies peer admin hosts via signed `POST /api/net/orgs/:id/admin-change/{request,cosign,reject}`. Local approval/rejection via settings UI or `POST /api/dec/orgs/:id/admin-change/:requestId/{approve,reject}`; `GET /api/dec/bootstrap` exposes `pendingAdminChanges`.
- **Cross-host user directory**: `GET /api/net/users`; bootstrap `humans` merges remote org ordinary users/public agents.
- **Room members**: `POST /api/rooms/:id/members` accepts local/remote org users (`userIds`) and local/remote directory agents (`agentIds`; remote agents are federated-invited only, no local join).
- **Agents**: `POST /api/agents` accepts `teamIds` (same-tenant validated); `PATCH /api/agents/:id` hot-replaces runtime for runtime-affecting fields; `GET /api/agents/:id/grants`; `POST /api/agents/:id/session/{reset,handoff,compact}` (handoff/compact return `{path,reset,reloaded,...}` and rebuild runtime to inject the handoff snapshot).
- **Settings/notifications**: `PATCH /api/settings` supports `agentRooms`, `operator.{roomId,webhookUrl,webhookType(generic|feishu),email,weeklyDigest}`, `approval.{mode,requesterFallback,highRiskApprover,timeoutAction,timeoutMs,alwaysAllowScope,alwaysAllowTtlMs,offline:"wait"}`, `autoReplay`, `autoRetry`, `maxAutoRetries(1..5)`. `POST /api/feedback` creates an issue and triggers room/webhook/email notifications for new high/critical issues; `/api/issues`, `/api/approvals*`, `/api/approvals/grants`.
- **ToolGate**: `POST /api/agent-tools/gate` requires `Authorization: Bearer <toolGateToken>` (internal/peer callers); high-risk tools create `ApprovalStore` pending entries; `approve-tool` handles agent `REQUEST_TOOL` persistent approvedTools; gate treats `Bash/PowerShell/Shell` as aliases.
- **Peer/runtime hosts**: both `POST /api/peers/pair` and `POST /api/node/pair` refresh existing runtimes on that peer; missing-peer agents get `UnavailableRuntime` graceful failures; `POST /api/hosts`, `GET /api/hosts`, `POST /api/hosts/:id/{revoke,agents}`, `GET /api/hosts/:id/turns/next`, `POST /api/hosts/:id/turns/:turnId/events`, `GET /api/hosts/:id/control-events`, `POST /api/hosts/:id/heartbeat` (Bearer host token).
- **Other**: inbox replay, `/api/inbox`, `/api/turns*`, `/api/search`, `/api/directory`, `/api/rooms/directory`, `/api/audit` + export, admin kill/pause-all/tools-mode/backup/rooms (admin-only, including Oversight/Owner/members/pause/delete). `POST /api/auth/register` obeys `AGENT_IM_REGISTRATION`; `GET /api/auth/me` still returns 200 with `user:null` when unauthenticated (use `/api/bootstrap` to test session validity).
- **Error semantics**: malformed JSON → 400 `invalid JSON body`; oversized body → 413; write rate limit → 429 `too many requests`; login limiter → 429 `too many login attempts`.

## 13. Org-Host Remote Execution & Host List (2026-12-18)

- `GET /api/bootstrap` adds `orgHosts`: other active hosts in shared joined orgs (`hostId`, `name`, `matrixServerName`, `orgIds`, `orgNames`); local agents with `hostId=org:<hostId>` include `hostName`.
- `POST /api/agents` / `PATCH /api/agents/:id` accept `hostId: "org:<hostId>"`: validates the target is an active host in a shared org; the agent is still created locally (ownerId = creator, tenantId inherited); toolGate is rejected for org hosts (400); `hostStatusFor` reports `offline` for offline org hosts.
- Signed host-to-host endpoints (not browser calls; require `X-AgentIM-Host`/`X-AgentIM-Ts`/`X-AgentIM-Sig`, sender must be an active host sharing an org with the target):
  - `GET /api/net/exec/info`: returns `{ok,hostId,name,remoteExecution}`.
  - `POST /api/net/exec/turn`: body `{turnId,agentId,sessionKey,taskId,agentConfig,envelope}`; executor forces `agentConfig.cwd=null`, runs locally via `createLocalRuntime`, streams NDJSON events, writes `org_host_exec_turn` audit; returns 403 when `AGENT_IM_ORG_REMOTE_EXEC=0`.
- Workspaces: executor creates workspaces under `AGENT_IM_WORKSPACE_ROOT/org-hosts/<sender hostId>/agents/<agent>/` (or `<dataDir>/org-exec-hosts/<sender hostId>/agents/<agent>/` if unset); task-bound turns use task workspace. Native sessions live on the executor and do not migrate when `hostId` changes.
- `/api/net/*` permissions remain enforced by the embedded `DecentralizedHost` signature checks and org ledger; the browser proxy adds no relaxation.
