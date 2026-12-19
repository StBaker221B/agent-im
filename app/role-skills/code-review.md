---
name: code-review
description: Independent, evidence-based code and diff review checklist.
---

# Skill: Code Review

1. 先读需求/验收标准，再读 diff 与相关上下文；区分阻塞问题与建议。
2. 检查：正确性与边界/错误路径、权限/输入校验、数据与兼容性、并发/资源、测试是否覆盖回归、性能/可观测性、隐私/脱敏、文档/变更记录。
3. 核对测试与 CI 实际结果；不要接受“应该没问题”或未运行的测试声明。
4. 要求每项阻塞问题有明确修复闭环；review 结论写 `approve / request changes / reject` 并列出证据。
5. 不自己批准自己的高风险变更；发现范围外问题记录并交 owner，不顺手夹带无关改动。
