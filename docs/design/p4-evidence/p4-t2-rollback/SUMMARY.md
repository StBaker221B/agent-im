# P4-T2 rollback pending-inbox replay — observation summary

- Date: 2026-12-19 (UTC)
- Instance: isolated `p4-run2`, port 18991, PID 69236, `AGENT_IM_LANE_SCHEDULER=rollback`
- Code base: main checkout at `a0d4a7a` (clean); `origin/main` later advanced to `a6e703f` with PR #22 (S2b merge), which does not change gateway inbox replay logic
- Startup params: `<P4_RUN_ROOT>/data`, homeserver port 18008, `server_name=localhost`, only lane scheduler switched to `rollback`; production instances untouched
- Server log: `<P4_RUN_ROOT>/server.log`, size 1404 bytes, SHA-256 `f88907170cbda27ad0d7377cd08c84a3d46225f3f2ff52b4788310877bdbbacb`
- Frozen baseline: `gateway-state.json` before start, size 31046 bytes, mtime `2026-12-19T04:28:10.598Z`,
  SHA-256 `26638ffa23c4812fa9ff334fc2bb8f042ee1801bd8a3ebd1bf16625dcc9dd078`
- Final snapshot: size 31176 bytes, mtime `2026-12-19T14:43:24.715Z`,
  SHA-256 `606598f1738efbf07c751650ec28fcf3e2f15f1c5e1c7776e3bd255e13a7498a`
- Evidence: raw files are archived outside the repository; hashes and sanitized fields are in `summary.json`.

## Verdict

PASS_WITH_NOTE — all 3 pending inbox triggers were consumed exactly once, in serial, with no loss or duplicate processing and no errors. One of the three replay turns returned `PASS` instead of posting a new room message because its stale pending prompt already had a later answered reply in that room's history (duplicate-reply suppression); the other two each posted one expected message.

## Inbox transitions

| Metric | Baseline | Final | Delta |
|---|---:|---:|---:|
| total | 54 | 54 | 0 |
| processed | 47 | 50 | +3 |
| failed | 4 | 4 | 0 |
| pending | 3 | 0 | -3 |

- No inbox records added or removed; only the 3 target records changed.
- Each target: `pending` → `processed`, `attempts` 0 → 1, `reason` → `null`, each appearing exactly once.

## Serial replay evidence

| Target | Baseline reason | Turn status | Outcome | Finished (UTC) |
|---|---|---|---|---:|
| E1 | null | sent | PASS (0 new room messages; already answered in history) | 14:41:07.086 |
| E2 | coalesced | sent | message (1 new room message, expected task prefix) | 14:42:05.735 |
| E3 | coalesced | sent | message (1 new room message, expected task prefix) | 14:42:24.607 |

- Non-overlapping turns: E1 finished before E2 started, E2 finished before E3 started; all `parallelism=1`.
- `turns.json`: 3 new turns for the 3 triggers, all `status=sent`, no duplicate trigger or outbound event IDs.
- `audit.jsonl` replay window: 3 `turn_started`, 3 `turn_finished` (all `sent`), 3 `outbound` (1 pass + 2 message), 2 `turn_coalesced`, 1 `parallel_gate_blocked` (`rollback_requested`), 0 `errorCode`, 0 `bus_turn_error`, 0 exceptions.
- Health: `ok=true`, `running=true`, `featureState=rollback`, `configuredMode=rollback`, `effectiveMode=off`, `effectiveParallelism=1`, `nodeParallelism=2`, `activeTurns=0`, `waiting=0`, `coalesced=0`.
- `server.log`: `rollback replay restored 3 pending trigger(s) in serial mode`; 6 rooms, 2 agents, 7 quiescent thread entries, 0 error/exception lines.
- After replay, inbox counts and records stayed stable across captures; only the sync cursor advanced.

## Scope and hygiene

- Observation was read-only: no write APIs, no message sends, no restart/stop; production instances untouched.
- Raw evidence (contains room/message identifiers and local paths) stays outside the repository; repository files contain only this sanitized summary and hashes.
