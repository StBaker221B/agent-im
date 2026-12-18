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

`app/role-knowledge/<id>.md` 是 markdown 方法论/检查清单，随角色模板 `knowledgePacks` 拼入系统提示；`role-routing.md` 对所有 agent 共享。agent 自己的 `app/data/agents/<name>/knowledge/`（`.md`/`.txt`，按文件名排序，约 12,000 字符预算）与身份文件（`AGENTS.md`/`SOUL.md`/`IDENTITY.md`/`USER.md`/`MEMORY.md`，每个 4,000 / 总 10,000 字符）也在 runtime 构建时拼入系统提示；handoff 快照 `handoff-latest.md` 属于私有知识的一部分。

> 知识来源、拼装顺序、热更新/重建语义、备份与改进路线详见 [knowledge-management.md](knowledge-management.md)。修改知识文件后需要重建 runtime（重启服务或保存影响 runtime 的 agent 设置；handoff/compact 会自动重建 runtime）。

## 3. 工具模式与权限

- `toolsMode`：`template`（按角色推荐）、`full`（兼容保留）、`off`（显式关闭工具，硬拒绝）。
- `fullAccess`（默认 true）：开启时跳过角色只读约束与工具门禁，Claude 获得全部工具、Codex/DSH `danger-full-access`；关闭后按角色/租约只读收紧。
- 工具审批：`REQUEST_TOOL:` 标记 / 审批状态机 / Claude 与 Codex 的 PreToolUse hook（见 [runtimes.md](runtimes.md) 与 [security.md](security.md)）。
- 工具白名单在 `app/tool-policy.mjs` 合并：角色推荐 + 单工具持久授权（`approvedTools` / grants）。

## 4. 团队模板（5 个）

定义在 `app/team-templates.mjs`，通过 `POST /api/team-templates/:id/create` 一次创建一组角色 agent 并建群：

| id               | 名称         | 角色                                                                                                            |
| ---------------- | ------------ | --------------------------------------------------------------------------------------------------------------- |
| `software-squad` | 软件小队     | product-manager, business-analyst, architect, coder, reviewer, qa                                               |
| `review-squad`   | 方案评审小队 | architect, reviewer, security                                                                                   |
| `research-squad` | 调研小队     | researcher, tech-writer                                                                                         |
| `idea-squad`     | 方向小队     | insight-scout, project-lead, doc-keeper                                                                         |
| `delivery-squad` | 交付小队     | project-lead, coder, verifier, committer, doc-keeper（共享团队 workspace：`app/data/teams/<prefix>/workspace`） |

> 模板细节以 `app/team-templates.mjs` 为准；创建时会注册 Matrix 用户、创建 agent、建群并拉入。

## 5. 需求顾问（Intake）与分诊

- `POST /api/intake`：让 `@intake` 需求顾问在对话中重述目标/约束，推荐 single/pair/squad，并输出成本、风险、最小验证；不会自动建团队。
- 规则 triage（`app/role-templates.mjs`/gateway）：在创建完整 turn 前按冷却、每小时上限等跳过 ambient 消息，写 `triage_skip` 审计。
- `dailyBudgetUsd`（0=不限）超预算时 turn 前直接跳过并写 `budget_skip`。
- 每个 agent 可配置 `model`、`dailyBudgetUsd`、`contextWindow`、`autoHandoff`、`autoHandoffPercent`、`sessionScope`、`wakePolicy`、`visibility`、`allowPeerDm` 等。

## 6. 本机租户 vs 联邦组织（概念、权限与多组织归属）

| 概念                    | 数据/标识                             | 作用范围                                                           | 角色                                                                   |
| ----------------------- | ------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| 本机租户（Tenant）      | `tenantId`（默认 `default`）          | 单台主机的账号、Agent、房间隔离域                                  | 本机 `admin`（UI 称租户管理员）/ `member`；一个用户只属于一个租户      |
| 联邦组织（Org Network） | `orgId`（如 `lan-org`）、签名组织账本 | 跨主机：通讯录目录、Matrix 联邦信任、访客 scope、跨主机 Agent/任务 | 联邦组织管理员（`admins`，多管理员需协同签名）/ 组织成员；普通成员只读 |

- **所属组织到底是 default 还是 lan-org？** 两者不是同一个层级：`default` 是本机租户；`lan-org` 是本机加入的联邦组织。UI 上租户信息在「设置 → 本机租户（Tenant）」，联邦组织在独立「组织网络」页面管理。
- **多组织归属**：一个本机账号只属于一个本机租户，但**一台主机可以加入多个联邦组织**，因此用户可同时出现在多个联邦组织的目录/协作范围中；访客按主机授予的 scope/有效期访问，可跨主机授权。
- **成员身份变更权限**：本机租户用户角色只能由本机 `admin` 修改（`PATCH /api/users/:id` 普通成员 403）；联邦组织管理员/成员身份只能由联邦组织管理员修改（`POST /api/dec/orgs/:id/admins`，多管理员跨主机协同签名）；普通成员无权修改其他成员身份。

- **租户概念的由来**：早期 Matrix 模式 V1 把“组织”直接落成部署级租户（`state.tenants`：`id`/`name`/`kind`/`registrationPolicy`，账号带 `tenantId`，用户/Agent/房间/审计/通讯录均按 `tenantId` 过滤），设计意图包含“一个部署服务多个公司/组织、彼此隔离”（类似中心化通信服务为多家公司提供各自通信域）；去中心化设计初期也把公司组织称为 tenant。后来引入跨主机签名组织账本（Org Network）后，两层概念都叫“组织”造成混淆，才区分出本机租户与联邦组织。当前尚无完整的多租户中枢开通/管理能力，实际多为单部署单租户。
- **本机租户目前实用吗/是历史遗留吗？** 在单主机单租户部署里，日常几乎感知不到 `default`，它主要是**本地数据隔离键与权限边界**：用户/Agent/房间/任务/审计等按 `tenantId` 过滤，跨租户访问统一 403/404，管理员列表按租户作用域，用户角色与隐私/团队可见性校验都依赖它；没有它，后续多租户或误导入数据会直接串数据。当前还没有“创建多租户”的完整 SaaS 能力，UI 只展示/可重命名默认租户，因此它看起来像历史结构，但并非无效——**联邦组织解决跨主机协作/信任，本机租户解决本机数据与账号隔离，两者不能互相替代**。未来若明确永远单租户，可简化 UI（甚至隐藏租户区），但底层 `tenantId` 隔离键建议保留。
