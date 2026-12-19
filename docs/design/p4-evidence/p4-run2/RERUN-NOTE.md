# P4 rerun evidence (M3 / M6) — 2026-12-19

Provenance note for `rerun-m3-agent-scope.json` and `rerun-m6-toolgate.json`.

- Instance: isolated `p4-run2`, port 18991, PID 56864, started 2026-12-19 12:03:09 local,
  `AGENT_IM_LANE_SCHEDULER=production`, dataDir = `p4-run2` (kept).
- Start source: `D:\leisure\agent-im-wt\matrix-federation` worktree; at start time the changes
  were uncommitted. They were then committed as `d7ebeb7` (tree `8bcfcb7`) and squash-merged to
  `main` as `5af2d8d` (same tree `8bcfcb7`), so the executed code equals `main@5af2d8d`.
- Runs: M3 agent-scope cancel + protected @ replay (pass), M6 Claude ToolGate approval
  continuation (pass); see `verdictFinal` in each JSON.
- P4-T2 rollback inbox replay was NOT run: it requires restarting the instance with
  `AGENT_IM_LANE_SCHEDULER=rollback`. Recorded as not verified.
- These files were written into the worktree after the merge and are archived here as-is.
