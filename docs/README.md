# Agent IM 文档索引

简体中文 | [English](en/README.md)

面向使用者与贡献者的公开文档。英文文档位于 `docs/en/`（索引见 [English index](en/README.md)），英文项目概览见 [README](../README.md)。

| 文档 | 内容 |
|---|---|
| [requirements.md](requirements.md) | 当前需求基线（Matrix/Lite 共享需求；Lite 分支实现 standalone 去中心化/便携打包） |
| [issue-log.md](issue-log.md) | 问题与修复台账/教训（matrix 分支修复记录，作为 lite 回移参考清单） |
| [matrix-vs-lite.md](matrix-vs-lite.md) | Matrix 版与 Lite（去中心化）版对照、启动/打包/选型 |
| [knowledge-management.md](knowledge-management.md) | 知识库管理：角色知识包、私有知识、身份文件、handoff、预算与热更新（含 lite 分支差异说明） |

| 文档 | 内容 |
|---|---|
| [architecture.md](architecture.md) | 组件、进程模型、数据模型、消息/agent 流程、多租户、工作台与存储 |
| [protocol.md](protocol.md) | 消息信封、投递/唤醒、floor 与 bus 模式、标记协议、任务协议、watchdog |
| [runtimes.md](runtimes.md) | Runtime adapter（Claude Code / Codex / Hermes / OpenClaw / DSH）、配置、审批钩子、session |
| [api-reference.md](api-reference.md) | HTTP API、认证、权限与通用限制 |
| [deployment.md](deployment.md) | 部署：Matrix homeserver、新实例初始化、环境变量、运维、备份与排障 |
| [development.md](development.md) | 仓库布局、命令、测试、代码约定、扩展点 |
| [security.md](security.md) | 威胁模型、认证/租户/可见性、审批、隐私基线、已知限制 |
| [workbench.md](workbench.md) | 工作台：工作图、任务、工作区/租约、产物、验证 |
| [roles-and-teams.md](roles-and-teams.md) | 角色模板、知识包、工具模式、团队模板 |
| [glossary.md](glossary.md) | 术语表 |
| [decisions.md](decisions.md) | 架构决策记录（ADR） |
| [references.md](references.md) | 外部调研与参考链接 |
| [node-network-design.md](node-network-design.md) | 节点网络设计草案：单安装包节点、局域网发现、Matrix 联邦、任务归属与节点 workspace root |
| [decentralized-org-design.md](decentralized-org-design.md) | 去中心化个人主机组织网络设计：身份/Master 多 host、组织账本、房间 DAG、液态组织任务 DAG、public 策略与版本路线 |
