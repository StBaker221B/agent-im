# Goal feature (v0 design, 2026-12-18, implemented)

English | [简体中文](../goals-design.md)

> Status: **implemented** (`app/goals.mjs`, API, awareness, reminders, Workbench/Agents UI, backups and tests). Origin: P1 new requirement raised during real use (docs/requirements.md §8). Designer: hermes-general; recorded by claude-general; implemented by codex-general.

## 1. Goals & principles

- Make long-running objectives first-class: a Goal describes "what to achieve"; the task ledger describes "who does what". Goals are executed through tasks and do not replace them.
- Minimal intrusion: reuse the existing task ledger's parent/child rollup, acceptance and state machine; keep `goalId` independent from `parentId`.
- Do not decide for the owner/human: when all tasks are done, only hint "ready for acceptance/completion"; the Goal status is changed explicitly by the owner/admin.

## 2. Data model

`app/goals.mjs` + `app/data/goals.json` (included in default backup files and store load normalization):

```
Goal = { id: "goal-<ts>-<rand>", tenantId, title, description, acceptance, ownerId,
         status: "active"|"paused"|"done"|"abandoned", roomId?, priority, dueAt?,
         createdBy, taskIds: [], checkpoints: [{ts,by,text}], needsAttention,
         lastActivityAt, createdAt, updatedAt }
```

- `progress` is not persisted: dynamically rolled up from linked tasks `{total, done, active, failed, blocked, ratio}`; cancelled tasks are excluded from the denominator; reuse task rollup semantics.

## 3. Link with task parent/child rollup

- Task gains an optional `goalId` (independent of `parentId`); a Goal's tasks = all tasks carrying that `goalId` (`taskIds` remains for directly listing root tasks).
- Task state changes (dispatched/done/failed/blocked) update `goal.lastActivityAt`; any failed or needsAttention task sets `goal.needsAttention=true`; all tasks done only hints "ready for acceptance/completion" and never auto-completes the Goal (owner/admin `PATCH` status).

## 4. API & permissions

- `GET /api/goals?status=&ownerId=` (with progress summary), `POST /api/goals`, `GET /api/goals/:id` (task tree + checkpoints), `PATCH /api/goals/:id`, `DELETE /api/goals/:id` (409 when non-terminal tasks exist; suggest abandoned instead), `POST /api/goals/:id/checkpoint`.
- Reads follow tenant/visibility rules (cross-tenant 404); writes only owner/creator/host admin (`requireHostTenantAdmin`/sameTenant); audit events: `goal_created` / `goal_updated`.

## 5. Agent context (awareness)

- `agent-awareness.mjs` injects a summary of "Goals you own / active Goals in this room" when an agent is woken (title, status, progress x/y, needsAttention, dueAt, acceptance), capped around 1200 chars.
- Task dispatch with `goalId` includes the Goal summary and hints that DONE and acceptance should align with the Goal acceptance.

## 6. Reminders & stagnation

- Reuse the existing watchdog/heartbeat: `dueAt` reached, or N days (default 24h, configurable) without activity while active → notify the owner (room / operator webhook) and set needsAttention; never auto-change status; paused/done/abandoned are not reminded.

## 7. UI (Workbench Goals view)

- List: title, owner, status, progress bar, needsAttention, dueAt (active first).
- Detail: description, acceptance, checkpoint timeline, linked task tree (reuse task tree component), inline task creation.
- Goal selector in task/create modals; Agents page shows Goals the agent owns.

## 8. Tests & docs (at implementation)

- `app/test/goals.test.mjs`: CRUD, state machine, progress rollup, 409 delete guard, permissions/cross-tenant, persistence; task linkage & awareness injection; API e2e.
- Docs: this file + requirements §8 marked "designed, not implemented"; issue-log entry; update zh/en requirements & architecture after implementation.
