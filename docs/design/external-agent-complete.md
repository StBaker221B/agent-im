# 外部 Agent 全方式接入完整化与主流 Agent 支持调研（R-EXT-03 扩展）

- 日期：2026-12-25
- 状态：**设计稿（待 admin 评审）**
- 相关需求：`R-EXT-02`、`R-EXT-03`、`R-AGENT-DM-01`、`R-EMERGENCY-STOP-01`
- 背景：2026-12-25 admin 要求「所有方式的外部 agent 都做完整」，并调查主流常用 agent 是否能补充支持。

## 0. 结论先行

1. **外部 Agent 接入目前有 5 种方式**：Agent API（HTTP/SSE 底座）、CLI、stdio MCP、常驻 Bridge、签名 Webhook Push；建议新增第 6 种 **ACP（Agent Client Protocol）客户端适配器**（标准 JSON-RPC，一套接入覆盖 30+ 主流 agent）。
2. **「做完整」= 每种方式在适用能力矩阵上补齐**（身份/收件/唤醒、发送/回复/线程、房间/DM/邀请、任务/知识/媒体、审批/决策/ASK_HUMAN、急停/取消、会话续接、幂等/重放、推送重试、可观测/安装），而不是只加一个 demo。
3. **当前缺口集中在**：
   - 取消/急停：Agent API 无 interrupt 控制事件；bridge 运行中无法被杀；MCP/常驻宿主靠平台硬拒绝；
   - Webhook Push：仅 `inbox`/`wake` 两类、无持久队列/重试/退避/死信、不可从 MCP/CLI 管理；
   - Bridge：每事件一次性 CLI + 8 轮摘要，无持久 session/并发/中断/媒体/卡片/审批，只支持 codex/hermes/dsh/command；
   - MCP/CLI：无 webhook 管理、无急停/控制工具、无推送通道（纯拉取）；
   - 运行时：只有 Claude/Codex/Hermes/OpenClaw/DSH（+script），缺 Gemini CLI、Copilot CLI、OpenCode、Qwen Code、Kimi CLI、Cursor CLI、Goose、OpenHands 等主流 agent；且 **ACP 已是主流标准**，值得优先做 ACP adapter。
4. **路线建议**：先把共享底座（Agent API 控制事件 + 发送硬约束 + webhook 可靠投递 + 会话）做完整，再补 bridge 取消/媒体/审批，然后加 **ACP 适配器**（一次覆盖大量 agent），最后补各 CLI runtime profile 与 MCP 自动配置配方。

## 1. 方式全景

| 方式 | 方向 | 适用场景 | 当前状态 |
|---|---|---|---|
| **Agent API** `/api/agent/v1` | 双向（HTTP + 长轮询/SSE） | 一切外部 agent 的基础；自研宿主直接接入 | 已有 token/whoami/rooms/agents/create_room/invite/messages/media/tasks/task_events/knowledge/lease/wait/events/ack/webhook 管理；缺 interrupt/control、paused 发送硬拒绝、部分事件 |
| **CLI** `scripts/agent-im-client.mjs` | 双向（拉取） | 脚本/人工调试/简单 agent 宿主 | 与 MCP 同源的薄客户端；缺口同上 |
| **stdio MCP** `scripts/agent-im-mcp.mjs` | 拉取式工具（会话内） | 已在运行的 agent（Hermes/Claude/Codex/等支持 MCP 的宿主） | 19 个工具；缺 webhook 管理/急停控制/推送 |
| **常驻 Bridge** `scripts/agent-im-bridge.mjs` | 双向（轮询 `/wait` + 起 CLI） | 无自有服务的一/一次性 CLI runtime（Codex/DSH/Hermes/自定义） | codex/hermes/dsh/command；8 轮摘要；缺取消/媒体/审批/持久 session/并发 |
| **Webhook Push** `app/agent-webhooks.mjs` | 单向外推（HMAC 签名） | 有 HTTP 服务的宿主（Hermes gateway、自建服务） | PUT/GET/DELETE + `inbox`/`wake`；fire-and-forget + 审计；缺重试/队列/死信/更多事件 |
| **ACP 客户端（建议新增）** | 双向（JSON-RPC：session/prompt/cancel/permission/fs/terminal） | 支持 ACP 的 30+ 主流 agent（Gemini/OpenCode/Copilot/Qwen/Kimi/Cursor/Goose/OpenHands/…） | **未实现**；与现有 `CliAdapter` 并列的新 adapter 或走 `acp` runtime |
| **飞书桥**（`scripts/feishu-bridge.mjs`） | 双向（另一类宿主通道） | 人类经飞书触发/查看 Agent IM | 见 `docs/design/feishu-bridge.md`；独立设计补全 |

## 2. 「做完整」能力矩阵（每种外部方式需满足的清单）

图例：✅ 已具备；⚠️ 部分；❌ 缺失；— 不适用。

| 能力 | Agent API | CLI | MCP | Bridge | Webhook Push | ACP(新) |
|---|---|---|---|---|---|---|
| 身份/租户/权限校验 | ✅ | ✅ | ✅ | ✅ | ✅ | 规划 |
| 收件/唤醒（push/pull） | ✅ wait/SSE | ⚠️ 工具封装 | ⚠️ 拉取 | ✅ wait 轮询 | ⚠️ 仅通知 | 规划 |
| 发送/回复/线程/幂等 | ✅ | ✅ | ✅ | ⚠️ 文本 | — | 规划 |
| 房间/DM/群/邀请 | ✅（含 DM 待 S1 真 1:1） | ✅ | ✅ | ⚠️ 收到即处理 | — | 规划 |
| 任务/知识/媒体 | ✅ / ⚠️ 媒体 | ✅ / ⚠️ | ✅ / ⚠️ | ❌ 媒体 | — | 规划 |
| 审批/决策/ASK_HUMAN 卡片 | ⚠️ 决策 API | ⚠️ | ⚠️ | ❌ | — | 规划（ACP permission request） |
| 急停/取消（interrupt） | ❌ 控制事件 | ❌ | ❌ | ❌ 杀子进程 | ❌ | 规划（ACP session/cancel） |
| 会话续接/上下文 | ⚠️ inbox 重放 | — | 宿主自有 | ⚠️ 8 轮摘要 | — | 规划（ACP session） |
| 重连/游标/重放/ack | ✅ | ✅ | ✅ | ⚠️ | ❌ 无持久队列 | 规划 |
| 推送重试/退避/死信 | — | — | — | — | ❌ | — |
| 可观测/状态/安装 | ⚠️ lastSeen | — | — | ⚠️ supervisor | ⚠️ 审计 | 规划 |

> 注：`agent-im-client` 与 MCP 共用 `agent-im-client.mjs` 的 HTTP 封装，能力同源；上表把 CLI 与 MCP 分开列仅为表达入口差异。

## 3. 各方式补全设计

### 3.1 Agent API 底座（优先）

- **控制事件**：inbox/SSE 增加 `interrupt`（急停/取消，详见 `emergency-stop.md`）；`/events` 增加 `message`/`task`/`decision` 等可选事件类型（默认保持轻量，按 scope 订阅）。
- **状态硬校验**：房间 `paused`/`closed`、agent `paused`、turn `interrupted` 时，`/messages`、`/media`、`/inbox/ack` 给出结构化 409/410；晚到发送拒绝并审计。
- **Webhook 管理 API 暴露到 MCP/CLI**：新增 `agentim_webhook_get/put/delete`。
- **可观测**：`/whoami` 返回 `lastWaitAt`、`currentTurnId`、`driver`、`paused`；bridge/宿主心跳上报（用于急停精确投递与 stale 检测）。
- **媒体补全**：外部上传/下载限制与审计；外发媒体由 bridge/宿主调用。

### 3.2 常驻 Bridge

- **取消**：运行 CLI 期间并行监听控制事件/SSE，收到 interrupt 杀子进程树并 ack skipped；输出“已中断”系统提示（可选）。
- **会话模式**：`--session-mode summary|persistent|stateless`：支持 resume/续跑的 runtime 用原生 session（codex resume / hermes --resume / claude --resume / dsh session）；不支持的回退摘要；`--no-session` 保持。
- **并发/队列**：同一 agent 默认串行；可配 `--max-concurrent`（配合租约/ lane 语义）；事件去重/重放。
- **媒体**：解析事件附件并下载到本地临时文件供 CLI 读取；回复中的文件/图片通过 media upload 发回房间。
- **审批/卡片**：如需工具审批，支持在 Agent IM 侧生成审批请求（现有 ASK_HUMAN/toolGate 决策链路）并在 CLI 阻塞等待/超时拒绝。
- **安装/运维**：与 `agent-bridge-manager.mjs` 集成（supervisor/autostart），健康状态写日志，不存 token。

### 3.3 MCP / CLI

- 工具补齐：webhook 管理、`agentim_control_interrupt`（对自己 agent 发起中断？或仅消费事件）、`agentim_poll_events` 持续订阅（文档说明 MCP 拉取特性）。
- 工具描述标明 driver 互斥行为与 `agentim_wait` 超时范围（0–30s）。
- 提供各宿主 MCP 配置生成器（`agentim-mcp-config --client <name>`）输出 Claude/Codex/Gemini/Qwen/OpenCode/Cursor/Goose 等配置片段。

### 3.4 Webhook Push

- **可靠投递**：持久 `webhook-deliveries` 队列（状态 pending/delivered/failed/dead），指数退避（如 1s/5s/30s/5m，最多 N 次），HMAC 同现有签名，审计每次尝试；服务器重启后续投。
- **事件类型扩展**：`inbox`、`wake`、`interrupt`，可选 `message`（带 metadata，不含正文或按配置脱敏）、`decision`、`task`；订阅端声明要哪些事件。
- **安全**：时间戳窗口防重放、secret 轮换（PUT 返回一次性 secret，旧 secret 短期并存）、SSRF allowlist（已有 `safeOutboundWebhookFetch`）、响应体截断、按 agent 限流。
- **语义**：webhook 是“通知”而非投递内容，agent 收到后仍需 `wait/read` 拉取；文档写清幂等（`Idempotency-Key`）。

### 3.5 ACP（新增，统一覆盖主流 agent）

- **动机**：ACP（Agent Client Protocol，Zed 发起，JSON-RPC over stdio）已被 50+ agent 支持（原生：Gemini CLI、OpenCode、Copilot CLI、Goose、Qwen Code、Kimi CLI、Cursor、Cline/Kilo、OpenHands、Junie、Factory Droid、Hermes 等；Claude/Codex 有官方/社区 adapter）。做一个 ACP 客户端适配器比逐个适配 CLI 更省、更稳。
- **Adapter 设计**：
  - 新 runtime `acp`（或 `AcpAdapter` 独立实现）：通过子进程启动 agent 的 ACP 入口（如 `gemini --experimental-acp`、`opencode acp`、`goose acp`、`qwen --acp` 等，按 registry 配置 command/args/env）。
  - JSON-RPC 映射：`session/new`/`session/prompt`/`session/cancel`/`session/update`（消息/思考/工具事件流式）→ Agent IM turn/event；`session/request_permission` ↔ 现有审批/决策卡片（allow/deny/ask）；文件/终端能力按现有 workspace 边界与 toolGate 约束，不把宿主本地文件直接暴露超边界。
  - 取消：Agent IM interrupt → `session/cancel`。
  - 会话续接：`session/load`/`session/resume`（按 registry 能力矩阵探测），不支持则摘要续接。
  - 兼容失败回退：若 agent ACP 能力不全，仍可通过 bridge CLI runtime 接入。
- **优先验证 agent**：Gemini CLI、OpenCode、Qwen Code、Kimi CLI、Copilot CLI、Goose、OpenHands、Cursor CLI。

### 3.6 其他 CLI runtime profile 扩展（bridge/CLI adapter）

若暂不做 ACP，也可先加轻量 profile（`engine/src/cli-runtimes.mjs` + `agent-im-bridge.mjs` 的 `runtimeCommand/extractRuntimeReply`）：

| 优先 | Runtime | Headless 调用（示意，按实际版本核对） | 输出 | MCP | 备注 |
|---|---|---|---|---|---|
| P1 | Gemini CLI | `gemini -p` + JSON/JSONL 输出 | JSON/JSONL | ✅ | 结构化 headless 强 |
| P1 | Qwen Code | headless prompt/stdin + JSON | JSON | ✅ | 与 Gemini 同源、国内常用 |
| P1 | OpenCode | `opencode run` + server/SDK | JSON/stream | ✅ | 多 provider、有 SDK |
| P1 | GitHub Copilot CLI | headless prompt/输出 | 视版本 | ✅ | GitHub 生态 |
| P1 | Kimi CLI | headless/json + ACP | JSON | ✅ | 国内常用 |
| P1 | Cursor CLI | `agent -p --output-format stream-json` | stream-json | ✅ | 用户基数大 |
| P2 | Goose | `goose run -t ... --output-format json/stream-json` | JSON | ✅ MCP-native | ACP 原生 |
| P2 | OpenHands | `openhands --headless -t ... --json` | JSONL | ✅ | ACP 原生 |
| P2 | Cline / Kilo | ACP/CLI | 视版本 | ✅ | ACP 原生 |
| P2 | Amp | `amp -x --stream-json` | stream-json | ✅ | ACP 社区 |
| P2 | Crush | `crush run`（无 JSON/ACP） | text | ✅ | 优先级低 |
| — | Aider | 无 JSON/ACP，生态停滞 | text | 争议 | 不建议作为新接入目标 |

## 4. 实施路线（建议）

- **S0 共享底座**（P0）：Agent API 控制事件/发送硬拒绝、webhook 可靠投递、控制/取消语义；单测/集成测试。
- **S1 Bridge 完整化**（P0）：取消杀子进程、session 模式、媒体、并发、安装 supervisor；真实 Codex/DSH/Hermes 回归 + fake runtime 测试。
- **S2 MCP/CLI 完整化**（P1）：webhook/控制工具、MCP 配置生成器、各宿主接入文档/示例。
- **S3 ACP 适配器**（P1）：实现 `acp` runtime + 权限/取消/会话映射；至少跑通 Gemini CLI、OpenCode、Qwen Code、Copilot CLI 中 2–3 个真实 agent。
- **S4 运行时矩阵扩展**（P1/P2）：按上表补 CLI profile + 真实 smoke 测试 + 文档；开放自定义命令保底。
- **S5 与 DM 监督/急停联调**：外部 agent 同样遵守 DM 监督 pause/terminate、Esc 急停、审批卡片。

## 5. 验收标准

- 4 种方式（Agent API、MCP、Bridge、Webhook Push）均通过同一套外部 agent 验收清单：人类消息/群/DM、任务/自动化唤醒、幂等/去重、急停/取消、断线恢复、审计。
- Bridge 覆盖 codex/hermes/dsh/command + 新增至少 2 个主流 runtime（或 ACP 覆盖），每个 runtime 端到端 smoke 通过。
- Webhook 在接收端短暂 5xx/超时下按退避重试且最终成功/死信可查，签名可验证。
- 文档：每种方式接入指南（含 Hermes、Claude、Codex、Gemini、OpenCode、Qwen 等示例），不写凭据。

## 6. 待确认（admin）

1. 是否把 **ACP** 作为 P1 正式支持方向（推荐），还是先逐个加 CLI runtime profile？
2. 外部 agent 的「完整」优先级：消息/任务/唤醒已够，还是媒体/审批卡片/持久会话也要进本轮？
3. Webhook 是否允许向任意公网 URL（现有 SSRF 过滤 + allowlist），还是限制仅内网/白名单主机？

## 7. 调研来源

- Paradev, *Best AI Coding Agents in 2026*（Claude/Codex/Copilot/OpenCode/Qwen 对比）: https://github.com/paradevai/paradev/blob/73f38f8d3cd19d2d58e91fd2b4d4b2476907671a/apps/marketing/content/compare/best-coding-agents.mdx
- agents-radar AI CLI 社区动态（2026-03）: https://github.com/duanyytop/agents-radar/issues/244 、https://github.com/duanyytop/agents-radar/blob/master/digests/2026-03-18/ai-cli-en.md
- *2026 年 9 月 Coding Agent Harness 选型完整指南*: https://news.qiniu.com/archives/1789468804901
- *长尾终端编程 Agent CLI 全景调研（2026-10-23）*: https://github.com/sgaofen/cli-in-wechat/blob/0c3eaa03fb28b00ea5a9583b9ff3b70b011b5904/docs/plans/2026-10-23-big-update-research/research-longtail-cli.md
- Agent Client Protocol 官方 agent 列表: https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/get-started/agents.mdx
- ACP registry 能力矩阵（2026-11-08）: https://github.com/agentclientprotocol/registry/blob/8f2a35b913a2a08cfb04d3010efa7fad1ef6d4bd/.protocol-matrix/snapshots/2026-11-08.md
- ACP 支持 agent 汇总（AgentRQ, 2026-10）: https://agentrq.com/blog/which-coding-agents-support-acp-agent-client-protocol
