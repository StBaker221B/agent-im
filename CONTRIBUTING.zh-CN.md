# 为 Agent IM 做贡献

[English](CONTRIBUTING.md) | 简体中文

感谢你的关注！欢迎提交 issue 和 pull request。

## 开始之前

- 阅读 [README.zh-CN.md](README.zh-CN.md)、[docs/architecture.md](docs/architecture.md) 和 [docs/protocol.md](docs/protocol.md)（文档为中英双语：中文位于 `docs/`，英文位于 `docs/en/`）。
- 对于较大的改动，请先开 issue 对齐设计和范围。
- 提交贡献即表示你同意你的贡献按 [MIT License](LICENSE) 授权。

## 开发环境设置

要求：Node.js >= 22 和 npm。只有在手动/E2E 运行时才需要 Matrix homeserver，单元测试不需要。

```bash
npm install
npm install --prefix web
npm test                      # 应用测试
npm --prefix engine test      # 协议/适配器测试
npm run check                 # ESLint + Prettier
npm run build --prefix web    # Web 构建
# 或运行完整检查：
npm run verify
```

`docs/development.md` 涵盖仓库布局、命令、测试策略和扩展点。

## 编码规范

- `app/` 和 `engine/` 在运行时必须保持零依赖（仅使用 Node 内置模块）。
- 遵循现有风格；对 app/engine/web/scripts/bench 代码运行 `npm run format`。
- 为协议行为变更（`engine/test/`）和应用行为变更（`app/test/`）编写测试。
- 不要硬编码用户名、凭据、机器路径或运行时二进制路径：使用 `agent-im.config.json` / 环境变量。
- 不要将密钥、Matrix 访问令牌和 `app/data/` 提交到版本库。
- 保持改动聚焦；当行为或配置发生变化时更新文档。

## Pull Request

- 描述问题、方案以及你如何验证。
- 确保 `npm run verify` 通过，并附上你运行的命令。
- 关联相关 issue。保持 PR 小而便于审查。

## 报告安全问题

请勿为漏洞公开提交 issue。请遵循 [SECURITY.zh-CN.md](SECURITY.zh-CN.md)。
