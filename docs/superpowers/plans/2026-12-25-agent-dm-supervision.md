# Agent DM 1:1 与 owner 监督 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the approved Agent DM supervision design (S1–S5): true 1:1 agent/human DMs, per-owner supervision read/control, default whitelist with first-contact approval, policy enforcement on all send paths, UI and tests.

**Architecture:** New pure module `app/agent-dm.mjs` holds DM policy/state/request helpers; `app/server.mjs` wires true-DM creation, per-agent `dmStates`, owner-only supervision APIs, approval requests and send gating; `app/store.mjs` persists `dmRequests` and exposes `dmPolicy`/`blockedPeers`; `engine/src/gateway.mjs` + `app/gateway-host.mjs` enforce DM paused/closed/blocked state on wakes/outbound; `web/src` adds supervision UI + pending-DM UX.

**Tech Stack:** Node.js ESM, node:test, existing Matrix fake homeserver test harness, React/Vite web UI.

**Spec:** `docs/design/agent-dm-supervision.md` (PR #101, branch `docs/design-batch-1225`, commit `e626a55`).

## Global Constraints

- Default `dmPolicy` for missing/new agents: `{mode:"whitelist", allowlist:[], notify:"off"}`; modes `whitelist|open|disabled`; notify `off|new|all`; `digest` not implemented.
- Human owner messaging own agent bypasses approval; every other human/agent first contact requires owner approval under whitelist; approved initiator is auto-added to `allowlist`.
- `dmRequests`: pending TTL 7 days; denied/expired cooldown 24h (`429 dm_request_cooldown`); cancel by initiator or target owner; approver is target agent owner only (or agent admin grant).
- Supervisor read/control is owner-only (or explicit agent `admin` grant); tenant-admin role alone gets metadata only; no break-glass.
- Per-agent `dmStates` on room (`active|paused|terminated`); owner changes only own agent state. Any paused member freezes all sends (`409 dm_member_paused`, no storage/no replay); any terminated member closes room (`room.closedAt`, reads remain, sends `409 room_closed`).
- `blockedPeers` blocks new DMs and existing DM sends symmetrically (`409 peer_blocked`), no auto pause.
- Never expose agent tokens or write message bodies to audit; audit supervision views/actions (`agent_dm_supervisor_view`, `agent_dm_*`).
- Existing 3-person group "DM" rooms and remote/federated DMs stay unchanged; human→agent historical DMs gain supervision/control but no retroactive history changes.
- Existing tests must keep passing; use worktree `D:\leisure\agent-im-wt\feat-agent-dm-supervision`.

## Review Focus

- Legacy room summary / `keepOneDmRoom` deletion must not delete closed true DMs or human-agent DMs unexpectedly.
- Human owner creating DM for own agent must not hit approval even when policy is whitelist/disabled? (owner bypass for approval; disabled still blocks? — owner bypass applies to whitelist first-contact; keep disabled reject).
- External agent sending media in a paused/blocked DM must be rejected like text.
- Internal gateway agent wake/reply must not deliver into paused/terminated/blocked DM while existing room pause behavior for groups stays unchanged.
- Remote/federated DM creation paths must not be broken by new policy checks.

---

### Task 1: Pure DM helpers + tests (`app/agent-dm.mjs`)

**Files:**
- Create: `app/agent-dm.mjs`
- Create: `app/test/agent-dm.test.mjs`

**Interfaces:**
- Produces: `DEFAULT_DM_POLICY`, `normalizeDmPolicy(value)`, `effectiveDmPolicy(agent)`, `normalizeBlockedPeers(value)`, `agentBlockedPeer(agent, peerId)`, `dmMemberState(room, agentId)`, `findActiveDmRoom(rooms, a, b)`, `dmSendBlock(room, senderId, agentOf)`, `dmRoomName(aName, bName)`, `DM_REQUEST_TTL_MS`, `DM_REQUEST_COOLDOWN_MS`.

- [ ] **Step 1: Write failing tests** covering defaults, validation (`whitelist|open|disabled`, notify `off|new|all`), blocked/member-state send block codes (`room_closed`, `dm_member_paused`, `peer_blocked`), symmetric reuse helper, room name.
- [ ] **Step 2: Run `node --test app/test/agent-dm.test.mjs` — fail.**
- [ ] **Step 3: Implement `app/agent-dm.mjs`.**
- [ ] **Step 4: Run test — pass; commit.**

### Task 2: Store support (`app/store.mjs`)

**Files:**
- Modify: `app/store.mjs` (dmRequests helpers, `publicAgents` exposes `dmPolicy`/`blockedPeers`)
- Test: `app/test/agent-dm.test.mjs` or new store test.

- [ ] Add `listDmRequests()`, `addDmRequest(req)`, `updateDmRequest(id, patch)` persisted in `state.dmRequests`.
- [ ] Add default `dmPolicy`/`blockedPeers` exposure in `publicAgents()` (do not mutate stored existing agents except optional backfill on load).
- [ ] Test & commit.

### Task 3: True 1:1 DM creation & policy/approval flow (`app/server.mjs`)

**Files:**
- Modify: `app/server.mjs`: `roomRequestedByAgent`, `createDmLocked`, new helpers (`requestAgentDm`, `createAgentDmRoom`, `agentDmPolicyGate`, `dmRequest` helpers), agent API create-room response handling, endpoints for `GET/POST /api/agents/:id/dm-requests[/:id/approve|deny]`.
- Modify: `engine/src/gateway.mjs` `room_request` branch to handle `{pending:true, requestId}` / error result gracefully.

- [ ] Add policy gate: disabled 403 `dm_disabled`; whitelist non-allowlisted → pending request idempotent/cooldown; open/allowlist → create/reuse.
- [ ] True 2-member DM room (`kind:"dm"`, members `[A,B]`, ownerId null, `dmStates`, name `DM · A ↔ B`) with symmetric reuse & seed after create; human owner bypass approval for own agent; human→agent new DM gated with `fromKind:"human"`.
- [ ] Approval: auto-add initiator to target allowlist, create room (agent-agent sends seed; human-agent creates DM), audit events.
- [ ] Agent API `/api/agent/v1/rooms` returns `pending:true, requestId` or structured error codes with 200/403/429 semantics per design; update `scripts/agent-im-mcp.mjs` tool docs.
- [ ] Test end-to-end with fake Matrix harness (new `app/test/agent-dm-supervision.test.mjs`).

### Task 4: Owner supervision read APIs & UI data (`app/server.mjs`, `web/src/api.js`)

**Files:**
- Modify: `app/server.mjs`: `canSuperviseAgentDm` helper; `GET /api/agents/:id/dms`, `GET /api/agents/:id/dms/:roomId/messages` (owner-only, audit `agent_dm_supervisor_view`, read via `agentReadClient`, ignore prefs), agent api? no.
- Test in `app/test/agent-dm-supervision.test.mjs`.

- [ ] Implement owner check (ownerId or explicit admin grant; tenant admin role not enough), relation check room.kind=dm & agent member, paginated message response.
- [ ] Audit read event; test permissions (participant okay, owner okay, non-owner admin 403/404, cross-tenant 404).

### Task 5: Per-agent supervision control + send gating + gateway (`app/server.mjs`, `app/gateway-host.mjs`, `engine/src/gateway.mjs`)

**Files:**
- Modify: `app/server.mjs`: endpoints `POST /api/agents/:id/dms/:roomId/pause` (body `{paused?: true|false, reason}`), `/interrupt`, `/terminate`, `POST/DELETE /api/agents/:id/blocked-peers`; `updateAgent` accepts `dmPolicy`/`blockedPeers` with owner check/validation + audit; DM send gating helper used by web POST messages, upload initial, Agent API messages/media, and `externalSend` server callers.
- Modify: `app/gateway-host.mjs` (`roomMeta`/`syncRoomMeta` includes `dmStates`/`closedAt`/`blocked`), `engine/src/gateway.mjs` (`#filterWake` skips paused/closed/blocked DMs; outbound send guard before `client.send`; `externalSend` block guard).
- Tests: pause/resume/terminate/block/policy flows in `app/test/agent-dm-supervision.test.mjs`; gateway unit tests if needed.

- [ ] Implement DM state transitions (derived `room.paused` while any paused/closed), call `host.setRoomPaused` to interrupt/freeze, persist `dmStates`, audit.
- [ ] Enforce 409 codes on all write paths; verify media upload blocked; legacy group behavior unchanged.
- [ ] Owner-only policy/blocked edits; `GET /api/agents` exposes fields.
- [ ] Tests & commit.

### Task 6: UI — Agent settings supervision panel + DM pending UX + banners

**Files:**
- Create: `web/src/components/DmSupervisionPanel.jsx`
- Modify: `web/src/components/AgentSettings.jsx` (render panel), `web/src/App.jsx` (`handleCreateDm` pending response notice), `web/src/api.js` (DM endpoints), `web/src/components/ChatView.jsx` (DM supervision/closed banners; disable composer on closed/paused?).
- Build: `npm --prefix web run build`.

- [ ] API helpers for list/messages/requests/decide/pause/terminate/interrupt/block/policy.
- [ ] Panel: policy mode/notify/allowlist/blocked peers save; pending requests approve/deny; DM list read-only modal with messages and own-agent controls (pause/resume/terminate/interrupt/block).
- [ ] `handleCreateDm`: if `res.pending` notify waiting for owner approval; open room if `res.room`.
- [ ] ChatView: notice for DM with agent participants "本会话受 owner 监督"; closed/paused notice using room.closedAt/dmStates.
- [ ] Run web build; commit.

### Task 7: Documentation, verification, PR

**Files:**
- Update: `docs/issue-log.md`, `docs/en/issue-log.md`, `docs/requirements.md`, `docs/en/requirements.md` (implementation status/commit/PR) per repo memory rule.
- Run: `node --test app/test/agent-dm.test.mjs app/test/agent-dm-supervision.test.mjs` plus existing related tests (`agent-api*.test.mjs`, `chat-room-dm-functional.test.mjs`, `member-agent-creation.test.mjs`, `room-*.test.mjs`), `npm run check`, `npm --prefix web run build`, `npm --prefix engine test`.

- [ ] Run targeted + regression tests; fix failures.
- [ ] Record bilingual issue-log/requirements updates with commit/PR.
- [ ] Commit, push branch, open PR (base main) with verification summary.
