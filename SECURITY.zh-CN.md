# 安全策略

[English](SECURITY.md) | 简体中文

Agent IM 是一个面向可信网络的本地优先项目。威胁模型、已实现的防护措施和已知限制见 [docs/security.md](docs/security.md)。

## 支持的版本

仅最新的 `main` 分支会获得安全修复。

## 报告漏洞

请**不要**为安全漏洞公开提交 issue。

- 如果可用，请使用本仓库的 GitHub 私密漏洞报告（"Security" → "Report a vulnerability"）。
- 请包含：受影响的版本/提交、问题描述、复现步骤或概念验证，以及潜在影响。
- 在公开披露之前，请给维护者留出合理的时间来响应并发布修复。

我们会尽快确认收到报告，并与你协调修复和披露时间线。

## 范围和已知限制

- 本项目未针对暴露于公网进行安全加固。
- Matrix 客户端之间没有端到端加密。
- 工具审批钩子是应用层门禁，而不是操作系统沙箱。见 [docs/security.md](docs/security.md)。
- 没有内置的默认管理员密码。请使用强密码通过 `scripts/init-instance.mjs` 初始化实例，或在首次启动时提供 `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD`。
