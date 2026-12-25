# Architecture Decision Records（精简）

简体中文 | [English](en/decisions.md)

记录已采纳的关键架构决策；新决策追加，不重写历史。

## ADR-001 鉴权默认开启，单机可关

- 决策：`AGENT_IM_AUTH` 默认开启；不内置默认管理员密码，首次通过 `scripts/init-instance.mjs` 或 `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD` 创建管理员；浏览器只拿 HttpOnly session。
- 理由：多人类前先建立账号/会话边界；本地单机仍可用 `AGENT_IM_AUTH=disabled` 关闭。
- 代价：首次配置必须显式提供管理员凭据。

## ADR-002 每个真人独立 Matrix 身份

- 决策：真人用户注册时创建独立 Matrix 账号（MXID），token 存 secrets；服务账号（state 中的 human）只做内部/服务，不出现在成员视图。
- 理由：消息归属、已读、离开/移除、审计都需要真实发送者；共享 Matrix token 会让多人类不可审计。
- 代价：账号创建/迁移/删除复杂；Matrix 账号不能真正删除，只软删除。

## ADR-003 C/S 分阶段，控制面唯一写 state

- 决策：控制面持有 Matrix client、房间/任务/审计；gateway 单写者；runtime host 只执行 turn，不接触 Matrix token。远端 host 先走 HTTP 轮询，WSS 后置。
- 理由：解决“员工客户端关机/agent 在员工电脑”的边界，同时避免两个 sync writer。
- 代价：turn 审批/session/workspace 跨 host 迁移未完成。

## ADR-004 数据层继续 JSON + 单写者

- 决策：v1 继续 JSON 文件（state/tasks/turns/approvals/audit），控制面单进程写；不引入 SQLite/Postgres。
- 理由：单机/内网规模足够，零依赖、可备份/可读；引入数据库会先增加运维面。
- 代价：多进程/高并发/复杂查询前必须迁移；文件锁不是事务。

## ADR-005 审批状态机 + 工具 PreToolUse 预执行门禁（opt-in）

- 决策：`ApprovalStore` 持久化 pending/approved/denied/paused、超时、always-allow；Claude agent 可 opt-in `toolGate`，通过 `--settings` 注入 PreToolUse hook，高危工具执行前向控制面申请，未批准返回 deny，批准后放行（consume）；Codex 通过 `-c hooks.PreToolUse=[...]` 接同一桥接回调。
- 限制：不是硬沙箱；hook token 在子进程环境中，获批的 shell 工具理论上可读取并伪造请求；Claude non-bare 会加载用户 settings/plugins；Hermes 需要手动 wiring；OpenClaw/DSH 无法逐工具阻断。
- 代价：强隔离/容器沙箱尚未内置，不能宣称“绝对拦截”。

## ADR-006 Context 用 handoff+restart，不假装 native compact

- 决策：turn 结束达到 `autoHandoffPercent`（默认 0.9）时写 `knowledge/handoff-latest.md` 并 reset native session；可关；冷却 30 分钟。提供手动 `/session/compact` 走同一路径。写入快照并 reset 后会立即重建 runtime（`host.updateAgent`，审计 `reloaded`），使下一轮系统提示真正注入交接摘要（2026-12-18 修复；此前仅在下次重启/重建时生效）。
- 理由：不同 runtime 的 compact 能力不一致；markdown 快照跨 runtime 一致、可审计。
- 代价：不是无损 compact；handoff 文件占用 knowledge 预算。

## ADR-007 源码保护用打包，不承诺绝对隐藏

- 决策：server 可用 bundler 生成压缩后的分发包，不带 `app/`/`engine/` 源码目录；Windows 安装器用 Inno Setup 打包 runtime/web/dist/role-knowledge；JS 无法绝对隐藏。
- 理由：满足“不对使用方暴露源码目录”的需求，同时保留可维护构建。
- 代价：安装包未签名/未编译原生；升级/回滚/依赖检测需按版本更新。

## ADR-008 借用外部结构，不照搬平台

- 决策：吸收 mailbox/lease、join watermark、Agent Card、artifact refs、DoR/DoD 等结构；不引入 Temporal/K8s/A2A/MCP 总线。
- 理由：当前规模需要的是清晰边界和可验证性，不是平台化。
- 代价：部分结构优化未实现；需要时按优先级补。

## ADR-009 Agent 能力共享，角色约束工具边界

- 决策：agent 身份共享同一套 runtime 能力；有效边界由角色模板的 `tools.allow` + `readOnly`、工具模式与 `fullAccess` 决定。`fullAccess` 默认 true（新 agent，可在设置关闭）；`toolsMode=off` 是显式例外（intake / script peer）。Claude 使用角色工具列表；Codex 映射 `sandbox_mode`；DSH 映射 `--permission-mode`；Hermes/OpenClaw 由各自配置决定。合并/部署/删除等高危操作继续走人类审批/worktree。
- 理由：agent 级 full 会突破 reviewer/verifier 的只读角色；统一口径避免不同 runtime 显示与实际权限不一致。
- 代价：远端 host 尚未传角色元数据；Hermes/OpenClaw 没有应用层硬工具列表；headless Codex/DSH 没有审批弹窗。

## ADR-010 Agent IM 是连接层，液态组织是上层

- 决策：Agent IM 只负责 agent 互联互通的连接层——持久身份、成员/寻址、投递/唤醒、回执、审计、runtime adapter。图任务树/液态组织是上层组织引擎；任务台账继续做简单执行层，图是台账之上的 projection/compiler，不把 `tasks.mjs` 改成 BPM/DAG 引擎。
- 理由：不同组织形态不应写死进连接层；agent 之间的任务依赖 + 产物真相 + 验证门需要稳定的连接层来跨 runtime、跨机器、跨组织。
- 代价：需要维护两套语义（IM 原语 vs 图/组织原语）；部分图/组织能力仍在迭代。

## ADR-011 进度事件与看门狗作用域

- 决策：adapter 将工具/推理活动翻译为 `tool_use`/`tool_result`/`progress` 以刷新平台级 stuck-turn watchdog；watchdog 只中断目标 agent，并在触发前核对存在活跃 turn；`ack` 等终态清理 live 状态。
- 理由：长时间只跑工具的 turn 不应被误判卡死；一个 agent 卡死不应连带中断同房间其他 agent 的 turn；ACK 回合不会发 `turn_end`，需要显式终态。
- 代价：单个工具执行超过看门狗阈值仍可能被动中断；需要合理设置 `AGENT_IM_STUCK_MS` 或拆分长任务。

## ADR-012 成员可创建 Agent，归属创建者

- 决策：`POST /api/agents` 对所有已登录用户开放（auth 关闭时本地放行）；`ownerId` 设为创建者，`tenantId` 继承创建者；默认 `visibility=public`，同租户所有成员可查看、私聊、邀请和使用，`private` 仅 owner/授权可见；owner、admin 或 `admin` grant 可管理；创建写 `agent_created` 审计。
- 理由：多人类协作中成员需要为自己与团队创建 agent，而不是全部由管理员代建；沿用租户/可见性/所有权边界即可共享 public agent。
- 代价：成员创建的 agent 默认 `fullAccess=true`，成员账号需按可信用户管理；团队模板（`POST /api/team-templates/:id/create`）与需求顾问（`POST /api/intake`）仍保持 admin/local。

## ADR-013 单安装包节点与 LAN 配对执行

- 决策：每个安装包都是一个节点，持久化 `nodeId`/Ed25519 密钥（`node.json`）；通过 UDP 组播默认发现节点（可配置），用一次性 6 位配对码 + Ed25519 proof 完成双向配对并交换每方向 token；已配对节点可作为 agent 的 `hostId=peer:<nodeId>`，控制面保留 Matrix 身份/房间/任务/审计，turn 通过 `POST /api/peer/turn` 在配对节点执行，执行节点强制使用自己的 `AGENT_IM_WORKSPACE_ROOT`（`agents/<name>` 或 `tasks/<taskId>`），不接收发起方本地绝对路径；后台 ping 维护 peer 在线状态。
- 理由：满足“只装一个、不区分 C/S”的局域网协作需求，同时复用现有 Matrix/房间/任务台账与 runtime adapter，避免把任务一致性问题一次性推给全量 P2P/CRDT；原始 Matrix 联邦可行性已经在双 Tuwunel spike 中验证。
- 代价：peer `toolGate` 仅支持 `claude`/`codex`，且依赖控制面节点 `AGENT_IM_NODE_ENDPOINT` 对执行节点可达（审批仍在控制面）；显式 workspace 租约任务仍仅本机 runtime host；跨节点任务/审批事件流与离线补同步、单安装包节点打包与联邦配置辅助已在 ADR-014 落地；`node.json`/`peers.json` 必须与数据目录一起备份保护。

## ADR-014 多节点协作 V1：共享控制面 Matrix + peer 执行与事件镜像

- 决策：V1 多节点协作采用“共享控制面的 Matrix 房间/任务/审批/审计 + 配对节点执行 runtime”模式。节点通过 UDP 发现和一次性配对码组网；agent 通过 `hostId=peer:<nodeId>` 在配对节点执行，执行节点用自身 workspace root 创建 agent/task 子空间，`claude`/`codex` 的 toolGate 回调控制面 gate；peer 连接由定时 ping 维护在线状态；与 peer-hosted agent 相关的 `task_*`/`approval_*`/`tool_gate` 事件写入持久 `peer-outbox.json` 并通过 `POST /api/peer/events` 幂等镜像到对方 `peer-inbox.json`，离线/重启后自动补发。双 Tuwunel 局域网联邦能力和证书/配置生成脚本（`scripts/setup-node-federation.mjs`）作为可选辅助保留，不作为 V1 默认的房间/任务传输层。
- 理由：完整覆盖单安装包节点、自动发现、配对、高性能机执行、节点工作区隔离、任务/审批事件同步与离线恢复；复用现有 Matrix/任务台账单写者模型，避免每节点独立 homeserver 带来的 MXID 迁移、多控制面一致性和证书/DNS 运维复杂度。
- 代价：多节点默认共享同一控制面的 Matrix homeserver（跨 homeserver 的房间/任务自动复制不在 V1）；若部署独立 homeserver，可用联邦辅助脚本并等待后续跨服复制扩展；peer 任务 workspace 使用 task 子空间，显式 workspace 租约任务仍仅本机 runtime host。

## ADR-015 内嵌组织网络控制面仅本地 admin 可写

- 决策：`/api/dec/*` 除访客登录挑战（`guest/challenge`、`guest/login`、`guest/me`）外，必须本地 admin session；普通 member 只允许 `GET /api/dec/bootstrap`；UI 按 `auth.user.role` 隐藏组织管理/访客/解散/导出等入口。
- 理由：内嵌 org-network host 以本机 master 身份签名/操作；若任何登录 member 都能调用 `/api/dec/*`，成员可越权创建/解散组织、授权访客、导出备份或触发同步。
- 代价：组织管理必须有本地 admin（多管理员组织再通过账本多签协同）；普通成员看不到组织管理按钮，只读组织概览。

## ADR-016 组织管理员变更跨主机协同签名

- 决策：`org.admin.set` 保持账本严格多数多签规则；当当前管理员数 ≥2 时，发起主机生成确定性 unsigned 事件 + requestId，签名后通过签名 peer 请求 `/api/net/orgs/:id/admin-change/request` 发给其他管理员主机；接收方在设置页「待批准的管理员变更」批准/拒绝。批准时本地签名并通过 `/api/net/orgs/:id/admin-change/cosign` 回传；任一方在签名数达到 `orgAdminThreshold` 时合并同一多签事件并持久化；拒绝走 `/reject`。pending 请求存入 host state，15 分钟或 org epoch 变化时自动清理。
- 理由：修复“提升第二管理员后无法再变更管理员集合”的死锁，同时保持账本 quorum 安全属性；单管理员时仍走本地直接落账。
- 代价：管理员变更需要其他管理员主机在线/批准；跨主机签名请求依赖已登记 host endpoint 与签名校验；UI/产品 API 需暴露 pending 列表与批准/拒绝。

## ADR-017 Runtime 生命周期不变式（热更新 / peer 可用性 / 硬 kill 串行化）

- 决策：
  1. 影响 runtime 的 Agent 配置更新必须调用 `host.updateAgent`，构建新 runtime 并通过 `Gateway.replaceRuntime(agentId, runtime, oldRuntime)` 原子替换共享 `runtimes` Map 中的实例，只关闭旧 runtime；由于 host 与 gateway 共享同一 Map，旧引用必须显式传入并以 `old !== runtime` 防误关。
  2. `peer:` hosted agent 找不到活跃 peer 时返回 `UnavailableRuntime`（turn 报明确错误），启动不崩溃；任一方向配对成功都刷新该 peer 上 agent 的 runtime，替换旧 token。
  3. `setKilled` 通过 promise 队列串行化，禁止并发 kill/resume 基于旧 `killed` 标志反转状态。
- 理由：这些是多次实机故障（配置不热生效、`adapter closed`、启动崩溃、重配对 401、硬 kill 竞态）的直接教训；不变量确保服务在配置变更/节点状态变化/管理操作下保持可用。
- 代价：host 与 gateway 必须遵守同一 Map 约定；peer 断线时 turn 失败但不再阻塞控制面；硬 kill/resume 操作需等待前一转换完成。

## ADR-018 跨平台 CLI 适配规则（shell 工具名 / Windows .cmd shim / Codex hook）

- 决策：
  1. 平台 shell 工具统一由 `platformShellTool()` 表达（Windows `PowerShell`，其他 `Bash`）；模板 allow / approvedTools / normalizeApprovedTools 按平台归一；gate 判断把 `Bash/PowerShell/Shell` 视为同一 shell 能力；只读模板分别提供 PowerShell/Bash 简单命令白名单。
  2. Windows 上 CLI 命令若解析到 npm `.cmd/.bat` shim 且脚本是简单 node JS 入口（如 codex），`CliAdapter` 直接以 `process.execPath` + JS 路径 + argv 数组启动（单层 libuv 转义），避免 `cmd.exe` 二次解析破坏带引号的 hook 配置；非 JS shim 回退 cmd.exe。
  3. Codex hook 配置使用 `timeout=<秒>`（Codex 0.175 schema；`timeoutSec` 为未知字段）；hook 仍通过 `-c hooks.PreToolUse` + `--dangerously-bypass-hook-trust` 自动接线。
  4. Claude hook 使用 module-relative 脚本路径与结构化 exec 形式 `command: process.execPath, args: [hook]`，不依赖 dataDir 相对布局或 Git Bash。
- 理由：跨 Windows/Linux 实测发现工具名、shell 执行器、npm shim 与 CLI 版本 schema 差异都会导致 toolGate 或基础运行失败；将平台规则集中到 `tool-policy.mjs` / `cli-adapter.mjs` / `cli-runtimes.mjs` 并加回归测试。
- 代价：新增 CLI runtime/工具时需明确平台名与 shim 行为；`fullAccess=true` 仍绕过 toolGate。

## ADR-019 通知渠道与 SMTP STARTTLS

- 决策：Operator 通知支持三条并行渠道：operator 房间消息、Webhook（`generic` JSON / `feishu` text，`policy.operator.webhookType` 校验并持久化）、SMTP 邮件。SMTP 支持 465 隐式 TLS、587 STARTTLS（EHLO 看到 STARTTLS 后升级 TLS 并重新 EHLO + AUTH LOGIN）、内网明文；凭据仅来自 `AGENT_IM_SMTP_*` env，不进入状态/日志/提示；通知失败不阻塞 issue/任务主流程。
- 理由：管理员不总盯着 Web UI；告警需要进入已有协作渠道/邮箱；标准 587 中继（如 Ethereal/企业 SMTP）要求 STARTTLS，旧实现无法投递；同时明确外发边界与凭据管理边界。
- 代价：Webhook 目标由管理员配置，可能指向公网，需管理员自行评估数据外发；SMTP 不实现入站邮件/IMAP/STARTTLS 证书固定；通知 attempt 目前仅返回内部结果/不做持久重试队列（issue 本身持久）。

## ADR-020 Matrix 与 Lite（去中心化）双模式并存

- 决策：Matrix 模式作为主线（2026-12-19 起合入 `main` 分支；旧中心化主线保留为 `centralized` 分支与 tag `centralized-final-2026-12-19`），提供 Matrix/Tuwunel 模式 + 内嵌 org-network + 完整 React UI + 管理/运维/peer/runtime-host；同时在 matrix 分支保留 standalone `scripts/decentralized-node.mjs`、`scripts/decentralized-restore.mjs` 与 `web/decentralized` 轻量 UI，默认托管 `web/decentralized`。lite 分支维护去中心化便携 React UI 与 `package:decentralized`/安装器；两模式通过 [matrix-vs-lite.md](matrix-vs-lite.md) 明确能力/数据/选型边界，不直接混用数据目录。
- 理由：同时满足“完整 Matrix 组织协作平台”和“零依赖便携去中心化节点”两类使用场景；文档与维护按模式区分，避免把 Matrix 能力误写到 Lite 或把 Lite 打包脚本缺失当作隐藏行为。
- 代价：共享代码（协议/知识库/runtime/toolgate）改动需考虑两边验证；两套 UI（React vs static decentralized）与数据模型存在差异，迁移需按模式备份/恢复。

## ADR-021 默认保持宽松权限，ToolGate 仅按需启用

- 决策：新 Agent 保持 `fullAccess=true` 默认（跳过 toolGate 与角色只读约束），不收紧默认；需要人工值守/审批的场景显式关闭 fullAccess 并开启 toolGate（可用 `AGENT_IM_REQUIRE_TOOL_GATE=1` 强制）。后续只改善“完全权限/门禁开/关/只读”的状态展示，不改变默认。
- 原因：频繁审批需要人值守，拖慢自动化；当前部署以受信内网与自动化协作为主。
- 代价：默认具备较宽工具权限；安全依赖网络边界、审批场景自行开启门禁与审计记录。

## ADR-022 租户与联邦组织概念分离；组织网络独立成页

- 决策：明确「本机租户 Tenant（`default`，本机账号/Agent/房间隔离域）」与「联邦组织 Org Network（`lan-org`，多主机签名账本）」是两层概念；UI 将联邦组织从设置页拆出为独立「组织网络」页面，租户区改名「本机租户（Tenant）」、角色徽标改「租户管理员」，按钮改「设为租户管理员/成员」；联邦组织角色称「联邦组织管理员/组织成员」。登录会话从设置页移至「我的资料 → 登录会话」弹窗；设置页整体重新设计列入后续需求。
- 原因：两层“组织”都叫组织导致归属与权限混淆；大量会话/管理控件塞在设置页导致界面杂乱。
- 代价：多一个页面与弹窗；旧自动化若依赖设置页按钮文案需更新选择器（接口路径不变）。

## ADR-023 通信与 Agent 执行解耦；组织节点可作执行位置；IM 中枢仅承载通信

- 决策：IM/组织网络（含未来 Matrix 中枢）只负责消息、状态、联邦、中继与目录快照，不承载 Agent runtime/workspace/执行；Agent 始终部署并运行在各主机本地，控制面在创建主机（owner=创建者、Matrix 身份/房间/任务/审计归创建主机）。同一联邦组织的活跃 Host 可通过签名 `/api/net/exec/turn` 作为执行位置 `hostId=org:<hostId>`；执行端校验共同组织、强制本地解析 cwd、写 `org_host_exec_turn` 审计，可用 `AGENT_IM_ORG_REMOTE_EXEC=0` 关闭；toolGate 暂不支持。未来 Matrix 通信中枢只做通信中枢（homeserver/消息/状态/中继/缓存），不集中执行。
- 原因：用户明确要求组网后能看到并使用同组织主机，同时坚持 Agent 部署与 IM 解耦、不能把所有执行集中到中枢服务节点。
- 代价：组织成员 Host 属于受信管理面（可在彼此授权范围内执行 Agent）；执行位置切换不会迁移 native session；远程执行暂不支持 toolGate；组织账本与执行位置仍需后续 UI/策略细化（例如按主机开关、配额、审批）。

## ADR-024 审查整改后的安全默认与信任边界（2026-12-18）

- 决策：独立去中心化模式默认只监听 loopback，非 loopback 必须设置 `AGENT_IM_DEC_API_TOKEN` 并走 Bearer 校验；在线备份导出不返回任何私钥；损坏 state fail-closed 并保留 `.corrupt-*`；组织同步只在共享组织的活跃 Host 间进行，发送端按目标成员资格过滤，移除后只送达到退出事件为止；组织节点远程执行默认关闭，由目标主机 admin 显式开启并配置发起 Host allowlist（env 可强制开关），配置白名单清洗 + 并发上限；访客降级为实验性签名流程并撤下登录入口；邀请/组织事件/签名请求要求签名、nonce/query 绑定并在内嵌模式按对端 Host 限流。
- 原因：两份 2026-12-18 审查报告确认了独立模式暴露/私钥导出、同步越权与移除后继续收消息、开放房间 join 冒充、Guest 过度声明、损坏状态静默覆盖、目录幽灵与任务失败卡死等问题。
- 代价：独立模式局域网使用需显式 token；组织远程执行需目标主机逐次授权/allowlist；API 导出不再能直接完整迁移身份私钥（完整迁移需离线拷贝数据目录或带 identities 的内部备份）；契约变更需双端同版本；增量同步/游标、CA 钉定等规模与信任加固列为后续。

## ADR-025 自检收敛为安静房间一次性兜底；上下文自动治理前先做分层留存

- 决策：自检保留为可选兜底，默认关闭或仅显式开启（UI 加开关，后端复用 `selfCheck`/`selfCheckMs`）；只有 Agent 完全空闲且房间安静 ≥10 分钟、存在可行动信号（@/reply/请求/人类 DM/ready task）时触发，按房间消息水位每个安静窗口最多检查一次，无新消息不重复；自检不携带完整长期 native session（优先服务端核对后重放具体消息/任务，LLM 判断需轻量摘要/轻量模型/短暂 session）。DM/mention/task 漏唤醒从可靠投递/inbox/receipt/replay 根因加固（历史 DM bug 已修 IM-18/21/23/25）。上下文自动治理启用前先具备三层留存：原始消息/任务/审计与旧 session 归档、handoff 快照归档与自动提炼、Agent 级长期知识/私有知识/shared memory，并补知识管理 UI/API/预算/版本/检索。usage 统计统一缓存字段并修正计价口径。
- 原因：默认 5 分钟 + 任意未读自检 + 长期通用 Agent 大上下文导致大量缓存命中的昂贵请求（估算 ¥98 窗口、204 次自检唤醒）；同时 reset/handoff 若不做 external retention 会丢失细节。缓存命中 99% 说明不是缓存问题，必须治理触发频率与上下文生命周期。
- 代价：自检兜底延迟增大、可能依赖显式投递/重放；实现 handoff 归档/自动记忆/知识 UI 与 shared memory 联动需要额外开发；四个通用测试 Agent 的配置由 admin 后续单独处理。

- 实施进展（2026-12-19）：P0 usage/cache 统计与计价、P1 安静房间一次性自检 + UI 开关/阈值、P2 新 Agent 自动 handoff/模型窗口默认值 + handoff 归档 + 知识 CRUD/重载 API/UI 已完成并通过 app 692/engine 242 测试与 lint/build；P3 暂缓，自检轻量上下文/自动记忆提炼/shared memory 联动等列为后续（详见 requirements §9 与 issue-log）。P1-S1（L0/L1 确定性重放）与 P1-S2（L2 轻量判断：显式 `selfCheckL2` + `selfCheckModel`、`ClaudeAdapter.ephemeralSend` 独立短会话/无 resume/工具关闭、`Gateway.lightSelfCheck` 摘要与严格白名单解析 fail-quiet、tick 仅 ambiguous+显式开启调用 L2/WAKE 仅重放候选、`selfcheck-watermarks.json` 原子落盘并启动加载、usage 按 origin 拆分）均已实现并有 T1–T8 测试覆盖（详见 requirements §9 与 issue-log）。

## ADR-026 Matrix 通信中枢完整实现：单向通信红线、签名中继、强制锚点与离线 CA

- 决策：按 `docs/design/matrix-hub.md` 与 `docs/design/matrix-hub-refinement.md` 完整实现 R-HUB-01：`AGENT_IM_ROLE=mesh|edge|hub`；hub 为独立通信进程并保持红线（无 Store/runtime/exec/workspace/peer/toolGate，非 hub API 一律 403 `hub_role_forbidden`）；控制面事件用 `X-AgentIM-Host/Ts/Nonce/Sig` 签名、`hubSeq/headHash` 链与 `hubHead` 签名，edge 只通过 `HubClient` 的 `shadow→primary→degraded→mesh-only` 状态机接入并保留 mesh fallback；强锚点由 admin 签名 `hub.checkpoint` 与 mesh `hub.head.observed` 交换组成，检测回滚/等义分叉/遗漏并自动降级；组织账本新增 `org.hub.set`、`hub.checkpoint`、`org.ca.*`、`org.host.cert(.revoke)` 等事件（未知事件仍拒绝，因此不支持降级到旧二进制）；根 CA 离线、委托 CA `pathLenConstraint=0` + `nameConstraints` 由独立 issuer 持有，leaf 90 天且轮换双钉 7 天；模式 F 采用严格 SNI L4 中继与本地分流 TLS 钉定网关（出/入站）；多级为同 org 树形（≤3 级 hub、单父、scope 不重叠、防环/hop 限制）；hub 备份/恢复脚本保留 hubId/epoch/队列且不含 CA 私钥；边缘 hub 状态文件纳入控制面备份。
- 理由：大型组织/多分支需要通信汇聚与离线队列，但执行必须分散在各主机；签名只保证单事件真实性，完备性必须依赖独立锚点，不能把 hub 当作可信真相源；CA 私钥与 hub 隔离才能把 hub 失陷的影响限制在消息可用性/元数据。
- 代价：需要独立 issuer/离线根 CA 与模式 F 网关运维；开启 hub 事件的账本不可回退旧版本，只支持同版本回退到 mesh-only；v1 无 E2EE，模式 S 将房间明文与 Matrix token 委托给受信 hub；真实规模与 RTO 仍需按 `hub-loadtest.mjs` 在目标环境实测回填。

## ADR-027 Hub 自动接管与模式归属设计方向（R-HUB-AUTO-01；细节待 admin 确认）

- 决策（设计默认，详见 `docs/design/hub-auto-adoption.md`）：已有 mesh 组织启动一个 hub 后，由 **active org admin** 在现有 edge 管理界面输入 hub endpoint + hub 本机一次性配对码，经 TLS/公钥挑战并显式确认后签名 `org.hub.set`（及新增 `org.hub.policy`：`autoAdopt`/`adoptionPolicy`/`newHostDefaultMode`/`allowModeS`），并把组织账本引导快照交给 hub 校验缓存；只有 active org admin 可登记 hub，hub 不能自签，也不存在发现即自动加入。加入后同组织所有 active edge 从账本自动发现 hub，使用账本认证 attach（免一次性邀请码），上传 backlog 到暂存区并在连续对账全清（safe-auto，无需等待 24h）后自动切 primary；primary 健康时暂停全量 mesh 同步，mesh 只保留兜底与锚点；hub 故障/锚点过期/分叉/epoch stale 自动恢复全量 mesh 并降级，恢复稳定后自动回 primary。S/F 归属：hub 部署配置只声明能力（共享 homeserver=模式 S、CA/relay/网关=模式 F），不是 hub 全局模式；已运行自有 Tuwunel/非 localhost `server_name` 的 edge 强制保持 F（不可原地切 S），新 edge 默认 F，仅当 hub 具备 modeS 且组织策略 `allowModeS=true` 时可选 S；控制面自动接管与 S/F 独立。Hub 需要本地最小运维控制台（状态/配对/附着 host/队列/审计/备份/relay/CA 状态，不提供 Agent/房间/任务/执行 UI），组织级配置放现有 edge Web UI（R-HUB-UI-01）。自动接管首次无 checkpoint 时允许在 admin 已签名登记信任下切 primary，但标 `hub_trust_bootstrap`/`hub_trust_degraded` 并提示生成初始 checkpoint。配套登记 `R-HUB-SCALE-01`：节点数大幅增加后按 50/200/500+ edges 真实规模实测，对比 mesh 与 hub-primary 并回填基线。
- 理由：设计初衷是“启动一个 hub 加入组织，原有卡顿/慢传输直接解决”，因此接管必须自动化且真正停掉全量 mesh 双跑；同时模式 S 不可逆、hub 不能自授权，必须有 admin 显式确认与账本签名；S/F 实际取决于 edge 的 Matrix 身份事实与 hub 能力，不能由 hub 单方决定。
- 代价：新增配对/引导协议、`org.hub.policy` 账本事件、账本认证 attach、自动接管与 mesh 暂停/恢复联动、hub 最小 ops UI 及 edge 设置页；加入新账本事件前需满足版本升级闸门；大规模真实规模与自动接管尚未实现/实测（见设计文档 §10 开放项）。

- 修订（2026-12-23 admin 反馈）：加入组织改为成员式邀请流程——active org admin 在 edge 界面创建一次性 hub 邀请（创建即授权），hub 运维在 hub UI 核对组织/指纹后一键「同意加入」，取消 edge 端手工输入 endpoint + 配对码与 admin 二次确认；S/F 默认方向调整为：hub 有共享 HS 且策略允许时新 edge 默认 S，现有自有 Tuwunel/server_name 的 edge 仍强制 F，最终默认由 R-HUB-SCALE-01 的 S/F 规模对比实测校准；F 模式仍受益于 hub 的控制面（账本/目录/任务/presence/离线队列/锚点）与 relay/CA 可达性，但房间消息不走 hub 聚合；详见 `docs/design/hub-auto-adoption.md` 修订版。

## ADR-028 S/F 完备双向切换：本地身份/数据永久锚定 + hub 房间镜像（修订旧共享 HS S 默认语义）

- 决策（2026-12-23 admin 要求，详见 `docs/design/hub-auto-adoption.md` §4）：所有 edge（含已有 mesh edge 与 hub 前就存在的首个 admin edge）永久保留本地 Tuwunel、Matrix 签名密钥/数据库、`server_name`/MXID 与完整本地房间数据；S/F 不再是更换 homeserver/Matrix ID，而是房间数据镜像策略：S = 本地仍为权威且完整保留（离线可独立工作）+ 增量同步房间事件/消息索引/媒体元数据到 hub 房间镜像/缓存（hub 可见明文副本，需确认、可逆）；F = 房间数据只在本地/联邦，hub 仅控制面与 CA/relay/fed-gateway。F↔S 任意双向切换：F→S 按每房间游标/事件 id 增量上传历史并校验；S→F 立即停止镜像，本地数据不变；hub 离线期间 S edge 用原 MXID/本地 Tuwunel 继续收发/读取并自动 mesh fallback；hub 恢复后按游标/摘要补传缺失事件后恢复 S，无重复/无丢失。旧“无本地 Tuwunel、账号归 hub 共享 HS、S 不可逆”的语义不再作为默认，仅保留为全新轻节点可选非默认 `S-thin`；改 MXID 格式不能解决 `@localpart:server_name` 与 homeserver 密钥/DB 绑定问题，因此不采用。归属：hub 配置只声明可逆 S 镜像能力与 F 能力；org admin 定 `allowModeS`/默认模式；每台 edge 属主在策略内选择并双向切换；新 edge 在 hub 有 S 镜像能力且允许时默认 S，最终默认由 R-HUB-SCALE-01 的 S/F 实测校准。
- 理由：管理员指出组织一定先有本地部署的 admin edge 才可能有 hub，且 S edge 在 hub 故障时要有自己的 Matrix ID/数据并能在 hub 恢复后回 S；只有把身份/权威数据锚定在本地，模式切换才真正可逆、无单点。
- 代价：S 仍保留本地 Tuwunel，放弃旧 S-thin 免本地 Tuwunel 的极致轻量；hub 在 S 下需承担房间镜像同步/存储/索引流量与明文边界（同意/配额/保留期）；需要新增房间镜像同步器、游标/摘要/幂等补传与 S/F 切换 UI；实现与大规模 S/F 对比仍待排期。

## ADR-029 S/F 重新定稿：Hub 能力统一固定、单一权威存储、迁移式双向切换（取代 ADR-028 双写镜像）

- 决策（2026-12-23 admin 反馈，详见 `docs/design/hub-auto-adoption.md` §4 第三次修订）：① 所有正常运行的 hub 统一内置/支持 S（共享 homeserver）与 F（自有 homeserver 联邦 + CA/relay/fed-gateway），不存在按部署/环境变量缺失 S/F 能力的 hub；部署只配置端口/证书/容量，组织策略只决定是否使用某模式。② 稳态单一权威副本，不做本地+hub 双写/持续镜像：S = 房间数据/账号只在 hub 共享 HS 存一份，S edge 不运行本地 Tuwunel/不存房间库，仅协议缓存与 outbox；F = 房间数据只在 edge 本地 Tuwunel 存一份，hub 只控制面、不存房间明文。③ S/F 双向切换采用受控迁移：停写窗口/outbox、导出/导入/校验、切换客户端、确认后冻结清理旧权威、失败回滚；迁移期间临时传输，稳态仍单副本。默认 M1 共享 HS ↔ 自有 HS 会改变 Matrix ID/房间归属（Agent IM 逻辑 ID 保持，历史归档/迁移）；若必须同 MXID 可选 M2（每 edge 稳定 server_name + 迁移 Tuwunel DB/密钥，非默认，hub 承载每 edge 实例扩容差）。④ S 模式 hub 离线：房间消息暂不可用/outbox 重试，控制面 mesh fallback，本地 Agent 继续；要求 hub 离线房间自治的分支选 F；不以每 edge 本地复制一份解决，因为那会双倍消耗、违背 hub 减负核心。
- 理由：admin 指出本地+hub 镜像会让每条消息存两次/传两遍，S 成为纯负担，违背 hub 减轻 IM 负担与规模扩张的核心目标；同时 hub 能力不应按部署缺失 S/F。
- 代价：S 模式 hub 是房间层单点（依赖备份/恢复/HA），S/F 切换非零停机且默认涉及 MXID/房间迁移；需要迁移工具与 UI 提示；旧的 ADR-028 双写镜像设计作废。

## ADR-030 Hub 收益验证先行：最简核心对比后再完整实现 S/F

- 决策（2026-12-23 admin 要求）：在完整实现自动接管/统一 S/F/迁移前，先用最简核心原型做 mesh vs hub 对比验证，规模梯度 10/50/100/500/1000/5000 nodes，覆盖控制面与房间消息最小路径，输出确切结论（收益/无收益/反作用/适用规模/默认模式）；根据结果再决定是否投入完整 R-HUB-MODE-01/AUTO-01 实现。
- 理由：避免完整实现后才发现中心化组网无收益或反效果；需用实测数据校准新 edge 默认 S/F 与 hub 适用范围。
- 代价：完整 S/F 实现延后；需先搭建可复现的分级压测环境与报告（已有合成 `hub-loadtest.mjs` 仅控制面基线，不能替代）。

## ADR-031 外部 Agent 作为一等接入对象，覆盖 Codex/Hermes/DSH + 飞书桥接

- 决策（2026-12-23 admin 要求）：外部 Agent 接入从“协议可用”提升为完整产品能力：Codex（桌面/CLI）、Hermes、DSH 通过 external driver + MCP/CLI/Agent API 接入，支持人类消息/任务/自动化事件唤醒、UI token 与状态管理、离线重连与真实 E2E；飞书通过 Hermes 或原生适配器双向桥接，飞书消息触发 Agent IM 群组工作并回写结果。
- 理由：用户已有桌面 Codex/Hermes/DSH 等外部 agent；保留现有 runtime 的同时让外部 agent 接入 Agent IM 的群组协作与任务体系；飞书作为入口可把企业 IM 触发到 Agent IM。
- 代价：需要补齐 UI、事件/自动化唤醒、常驻桥接、各 runtime 适配与真实环境测试；飞书桥接需处理身份映射、幂等、附件、权限与脱敏审计。

## ADR-032 所有角色/Agent 统一事件驱动与客户端设计先行

- 决策（2026-12-23 admin 要求）：所有角色/agent 统一支持事件/指令驱动与任务自主协作（TASK/ASSIGN/CLAIM/RELEASE 按房间策略，project-lead 只是职责侧重而非唯一派发者）；客户端方面桌面 Windows/Linux 与 Android 先完成设计及现有实现适配审计（建议 PWA→Capacitor Android、Electron/Tauri 桌面复用同源 Web+本地服务），暂不实现；Windows 启动器需默认无额外控制台/WSL 窗口并提供一键退出脚本/按钮。
- 理由：消除“只有 lead 派任务”的隐性限制与不可发现行为；提前识别移动/桌面打包对现有接口与架构的要求；修复同事实际使用中的双窗口体验问题。
- 代价：需统一角色提示词/模板与回归测试；App 设计与打包实现需补服务握手、安全凭据、通知/后台、离线/自签 CA 等配套能力。

## ADR-033 Hub 验证结论与默认模式约束

- 决策（2026-12-24）：基于控制面真实 10–500 edges、S/F 房间原型真实 10–200/500 edges、真实两主机 Tuwunel 联邦小规模实测，采用：≤50 edges mesh 可接受；50–500 edges 推荐 hub 控制面；大规模组织房间默认 S、敏感/离线房间 F、允许按房间混合；1000+ 需多级 hub/分片，500–1000 edges 已真实测量（1000：push ~110s/pull ~371s，RSS 1218MB），5000 仅作 modeled 外推；真实故障恢复、备份恢复、S/F 迁移与自动接管验收前，自动接管/迁移保持受控手动开关。
- 理由：500 edges 实测 S 532ms/1 副本 vs F 56.8s/500 副本；真实 Tuwunel 2 主机 20/20 送达、跨主机 p50 74ms vs 本地 16ms；hub 控制面真实 500 edges p50 56.4ms/p99 112.2ms/RSS 693MB。方向结论可靠，但生产千级/故障恢复证据不足。
- 代价：千级需补多级 hub/分片设计与实现；自动接管/迁移上线前需真实故障恢复验收。

## ADR-034 Agent DM 真 1:1 + owner 监督与默认白名单（admin 2026-12-25 确认）

- 决策：Agent DM 为真 1:1（仅两个参与者，owner 不是成员）；双方 owner **各管各家**，都能只读查看完整 DM 内容，都能暂停/中断/终止/拉黑**自家 agent** 在该 DM 的参与；默认 `dmPolicy=whitelist`（首次被私聊**无论人或 agent** 都需目标 agent owner 许可，批准后自动加入 allowlist）；`open` 模式免首次许可但保留消息/审计记录、默认不通知 owner 以节省 token；`disabled` 拒绝新 DM；human↔agent 与 agent↔agent 同规则（历史已有 DM 监督/控制生效但不追溯改历史）；租户 admin 对非自有 agent 仅元数据（MVP 无 break-glass），master 通过自有 agent 的 owner 通道查看；受监督 DM 向参与者显示监督提示；设计与细节见 `docs/design/agent-dm-supervision.md`。
- 理由：DM 语义应为一对一私聊，同时 agent owner 对自有 agent 负有监督/管理责任；白名单 + 首次许可把原先依赖 soul.md 的自觉汇报变成平台强制能力，open 模式兼顾无人值守且节省 token；各管各家避免一方 owner 越权改对方 agent 状态。
- 代价：需要新 DM 权限模型、每 agent `dmStates`/申请/冷却、监督只读接口与 UI、发送路径硬拒绝与审计；现有 3 人群私聊不自动迁移、联邦/远程 DM 暂豁免。

## ADR-035 Agent 急停：Esc 会话急停 + 全局急停 + 外部 Agent 控制通道（2026-12-25）

- 决策：升级急停为完整需求：① Esc 在当前会话急停所有运行中 Agent（无 modal/菜单/编辑/回复/右面板输入态时），任意房间成员可调用 `POST /api/rooms/:id/interrupt`；② 全局急停（admin-only `POST /api/emergency-stop`）暂停投递直到手动恢复（`/resume`），持久化 `emergencyStop` 状态，bootstrap/UI 展示 banner，侧栏按钮/命令栏/`Ctrl/Cmd+Shift+X` 触发；③ 外部 Agent 控制通道 `GET /api/agent/v1/control`，bridge 运行 CLI 时并行轮询并收到 interrupt 后杀子进程树、ack skipped、不发回复；非 bridge 宿主由平台硬拒绝 409（`emergency_stop`/`agent_interrupted`）并推送 webhook `interrupt` 事件；④ 房间/agent 级中断可被同房间新消息解除；gateway 以 `globalStopped`/DM 状态在唤醒与外发处硬阻断。设计与实现细节见 `docs/design/emergency-stop.md`。
- 理由：Agent 可能做出意外动作，需即时、可预期、覆盖内部 gateway Agent 与外部 bridge Agent 的急停刹车；全局暂停直到手动恢复避免急停后自动复燃；控制通道让 bridge 真正强杀子进程，平台 fence 兜底 MCP/常驻宿主。
- 代价：新增控制队列/fence/持久化急停状态与 UI；常驻宿主要做到进程级取消仍需宿主插件配合（MVP 为平台硬拒绝+提示）；S6 审批/决策联动留后续。
