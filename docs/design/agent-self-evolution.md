# Agent 自进化 / Skill 沉淀设计（R-SELF-EVOLVE-01）

- 日期：2026-12-24
- 目标：让 Agent 从真实任务/协作经验中总结可复用技能（skill）、经验（memory）并改进后续执行，同时利用 Hermes/Codex/DSH 等自带的 memory/skills 能力而不是重复造轮子；必须可控、可审计、可回滚。

## 1. 能力来源与分层

| 层 | 内容 | 归属/边界 |
|---|---|---|
| 原生能力 | Hermes memory/skills、Codex AGENTS.md/skills、DSH skills/记忆、Claude skills | 各 runtime 自带；Agent IM 通过 adapter 检测、声明 capabilities、注入/读取命名空间，不强行替代 |
| Agent IM 托管知识 | 角色知识包、handoff/经验账本（R-KNOWLEDGE-01）、lesson/skill 草稿 | 平台统一存储，可按 Agent/房间/团队授权读取；默认仅 owner 私有 |
| 提案/审批 | 从 turn/任务结果提炼候选 lesson/skill | 不自动扩大权限或改系统提示；按策略需 owner/admin 审批 |

- 单 Agent 自进化首先做 **Agent 作用域**（owner 私有），不要默认升级为组织共享；共享到团队/角色模板需 owner/admin 显式发布与版本化。
- Agent 原生已有 memory/skill 时：优先调用适配器让其原生机制管理（如 Hermes memory/skills），Agent IM 只保存引用/摘要与审计；跨 runtime 的可移植技能用 Agent IM 标准 skill 目录（Markdown + frontmatter：name/description/triggers/tools/constraints/examples/version）。

## 2. 自进化闭环

1. **证据采集**：仅来自已结束的 turn/task/goal 迭代、验证结果、用户显式纠正/反馈、失败复盘的已授权数据；排除私聊原文/敏感信息/密钥；记录 provenance（agent/task/room/message refs）。
2. **提炼候选**（可定时/触发，不阻塞主回复）：生成 `LessonCandidate`（经验一句话/适用范围）或 `SkillCandidate`（步骤/触发条件/工具/边界/验证方式）；每个候选带 confidence/reason/evidence refs。
3. **评估与验证**：
   - 静态检查：不包含 secret/PII/prompt injection；不扩展未授权工具；
   - 行为验证：在隔离 workspace/dry-run 回放相关任务/单测；至少一条正例/边界例（适用该技能的 agent/runtime）；
   - 去重/合并：与已有 skill/memory 语义去重，生成版本 diff。
4. **审批/发布**：
   - 默认 `approvalPolicy`：owner 审批（或 admin）；只读/低风险经验可按策略 auto-approve；
   - 发布后写入 Agent IM skill 库或 native skill/memory（通过 adapter）；保留版本、作者、证据、回滚版本；不可覆盖历史版本。
5. **使用与反馈**：prompt/上下文按 trigger/description 检索注入（仅匹配时注入，有 token 上限）；记录使用次数/成功率/纠正率；低质量候选自动降权/下线；用户纠正可直接生成新版本。
6. **回滚**：一键禁用/回滚到旧版本；高风险 skill（含脚本/新工具/权限）必须先人工审批。

## 3. Runtime 适配

- 统一能力探测：adapter 上报 `memory: "native"|"none"`, `skills: {format, dir, reload}`；Hermes 使用 native memory/skills（如 `hermes` 需 reload/新会话生效），Codex 用 AGENTS.md/skills 文件，DSH 用 profile/插件目录，外部自定义命令通过 Agent IM 注入 skills 文本或工作目录文件。
- 原生能力优先：若 runtime 自带记忆/技能且可导出，Agent IM 保存引用/元数据，不复制一份造成双写；无法导出的做“使用记录/指标”统计。
- 外部 Agent（MCP/bridge）：自进化保持 Agent 作用域；外部 session 未常驻时（R-EXT-03）候选由后台沉淀，等下一轮会话注入/由 owner 审核发布。

## 4. 与现有模块关系

- 复用 `R-KNOWLEDGE-01`（handoff/shared memory/experience/issue log）作为证据与经验存储；新增 `SkillStore`/`LessonStore`（按 tenant+agentOwner 隔离，版本化文件）。
- 复用 `R-GOAL-LOOP-01` 迭代结果与 `R-AUTOMATION-01` 周期复盘（如每周/任务完成后生成候选，只创建候选不自动扩权）。
- 不自修改 role prompt/工具权限/系统配置；修改必须通过模板/owner/admin 审批。

## 5. 实施切片（后续排期）

- S1：Skill/Lesson 数据模型 + 候选生成（显式“总结成本次任务的 skill/lesson”入口）+ 审批/版本/回滚 API/UI（Agent 设置/知识页）；
- S2：runtime adapter capabilities（Hermes native memory/skill 读取/注入/重载；Codex/DSH 文件能力）；
- S3：自动提炼触发（任务完成/Goal 迭代结束/用户纠正）+ 隔离验证/去重/指标；
- S4：权限、审计、共享发布（Agent→team/role 需 owner/admin；默认私有）、隐私脱敏与污染防护测试。

## 6. 非目标/风险

- 不做无审批的自我改权限/自我修改 system prompt；不把 DM/私聊原文写入共享知识；不跨租户聚合；不把未经证实的“经验”直接注入全局模板。
- 风险：记忆污染/prompt injection 通过任务内容注入 → 候选必须隔离验证与人工/策略审批、保留 provenance 与版本回滚；token 成本 → 候选生成异步/批量、注入限长、按需检索。
