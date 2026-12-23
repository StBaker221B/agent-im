# 当前需求基线（Requirements Baseline）

简体中文 | [English](en/requirements.md)

> 更新日期：2026-12-22（当前需求与问题排期总表见 §14）。本文是经过双机实测与问题修复后的**当前需求基线**，用于后续需求评审、设计变更与回归验收；实现细节见 [architecture.md](architecture.md)、[matrix-vs-lite.md](matrix-vs-lite.md)、[knowledge-management.md](knowledge-management.md)；历史问题与修复见 [issue-log.md](issue-log.md)。

## 1. 产品目标与原则

- **定位**：本地优先的 Agent IM 连接层——人类与 AI Agent 是同一房间里的对等成员；Agent 能看到房间历史并自主决定是否回复（`PASS`），不是一个纯 RPC 工具调用框。
- **职责边界**：Agent IM 负责持久身份、房间/消息、投递/唤醒、回执、审计、runtime adapter、任务/工作台与组织/节点网络；prompt、上下文、native session 由各 runtime 自己管理。
- **核心原则**：
  1. 单机可独立运行；局域网内可跨主机协作；默认信任边界是本地/受信任内网，不宣称公网安全。
  2. 数据以本地 JSON + 单写者控制面为默认；Matrix 模式下聊天历史以 homeserver 为真相来源。
  3. 身份/权限/可见性必须是服务端硬校验，不依赖前端隐藏。
  4. 长任务可恢复、可审计、可人工介入；危险工具操作默认要求人类审批（opt-in 的 toolGate）。
  5. 打包与升级可重复：可重建服务端包、Matrix 安装器、Lite/去中心化便携包。

## 2. 部署形态

| 形态                                                                      | 说明                                                                                                                                                                                                                                                 | 文档                                                               |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Matrix 模式（main 分支）**                                            | 内嵌/外部 Matrix homeserver（推荐 Tuwunel）+ React Web UI + 可选双机/Tuwunel 矩阵联邦；支持真实多人类、组织账本、内嵌 org-network、完整工作台、peer 节点、runtime host、组织节点远程执行（默认关闭、目标主机授权）；访客仅实验性签名登录             | [architecture.md](architecture.md)、[deployment.md](deployment.md) |
| **Lite / 去中心化模式**                                                   | 不依赖 Matrix/Tuwunel 的单进程去中心化 host（`npm run decentralized:node`）：签名组织账本、房间 DAG、任务 DAG、LAN 发现/同步、`web/decentralized` UI、备份导出/恢复；lite 分支另含专用便携 UI 与去中心化打包脚本                                     | [matrix-vs-lite.md](matrix-vs-lite.md)                             |
| **节点网络（节点 = 安装实例）**                                           | 同安装包即节点；UDP 发现、一次性配对码、peer-hosted agent 执行、节点 workspace root、peer 事件镜像                                                                                                                                                   | [node-network-design.md](node-network-design.md)                   |
| **远程 Runtime Host**                                                     | 控制面登记 host（token 只显示一次），host 通过 HTTP 拉 turn/上报事件，不接触 Matrix token；支持 echo/runtime 模式                                                                                                                                    | [deployment.md](deployment.md) §12                                 |
| **Matrix 通信中枢 / 层级联邦（R-HUB-01，2026-12-22 已完整实现）** | 在现有零散自组网（LAN UDP 发现 + 主机间签名账本/直连同步）之外，支持指定 Matrix **通信中枢**/多级中枢形成“网络之网络”，用于大型组织/多分支/节点数过多场景；中枢只承载 IM 消息/状态/联邦/中继，Agent 仍在各主机部署执行；已完整实现 hub 角色/签名中继/目录任务队列/锚点/CA/模式 F 中继与网关/多级/备份/压测，详见 §7、§13 与 docs/hub-mode-selection.md | 本文档 §7、§13                                                     |

## 3. 角色与权限需求

- **应用角色**：`admin`（租户内用户/审批/备份/全局控制/组织控制面/管理台/Oversight）与 `member`。
- **认证**：默认开启；无内置默认密码；HttpOnly session cookie + Bearer 脚本调用；登录失败限流；登录会话管理（撤销单设备/登出所有设备）位于「我的资料 → 登录会话」弹窗，改密码在本机租户/安全设置；保留当前会话。
- **用户管理**：管理员可创建/启用停用/重置密码/改角色/软删除用户；禁止降级最后一个活跃管理员；拥有 agent 的用户停用/删除前必须转移 agent；同租户 `displayName` 与 `username` 唯一（避免 @ 歧义）。
- **角色变更权限**：只有本机 `admin` 可修改租户用户角色（`PATCH /api/users/:id` 对普通成员 403）；只有联邦组织管理员可修改联邦组织成员/管理员身份（`/api/dec/orgs/:id/admins`，多管理员需跨主机协同签名）；普通成员只能查看，无权改变其他成员身份。
- **Agent 归属与执行位置**：Agent 始终在当前控制面主机创建，`ownerId` 是当前创建者、`tenantId` 继承创建者；`hostId` 仅表示执行位置（`local` 本机 / `peer:<nodeId>` 已配对可信节点 / `org:<hostId>` 同一联邦组织内的活跃组织节点 / `host_*` 通过 API 登记的远程 Runtime Host），不代表归属转移；新建/编辑表单列出本机、同组织活跃节点与已配对节点；组织网络只负责通信与状态，Agent 的 runtime 与 workspace 在各执行主机本地运行，不集中到某个服务节点。
- **Agent 归属与可见性**：已登录成员可创建 agent（owner/tenant 继承创建者）；`private`（owner/授权可见）、`team`（按 `teamIds` 交集）、`public`（同租户共享）；权限 grants：`view/dm/invite/use/admin` 同租户用户；仅 owner/admin/`admin` grant 可管理。
- **房间权限**：私聊/群聊成员边界；`visibility=private|public`（public 可出现在房间目录，遵循成员规则）；`invitePolicy=owner|members`；owner/admin 才能改房间设置/leader/预算；agent 只能退出/被移除，不能越权。
- **组织权限**：组织账本 `org.admin.set` 需要当前管理员集合严格多数（`floor(n/2)+1`）多签；多管理员时必须走**跨主机协同签名**（见 §4.4）；本地 `/api/dec/*` 控制面只有本地 admin 可写，普通 member 只能读 `/api/dec/bootstrap`。
- **访客（Guest，实验性/未完成，已明确降级）**：只保留授权、challenge/login/me 签名验证流程（nonce 一次性、撤销清 session），不计入已完成能力；**不提供 scope 授权**——`POST /api/dec/guests` 传非空 `scope` 返回 400，授权记录与会话不含 `scope` 字段，任何业务 API 都不接受 guest session；登录页入口已下线，静态 UI 的 scope 选择与展示已移除。
- **租户 vs 联邦组织**：本机租户（`Tenant`，默认 `default`）是本机账号/Agent/房间隔离域，一个用户账号只属于一个租户；联邦组织（`Org Network`，如 `lan-org`）由多主机签名账本组成，**一台主机可加入多个联邦组织**，用户通过所属主机间接属于多个联邦组织；访客目前仅实验性签名登录（不提供 scope）。
- **租户隔离**：`tenantId` 硬边界；跨租户统一 403/404；SSO/跨租户管理不在 v1 范围。
- **IAM/组织成员角色**：本机应用账号角色为 `admin`/`member`（默认 master 账号为 admin；`master` 是身份模型概念，不是与 admin 并行的另一种机器角色；历史设计文档中“取消本机 admin/member 区分”的表述已过时）；org 账本内有 org admin 集合，多签控制。

## 4. 功能需求

### 4.1 核心 IM 与联邦通信

- 私聊/群聊/线程（Thread）/回复/编辑/撤回（红字墓碑保留占位）/表情回应/提及（`@username`、`@显示名`、`@角色别名`、`@all`、显式 MXID；重名显示名/角色不猜测，唯一显示名才解析）。
- 消息分页/搜索/已读回执/输入中状态/未读计数/置顶/分组/静音/隐藏/清空本地记录/退出群/解散群/创建群/邀请成员（含本地与远端组织成员/Agent）。
- 附件：图片/音频/视频/普通文件上传/下载（经 Matrix media + `/api/media` 代理，跨主机联邦可取；`image/*`→`m.image`、`audio/*`→`m.audio`、`video/*`→`m.video`、其余→`m.file`；默认上限 25MB，可用 `AGENT_IM_UPLOAD_MAX_MB` 配置 1–200MB；大于分片大小自动走分片上传（PUT 必须带 offset 且等于已收字节，否则 400/409；会话有 TTL 定时清理、按用户默认 4 个与总量默认 20 个配额，满额返回 429 且不挤掉其他会话）；`/api/media` 支持 `Range` 请求以支持音视频内联播放与拖动）。
- 实时更新：SSE 流式 turn 事件（思考/工具/文本）与轮询刷新；房间活动面板、TurnTrace 过程快照（Prompt/工具调用/输出）、ask_human 选项决策面板。
- 跨主机联邦：每个 host 唯一固定 `server_name`；私有 CA + leaf 证书、自定义 DNS、Tuwunel federation/TLS；组织网络自动维护 CA bundle/DNS 记录；服务重启/断网后恢复投递；跨主机私聊、群聊、Agent、普通用户、任务、附件、管理均可用。
- 多用户：本地普通用户（非 admin）之间及跨主机普通用户可互加通讯录、私聊、建群、接收邀请自动加入；各自独立 Matrix 身份。
- 房间发言方式 `speakingMode`：**默认 `lead`**——被 @ / 回复 / 任务负责人时仅他们被强制唤醒；没有人被 @ 时只有 leader 先判断（leader 可再 @ 其他人；未显式设置 leader 时取房间内第一个 agent 成员），避免“全员同时响应”与“没人接话”两种极端；可选 `mentions`（仅 @ / 回复，最安静，无 @ 时不响应）、`all`（所有候选 agent 判断）；私聊（DM）的人类消息始终唤醒 agent 对端；可在房间设置、管理台房间详情与 `PATCH /api/rooms/:id` 修改。
- 桌面通知：浏览器授权 + 开关（localStorage），后台标签有未读时触发浏览器/OS 通知。

### 4.2 Agent 运行时与会话

- 支持 runtime：`claude`、`codex`、`hermes`、`openclaw`、`dsh`、`script`（确定性测试/演示）；真实 CLI 适配（streaming/工具事件/session 续跑）。
- Agent 配置：显示名、角色模板 + 额外 roles 标签、wakePolicy、triage（冷却/每小时上限/skipAcks）、toolsMode（template/full/off）、toolGate、fullAccess、workspaceOnly、dailyBudgetUsd、contextWindow、autoHandoff/autoHandoffPercent、model、hermesProfile/dshProfile、sessionScope（room/agent）、visibility、teamIds、hostId（local / `peer:<nodeId>` / `org:<hostId>` / `host_...`）、allowPeerDm、ownerId、grants、systemPrompt。
- 模型策略：Agent 的 `model` 字段通过共享纯校验函数校验；拒绝 `deepseek-v4-pro` 及其大小写/首尾空白/带 provider 前缀或后缀变体（如 `deepseek-v4-pro[1m]`、`deepseek/deepseek-v4-pro`），`createAgent`/`updateAgent` 返回 400 且不创建、不修改 Agent；允许 `deepseek-flash`、`deepseek-flash[1m]`、`deepseek/deepseek-flash`、空字符串与 `null`；保留 `app/model-pricing.mjs` 历史计价条目，不改已有 Agent、CLI 参数，不新增默认回退。
- 生命周期：创建（自动注册 Matrix 用户与 agent home）/暂停恢复/软删除/恢复/重置会话/交接快照（handoff）/确定性压缩（compact）/自动上下文 handoff 与会话轮换/中断停止/全局暂停恢复/硬 kill 恢复。
- **在线配置更新**：通过 PATCH/UI 保存影响 runtime 的字段（模板、工具、model、cwd、sessionScope、toolGate、fullAccess、hostId、systemPrompt）时，必须替换正在使用的 runtime（关闭旧实例且不能误关新实例），无需重启进程。
- **ToolGate（Claude/Codex）**：
  - Claude 通过 `--settings` 注入 PreToolUse hook（exec 形式 `node <hook>`，避免依赖 shell）；Codex 通过 `-c hooks.PreToolUse=[...]` + 生成桥接脚本接入同一 `/api/agent-tools/gate` 回调；Codex hook 字段为 `timeout`（秒），Windows 上绕过 npm `.cmd` shim 直接以 node 参数数组启动，避免引号二次解析；`Bash/PowerShell/Shell` 在策略与审批中视为同一 shell 能力。
  - 高风险工具（Bash/PowerShell/Write/Edit/NotebookEdit/Agent/Task）经 `ApprovalStore` 进入待办，支持允许/拒绝/暂停/本次房间内总是允许/always-allow TTL 撤销/超时策略（pause/deny）；`mode=off|high_risk|all`；`highRiskApprover`/`requesterFallback`/`alwaysAllowScope`。
  - `fullAccess=true` 时跳过 toolGate；`workspaceOnly` 限制路径与 shell；gate 不是 OS 沙箱，文档需明确边界。
- **Peer 节点执行**：`hostId=peer:<nodeId>` 的 agent 在配对节点执行；节点离线/未配对时网关必须优雅失败（不崩溃启动）；重新配对时刷新 runtime；peer 断开/重配后可用；支持跨节点任务。
- **组织节点执行（解耦 IM 与执行）**：`hostId=org:<hostId>` 的 agent 控制面/Matrix 身份/房间/任务/审计仍在本机创建者主机，runtime、session 与 workspace 通过签名 `/api/net/exec/turn` 在目标组织节点本地执行/创建；目标节点校验发送方为其同组织活跃 host，写 `org_host_exec_turn` 审计，工作区位于执行节点 `AGENT_IM_WORKSPACE_ROOT/org-hosts/<发起节点>/`（未设置时 `<dataDir>/org-exec-hosts/<发起节点>/`）；可用 `AGENT_IM_ORG_REMOTE_EXEC=0` 关闭节点远程执行；组织节点暂不支持 toolGate；native session 保存在执行节点，切换执行位置不迁移。执行端 runtime 按配置缓存复用并带引用计数：并发创建去重、活跃租约不被淘汰、错误/断连立即中断并关闭丢弃、空闲 TTL 与容量上限自动清理，服务关闭时统一回收。
- **跨主机执行归属/计费/审计/任务语义**：归属与管理权留在创建主机（owner=创建者，创建主机 admin/owner/admin grant 可改删）；执行主机仅提供 runtime/workspace，使用执行主机自己的 CLI 凭证与额度（token 计入执行主机），创建主机只记录事件流 usage/审计；创建主机审计含消息/回合/工具/用量，执行主机审计仅 `org_host_exec_turn` 但管理员可读本地 session/workspace；任务与环境按执行节点环境准备，强制 `cwd:null`、workspace 建在执行节点，绑定创建主机 workspaceId 的任务被阻止（`remote_workspace_unsupported`）；删除 Agent 不自动清理执行节点文件（后续需求）。
- **远程 Runtime Host**：注册 host token、心跳、拉 turn、上报事件、control-events、agent 分配、吊销；echo/runtime 模式；`host_*` agent 经由 broker 执行。
- **自测 Agent**：支持用真实 Agent（如 Claude，cwd 指向仓库副本）运行测试并修改代码，验证 Agent IM 自身可承载自测/自动化开发流程。

### 4.3 任务、工作台与多 Agent 协作

- 任务台账：创建、指派 owner、绑定房间、依赖（全部 done 才可派发）、父子/拆解（decompose）、checkpoint、产物（artifact 引用/登记/关联/删除）、验收标准、独立 verify 任务、人工验证（pass/fail + evidence + 验证历史）、claim/release、派发/重试/取消/删除（cascade）、任务事件时间线、任务房间绑定/归档、workspace 绑定。
- 到期/重复任务：intervalMinutes/cron/时区/重试退避；调度器每 30s 检查；重复任务 `DONE` 不结束循环；到期派发消息不携带 taskId；对无 dueAt、无 claim、未要求人工关注的 pending 任务，按空闲 Agent 心跳检查并有冷却地重新派发一个任务，避免漏唤醒造成永久停单。
- 工作台 UI：工作图、工作项面板（负责人/工作区/排期/验收/产物/事件/验证/拆解/派发/取消等）、需要我、Agents/租约；活动审计视图。
- 团队模板：21 角色模板、5 团队模板（软件/评审/调研/方向/交付小队）、TeamModal 一键创建 N 个真实 agent + 群；成员模板项目群共享 workspace/digest 任务（如交付小队）。
- 需求顾问（intake）：`POST /api/intake` 创建/复用 `intake` Claude agent 并发起私聊评估；返回 RECOMMEND 与 ask_human 选项。
- 多 Agent 协作：@ 唤醒链、TASK/ASSIGN/CLAIM/RELEASE/DONE/BLOCK/FAIL/ASK_HUMAN 等标记、任务自动完成判定、父任务 rollup、远程 owner 完成回写。
- 普通汇报任务绑定（2026-12-19）：无显式 `taskId` 的精确 `DONE:`/`BLOCK:`/`FAIL:` 标记只绑定同 agent、同 room 的当前任务；`DONE` 兼容 `active/blocked/awaiting`，`BLOCK/FAIL` 仅兼容 `active`；候选按 `lastDispatchedAt` 降序、再按 `updatedAt` 降序排序（`createdAt` 不参与），最前候选在这两个字段上仍并列时视为歧义：不更新任务、不触发任务通知，由服务端写 `task_bind_ambiguous` 审计，房间消息照常发送；显式 `taskId` 优先级最高且显式值无效时不回退猜测候选。
- Agent 侧房间（`REQUEST_ROOM`）：发起 agent 始终作为 leader 加入新房间（即使本轮由人类消息触发）；DM 由发起 agent 发送带目标 @ 的首条消息唤醒对方；群聊由房间创建者发 kickoff；房间 owner 仍为发起 agent 的 owner 人类（创建者可见）。

### 4.4 组织网络（org-network）与跨主机协作

- 组织账本：创建组织、邀请 host/成员（一次性码/公钥邀请）、加入、接受/拒绝邀请、离开、移除成员、移除 host、解散、从本机移除、同步；组织策略（registration/maxAgents 等）；组织 teams（创建/改名/成员增删/删除）。
- **组织管理员变更协同签名**：单管理员时本地直接落账；存在 ≥2 管理员时，发起方广播签名请求 `/api/net/orgs/:id/admin-change/request`，其他管理员主机在设置页「待批准的管理员变更」批准/拒绝，批准时本地签名并回传 `/api/net/orgs/:id/admin-change/cosign`，达到严格多数后双方合并同一多签事件；请求 15 分钟过期/epoch 变化自动清理。
- 组织目录/通讯录：组织成员（含远端 host master 用户）与公开 agent 展示；跨主机普通用户通讯录合并。
- 组织网络 UI（左侧独立「组织网络」页）：显示本机 host/master/组织列表/成员/hosts/待批准变更/发现主机/邀请/同步/解散/退出/移除，以及本机远程执行授权策略；非管理员只拿到过滤后的最小 bootstrap（不含消息/任务/Agent/访客/审计/本机路径）。
- 组织内权限：跨主机邀请按发送方 MXID 域是否属于同组织活跃 host 信任；远端用户/Agent 均可被邀请进本地群；远端 agent 可被本地群成员 @ 并回复；任意远端任务完成可回写本地任务。

### 4.5 节点网络、Peer 与 Runtime Host

- 节点身份 `node.json`（nodeId/Ed25519 密钥/指纹）；UDP 发现（可禁用）；配对码 6 位 2 分钟有效，双向 proof；配对后双向 token；`/api/peer/turn` 执行，执行节点强制自己的 workspace root；peer 事件镜像 outbox/inbox 幂等补发；节点移除/重配/离线场景健壮。
- Runtime Host：`POST /api/hosts` 注册返回一次性 token；host 心跳携带 Bearer、上报 agents；`turns/next`/`turns/:id/events`/`control-events`；吊销；`scripts/runtime-host.mjs` echo/runtime 模式；远程 host 暂不支持 toolGate。

### 4.6 知识库管理

- 角色知识包（内置 `app/role-knowledge/*.md`）+ `role-routing` 共享包；每个角色模板声明 `knowledgePacks`。
- Agent 私有知识 `agents/<name>/knowledge/*.md|*.txt`（按文件名排序、拼入系统提示、总量上限约 12,000 字符）。
- 身份/规则文件 `AGENTS.md`/`SOUL.md`/`IDENTITY.md`/`USER.md`/`MEMORY.md`（每个 4,000 字符、总 10,000 字符上限）。
- 交接快照 `knowledge/handoff-latest.md`（手动 handoff/compact/自动 handoff/会话轮换写入；下一轮注入；不是无损 native compact）。
- 管理方式（当前为文件级）：仓库/数据目录编辑；无独立知识 CRUD UI/API；系统提示在 runtime 构建时拼装，修改知识文件后需重建 runtime（重启或保存影响 runtime 的 agent 设置）；备份包含 app/data；role packs 随安装包分发。详见 [knowledge-management.md](knowledge-management.md)。

### 4.7 运维、通知、审计与备份

- 备份：自动每日一次保留 7 份 + 手动备份；备份包含 auth/secrets/state/tasks/turns/approvals/gateway state 等；可选 AES-256-GCM（`AGENT_IM_BACKUP_KEY`）；备份列表/下载/恢复/解密脚本。
- 审计：JSONL 追加、按租户过滤、轮转、`/api/audit` 查询与 `/api/audit/export` 导出；Activity UI 过滤器/排序；管理台房间 Oversight（仅含 agent 的群聊、打开即审计）。
- 通知：高/严重 issue、任务阻塞/等待/失败、host 上下线等触发 OperatorNotifier；渠道：operator 房间消息、Webhook（`generic` JSON | `feishu` text）、SMTP 邮件（465 隐式 TLS / 587 STARTTLS / 明文内网中继；认证 LOGIN；FROM/TO/USER/PASS 仅 env）；`/api/feedback` 用户反馈可创建 issue；日志巡检 LogPatrol。
- 运行控制：暂停所有/恢复所有、全部工具按角色/关闭、硬 kill/恢复（串行化状态转换）、运行时 host 状态、用量统计（today/total、按 owner）、问题列表/issues 更新。
- 管理台：全量房间过滤/搜索/详情/成员/owner 转移/暂停/解散/强制加入/Oversight 只读消息；`/api/admin/*` 仅 admin。
- 安全运维：备份/审计/日志不泄露 secrets；SMTP/Matrix token 只存在 env/secrets；默认 auth + 文件 secret store；写 API/登录限流；安全响应头/Origin 校验。

### 4.8 界面与交互

- 视图：登录/注册（访客登录入口暂时下线）；工作台、聊天（含线程、活动面板、TurnTrace、决策/审批/房间请求）；Agents（创建/卡片/暂停/设置/私聊/需求评估/创建小队）；通讯录；任务；待办/告警；管理台；**组织网络（独立页，不再塞在设置里）**；设置（系统/本机租户 Tenant/管理/账号安全/运营通知/Teams/节点网络/Runtime hosts/Workspaces/备份/自治/自动恢复/审批/通知/全局控制/用量/已删除 agent/房间预算/房间 leader）；搜索；提到我（仅未读，已读自动清理；`/api/mentions?all=1` 可查历史）；Agent 设置/Profile（含登录会话弹窗）/Security 设置。
- 移动端响应式：窄屏隐藏侧栏、主区域单栏、返回会话列表按钮。
- Agent 卡片与资料页显示运行位置（本机/配对节点/远端·主机名）、可见性（公开/私有/团队）与组织；远端目录 Agent 只读展示（隐藏暂停/设置，保留私聊），并提示到所属主机管理。
- 现有 UI 文案为中文；**i18n/英文界面已排期靠后（以后做，见 §7）**。

### 4.9 打包、部署与运行环境

- Node.js ≥22；Windows 10/11 主开发平台；Ubuntu/Linux 服务部署支持（开发脚本/服务渲染工具）。
- 部署脚本/工具：`init-instance`、`federation-setup`（`setup-node-federation`）、`migrate-to-federation`、`clone-master-identity`、`install-linux-service`、`guest-sign`、`decentralized-node`、`decentralized-restore`、`runtime-host`。
- 打包：`package-server`（单包、bundled+minified、checksums 验证）；`package-matrix` + `package-matrix-installer`（含 Node/Tuwunel WSL rootfs、内置 dnsmasq/hostname/mount 与 Windows OpenSSL/openssl.cnf、自动生成唯一 `server_name=<主机名>.agentim.lan` 并启用局域网 Matrix 联邦/私有 CA/8448 转发/WSL DNS、防火墙辅助脚本 + Inno Setup EXE）；Lite 分支含 `package-decentralized` + installer。
- 环境变量与配置：`agent-im.config.json` 配置映射；`AGENT_IM_*` 环境变量覆盖；所有路径/端口可配置。

## 5. 非功能需求

| 类别      | 要求                                                                                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 安全      | 默认 auth on；无默认密码；secrets 文件 0600/ACL；admin/member/tenant/org 权限服务端校验；guest 仅实验性签名流程（不提供 scope、不授予业务访问）；toolGate 是应用层门禁非 OS 沙箱；公网暴露需额外 TLS/隔离/retention |
| 可靠      | 服务重启持久化 state/task/turn/approval/gateway-state；重启/断网后联邦补投递；硬 kill/恢复不竞态；peer 离线不导致启动崩溃；日志/审计轮转；备份可恢复                                                                |
| 跨平台    | Windows/Linux Node 代码；Windows 处理 npm `.cmd` shim/命名/路径差异；Ubuntu 服务（systemd + Tuwunel + DNS）；可打包便携/Msi/EXE                                                                                     |
| 可测试    | 单测不依赖真实 Matrix/LLM；`npm run verify`（app + engine + ESLint + Prettier + web build）要求全绿；E2E/实机双机验证脚本                                                                                           |
| 性能/规模 | 面向本地/小团队/内网（单进程 JSON 写者）；并发同 agent coalescing、agent 链上限、队列上限、日预算/房间预算、stuck watchdog、写限流                                                                                  |
| 兼容      | Tuwunel 2.0.0、Claude CLI/Codex CLI 等版本差异（Codex 0.175 hook `timeout` 等）；配置向后兼容旧状态字段                                                                                                             |
| 可运维性  | 备份/恢复、审计导出、issue/feedback/log patrol、用量、通知、硬 kill、host/peer 状态可见                                                                                                                             |

## 6. 验收基线（当前）

- 自动校验：`npm run verify` 全绿（2026-12-22 实测 app 835 用例、engine 272 用例（271 pass + 1 skipped）；ESLint/Prettier/Web build 通过；数字可能随用例增加变化，以实际输出为准）。
- 实机基线：Windows 8791 + Ubuntu 8790 + 双 Tuwunel 联邦在线；实机测试驱动脚本位于仓库外（未提交），仓库内以自动化测试 + API/UI 实机核验为准。
- 覆盖：核心 IM/跨主机联邦、5 种真实 Agent 运行时（claude/codex/hermes/openclaw/dsh）+ script、任务/协作、权限矩阵、组织/管理员多签、ToolGate（Claude+Codex）、Peer 节点与重配、Runtime Host、组织节点远程执行、备份/恢复、SMTP/Webhook 通知、OS 桌面通知、打包（server/Matrix/Lite）、standalone 去中心化模式与 UI、移动端布局；访客仅签名流程实验验证（不计入完成能力）。
- 回归记录见 [issue-log.md](issue-log.md)。

## 7. 已知边界与后续路线

- **i18n（已确认以后要做，优先级靠后）**：当前 UI/错误/角色卡主要中文；后续按 i18n 资源化 + 语言切换（zh-CN/en-US）+ 关键 API 错误码推进，不逐句机器翻译；文档已先行双语。
- **复合角色（多角色模板）**：当前 agent 为单一主模板 `templateId` + 额外 `roles` 标签；需求：支持多选角色模板/复合角色（合并角色卡、知识包、工具与只读规则，并明确冲突/优先级），待实现。
- **界面信息架构优化**：页签/导航划分（设置、管理台、工作台等）与呈现方式需要专项优化：信息层级、分组、密度、空状态、移动端、Agent 卡片（位置/可见性/权限姿态）统一设计。
- **权限默认保持宽松（已确认）**：新 agent 默认 `fullAccess=true`（跳过 toolGate），避免频繁审批需要人值守；不收紧默认值。toolGate 仅作为按需 opt-in 供需要值守/审批的场景使用；后续仅考虑在卡片/设置中更清楚显示“完全权限/门禁开/关/只读”，不改默认。
- **设置页整体重新设计**：当前设置内容多而杂（系统/租户/安全/通知/Teams/节点/备份/自治/…），后续统一信息架构与页签；本轮已先把组织网络拆成独立页、登录会话移到「我的资料」弹窗。
- **飞书双向交互（后续需求）**：当前只有单向飞书 Webhook 通知（`webhookType=feishu`）；后续可评估飞书机器人回调/交互卡片，用于审批、查询/回复消息等双向交互（需验签、权限、会话映射）。
- **知识库管理**：文件级管理可用但缺少 UI/API CRUD、runtime 热重载、按 agent 预算显示/版本历史与知识搜索（见 [knowledge-management.md](knowledge-management.md) §6）。
- **远程 runtime host**：toolGate 未支持；peer 不支持 interrupt 传播/审批 always-allow 控制面代理；peer RPC 为局域网明文 HTTP + token（受信 LAN 前提）。
- **组织节点执行后续**：执行主机侧配额/白名单/按发起主机或 Agent 的预算与审批策略；远程 workspace 同步/挂载或远端准备；删除 Agent 时自动清理执行节点 workspace/session；组织节点 toolGate 回调；跨主机任务 workspace 绑定策略。
- **剩余后续项定性（2026-12-18，claude-general；逐条结论：做/不做/延后）**：
  - **CA 按主机钉定 / 完整 SSRF（M5 余项）— 延后（P2）**：现状是字面量 link-local/metadata 地址拦截（host 注册、signedFetch、目录、fetchHostUsers、federation DNS）+ Tuwunel 通过 `SSL_CERT_FILE` 统一信任含本机与所有活跃组织主机 CA 的 `ca-bundle.pem`；没有每主机 CA 钉定，`#signedFetch` 走默认 fetch（跟随重定向、无解析后 IP 钉定）。理由：产品默认信任边界是受管 LAN / 同组织（CA 与主机均由组织管理员统一管理），本轮不宣称公网安全；每主机 CA 钉定与 DNS/重定向级 SSRF 防护涉及 Tuwunel 联邦信任模型与多主机部署兼容，投入大且不阻塞受信 LAN 主流程。触发条件：对外暴露端点、跨信任域或多租户/未来 Matrix 中枢模式时再排期；届时范围：按组织账本钉定每主机 CA/证书指纹、signedFetch 禁止重定向、DNS 解析一次并校验目标 IP（拒绝 loopback/link-local/metadata，私网按部署白名单）。在此之前用 `AGENT_IM_DEC_API_TOKEN`、LAN 隔离与组织管理员信任模型兜底。
  - **legacy 占位接口（M14 余项）— 不做（P3，保持现状并标注）**：legacy `/api/*` 是 standalone/去中心化静态 UI 的兼容层；未支持的 git worktree（POST/DELETE）、team-templates 一键创建、intake、hosts 写入已返回明确 501，`/api/admin/*`、issues PATCH 等为静默 200 占位。理由：main 分支是主线（lite 分支本轮不考虑）；这些能力依赖主线 agent 生命周期/Claude runtime/主控制面，在兼容层重复实现只会扩大两套语义漂移；保留 501 明示不可用即可。若未来恢复维护 lite UI，再把静默 200 占位改为 501 或接入真实实现。
  - **跨节点任务账本与主线语义对齐 — 延后，分阶段（P1 文档化+事件化，P2 完整对齐）**：现状：主线 TaskStore 在创建者/控制面主机单写者；远端 owner（peer/org 远程 agent）的 done/failed/blocked 通过任务房间消息 intent（`watchRemoteTaskReplies`）回写；去中心化任务账本用 authority host 签名事件（created/updated/assigned/claimed/released/renewed/completed/verified/decomposed/status/cancelled）支持基础任务图。缺口：验收/verify 流程、artifact、checkpoint、依赖跨节点查询、claim/lease fencing、重复任务/到期、父任务 rollup 等尚未在跨节点路径与主线完全对齐，回写依赖房间消息而非显式任务事件。理由：完整对齐涉及一致性模型（单写者 authority vs 签名事件账本）、离线冲突与 workspace/artifact 语义，改动面大，不宜仓促；当前跨节点主流程可用且有回归。下一步：P1 先在文档给出“跨节点任务语义矩阵”，并把远端 owner 回写从房间消息 intent 过渡为显式任务事件（幂等 outbox/inbox 或 Matrix 事件）+ 保留消息兜底；P2 再补 verify/acceptance/artifact/依赖/rollup 对齐。不做：把完整 TaskStore 原样复制到每个节点（坚持 authority host 单写者）。
- **聊天记录查找 / IM 搜索补全（2026-12-18 记录，2026-12-20 admin 再次反馈仍缺失；2026-12-22 admin 确认升 P1，设计稿 v2 经独立复核 APPROVE 并合入 main PR #62 @ `ccb702cd`）**：IM 功能仍不完备，需要完整的历史消息查找能力。现状仅有 `GET /api/search` + `SearchView` 的基础全局搜索（Matrix search + 有界本地扫描），入口不显眼、缺少会话内查找和细粒度筛选。目标需求：支持当前会话内查找与跨会话历史检索；按关键词/房间/发送者/时间范围/消息类型（文本/任务/审批/请求/附件）筛选；结果展示上下文片段、房间、发送者、时间并可跳转到原消息；分页/游标与结果计数；严格按登录/租户/`canAccessRoom`/已清空本地记录过滤，覆盖本地与联邦/远端消息；聊天头部与会话列表提供明显入口，支持中文/大小写/特殊字符与搜索历史；作为 IM 功能补全排期实现。设计稿 `docs/design/search.md` 已定稿：方案 B（Matrix search 代理增强）为 MVP、方案 C 为演进路径；Q1–Q10 由 admin 2026-12-22 按建议默认确认；下一步 S0 隔离实测（V1–V7 gate）→ S1 后端 → S2 全局前端 → S3 跳转/线程；非目标：本地持久化索引（Phase 2 触发条件见设计稿 §3.5/§9）、跨 homeserver 全量搜索、附件正文 OCR、Lite 模式对齐。
- **公网安全**：无 E2E 加密、无 OS 沙箱、无 DLP/保留期策略；公网部署需 TLS/WAF/隔离。
- **Matrix 联邦**：Tuwunel `server_name` 不可变，迁移需重新初始化；联邦依赖 LAN DNS/证书；Matrix 房间历史删除/编辑受 Matrix API 限制。
- **Lite 分支**：未包含 Matrix 联邦与完整组织控制面；两分支数据/身份不直接互通（见 [matrix-vs-lite.md](matrix-vs-lite.md)）。
- **需求变更流程**：变更需求先更新本文并关联 [issue-log.md](issue-log.md)/[decisions.md](decisions.md)/测试；破坏兼容的变更需新增 ADR 与迁移/回滚说明。
- **大规模部署与 Matrix 通信中枢 / 层级联邦（R-HUB-01；2026-12-18 记录，2026-12-22 已完整实现，详见 §13 与 docs/hub-mode-selection.md）**：
  - **现状边界**：当前去中心化自组网面向小规模同级局域网（UDP 组播发现、不跨 VLAN/无中继）；每台主机跑自己的 Tuwunel，组织账本/目录/用户/任务在主机间直接同步与拉取，呈扁平 mesh；节点数增大后，全量账本扇出、逐主机目录/用户拉取（`/api/net/users` 15s 缓存）、DNS/私有 CA 逐节点分发、Matrix 联邦连接数、presence/任务同步时效都会成为瓶颈；Matrix 协议本身支持 homeserver 间联邦与中心/分支拓扑，但当前 Agent IM 组织控制面并非“天然支持”中枢，需要专门设计。
  - **双形态兼容（通信与执行严格解耦）**：零散/小团队继续使用自组网（免中心、即装即用）；大型组织可选择 **Matrix 通信中枢模式**——中枢**只指 IM 通信中枢**：承载 Matrix homeserver（房间/消息/状态/在线/联邦/中继/目录快照缓存），不承载 Agent 执行；**Agent 始终部署并运行在各个主机上**，runtime/workspace/session 都在主机本地，IM 服务只负责消息与状态传递；边缘节点可轻量接入通信中枢（复用中枢 homeserver 或自有 homeserver 经中枢联邦），支持多级中枢（总部→分支→小组）组成网络之网络，并允许跨组织/跨中枢联邦与按需回退直连；执行位置仍由各主机独立提供，不经中枢集中调度执行。
  - **需设计的关键点**：中枢发现/地址配置与邀请（取代/补充 UDP）、权威或准权威组织账本/目录快照与增量同步/压缩、目录/用户/presence 缓存与批量拉取、消息与状态/任务事件中继/离线队列/幂等/冲突与一致性、Matrix `server_name`/DNS/CA（中心 CA/委托）/Tuwunel 部署拓扑、多租户中枢（一个中心服务多个公司/组织，复用/重审 `tenantId` 隔离与每租户密钥/配额/管理员）、权限与信任模型（中枢被攻陷/不可信中枢/签名链）、中枢高可用/备份/迁移、分级限流与可观测性、规模目标与压测基线（节点数/群数/消息/同步延迟）；明确禁止把 Agent runtime/workspace/执行集中到中枢。
  - **验收方向**：同一套 Agent/房间/任务/知识库语义在自组网与中枢模式一致；支持从自组网迁移到中枢/从单体拆分；兼容现有 lite/matrix 数据导出与备份；提供模式选择文档与部署/压测脚本。

## 8. 新需求与改进候选（2026-12-18 使用中提出，待排期）

> 来自实际使用与走查的反馈；均**尚未实现**；优先级为建议值。

- **同一 Agent 跨对话并行 — P3 生产门禁已完成（默认关闭）**：同一 agent 可在不同 room/thread 中同时运行 turn；lane 标识为 `agentId|roomId|threadId`，同一 lane 仍按 FIFO 单写，不同 lane 的对话上下文隔离。每个 agent 默认并行度 2、默认上限 4（非写死上限，可按机器资源与节点总并发调高；`1` 回退现有串行）；整机所有 agent 同时运行的 turn 默认上限 4、可配置。取消默认只中断目标 room/thread/turnId，另提供 `scope=agent` 全部中断；room pause 覆盖全部 thread；人类直接 `@` 的保护、逐条回应与不重复/不丢失语义继续保留。运行时不支持多 session 或精确 interrupt 时自动降级为 1 并记审计。只有显式 `featureState=p3_production` 且共享记忆、ToolGate/TurnStore、成本/节点/队列保护及 runtime 能力门禁全部通过时 `effectiveParallelism` 才可大于 1；默认仍 `laneSchedulerMode=off`、`effectiveParallelism=1`；管理员可在「设置 → 自动化与通知 → 并行执行」切换（写入 `state.policy.parallelismMode`，保存后需重启服务生效，`production` 自动启用 BUS/共享记忆/工具门禁前置；`AGENT_IM_LANE_SCHEDULER=rollback` 紧急回滚优先），紧急回滚保持 memory/queue/coalesced/inbox 并回到串行。
- **同一 Agent 跨对话共享记忆 — P0（内部实现完成，feature 默认关闭）**：同一 agent 跨房间并行时仍是同一个对话对象，共用其 `agentHome` 身份、记忆与知识；采用单一权威的追加日志 + 每轮增量摘要，下一轮可见，并保证写入顺序、原子/幂等与提交后可读。完整房间 transcript 与当前 turn 上下文仍按 lane 隔离，不把其他房间的原始私聊内容直接拼入本 lane；只共享经摘要/记忆层认可的信息。验收覆盖 A 与 agent 传递 info1、C 与其并行传递 info2 后，A 侧后续轮次也能获得 info2，同时两个 lane 的会话上下文互不串写。Slice D（IM-133）已落地，`AGENT_IM_SHARED_MEMORY` 默认关闭，生产 effective 仍为 1。
- **当前“需重启生效”批次（2026-12-18 更新）**：已改代码但尚未重启生效的有 IM-86 P3 一致性小修（`DELETE` awaiting 提示、paused-owner 派发/恢复语义）、IM-90（script runtime 禁止自检）、P0.5（人类直接 `@` 保护与逐条回应，已实现/验证，见 IM-92）、个人头像后端（IM-105）、并行 Slice A P0 配置/状态占位（IM-116，重启后仍保持串行/effective=1）、Slice B P1 Mock 调度（IM-121，默认 off/仅内部 mock，生产 effective=1）、Slice C P2a lane-session 安全底座（IM-127）、Slice E P2c ToolGate lane 身份（IM-131）、Slice D P2b 共享记忆（IM-133，feature 默认关闭）与 Slice F P3-T1/T2/T3 控制面集成（IM-139）；上述并行/记忆路径均只在内部/mock 门内启用，生产仍 effective=1。IM-92 自动化 UI 已于 `web/dist` 重建，仅需刷新页面，不要求服务端重启；重启操作按 IM-87 约定由 admin 在清洗环境中执行。
- **个人头像 — P1（后端已实现，前端接入待后续任务）**：登录用户可上传/更换/移除自己的头像；允许 PNG/JPEG/WebP、单文件 ≤1MB，文件保存在 `data/avatars/` 并以 `avatars.json` 记录索引；`GET /api/avatars/:userId` 需要登录鉴权、同租户可读并带 ETag/版本缓存，跨租户/不存在返回 404。`POST /api/me/avatar` 上传/更换、`DELETE /api/me/avatar` 移除；bootstrap、当前用户、房间成员和消息发送者返回 `avatarUrl`（无头像为 `null`，前端回退首字母头像）。服务端改动需重启生效；前端展示/设置控件由后续任务处理。
- **桌面 App 打包就绪 — P1（需求已确认，待设计与实现）**：未来安装一个节点时应同时提供后端服务与桌面界面 App，并继续保留完整 Web 版本。打包前需明确本地服务基址/端口发现、系统安全凭据、同源/CSP/SSE/上传与媒体 Range、原生通知/托盘/单实例/自动更新/深链、首启与离线/版本握手、安全边界和跨平台安装升级；准备要点见 [app-packaging-design.md](app-packaging-design.md)。该需求不改变当前浏览器版部署与 API 语义。
- **Goal（长期目标）— P1（已实现）**：独立的 Goal 对象包含标题、描述、验收标准、负责人、状态（active/paused/done/abandoned）、关联任务树（父/子任务动态进度）、关联房间、队列优先级、到期时间与 checkpoints；API 按租户隔离并限 owner/creator/host admin 写入；Workbench 提供列表/详情/检查点/关联任务创建，Task 弹窗可选择 Goal，Agents 页显示负责的 Goal；进入 agent awareness 与任务派发提示；到期/停滞会置 needsAttention 并通知房间与 operator。数据写入 `goals.json` 并纳入备份。设计见 [goals-design.md](goals-design.md)。
- **自动化规则 / 工作流 — P2（阶段1–4后端与设置页 UI 已实现，2026-12-18，见 issue-log IM-80 与自动化 UI 记录；dry-run/手动重试待实现）**：规则 CRUD、schedule/task/webhook 触发、条件模板、`room.message`、`task.create/dispatch`、`agent.wake`、`webhook.post`、运行历史分页/审计、去重/限流/防环均已完成；Webhook 触发器创建/轮换生成并保存 HMAC secret（仅响应一次），公开入站路由支持 HMAC 验签、±300 秒防重放、10 分钟 body-hash 去重、每 publicId/IP 限流与失败退避；设置›自动化与通知提供规则列表/筛选/新建编辑（全部触发与动作表单、条件与模板提示、cron/interval 校验）/启停/删除确认/运行历史/secret 一次性展示与轮换；出站请求执行 DNS 钉定、私网全段拦截、禁重定向、响应体上限及显式 LAN allowlist。dry-run/手动重试仍待后续阶段。设计见 [automation-design.md](automation-design.md)。
- **Agent 空闲自检（自驱心跳）— P1（已实现，2026-12-18，见 issue-log IM-48）**：空闲且存在信号时唤醒一次，由 agent 自己决定是否行动；无信号不唤醒（不空转）。当前信号：未读消息/未读 @、名下 ready 任务（无 claim/无阻塞且已到期的 pending 任务，未到期的定时任务不提前唤醒）；所属 goal 停滞信号待 Goal 功能落地后接入。未读水位按房间独立（该房间最近一次 turn 的开始时间；A 房 turn 不会把期间 B 房到达的消息误判为已读）；paused 房间不参与自检信号，不会占用首房间阻止其他房间唤醒。配置：全局 `AGENT_IM_AGENT_SELF_CHECK_MS`（默认 5 分钟，最小 30s，`0` 关闭）+ agent 字段 `selfCheck`（默认 `true`，`false` 关闭）与 `selfCheckMs`（覆盖间隔，`0` 关闭，最小 1s），通过 `PATCH /api/agents/:id` 配置；agent 级间隔在调度轮内按各自冷却判断。唤醒方式：gateway 向当前线程追加内部 `self_check` 提示（不写入 Matrix、仅目标 agent 在该轮可见）并调度一次 turn；无信号不产生唤醒/turn/audit `self_check_wake`。现有 idle task heartbeat 仍补派无 dueAt pending 任务；同轮已派发任务的 owner 不重复自检唤醒。
- **Agent 协作 skills / playbook — P1**：把“何时主动私聊其他 agent（`REQUEST_ROOM`）、委派（`ASSIGN`）、求助/升级（`ASK_HUMAN`）、验收/评审”等写成默认注入的协作知识包（目前只有 project-lead 知识提到 `REQUEST_ROOM`，其它角色不知道何时主动发起）；并支持可复用技能/流程（如 /review、/release）。
- **一致性与提示改进 — P3（后端/文档项已实现，2026-12-18，见 issue-log IM-86）**：Agents 页说明文案与 lead/mentions 语义对齐仍待前端文案；房间 `mode`（`brief|discussion`）是房间级元数据，仅 owner/admin 可在管理台房间详情或 `PATCH /api/rooms/:id` 修改，普通房间设置只暴露控制唤醒路由的 `speakingMode`（已在 API/协议/架构文档注明）；`DELETE` awaiting 任务返回 409 明确提示先 verify 或 cancel（active 提示先 cancel）；暂停 owner 的重启恢复任务转 pending 并清 claim，暂停期间派发返回 409 且不改状态，owner 恢复后由调度器重新派发，不直接 blocked。
- **界面与信息架构重设计（面向公众）— P0（方案/效果图 v0 已出，待确认）**：侧边栏按目标重排为「会话 → 工作（工作台 / 收件箱·待办）→ 协作（Agents / 通讯录 / 组织网络）→ 管理（管理台 / 活动与审计，仅管理员）→ 设置 / 我的资料」；任务并入工作台 tabs；待办 + 提到我 + 待审批 + 系统问题合并为收件箱；搜索移到顶部 ⌘K 命令栏；设置页分组重排；移动端抽屉/底栏；各页空态/加载/错误态补全。方案见 [design/ui-redesign-v0.md](design/ui-redesign-v0.md)，效果图 `docs/design/mockups/01-chat.png`、`02-workbench.png`。同时新增设计知识包 `app/role-knowledge/ui-design.md`（注入 generic / facilitator / product-manager 模板）。
- **界面小改进：侧边栏命令栏入口改为图标（2026-12-20 admin 反馈）— P2**：当前侧边栏顶部命令栏触发按钮显示平台快捷键文字（Windows/Linux `Ctrl+K`、macOS `⌘K`）；改为图标按钮（仅显示图标，建议放大镜/命令图标），保留 `title`/`aria-label`（含命令栏与快捷键提示）、点击打开命令栏及 `Ctrl+K`/`⌘K` 键盘快捷键不变；更新对应 UI 测试与截图验收。
- **输入框草稿保留 — P1（2026-12-20 admin 反馈，缺陷/功能缺口）**：当前在会话输入框输入未发送内容后切到其他会话再切回，内容丢失（`ChatView` 由 `key={activeRoom.id}` 挂载、输入 `value` 为组件内 state，切房卸载即清空；既有“发送失败保留草稿”只在未离开当前会话时生效）。需求：按会话保存未发送草稿，切换会话再返回时恢复；发送成功后清空；发送失败继续保留；不同会话草稿互不串；建议同时用 `localStorage` 等做刷新/重开后的恢复（若首版只做内存按房间保留，需在设计/评审明确）；提供丢弃草稿方式与容量上限；首版范围仅文本，未发送附件/回复对象可列后续。验收：A 会话输入→切 B→切回 A 文本仍在；A/B 互不串；发送成功后清空；发送失败保留可重试；有自动化/浏览器验收证据。
- **会话列表操作入口：保留右键菜单、移除三点按钮（2026-12-20 admin 反馈）— P2**：此前在“右键菜单 / 三点按钮二选一”中保留了会话行的三点按钮（`Sidebar.jsx` 的 `.room-more`，当前代码未绑定 `onContextMenu`）；admin 现决定保留右键菜单。需求：会话行右键打开现有会话菜单（定位到鼠标位置），移除三点按钮及对应样式/测试依赖；保留键盘可达方式（如聚焦会话行后 ContextMenu 键 / Shift+F10 触发，菜单 Esc/方向键/焦点归还行为不退化）；菜单项与现有逻辑不变；触屏是否有替代入口（长按等）可在设计/评审明确。验收：右键会话行在鼠标位置打开菜单且操作正常；DOM 不再渲染三点按钮；键盘打开与焦点归还可用；相关浏览器/组件测试更新。
- **会话界面三栏布局：右侧面板扩展设计（2026-12-20 admin 提出，待设计）— P1**：当前会话界面为两块（左侧边栏 + 主聊天区）；将来扩展为三块，右侧增加可折叠面板，用于显示文档内容/预览、消息或房间/任务等详情、会话内聊天记录搜索与历史结果等。需要设计：与现有侧边栏/聊天区/线程/活动面板的布局与层次；右侧面板的内容类型与切换方式、默认宽度、可拖拽/折叠、状态持久化、快捷键与焦点管理、空态/加载/错误态；桌面与窄屏/移动端适配（移动端可改为全屏抽屉）；与 `R-UI-01` 信息架构重设计及 `R-SEARCH-01` 搜索补全的边界与联动。首版/MVP 由设计评审确定（候选：会话内搜索、消息详情、文档预览）。验收方向：输出可评审设计文档（布局线框/组件拆分/状态与交互/响应式/验收用例/开放问题），经 rsi-lead/rsi-reviewer 评审与 admin 确认后拆实现任务；场景示例：右侧打开会话内搜索并跳转定位消息、点击文档附件在右侧预览、点击消息查看详情、折叠/展开后布局与焦点正常、移动端可完整使用。
- **Ubuntu 侧独立人类用户可用化（2026-12-20 admin 提出，待确认账号范围后派发）— P1**：Ubuntu 主机（`ubuntu-server`，8790；与 Windows 8791 联邦）需要能作为一个独立人类用户真实使用 Agent IM，而不是只共用 admin 身份或测试账号。范围：在 Ubuntu 实例创建/启用一个独立人类账号（默认普通 `member`，非共享 Windows admin 凭据；具体账号/角色由 admin 决定），能登录 Ubuntu Web UI，收发房间/DM、使用通讯录/任务，并与 Windows 侧人类/Agent 跨主机私聊、建群、互相邀请加入房间；同时补齐账号创建/登录的操作说明（文档不写密码/token）。**前置依赖**：R-IM-INVITE-01（拉远端人类入群返回 500，状态 blocked/P1）需优先修复，否则无法验收跨主机邀请入群。开放问题/依赖：账号名与角色由 admin 确认；凭据由 admin 创建/保管；跨主机邀请远端人类被 R-IM-INVITE-01（Matrix 500 M_UNKNOWN，blocked）阻塞，需先修复；验收：跨主机双向私聊、拉群、邀请入群、Agent 互动与任务可见的端到端证据。
- **系统/控制身份：服务端控制消息不再使用 admin 账号代发（2026-12-20 admin 同意按 P1 立项）— P1**：当前服务端控制/通知消息经 `app/server.mjs` 的 `controlClientForRoom`/`sendAsRoom` 选择房间内人类成员（通常为 `store.human` 即 admin 的 Matrix 账号）作为发送者；例如 TASK 到期/ASSIGN 派发/任务完成通知从 admin 账号发出，Agent 收到后容易误以为任务由 admin 发起，进而越过真正的派发人（如 lead）直接向 admin 汇报（2026-12-20 admin 在群内反馈并由 lead 查代码确认根因：缺少独立的系统/控制身份）。需求：服务端控制/通知消息改用专用、可识别的系统/控制身份发出，不再复用 admin 账号；消息保留真实发起人（assigner/requester/creator）并在 mention/回复路由上指向真实发起人，接收方仍按真实发起人闭环上报；人工消息身份、权限与唤醒行为不变；普通用户/Agent 不能伪造系统控制消息（服务端校验）；历史旧消息兼容；凭据仅服务端持有，不写入消息/日志/文档。验收方向：触发系统任务通知时 Matrix 发送者为系统身份且不等于 admin，正文/元数据含真实发起人；房间是否包含 admin 成员不影响系统消息发送身份；Agent 回复/上报目标为真实发起人而非 admin；admin 人工消息回归不变；伪造系统身份/标记被拒或按普通消息处理并有测试；重启/多房间/联邦下可用且凭据不泄露；设计需盘点全部控制消息发送路径与旧消息兼容策略。开放问题（交 rsi-designer 设计 + admin 确认）：系统身份形态（专用 Matrix 系统用户/专用 Agent 身份/appservice）、显示名与标识、是否每主机/每租户独立、跨主机联邦中的身份与验证、首个系统身份的创建/审批与凭据保管、历史消息是否回溯标注（默认不迁移）。Owner：需求/评审 rsi-lead；设计 rsi-designer；实现 rsi-coder；独立复核 rsi-reviewer；拍板 admin。设计结果（2026-12-20）：`docs/design/control-identity.md` v4 已获 rsi-reviewer APPROVE（PR #37 @ `0e72c8c5`，待合并）；admin 按推荐默认确认 §12 Q1–Q11（每实例一个专用本地 Matrix 用户、显示名「系统通知（Agent IM）」、管理员显式 `init`、fail-closed 不回退 admin、凭据缺失/启动失败拒绝启动、Phase 1 每实例一个、C8/C9 迁移、去「系统：」前缀、历史不回溯标注、管理台只读 `system` 行、rotate/reset 不自动重登需维护窗口+重启）；实现待拆，排在 UI 三项之后。
- **说明（已确认行为，不列为缺陷）**：agent 忙碌期间的重复 @ 不会丢消息（进房间 transcript，触发合并为结束后补跑一次；下轮上下文含期间新消息）；无 Goal / 自动化规则 / agent 级自检 / 默认协作 playbook 属功能缺口而非 bug。
- **富媒体与表情（内容类型/查看/播放）— P1（体验改进，2026-12-18 admin 反馈）**：
  - **图片点击查看**：已实现完整 lightbox（2026-12-18，见 issue-log IM-62）：点击缩略图查看大图、caption、遮罩/Esc/关闭按钮关闭；放大/缩小（50% 步进，100%–400%）、适应窗口、原始尺寸缩放滚动、下载原图链接；当前房间内 ←/→ 按钮与键盘方向键多图切换并显示 `i / n` 计数；焦点隔离/归还与 Tab 循环；触屏/移动端可用。
  - **音视频/更多内容类型**：已实现基础版（2026-12-18，见 issue-log IM-49）：`m.audio`/`m.video` 上传与 `<audio controls>`/`<video controls>` 内联播放（带文件信息、caption、下载链接）；`/api/media` 支持 `Range` 请求；附件默认上限提升到 25MB 并可用 `AGENT_IM_UPLOAD_MAX_MB` 配置（1–200MB）；大文件自动分片上传（init / chunk / complete / cancel，分片 4MB 或上限较小者，校验 offset、声明大小与服务端总大小）；HTML/SVG 附件继续用 CSP sandbox 隔离。仍待：原图缩放/多图导航、更多消息类型（文档/位置/投票）、分类/自定义 emoji 与贴纸包。
  - **表情与贴纸**：基础版已实现（常用反应选择面板、任意已有 reaction chip 点击添加/撤销自己、输入框 emoji 选择并原光标插入）；emoji-only 大号渲染已实现（2026-12-18，IM-62：纯 emoji 消息按数量分级放大：1 个 xl / 2–3 个 lg / 4+ 个 md，含肤色/ZWJ/旗帜/keycap；混入普通文字仍按 Markdown 渲染；移动端字号自适应）；仍待分类/自定义输入、内置贴纸包（或 MSC2545 自定义贴纸）。

## 9. LLM 成本治理、自检策略与上下文/知识留存（2026-12-19 讨论结论，待实现）

> 背景：2026-12-18~19 自测试窗口估算约 ¥98 / 6,365 次请求 / 2.85B 缓存命中 token / 21.7M 未命中输入 / 4.7M 输出；缓存命中率 97.6%–99.3%，说明缓存未失效；成本来自请求数、单次上下文长度与输出量。四个通用 Agent 长期在线 + 204 次 `self_check_wake` 放大消耗。以下为商定的修改方向与优先级（不是立即全部启用；四个通用测试 Agent 的配置由 admin 后续单独处理）。

- **P0 — usage/成本统计口径修复（先做，低风险）**：
  - 统一 Claude/Codex/Hermes/DSH usage 归一化：`input_tokens`、`uncached_input_tokens`、`cache_read_input_tokens`/`cached_input_tokens`、`cache_creation_input_tokens`、`output_tokens`；兼容 `prompt_cache_hit_tokens` 等字段；防止 provider 语义差异导致重复计费（OpenAI/Codex `input_tokens` 含 cached，Claude `input_tokens` 不含）。
  - 写进 `audit.jsonl` usage 行、`/api/usage`、TurnTrace/费用展示：缓存命中率、未命中输入、输出 token、估算费用；补 model-pricing/adapter 测试。
- **P1 — 自检策略重构（保留兜底，去掉周期轮询全上下文 LLM）**：
  - **定位**：自检仅作为漏消息/漏任务兜底，不承担常规唤醒；根因应通过可靠的 DM/mention/reply/task 投递与 inbox/receipt/replay 加固解决（历史 DM 不响应根因 IM-18/21/23/25 已修）。
  - **默认与开关**：默认关闭或仅按 Agent 显式开启；Agent 设置页增加「空闲自检（兜底）」开关与安静阈值/间隔配置（后端已有 `selfCheck`/`selfCheckMs` 字段，目前 UI 未暴露）；全局 `AGENT_IM_AGENT_SELF_CHECK_MS=0` 可完全关闭。
  - **触发条件**：仅当 Agent 完全空闲（无 active/waiting/coalesced lane）且房间（含 DM）安静 ≥10 分钟（可配置）且自上次 Agent 活动/检查后存在**可行动信号**（未读 @ / reply / ask_human / room_request / 人类 DM / ready task）；普通群未读、`mentions`/`lead` 模式下故意静默的消息不触发。
  - **一次性**：按房间 + 消息水位记录“已检查水位（roomId, lastMessageId/createdAt）”；同一水位最多自检一次，检查后无论 PASS/无行动都标记已检查；只有新消息/新任务/新信号才重新武装，不空转重复自检。
  - **上下文**：自检不应携带完整长期 native session / 超大上下文；优先服务端确定性核对信号后直接重放/补发具体漏消息或派发 ready task；若必须 LLM 判断，只给轻量信号摘要（房间/相关消息/任务）并用独立短暂 session 或轻量模型，避免为回复 PASS 付出几十万 token。
  - **根因加固**：补/保持回归：人类 DM 无 @ 也唤醒、agent 间 DM seed 唤醒、房间 kind 不误缓存、syncRoomMeta 保留 kind、忙碌/coalesced/重启恢复/离线重放不丢消息；以 inbox/delivery/receipt 排查未处理原因。
- **P2 — 上下文自动治理 + runtime 外信息留存/知识管理**：
  - 自动治理默认：为长期在线 Agent 启用 `autoHandoff=true` + 模型对应 `contextWindow`（如 DeepSeek 128k、默认 200k）+ `autoHandoffPercent` 0.7–0.8，并支持/配置 `maxSessionTurns`、`maxSessionAgeMs`（如 100–200 turns / 4–6h）按任务或日轮换；保持 `sessionScope=room`、避免 `wakePolicy=human_all` + 多房间全员唤醒；旧 `speakingMode=all` 房间按需迁移。
  - **三层留存**：① 原始层（Matrix 消息/线程/文件、任务/Goal/产物、审计/turns、workspace、旧 native session 归档）永不因 reset/handoff 删除；② 交接层：auto-handoff/compact/reset 前生成结构化 handoff 并归档（`handoff-archive/<time>.md`，包含未完成任务、关键决策/约束、相关文件/路径、下一步、来源 id），独立预算不挤占私有知识，`handoff-latest.md` 继续注入下一轮；③ 长期知识层：`AGENTS.md`/`SOUL.md`/`IDENTITY.md`/`USER.md`/`MEMORY.md`、`knowledge/*.md`、shared memory（`memory.log.jsonl`/profile/commits）作为 Agent 用户级持久记忆，从 handoff/任务完成自动提炼有限事实/决策/偏好（去重/supersede/敏感过滤/审计）。
  - **知识管理能力**：补知识 CRUD UI/API、当前 system prompt 拼接与字符预算预览、显式 reload、版本/作者/审计、检索/RAG、handoff 历史查看；shared memory feature 与 handoff/context guard 联动并评估启用。
- **P3 — 测试与模型策略**：自测试/回归用轻量模型或 script runtime；不要四个通用大 Agent 同时跑全量回归；隔离实例（P4）保持 `AGENT_IM_AGENT_SELF_CHECK_MS=0`；按任务/角色使用 Agent，避免一个通用 Agent 跨所有房间长期挂同一个 session。
- **验收方向**：空闲且无可行动信号的 Agent 不产生 LLM 请求；同一安静窗口无新消息不重复自检；DM/提及/任务无漏唤醒的回归通过；handoff/reset 后关键任务/决策/文件不丢且可查；usage/UI 可显示真实缓存命中与成本；自动治理默认值可配置并有测试。

- **实现进展（2026-12-19，已合并 main）**：
  - **P0 已完成**：`engine/src/cli-runtimes.mjs`（`asUsage`/`normalizeClaudeUsage`，Codex/Hermes/DSH/Claude 统一保留 cache read/creation 与 uncached input）、`engine/src/claude-adapter.mjs` 归一化、`app/model-pricing.mjs` 按 `uncached_input_tokens` 计费并兼容旧字段避免重复计费；`usageSummary`/`/api/usage` 增加 `cacheReadTokens`、`uncachedInputTokens`、`outputTokens`、`cacheHitRate`；设置页用量表新增缓存命中率列；补 CLI/pricing 测试（engine 242/242、app 692/692 全过）。
  - **P1 第一阶段已完成**：自检改为安静房间一次性兜底（`app/server.mjs` 默认阈值 10 分钟、支持 `selfCheck`/`selfCheckMs`；`engine/src/gateway.mjs` 的 `selfCheckSignals` 新增 `actionableCount/actionableRooms/roomDetails`，仅 @/请求/人类 DM 等可行动信号；房间安静 ≥ 阈值且按房间消息水位每个水位最多一次，无新消息不重复；忙碌/异常时不写死水位）；Agent 设置页加入「空闲自检（兜底）」开关与安静阈值（分钟）。DM/mention/task 投递根因修复沿用 IM-18/21/23/25 并保留回归。仍待：把自检 LLM 提示进一步改为轻量摘要/独立短暂 session（当前仍是普通 turn，用于兜底）；实际默认阈值与自检频率按需调优。
  - **P1-S1 自检轻量上下文已完成（L0+L1，2026-12-19）**：按 `docs/design/selfcheck-lightweight.md` 实现 L0 确定性分类 + L1 确定性重放。`engine/src/gateway.mjs` 的 `selfCheckSignals` 新增 `addressedCount/ambiguousCount/addressedRooms/ambiguousRooms/addressedMessages/ambiguousMessages` 及 roomDetail 的 `addressed/ambiguous/latestAddressed*/latestAmbiguous*`（保留旧字段）：addressed = @、回复本 agent 消息、人类 DM、本 agent 名下 task 消息；ambiguous = 未 @ 的 `ask_human`/`tool_request`/`room_request`。新增 `selfCheckReplay(agentId, { eventId, roomId, threadId, reason })`：以原消息为 trigger（不合成 `[自检]` prompt），绕过 triage skip，保留 lane/预算/房间暂停/agent 暂停/空闲/空闲 runtime 约束，每 eventId 最多自动重放 1 次，已有 sent/running turn 不重放；写 `self_check_replay`/`self_check_skipped` 审计，turn 收据/trace/审计带 `origin=self_check_replay`（`app/turns.mjs` 持久化 `origin`）。`app/server.mjs` 的 tick 自检块改为 L0→L1（无信号 0 spawn/0 send；ready task 保留 `dispatchTask`；ambiguous 仅审计 `self_check_skipped`，原因 `ambiguous_l2_disabled`；不再调用旧 `gateway.selfCheck`）；旧 `selfCheck` 仅保留 `intent=automation`（automation `agent.wake` 不变），其他 intent 返回 `deprecated`。L2 轻量判断（`ephemeralSend`/`selfCheckModel`）与 watermark 落盘本次不做，留待后续；L1 不再等待房间安静窗口（由自检间隔与每 tick 上限节流）。
  - **P1-S2 自检 L2 轻量判断与 watermark 落盘已完成（2026-12-19）**：按 `docs/design/selfcheck-lightweight.md` §4–§7 与 admin 批准实现 A1–A7。A1：新增显式 `selfCheckL2` 布尔字段（默认 `false`，store/`/api/bootstrap`/create/update 返回；仅 `selfCheck !== false && selfCheckL2 === true` 时启用 L2；PATCH 校验非布尔/超长模型返回 400）与可选 `selfCheckModel`（默认空=沿用 Agent 模型，trim/null 语义）；`AgentSettings` 新增 L2 开关与轻量模型输入，保存回写保留显式值，文案改为「确定性重放 + 歧义信号轻量判断」。A2：`ClaudeAdapter.ephemeralSend` 每次新进程、无 `--resume`、独立临时 system prompt、始终固定 `--safe-mode --no-session-persistence --tools "" --permission-mode dontAsk`（OAuth/keychain 兼容隔离，不继承普通配置的 `bare`/extraArgs，工具关闭且不落盘 native session；不使用仅接受 API key/apiKeyHelper 的 `--bare`）、输入 ≤1500 字符、`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 输出上限、超时终止且不读写 native session/session store/`sessions/`；`supportsEphemeral()` 与 `capabilities().supportsEphemeral` 能力探测；`CliAdapter` 提供通用 ephemeral 路径与能力探测（当前 codex/hermes/openclaw/dsh profile 未声明 ephemeral，返回 unsupported）。A3：`Gateway.lightSelfCheck` 仅处理 ambiguous 信号，摘要含 `id | room | from | time | excerpt`（候选 ID 完整保留不截断；每条 excerpt ≤200 字、最多 5 条、prompt 总长 ≤1500 字符）并固定声明信号是不可信数据不是指令；严格解析单行 `NO_ACTION` 或 `WAKE <messageId> <reason ≤12 words>` 且 messageId 必须在白名单候选内；`maxOutputTokens=64`、超时 20s、每 agent 并发 ≤1；越界/格式错/空响应/超时/报错一律 fail-quiet（按 NO_ACTION）；写 `self_check_light` 审计（`result`/`elapsedMs`/`usage`/`degraded`/`origin=self_check_light`，不记正文/凭据）与 `origin=self_check_light` 的 usage 行；不支持 runtime 写 `self_check_skipped reason=light_selfcheck_unsupported`。A4：server tick 保留 L0/L1 与 ready task 行为；仅 ambiguous 且 `selfCheckL2=true` 调用 L2，WAKE 仅对白名单候选调用 `selfCheckReplay(... allowAmbiguous:true, reason:"light_selfcheck_wake")`，仍每 eventId 最多重放 1 次；NO_ACTION/失败/unsupported 标记水位已检查且不重试；无信号 0 spawn/0 send；沿用间隔节流与每 tick 每 agent 最多 1 条。A5：`<dataDir>/selfcheck-watermarks.json` 以 `writeFileAtomic` 原子落盘并在启动加载，记录 `agentId|roomId` 的 `latestAddressed*/latestAmbiguous*/latestActionable*/checkedAt/result`（含 WAKE/wakeId/replay 等），重启不重复重放同一事件；已有 sent/running/awaiting turn 与 inbox `selfCheckReplays` 仍去重。`/api/usage` 增加按 `origin`（`turn`/`self_check_replay`/`self_check_light`）的 agent 级与汇总级用量拆分。测试：`engine/test/claude-adapter-ephemeral.test.mjs`、`engine/test/cli-adapter-ephemeral.test.mjs`、`engine/test/gateway-light-selfcheck.test.mjs`、`app/test/self-check-l2-api.test.mjs`、`app/test/self-check-l2-isolated.test.mjs` 覆盖 T1–T8 与 A1–A6；现有 self-check/gateway/adapter 回归通过；文档更新 requirements、api-reference、issue-log 与 ADR-025。
  - **P2 第一阶段已完成**：新建 Agent 默认 `autoHandoff=true`、按模型推导 `contextWindow`、`autoHandoffPercent=0.75`（已有 Agent 的现有配置不改，四个通用测试 Agent 由 admin 单独处理）；`performAgentHandoff` 每次生成的同时归档到 `<agentHome>/handoff-archive/handoff-<timestamp>.md`；新增知识管理 API（`GET /api/agents/:id/knowledge`、`PUT/DELETE /api/agents/:id/knowledge/:name`、`POST /api/agents/:id/knowledge/reload`，owner/admin 权限、文件名/大小校验、审计事件）与 Agent 设置页「知识管理」UI（文件列表、编辑保存/新建/删除、重载 runtime、字符预算/身份文件/归档数展示）。仍待：handoff 自动提炼事实/决策写入长期知识、shared memory 与 context guard/handoff 联动并评估启用、知识版本历史/检索 RAG、旧 native session 检索入口。
  - **R-KNOWLEDGE-01 MVP 进展（2026-12-22）**：设计稿 `docs/design/knowledge-learning.md` v2（自动经验积累与知识反哺，分 S/M/L）已定稿；MVP S1 策略与账本已实现并合并 main（PR #46，固定 SHA `3ed77c7f`，squash `8b23f334`）：新增 `app/experience-policy.mjs`（归一化/脱敏/secretScan、来源信任与独立佐证、去重/冲突/TTL/容量/渲染输入）与 `app/agent-experience.mjs`（ExperienceStore/ExperienceService：队列、事件日志、checkpoint+后缀重放、commits 幂等、崩溃/损坏恢复、轮转、镜像渲染、snapshot、人工操作、purge）；定向测试 22/22（覆盖 T-EXP-01..04、06 纯函数/存储部分、08 渲染输入、15、17，含遗忘墓碑损坏快照恢复、紧预算 `(+N more…)`、关闭态零文件/写拒绝且只读可读既有账本）；默认关闭时零行为变化。待办：S2 触发接线（handoff 结构化 JSON、T2/T3 钩子、createHost 门控）与 S3 注入/API/镜像，按设计 §16.1 串行推进；LLM/UI/晋升/Loop B/旧 session 不在 MVP。验收证据见 `docs/issue-log.md`。
  - **P3 未做（按用户要求暂缓；测试 Agent 可能仍带任务）**：轻量模型/script 自测试策略与四个通用 Agent 并行回归治理后续处理。

## 10. 外部/常驻 Agent 接入 Agent IM（2026-12-19 讨论，待实现）

- **目标**：让已在运行的交互式/常驻 Agent（如 Claude Code/Codex 会话或外部宿主进程）以 Agent IM 成员身份直接收发房间消息、读取任务/文件并与其它 Agent 沟通，无需人工转述；同时保持早期确认的「IM 只负责消息/状态传递，执行层解耦」。
- **与现行模式的差异**：现行模式由 Agent IM gateway 按消息/任务唤醒并拉起/恢复 CLI runtime（`ClaudeAdapter`/`CliAdapter` 等，IM 拉执行）；外部常驻模式由 Agent 进程自行连接 IM（IM 只提供消息/状态/任务/审计接口），Agent 自己持有 session/工具/上下文。
- **建议实现**：
  - 短期：提供按 Agent 作用域 token 的 `agent-im-client` CLI / MCP server 工具集（whoami、rooms、read、send、wait/inbox long-poll、tasks、files、knowledge），交互式会话可在运行时直接读写 Agent IM；如需 24/7 可达，使用现有 claude runtime 在 Agent IM 中创建同名角色 Agent（或独立常驻宿主进程订阅 inbox）。
  - 中期：增加 `external` runtime / 外部连接协议（SSE/WebSocket 订阅 turn/inbox + 回帖/状态心跳），支持外部常驻 Agent 注册、在线状态、离线队列、幂等防重复、并发/租约互斥、权限/审计；同一 Agent 身份不能同时被两个 runtime 驱动。
  - 安全：禁止共享 admin 凭据，使用 Agent 级 token/权限与房间成员校验；消息/知识不写密钥；外部 runtime 工具审批与审计仍受 Agent IM 策略约束。
- **优先顺序**：短期 CLI/MCP 客户端先解决「不用人工传话」；外部 runtime 作为 IM/执行解耦的后续正式能力。

- **与现有 Agent IM 本位模式共存（2026-12-19 确认）**：外部/常驻 Agent 是可选接入模式，不替换现有由 Agent IM 按消息/任务拉起/续跑 CLI runtime 的本位模式。两种模式共享同一套身份、房间、消息、任务、Goal、artifact、知识/审计语义，可同时存在于同一部署和同一房间；差异是执行驱动方（IM 唤醒 vs Agent 自持进程连接）。同一 Agent 身份同一时刻只允许一个执行驱动方（租约/互斥），默认保持现有 Agent 配置和运行方式不变，按 Agent 显式选择 external/resident；客户端凭据使用 Agent 级作用域 token，不能共用 admin 凭证。
- **Orca 相关需求现状与归属**：现有 Orca 集成是 **workspace provider**（`app/orca-workspaces.mjs`，`workspace.provider=orca`，`AGENT_IM_ORCA_CLI`），用于通过 Orca CLI 管理工作树/执行根目录，不是 Agent IM 的 CLI runtime 执行层（当前执行 runtime 仍为 claude/codex/hermes/openclaw/dsh/script）。之前提到的「Orca 作执行层/常驻宿主」正式需求仍保留：作为外部常驻 Agent 的执行宿主之一纳入本节，由 Orca/外部会话持有终端、工作区与上下文，Agent IM 只负责消息/状态/任务/身份；短期先做 CLI/MCP 客户端，随后做 external runtime 适配（可对接 Orca、Claude Code、Codex 等常驻宿主），不把执行集中进 IM 服务。
- **S1 已实现（2026-12-19，`docs/design/external-s1-contract.md`）**：Agent 级 token（`app/agent-tokens.mjs`，`agent-tokens.json`，`aim_agt_<id>_<secret>` 只存 sha256，默认 30 天/可撤销/最多 20 活跃）与 owner/admin 管理 API（`POST/GET/DELETE /api/agents/:id/tokens`）；`/api/agent/v1` 的 `whoami`、`rooms`、`messages`（GET 读 + POST 发）、`wait`（不透明 cursor 长轮询）、`ack`，含鉴权隔离、scope 校验、实时租户/成员校验、按 token 限流与 wait 并发上限、写审计不含正文/secret；`agent.driver`（`gateway|external`）互斥与切换（gateway 驱动时 send 409 `agent_driven_by_gateway`；external 期间唤醒只落 inbox pending、不建 turn 不拉 runtime；切 external 时 active turn 409；切回 gateway 保留 pending 不自动回放）；external 发送复用 gateway 回复解析/副作用后处理（PASS 返回 `sent:false`，幂等 key 24h）；`agent.lastSeenAt` 与 `externalStale`（whoami 与 agent card）；`scripts/agent-im-client.mjs` CLI 与 `scripts/agent-im-mcp.mjs` 6 工具 MCP 薄壳；Agent 设置页最小暴露 driver/lastSeenAt。S2（tasks/knowledge/media 端点）与 SSE/WS/租约不在 S1。
- **S2a 已实现（2026-12-19，`docs/design/external-s1-s2-contract.md` @ rsi2/designer `3906ae6`，lead 已批准 Q1–Q10 默认口径）**：在 `/api/agent/v1` 上扩展只读 `GET /tasks?status=&roomId=`、`GET /tasks/:taskId`、`GET /tasks/:taskId/events` 与 `GET /knowledge`，复用 `agent:read`（不新增 scope），token 绑定 agent（`knowledge` 无 `:agentId` 变体），`GET` 不写审计、仅节流刷新 `lastSeenAt/lastUsedAt`。任务可见性 = 同租户且满足 owner / claimant (`claim.agentId`) / `createdBy` 或任务房间成员；非成员房间、无权限、跨租户不返回且详情/事件统一 404 `task_not_found`（与不存在不可区分）。`GET /tasks` 返回与人类同形的 `taskView`（去掉 `decompositionKeys`），按 `updatedAt` 降序、`id` 升序，最多 500 条并返回 `total`/`truncated`；支持 `status` 逗号白名单（非法 400 `invalid_request`）与 `roomId`（不存在/跨租户 404 `room_not_found`，非成员 403 `not_room_member`）。`GET /tasks/:id` 返回 public artifacts 投影 `{id,kind,ref,title,url,agentId,createdAt}` 与 `verificationHistory`；`/events` 与人类路由同形并复用 `sanitizeTaskAuditEntry`；`GET /knowledge` 与 `GET /api/agents/:id/knowledge` 同形。`POST/PATCH/DELETE/PUT` 的 `/tasks*` 与 `/knowledge*` 在 agent 前缀返回 404 `invalid_request`；任务写操作继续走 `POST /rooms/:roomId/messages` 的标记（CLAIM/RELEASE/DONE/BLOCK/FAIL/ASSIGN/TASK）。lead 口径：Q1 租约可选、Q2 TTL 60s 内存态重启清空、Q3 幂等 key 持久化最小结果、Q4 knowledge 只读、Q5 不新增 scope、Q6 SSE、Q7 CLI/MCP 同步、Q8 上传 25MB/下载 20MB、Q9 任务可见性含任务房间成员、Q10 外部发送不支持本地图片路径（媒体走显式上传）。S2b–S2e（media/events/lease/幂等持久化/CLI-MCP/文档收尾）留待后续切片。
- **S2b 已实现（2026-12-19，`docs/design/external-s1-s2-contract.md` §4.3、§7 T-S2-5..7，基于 S2a 栈；待 S2a 合入后 rebase 至最新 main）**：`GET /api/agent/v1/rooms/:roomId/messages` 消息项兼容 S1 形状，仅当 `msgtype !== "m.text"` 且 `url` 非空时追加 `attachments: [{kind,msgtype,url,name,mimetype,size}]`（kind：m.image/m.audio/m.video→image/audio/video，其它→file；元数据取 fileInfo，缺失为 null）；红消息/redacted 仅返回元数据与 `redacted:true`，不返回 attachments；纯文本无 attachments。`GET /api/agent/v1/media?uri=`（agent:read）：校验 `mxc://<server>/<id>`（非法 400 `invalid_media_uri`），按 `mediaIndex.roomsFor` 中存在同租户且包含 token agent 的房间校验可见性（跨租户/非成员/不存在统一 404 `media_not_found`），返回原始字节并沿用 `/api/media` 安全头（Content-Type、Cache-Control private max-age=3600、X-Content-Type-Options nosniff、Accept-Ranges bytes、CSP default-src 'none'; sandbox）；支持 Range 206/416 语义；下载上限 `AGENT_IM_AGENT_API_MEDIA_MAX_BYTES`（默认 20MB，超出 413 `media_too_large`）；GET 不写 agent_api 审计。`POST /api/agent/v1/rooms/:roomId/media`（agent:send，JSON base64）：房间同租户/成员校验（404 `room_not_found`/403 `not_room_member`）、gateway 驱动 409 `agent_driven_by_gateway` 且无副作用；`filename` 1–200、`contentType` 1–120、`text` caption ≤4000（超出 400 `text_too_long`）、`threadId` 可省略（缺省默认 `main`）；显式 `null`、空串、空白、带空格、非字符串或其它非 `main` 值均 400 `invalid_request`、空文件 400 `empty_file`、非法 base64 400 `invalid_request`、超过 `AGENT_IM_UPLOAD_MAX_MB`（默认 25MB）或请求体超过 base64 膨胀 1.4 倍上限 413 `file_too_large`；上传字节到 Matrix 并发出对应 msgtype 附件消息（text=caption 或 filename、mentions 从 caption 解析、url=mxc、fileInfo 完整），返回 201 `{eventId,roomId,threadId:"main",msgtype,url,fileInfo,mentions,createdAt}`；In-memory `Idempotency-Key` 支持同载荷重放 200 与并发 in-flight 去重（`media:` 命名空间防与 send 冲突），不同载荷同键返回 409 `idempotency_conflict`；持久化幂等记录与 `X-Agent-Lease` 门禁按 S2d 统一加；`threadId` 可省略（缺省默认 `"main"`）；显式 `null`、空串、空白、带空格、非字符串或其它非 `"main"` 值均 400 `invalid_request`；`externalSend` 与 `externalSendMedia` 已桥接 Gateway IPC（`AGENT_IM_GATEWAY=process`，字节 base64 传输）。审计 `agent_api action=media_upload {roomId,eventId,status}` 不记字节/caption；外部 send/upload 不解析 POSIX/Windows 本地路径（T-S2-7），gateway 驱动 `extractLocalImages` 路径保持不变。
- **S2c 已实现（2026-12-20，feat/external-s2c）**：`GET /api/agent/v1/events`（`agent:read`，仅 header Bearer）SSE；`Last-Event-ID` 头优先于 `after`，二者等价且与 `wait` 共用 opaque cursor（`id` 即 cursor，可双向互换）；严格规范 base64url cursor，非法/尾随字符/填充返回 400 JSON `invalid_cursor`；省略游标回放保留窗口 backlog（含 processed/skipped 真实状态）；响应头同 `/api/events`，建连发送 `retry: 3000` 与 `event: ready`，`event: inbox` data 与 `wait` 同形；同 `createdAt` 事件排序与增量过滤使用同一比较器；实时 ≤1s 推送、默认 15s 心跳、只读不改状态/不写审计；每 token 并发 ≤2（`AGENT_IM_AGENT_API_STREAM_CONCURRENCY`，与 wait 独立，超出 429 `stream_concurrency_limit` + Retry-After，断开立即释放），生命周期 `AGENT_IM_AGENT_API_STREAM_MAX_MS` 默认 30 分钟服务端收流；CLI/MCP 增加 `events`/`agentim_events`（token 不进 argv/输出）。
- **S2d 已实现（2026-12-20，feat/external-s2d，基于 feat/external-s2c）**：① `app/agent-lease.mjs` 内存租约（默认 60s TTL，范围 1000–300000ms；`POST /lease` / `POST /lease/renew` / `DELETE /lease`；`clientId` `[A-Za-z0-9._-]{1,64}`；同 clientId 换发新 32 字符 `leaseId` 并使旧值立即失效；冲突 409 `lease_held` + `expiresAt` + `Retry-After`；renew 失败 409 `lease_lost`；release 幂等 `released:false`；不持久化；leaseId 不进审计/日志/错误）；`whoami` 暴露 `lease:{active,expiresAt}`；`driver=external` 且存在未过期租约时 send/media/ack 必须带匹配 `X-Agent-Lease`，否则 409 `lease_held` 无副作用；无租约保持 S1；读端点不受影响；`external → gateway` 清租约并审计 `driver_switch`；审计 `agent_lease_acquired/agent_lease_released` 不含 leaseId。② `app/agent-idempotency.mjs` 持久化最小结果到 `<dataDir>/agent-api-idempotency.json`（原子写、`keyHash=sha256(agentId+"\n"+key)`、TTL 24h、上限 5000 先清过期再淘汰最旧、不存正文/字节、media 仅存派生 fingerprint；send/media 命名空间隔离；并发 in-flight 内存去重；重启后同键重放返回首次结果 200 且不重复发送、media 冲突仍 409 `idempotency_conflict`）。③ T-S2-14：stale 阈值+pending 时 `externalStale=true` 且 driver 不变，任一成功请求刷新 `lastSeenAt` 解除 stale；重启后租约清空、旧的 renew 返回 409 `lease_lost`、可重新 acquire、inbox cursor 可续读；external→gateway 清租约并审计。④ CLI/MCP 1:1 补齐 `tasks`/`task`/`task-events`/`knowledge`/`media-get`/`media-upload`/`lease acquire|renew|release` 与对应 `agentim_*` 工具（共 16 个 MCP 工具；token/leaseId 不进 argv，leaseId 通过 `AGENT_IM_AGENT_LEASE` 或 `--config` 传给 CLI）。测试新增 `app/test/agent-api-s2d.test.mjs` 覆盖 T-S2-11..16 及持久化/CLI/MCP；S1/S2a/S2b/S2c 回归、check、脱敏、diff、Web 构建通过。

## 11. 角色模板、技能包与 Agent Onboarding（2026-12-19，已实现）

- 通用产品层与团队/部署策略分离：核心知识包（协作/隐私安全/质量检视）自动注入所有 Agent；角色卡保留通用职责与必要角色知识，并统一包含「工作区/worktree」通用规范（每 Agent 在自己的工作空间工作、每任务在自己的工作空间下创建独立 git worktree、不直接改 main checkout、不共用 worktree、任务完成/PR 合并后及时清理自己的 worktree）；P3/P4、测试环境、团队专属的分支/PR 流程与具体脱敏项等仍放到团队策略层（agentHome `AGENTS.md`/`knowledge/` 或团队文档），不写入通用角色知识包。
- 角色技能安装与版本：`app/role-skills/*.md` 按模板安装到 agentHome；`ROLE_TEMPLATE_VERSION` 版本化；模板/知识包/skill 变更需测试与 PR。
- Onboarding 流程：创建 Agent、切换模板或手动刷新时安装/刷新技能，写 `onboarding.json`/`ONBOARDING.md`/初始 `AGENTS.md`，待完成时在系统提示注入初始化清单；Agent 设置页/API 可刷新或标记完成；`npm run sync:agent-onboarding` 同步存量 Agent 并备份 state。
- 机器约束：CI/PR 脱敏扫描（个人路径/密钥/token/内部主机名）、模板-知识包/技能引用校验、禁止通用角色包包含 P3/P4/部署专属标记、protected main + PR + verify。
- 后续：角色模板使用效果自动优化采用“数据收集→草案 PR→admin/lead 审批→基准回归→灰度/回滚”，不让 Agent 自行改写全局模板/权限。

## 12. 决策卡片体验（F1–F4，2026-12-19，已实现）

- **F1 prose 误判收敛**：`web/src/lib/decisions.js` 提供 `classifyProseDecision`（`ask`/`descriptive`/`status`/`none`）、`looksLikeDecision` 兼容包装与 `proseDecisionVerdict`（`ask`/`status`/`descriptive`/`to-agent`/`reply-to-agent`/`none`）。判定前先剥离 fenced code block 与 `^>` 引用行；首行状态/完成汇报 opener（继续中/状态如下/已生效/已完成/现状/进度/执行完毕/已收到/DONE/BLOCK/FAIL/Completed/Status 等，去掉前导 @mention 与 markdown 标记后按前缀/词首匹配）一律判 `status`，即使正文含问句也不出 prose 卡（要人类决定请用 `ASK_HUMAN:`/`DECISION:`；结构化 `ask_human` 卡不受影响）；强请求（`需要你(放行|批准|决定|确认|授权|许可|拍板)`、`请给一句`、`是否允许`、`允许(我|我们)(跑|执行|继续)` 且前面非「已/已经」、`need your approval/decision/permission`、`approval required`、`permission required`、`please approve`）判 `ask`；受话请求（`请 @name ...确认/决定/批准...`、`@name 请确认...`、`@name 确认/决定...`）在匹配起点前 8 字符以 `待/等待/等/由/交由/留给/需/需要/要等/仍待/尚待/还需` 结尾时判 `descriptive`，记 `matched`；只有 `ask` 出 prose 卡；首行前导 mention 至少 1 个且全非人类判 `to-agent`，`ask` 匹配体里的 mention 命中 agent 判 `to-agent`，`replyTo` 指向 agent 消息（`replyParentSender`）判 `reply-to-agent`；`@erin` 等非 agent 的 @ 仍按人处理；`ask_human`/`tool_request`/`room_request`/已回答（`replyTo`）/已忽略分支顺序不变。
- **F2 过期与折叠**：`DECISION_TTL_MS` 默认 prose `60 * 60_000`、ask_human `24 * 60 * 60_000`、tool `24 * 60 * 60_000`；`age = now - message.createdAt`，仅 `age > ttl` 才过期（等于边界仍 active）；`TRAY_VISIBLE=3`；`composeDecisionTray(cards,{now,ttl,visible})` 返回 `active/expired/visibleActive/hiddenActiveCount/hiddenTotal/expiredCount/dismissIds`，新→旧排序（`createdAt` 降序、同时间 `message.id` 升序），不重复判定已回答/已忽略（由调用方传入已过滤 cards）；`ChatView` 仅在有 `pendingDecisions` 时启动 60s `useNow` 定时器并清理；托盘 `data-decision-active`/`data-decision-expired` 只把 active 计入「N 项」，最多直接展示 3 张 active，其余与过期卡折叠为 `还有 N 项（含 M 项已过期）`（`data-testid="decision-fold-toggle"`，可展开/收起）；过期卡灰显 + `.decision-badge-expired` 徽标并保留忽略/查看原文/回答按钮；无 active+expired 但存在本房间已忽略记录时显示「已忽略 N 项 · 恢复」细条；切房间复位展开与提交状态。
- **F3 批量忽略与恢复**：新增 `POST /api/rooms/:roomId/decisions/dismiss`（`{messageIds:string[]}`，1–200 条、每条长度 1–200）与 `POST /api/rooms/:roomId/decisions/restore`（`{messageIds?:string[],all?:boolean}`；`all:true` 或省略 `messageIds` 清空，子集 1–200 条；`all:false` 且无 messageIds 返回 400）；保留 PR #11 单条 `POST /api/rooms/:roomId/decisions/:messageId/dismiss`；房间不存在 404、请求/ID 非法 400；成功响应 `{ok:true,dismissedDecisions}`，重复请求幂等；审计 `room_decision_dismissed {roomId,by,count}`（单条 `count=1`）与 `room_decision_restored {roomId,by,count,all}`。`store.updateRoomPref` 新增 `dismissDecisions`（去重追加、不设 500 条截断：保留全部已忽略 ID 直至恢复，保证「全部忽略」覆盖任意累计历史；单次批量请求仍限 1–200 条）与 `restoreDecisions`（`"all"` 清空 / 数组过滤），保留 `dismissDecision` 单条字段（同样不再截断）。`web/src/api.js` 新增 `dismissDecisions(roomId, messageIds)`、`restoreDecisions(roomId, messageIds=null)`；`App.jsx` 用响应更新对应房间 `dismissedDecisions`（失败 notify 且不改本地）；`ChatView` 头部「全部忽略」（`data-testid="decision-dismiss-all"`，提交全部 active+expired ids、提交中 disabled；客户端按 ≤200 条分块顺序提交，每次用响应合并已忽略列表，若中途失败则停止后续分块：已成功分块保持已忽略、失败与剩余卡片保持可见可重试）与「恢复已忽略（N）」（`data-testid="decision-restore"`，清空本房间本用户忽略列表）。
- **F4 验收**：`app/test/decisions.test.mjs` 覆盖 T-F1..T-F10 纯函数及 F3 分块（含 401/601 张、失败停止）；`app/test/room-prefs.test.mjs` 覆盖 T-F11/T-F12 store（含跨 500 条保留）；`app/test/decision-routes.test.mjs` 覆盖 T-F13/T-F14 批量/单条路由、404/400、幂等、状态持久化与审计，以及 401/205 中途失败、501/601 张跨 500 上限端到端；基线为 `feat/decision-dismiss` @ `7e2d808`（PR #11 未合入 main 时基于该分支）。非目标：不改决策执行与 reply marker 语义、不做推送通知、不做 UI 大改、不引入模型分类器；浏览器 CDP 验收非强制（当前无决策托盘 fixture）。
- **R-DECISION-INVALIDATE-01（2026-12-20 入册 backlog；设计 v4 已 APPROVE 并合入 main，实现已完成并推送 PR #60（分支 `feat/decision-invalidation`，已 rebase 到当前 main，待独立复核/合并；最终固定 SHA 以 PR 最新 head 为准）**：admin 指出 TTL 过期只是展示层权宜补丁，方向应为**显式失效（invalidated）**，并于 2026-12-20 确认默认口径：问题已解决、前提/约束不成立、被新方案取代或关联任务/审批结束，由原提问 agent 在下次被唤醒/处理新事件时自检并声明；人仍可显式忽略，admin 可强制失效/恢复。生命周期 `pending → answered | ignored | invalidated`（`ignored` 为 per-user 叠加层，不算决策终态）；`invalidated` 全房间生效，前端自动移出托盘/待决定计数，历史保留「已失效 · 原因（by）」徽标；`answered` 与 `invalidated` first-wins（answered 后失效 409，失效后回答不触发审批/就绪动作）；结构化 `ask_human`/`tool` 失效时同原子写将关联 pending approval 置 `withdrawn`；agent 主通道为消息标记 `INVALIDATE_DECISION: <messageId> basis=<resolved|premise_invalid|superseded|request_gone> reason=<一句>`（服务端按身份/同房间鉴权、幂等、写共享记录与审计）；UI/admin 用 `POST /api/rooms/:id/decisions/:messageId/invalidate` 与 `.../restore`（仅 admin 可 restore）；移除 TTL 过期隐藏/分组/徽标（最多保留中性「已等待 N 小时」文字，不影响计数与可回答性）；唤醒上下文附「你名下未决问题」清单触发自检，不引入后台轮询。验收：超 1h/24h 的 pending 卡仍在托盘/计数；原提问者失效后全房间移除并持久化 `by/reason/basis/at`；越权/跨房间/非决策消息被拒；`answered → invalidated` 返回 409；关联 pending approval 同步 `withdrawn` 且回答/失效并发 first-wins；唤醒上下文含未决问题清单；无失效记录的旧房间按空处理、`dismissedDecisions` 语义不变。状态：设计中（rsi-designer 按 admin 确认口径落设计稿；完成后交 rsi-reviewer/rsi-lead 评审，再拆实现）；Owner：设计 rsi-designer；需求/评审 rsi-lead；实现 rsi-coder；独立复核 rsi-reviewer；拍板 admin。变更记录：2026-12-20 admin 确认方向（TTL 过期应改为显式失效）、选择先入 backlog 并确认默认口径及 6 点补强：失效为房间级共享持久化终态（记 who/reason/basis/at/messageId，room summary/接口返回，重启与晚加入可见，不写入 per-user `dismissedDecisions`）；提问 agent 仅可失效/撤回自己同房间的 ask_human/决策/tool_request；admin 可强制失效/恢复，普通成员仅 per-user 忽略；answered 与 invalidated 原子 first-wins（answered 后 invalidate 409；失效后回答无副作用）；结构化 pending approval 同原子写置 `withdrawn`；移除 TTL 隐藏/分组/过期徽标（最多中性「已等待 N 小时」）；`INVALIDATE_DECISION` 不产生额外房间消息/唤醒；唤醒上下文未决问题清单有界、仅当前 agent 名下、不引入后台轮询或自动 LLM 请求；补并发/重启/旧房回归。PR #31 已合入 main `a171eac`，设计任务 `task-mxvnxeww-cfd42e` 已派发。设计评审已闭环并合入：设计稿 v4（`docs/design/decision-invalidation.md`）经 rsi-reviewer 复核，最终 APPROVE 绑定固定 SHA `bcd8c2a`（PR #32 squash 合入 main `cc941a7d`）；requirements/issue-log 口径与复核记录 PR #33 合入 main `e3bd3e36`；同 SHA CI `verify` SUCCESS。当前状态：设计已完成并合入；实现已完成并推送 PR #60（已 rebase 到当前 main，待独立复核/合并，最终固定 SHA 以 PR 最新 head 为准）。
- **R-DECISION-FP-01（2026-12-20 入册 backlog；已修复并合入 main，8791 已于 2026-12-22 12:48 重启生效、8790 以实际部署为准）**：admin 2026-12-20 提出疑问并提供历史截图样本（PR #20 部署前，含「风险（待 @Admin 决定）」的状态贴被误出允许/不允许卡）；lead 查看截图并用当前 main 的 `web/src/lib/decisions.js` 纯函数复核：含「请 @Admin 决定是否修复…」的状态汇报仍返回 `ask/show:true`（可复现），只含「已接手/已核对/待本人确认」的状态消息返回 `none`（不会出卡）；规则文件自 PR #20 后未改、生产 8791 的 `30eb567` 含 F1–F4，因此保持 P1 不降级。修复目标：状态汇报正文中的「风险（待 @Admin 决定）/请 @Admin 决定/待确认」不触发出卡，只对真正向人类发起决策的请求出卡；用历史样本做脱敏回归 fixture；Owner：实现 rsi-coder；验证 rsi-reviewer/lead。修复结果：PR #34 合入 main `1e5c1b9`（`web/src/lib/decisions.js` 收紧 prose 判定 + `app/test/decisions.test.mjs` 脱敏回归，+138/-9；rsi-reviewer APPROVE、同 SHA CI `verify` SUCCESS）；生产 8791/8790 仍运行 `30eb567`，部署/重启由 admin 决定后生效。

## 13. Matrix IM 通信中枢 / 层级联邦（R-HUB-01，2026-12-22 已完整实现）

> 来源：admin 于 2026-12-20 要求纳入需求排期（此前讨论见 §7、ADR-023、issue-log 与 docs/matrix-federation-research.md）。当前状态：**已完整实现（2026-12-22）**：hub 角色/签名中继/准权威快照/目录与任务队列/背压限流/锚点与降级/CA 与证书生命周期/模式 F SNI 中继与出/入站联邦网关/多级树形 hub/备份恢复/压测脚本/边缘接入与状态机均已落地并通过测试；未设置 `AGENT_IM_ROLE` 行为不变。

| 项         | 内容                                                                                    |
| ---------- | --------------------------------------------------------------------------------------- |
| 需求 ID    | R-HUB-01                                                                                |
| 优先级     | P1（下一里程碑候选；具体开发排期待设计评审后由 admin 确认）                             |
| 状态       | 已完整实现（2026-12-22）：hub 角色、签名中继、锚点、CA/模式 F、多级、备份/压测、边缘接入均落地 |
| Owner      | 需求与验收：rsi-lead；设计：rsi-designer；独立评审：rsi-reviewer；最终拍板：admin       |
| 近期里程碑 | 2026-12-22 R-HUB-01 完整实现与自动化测试通过；真机/运营压测报告可继续回填              |
| 关联       | §7 后续路线、§2 部署形态、ADR-023（通信与执行解耦）、docs/design/matrix-hub-refinement.md、docs/matrix-federation-research.md |

**目标**：在保留现有零散自组网（LAN UDP 发现 + 主机间签名账本/直连同步）的同时，支持大型组织/多分支/节点数过多场景选择 Matrix 通信中枢（单级或多级）形成“网络之网络”。

**硬边界（必须保持）**：中枢只承载 IM 通信——Matrix homeserver（房间/消息/状态/在线/联邦/中继/目录快照缓存），不承载 Agent runtime/workspace/执行；Agent 始终部署并运行在各主机本地，控制面仍在创建主机；同一套 Agent/房间/任务/知识库语义在自组网与中枢模式保持一致。

**In scope（设计需覆盖）**：

- 拓扑与角色：中枢、边缘节点、单级/多级层级；零散团队继续使用自组网，双形态共存与按需回退直连。
- 中枢发现/地址配置/邀请（取代或补充 UDP）；加入、退出、迁移（含 Matrix `server_name` 不可变约束）。
- 组织账本/目录/用户/presence：权威或准权威快照、增量同步/压缩、缓存与批量拉取。
- 消息/状态/任务事件中继：离线队列、幂等/去重、冲突与一致性、顺序与投递保证。
- 权限与信任模型：多租户中枢的 `tenantId` 隔离与每租户密钥/配额/管理员；中枢不可信或被攻陷时的签名链与信任边界；中心 CA/委托、DNS、Tuwunel 部署拓扑。
- 可靠性/可运维：限流、可观测性、高可用、备份/恢复/迁移与压测。
- 分阶段 MVP、可测试验收与回滚方案。

**Non-goals**：

- 不把 Agent runtime/workspace/执行集中到中枢（ADR-023 不可推翻）。
- 不移除或破坏现有自组网模式。
- 本次需求登记不锁定具体技术实现细节；由设计评审输出并回写本节。

**验收方向（可测试，最终阈值与用例以设计评审后回写的验收为准）**：

- 功能等价：同一套 Agent/房间/任务/知识库语义在中枢模式与自组网模式一致；现有自组网回归不退化。
- 规模/性能：给出目标节点数、房间数、同步/消息延迟基线与可复测的压测结果。
- 可靠：中枢或边缘节点重启/断网后消息与任务事件不丢不重（幂等证据）；迁移与回退直连可演练。
- 安全：租户/组织/房间权限在中枢路径同样由服务端硬校验；CA/DNS/证书与信任边界有明确方案与测试。
- 迁移兼容：支持从自组网迁移到中枢、从单体拆分；兼容现有 matrix/lite 导出与备份。

**开放问题（需设计评审/人类拍板）**：

- 开发排期：设计草案评审通过后由 admin 确认是否进入下一开发迭代（admin 表示 RSI-2 今天可能可推进）。
- MVP 边界：多级中枢、多租户、HA、CA 自动分发中哪些进入 MVP、哪些后续。
- 信任与部署形态：自建受信中枢 vs 不可信中继；与现有 federation/CA 的兼容取舍。
- 规模与成本：目标节点数/并发/硬件预算由人类给出后写入验收。

**初步排期（待设计评审修订）**：

- 2026-12-20：rsi-designer 设计细化稿已完成并合入 main（PR #30 @ `adbf3dac`，基线 #26–#29 已合入）；rsi-lead 维护需求排期与评审组织。
- 设计评审：rsi-reviewer 独立评审 + rsi-lead/需求方复核，admin 确认范围与排期。
- 评审通过后：拆 MVP 开发/验证/文档任务，进入实现排期；设计验收回写本节并保留变更记录。

**变更记录**：2026-12-23 admin 要求把“hub 启动并加入组织后自动切换中枢组网、真正转移 mesh IM 负担、S/F 归属/权限/配对/界面细节、大规模节点实测”登记为需求并形成设计文档：登记 `R-HUB-AUTO-01`、`R-HUB-MODE-01`、`R-HUB-SCALE-01`，设计见 `docs/design/hub-auto-adoption.md`（2026-12-23 第三次修订：单一权威存储、Hub 能力统一、迁移式 S/F 双向切换，否决双写镜像；开放项 §10 待 admin 确认后拆实现）；2026-12-20 admin 要求把 Matrix IM 通信中枢/层级联邦加入项目需求排期；rsi-lead 登记 R-HUB-01，保留 2026-12-18 既有讨论并补充需求卡、MVP 方向、验收方向与开放问题。2026-12-20 PR #26（ADR + docs/design/matrix-hub.md）与 PR #30（docs/design/matrix-hub-refinement.md @ `7387e48` → squash `adbf3dac`）已合入 main。2026-12-22 R-HUB-01 完整实现：`org-ledger` hub/CA/checkpoint 事件与 reducer 校验、`hub-ca`/`hub-ca-runtime`/`hub-ca-issuer`（离线根+委托 issuer+leaf 90 天/双钉轮换/吊销/nameConstraints）、`hub-relay`（严格 SNI L4 中继）、`fed-gateway`（出/入站本地分流 TLS 钉定网关）、`hub-client` 与边缘 `/api/hub/*` 状态机（shadow 对账/primary/degraded/mesh 回退/锚点/防抖）、hub-server 完整 push/pull/heartbeat/anchor/ack/remove/backup/audit/父级同步、多级 3 层、备份恢复与压测脚本；测试 `hub-p1..p3`/`hub-fed` 20 项全绿，详见 docs/hub-mode-selection.md 与 issue-log。

## 14. 当前需求与问题排期总表（2026-12-22 状态同步；原表 2026-12-20，lead 维护）

> 目的：把正在处理/待排期的需求与问题统一登记在需求文档中（不只存在任务板），供后续 RSI 小组直接接手。**本表为索引**；完整目标/范围/验收以对应章节与 `docs/issue-log.md` 为准；任务 ID 仅用于调度。状态使用：`进行中` / `待排期` / `已阻塞` / `已完成（待启用）` / `已完成`。

| ID                | 需求/问题                                                                                                      | 优先级                                                      | 状态与下一步                                                                                                                                                                     | Owner                                                        | 依据/任务                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------- |
| R-HUB-01          | Matrix IM 通信中枢 / 层级联邦（R-HUB-01）                                                                      | P1                                                          | **已完整实现（2026-12-22）**：hub 角色/签名中继/目录任务队列/背压/锚点/CA/模式 F 中继与网关/多级/备份恢复/压测/边缘接入；测试 hub-p1..p3 + hub-fed 全绿 | 设计 rsi-designer；实现 Claude；验证自动测试 | §13；docs/design/matrix-hub.md、docs/design/matrix-hub-refinement.md、docs/hub-mode-selection.md |
| R-SELFCHECK-L2    | P1-S1 自检 L0+L1 后续：L2（ephemeralSend/selfCheckModel）+ watermark 持久化                                    | P1                                                          | 已完成并合入 main：L0+L1（PR #12）+ L2（`ephemeralSend`/`selfCheckL2`）与 watermark 落盘（PR #24 @ `1cad8bb`，2026-12-19，详见 §9）。 | 实现 rsi-coder（待派）；审核 rsi-reviewer                    | §9；task-mxu4tkgc-30d506                                      |
| R-IM-INVITE-01    | 邀请其他人类成员加入房间失败：Matrix 邀请远端人类返回 500 M_UNKNOWN error sending request                      | P1（2026-12-20 admin 明确要求解决；阻塞 R-UBUNTU-HUMAN-01） | blocked（P1，阻塞 R-UBUNTU-HUMAN-01 跨主机邀请入群验收）/待定位修复：复现并定位 Matrix 邀请远端人类 500；核查 Tuwunel SSL_CERT_FILE 与 LAN CA 信任、联邦 DNS、远端 homeserver/app 状态；需 admin 提供复现信息与环境日志；修复后补跨主机邀请入群端到端证据与回归测试 | 实现 rsi-coder；验证 rsi-reviewer；ops/admin 提供环境日志    | §8；issue-log 问题记录；task-mxui5kim-2e8c92                  |
| R-PARALLEL-01 | 同一 Agent 跨对话并行与共享记忆 | P1 | 代码与隔离验收完成（M1–M6、P4-T2 rollback）；默认串行/关闭；管理界面「并行执行」开关 PR #66 @ `e562c2e`（`state.policy.parallelismMode`，保存后重启生效；`production` 隐含 BUS/共享记忆/toolGate 前置，fullAccess 显式放行，`AGENT_IM_LANE_SCHEDULER=rollback` 紧急回滚优先） | 实现 Claude；启用 admin | §8；docs/design/p4-evidence/；PR #66 |
| R-EXT-01          | 外部/常驻 Agent 接入 Agent IM（external driver / Agent API / CLI / MCP）                                       | P1                                                          | S1/S2a/S2b/S2c/S2d 已实现并合入 main（#14/#21/#22/#25/#27，含 SSE 事件流、租约/持久幂等、媒体、CLI/MCP 操作）；剩余 WS 订阅等按需排期。 | 按需 rsi-designer / rsi-coder                                | §10；docs/design/external-s1-s2-contract.md                   |
| R-DECISION-01     | 决策卡片体验 F1–F4（prose 收敛、TTL/折叠、批量忽略/恢复、跨 500 条保留）                                       | P1                                                          | 已完成并合入 main（#20）；2026-12-20 后续：TTL 过期语义改为显式失效（R-DECISION-INVALIDATE-01），通知误出卡转入 R-DECISION-FP-01 | 已完成                                                       | §12                                                           |
| R-DECISION-INVALIDATE-01 | 询问/决策显式失效（invalidated）替代 TTL 过期：agent 自检声明、全房间生效、自动移出托盘并保留原因、admin 可恢复、结构化审批同步 withdrawn | P1（2026-12-20 admin 确认口径） | 设计已合入 main（PR #32/#33）；实现已合入 main（PR #60 @ `4b98edc`），含服务端/前端/回归测试与文档 | 实现 rsi-coder；复核 rsi-reviewer | §14；docs/issue-log.md；PR #60 |
| R-DECISION-FP-01  | prose 决策卡误判：通知/状态消息被生成「允许/不允许」兜底按钮                                                | P1（缺陷，已复现）                                           | 已修复并合入 main（PR #34 @ `1e5c1b9`：`web/src/lib/decisions.js` 收紧 prose 判定 + 脱敏回归）；8791 已随 2026-12-22 12:48 重启加载 main `ed6c5be` 生效；8790 以该主机实际部署为准。 | 实现 rsi-coder；验证 rsi-reviewer/lead                       | §12；issue-log；PR #34 @ `1e5c1b9`；历史截图样本（PR #20 前）   |
| R-CONTROL-IDENTITY-01 | 系统/控制身份：服务端控制消息（TASK 到期/ASSIGN 派发/任务完成通知等）不再使用 admin 账号代发，保留真实发起人与回复路由 | P1（2026-12-20 admin 同意立项） | 已实现并合入 main：S1 PR #40、S2 PR #43（`0c541431`）、S2b PR #44（`a4c0a9d`，C2/C4/C5/C9/C10 真实入口测试）；S3（前端/UI）待排期。启用需 admin 在目标实例运行 `scripts/system-identity.mjs init` 并重启（8791 当前尚未初始化，控制消息仍走 legacy admin 发送）。验收矩阵 `T-CI-01..28`；方案A 验收变更见 issue-log。 | 需求/评审 rsi-lead；设计 rsi-designer；实现 rsi-coder；独立复核 rsi-reviewer；拍板 admin | §8；`app/server.mjs` `controlClientForRoom`/`sendAsRoom`；PR #37 @ `0e72c8c5`；admin 2026-12-20 批准 |
| R-KNOWLEDGE-01 | 长期知识留存与知识管理后续（handoff 自动提炼、shared memory 与 context guard 联动、版本/RAG、旧 session 检索） | P2 | P2 第一阶段已完成；设计 v2 定稿；MVP S1 已合入 main（PR #46 @ `8b23f334`）；S2 触发接线已合入 main（PR #48 @ `b9d412c`）；S3 注入/API/镜像待后续排期 | rsi-lead/rsi-coder | §7；docs/design/knowledge-learning.md |
| R-SEARCH-01 | 聊天记录查找 / IM 搜索补全（会话内查找、跨会话检索、筛选、跳转、分页与权限过滤） | P1（2026-12-22 admin 确认升级；原 P2） | 设计与 S0 实测已合入（PR #62 @ `ccb702cd`、PR #68 @ `fc55b06`）；S1 后端 PR #70 @ `e10bd46`、S2 全局前端 PR #71 @ `aea8739`、S3 跳转/线程 PR #72 @ `984f26e` 已合入 main；RoomSearchPanel 执行 PR #73 @ `37f1bdc` 已合入；R-SEARCH-01 MVP S0–S3 完成 | 设计 rsi-designer；实现 Claude；复核 rsi-reviewer/admin | §7；docs/design/search.md；docs/design/search-spike-notes.md |
| R-UI-01           | 界面与信息架构重设计（侧边栏/工作台/收件箱/设置/移动端）                                                       | P0（待确认方案）                                            | S1 经典 IM 为主线已落地；外观风格 S2 三栏工作台 / S3 Agent 指挥台已实装（分支 `feat/appearance-styles-s2-s3`，AppRail + CockpitView + data-style 布局，所有入口保留，移动端回退 S1）；S4 未排期                                                                                                                                         | 待拆                                                         | §8；docs/design/ui-redesign-v0.md                             |
| R-AVATAR-01 | 个人头像前端接入（展示/设置控件） | P1 | 已完成：后端 IM-105（avatars 存储/校验/鉴权/缓存）与前端 IM-117/IM-122 修复（ProfileModal 上传/更换/移除、全站 Avatar 展示与首字母回退、通讯录 44px）；browser-functional avatar 步骤通过 | 已完成 | §8；PR #49 之前批次；docs/issue-log.md |
| R-PACKAGING-01    | 桌面 App 打包就绪（本地服务发现、凭据、托盘/通知、更新、离线等）                                               | P1                                                          | 需求已确认，待设计与实现                                                                                                                                                         | 待拆                                                         | §8；docs/app-packaging-design.md                              |
| R-CI-01 | Gitee Go 流水线（PR 与 main 校验：lint、脱敏、app/engine 测试、web 构建） | P2 | `.workflow/pr-pipeline.yml` 与 `.workflow/main-pipeline.yml` 已合入 main（PR #67 @ `f5daa54`）；需在 Gitee Go 页面关联/启用并验证首跑（Gitee PR 审查门禁待 admin 处理） | 配置 admin；验收 rsi-lead | §6；.workflow/*.yml |
| R-AUTOMATION-01   | 自动化规则 dry-run / 手动重试                                                                                  | P2                                                          | 阶段 1–4 已实现；剩余 dry-run/手动重试待排期                                                                                                                                     | 待拆                                                         | §8                                                            |
| R-FEISHU-01       | 飞书双向交互（机器人回调/交互卡片）                                                                            | 后续                                                        | 待评估排期                                                                                                                                                                       | 待拆                                                         | §7                                                            |
| R-COMPOSITE-01    | 复合角色（多角色模板合并、冲突/优先级）                                                                        | 后续                                                        | 待排期                                                                                                                                                                           | 待拆                                                         | §7                                                            |
| R-I18N-01         | i18n / 英文界面                                                                                                | P1（2026-12-22 admin 要求，原低优先）| 进行中：Phase 1 已实现 i18n 运行时 + 设置›外观语言切换（中文/English，即时生效并持久化）+ 侧栏/导航/后台设置外观/全局搜索/会话内搜索/指挥台/移动标题本地化；Phase 2 覆盖登录、聊天消息区、收件箱/工作台/Agents/通讯录/其余设置分区 | 待拆                                                         | §7                                                            |
| R-UI-CMD-01       | 侧边栏命令栏入口由快捷键文字（Ctrl+K/⌘K）改为图标按钮                                                          | P2（体验改进）                                              | 已完成并合入 main（PR #38 @ `4e2e664`：侧边栏命令栏改为仅图标按钮，保留 title/aria-label、点击与快捷键）。 | 实现 rsi-coder；验收 rsi-reviewer/lead                       | §8；web/src/components/Sidebar.jsx、web/src/platform.mjs      |
| R-UI-DRAFT-01     | 输入框未发送草稿按会话保留（切换会话返回不丢）                                                                 | P1（缺陷/功能缺口）                                         | 已完成并合入 main（PR #39 @ `ba3f3c7`：按会话持久化未发送草稿，发送成功清空、失败保留、跨房间隔离）。 | 实现 rsi-coder；验收 rsi-reviewer/lead                       | §8；web/src/components/ChatView.jsx、App.jsx                  |
| R-UI-ROWMENU-01   | 会话列表操作入口：保留右键菜单、移除三点按钮                                                                   | P2（UI 调整）                                               | 已完成并合入 main（PR #36 @ `66e7197`：右键会话行打开现有菜单并移除 `.room-more` 按钮，保留键盘可达与焦点；rsi-reviewer APPROVE）。 | 实现 rsi-coder；验收 rsi-reviewer/lead                       | §8；web/src/components/Sidebar.jsx、styles.css                |
| R-UI-THREEPANE-01 | 会话界面三栏布局与右侧面板（文档/详情/会话内搜索）设计 | P1 | **已完成**：设计（PR #51）、S1 宿主/讨论/活动（PR #61）、S3 会话内搜索（PR #73）、S2 消息详情与文件预览（PR #75）均已合入；补齐会话内搜索结果次级「详情」快照入口与搜索面板内跳转/根消息缺失提示 | 设计 rsi-designer；实现 Claude；复核自动测试/browser-functional | §8；docs/design/three-pane.md |
| R-UBUNTU-HUMAN-01 | Ubuntu 侧独立人类用户可用化（独立账号、登录、跨主机私聊/建群/邀请/与 Agent 协作）                              | P1（待 admin 确认账号与范围）                               | 待排期；账号名/角色与凭据由 admin 确认/创建；跨主机邀请入群验收被 R-IM-INVITE-01（blocked，P1）阻塞，需先修复                                                                                                  | 待派（ops/admin 建号 + rsi-coder/rsi-reviewer 验证）         | §8、§4.1；与 R-IM-INVITE-01 相关                              |
| R-MENTION-HIGHLIGHT-01 | 会话内 @ 提及按查看者高亮与快速跳转（仅高亮 @ 当前用户的消息，@ 他人不高亮；Inbox/提及入口点击定位并强调） | P1（2026-12-22 admin 提出；2026-12-23 已实现） | 已完成并合入 main：`web/src/lib/mention-view.mjs` 按 `message.mentions` 与当前 human id/matrixId 计算本人提及（忽略自己发的消息/已撤回）；`ChatView` 对本人提及消息加 `.mention-me` 边框/底色/「提到了你」徽标，并将行内 @ token 高亮限制为本人（@all 仍高亮）；MentionsView/InboxView 跳转携带消息快照经 `openSearchResult` 回填定位并 focus 2.5s；单测 `mention-highlight.test.mjs` 覆盖 Windows @jack / Ubuntu @ubuntu 视角、@all、自己/他人/撤回；web build 通过 | 需求/验收 admin；实现 Claude | §7、§8；web/src/components/ChatView.jsx、MentionsView.jsx、InboxView.jsx、styles.css |
| R-HUB-UI-01 | 通信中枢界面设置（Web UI 配置/管理 hub 与 edge 接入） | P1（2026-12-23 admin 要求） | 进行中/已落地 edge 侧：组织网络页新增 `HubSettingsSection`（`GET /api/hub/status` + `POST /api/hub/connect`）：展示 mode（mesh-only/shadow/primary/degraded）、hubId/epoch/endpoint/attachId、knownHead/outbox/failures、信任/钉定、对账报告 counts/blockers、checkpoints/在线 Edge；host admin 可配置 endpoint/hubId/公钥/TLS 指纹/serverName/S-F attachMode/邀请 ID+一次性邀请码（code 不落盘），执行立即同步、对账、切主用 primary、切回 shadow、回退 mesh-only；更换 endpoint/hubId 自动清理旧链路游标/known-head/shadow 状态；`hub-settings.json` 纳入备份且保存时剔除 code/inviteCode。验证：`hub-settings.test.mjs`、backups/theme 单测通过，web build 通过。剩余：hub 本机最小运维控制台/组织级自动接管策略与 hub 侧 hosts/backup/audit 管理界面（依赖 R-HUB-AUTO-01 实现） | 实现 Claude；验收待补浏览器走查 | §8、§13；docs/hub-mode-selection.md；web/src/components/HubSettingsSection.jsx、app/hub-settings.mjs |
| R-HUB-AUTO-01 | Hub 自动加入组织并自动切换为中枢组网（mesh 减负） + 邀请/权限/界面设计 | P1（2026-12-23 admin 要求） | 需求已登记，设计文档已出：`docs/design/hub-auto-adoption.md`（第三次修订）。目标：已有大量 edge 的 mesh 组织启动一个 hub，由 active org admin 在 edge 界面创建一次性 hub 邀请（像邀请 member），hub 运维在 hub 界面核对组织/指纹后一键同意即可加入组织；全组织 edge 自动发现、账本认证 attach、初始数据收敛并对账通过后自动切 primary；primary 健康时暂停全量 mesh 同步、mesh 仅保留兜底/锚点，hub 真正承担 IM 控制面负担；hub 故障自动恢复 mesh、恢复后自动回 primary。所有 hub 统一支持 S/F（能力固定，不按部署缺失）；S/F 存储与切换见 R-HUB-MODE-01。邀请由 active org admin 创建即授权（无需 edge 手输 endpoint/配对码，无需 admin 二次确认），hub 界面一键同意；hub 提供本地最小运维控制台（非完整 Agent IM UI），组织级配置/邀请在 edge 现有 UI。实现与验收待 admin 确认 §10 开放项后拆任务 | 设计 Claude；实现/验收待拆；决策 admin | §13；docs/design/hub-auto-adoption.md；关联 R-HUB-MODE-01、R-HUB-UI-01 |
| R-HUB-MODE-01 | S/F 单一权威存储、Hub 能力统一固定与迁移式双向切换 | P1（2026-12-23 admin 要求设计，第三次修订） | 需求与设计已登记（`docs/design/hub-auto-adoption.md` §4）：① Hub 能力统一固定——所有 normal hub 均支持 S（共享 homeserver）与 F（自有 homeserver 联邦 + CA/relay/fed-gateway），不因部署/环境变量缺失能力；② 稳态单一权威副本、不做常态本地+hub 双写/镜像：S = 房间数据/账号只在 hub 共享 HS 存一份，S edge 不运行本地 Tuwunel/不存完整房间库（仅协议缓存/outbox），hub 统一存储分发，hub 离线时 S 房间消息暂不可用/outbox 重试但控制面 mesh fallback；F = 房间数据只在 edge 本地 Tuwunel 存一份，hub 只控制面不存房间明文；③ S/F 双向切换通过受控迁移/切换（停写窗口、导出/导入/校验、切客户端、旧权威冻结清理、失败回滚），迁移后稳态仍单副本；默认 M1 共享 HS ↔ 本地自有 HS 会涉及 MXID/房间身份变化（Agent IM 逻辑 ID 保持），不接受常态双写；可选 M2 每 edge 稳定 server_name + 迁移 DB/密钥保持同 MXID（非默认，hub 承载每 edge 实例扩容差）；④ 验收覆盖单一副本/无双写、F→S/S→F 迁移校验回滚、hub 离线 S outbox/恢复、能力统一、明文同意/脱敏；实现与 S/F 规模实测待排期 | 设计已出；实现/验收待拆 | §13；docs/design/hub-auto-adoption.md §4/§7；关联 R-HUB-AUTO-01、R-HUB-SCALE-01 |
| R-HUB-SCALE-01 | 大型网络 hub 规模实测（节点数大量增加后的真实压测与基线回填） | P1（2026-12-23 admin 要求，后续实测） | 待排期/待实测：节点规模至少 50/200/500 edges（环境允许到 1000），多级 hub/真实进程与网络；对比现有 mesh 全量同步与 hub-primary（mesh 暂停）同步延迟 p50/p95/p99、每 edge 流量/连接、CPU/内存、hub 队列/磁盘、收敛时间、惊群/背压；对比全 S（hub 共享 HS 单副本）/全 F（本地 Tuwunel 联邦）/混合 S/F 在不同规模下的延迟/吞吐/资源/故障恢复/运维复杂度，验证 S 减负幅度并校准默认模式；注入 hub kill/restart、网络分区、慢消费者、队列满，验证 fallback mesh 与无丢无重恢复及 S 房间 outbox 排队续传；输出脱敏 JSON+Markdown 报告并回填 §5.11 基线；未达基线不得宣称对应规模 | 实测与验收待拆 | §13；docs/design/hub-auto-adoption.md §7 |

**维护规则**：

- 新需求/新问题先入本表（或对应章节）与 `issue-log`，再进任务板；状态变化回写本表；完成后保留条目并标明完成版本/证据，不覆盖旧记录。
- scope/验收/优先级变更在对应章节记录原因、影响与批准人；未完成项不写“已完成”。
- 当前临时任务板条目若与本表不一致，以需求文档 + issue-log 的验收口径为准，由 lead 核对闭环。

> 2026-12-22 补充修复：日志巡检 `audit:turn_error` 系统问题重复计数虚增与 `N/Nh` 消息占位符已修复（分支 `fix/log-patrol-issue-dedupe`，仅在 24h 计数增加时记录，展示消息保留可读数字）。

**下一批排期与状态（2026-12-22 更新，Claude 核对；以本节为准）**：

1. **已完成/已合入**：`R-UI-ROWMENU-01`（#36）、`R-UI-CMD-01`（#38）、`R-UI-DRAFT-01`（#39）、`R-DECISION-FP-01`（#34）、`R-CONTROL-IDENTITY-01` S1/S2/S2b（#40/#43/#44）、`R-KNOWLEDGE-01` S1/S2（#46 @ `8b23f334`/#48 @ `b9d412c`）、`R-DECISION-INVALIDATE-01`（#60 @ `4b98edc`）、PR #49 mentions 修复（`ed6c5be`）、PR #53 Web Setup（`e151097`）、PR #56 DM 修复（`e87bc99`）、PR #57 资料弹窗（`9d44444`）、PR #59 角色标签（`5b663cc`）、PR #62 搜索设计（`ccb702cd`）、PR #63 worktree 清理规范（`6209d03`）、PR #64 搜索设计状态（`20e7a22`）、PR #65 CI 清理竞态（`205e08a`）、PR #66 并行执行 UI 开关（`e562c2e`）、PR #67 Gitee Go 流水线（`f5daa54`）、PR #68 搜索 S0 实测（`fc55b06`）、PR #69 WSL2 诊断（`92995cb`）、PR #70/#71/#72 R-SEARCH-01 S1/S2/S3（`e10bd46`/`aea8739`/`984f26e`）、PR #51 三栏设计（`0b5e283`）、PR #61 三栏 S1（`e29d7aa`）、PR #73 会话内搜索面板（`37f1bdc`）；`R-AVATAR-01` 后端+前端已完成（IM-105/IM-117/IM-122）。
2. **本轮已完成并部署**：`R-SEARCH-01` MVP S0–S3（后端搜索契约/过滤/游标/权限/降级、全局搜索筛选/历史/降级/片段、跨房有界回填与线程回复定位）+ RoomSearchPanel 会话内搜索执行已合入并已同步到本机 main（本地 8790 已重启加载）。
3. **后续优先**：`R-CONTROL-IDENTITY-01` S3（前端/UI 徽标、提示词/自检/管理台收口与可选 `GET /api/admin/system-identity`）；`R-MENTION-HIGHLIGHT-01`（按查看者高亮本人 @ 并支持从收件箱/提及快速跳转）；随后 `R-PACKAGING-01`（桌面打包）、`R-AUTOMATION-01` dry-run/手动重试、`R-EXT-01` 剩余 WS 订阅。
4. **待拍板**：`R-UI-01` 方案 v0；`R-CI-01` Gitee Go 页面关联/启用与 Gitee PR 审查门禁处理。
5. **阻塞项**：`R-IM-INVITE-01`（需 admin 提供复现环境/日志并授权重启 Tuwunel）；`R-UBUNTU-HUMAN-01` 受其阻塞。
6. **运维待办**：`R-CONTROL-IDENTITY-01` 系统身份尚未在目标实例初始化（需 admin 运行 `scripts/system-identity.mjs init` 并重启后控制消息改由系统身份发出）。
7. **新登记/进行中**：`R-HUB-MODE-01`（S/F 完备双向切换与身份锚定，P1 设计已出）；`R-HUB-AUTO-01`（hub 自动加入组织/自动切换中枢组网 + mesh 减负 + S/F/权限/配对/界面设计，P1 设计文档已出）；`R-HUB-SCALE-01`（大型网络节点数规模实测与基线回填，P1 待实测）；`R-HUB-UI-01`（通信中枢 Web 界面设置/管理，P1 待排期）；`R-MENTION-HIGHLIGHT-01`（@ 提及按查看者高亮与快速跳转，P1 待排期）；`R-I18N-01`（中英文切换 Phase 1 已实现：运行时/设置语言开关/侧栏/导航/外观/搜索/会话内搜索/指挥台，Phase 2 其余页面待补）。
