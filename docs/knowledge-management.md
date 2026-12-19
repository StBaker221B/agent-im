# 知识库管理（Knowledge Base Management）

简体中文 | [English](en/knowledge-management.md)

> 本文描述 Agent IM 当前实际生效的知识来源、注入顺序、容量限制、热更新语义、隔离/安全边界、备份与运维操作，以及后续演进建议。适用于 Matrix 与 Lite/去中心化两种模式（知识组装逻辑共享）。

## 1. 知识来源总览

| 来源                  | 位置                                                                                        | 作用域                                     | 注入方式/上限                                                                                              | 生效时机                              |
| --------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 角色知识包            | `app/role-knowledge/<id>.md`（仓库内置，打包时随 `app/role-knowledge` 复制）                | 所有使用对应角色模板的 agent（部署级全局） | 按模板 `knowledgePacks` 选取，另始终加载共享 `role-routing.md`；拼入系统提示「角色知识包」段               | 重建 runtime 时                       |
| 角色卡                | `app/role-templates.mjs` 内模板定义（mission/职责/边界/决策权/沟通/交接/成功标准）          | 同上                                       | 由 `renderRoleCard` 渲染                                                                                   | 重建 runtime 时                       |
| 私有知识（per-agent） | `app/data/agents/<name>/knowledge/*.md`、`*.txt`                                            | 仅该 agent                                 | 按文件名排序，每文件加 `## <filename>` 标题拼入「你的私有知识」段；累计达到 ~12,000 字符后停止读取后续文件 | 重建 runtime 时                       |
| 身份/规则文件         | `app/data/agents/<name>/` 下：`AGENTS.md`、`SOUL.md`、`IDENTITY.md`、`USER.md`、`MEMORY.md` | 仅该 agent                                 | 每个文件最多 4,000 字符，总计 10,000 字符上限；拼入「身份/规则文件」段                                     | 重建 runtime 时                       |
| 自定义系统提示        | agent 配置 `systemPrompt`（UI/API 保存）                                                    | 仅该 agent                                 | 置于系统提示最前                                                                                           | 保存并重建 runtime 时                 |
| 交接快照              | `agents/<name>/knowledge/handoff-latest.md`                                                 | 仅该 agent                                 | 属于私有知识的一部分，按文件名与其它知识一起注入（注意会占用 12k 预算）                                    | handoff/compact 后立即重建 runtime 时 |
| 不可信内容策略        | 代码内置 `buildUntrustedContentPolicy()`                                                    | 所有 agent                                 | 固定文本，提醒模型把房间消息/文件/网页/工具输出视为不可信数据                                              | 每次系统提示拼装时                    |

### 1.1 系统提示拼装顺序

`app/store.mjs::composeSystemPrompt(agent)` 按以下顺序拼接（空段跳过）：

1. `agent.systemPrompt`（自定义指令）
2. 不可信内容策略（固定防 prompt injection 提示）
3. 角色卡（`renderRoleCard`）
4. 角色知识包：`role-routing.md` + 模板 `knowledgePacks` 指定的 `app/role-knowledge/*.md`
5. 当前可用工具清单（含 `REQUEST_TOOL:` 提示）
6. 身份/规则文件（`AGENTS.md`、`SOUL.md`、`IDENTITY.md`、`USER.md`、`MEMORY.md`）
7. 私有知识（`agents/<name>/knowledge/*.md|*.txt`，含 `handoff-latest.md`）

> 工具清单中的 `Bash`/`PowerShell` 名称按平台归一化，审批白名单与 `approvedTools` 共用同一套别名规则（见 [runtimes.md](runtimes.md)）。

## 2. 运行时构建与热更新语义

- 系统提示是在 **runtime 构建时** 调用 `composeSystemPrompt(agent)` 生成的（进程启动、agent 配置更新触发 `host.updateAgent`、`resume`、handoff 重建等），随后在每次 turn 发送给 adapter。
- 修改 `knowledge/` 或身份文件后：
  1. **推荐**：重启服务，或
  2. 在 Agents → 设置里修改并保存任意影响 runtime 的字段（`systemPrompt`、模板、工具、model、cwd、sessionScope、toolGate、fullAccess、hostId 等），触发 runtime 重建；仅保存未变化的内容不会触发重建。
- **handoff / compact / 自动 handoff / 会话轮换**：服务端写入 `knowledge/handoff-latest.md` 后，会重置 native session，并立即调用 `host.updateAgent` 重建 runtime，使下一次 turn 的系统提示包含最新的交接摘要（`/api/agents/:id/session/handoff`、`/session/compact` 与自动 handoff 走同一路径；handoff 返回 `reloaded` 字段）。
- 手动 `POST /api/agents/:id/session/reset` 只清空 native session（`sessions/<runtime>.json`），不重建系统提示；如需刷新知识内容请配合保存设置或重启。
- 修改 `app/role-knowledge/*.md` 属于部署级全局变更：所有依赖该知识包的 agent 都需重建 runtime 才生效（重启服务最稳妥）。

## 3. 容量与预算

- 私有知识：请求 `readKnowledge` 时按文件名升序读取 `.md`/`.txt`，每段加标题，累计长度达到 **12,000 字符** 后停止读取后续文件。`handoff-latest.md` 也在此预算内；若私有知识很多，建议压缩/拆分并保持文件名让重要文件排前（例如 `00-*.md`）。
- 身份/规则文件：每个最多 **4,000 字符**，全部合计最多 **10,000 字符**。
- 角色知识包：没有单独长度截断，随角色模板拼接；过大的 pack 会直接增大每次请求的 system prompt，建议保持聚焦。
- 对话/上下文预算独立：`contextWindow`（0=关闭 app 侧告警/自动 handoff）、`autoHandoff`/`autoHandoffPercent`（默认 0.9）、`sessionScope=room|agent`；上下文用量提醒与自动 handoff 由 `context-guard.mjs` 驱动。工具结果/房间历史另由 protocol 中最近消息/摘要预算控制，不属于知识库文件。

## 4. 管理与操作指南

### 4.1 管理内置角色知识包（管理员/开发者）

1. 在 `app/role-knowledge/` 新建或编辑 `<pack>.md`（markdown）。
2. 在 `app/role-templates.mjs` 对应模板的 `knowledgePacks` 中加入该 pack id（新模板/新 pack 需保持文件名一致；`role-routing.md` 会被所有 agent 自动加载）。
3. 运行 `npm run verify`（含 eslint/prettier/web build）；修改知识内容本身不影响编译但需确保模板引用有效。
4. 重启应用或触发每个相关 agent 的 runtime 重建；打包（`package-server`/`package-matrix`/Lite 打包）会自动携带 `app/role-knowledge`。

### 4.2 管理单 agent 私有知识

1. 编辑 `app/data/agents/<name>/knowledge/*.md`（或 `.txt`）；文件名排序决定拼接顺序；可新建任意 markdown 参考资料。
2. 保持单 agent 预算：若超过约 12k 字符，后读文件会被忽略；优先把关键事实放靠前或精简。
3. 触发运行时重建（见 §2）后生效；可在 Agent 设置页确认路径提示，并通过 TurnTrace/Prompt 快照核对是否进入提示。
4. 不要在这里写入密钥/长期凭据（会进入模型提示并可能被日志/trace 记录）；不可信来源内容应视为数据并依赖内置不可信内容策略。

### 4.3 身份/规则文件

- 在 `agents/<name>/` 放 `AGENTS.md`（工作约定）、`SOUL.md`（人格/语气）、`IDENTITY.md`、`USER.md`、`MEMORY.md`；每个 ≤4,000 字符，合计 ≤10,000 字符。
- 这些文件按固定顺序拼入「身份/规则文件」段；修改后同样需要重建 runtime。

### 4.4 交接与压缩

- UI：Agents → 设置 → 会话上下文：`重置会话（清空上下文）`、`交接快照并重置`、`压缩上下文（摘要 + 重启）`。
- API：`POST /api/agents/:id/session/{reset,handoff,compact}`。
- `handoff-latest.md` 内容由最近各房间消息摘要 + 未完成任务列表生成（`buildHandoffMarkdown`），不是无损 native compact；每次覆盖前一次 handoff。自动 handoff 受 `autoHandoff`、`autoHandoffPercent`、冷却时间约束。
- 如需保留历史交接，可在 handoff 后手动复制另存为普通知识文件（注意总预算）。

### 4.5 备份、迁移与打包

- 私有知识/身份文件位于 `app/data/`，随备份（`/api/admin/backup`、`backups/`）与数据目录迁移一起保留；`role-knowledge` 位于应用代码目录，不随 `app/data` 备份，由部署/安装包提供。
- 软删除 agent（`DELETE /api/agents/:id`）只隐藏/退出房间，agent home（含 knowledge）仍在磁盘上，恢复 agent 后可继续使用；如需彻底删除请手动清理 `agents/<name>/` 目录。
- Lite/去中心化模式（matrix 分支的 `decentralized-node.mjs` / lite 分支便携包）不包含 `app/data/agents/<name>` 这套 Matrix agent home 机制，知识注入逻辑仅通过 `app/store.mjs` 在 Matrix app 中使用；共享的 `role-knowledge` 仍随包分发。

### 4.6 知识管理页面/API 与 handoff 归档（2026-12-19 实现）

- Agent 设置页提供「知识管理（私有 knowledge）」：列出 `knowledge/*.md|txt` 并编辑保存/新建/删除、显示总字符预算/身份文件使用/`handoff-archive` 数量；保存后点「重载 runtime」生效。
- API：
  - `GET /api/agents/:id/knowledge`（owner/admin/admin grant）返回文件内容、`limits`、身份文件字符、最近 50 个 handoff 归档名。
  - `PUT /api/agents/:id/knowledge/:name` 写入 `*.md`/`*.txt`（文件名安全校验，最大 64k 字符），审计 `knowledge_updated`。
  - `DELETE /api/agents/:id/knowledge/:name` 删除文件，审计 `knowledge_deleted`。
  - `POST /api/agents/:id/knowledge/reload` 调用 `host.updateAgent` 重建 runtime，审计 `knowledge_reloaded`。
- Handoff 归档：`performAgentHandoff` 每次同时写入 `knowledge/handoff-latest.md` 与 `<agentHome>/handoff-archive/handoff-<ISO时间戳>.md`（归档目录不参与系统提示注入，不占 12k 私有知识预算）；`session_handoff` 审计与返回包含 `archivePath`。
- 新建 Agent 默认开启 `autoHandoff`、按模型推导 `contextWindow`（默认阈值 0.75）；已有 Agent 不会自动修改（四个通用测试 Agent 由 admin 后续处理）。自动 handoff/compact/reset 前均生成 handoff + 归档。
- 仍待：handoff 自动提炼事实/决策、shared memory 联动、版本历史、检索/RAG、旧 native session 检索入口。

### 4.7 核心知识包、角色技能与 Agent Onboarding（2026-12-19 实现）

- **分层**：
  - 所有角色自动加载核心知识包：`core-collaboration.md`、`core-privacy.md`、`core-quality.md`，以及 `role-routing.md`。
  - 角色模板（`app/role-templates.mjs`，`ROLE_TEMPLATE_VERSION=2026-12-19.1`）只声明通用职责和必要角色知识包；移除了 generic/facilitator/product-manager/reviewer/qa/verifier 等不相关的 UI 知识包，`steward` 不再重复 `role-routing`。
  - P3/P4 测试命令、端口、分支/worktree/PR 流程、公开仓库具体脱敏项等属于**团队/部署策略**，不应写入通用角色知识包；放到 agentHome 的 `AGENTS.md`、`knowledge/` 或团队文档，由管理员/lead 维护。
- **角色技能**：`app/role-skills/*.md`（`privacy-redaction`、`evidence-handoff` 为核心技能；coder/reviewer/committer/qa/verifier/functional-verifier/security/toolsmith/steward 额外含 `code-review`）。Onboarding 将技能安装到 `<agentHome>/skills/<id>/SKILL.md` 并记录哈希。
- **Onboarding 产物**：`onboarding.json`（模板 id/版本、知识包、已安装/缺失技能、状态）、`ONBOARDING.md` 清单；如果缺少 `AGENTS.md` 会生成初始化版本。`composeSystemPrompt` 在 `agent.onboarding.status !== "completed"` 时注入「初始化 / Onboarding（待完成）」提示。
- **API/UI/同步**：`GET /api/agents/:id/onboarding`、`POST .../onboarding/refresh`、`POST .../onboarding/complete`；Agent 设置页显示初始化状态并可刷新/标记完成；`scripts/sync-agent-onboarding.mjs --state <state.json> [--apply] [--agent <name>]`（`npm run sync:agent-onboarding`）把已有 Agent 同步到当前模板/技能清单（备份 state，不覆盖已有自定义 `AGENTS.md`）。
- **机器约束**：`scripts/check-public-redaction.mjs`（`npm run check:redaction`，CI 步骤 `Public redaction check`，在 PR 的 added lines 上检查个人路径/密钥/token/内部主机名）；`app/test/role-onboarding.test.mjs` 校验模板引用的知识包/技能存在且通用角色包不含 P3/P4/部署专属标记；角色模板变更走版本号+测试+PR。

## 5. 隔离与安全

- 私有知识仅属于对应 agent 的 home，其他 agent 不会通过系统提示看到；同机进程/有 shell 权限的 agent 仍可能直接读文件（应用层不提供 OS 隔离）。
- 系统提示里所有房间消息/附件/网页/工具输出都标注为不可信数据（`buildUntrustedContentPolicy`），知识内容本身也应当视为可信运维材料，不要把未经审核的外部抓取内容直接放入 role/identity 文件。
- 知识内容会随每次 turn 发送给模型供应商（外发边界同 [security.md](security.md)）；不要写入密钥、token、个人敏感数据。
- 当前没有知识库管理页面/API；管理员通过文件系统/部署流程管理，修改知识文件不会写专门审计事件（handoff/compact 会写 `session_handoff` 审计，可包含 `reloaded` 状态）。

## 6. 已知缺口与改进建议（Roadmap）

1. **知识 CRUD UI/API**：按 agent 列出/编辑/上传/删除 `knowledge/*`，预览当前拼接结果与字符预算；role pack 只读浏览。
2. **显式重载**：`POST /api/agents/:id/knowledge/reload` 或保存知识后自动重建 runtime，避免操作者必须重启/改系统提示。
3. **预算可见性**：在 Agent 设置页显示私有知识/身份文件已用字符、是否触顶、哪些文件被截断。
4. **handoff 独立预算/固定优先级**：避免 `handoff-latest.md` 被大量普通知识挤出或反过来挤掉人工知识。
5. **版本与审计**：知识文件编辑历史、作者、关联审计事件；备份/恢复时校验 checksum。
6. **检索/拆分**：大量知识按主题拆分/按需检索（RAG）而非全部注入 system prompt；多语言知识包（中/英）支持。
7. **打包一致性**：Lite 便携包如需私有 agent 知识，应设计与 `agents/<name>` 对齐的存储与迁移流程。

8. **handoff 归档与自动记忆提炼（2026-12-19，配合上下文自动治理）**：auto-handoff/compact/reset 前除 `handoff-latest.md` 外归档 `handoff-archive/<time>.md`（含未完成任务、关键决策/约束、相关文件/路径、下一步与来源 id），并自动提炼有限事实/决策/偏好写入私有知识或 shared memory；需去重、supersede、敏感词过滤与审计；不能只靠截取最近 10 条消息。
9. **Shared memory 连线**：将 `agent-shared-memory.mjs` 的 profile/commits/memory.log 与 handoff/context guard 联动（feature 开启时 reset 前落记忆并注入下一轮）；提供 UI 查看/编辑/预算；评估默认开启范围。
10. **旧 native session 可检索归档**：Claude/Codex/Hermes/DSH 旧会话日志保留/归档但不注入；提供按需搜索或人工定位入口，避免 reset 后信息只能翻磁盘文件。
