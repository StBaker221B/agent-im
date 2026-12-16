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

- 决策：turn 结束达到 `autoHandoffPercent`（默认 0.9）时写 `knowledge/handoff-latest.md` 并 reset native session；可关；冷却 30 分钟。提供手动 `/session/compact` 走同一路径。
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
- 代价：peer `toolGate` 仅支持 `claude`/`codex`，且依赖控制面节点 `AGENT_IM_NODE_ENDPOINT` 对执行节点可达（审批仍在控制面）；显式 workspace 租约任务仍仅本机 runtime host；每个节点内嵌 Tuwunel 的跨 homeserver 联邦、跨节点任务/审批事件流与离线补同步留待后续阶段；`node.json`/`peers.json` 必须与数据目录一起备份保护。

## ADR-014 多节点协作 V1：共享控制面 Matrix + peer 执行与事件镜像

- 决策：V1 多节点协作采用“共享控制面的 Matrix 房间/任务/审批/审计 + 配对节点执行 runtime”模式。节点通过 UDP 发现和一次性配对码组网；agent 通过 `hostId=peer:<nodeId>` 在配对节点执行，执行节点用自身 workspace root 创建 agent/task 子空间，`claude`/`codex` 的 toolGate 回调控制面 gate；peer 连接由定时 ping 维护在线状态；与 peer-hosted agent 相关的 `task_*`/`approval_*`/`tool_gate` 事件写入持久 `peer-outbox.json` 并通过 `POST /api/peer/events` 幂等镜像到对方 `peer-inbox.json`，离线/重启后自动补发。双 Tuwunel 局域网联邦能力和证书/配置生成脚本（`scripts/setup-node-federation.mjs`）作为可选辅助保留，不作为 V1 默认的房间/任务传输层。
- 理由：完整覆盖单安装包节点、自动发现、配对、高性能机执行、节点工作区隔离、任务/审批事件同步与离线恢复；复用现有 Matrix/任务台账单写者模型，避免每节点独立 homeserver 带来的 MXID 迁移、多控制面一致性和证书/DNS 运维复杂度。
- 代价：多节点默认共享同一控制面的 Matrix homeserver（跨 homeserver 的房间/任务自动复制不在 V1）；若部署独立 homeserver，可用联邦辅助脚本并等待后续跨服复制扩展；peer 任务 workspace 使用 task 子空间，显式 workspace 租约任务仍仅本机 runtime host。
