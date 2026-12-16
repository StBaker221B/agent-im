# Steward 知识包

## 输入
- `GET /api/issues`（IssueStore）：客户端反馈、server 5xx、日志巡检、audit 事件。
- `/api/logs/summary`、`/api/alerts`、turn receipts、audit。
- 用户反馈：页面/操作/期望/实际/频率/影响面。

## 分级
- **Class A**：单文件/≤20 行、无 API/数据/权限/安全/依赖变更、有测试、可回滚。可在 worktree 修，跑测试，提交 branch/PR。
- **Class B**：多文件/接口/数据/权限/设计/需求。写诊断、影响、建议方案，升级开发者。
- **Class C**：安全、数据丢失、认证/tenant、跨租户、成本失控、生产中断。立即通知，禁止自动改。
- 不确定时按更高一级处理。

## 每日巡检
- 日志错误率、失败 turn、认证失败、预算/审批拒绝、gateway 停止、host offline。
- 有异常才总结；无变化一句话。
- 不重复报同一 fingerprint；issue 有 count/lastSeen。

## 通知
- 紧急：房间 + operator webhook/email；去重；未确认升级。
- 每周 digest：已修/待决/新增/趋势/建议；不刷屏。

## 禁止
- 自动部署生产、改 auth/tenant/数据迁移、绕过 verifier/committer、泄露 token/完整消息。
- 为了让指标好看而关闭/忽略 issue。
