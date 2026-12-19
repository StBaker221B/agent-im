# P4-T2 §6 acceptance coverage (rollback inbox replay)

Source of truth: frozen pre-start snapshot, post-replay state/turns/audit/server log, and the independent
read-only review of the raw snapshots by `@rsi-reviewer` on 2026-12-19. This page contains sanitized
summaries only; raw files remain outside the repository.

| §6 item | Result | Sanitized evidence summary |
|---|---|---|
| Rollback configuration effective | PASS | `featureState=rollback`, `configuredMode=rollback`, `effectiveMode=off`, `effectiveParallelism=1`, `nodeParallelism=2`, `rollbackStrategy=drain_to_serial`, `memoryGateReason=null`; startup log: `rollback replay restored 3 pending trigger(s) in serial mode`. |
| Retained pending triggers replay | PASS | 3 pending triggers consumed exactly once: `processed` 47→50, `failed` 4→4, `pending` 3→0; each target `attempts=1`, `reason=null`; 3 unique turns, `parallelism=1`, non-overlapping, all `sent`; no duplicate trigger/outbound IDs. Room output: `message`/`message`/`PASS` (0/1/1 new messages); `PASS` is a valid zero-message terminal action. |
| `bus_turn_error` / duplicate replies | PASS | Replay audit window: 0 `errorCode`, 0 `bus_turn_error` new occurrences, 0 exceptions; 3 `turn_finished` all `sent`; outbound count 3 (2 message + 1 pass). |
| Memory preserved | PASS | Independent raw-snapshot review comparing `backups/p4-rollback-pre` with current dataDir: agent-a `lastSeq` 34→45 with `1..45` contiguous; agent-b `2→2` with `1..2` contiguous; 0 gaps, 0 duplicates, 0 `prevSeq` breaks; 8 entries and 1 commit still present per agent; no decrease. |
| `memory.pending*` / corrupt files | PASS | Independent raw-snapshot review found no new `memory.pending*` or corrupt files in current dataDir. |
| Old PIDs exited / single instance | PASS | Historical PIDs (`56864/7412/5516/77408/80080`) all not running; current 18991 listener is PID `69236` only. |
| Duplicate native sessions | PASS | Current session maps: agent-a has 3 room mappings with 3 unique session IDs; agent-b has 2 room mappings with 2 unique session IDs; no duplicates found. |
| IM-87 / ToolGate serial path | UNCOVERED | Not exercised in this read-only replay: no message sent, no ToolGate/approval path executed. Replay window audit: `tool_gate=0`, `approval=0`. Earlier `rollback-serial-*` evidence predates this restart and is not counted as this round's evidence. |

## Notes

- Verdict remains `PASS_WITH_NOTE`: core rollback replay is verified; IM-87/ToolGate serial behavior is explicitly
  uncovered by this round and requires a separate verification if needed.
- No frozen raw evidence was modified; hashes are in `summary.json`.
