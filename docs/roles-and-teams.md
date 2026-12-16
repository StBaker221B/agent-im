# 角色模板、知识包与团队模板

简体中文 | [English](en/roles-and-teams.md)

Agent 创建时选择角色模板（template）；模板决定系统提示中的角色卡（职责、边界、决策权、沟通风格）、推荐工具集，并可通过知识包补充方法论。

## 1. 内置角色模板（21 个）

定义在 `app/role-templates.mjs`，知识包在 `app/role-knowledge/*.md`：

- 通用/协调：`generic`、`facilitator`
- 软件与产品：`product-manager`、`business-analyst`、`architect`、`coder`、`reviewer`、`qa`、`security`、`tech-writer`、`committer`、`doc-keeper`
- 交付与验证：`project-lead`、`functional-verifier`、`verifier`
- 调研与洞察：`researcher`、`insight-scout`（另有 `insight-frameworks.md` 知识包）
- 运维与治理：`operations`、`ops`、`steward`、`toolsmith`

每个模板包含：名称/角色/mission、职责与权责边界、决策权、沟通风格、推荐工具列表（`tools.allow`）、只读倾向（`readOnly`，如 reviewer/verifier/committer）、对应知识包。

## 2. 角色知识包

`app/role-knowledge/<id>.md` 是 markdown 方法论/检查清单，会拼入 agent 系统提示；另有 `role-routing.md` 描述何时找哪个角色。agent 自己的 `knowledge/` 目录（`app/data/agents/<name>/knowledge/`）中的文件也会在每轮拼入 system prompt，可用于私有资料/交接摘要。

## 3. 工具模式与权限

- `toolsMode`：`template`（按角色推荐）、`full`（兼容保留）、`off`（显式关闭工具，硬拒绝）。
- `fullAccess`（默认 true）：开启时跳过角色只读约束与工具门禁，Claude 获得全部工具、Codex/DSH `danger-full-access`；关闭后按角色/租约只读收紧。
- 工具审批：`REQUEST_TOOL:` 标记 / 审批状态机 / Claude 与 Codex 的 PreToolUse hook（见 [runtimes.md](runtimes.md) 与 [security.md](security.md)）。
- 工具白名单在 `app/tool-policy.mjs` 合并：角色推荐 + 单工具持久授权（`approvedTools` / grants）。

## 4. 团队模板（5 个）

定义在 `app/team-templates.mjs`，通过 `POST /api/team-templates/:id/create` 一次创建一组角色 agent 并建群：

| id | 名称 | 角色 |
|---|---|---|
| `software-squad` | 软件小队 | product-manager, business-analyst, architect, coder, reviewer, qa |
| `review-squad` | 方案评审小队 | architect, reviewer, security |
| `research-squad` | 调研小队 | researcher, tech-writer |
| `idea-squad` | 方向小队 | insight-scout, project-lead, doc-keeper |
| `delivery-squad` | 交付小队 | project-lead, coder, verifier, committer, doc-keeper（共享团队 workspace：`app/data/teams/<prefix>/workspace`） |

> 模板细节以 `app/team-templates.mjs` 为准；创建时会注册 Matrix 用户、创建 agent、建群并拉入。

## 5. 需求顾问（Intake）与分诊

- `POST /api/intake`：让 `@intake` 需求顾问在对话中重述目标/约束，推荐 single/pair/squad，并输出成本、风险、最小验证；不会自动建团队。
- 规则 triage（`app/role-templates.mjs`/gateway）：在创建完整 turn 前按冷却、每小时上限等跳过 ambient 消息，写 `triage_skip` 审计。
- `dailyBudgetUsd`（0=不限）超预算时 turn 前直接跳过并写 `budget_skip`。
- 每个 agent 可配置 `model`、`dailyBudgetUsd`、`contextWindow`、`autoHandoff`、`autoHandoffPercent`、`sessionScope`、`wakePolicy`、`visibility`、`allowPeerDm` 等。
