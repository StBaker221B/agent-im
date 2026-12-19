# Goal 目标功能（v0 设计，2026-12-18 已实现）

简体中文 | [English](en/goals-design.md)

> 状态：**已实现**（`app/goals.mjs`、API、awareness、提醒、Workbench/Agents UI、备份与测试）。来源：使用中提出的 P1 新需求（docs/requirements.md §8）。设计人：hermes-general；落盘：claude-general；实现：codex-general。

## 1. 目标与原则

- 让长周期目标成为一等公民：Goal 描述“要达成什么”，任务台账描述“由谁做什么”。Goal 通过任务承载执行，不替代任务。
- 最小侵入：复用现有任务台账的父/子 rollup、验收与状态机；不与 `parentId` 冲突（`goalId` 独立字段）。
- 不自动替人类/owner 做结论：任务全部完成只提示“可验收/可完成”，Goal 状态由 owner/admin 显式修改。

## 2. 数据模型

`app/goals.mjs` + `app/data/goals.json`（纳入备份默认文件与 store 加载归一化）：

```
Goal = { id: "goal-<ts>-<rand>", tenantId, title, description, acceptance, ownerId,
         status: "active"|"paused"|"done"|"abandoned", roomId?, priority, dueAt?,
         createdBy, taskIds: [], checkpoints: [{ts,by,text}], needsAttention,
         lastActivityAt, createdAt, updatedAt }
```

- `progress` 不持久化，动态按关联任务 rollup：`{total, done, active, failed, blocked, ratio}`；取消的任务不计入分母；复用任务 rollup 语义。

## 3. 与任务父子 rollup 衔接

- Task 增加可选 `goalId`（与 `parentId` 独立）；Goal 的关联任务 = 带 `goalId` 的任务集合（`taskIds` 保留用于直接列出根任务）。
- 任务状态变化（dispatched/done/failed/blocked）更新 `goal.lastActivityAt`；存在 failed 或 needsAttention 的任务 → `goal.needsAttention=true`；全部 done 只提示“可验收/可完成”，不自动置 done（owner/admin 用 `PATCH` 改 status）。

## 4. API 与权限

- `GET /api/goals?status=&ownerId=`（含 progress 摘要）、`POST /api/goals`、`GET /api/goals/:id`（含任务树与 checkpoints）、`PATCH /api/goals/:id`（字段/状态）、`DELETE /api/goals/:id`（有非终态任务返回 409，提示改为 abandoned）、`POST /api/goals/:id/checkpoint`。
- 读遵循租户与可见性规则（跨租户 404）；写仅 owner/创建者/host admin（复用 `requireHostTenantAdmin`/sameTenant）；写操作审计：`goal_created` / `goal_updated` 等。

## 5. Agent 上下文（awareness）

- `agent-awareness.mjs` 在 agent 被唤醒时注入「你负责的 Goal / 本房间 active Goal」摘要（title、status、progress x/y、needsAttention、dueAt、acceptance），约 1200 字上限。
- 带 `goalId` 的任务派发时一并带 Goal 摘要，提示 DONE 与验收标准对齐 Goal acceptance。

## 6. 提醒与停滞

- 复用现有 watchdog/heartbeat：`dueAt` 到期，或 N 天（默认 24h，可配置）无活动且 status=active → 通知 owner（房间 / operator webhook）并置 needsAttention；不自动改状态；paused/done/abandoned 不提醒。

## 7. UI（Workbench Goals 视图）

- 列表：标题、owner、状态、进度条、needsAttention、dueAt（active 优先）。
- 详情：描述、验收、checkpoint 时间线、关联任务树（复用任务树组件）、就地创建任务入口。
- 任务弹窗/创建弹窗增加 goal 选择器；Agents 页展示该 agent 负责的 Goal。

## 8. 测试与文档（实现时）

- `app/test/goals.test.mjs`：CRUD、状态机、progress rollup、409 删除限制、权限/跨租户、持久化；tasks 关联与 awareness 注入；API e2e。
- 文档：本文件 + requirements §8 标注“已设计待实现”；issue-log 新条目；实现后更新 requirements/requirements 英文版与 architecture。
