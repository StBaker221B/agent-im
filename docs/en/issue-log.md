# Issue Log / Lessons Learned

[简体中文](../issue-log.md) | English

> **Branch applicability (lite / 1c20641)**: this log primarily records fixes on `matrix`; this branch predates them (Matrix federation, co-signed org admin changes, ToolGate Windows shim/Codex fixes, live runtime replacement, peer availability, hard-kill serialization, handoff reload, SMTP STARTTLS, etc. are not included here). Use entries as a backport/reference checklist and re-verify on this branch. Lite packaging (`package:decentralized`) and portable React UI are implemented here and described in [matrix-vs-lite.md](matrix-vs-lite.md).

> Records issues found during development, integration, and live stress testing, with symptoms, root causes, fixes, verification, and references. Append new entries when fixing bugs. Baseline date: 2026-12-18.

- Status: `fixed` / `by design` / `known gap` / `verified`.
- Related docs: [requirements.md](requirements.md), [decisions.md](decisions.md), [security.md](security.md), [runtimes.md](runtimes.md), [knowledge-management.md](knowledge-management.md), [matrix-vs-lite.md](matrix-vs-lite.md).

## 1. Matrix Federation / Organization Network

| ID | Symptom | Root cause | Fix & verification | Status |
|---|---|---|---|---|
| FED-01 | Cross-host group invite rejected: “room is not federated / cannot join” | `createRoom` hardcoded `creation_content: { "m.federate": false }` | Default `federate=true` (configurable); two-host invite/join verified (`80598de`) | fixed |
| FED-02 | Agent/remote join occasionally 403 right after invite | Invite event arrives before room membership is ready | Gateway `#handleInvite` dedupe via `pendingInvites` + exponential backoff retries (up to 8, 400ms→5s); `gateway-invite.test.mjs` (`49f8cd4`) | fixed |
| FED-03 | LAN discovery misses peer on multi-NIC / VM hosts | Windows interface filter regex excluded VirtualBox; only default interface advertised | Fix virtual-interface regex + multi-endpoint enumeration; single `AGENT_IM_NODE_ENDPOINT` wins over list `AGENT_IM_NODE_ENDPOINTS` (found by self-tester, `e4f59ee`) | fixed |
| FED-04 | Tuwunel service rooms in discovery; duplicate UDP 47890 sockets | Legacy node-discovery + org discovery both bind 47890; service rooms not filtered | Production sets `AGENT_IM_NODE_DISCOVERY=disabled`; filter service rooms (`@conduit`); documented (`938f299`/`699bb0d`) | fixed/config |
| FED-05 | Renaming existing local `server_name` for federation fails | Tuwunel `server_name` immutable after init | `federation-setup.mjs`/`migrate-to-federation.mjs`/`clone-master-identity.mjs`; fresh init + backup old data (`85cc4d2`, `22a28fc`) | constraint + tools |
| FED-06 | WSL2 NAT blocks LAN peers on 8448; dnsmasq not reloading; avahi holds 5353; Windows 5353 EACCES | WSL network isolation, drvfs, mDNS conflict, unprivileged ports | Windows WSL TCP ingress proxy; in-app `FederationDnsServer`; `AGENT_IM_FEDERATION_DNS_BIND=off` with WSL dnsmasq + SIGHUP reload helper; disabled avahi (`699bb0d`, `22a28fc`) | fixed/deployment |
| FED-07 | Remote ordinary users missing from contacts/DM/group; invites rejected | Bootstrap only merged host masters; DM/group only local auth; inviter only host master | `GET /api/net/users`, `remoteOrgUsers()` merged into bootstrap/contacts, remote DM/group support, domain-based `federatedInviterAllowed` (`d41d1d6`) | fixed |
| FED-08 | Local non-admin users never join/discover federated rooms | Invite watcher/discovery ran only for `store.human` | Per-viewer `localHumanViewers`/`viewerClient`/`discoverJoinedRoomsFor`/`acceptHumanInvitesFor` loops; tested alice/bob/dave/erin (`b57d542`) | fixed |
| FED-09 | Inviting remote org human in member modal: `user not found` | `addMembers` searched local users only | Resolve `orgDmTargets().humans`/`remoteOrgUsers()`, Matrix federation invite; Erin joined in 1s (`5f9080d`) | fixed |
| FED-10 | Remote agent shown in invite modal but clicking invite does nothing | `addMembers` dropped unknown local agent ids | Resolve `orgDmTargets().agents`; remote agents invited via Matrix only; Ubuntu Bot replied in 1s (`fbe778a`) | fixed |
| FED-11 | Non-admin member could create/dissolve org, export backup, grant guests via `/api/dec/*` | Proxy only checked “logged in” | All `/api/dec/*` except guest challenge/login/me require local admin; members only read `/api/dec/bootstrap`; UI hidden (`9fd1094`) | fixed |
| FED-12 | After promoting a second org admin, demote always failed and admin set locked | Ledger requires strict-majority multi-sig for `org.admin.set`; API/UI only signed locally | Cross-host co-sign handshake (`/api/net/orgs/:id/admin-change/{request,cosign,reject}`), pending requests in bootstrap, settings UI approve/reject, signature merge; real Windows→Ubuntu approval verified; `org-admin-cosign.test.mjs` (`d4df222`, `4aaf2c8`) | fixed |
| FED-13 | Remote-owned/federated tasks hidden from admin/room members | `canSeeTask` treated null agent as owner-only | Fallback for tenant match/admin/owner identity/room membership; `federation-visibility.test.mjs` (`61cd34d`) | fixed |
| FED-14 | Task created on Ubuntu for Windows Claude not completed locally | Missing remote-owner DONE watcher | `watchRemoteTaskReplies()` polls every 3s; Ubuntu→Windows Claude task done in 5s (`f5bdf8d`) | fixed |
| FED-15 | `leave` after being removed from org returned 500 | Reducer rejects non-active member leave; not mapped to 4xx | Normal flow doesn't call; suggested map to 409 idempotent notice | known gap (low) |
| FED-16 | Remove member/host/dissolve not exercised on sole production org | Risk to live two-host federation | Full lifecycle tested on temporary org (create/invite/join/org teams/policy/remove member/remove host/leave/dissolve/remove-local); main `lan-org` remained intact | verified |

## 2. Core IM / Web UI

| ID | Symptom | Root cause | Fix & verification | Status |
|---|---|---|---|---|
| IM-01 | Recalled/redacted messages lost content or disappeared | Matrix redacted event has empty content/no msgtype; `#normalize` dropped it; `roomMessagesPage` ignored redaction map | Keep tombstone (`redacted:true,text:""`); apply `m.room.redaction` targets; UI shows “消息已撤回”; `matrix-transport.test.mjs` (`1d00e22`, `84ae9ed`) | fixed |
| IM-02 | Switching rooms while a thread is open shows stale `GET /rooms/B/event/<oldroot>: 404` | `threadRoot` not cleared on room/hash switch | Clear `threadRoot` on openRoom/hash/activeRoomId change (`5f9080d`, `4aaf2c8`) | fixed |
| IM-03 | Rapid consecutive messages get one agent reply | By design: `turn_coalesced` merges queued turns per agent | Documented; 5 concurrent messages stored, coalescing responds to latest/combined | by design |
| IM-04 | script worker did not reply | Worker returned `ACK:` which `reply.mjs` treats as silent ack | Worker returns `收到：…` / task `DONE: 已完成 …` (`84ae9ed`) | fixed |
| IM-05 | Newly invited agents not woken by @ mention | Gateway membership refresh default 300000ms | Default `envMemberRefreshMs()` 4000ms; Codex replied 3s after mention (`c58fcf8`) | fixed |
| IM-06 | Duplicate display names/role aliases could ping wrong member | First-match alias resolution | `engine/src/mentions.mjs`: `@username` wins; display name/role alias only when unique; duplicates dropped; `mentions.test.mjs` | fixed |
| IM-07 | Malformed JSON returned 502; oversized body 502 | `readBody` parse error bubbled to generic 502 | 400 `invalid JSON body`, 413 over limit (`2760492`) | fixed |
| IM-08 | Startup 403 noise reconciling rooms | reconcile used admin client for rooms admin not in | Pick local member client (`84ae9ed`) | fixed |
| IM-09 | Task not auto-done when agent system prompt forbids extra output | Agent followed stronger prompt and replied plain text (no `DONE:` marker) | Operational guidance: use natural task descriptions; don't forbid markers; natural prompts complete in 1–5s; `#strongTaskCompletion` heuristic is fallback only | operational/by design |
| IM-10 | `AGENT_IM_NODE_ENDPOINT` ignored when inherited list set | `lanEndpoints` checked list first | Single endpoint wins; `node-endpoint-precedence.test.mjs`; found by Agent IM self-tester (`e4f59ee`) | fixed |
| IM-11 | Visible Edge appeared as tiny 300×400 mobile window; Ubuntu view seemed unchanged | Test Edge window resized narrow (mobile breakpoint), Ubuntu tab not foreground | Relaunched visible Edge 1456×908 with Windows + Ubuntu tabs; Ubuntu UI sent message verified via Windows API; screenshots; mobile layout tested separately | test-env note |
| IM-12 | Some UI actions initially only covered by API | Coverage gap | Live browser tested: settings user disable/reset/delete, team create/delete, session revoke/logout, room settings fields, approvals deny/pause/always-allow/revoke, search/mentions jumps, agent profile, mobile | verified |
| IM-13 | Remote org agents shown as “local” on both hosts; no visibility badge; remote cards offered settings/pause | Remote agents lacked host metadata; UI treated missing hostId as local | Fixed on matrix branch via `remoteOrgAgentEntry` + `agent-meta` (remote · host, org, visibility, read-only actions; `agent-meta.test.mjs`); lite branch pending backport | matrix fixed / lite pending |

## 3. Runtime / ToolGate / Agent Lifecycle

| ID | Symptom | Root cause | Fix & verification | Status |
|---|---|---|---|---|
| RT-01 | Windows Claude toolGate hook always failed | Hook path derived from dataDir; string hook command required Git Bash | Module-relative hook path; exec-form `command: process.execPath, args:[hookPath]`; live approval verified (`d3f5889`, `3fa6647`) | fixed |
| RT-02 | Windows tool names/allowlists mismatched (Bash vs PowerShell; Linux PowerShell invalid) | Hardcoded Windows names, no platform normalization | `tool-policy.mjs` platform shell tool (PowerShell/Bash), normalize templates/approvals, read-only Bash allowlist; `tool-policy-platform.test.mjs` (`d3f5889`) | fixed |
| RT-03 | Codex with toolGate exited `unexpected argument '-'` | Windows npm `codex.cmd` shim + extra `cmd.exe /s /c` layer mangled quoted hook TOML | `resolveWindowsCommandShim()` resolves JS entry (`%dp0%\...js`) and spawns `node.exe` directly with argv array; fallback cmd for non-JS shims; Windows regression test (`71dea1d`) | fixed |
| RT-04 | Codex rejected `hooks.PreToolUse.hooks.timeoutSec` | Codex 0.175 schema uses `timeout` (seconds) | Emit `timeout=<sec>`; updated `cli-runtimes.test.mjs` (`09190c0`) | fixed |
| RT-05 | Codex hook denied with `tool_not_available` | Codex hook reports `Bash` on all platforms while Windows allowlist normalized to `PowerShell` | Gate treats `Bash/PowerShell/Shell` as one capability for allowlist/approvedTools; `tool-gate.test.mjs`; live: pending at 3s → approve → reply at 9s (`bd51d58`) | fixed |
| RT-06 | Live agent config PATCH didn't take effect until restart | `host.updateAgent` didn't update Gateway's runtime map | `Gateway.replaceRuntime` called by `updateAgent` (plus RT-07) | fixed |
| RT-07 | After RT-06, immediate turn failed `adapter closed` | Host and Gateway share the same `runtimes` Map; setting new runtime first made gateway “old” lookup return the new runtime and close it | `replaceRuntime(agentId, runtime, previousRuntime)` with explicit old ref and `old !== runtime` close guard; live gate off/on verified (`04947f1`) | fixed |
| RT-08 | Restart crashed `peer node not found` with active peer-hosted agent | `createHost` threw in `createRuntime` for missing peer, crashing process | `createUnavailableRuntime` stub (graceful `peer node unavailable` turn error); `resume`/`updateAgent` replace; startup verified (`4bd2ea2`) | fixed |
| RT-09 | Re-pair (remote-initiated) left peer agent calling with old token (401) | Only `/api/peers/pair` refreshed runtimes; `/api/node/pair` didn't | Shared `refreshPeerAgentRuntimes()` called on both pairing sides; re-pair recovery in 1s (`e369408`) | fixed |
| RT-10 | Hard-kill followed quickly by resume could leave app killed | Concurrent `setKilled` calls observed stale `killed` flag | Promise queue serializes transitions; concurrent test ends `killed=false`, agent replies (`58fe4dd`) | fixed |
| RT-11 | Handoff summary in `knowledge/handoff-latest.md` not injected next turn | Prompt built only at runtime creation; handoff only reset native session | `performAgentHandoff` rebuilds runtime after reset (`reloaded` in result/audit) | fixed (this round) |
| RT-12 | Reset/handoff/compact behavior | Verification | Live self-tester reset/handoff/compact then replied in 3s; `handoff-latest.md` generated; TurnTrace shows Prompt/tools | verified |
| RT-13 | Self-tester agent fixed failing tests in repo copy | Seeded defects + inherited env endpoint list | Live Claude agent ran `node --test`, fixed mentions alias + node endpoint precedence, app/engine green, task DONE; main branch adopted fix/test | verified/fixed |
| RT-14 | Runtime capability differences | Different CLI features | Live tested 4 real CLIs; Claude/Codex toolGate full; Hermes/OpenClaw/DSH limits documented | design boundary |

## 4. Tasks / Workbench

| ID | Symptom | Root cause | Fix & verification | Status |
|---|---|---|---|---|
| WB-01 | `verify` returns `task is done` / `not awaiting verification` | Verify only allowed for awaiting tasks (parent becomes awaiting after children done + acceptance) | Complete children → parent awaiting → pass/fail verification; tested pass→done, fail→pending+history | by design |
| WB-02 | Agent `DONE` on recurring task doesn't finish it | Recurring task keeps scheduling; DONE ignored + checkpoint; prompt omits taskId and says don't DONE | intervalMinutes=1 auto-dispatch/due advance/checkpoint verified; cron create/validation tested | by design |
| WB-03 | Remote-owner tasks/workbench advanced flows initially API-only | Coverage gap | UI TaskDetail decompose/verify; task advanced APIs; cross-host Ubuntu→Windows Claude task 5s done | verified |
| WB-04 | 429 under burst writes | Write rate limit 120/min/IP by design | Pace test scripts / wait window; login limiter 5 failures/10 min | by design/test note |

## 5. Operations / Notifications / Settings / Packaging

| ID | Symptom | Root cause | Fix & verification | Status |
|---|---|---|---|---|
| OPS-01 | Saving `feishu` webhook type in settings reverted to `generic` | `PATCH /api/settings` operator whitelist omitted webhookType | Validate/persist webhookType; UI save verified (`122c20d`) | fixed |
| OPS-02 | `POST /api/agents` ignored `teamIds`; team-visibility agent visible tenant-wide | createAgent never parsed teamIds | Validate/persist teamIds (same-tenant teams); visibility tested (`122c20d`) | fixed |
| OPS-03 | Standard SMTP 587 refused AUTH: `Must issue a STARTTLS command first` | `SmtpClient` had implicit TLS/plain only, no STARTTLS | STARTTLS upgrade after EHLO + re-EHLO; real Ethereal account: server notification email received, verified via IMAP (`6c655c8`) | fixed |
| OPS-04 | Public webhook delivery not verified | No public receiver configured | `OperatorNotifier` POST to `https://httpbin.org/post` (generic/feishu) 200 + echoed payload; server path verified against remote Ubuntu sink | verified |
| OPS-05 | OS desktop notification visual not confirmed | Needed visible desktop + permission | Visible Edge granted permission, background tab unread triggered real `new Notification` in 3s; full-screen screenshot captured Windows toast (`desktop-toast-1.png`) | verified |
| OPS-06 | `npm run verify` failing | 4 unused vars/imports, 17 prettier-unformatted files | Cleaned/formatted; `npm run verify` green (`b06676b`) | fixed |
| OPS-07 | Documented `decentralized:node`/restore scripts missing on matrix branch; wrong default web dir | Scripts only on lite branch; default preferred `web/dist` | Restored launcher/restore + npm script; prefer `web/decentralized`; standalone host/UI/tabs/agent/backup/restore verified (`e915f69`) | fixed |
| OPS-08 | Matrix package/installer rebuild with latest code | Verification | `package-matrix.mjs` 42 files checksums verified; `package-matrix-installer.ps1` built 79.91MB setup.exe (`8CA727...`) | verified |
| OPS-09 | Runtime host execution end-to-end | Unit-only coverage | Registered host, ran `runtime-host.mjs` echo, agent DM reply `REMOTE-ECHO[...]` in 1s; revoked/cleaned | verified |
| OPS-10 | Node pairing / re-pair / peer agent live flows | Multi-host state | Pair, peer reply 1s, peer task done 1s, re-pair recovery (RT-09) | verified |
| OPS-11 | Several settings buttons/policies API-only | Coverage gap | Live UI tests: policy selects, room budget/leader, backup, workspace refresh/snapshot, pairing code, runtime host register/revoke, org create/sync, global controls, user mgmt, teams, session revoke/logout, approvals, search/mentions, admin oversight, activity filter, mobile | verified |
| OPS-12 | Org admin buttons shown to non-admin UI | UI didn't check role | `canAdmin` hides org admin/guest/management controls; backend FED-11 (`9fd1094`) | fixed |

## 6. Test/Ops Environment Notes

- **Write limit** 120/min/IP and **login limit** 5 failures/10min can return 429 in fast test scripts; pace requests/reuse browser cookies.
- **Visible Edge window** previously shrank to 300×400 (mobile breakpoint); relaunch with `--window-size=1480,1000`.
- **Shared dataDir layouts**: don't derive module paths from `<dataDir>/../..`; use `import.meta.url` (RT-01).
- **Restarts**: refresh browser bundle after deploy; federation redelivery takes seconds; hard-kill resume may take seconds with many runtimes.
- **SMTP testing**: use disposable Ethereal accounts only; restore start script and delete temp credential files; never print passwords.
- **Self-tester sandbox**: use a repo copy/independent git, then apply verified fixes and tests to main branch.

## 7. Maintenance Rules

- Add an entry for every bug/behavior discovery (symptom/root cause/fix/verification/commit); update affected docs and add regression tests; add ADRs for design decisions.
- Current baseline: `npm run verify` (app 552 / engine 168 / lint / prettier / web build), `t1_im.mjs` 27/27, `t2_perms.mjs` 23/23, plus live two-host Matrix/Lite/packaging/notifications/OS-notification checks.


## Addendum (synced from matrix branch 2026-12-18; lite backport pending)

- **IM-14 Read mentions auto-clear**: matrix branch `/api/mentions` defaults to unread only (`?all=1` for history); lite backport pending.
- **IM-15 Local tenant vs federated org**: matrix branch moved org network out of Settings to a dedicated `#/org` page, renamed Settings tenant section to Local Tenant, and verified only admins can change roles (`PATCH /api/users/:id` non-admin 403); see matrix `docs/roles-and-teams.md` §6 and ADR-022.
- **OPS-13 Login sessions in Settings**: matrix branch moved sessions to Profile → Login Sessions modal; full Settings redesign is on the roadmap.
- **Decisions**: keep loose permissions by default (no tightening, `fullAccess=true`, ADR-021); two-way Feishu interaction is a future requirement; i18n, composite roles and UI redesign remain on the roadmap.

- **RT-15 (matrix branch) new agents could not see org hosts after networking**: matrix branch now supports `hostId=org:<hostId>` executing locally on org hosts via signed `/api/net/exec/turn` (owner stays local creator; `AGENT_IM_ORG_REMOTE_EXEC=0` disables); lite branch has no Matrix federation/org-host execution—reference only.


## Review remediation sync (2026-12-18, from matrix branch)

- The matrix branch addressed both 2026-12-18 review reports: standalone defaults to loopback + `AGENT_IM_DEC_API_TOKEN` required for non-loopback, redacted online export with no private keys, fail-closed corrupt state preserved as `.corrupt-*`, sender/receiver shared-org and room-membership sync filtering (removed hosts cut off at exit event), open-room join actor binding/invitePolicy whitelist, org remote execution disabled by default with target-host opt-in allowlist + config whitelist + concurrency cap, Guest downgraded to experimental with login entry removed, standalone tasks default `createdBy=master`/claim release + bounded retries/expired-lease reclaim, directory pruning for removed hosts, signed org events/invitations with nonce+query requests, tenant user checks, WSL per-address proxy, script/frontend fixes; see matrix `docs/issue-log.md` "Review remediation (2026-12-18)". **These fixes are not yet backported to shared code on the lite branch**; future backports must be verified against matrix tests/docs and recorded here.
- **Record-keeping rule (from 2026-12-18)**: every change/fix/requirement/decision/test/deploy must be written into issue-log/requirements/decisions and related docs (bilingual; see matrix `docs/development.md` Documentation & Record-Keeping Rules); unresolved items must be listed explicitly.
