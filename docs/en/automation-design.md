# Automation Rules / Workflows Design (v0.1 review revision; phases 1–4 backend and settings UI implemented)

English | [简体中文](../automation-design.md)

> Status: **phases 1–4 backend and the Settings UI are implemented** (rule store/CRUD, schedule/task/webhook events, five action types, webhook secret generation/rotation, public inbound signature/replay/rate-limit handling, persistent run history and paged audit, idempotent dedupe, causation loop prevention, hardened outbound requests, and Settings › Automation rules management; see issue-log IM-64/IM-69/IM-75/IM-80/IM-92). Independent review returned “conditional pass”; all 6 must-fix items and related suggestions are incorporated. Dry-run and manual retry remain later work. Source: P2 item in `docs/requirements.md` §8.

## 1. Goals and Principles

- **Automate repeatable actions**: when an event occurs and conditions match, run a fixed action sequence. Agents remain responsible for judgment, collaboration, and tool work.
- **Explainable, disarmable, auditable**: every rule reads as “When …, if …, do …”. Each trigger produces a run with per-step results, and an admin can disable it immediately.
- **Reuse existing mechanisms**: scheduling reuses the task scheduler; messages reuse Matrix normalization and `mentionIdsIn`; tasks reuse TaskStore transitions and dispatch eligibility; notifications reuse OperatorNotifier; audit reuses `audit.jsonl`; backups reuse the current manifest.
- **Loop-safe and least-privilege by default**: automation-created messages/tasks/wakes do not retrigger automation by default; v0 is admin-only and never impersonates a human or Agent.
- **Linear rules first**: v0 has one trigger, an AND-list of conditions, and ordered actions. No arbitrary scripts, branching/loops, parallel fan-out, or third-party OAuth.

## 2. v0 Scope

### Included

- Triggers: cron/interval schedule, task events, message keywords/`@`, attachment arrival, inbound webhook.
- Conditions: `eq` / `neq` / `contains` / `in` / `exists` over normalized event fields, up to 10, all must match.
- Actions: post to a room, create a task, dispatch an existing linked task, inject an internal Agent wake, call an outbound webhook.
- Enable/disable, manual dry-run/run, dedupe, run history, failed-step retry, rate limits, audit, and backup.

### Not Included

- User JavaScript, template helpers, regex, network fetching, or database queries.
- Branching, loops, parallel actions, sub-workflows, or manual approval steps.
- Cross-tenant rules, org-shared rules, or synchronizing rule definitions through Matrix/federation.
- Email actions, two-way Feishu callbacks, arbitrary custom HTTP headers, or a credential proxy.
- Attachment OCR/content analysis or Agent-authored rules.

## 3. Data Model

Add `app/automations.mjs` and persist two files:

- `data/automations.json`: rule definitions, strictly normalized on load, fail-closed on corruption.
- `data/automation-runs.json`: bounded run history (default 30 days and 5000 records, configurable), atomically written.

Both files enter the default backup/init/restore manifests.

```text
AutomationRule = {
  id: "auto-<ts>-<rand>",
  tenantId,
  name, description,
  enabled,
  trigger: { type, config },
  conditions: { all: [{ path, op, value }] },
  actions: [{ type, config }],
  ownerId, createdBy,
  revision: 1,
  createdAt, updatedAt
}

AutomationRun = {
  id: "arun-<ts>-<rand>",
  ruleId, ruleRevision, ruleName, tenantId,
  trigger: { type, sourceEventId, occurredAt, summary },
  status: "queued"|"running"|"succeeded"|"partial"|"failed"|"skipped",
  dedupeKey, rootRunId, parentRunId?, chainDepth,
  startedAt, finishedAt, errorCode?, errorMessage?,
  steps: [{
    index, actionType,
    status: "pending"|"succeeded"|"failed"|"not_run"|"skipped",
    targetSummary, startedAt, finishedAt, errorCode?
  }]
}
```

- Runs snapshot rule name and revision so history survives rule edits/deletion.
- History never stores full message text, raw webhook bodies, or secrets; only redacted summaries, target IDs, results, and error codes.
- Rule/run IDs are globally unique; every read and write checks `tenantId`.

## 4. Event Model and Triggers

The service publishes one normalized `AutomationEvent`; publish only after the domain state is persisted, so failed/rolled-back operations cannot cause side effects.

```text
AutomationEvent = {
  id, tenantId, type, occurredAt,
  actor: { kind: "human"|"agent"|"system", id? },
  roomId?, taskId?, goalId?, agentId?,
  data: {...allowlisted fields...},
  origin: {
    source: "live"|"automation"|"automation_effect",
    ruleId?, runId?, rootRunId?, chainDepth
  }
}
```

### 4.1 Schedule

- `schedule` supports five-field cron (IANA timezone) or `intervalMinutes >= 1`, exactly one.
- Reuse the 30-second scheduler tick and the cron/timezone evaluation semantics in `app/tasks.mjs`; minimum resolution is one minute. Compute slots in UTC while preserving configured timezones and DST behavior.
- After downtime/restart, missed slots coalesce into **only the current slot**; no burst catch-up. One rule produces at most one run per tick.
- The dedupe key contains rule ID + UTC slot, so repeated ticks/restarts cannot repeat a slot.

### 4.2 Task Events

- Types: `task.created`, `task.dispatched`, `task.done`, `task.failed`, `task.blocked`, `task.awaiting`, `task.cancelled`.
- Events derive from persisted TaskStore transitions; add a persisted monotonic Task `revision` (1 on creation). Every persisted TaskStore mutation path (create/update, dispatch, claim/release, status, verify, rollup/reconcile, recover, etc.) increments it once after a successful write; event ID is `task:<taskId>:<revision>`. A potentially colliding `updatedAt` is not a substitute.
- Filters: `roomId`, `goalId`, `ownerId`, `status`, `kind`, `priority`, `needsAttention`.
- Ordinary edits do not emit transition events; only real status/attention changes do.

### 4.3 Message and Attachment Events

- `message` handles new inbound `m.room.message` only; edits, redactions, reactions, and internal self-check prompts do not trigger by default.
- Filters: room set, sender kind (human/agent/system), message type, literal keyword list (case-insensitive by default), and mentioned member IDs.
- `attachment` is a typed projection filtered by room, MIME type, and byte size. `data` is fixed as `{roomId,senderId,eventId,partIndex,filename,mimeType,bytes}`. One file in today’s one-attachment message uses `partIndex=0`; future multi-file messages emit one event per file with ID `<eventId>:<partIndex>`, avoiding first-file-only handling or duplicate triggers.
- Keyword matching runs on Unicode-normalized plain text. v0 has no regex (avoiding ReDoS), max 20 keywords × 100 characters.
- Tenant/room membership and mentions are resolved first; deleted accounts, redacted messages, and internal prompts never enter automation.

### 4.4 Inbound Webhook

- Each webhook trigger has an unguessable `publicId` and its own HMAC secret. The secret lives in `secrets.json`; the rule stores only a reference.
- Public endpoint: `POST /api/automation-hooks/:publicId`, no user session. Requirements:
  - `Content-Type: application/json`, JSON object body, max 64 KiB;
  - `X-AgentIM-Timestamp`: Unix seconds or milliseconds within ±300 seconds of server time;
  - `X-AgentIM-Signature: sha256=<HMAC-SHA256(secret, timestamp + "." + rawBody)>`;
  - `X-AgentIM-Event-Id` as idempotency key; when absent, use SHA-256 of canonical body and dedupe for 10 minutes.
- Invalid signature/timestamp/body and duplicate events produce redacted audit records and never create a new run. Duplicates return `200 {"ok":true,"duplicate":true,...}`, verification failures return uniform `401 {"error":"webhook_rejected"}`, oversized bodies return 413, and rate limits return 429.
- The public route allowlist matches only this exact path and `POST`; it is not a wildcard authentication bypass, has no wildcard CORS, and never uses cookies for authorization. Reject a `Content-Length` above the global 64 KiB cap before reading; for chunked/unknown length, abort as soon as the stream reaches 64 KiB. A smaller rule-specific `maxBytes` is enforced against actual bytes after signature verification so unauthenticated 413/401 differences cannot enumerate rule configuration. Cap JSON nesting at 8 and reject array/non-object roots.
- Compare HMACs with `crypto.timingSafeEqual` over equal-length digests. An unknown `publicId` computes with a dummy secret so the path matches; external failures return a uniform `401 {"error":"webhook_rejected"}` (only rate limits use 429 and oversized bodies use 413). Details go only to redacted audit, preventing trigger enumeration and reason disclosure.
- Limit before signature verification or run creation: 60/min per `publicId` and 120/min per source IP; 10 signature/timestamp failures per `publicId+IP` in 5 minutes cause a 5-minute backoff (429). Counters stay in memory and are periodically pruned; raw IPs are stored in neither run history nor audit.
- Secret references are `automation.webhook.<ruleId>.<triggerId>:<generation>`. Rotation writes the new generation, then atomically commits the rule revision/reference; the old generation becomes invalid immediately after commit and is removed asynchronously. Secrets are shown once on create/rotate and never returned on reads.

## 5. Conditions and Templates

- Conditions read only allowlisted event paths (for example `trigger.task.status`, `trigger.message.text`, `trigger.webhook.payload.env`); no prototype paths, index expressions, or arbitrary property access.
- Operators: `eq`, `neq`, `contains`, `in`, `exists`, `gt`, `gte`, `lt`, `lte`; the comparison operators apply only to bounded numeric fields (for example attachment bytes or priority). All conditions are ANDed, max 10.
- Templates allow fixed placeholders such as `{{trigger.task.title}}`, `{{trigger.message.senderName}}`, and `{{rule.name}}`; no JavaScript or Handlebars helpers.
- Hard output limits: room message 8 KiB, task title 200 chars, task description 8 KiB, wake prompt 4 KiB, webhook JSON 64 KiB.
- Condition/template evaluation failure marks the run `skipped` (`condition_error`) and executes no action.

## 6. Actions

### 6.1 `room.message`

- Fields: `roomId`, `textTemplate`, `mentions` (member IDs), optional `threadId`.
- At save and execution time verify the room is in the rule tenant and accessible to the rule owner; every mention must be a room member.
- After rendering, run the same textual `@` resolver used by ingestion to build the final mention set: union configured `mentions` with uniquely resolved `@handle` values from the text. Any `@token` that cannot uniquely resolve to a current room member fails the action with `unresolved_mention`; it must never silently wake someone or leave a dangling mention. `m.mentions` and visible text must match.
- Send as an automation service identity; metadata carries `com.agentim.automation_id` / `automation_run_id`, and clients show an “automation” badge rather than impersonating a human or Agent.
- Deterministic Matrix transaction ID from `runId + actionIndex` gives idempotent redelivery.

### 6.2 `task.create`

- Reuse `POST /api/tasks` fields and validation: title, description, acceptance, room, owner/assignee, Goal, priority, due date, dependencies, etc.
- Optional `dispatchNow` (default false) uses existing dispatch eligibility (not paused, room membership, workspace/claim rules) and never bypasses approvals or blockers.
- The Task carries `origin = { kind: "automation", ruleId, runId, actionIndex }`; the origin key creates at most one task.

### 6.3 `task.dispatch`

- Dispatches the task associated with the current event or a specified same-tenant pending task; fields `taskId` (may come from event) and optional `agentId`.
- Recheck status, tenant, room membership, Agent visibility/active/not-paused, dependencies/children/claim eligibility at execution time.
- Calls existing `dispatchTask`; no parallel dispatch state machine. Terminal/already-dispatched tasks are idempotent no-ops.

### 6.4 `agent.wake`

- Fields: `agentId`, `roomId`, optional `promptTemplate`.
- Gateway/scheduler injects an internal `intent=automation` prompt visible only to the target Agent in that turn; never posted to Matrix. It includes rule name, event summary, `rootRunId/parentRunId/chainDepth`, and states that sender is not a room member.
- Verify Agent is active, not paused, same tenant, and in the room; the same `runId + actionIndex` wakes once.
- If the Agent is busy, use existing per-agent coalescing. Automation cannot preempt/interrupt a running turn.
- The internal prompt’s automation causation must propagate through the turn: gateway marks Matrix replies, task creation/transitions, and other effects from that turn as `origin.source="automation_effect"` with the same `rootRunId/chainDepth+1`. A reply that mentions another member or creates/advances a task therefore still cannot match rules by default; tagging only the direct action message is insufficient.

### 6.5 `webhook.post`

- Only `POST` to an HTTP(S) URL; reject URL credentials, non-standard port policy, arbitrary sensitive headers, proxy environment variables, and non-JSON types. Save uses the common validator, but execution must use a dedicated `safeOutboundWebhookFetch`, never bare `fetch`.
- At each execution, `safeOutboundWebhookFetch` resolves A/AAAA. Unless the exact `host:port` is in the host-level allowlist, reject loopback, unspecified, link-local, multicast, reserved, metadata, IPv4 private ranges (10/8, 172.16/12, 192.168/16), IPv6 ULA (`fc00::/7`), and other non-public addresses. Reject if **any** resolved address fails; connect to the selected pinned address while preserving Host/TLS SNI to prevent DNS rebinding; do not follow redirects.
- Deployments that truly need LAN webhooks may configure `automation.outboundWebhookAllowlist` (exact `host:port`, default empty) only from host-admin settings; rule authors cannot widen it. Recheck the pinned IP at connect time, cap/discard response reads at 64 KiB, and use a 5-second timeout.
- The rendered JSON body is at most 64 KiB; send `Idempotency-Key: <runId>:<actionIndex>`. Message text, task descriptions, and other `sensitive` event paths are unavailable to outbound templates unless the rule explicitly sets `allowSensitivePayload:true`; save/run require confirmation and audit.
- 2xx succeeds; timeout/429/5xx may retry; other 4xx do not. Receivers that ignore the key must accept at-least-once delivery.
- **Shipping gate**: if `safeOutboundWebhookFetch`, DNS pinning, all private-range blocking, redirect blocking, response caps, and tests are not complete, M2 does not expose `webhook.post`. It must not fall back to the literal-only `validateOutboundWebhookUrl`.

## 7. Execution Pipeline

1. Domain code commits state, then publishes `AutomationEvent`.
2. Match enabled same-tenant rules with the same trigger type.
3. Evaluate conditions against the current rule revision, compute stable `dedupeKey`, atomically write a `queued` run; duplicates return the existing run.
4. If the rule already has a `queued/running` run, record this run as `skipped` (`rule_busy`); do not queue it.
5. Initialize actions as `pending`, then run sequentially; recheck permissions/target existence per action and persist each step. On failure, stop by default, mark remaining steps `not_run`, and finish `partial` if earlier actions succeeded, otherwise `failed`.
6. Persist final state and audit; failure never rolls back completed side effects.

Retry:

- `POST /api/automation-runs/:id/retry` never repeats `succeeded` steps; starting at the first `failed`, restore that and following `not_run` steps to `pending`, then continue in order. Permanent 4xx/authorization/validation errors may be retried only after a human changes the target; they never auto-retry.
- Every adapter uses the stable idempotency key in §6; outbound webhooks explicitly remain at-least-once.
- Automatic retry covers only timeout/429/5xx, at most two backoffs (5s, 30s); validation/authorization/400/404 do not retry.
- Startup recovery: `queued` runs stay `queued` and re-enter the queue (become `skipped` if their rule was disabled/deleted); `running` runs become `failed(errorCode="interrupted")`, retryable by key. If a rule has a recoverable `queued/running` run, new triggers still record `rule_busy`, but the existing run is never deleted or permanently skipped.

## 8. Dedupe, Limits, and Loop Prevention

- Dedupe keys:
  - schedule: `ruleId + UTC slot`
  - task: `ruleId + task:<taskId>:<revision>`
  - message/attachment: `ruleId + Matrix eventId`
  - webhook: `ruleId + X-AgentIM-Event-Id` (or body hash)
- Keep dedupe records at least 7 days; run retention must not be shorter than the dedupe window.
- Both `origin.source="automation"` (direct rule actions) and `origin.source="automation_effect"` (Agent replies, tasks, and transitions produced by an automation-woken turn) do not match automation by default; explicit chained automation is future work.
- Causation propagates through action results, Matrix metadata, internal wake envelopes, and Task `origin`. Even with future explicit chaining, cap each chain at `chainDepth=2` and 8 runs; on limit, record `chain_limit` and stop. v0 records `loop_suppressed`.
- Max 200 rules per tenant, 10 actions per rule, 20 runs/minute per rule, 200 runs/minute per tenant.
- Use an in-process queue plus persisted run state, default concurrency 4; excess items stay `queued` and re-enter the queue after restart. `rule_busy` skips only the new trigger and never cancels an already queued run.
- Paused rooms keep their rules, but room-target actions skip with `target_paused`; task/wake actions also check Agent state.

## 9. Permissions, Audit, and Privacy

- v0 rule management is **host admin only** in the current tenant. Every `/api/automations*` management route must use `requireHostTenantAdmin` (never `requireAdminOrLocal`, which lacks the host-tenant guard); list/detail/CRUD/dry-run/run/retry/rotate/history share the same rule. Members get 403; cross-tenant gets 404. The public webhook endpoint is separate and verifies §4.4.
- Rule `ownerId` must be an active admin in the current tenant. If the owner is demoted, disabled, or deleted, automatically set `enabled=false` and audit `automation_owner_invalid`; never silently choose a new owner. A current host admin must PATCH a new owner and re-enable.
- Recheck target permissions at save, dry-run, and execution: accessible room, active/not-paused same-tenant Agent, visible same-tenant task.
- Audit rule changes, secret rotation, manual runs, and every run start/end/skip/failure:
  `automation_created|updated|enabled|disabled|deleted`, `automation_triggered`, `automation_run_started|finished|failed|skipped`, `automation_action_failed`, `automation_webhook_rejected`.
- Audit records only `ruleId/runId/actionIndex/type/status/errorCode/targetIds`, never message text, raw webhook body, signatures, or secrets. Internal Agent wakes never enter Matrix.
- Rule JSON rejects inline secrets/headers; inbound HMAC secrets go to the secret store. APIs are tenant-scoped and field-allowlisted.

## 10. API

| Method and path                                   | Purpose                                                                       |
| ------------------------------------------------- | ----------------------------------------------------------------------------- |
| `GET /api/automations?enabled=&trigger=`          | Admin lists current-tenant rules                                              |
| `POST /api/automations`                           | Create and validate trigger/conditions/actions/targets                        |
| `GET /api/automations/:id`                        | Rule detail and recent-run summary                                            |
| `PATCH /api/automations/:id`                      | Update fields and increment revision; enable/disable                          |
| `DELETE /api/automations/:id`                     | Delete rule; preserve run history                                             |
| `POST /api/automations/:id/dry-run`               | Validate sample event, conditions/templates/targets without side effects      |
| `POST /api/automations/:id/run`                   | Admin manual run (disabled rule requires explicit `force:true`)               |
| `GET /api/automations/:id/runs`                   | Page run history with `status`/`limit`/`cursor`; readable after rule deletion |
| `GET /api/automation-runs/:runId`                 | Step-level result                                                             |
| `POST /api/automation-runs/:runId/retry`          | Retry failed steps only                                                       |
| `POST /api/automations/:id/rotate-webhook-secret` | Rotate inbound webhook secret; old secret stops working                       |
| `POST /api/automation-hooks/:publicId`            | Public signed inbound webhook                                                 |

Create/update rejects unknown fields, oversized values, invalid cron/timezone, inline secrets, and unauthorized targets with stable 400/403/404/409 errors. History remains readable from run snapshots after `DELETE`; `GET /api/audit` filters by `kind/ruleId/runId` and exposes automation audit fields.

## 11. UI

- Location: **Settings → Automation & Notifications → Automation rules** (host-admin only); the entry shows enabled-rule and latest-failure counts, while non-admins have no entry and still receive 403 from the API.
- List: name, description, trigger/action summaries, enable switch, latest run status/time/error code and webhook Public ID; filters by trigger and enabled state; the empty state provides a primary “New rule” action.
- The editor is a scrollable modal drawer organized as “When / If / Then”: cron/interval schedules, task events, room messages and inbound webhooks; conditions show allowed paths and template placeholders; actions expose forms for `room.message`/`task.create`/`task.dispatch`/`agent.wake`/`webhook.post`; save runs the same cron/interval/length/condition-path/action validation as the backend.
- Run history opens in a dedicated dialog with status filtering, run status/time, step action, target summary and error code, plus cursor-based “Load more”; empty, loading and retry states are explicit.
- Webhook secrets are shown once in a dedicated dialog after create/change/rotate with Public ID, endpoint and copy action, then disappear from the list. Delete requires confirmation and states that history remains while already-sent actions cannot be undone.
- Complete states: loading skeleton (`role=status`), error reason + retry (`role=alert`), empty/filter-empty, disabled/busy states; dialogs trap/return focus, close on Esc and expose `aria-label`; mobile is single-column with no horizontal overflow.

## 12. Storage, Modes, and Operations

- Atomically write/version/validate `automations.json` and `automation-runs.json`; corruption fails closed and preserves `.corrupt-*`, never silently clearing rules.
- Add both files to backup/restore, `scripts/init-instance.mjs`, `scripts/build-clean-data.mjs`, and deployment docs; after restore, recompute the next schedule without replaying multiple missed slots.
- In Matrix federation mode rules live only on the control-plane host. Local inbound messages and local task transitions can trigger rules; remote Agents receive actions via existing task/Matrix paths.
- Rule definitions are not synchronized through Matrix/federation. Offline remote targets follow existing task/message retry semantics and record failure; do not invent a distributed queue.
- Lite/decentralized host does not replicate this engine in v0. A later version can reuse the model/action semantics but needs its own signed rules/event-ledger design.

## 13. Tests and Acceptance

- Unit: schema validation, cron/timezone/DST, conditions (including numeric comparisons)/templates, strict text-`@` resolution, dedupe keys, limits, causation propagation, revision snapshots, Task `revision` increments on every path, persistence/corrupt fail-closed, backup manifest.
- API/integration (fake Matrix + real server): `requireHostTenantAdmin` and cross-tenant 404; task event → `room.message` / `task.create`; schedule; message keywords and single/multi-file attachments; inbound webhook signature/expiry/replay/body limit/early stop/uniform errors/rate limits; `task.dispatch` permissions/eligibility; `agent.wake` never writes Matrix; outbound webhook 2xx/429/5xx/timeout/retry.
- Idempotency/recovery: duplicate Matrix event/task revision/schedule slot/webhook event produces one run; task creation and Matrix send use fixed keys; restart re-enqueues `queued` and marks `running` interrupted; manual retry restores `failed + not_run`; successful steps do not repeat.
- Loop tests: `agent.wake → Agent reply @ → message trigger` and `agent.wake → Agent creates/advances task → task trigger` are blocked by `automation_effect`; depth/8-run caps stop chains.
- Security: reject inline secrets, unauthorized targets, bad signatures/uniform unknown-publicId response, bad URLs/private ranges/DNS rebinding/redirects/oversized responses, and sensitive templates by default; audit contains no text/body/secret.
- Browser: admin create/edit/dry-run/enable/view run/retry failed step; non-admin has no entry and gets API 403; empty/error/mobile states work.
- Implementation completes `npm run verify`, adds bilingual issue-log entries, and receives an independent review before go-live.

## 14. Phases and Confirmed Decisions

1. **M1 core**: store + event bus + conditions/templates + schedule/task triggers + `room.message`/`task.create` + Task revision + API/audit/run history; complete host-admin, strict-text-`@`, baseline loop prevention, and recovery tests before shipping.
2. **M2 extension**: message/attachment/webhook triggers, `task.dispatch`/`agent.wake`/`webhook.post`, UI, recovery/retry. `agent.wake` requires full causation tests; `webhook.post` requires the hardened outbound adapter tests, otherwise it is omitted from the release.
3. **Later options**: delegate to room owners, configurable queue concurrency, explicit chained automation, email actions, cross-node sync.

## 15. Independent-review Remediation Record

This section records the handoff; it does not expand scope:

1. Loop prevention now propagates causation through Agent replies and task side effects.
2. Clarified `queued` recovery, `running` interruption, and `failed + not_run` manual retry.
3. `webhook.post` requires DNS pinning, all private-range blocking, no redirects, response caps, and an explicit LAN allowlist; omit the action until that adapter ships.
4. `room.message` strictly re-resolves rendered text `@`; non-members/ambiguity fail.
5. Inbound webhooks gain exact-route allowance, pre-read caps, constant-time verification, dummy-secret unknown IDs, uniform errors, rate-limit backoff, and atomic secret rotation.
6. Management APIs uniformly use `requireHostTenantAdmin`; rules auto-disable when the owner loses admin status.

Also incorporated non-blocking suggestions: numeric comparisons, typed attachment events, Task `revision` on every mutation path, sensitive outbound templates disabled by default, and reuse of existing cron evaluation. Confirmed v0 decisions remain: host-admin only, skip same-rule overlap, HMAC + time window + Event ID inbound webhooks, and no branching/loops/arbitrary HTTP fetch.
