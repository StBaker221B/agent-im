# 安全与隐私基线

简体中文 | [English](en/security.md)

Agent IM 当前面向**本地单机或受信任内网**，不是公网加固产品。本文列出资产、信任边界、已实现的防护、隐私基线以及明确不防/未完成的部分。

## 1. 资产与信任边界

| 资产                       | 位置                                             | 保护方式                                                            |
| -------------------------- | ------------------------------------------------ | ------------------------------------------------------------------- |
| Matrix access token / 密码 | `app/data/secrets.json`（或迁移前 `state.json`） | 文件权限（0600/ACL）、目录 gitignored；不进客户端、不进备份以外路径 |
| 应用用户与 session         | `app/data/auth.json`                             | 密码哈希、session token 哈希、HttpOnly cookie / Bearer              |
| 消息与房间内容             | Matrix homeserver（默认 loopback）               | Matrix 账号权限；无 E2E 加密（服务端可读）                          |
| 审计日志                   | `app/data/audit.jsonl`                           | 仅 admin 可读/导出；按租户过滤                                      |
| 审批/任务/工作区数据       | `app/data/*.json`、`workspaces/`                 | 控制面单写者；工作区路径边界检查                                    |
| 备份                       | `app/data/backups/`                              | 可选 AES-256-GCM 加密（`AGENT_IM_BACKUP_KEY`）                      |

信任边界：

- **人类用户**：`admin`（租户内管理用户/审核/备份/全局暂停）与 `member`。
- **Agent**：默认视为外部/半可信；可执行工具、访问工作区；通过角色/工具模式/fullAccess/审批约束。
- **Runtime host**：独立进程/机器，只拿 host token 执行 turn，不接触 Matrix token。
- **模型供应商**：agent 的提示/上下文会发送到所选 runtime/模型供应商；这是数据外发边界。

## 2. 威胁与现状

| #   | 威胁                            | 当前状态                                                                                                                                                                                                                                |
| --- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | 未授权 API 访问                 | 默认 auth on；仅公开入口（health、auth config/me/login、按配置开放的注册、`/api/dec/guest/{challenge,login,me}` 等）免 session；其余 `/api/*` 需 session/角色校验；Host/Origin 限制 loopback/5173，可用 `AGENT_IM_ALLOWED_ORIGINS` 扩展 |
| T2  | 凭据/备份泄漏                   | secrets 文件权限保护；备份可选加密；日志/审计不写 token；无内置默认管理员密码（首次启动需显式提供或由 init-instance 创建）                                                                                                              |
| T3  | Session 劫持/CSRF/XSS           | HttpOnly cookie、session 支持撤销/过期（可选）；写 API 限流；`AGENT_IM_SECURE_COOKIES=1` 用于 HTTPS 反代                                                                                                                                |
| T4  | 跨 tenant/房间数据泄漏          | 所有可见性 helper 按 tenant 收口；跨 tenant 返回 403/404；SSE 逐连接按可见性过滤；管理台只读 Oversight 有独立审计                                                                                                                       |
| T5  | Agent 工具滥用/prompt injection | 角色工具策略 + 工具模式 + 审批/工具门禁（Claude/Codex 可阻断）；**不是硬沙箱**                                                                                                                                                          |
| T6  | 恶意/被攻陷 agent               | agent 只能通过 Matrix 与 API 行动；管理面有 owner/grant 与审计；但同机进程权限相同，没有 OS 级隔离                                                                                                                                      |
| T7  | 权限提升/越权管理               | admin/owner/grant 检查；绑定人类或拥有 agent 的账号不能直接停用/删除；跨租户拒绝                                                                                                                                                        |
| T8  | 成本/资源 DoS                   | 日预算 `dailyBudgetUsd`、链上限、队列深度、规则 triage、写 API 限流、登录限流                                                                                                                                                           |
| T9  | 数据外发/供应商边界             | 无自动 DLP；发送给 runtime/模型的上下文由使用方自行评估；默认不把 Matrix token 交给 runtime                                                                                                                                             |
| T10 | 备份/迁移/升级                  | 启动自动备份（24h）、保留 7 份、可选加密；恢复流程见 [deployment.md](deployment.md)                                                                                                                                                     |

## 3. 认证、租户与可见性

- **认证**：默认开启（`AGENT_IM_AUTH=disabled` 仅用于本地单用户实验）。浏览器使用 HttpOnly session cookie；脚本使用 `Authorization: Bearer <token>`。登录失败 5 次/10 分钟限流；写 API 默认 120 次/分钟/IP。
- **用户**：每个登录用户拥有独立 Matrix 身份（MXID）；应用用户软删除（`status=deleted`），Matrix 账号因 Matrix API 限制保留但撤销 session/离开房间。
- **租户**：`tenantId` 硬隔离边界。`canSeeAgent`（tenant + admin/owner/visibility/grant）、`canAccessRoom`（tenant + 成员）、`canManageAgent`、`canInviteAgent`；拒绝访问写 `access_deny` 审计。
- **Agent 创建/归属**：已登录用户（含 `member`）可创建 agent；`ownerId` 为创建者、`tenantId` 继承创建者。`public` agent 对同租户所有成员可见并可私聊/邀请/使用，`private` 仅 owner/授权可见；仅 owner、admin 或 `admin` grant 可修改/删除；跨租户不可见。
- **房间可见性**：`public` / `team` / `private` 目录规则；私聊内容不进入普通目录搜索；管理台 Oversight 仅限 group 且含 agent 成员，且打开即写审计。
- **媒体**：媒体代理当前仅 admin 可用（成员级 room↔mxc 映射未完成）。
- **节点网络**：UDP 发现广播不自动建立信任；配对需要管理员生成的一次性码 + Ed25519 proof，配对后每方向 token 存在 `peers.json`；`/api/peer/*` 仅接受已配对节点，`cwd` 强制由执行节点本地解析；peer `toolGate`（claude/codex）由执行节点回调控制面 `api/agent-tools/gate`，控制面地址需对已配对节点可达；`node.json`（私钥）和 `peers.json`（token）需与 `app/data` 一起保护。peer 缺失/离线时使用 unavailable runtime 占位，不崩溃启动；重新配对会刷新对应 agent runtime 并更换 token。
- **组织节点远程执行**：`/api/net/exec/turn|info` 只接受同一联邦组织内活跃 host 的 Ed25519 签名请求（`X-AgentIM-Host/Ts/Sig`，10 分钟时间窗，`sharedOrgIds(sender)` 非空），执行端校验 `agentConfig` 且 `cwd` 强制为 null（执行节点本地解析 workspace）；`AGENT_IM_ORG_REMOTE_EXEC=0` 可关闭；每次执行写 `org_host_exec_turn` 审计；toolGate 暂不支持，控制面拒绝开启；组织成员 host 属于受信管理面，不要把不可信主机拉入组织。
- **组织网络控制面（内嵌 `/api/dec/*`）**：除 guest challenge/login/me 外必须本地 admin session（普通 member 仅可 GET `/api/dec/bootstrap`），防止普通成员创建/解散组织、授权访客、导出备份或触发同步；组织账本 `org.admin.set` 需要当前管理员严格多数签名，多管理员变更走跨主机签名请求/批准/cosign 合并流程，单机 master 无法单签改管理员集合。
- **组织内跨主机信任**：Matrix 联邦邀请仅接受与本组织活跃 host `matrixServerName` 域匹配的发送者，或配置的联邦 host master；远端普通用户/Agent 需属于组织目录。组织内联邦证书/CA/DNS 由嵌入 org-network 自动生成与刷新，私钥/CA 文件位于 `app/data/federation/`，需与数据目录一起保护。
- **访客（Guest）**：管理员按组织成员 `user_` 公钥授权并设 scope/到期；登录需对一次性 nonce 签名，nonce 单次有效；撤销授权立即清除其 guest session；guest 不占用本机 admin/master 身份，只能访问授权的 org/room/agent scope。
- **节点网络 V1 加固待办**：peer RPC 目前是局域网明文 HTTP + 按方向 Bearer token（配对 proof 为 Ed25519，但后续调用无 TLS/mTLS/证书 pinning/防重放）；UDP 发现 beacon 未签名，且默认只在默认网卡接口组播（多网卡/跨子网需要手动配对）；`node.json`/`peers.json` 仅设置文件权限（Windows 需额外 ACL）；peer 远端 turn 暂不支持取消/中断传播；outbox 上限 5000 条且无死信告警 UI；`AGENT_IM_GATEWAY=process` 不支持 peer-hosted agent。以上场景当前仅适用于受信任局域网，生产化前需要 TLS/签名/密钥保护与取消/清理策略。

## 4. 工具与执行安全

- **工具模式**：`template`（按角色推荐工具）、`off`（硬拒绝工具）；`fullAccess` 默认 true（新 agent），开启时 runtime 拿到完整/危险权限并跳过工具门禁；可在 Agent 设置关闭，使 Claude/Codex/DSH 退回角色/只读约束。普通成员创建的 agent 同样默认 `fullAccess=true`，因此 `member` 账号应只授予受信任用户；需要收紧时由 owner/admin 在 Agent 设置中关闭 `fullAccess` 或配合工具门禁。
- **审批 / ToolGate**：`ApprovalStore` 持久化 pending/approved/denied/paused、超时（默认 pause）、always-allow（agent+room+tool，默认 7 天 TTL）；Oversight/审批 UI 允许/拒绝/暂停/always-allow/撤销。Claude Code 通过模块相对路径 hook 以 exec 形式 `node <hook>` 经 `--settings` 注入；Codex 通过 `-c hooks.PreToolUse=[...]`（当前 CLI 字段 `timeout` 秒；Windows npm `.cmd` shim 解析为 node+JS 直接启动以避免引号破坏）+ 生成的桥接脚本接入同一 `/api/agent-tools/gate`；gate 对 `Bash/PowerShell/Shell` 做平台别名匹配；`fullAccess=true` 会跳过门禁；Hermes 需手动配置 hook；OpenClaw/DSH 无逐工具回调（合作式）；远程 runtime host 暂不支持 toolGate。
- **通知/外发凭据**：SMTP 凭据仅来自 `AGENT_IM_SMTP_*` env（支持 465 隐式 TLS、587 STARTTLS、内网明文；AUTH LOGIN），不写入状态/日志/提示；Operator webhook URL 配置在 `state.json.policy.operator`（可指向内网/公网），载荷含标题/文本/issueId/严重度，不要配置含敏感查询参数的 URL；Webhook/SMTP 属于主动外发边界，需由管理员控制。
- **工作区边界**：工作区路径必须为已存在绝对目录且在允许范围内；git worktree / snapshot / cleanup 有路径逃逸检查；租约区分 rw 独占与 ro 共享。
- **执行边界限制**：hook token 在子进程环境中，被批准任意 shell 的 agent 理论上可读取并伪造请求；Claude non-bare 模式会加载用户 settings/plugins；不同 runtime 的隔离程度不同。生产环境如需强隔离，应在容器/VM 中运行 app 与 runtime，并配合 `AGENT_IM_REQUIRE_TOOL_GATE=1` 等策略。

## 5. 隐私与数据保留

- 数据分类建议：公开；内部（房间/任务/审计）；敏感（凭据、secrets、备份）；受限（个人/客户数据）。Agent IM 默认不做内容级 DLP。
- 默认：`app/data/` 全量数据均在本地；审计日志与消息不设保留期上限，删除为软删除（状态/可见性层面），不做物理擦除。
- 备份包含 state/tasks/turns/approvals/auth/secrets/gateway-state，视为敏感文件保管；`AGENT_IM_BACKUP_KEY` 不随备份保存。
- 外发边界：prompt/上下文会发送到所配置的 runtime CLI 与模型供应商，请在使用前确认供应商的数据使用条款与合规要求；可选择本地模型或代理。
- **知识库内容**：`agents/<name>/knowledge`、身份文件、角色知识包会随每次 turn 进入模型提示（外发边界同 runtime/供应商）；不要写入密钥/敏感个人信息；目前为文件级管理、无独立知识 CRUD 审计，handoff/compact 写 `session_handoff` 审计（含 `reloaded` 状态）。详见 [knowledge-management.md](knowledge-management.md)。
- 未实现：自动 retention/erasure/export、DLP、端到端加密、跨境/供应商评估流程。

## 6. 明确不防（v0/v1）

- 已获得 shell 权限的 agent 对同机文件系统的横向访问；
- 公网暴露下的完整威胁（需要 TLS 终止、WAF/限流、审计留存、强隔离）；
- Matrix 联邦或第三方 Matrix 客户端的 E2EE 场景；
- 不可信 runtime host 或恶意模型输出造成的社工/提示注入后果；
- 同机多进程/恶意本地用户的攻击（本地 JSON 文件无加密）。

> 结论：默认适合“本地/可信内网、可信员工、管理员可审计”的场景；对外或多人不可信环境前，请补齐 TLS、强隔离、访问控制与数据保留/删除策略。
