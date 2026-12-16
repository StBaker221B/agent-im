# Benchmark task fixtures

[English](README.md) | 简体中文

每个 fixture 都是一个独立的小仓库，runner 会把整个目录复制到 per-arm workspace：

- `package.json`：提供 `npm test`（`node --test`，无第三方依赖）；
- `src/`：预置一个小 bug；
- `test/`：契约测试，**不允许修改**（runner 对比测试文件 hash，改了不算通过）；
- `docs/spec.md`：验收说明；
- `task.json`：`testFile` / `goal` / `constraints` / `armHints`。

| id | testFile | 预置 bug | 初始 `npm test` |
|---|---|---|---|
| `money-rounding` | `test/money.test.mjs` | `roundCents` 用 `Math.round`，半进位错误 | 4/5 |
| `csv-total` | `test/aggregate.test.mjs` | 汇总时多跳了一行数据（`slice(2)`） | 1/3 |
| `date-window` | `test/window.test.mjs` | 窗口比较用开区间（`>` / `<`），丢掉起止两天 | 2/4 |

## 校验 fixture（不调模型）

```bash
cd bench/tasks/date-window
npm test        # 初始应 2/4；失败原因只能是窗口起止边界

node bench/run.mjs --task date-window --arms single,pair --dry-run
```

## 跑真实 benchmark（会真实调用 Claude，产生成本）

```bash
node bench/run.mjs --task date-window --arms single,pair --runs 1
node bench/run.mjs --task csv-total --arms single --runs 1
```

## 新增 fixture

1. 复制任一目录到 `bench/tasks/<id>/`；
2. 保留 `package.json` 的 `npm test`，按需替换 `src/` / `test/` / `docs/spec.md`；
3. 写 `task.json`（`testFile` 必须是真实存在的测试文件）；
4. 先确认初始 `npm test` 按预期失败，再用 `--dry-run` 校验 prompt。
