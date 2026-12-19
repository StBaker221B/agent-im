# Agent IM 文档索引

简体中文 | [English](en/README.md)

面向使用者、运维与贡献者的公开文档。**每次修改/修复/需求变更/审查整改均须按 [development.md](development.md)「文档记录规则」同步记录到 issue-log/requirements/decisions 与对应文档（中英双语）。**英文文档位于 `docs/en/`（见 [English index](en/README.md)）。建议阅读顺序：先看需求与版本形态，再看架构/协议/运行时，最后按部署/运维/排障查阅。

## 需求与追溯

| 文档                               | 内容                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| [requirements.md](requirements.md) | **当前需求基线**：目标/原则、部署形态、角色权限、功能需求、非功能需求、验收基线、已知边界与路线  |
| [issue-log.md](issue-log.md)       | **问题与修复台账**：联邦/IM/运行时 ToolGate/任务/运维/打包发现的问题、根因、修复、验证、维护经验 |
| [decisions.md](decisions.md)       | 架构决策记录（ADR）：鉴权、身份、数据层、审批、上下文、打包、节点网络、组织协同等                |
| [glossary.md](glossary.md)         | 术语表（Agent home、Floor/Bus、Handoff、Peer、Guest、Org 等）                                    |
| [references.md](references.md)     | 外部调研与参考链接                                                                               |

## 核心设计

| 文档                                               | 内容                                                                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [architecture.md](architecture.md)                 | 组件/进程模型、代码布局、数据模型、消息/Agent 流程、调度、长期运行、多租户、工作台、安全姿态、运行模式与生命周期 |
| [protocol.md](protocol.md)                         | 消息信封、投递/唤醒、floor/bus、回复标记协议、任务协议、watchdog                                                 |
| [runtimes.md](runtimes.md)                         | Runtime adapter（Claude/Codex/Hermes/OpenClaw/DSH/script）、配置、能力差异、ToolGate 审批钩子、session 生命周期  |
| [security.md](security.md)                         | 威胁模型、认证/租户/可见性、组织/访客/节点权限、工具与执行安全、隐私与数据保留、明确不防                         |
| [workbench.md](workbench.md)                       | 工作台：工作图、任务生命周期、工作区与租约、产物/验收/验证                                                       |
| [roles-and-teams.md](roles-and-teams.md)           | 21 个角色模板、知识包、工具模式、5 个团队模板                                                                    |
| [knowledge-management.md](knowledge-management.md) | **知识库管理**：角色知识包、私有知识、身份/规则文件、handoff 快照、拼装顺序、预算、热更新、备份与改进路线        |
| [agent-concurrency-design.md](agent-concurrency-design.md) | **同一 Agent 跨对话并行与共享记忆设计**：lane/并发/共享记忆、生命周期、迁移与测试（v0.4 设计门禁通过） |
| [p0-impl-notes.md](p0-impl-notes.md)               | **P0 只读落地调研**：现有代码接口对照、文件/函数级改动点、slot/session 生命周期、风险与迁移（中文）         |
| [agent-concurrency-review-checklist.md](agent-concurrency-review-checklist.md) | **v0.4 独立评审门禁**：M1–M8 必改项、S01–S10 验收场景、证据映射与通过结论（中英双语）                  |
| [agent-concurrency-impl-plan.md](agent-concurrency-impl-plan.md) | **v0.4 实现拆分**：P0–P4 可派发任务、owner、依赖、验收、feature gate、回滚与重启关系（含英文摘要） |
| [app-packaging-design.md](app-packaging-design.md) | **桌面 App 打包就绪**：单节点安装、本地服务发现、鉴权、原生能力、升级安全与 Web 共存                     |

## 部署、网络与版本

| 文档                                                           | 内容                                                                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [matrix-vs-lite.md](matrix-vs-lite.md)                         | **Matrix 版与 Lite（去中心化）版对照**：能力矩阵、启动/打包、数据差异、选型与分支维护                                                                               |
| [deployment.md](deployment.md)                                 | 部署与运维：Matrix/Tuwunel、初始化、环境变量、认证与 secrets、备份恢复、审计、排障、远程 Runtime Host、LAN 节点网络、Matrix 局域网联邦、Lite/standalone、打包与通知 |
| [node-network-design.md](node-network-design.md)               | 节点网络设计：单安装包节点、发现/配对、peer 执行、事件镜像、节点 workspace root                                                                                     |
| [decentralized-org-design.md](decentralized-org-design.md)     | 去中心化组织网络设计：组织账本、成员/多签、房间/任务 DAG、访客、备份恢复与 Matrix 落地映射                                                                          |
| [matrix-federation-research.md](matrix-federation-research.md) | Matrix/Tuwunel 路线研究与里程碑（M1–M4 状态）                                                                                                                       |

## API 与开发

| 文档                                 | 内容                                                           |
| ------------------------------------ | -------------------------------------------------------------- |
| [api-reference.md](api-reference.md) | HTTP API、认证、权限与通用限制，以及近期修正/补充端点说明      |
| [development.md](development.md)     | 仓库布局、命令、测试策略、CI、代码约定、调试、扩展点与文档维护 |
