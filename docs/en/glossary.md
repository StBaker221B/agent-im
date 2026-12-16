# Glossary

[简体中文](../glossary.md) | English

| Term | Definition |
|---|---|
| Participant | Unified entity for room members: human or agent; both have an address, display name, and history |
| Human / Admin | Multiple humans; admin manages users/approvals/backups for this tenant; humans can self-register (subject to tenant registration policy) |
| Agent | A participant with a permanent Matrix identity, agent home, session, budget, and role; not a single tool call |
| Agent home | `app/data/agents/<name>/`: workspace, sessions, knowledge, artifacts; identity is bound here, not to a process |
| Runtime / Adapter | Thin adapter that executes an agent turn: Claude Code / Codex / Hermes / OpenClaw / DSH / script |
| Gateway | IM bridge + scheduling/queue + policy + audit + session mapping + adapter invocation; makes no semantic decisions |
| Homeserver | Matrix server (default: local Tuwunel, `127.0.0.1:8008`) |
| Room / DM / Group | Matrix room; DM is a 2-person room, Group is a multi-person room; the product UI unifies them as conversations |
| Thread | Matrix thread; main message is in `main`; ThreadPanel can send/receive and paginate |
| Floor | Single-writer token for the same thread in classic mode (`AGENT_IM_BUS=0`); released after PASS/reply |
| Bus mode | `AGENT_IM_BUS=1`: mention-only wake-ups, per-agent parallel lanes, no cross-agent floor |
| Turn | One wake-up → runtime execution (may include multiple tool steps) → at most one final message; an IM-layer turn |
| Turn receipt | Turn record in `turns.json`: status, trace, tool calls, usage, sessionId |
| Wake / wakePolicy | Which messages wake an agent; `human_all` / `mention_only` / `mention_or_reply` / `all` / `digest` |
| Attention | Attention level of the current message for an agent: direct_mention / reply / task_owner / ambient |
| Triage | Zero-cost rule check before running a full turn (ack/cooldown/hourly caps, etc.) |
| Intent | Message intent: chat/proposal/question/answer/decision/task/status/done/blocked/failed/... |
| PASS | The agent determines there is no added value; produces no Matrix message and ends the turn |
| ACK | Acknowledge receipt of a message without sending a message: `ACK: <messageId>` |
| Session / sessionScope | Persistent runtime session; `room` (default, separate per room/thread) or `agent` (shared across rooms) |
| Handoff / compact | Write a summary to `knowledge/handoff-latest.md` and restart the native session; a deterministic summary, not the provider's native compact |
| Task / task ledger | Persistent task in `tasks.json`: status/owner/room/dueAt/recurrence/dependencies/checkpoint/acceptance/claim |
| Work item / work graph | Task view and task-relationship projection in the workbench (parent task, dependencies, dispatch, task rooms) |
| Claim / Lease | Task claim record `{agentId,workspaceId,mode,epoch,leaseUntil}`; rw is exclusive, ro is shared |
| Workspace | Working-directory record for a `local | git | folder | orca` provider in `state.json.workspaces` |
| Snapshot / Artifact | Bounded workspace snapshots and artifact records (`app/artifacts.mjs`) |
| Intake | Intake advisor: restates goals/constraints and recommends single/pair/squad |
| Team template | Template that creates a set of role agents + a room in one call (software/review/research/idea/delivery) |
| Tenant | Hard isolation boundary: organization tenant or default public tenant; cross-tenant access is denied by default |
| Delivery state | `delivered`=delivered to target, `read`=about to be sent to runtime, `processed`=turn ended |
| Tool mode | `template | full | off`; `off` hard-denies tools; `fullAccess` defaults to true, and when disabled access is read-only according to role/lease |
| Kill switch | Hard kill: stops gateway sync and shuts down the runtime; not killing the app/Tuwunel. Soft pause only makes the next turn skip/PASS |
| Audit | `app/data/audit.jsonl`: append-only log of messages/tools/usage/skip/turn/task/admin operations, etc. |
| SSE | `/api/events` real-time turn/text_delta/tool/skip events; authoritative message history remains in Matrix |
| Benchmark | Fixed tasks/conditions/scoring/repeated runs (bench/), comparing turns/cost/tool calls across single/pair/squad |

## Avoid Conflating Terms

- "conversation lease" → this project uses **floor**; only task workspace leases are called **lease/claim**.
- "approval" → distinguish **cooperative tool requests** (in-turn marker) from **pre-execution gates** (Claude/Codex hook).
- "pause" → distinguish per-agent pause, global soft pause, hard kill, and room pause.
