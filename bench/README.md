# Team benchmark

English | [简体中文](README.zh-CN.md)

This directory answers one question: **Are multi-agent teams better than a single agent under equal conditions?**

A benchmark is not "just run it once and see", but:

1. **Fixed task**: the same repository, the same failing tests, the same spec;
2. **Fixed conditions**: the same model, tools, time limit, and number of human messages (send the task once, no mid-run hints);
3. **Automated scoring**: whether tests pass, whether test files were modified, how many turns/USD were spent, how many agent messages/tool calls, elapsed time;
4. **Repeatable**: each group uses a **fresh agent + new session + independent workspace**, run multiple times to see the mean and variance;
5. **Comparable**: single / pair / squad run on exactly the same task, results written to JSON.

## Prerequisites

- Tuwunel at `127.0.0.1:8008`;
- app at `http://127.0.0.1:8790` (`cd app && npm start`);
- Makes real Claude CLI calls → **incurs real cost**.

## Running

```bash
cd agent-im
node bench/run.mjs --task money-rounding --arms single,pair --runs 2
node bench/run.mjs --task csv-total --arms single --runs 1
node bench/run.mjs --task date-window --arms single,pair --dry-run   # only validates config/prompt, does not call the model
node bench/run.mjs --task csv-total --arms single --dry-run
```

Optional:

```bash
# 6-person software squad (6 real Claude agents per run, highest cost)
node bench/run.mjs --task money-rounding --arms single,pair,squad --runs 1

# keep agents/rooms for manual inspection (soft-deleted after the run by default)
node bench/run.mjs --arms single --runs 1 --keep

# longer wait / shorter grace
node bench/run.mjs --arms pair --runs 3 --timeout 300 --grace 15
```

Results are written to `app/data/bench/<runId>/results.json` (gitignored), and a summary table is printed as well.

## Arms

| arm | Participants | Room |
|---|---|---|
| `single` | coder | DM with human |
| `pair` | coder + reviewer | group |
| `squad` | PM + BA + architect + coder + reviewer + QA | group |
| `baseline` | Single Claude Code (subagents allowed, not required) | external CLI |
| `baseline-subagent` | Single Claude Code, forced to invoke Agent/subagent once | external CLI |

Every agent is a newly created Matrix user with a brand-new Claude session, with cwd pointing to that arm's independent workspace. All team members share the same workspace; single gets its own separate one, so they do not contaminate each other.

## Task fixtures

Current tasks: `tasks/money-rounding/`, `tasks/csv-total/`, `tasks/date-window/` (overview in `tasks/README.md`)

- `src/money.mjs`: `roundCents` is replaced with `Math.round(value*100)/100` to create a round-half-up bug;
- `test/money.test.mjs`: contract tests, including `average([1.005, 1.005]) === 1.01`;
- `docs/spec.md`: acceptance description.

Initial `npm test` is 4/5; after the fix it should be 5/5. The runner compares test file hashes; **modifying tests does not count as passing**.

`tasks/date-window/`: `filterByWindow(rows, start, end)` is supposed to be a closed interval, but the source uses `>` / `<`, dropping both boundary days; initial `npm test` is 2/4, 4/4 after the fix.

Adding a task: copy a fixture to `bench/tasks/<id>/`, give it a `package.json` with `npm test` and a `task.json` (`testFile/goal/constraints/armHints`). The runner reads the config and no longer hardcodes test paths/prompts.

## Metrics

- `passed`: whether the last `npm test` exit code is 0;
- `testUnchanged`: whether test files are unmodified;
- `turns` / `costUsd`: usage events for that arm from start to finish;
- `agentMessages` / `toolUses`;
- `seconds`;
- `timedOut`;
- `timeouts` in the summary;
- summary: per-group pass rate, average turns/USD/duration, cost per pass.

## This is not yet a perfect benchmark

- One task, one small bug; more tasks are needed (requirements, architecture, cross-file, review, security).
- One or two repetitions: model randomness makes the numbers fluctuate; at least 3.
- The "single Claude + subagent" external baseline is not implemented; it needs a separate command/scoring adapter.
- Human intervention is fixed at 1 task message; no simulated mid-run human rejection/addition.
- Scoring only looks at tests; passing tests does not mean an elegant implementation, and a human still needs to review the diff.
- Soft deletion keeps Matrix accounts, so repeated runs accumulate hidden accounts.

## Pitfalls of the external baseline

- `baseline` uses full Claude Code (not `--bare`), which loads user plugins/skills and is not fully consistent with the isolated environment of product agents; use it only as a reference.
- `baseline-subagent` forces a subagent, which may time out on a one-minute-scale small task; on timeout there is no `result` and cost is recorded as 0 — check `timedOut`/turns/toolUses to judge.
- A true kill criterion needs isolated configuration and more tasks; the money-rounding baseline already has N=3 (3/3, 27s, $0.342), but still only one task.

## Next steps

1. Add more tasks and arms (single Claude + subagent).
2. Generalize test file paths/task prompts from money-specific to task configuration.
3. Add quality metrics such as `diff` size, test coverage, and number of issues found by the reviewer.
4. Run 3 repetitions to produce the first formal single/pair/squad comparison table, then decide whether to keep adding roles.

## Soak / Long-running

```bash
node bench/soak.mjs --minutes 5 --interval 1 --kill-every 2
node bench/soak.mjs --minutes 4320 --interval 5 --kill-every 60   # 72h
```

- Creates/reuses a `Soak` group + script-peer and creates an interval recurring task;
- Every 10s, checks task existence, `task_dispatch` audit count, and agent messages;
- Hard kill/resume once every `--kill-every` minutes;
- Results written to `app/data/soak/<runId>.json`;
- Only verifies gateway/runtime kill, does not restart the app process; 72h full runs also need an external supervisor/autostart.
- Short test: 2 minutes + 2 kills, dispatches=2, duplicate=0, errors=[], passed.
