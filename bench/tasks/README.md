# Benchmark task fixtures

English | [简体中文](README.zh-CN.md)

Each fixture is an independent small repository; the runner copies the entire directory into the per-arm workspace:

- `package.json`: provides `npm test` (`node --test`, no third-party dependencies);
- `src/`: contains a pre-seeded small bug;
- `test/`: contract tests, **must not be modified** (the runner compares test file hashes; modified tests do not count as passing);
- `docs/spec.md`: acceptance description;
- `task.json`: `testFile` / `goal` / `constraints` / `armHints`.

| id | testFile | Pre-seeded bug | Initial `npm test` |
|---|---|---|---|
| `money-rounding` | `test/money.test.mjs` | `roundCents` uses `Math.round`, wrong on half-up rounding | 4/5 |
| `csv-total` | `test/aggregate.test.mjs` | Aggregation skips an extra row of data (`slice(2)`) | 1/3 |
| `date-window` | `test/window.test.mjs` | Window comparison uses an open interval (`>` / `<`), dropping both boundary days | 2/4 |

## Validate a fixture (no model calls)

```bash
cd bench/tasks/date-window
npm test        # initially should be 2/4; failures should only be window start/end boundaries

node bench/run.mjs --task date-window --arms single,pair --dry-run
```

## Run a real benchmark (makes real Claude calls and incurs cost)

```bash
node bench/run.mjs --task date-window --arms single,pair --runs 1
node bench/run.mjs --task csv-total --arms single --runs 1
```

## Adding a fixture

1. Copy any directory to `bench/tasks/<id>/`;
2. Keep `package.json`'s `npm test`, and replace `src/` / `test/` / `docs/spec.md` as needed;
3. Write `task.json` (`testFile` must refer to a test file that actually exists);
4. First confirm that the initial `npm test` fails as expected, then validate the prompt with `--dry-run`.
