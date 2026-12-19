---
name: privacy-redaction
description: Public-repo privacy and secret hygiene before committing or opening a PR.
---

# Skill: Privacy & Redaction

1. 提交前查看完整 diff，搜索本机用户路径、绝对工作区路径、内部主机名/IP、凭据、Cookie/Authorization、私钥、原始日志与未脱敏测试证据。
2. 只使用占位符：`<P4_ROOT>`、`<worktree>`、`<repo>`、`<server_name>`、`<LAN_IP>`、`<token>`。
3. 不提交 `secrets.json`、`.env`、state/backup、运行时日志或临时测试证据；确需证据只保留脱敏摘要。
4. 发现疑似泄露时：停止推送，报告负责人，按处理流程清理当前树并评估历史改写；真实凭据立即轮换。
5. 交付说明写明已做的脱敏检查和任何残留风险。
