# 当前需求基线（Requirements Baseline）

简体中文 | [English](en/requirements.md)

> 更新日期：2026-12-18。本文是经过双机实测与问题修复后的**当前需求基线**，用于后续需求评审、设计变更与回归验收；实现细节见 [architecture.md](architecture.md)、[matrix-vs-lite.md](matrix-vs-lite.md)、[knowledge-management.md](knowledge-management.md)；历史问题与修复见 [issue-log.md](issue-log.md)。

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

| 形态                                               | 说明                                                                                                                                                                                                                                          | 文档                                                               |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Matrix 模式（matrix 分支）**                     | 内嵌/外部 Matrix homeserver（推荐 Tuwunel）+ React Web UI + 可选双机/Tuwunel 矩阵联邦；支持真实多人类、组织账本、内嵌 org-network、完整工作台、peer 节点、runtime host、组织节点远程执行（默认关闭、目标主机授权）；访客仅实验性签名登录      | [architecture.md](architecture.md)、[deployment.md](deployment.md) |
| **Lite / 去中心化模式**                            | 不依赖 Matrix/Tuwunel 的单进程去中心化 host（`npm run decentralized:node`）：签名组织账本、房间 DAG、任务 DAG、LAN 发现/同步、`web/decentralized` UI、备份导出/恢复；lite 分支另含专用便携 UI 与去中心化打包脚本                              | [matrix-vs-lite.md](matrix-vs-lite.md)                             |
| **节点网络（节点 = 安装实例）**                    | 同安装包即节点；UDP 发现、一次性配对码、peer-hosted agent 执行、节点 workspace root、peer 事件镜像                                                                                                                                            | [node-network-design.md](node-network-design.md)                   |
| **远程 Runtime Host**                              | 控制面登记 host（token 只显示一次），host 通过 HTTP 拉 turn/上报事件，不接触 Matrix token；支持 echo/runtime 模式                                                                                                                             | [deployment.md](deployment.md) §12                                 |
| **Matrix 通信中枢 / 层级联邦（后续规划，待设计）** | 在现有零散自组网（LAN UDP 发现 + 主机间签名账本/直连同步）之外，支持指定 Matrix **通信中枢**/多级中枢形成“网络之网络”，用于大型组织/多分支/节点数过多场景；中枢只承载 IM 消息/状态/联邦/中继，Agent 仍在各主机部署执行；当前尚未实现，详见 §7 | 本文档 §7                                                          |

## 3. 角色与权限需求

- **应用角色**：`admin`（租户内用户/审批/备份/全局控制/组织控制面/管理台/Oversight）与 `member`。
- **认证**：默认开启；无内置默认密码；HttpOnly session cookie + Bearer 脚本调用；登录失败限流；登录会话管理（撤销单设备/登出所有设备）位于「我的资料 → 登录会话」弹窗，改密码在本机租户/安全设置；保留当前会话。
- **用户管理**：管理员可创建/启用停用/重置密码/改角色/软删除用户；禁止降级最后一个活跃管理员；拥有 agent 的用户停用/删除前必须转移 agent；同租户 `displayName` 与 `username` 唯一（避免 @ 歧义）。
- **角色变更权限**：只有本机 `admin` 可修改租户用户角色（`PATCH /api/users/:id` 对普通成员 403）；只有联邦组织管理员可修改联邦组织成员/管理员身份（`/api/dec/orgs/:id/admins`，多管理员需跨主机协同签名）；普通成员只能查看，无权改变其他成员身份。
- **Agent 归属与执行位置**：Agent 始终在当前控制面主机创建，`ownerId` 是当前创建者、`tenantId` 继承创建者；`hostId` 仅表示执行位置（`local` 本机 / `peer:<nodeId>` 已配对可信节点 / `org:<hostId>` 同一联邦组织内的活跃组织节点 / `host_*` 通过 API 登记的远程 Runtime Host），不代表归属转移；新建/编辑表单列出本机、同组织活跃节点与已配对节点；组织网络只负责通信与状态，Agent 的 runtime 与 workspace 在各执行主机本地运行，不集中到某个服务节点。
- **Agent 归属与可见性**：已登录成员可创建 agent（owner/tenant 继承创建者）；`private`（owner/授权可见）、`team`（按 `teamIds` 交集）、`public`（同租户共享）；权限 grants：`view/dm/invite/use/admin` 同租户用户；仅 owner/admin/`admin` grant 可管理。
- **房间权限**：私聊/群聊成员边界；`visibility=private|public`（public 可出现在房间目录，遵循成员规则）；`invitePolicy=owner|members`；owner/admin 才能改房间设置/leader/预算；agent 只能退出/被移除，不能越权。
- **组织权限**：组织账本 `org.admin.set` 需要当前管理员集合严格多数（`floor(n/2)+1`）多签；多管理员时必须走**跨主机协同签名**（见 §4.4）；本地 `/api/dec/*` 控制面只有本地 admin 可写，普通 member 只能读 `/api/dec/bootstrap`。
- **访客（Guest，实验性/未完成）**：后端仅完成授权、challenge/login/me 签名验证流程（nonce 一次性、撤销清 session）；**scope 强制与业务访问尚未接入**，登录页入口已暂时下线，不计入已完成能力。
- **租户 vs 联邦组织**：本机租户（`Tenant`，默认 `default`）是本机账号/Agent/房间隔离域，一个用户账号只属于一个租户；联邦组织（`Org Network`，如 `lan-org`）由多主机签名账本组成，**一台主机可加入多个联邦组织**，用户通过所属主机间接属于多个联邦组织；访客目前仅实验性签名登录（scope 尚未生效）。
- **租户隔离**：`tenantId` 硬边界；跨租户统一 403/404；SSO/跨租户管理不在 v1 范围。
- **IAM/组织成员角色**：本机应用账号角色为 `admin`/`member`（默认 master 账号为 admin；`master` 是身份模型概念，不是与 admin 并行的另一种机器角色；历史设计文档中“取消本机 admin/member 区分”的表述已过时）；org 账本内有 org admin 集合，多签控制。

## 4. 功能需求

### 4.1 核心 IM 与联邦通信

- 私聊/群聊/线程（Thread）/回复/编辑/撤回（红字墓碑保留占位）/表情回应/提及（`@username`、`@显示名`、`@角色别名`、`@all`、显式 MXID；重名显示名/角色不猜测，唯一显示名才解析）。
- 消息分页/搜索/已读回执/输入中状态/未读计数/置顶/分组/静音/隐藏/清空本地记录/退出群/解散群/创建群/邀请成员（含本地与远端组织成员/Agent）。
- 附件：图片与普通文件上传/下载（≤8MB，经 Matrix media + `/api/media` 代理，跨主机联邦可取）。
- 实时更新：SSE 流式 turn 事件（思考/工具/文本）与轮询刷新；房间活动面板、TurnTrace 过程快照（Prompt/工具调用/输出）、ask_human 选项决策面板。
- 跨主机联邦：每个 host 唯一固定 `server_name`；私有 CA + leaf 证书、自定义 DNS、Tuwunel federation/TLS；组织网络自动维护 CA bundle/DNS 记录；服务重启/断网后恢复投递；跨主机私聊、群聊、Agent、普通用户、任务、附件、管理均可用。
- 多用户：本地普通用户（非 admin）之间及跨主机普通用户可互加通讯录、私聊、建群、接收邀请自动加入；各自独立 Matrix 身份。
- 桌面通知：浏览器授权 + 开关（localStorage），后台标签有未读时触发浏览器/OS 通知。

### 4.2 Agent 运行时与会话

- 支持 runtime：`claude`、`codex`、`hermes`、`openclaw`、`dsh`、`script`（确定性测试/演示）；真实 CLI 适配（streaming/工具事件/session 续跑）。
- Agent 配置：显示名、角色模板 + 额外 roles 标签、wakePolicy、triage（冷却/每小时上限/skipAcks）、toolsMode（template/full/off）、toolGate、fullAccess、workspaceOnly、dailyBudgetUsd、contextWindow、autoHandoff/autoHandoffPercent、model、hermesProfile/dshProfile、sessionScope（room/agent）、visibility、teamIds、hostId（local / `peer:<nodeId>` / `org:<hostId>` / `host_...`）、allowPeerDm、ownerId、grants、systemPrompt。
- 生命周期：创建（自动注册 Matrix 用户与 agent home）/暂停恢复/软删除/恢复/重置会话/交接快照（handoff）/确定性压缩（compact）/自动上下文 handoff 与会话轮换/中断停止/全局暂停恢复/硬 kill 恢复。
- **在线配置更新**：通过 PATCH/UI 保存影响 runtime 的字段（模板、工具、model、cwd、sessionScope、toolGate、fullAccess、hostId、systemPrompt）时，必须替换正在使用的 runtime（关闭旧实例且不能误关新实例），无需重启进程。
- **ToolGate（Claude/Codex）**：
  - Claude 通过 `--settings` 注入 PreToolUse hook（exec 形式 `node <hook>`，避免依赖 shell）；Codex 通过 `-c hooks.PreToolUse=[...]` + 生成桥接脚本接入同一 `/api/agent-tools/gate` 回调；Codex hook 字段为 `timeout`（秒），Windows 上绕过 npm `.cmd` shim 直接以 node 参数数组启动，避免引号二次解析；`Bash/PowerShell/Shell` 在策略与审批中视为同一 shell 能力。
  - 高风险工具（Bash/PowerShell/Write/Edit/NotebookEdit/Agent/Task）经 `ApprovalStore` 进入待办，支持允许/拒绝/暂停/本次房间内总是允许/always-allow TTL 撤销/超时策略（pause/deny）；`mode=off|high_risk|all`；`highRiskApprover`/`requesterFallback`/`alwaysAllowScope`。
  - `fullAccess=true` 时跳过 toolGate；`workspaceOnly` 限制路径与 shell；gate 不是 OS 沙箱，文档需明确边界。
- **Peer 节点执行**：`hostId=peer:<nodeId>` 的 agent 在配对节点执行；节点离线/未配对时网关必须优雅失败（不崩溃启动）；重新配对时刷新 runtime；peer 断开/重配后可用；支持跨节点任务。
- **组织节点执行（解耦 IM 与执行）**：`hostId=org:<hostId>` 的 agent 控制面/Matrix 身份/房间/任务/审计仍在本机创建者主机，runtime、session 与 workspace 通过签名 `/api/net/exec/turn` 在目标组织节点本地执行/创建；目标节点校验发送方为其同组织活跃 host，写 `org_host_exec_turn` 审计，工作区位于执行节点 `AGENT_IM_WORKSPACE_ROOT/org-hosts/<发起节点>/`（未设置时 `<dataDir>/org-exec-hosts/<发起节点>/`）；可用 `AGENT_IM_ORG_REMOTE_EXEC=0` 关闭节点远程执行；组织节点暂不支持 toolGate；native session 保存在执行节点，切换执行位置不迁移。
- **跨主机执行归属/计费/审计/任务语义**：归属与管理权留在创建主机（owner=创建者，创建主机 admin/owner/admin grant 可改删）；执行主机仅提供 runtime/workspace，使用执行主机自己的 CLI 凭证与额度（token 计入执行主机），创建主机只记录事件流 usage/审计；创建主机审计含消息/回合/工具/用量，执行主机审计仅 `org_host_exec_turn` 但管理员可读本地 session/workspace；任务与环境按执行节点环境准备，强制 `cwd:null`、workspace 建在执行节点，绑定创建主机 workspaceId 的任务被阻止（`remote_workspace_unsupported`）；删除 Agent 不自动清理执行节点文件（后续需求）。
- **远程 Runtime Host**：注册 host token、心跳、拉 turn、上报事件、control-events、agent 分配、吊销；echo/runtime 模式；`host_*` agent 经由 broker 执行。
- **自测 Agent**：支持用真实 Agent（如 Claude，cwd 指向仓库副本）运行测试并修改代码，验证 Agent IM 自身可承载自测/自动化开发流程。

### 4.3 任务、工作台与多 Agent 协作

- 任务台账：创建、指派 owner、绑定房间、依赖（全部 done 才可派发）、父子/拆解（decompose）、checkpoint、产物（artifact 引用/登记/关联/删除）、验收标准、独立 verify 任务、人工验证（pass/fail + evidence + 验证历史）、claim/release、派发/重试/取消/删除（cascade）、任务事件时间线、任务房间绑定/归档、workspace 绑定。
- 到期/重复任务：intervalMinutes/cron/时区/重试退避；调度器每 30s 检查；重复任务 `DONE` 不结束循环；到期派发消息不携带 taskId。
- 工作台 UI：工作图、工作项面板（负责人/工作区/排期/验收/产物/事件/验证/拆解/派发/取消等）、需要我、Agents/租约；活动审计视图。
- 团队模板：21 角色模板、5 团队模板（软件/评审/调研/方向/交付小队）、TeamModal 一键创建 N 个真实 agent + 群；成员模板项目群共享 workspace/digest 任务（如交付小队）。
- 需求顾问（intake）：`POST /api/intake` 创建/复用 `intake` Claude agent 并发起私聊评估；返回 RECOMMEND 与 ask_human 选项。
- 多 Agent 协作：@ 唤醒链、TASK/ASSIGN/CLAIM/RELEASE/DONE/BLOCK/FAIL/ASK_HUMAN 等标记、任务自动完成判定、父任务 rollup、远程 owner 完成回写。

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
- 打包：`package-server`（单包、bundled+minified、checksums 验证）；`package-matrix` + `package-matrix-installer`（含 Node/Tuwunel WSL rootfs + Inno Setup EXE）；Lite 分支含 `package-decentralized` + installer。
- 环境变量与配置：`agent-im.config.json` 配置映射；`AGENT_IM_*` 环境变量覆盖；所有路径/端口可配置。

## 5. 非功能需求

| 类别      | 要求                                                                                                                                                                                                |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 安全      | 默认 auth on；无默认密码；secrets 文件 0600/ACL；admin/member/tenant/org 权限服务端校验；guest 仅实验性签名流程（scope 未强制）；toolGate 是应用层门禁非 OS 沙箱；公网暴露需额外 TLS/隔离/retention |
| 可靠      | 服务重启持久化 state/task/turn/approval/gateway-state；重启/断网后联邦补投递；硬 kill/恢复不竞态；peer 离线不导致启动崩溃；日志/审计轮转；备份可恢复                                                |
| 跨平台    | Windows/Linux Node 代码；Windows 处理 npm `.cmd` shim/命名/路径差异；Ubuntu 服务（systemd + Tuwunel + DNS）；可打包便携/Msi/EXE                                                                     |
| 可测试    | 单测不依赖真实 Matrix/LLM；`npm run verify`（app + engine + ESLint + Prettier + web build）要求全绿；E2E/实机双机验证脚本                                                                           |
| 性能/规模 | 面向本地/小团队/内网（单进程 JSON 写者）；并发同 agent coalescing、agent 链上限、队列上限、日预算/房间预算、stuck watchdog、写限流                                                                  |
| 兼容      | Tuwunel 2.0.0、Claude CLI/Codex CLI 等版本差异（Codex 0.175 hook `timeout` 等）；配置向后兼容旧状态字段                                                                                             |
| 可运维性  | 备份/恢复、审计导出、issue/feedback/log patrol、用量、通知、硬 kill、host/peer 状态可见                                                                                                             |

## 6. 验收基线（当前）

- 自动校验：`npm run verify` 全绿（当前 app 564 pass、engine 169 pass、ESLint/Prettier/Web build 通过；数字可能随用例增加变化，以实际输出为准）。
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
- **公网安全**：无 E2E 加密、无 OS 沙箱、无 DLP/保留期策略；公网部署需 TLS/WAF/隔离。
- **Matrix 联邦**：Tuwunel `server_name` 不可变，迁移需重新初始化；联邦依赖 LAN DNS/证书；Matrix 房间历史删除/编辑受 Matrix API 限制。
- **Lite 分支**：未包含 Matrix 联邦与完整组织控制面；两分支数据/身份不直接互通（见 [matrix-vs-lite.md](matrix-vs-lite.md)）。
- **需求变更流程**：变更需求先更新本文并关联 [issue-log.md](issue-log.md)/[decisions.md](decisions.md)/测试；破坏兼容的变更需新增 ADR 与迁移/回滚说明。
- **大规模部署与 Matrix 通信中枢 / 层级联邦（后续需求，待设计；2026-12-18 记录，已按“中枢仅指 IM 通信”澄清）**：
  - **现状边界**：当前去中心化自组网面向小规模同级局域网（UDP 组播发现、不跨 VLAN/无中继）；每台主机跑自己的 Tuwunel，组织账本/目录/用户/任务在主机间直接同步与拉取，呈扁平 mesh；节点数增大后，全量账本扇出、逐主机目录/用户拉取（`/api/net/users` 15s 缓存）、DNS/私有 CA 逐节点分发、Matrix 联邦连接数、presence/任务同步时效都会成为瓶颈；Matrix 协议本身支持 homeserver 间联邦与中心/分支拓扑，但当前 Agent IM 组织控制面并非“天然支持”中枢，需要专门设计。
  - **双形态兼容（通信与执行严格解耦）**：零散/小团队继续使用自组网（免中心、即装即用）；大型组织可选择 **Matrix 通信中枢模式**——中枢**只指 IM 通信中枢**：承载 Matrix homeserver（房间/消息/状态/在线/联邦/中继/目录快照缓存），不承载 Agent 执行；**Agent 始终部署并运行在各个主机上**，runtime/workspace/session 都在主机本地，IM 服务只负责消息与状态传递；边缘节点可轻量接入通信中枢（复用中枢 homeserver 或自有 homeserver 经中枢联邦），支持多级中枢（总部→分支→小组）组成网络之网络，并允许跨组织/跨中枢联邦与按需回退直连；执行位置仍由各主机独立提供，不经中枢集中调度执行。
  - **需设计的关键点**：中枢发现/地址配置与邀请（取代/补充 UDP）、权威或准权威组织账本/目录快照与增量同步/压缩、目录/用户/presence 缓存与批量拉取、消息与状态/任务事件中继/离线队列/幂等/冲突与一致性、Matrix `server_name`/DNS/CA（中心 CA/委托）/Tuwunel 部署拓扑、多租户中枢（一个中心服务多个公司/组织，复用/重审 `tenantId` 隔离与每租户密钥/配额/管理员）、权限与信任模型（中枢被攻陷/不可信中枢/签名链）、中枢高可用/备份/迁移、分级限流与可观测性、规模目标与压测基线（节点数/群数/消息/同步延迟）；明确禁止把 Agent runtime/workspace/执行集中到中枢。
  - **验收方向**：同一套 Agent/房间/任务/知识库语义在自组网与中枢模式一致；支持从自组网迁移到中枢/从单体拆分；兼容现有 lite/matrix 数据导出与备份；提供模式选择文档与部署/压测脚本。
