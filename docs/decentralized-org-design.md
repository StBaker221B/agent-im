# 去中心化个人主机组织网络设计

简体中文 | [English](en/decentralized-org-design.md)

> **本文档为历史设计/规划文档（部分状态已过时）**。当前实现状态与已知限制以 [requirements.md](requirements.md)、[issue-log.md](issue-log.md)、[decisions.md](decisions.md) 为准。截至 2026-12-18：matrix 分支已落地组织账本、局域网发现、邀请/加入、组织/Host 管理（独立「组织网络」页）、Matrix public agent 目录发布、通讯录、跨主机 Matrix 房间联邦（M2 已完成，DNS/私有 CA/overlay）；**Guest 仅保留实验性签名登录验证（scope 未接入、登录入口已下线）**；组织节点远程执行默认关闭且需目标主机授权；同步快照已按发送方/接收方共同组织与房间成员过滤。

## 1. 目标与边界

**场景**

- 每个员工电脑安装 Agent IM（一个安装 = 一个 host）。
- 部分主机专门运行 agent（公共计算节点），同样安装 Agent IM。
- 所有 host 在同一局域网内自动发现、配对、加入公司组织（Org Network；矩阵模式另保留本地 Tenant 概念）。
- 任务、消息、组织关系在公司内部网络内流转，不依赖中心服务器。
- Agent 分 `private / team / public` 三级可见性；不同 tenant 天然隔离。

**V1 范围**

- 只在同级局域网内发现（UDP 组播），不跨 VLAN、不做中继；公网/跨网段部署后续单独设计。
- 组织账本、目录、房间事件、任务事件都在成员 host 本地保存并签名同步。
- 不实现匿名 guest；guest 设计保留在文档中，实现排在后续版本。
- Matrix 模式同样接入去中心化控制面：组织/目录/任务/审批走共享账本与 host 网络，房间/消息由 Matrix/Tuwunel 承载；单机 Matrix 仍可独立使用，加入组织后获得自组网能力。

## 2. 术语与身份模型

| 概念              | 定义                                                                 | ID 前缀  |
| ----------------- | -------------------------------------------------------------------- | -------- |
| Host（主机/节点） | 一次 Agent IM 安装实例：节点密钥、数据目录、runtime、workspace、审计 | `host_`  |
| Master（机主）    | 拥有 host 控制权的人类身份；可拥有多台 host                          | `user_`  |
| User / Member     | 人类身份在某 tenant 中的成员身份                                     | `user_`  |
| Guest             | 非本机 master 的人类用户访问本机资源的受控关系；实名、需授权、可审计 | `user_`  |
| Tenant Admin      | tenant 内的组织管理角色，授予人类身份；不控制其他 host 本地数据      | 角色记录 |
| Agent             | 归属 home host 的智能体；有 owner、runtime、workspace、访问策略      | `agent_` |

- `Master` 不是 machine-local 的 admin；本机默认一人一机，登录者就是 master，取消本机 admin/member 区分。
- 人类身份密钥（`user_`）与 host 密钥（`host_`）分离：host 归属证书 `hostCert` 由 master 密钥签名，包含 `hostId`、`hostPublicKey`、`masterId`、endpoint、name、issuedAt。
- 一个 master 可绑定多台 host：新增 host 使用同一 master 身份，通过 `org.host.bind` 事件把新 host 加入组织；旧 host 可撤销。
- 人类访问场景：
  - 用 B 机浏览器打开 A host 的 Web UI：登录的是 A host，身份是 A 的 master；B 只是浏览器客户端。
  - 在 B host 的 UI 上用 A 的身份登录：是 B 的 guest，需要 B 的 master 授权；master 私钥不离开 A 的设备（推荐挑战签名/设备授权）。

## 3. 局域网发现与入组（配对验证）

### 3.1 发现

- host 启动后用现有 `engine/src/node-discovery.mjs`（UDP 组播，默认 `239.255.42.99:47890`）发送签名无关的公开元数据：`hostId`、名称、endpoint、版本、指纹；不含成员/agent/房间/私密信息。
- 只发现同广播域 host；不做网段扫描、中继、NAT 穿透。
- 发现不等于信任；入组必须经过邀请/配对验证。

### 3.2 创建组织与初始管理员

1. master 在本机创建组织：生成 `org.genesis` 事件，包含组织名、founder 公钥、初始 admin 集合（默认 founder）、策略；由 founder 密钥签名。
2. `orgId = genesis.id`；本机自动通过 `org.host.bind` 绑定为第一个 host。
3. 初始 admin = founder；后续管理员变更走 epoch 多数签名。

### 3.3 邀请与加入路径

1. admin 生成邀请事件 `org.invite`（签名、写入账本），包含 invitee 人类身份、过期时间、可选一次性配对码哈希（`codeHash = sha256("agentim-invite-v1\n" + orgId + "\n" + inviteeId + "\n" + code)`）。
2. 新 host 的 master 调用邀请方 host 的 `POST /api/net/join`，提交 `orgId`、`inviteId`、配对码、`invitee` 公钥和 `host` 信息：
   - 邀请方校验邀请存在、未使用、invitee 公钥匹配、未过期、codeHash 匹配；
   - 校验通过后返回组织账本事件快照（新 host 本地 `reduceOrg` 校验所有签名）。
3. 新 host 用 master 密钥创建 `org.member.join` 事件（含 master 身份、host 信息、由 master 签名的 hostCert），POST 到 `POST /api/net/orgs/:orgId/events`。
4. 任意持有账本的成员 host 验证事件后写入并同步；`reduceOrg` 将 member/host 标为 active，邀请标记 used。
5. 新 host 获得完整组织账本、成员/团队目录和 host endpoints；通过绑定 endpoint + 局域网发现连接其他 host，开始自动同步。
6. 加入组织即接入组织消息网络：之后可以加入房间、同步公开目录、被 @/派任务、发布本机 public agent。

## 4. Tenant/组织分布式账本

### 4.1 账本与事件

- 每个成员 host 都保存完整 `orgEvents` 并本地归约；不存在权威 host；任何成员都能向新/离线成员提供账本。
- 事件字段：`v`、`orgId`、`type`、`actor`、`epoch`、`lamport`、`parents[]`、`ts`、`data`、`id`（canonical JSON SHA-256）、`sig`（Ed25519）。
- 事件类型：
  - `org.genesis`
  - `org.invite` / `org.member.join` / `org.member.leave` / `org.member.remove`
  - `org.host.bind` / `org.host.remove`
  - `org.admin.set`（多签 epoch 证书）
  - `org.team.create` / `rename` / `delete` / `member.add` / `member.remove`
  - `org.policy.update`

### 4.2 管理员与冲突规则

- 普通管理事件由当前 epoch 的任一 active admin 签名。
- `org.admin.set` 必须满足当前 admin 集合的严格多数（`floor(n/2)+1`）多签，且目标 epoch 为 `epoch+1`，目标 admin 必须是 active member；至少保留一个 admin。
- 并发事件按事件 DAG 拓扑排序 + `(lamport, ts, id)` 确定性排序归约；非法/过期/越权事件被拒绝且不改变状态；缺少 parent 的事件进入 pending 等待补齐。
- 没有超级权重 host：账本由所有成员持有；管理员是人类身份，不是某台机器；host 离线只影响其本机用户/agent 可用性。
- 已知边界：去中心化模式下被移除成员已经同步到本地的历史数据无法远程物理删除；后续可用房间密钥轮换/E2EE 改善。

## 5. 目录与 public agent

- 每个 host 发布自己的签名的目录快照 `signDirectorySnapshot`：`orgId`、`hostId`、`masterId`、endpoint、`seq`、`updatedAt`、公开 agent cards；由 host 密钥签名。
- 只序列化 `visibility` 为 `public` / `team` 的 agent；`private` 永不进入快照。
- 可见性三级、均以 tenant 为边界（不同 tenant 天然隔离）：
  - `private`：仅 owner/master、显式授权者与所在房间可见；
  - `team`：同 tenant 指定 team 可见；
  - `public`：同 tenant 所有成员可见、可调用。
- 访问策略：
  - `callers`: `tenant`（默认）/ `team` / `allowlist`；
  - `approval`: `none`（public 默认，专用计算节点可无人值守）/ `first` / `always`；
  - `rateLimitPerMinute`、`concurrency`（预留字段，后续在 worker/网关执行）。
- 目录接收校验：签名合法、host 在组织账本中 active、`seq/updatedAt` 新于旧快照；旧/伪造快照忽略。

## 6. 去中心化房间

- 房间 = 成员集合 + 签名因果事件 DAG；每个成员 host 本地保存完整事件日志，**没有主副本/从副本概念**。
- `roomId = genesis.id`；genesis 由创建者签名，包含 owner、初始成员（human/agent 描述符含公钥、homeHost）、tenantId、设置。
- 事件类型：`room.member.invite/join/leave/remove`、`room.owner.transfer`、`room.settings.update`、`room.message.send/edit/redact`、`room.reaction`、`room.receipt`、`room.dissolve`。
- 现有房间功能对应：
  - 私聊/群聊：同一 DAG 模型；
  - 回复/thread/mention/taskId/artifacts：消息事件字段；
  - 编辑/撤回：签名追加事件；撤回只保证后续显示，不能收回已落盘数据；
  - reaction、已读/送达/处理回执：成员签名事件；
  - 房间设置、leader、pause、invitePolicy：owner/admin 签名设置事件；
  - 成员邀请/加入/移除/退出：签名成员事件；新成员 host 可在收到邀请后同步房间日志并 join；
  - 解散：owner 签 `room.dissolve` tombstone；之后消息/设置事件被拒绝；离线成员上线后同步；
  - 图片/文件：当前已支持 artifact 元数据，内容寻址 blob 复制列在 V5。
- 同步与离线：
  - 成员 host 间通过 HTTP 交换/推送事件；每 host 保存离线期间事件；上线后从任一在线成员 host 补齐；无中继时消息留在发送者/持有者 host，待连接恢复后同步。
  - 接收房间事件时，只有本机 master 或本机 agent（`homeHost`）是房间成员/被邀请者才保存；非成员 host 不保存该房间。

## 7. 任务账本与液态组织 DAG

- 任务事件由 **authority host** 签名；authority 初始为任务创建者 host；分配给 agent 后转移到 agent 的 home host（`task.assigned`），支持 `task.authority.transfer`；旧 authority 事件被拒绝。
- 事件类型：`task.created`、`task.decomposed`、`task.updated`、`task.assigned`、`task.authority.transfer`、`task.claimed`、`task.renewed`、`task.released`、`task.status`、`task.completed`、`task.cancelled`、`task.verified`。
- 保留现有液态组织语义：
  - `parentId` 树 + `dependsOn` 跨分支依赖；最大深度 8；单次拆解最多 20 个 children；
  - `kind`: `task` / `group` / `verify`；`group` 与 `verify` 不可 claim；
  - 状态：`pending/active/awaiting/blocked/failed/done/cancelled`；
  - eligibility：pending、无他人活跃 claim、依赖全部 done、子任务全部 done、父任务非终态/未缺失、kind 可 claim、绑定房间；
  - claim lease + `claimEpoch`；完成校验 children/deps done、acceptance.requireArtifact 需要 artifacts；
  - child 继承父任务 room/workspace 与更严格的 ro/rw；
  - 拆解/验收/归档/验证语义与现有 `task-graph.mjs` 对齐。
- 跨 host 执行：
  1. A 创建任务/拆解，事件同步到成员 host；
  2. A 把任务分配给 C 上 agent（`task.assigned`，authority 移到 C）；
  3. C 的本地 worker 评估自己的 pending 任务，claim/续租/执行；
  4. C 完成并写事件；A 及其他成员 host 更新 projection；
  5. C 离线时任务停在 pending/active，其他 host 不能代替写入。
- 未知/越权/旧 authority/旧 epoch 事件拒绝并记入 rejected。

## 8. Agent 执行与 public 策略

- 本机 `DecentralizedHost.registerAgent` 注册本地 agent（身份 `agent_`、owner、org、runtime、script/CLI、模型、systemPrompt、visibility、teams、access、runtime 配置）。
- 本地 worker `processAgents()`：
  - 扫描本机 agent 所属房间中 @ 本 agent（mention/`@name`/DM）的新消息；
  - 校验调用者是同 org active member 且通过 agent 的 `access` 策略；
  - 通过现有 runtime adapter（`scripts/host-adapters.mjs` 的 `createLocalRuntime`，支持 claude/codex/hermes/openclaw/dsh/script）执行，使用本机 workspaceRoot 创建 `<root>/agents/<name>/`；
  - 回答作为该 agent 身份签名的房间消息发回并同步；
  - 处理分配给本机 agent、authority 为本机的 pending 任务：自动 claim → 执行 → complete（带 artifacts 如需要）。
- 专用公共 agent 节点：master 设置 `access.approval = "none"`、`fullAccess=true`、`toolGate=false`，即可无人值守自动接受同 tenant 调用；后续加配额/并发/限流与审批 UI（`first/always` 目前有意不自动执行）。
- 现有 agent 配置（toolsMode/fullAccess/toolGate/model/session 等）保留；审批/toolGate 与公共节点默认放开策略可继续按原设置配置。

## 9. Host 主权与 Tenant 管理边界

- 本机 master 掌控：本机密钥、runtime、workspace、本地 agent、访问策略、审计/用量、允许加入的 tenant、本机 guest 授权、数据保留。
- Tenant admin 掌控：成员、邀请、团队、角色、admin 集合（quorum）、组织策略；**不**直接读写其他 host 的文件/审计/密钥，不直接改其他 host 的 agent 配置。
- 本机原始审计/用量不强制同步；若需要组织级报表，后续以本机授权签名的聚合摘要导出。

## 10. Guest（设计保留，实现排后）

- Guest 必须是真实人类身份（非匿名），拥有自己的 `user_` 身份；访问本机 UI 时是本机 guest。
- B 的 master 授权 guest 范围（时间/房间/public agent/配额），记入 B 本地审计，可随时撤销。
- 认证建议：A 在自己设备上用 master 密钥对 B 的 nonce 做挑战签名，B 校验组织目录中的公钥并签发短时 guest session；不在 B 上保存 A 的 master 私钥。
- guest 不是 B 的 admin/master；tenant admin 权限仍挂在 A 的人类身份上（只作用于 tenant 账本）。

## 11. 存储、API 与同步协议

- 本机数据目录 `<dataDir>/decentralized/`：
  - `master.json`、`host.json`：身份密钥（生产版本需 OS 密钥链/加密与权限保护）；
  - `state.json`：组织事件、房间事件、任务事件、目录快照、agents、已处理消息、peers。
- HTTP API（`DecentralizedHost.listen`）：
  - `GET /api/net/info`：host 公开信息与 org 列表；
  - `POST /api/net/join`：凭邀请/配对码获取 org 账本快照（入组引导）；
  - `GET/POST /api/net/orgs/:orgId/events`：拉取/提交组织事件；
  - `GET /api/net/snapshot`、`POST /api/net/sync`：host 间快照交换（org/rooms/tasks/directory）。
- 自动同步：`startSyncLoop` 周期向 `peerEndpoints`、组织账本内 active host endpoints、发现到的 peer 同步；`syncNow` 可手动触发。
- 启动器：`npm run decentralized:node`（`scripts/decentralized-node.mjs`），通过 `AGENT_IM_DATA_DIR`、`AGENT_IM_PORT`、`AGENT_IM_BIND`、`AGENT_IM_NODE_ENDPOINT`、`AGENT_IM_NODE_NAME`、`AGENT_IM_WORKSPACE_ROOT`、`AGENT_IM_SYNC_MS`、`AGENT_IM_DISCOVERY` 配置 host；同一入口托管 `web/decentralized/` 去中心化 Web UI（组织/房间/任务/Agents/审批/访客/审计与备份）。支持 `AGENT_IM_TLS_KEY`/`AGENT_IM_TLS_CERT` 启用 HTTPS，以及 `AGENT_IM_KEY_PASSPHRASE` 对 master/host/agent 私钥进行 AES-256-GCM 落盘加密。`scripts/decentralized-restore.mjs --backup <file> --data-dir <dir> [--identities]` 用于备份恢复/迁移。
- 产品 API（`/api/dec/*`）：`bootstrap`、`sync`、`orgs`（创建/加入/邀请/团队/策略/移除成员或 host）、`directory`、`agents`（登记/更新/移除）、`rooms`（创建/成员/设置/消息/编辑/撤回/reaction/回执/解散）、`rooms/:id/tasks`（创建/拆解/指派/claim/renew/release/status/complete/cancel/verify/transfer-authority）、`approvals`（列表/决定）、`blobs`（上传/下载）、`guests`（授权/撤销/挑战/登录/会话）、`audit`（原始事件/签名摘要）、`export`/`import` 备份。旧版 Matrix 单控制面仍由 `npm start` 独立运行，两种模式互不干扰。
- 安全：HTTP 请求按来源地址限速（1200 次/分钟窗口）；请求体 4MB 上限；身份文件与持久 agents 私钥可选加密；host 级同步签名与 org 级过滤见上文。
- 安全边界：
  - 事件本身全部有 Ed25519 签名并在归约时校验；
  - `/api/net/sync` 与 `/api/net/snapshot` 要求已入组 host 的签名请求（`X-AgentIM-Host/Ts/Sig`），并校验时间窗口与请求体摘要；非成员/伪造签名返回 401/403；
  - snapshot 交换按双方共同 org 过滤：只交换发送方在本地账本中 active 的 org 的 org/room/task/directory 数据，避免跨 tenant 泄漏；
  - 已提供可选 HTTPS（TLS）、私钥落盘加密（AES-256-GCM+scrypt）、HTTP 来源限速与请求体大小上限；公网部署另行设计。

## 12. 可行性验证

`app/test/decentralized-core.test.mjs` 与 `app/test/decentralized-network.test.mjs` 覆盖：

- 签名事件/多签/篡改检测；
- 组织 genesis、邀请（含配对码哈希）、加入、host 绑定、多 host 同 master、团队、策略、admin 多数证书、伪造/过期/重放拒绝；
- 房间 genesis、消息、回复、编辑、撤回、reaction、回执、邀请/加入/移除、设置、解散、乱序 pending；
- 任务液态组织 DAG：拆解、依赖、claim/lease/续租/release、跨 host authority 转移、旧 authority 拒绝、验收/完成、取消、验证；
- 目录：签名、private 过滤、public/team 可见性、陈旧/错误密钥拒绝；
- 真实 HTTP 多 host：A 创建组织 → B/C/D 加入 → 多 host 同 master → 目录同步 → 房间公开/邀请/离线补齐/移除/解散 → 跨 host 任务自动执行 → 重启持久化 → 自动同步循环 → 局域网 UDP 发现 → public agent worker 自动回复与任务执行；
- 产品 API 与 UI：静态页面服务、创建组织/邀请/加入、Agent 登记与目录、房间消息/成员、任务指派与自动完成、`approval=none/first/always` 审批与拒绝、每分钟限流、附件 blob 跨 host 复制、guest 授权/挑战/登录/撤销、签名审计摘要、备份导出/导入、私钥落盘加密测试。

## 13. 版本划分（路线图）

| 版本 | 内容                                                                                                                                                                                    | 当前状态                                                                        |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| V0   | 设计文档、核心协议库与可行性测试                                                                                                                                                        | 已完成（本分支）                                                                |
| V1   | 身份/组织账本/邀请加入/目录/HTTP 同步（host 签名请求 + org 级过滤）/局域网发现/持久化/host API                                                                                          | 核心已完成并通过测试                                                            |
| V2   | 房间事件 DAG 全量适配 + 本地 agent worker（script/CLI runtime）+ 任务/液态组织 DAG                                                                                                      | 核心已完成并通过测试                                                            |
| V3   | 接入 Agent IM 模式入口：`npm run decentralized:node` 启动 host+UI、`/api/dec/*` 产品 API、组织/节点/房间/任务/Agents/审批/访客/审计备份界面、备份导出导入与恢复脚本、旧 Matrix 模式并存 | 已完成                                                                          |
| V4   | 公共 agent 审批（none/first/always）/限流、并发配置字段（concurrency 仅保存不执行）、附件 blob 跨 host 复制、审计签名摘要、实名 guest 仅签名登录流程（scope 未接入）、备份恢复/迁移工具 | 部分完成：并发执行/guest scope/在线导出私钥等已按 2026-12-18 审查调整或列为后续 |
| V5   | 安全加固：可选 HTTPS（TLS）、私钥落盘加密（AES-256-GCM+scrypt）、HTTP 限速、host 签名同步请求与 org 级过滤；密钥轮换通过新 host 绑定 + 移除旧 host 流程完成；公网部署策略另行设计       | 已完成                                                                          |

两条路线分工：`lite` 保留零基础设施的轻量自组网实现；`matrix` 分支把共享控制面嵌入 Matrix 服务（见第 16 节），Matrix 房间联邦已按 M2 落地。

## 14. 待确认/待实现需求记录

### 工作空间根目录变更与迁移（已设计，暂缓实现）

- host 级 `workspaceRoot` 可在设置页配置（持久化）；默认 `<dataDir>/decentralized`。
- 安全默认：已有 Agent 在创建/首次执行时记录自己的 workspace root；修改 host 默认 root 只影响新建 Agent/任务，已有 Agent 保持原 cwd，避免上下文丢失和文件失效。
- 显式「迁移工作区」高级流程（待实现）：要求无 active turn、无活跃任务 lease；先做 handoff 摘要；复制/移动旧 agents/tasks 子目录并校验；更新记录的 root；重置迁移 Agent 的 native session（换 cwd 后 Claude/Hermes 等上下文不能保证连续）；保留旧目录备份；失败可回滚。
- 相关界面/API 草稿已在本地工作区，待确认后按上述安全设计调整。

## 15. 通讯录（同一 tenant 内自动可联系人）与 Team 暂缓

### 15.1 设计目标

同一组织（tenant）内，通讯录应自动生成，无需手动添加好友：

- **人类成员**：来自组织账本中所有 active 成员的公开资料（displayName、username/name、成员 ID、所属 host、是否组织管理员）；不含私有资料，不跨 tenant；
- **Agent**：来自各成员 host 发布的目录快照，只展示对当前用户可见的 `public` / `team` Agent；`private` Agent 不进入通讯录；
- **范围隔离**：默认按组织隔离；用户加入多个组织时显示所属组织标签；未加入组织时通讯录为空并引导创建/加入组织；
- **操作**：点击成员或 Agent 可直接「私聊」，自动复用或创建 DM 房间（房间事件按成员 host 同步）；也可在新建会话弹窗中选择组织成员；
- **同步**：成员名单随组织账本自动同步，Agent 目录随目录快照同步；成员退出/被移除或 Agent 取消公开后自动从通讯录消失；
- **在线状态**：V1 先展示所属 host 与 endpoint；后续可结合发现/心跳增加在线状态，不在通讯录中暴露敏感网络信息。

### 15.2 实现映射

- 组织账本 `publicOrgState.members` 增加 `name`（username）字段；
- 兼容层 `/api/bootstrap` 返回 `humans`（组织成员投影）与 `orgs`（组织详情+公开成员/hosts），`/api/rooms` DM 支持跨已加入组织解析成员；
- 前端新增「通讯录」视图：全部/成员/Agents 分类、搜索、私聊按钮；
- 原版 Teams 用户组与去中心化 Team 管理暂不在 V1 UI 暴露；后端事件类型保留，后续如果出现“同 tenant 内再分组”的明确需求再启用。

### 15.3 Team 暂缓说明

同一 tenant 已提供主要隔离边界：跨 tenant 不可见、不可调用；`public` Agent 对所有 tenant 成员可见，`private` 仅 owner/授权。Team（tenant 内再分组）目前不是必需，组织管理页与旧 UI 的 Teams 入口在去中心化模式隐藏；`visibility=team` / `teamIds` 数据结构保留兼容。

## 16. Matrix 模式落地映射（全面适配）

去中心化/自组网设计适用于整个 Agent IM，Matrix 模式不是遗留的单控制面例外，而是与 lite 共用去中心化控制面的另一条消息传输实现：

### 16.1 分层

| 层          | lite 分支                                | Matrix 分支                                                                                                                      |
| ----------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 身份        | 本地 host/master/agent Ed25519 身份      | Matrix 账号/Agent + 同一套 host/master 组织身份（`<dataDir>/org-network/`）                                                      |
| 组织/tenant | 组织账本 + 本地 tenant                   | Matrix 本地 tenant（本机租户 Tenant）+ 签名组织账本（联邦组织 Org Network，成员/Hosts 管理）                                     |
| 发现/入组   | UDP 47890 + `/api/net/*` + `/api/dec/*`  | 同一套 `DecentralizedHost` 内嵌在 Matrix 服务中；`/api/net/*` 代理给内嵌 host，`/api/dec/*` 要求 Matrix 登录会话后代理           |
| 房间/消息   | 自研房间事件 DAG（即时 kick + 周期兜底） | Matrix/Tuwunel 房间与消息（当前单机 Tuwunel `localhost`；跨主机联邦 M2）                                                         |
| 目录        | host 签名目录快照                        | 同一套目录快照；Matrix 本地 public/team Agent 映射为卡片并周期性发布到已加入组织（private 永不发布）                             |
| 任务/审批   | 自研 task ledger                         | Matrix 现有任务/审批 + 共享控制面扩展（跨 host 同步接入 M2）                                                                     |
| 通讯录      | 组织成员 + public/team Agent 自动通讯录  | 本地 Matrix tenant 成员 + public/team Agent 通讯录；组织账本成员/Hosts 在「组织网络」页展示（跨主机 Matrix DM 已随联邦 M2 实现） |
| 安装        | 轻量便携/安装包                          | 内置 Node + Matrix 服务 + Tuwunel WSL2 rootfs 的完整安装包（自动处理 WSL 导入/卸载）                                             |

### 16.2 Matrix 分支已实现的行为

- **组织（Tenant）V1**：`GET/PATCH /api/org`、`PATCH /api/users/:id` 支持角色调整（保护最后一个 active 管理员），设置页「组织（Tenant）」展示成员名单/公开 Agent；
- **组织网络**：左侧独立「组织网络」页（`#/org`）可创建签名组织、查看局域网发现的 host、一键邀请、对方通知条确认加入、查看组织成员与 Hosts、同步/解散/退出/本机移除，并配置本机远程执行授权策略；
- **目录发布**：Matrix 本地 `public`/`team` Agent 自动生成 agent card 并发布为组织签名目录快照；`private` 不发布；
- **通讯录**：左侧「通讯录」自动列出同 tenant 成员和 public/team Agent，可直接私聊；
- **测试**：`app/test/matrix-org.test.mjs`（组织投影/角色 guard/目录卡片/签名目录快照）以及 `app/test/decentralized-*.test.mjs` 共享协议/多 host/API 测试在 Matrix 分支运行。

### 16.3 Matrix 房间联邦（M2）与跨主机业务接入（M3）进展

已实现（见 `docs/deployment.md`「Matrix 局域网联邦」与 `scripts/federation-setup.mjs`）：

- **每 host 稳定 `server_name` + 私有 CA/证书**：`federation.mjs` 生成 CA 与带 SAN 的节点证书，并生成启用
  federation/TLS（`dual_protocol` 保留本机 HTTP 客户端）/自定义 DNS/内网放行的 `tuwunel.toml`；
  org 账本 host 记录携带 `matrixServerName`/`matrixPort`/`matrixCaCert`/`masterMatrixId` 并自动同步；
- **局域网 DNS + 证书分发**：Linux 上由 app 内置 UDP DNS 响应器应答 org 内 host 的 `server_name`（其余转发上游）；
  Windows/WSL 宿主由 WSL 内 dnsmasq 读取 app 写入的 hosts 文件；CA bundle 随组织成员变化自动重建并触发 Tuwunel 重启；
- **跨主机 DM/群聊**：组织成员与公开 Agent 的 `matrixId` 进入通讯录；`createDm`/`createGroup` 解析远端成员/Agent 的
  Matrix ID 并通过联邦邀请建房；本机人类自动接受可信组织成员的邀请，网关自动加入远端发来的 Agent 邀请（带退避重试，
  处理邀请先于房间就绪的竞态），新加入房间自动发现进控制面；
- **跨主机任务**：远端组织目录 Agent 可作为任务 owner，派发通过联邦房间消息完成；远端 Agent 的
  `done/failed/blocked` 意图按房间消息回写到本机任务台账（工具审批仍留在 Agent 所属 host，符合 host 主权边界）；
- **身份与命名**：Matrix 显示名修改回写组织账本（`org.member.update`）；同一 tenant 显示名唯一；@ 提及解析改为
  冲突安全：`@username` 永远唯一优先，重名显示名/角色别名不再「先到先得」误 @。

已补齐：

- **组织管理 UI**：「组织网络」页支持成员设为管理员/普通成员（admin 严格多数签名事件；多管理员时由发起主机经签名 `/api/net/orgs/:id/admin-change/{request,cosign,reject}` 通知其他管理员主机，对方在「组织网络」页「待批准的管理员变更」批准/拒绝后回传签名并合并事件）、移除成员、移除 Host、团队/策略等由
  `/api/dec/orgs/:id/*` 提供；解散/退出/从本机移除/同步/绑定本机 Host；
- **实名 guest**：设置页「访客授权（Guest）」按组织成员授权/撤销 `user_` 身份（范围与有效期）；登录页「实名访客登录（Guest）」
  提供挑战获取/签名/登录/会话刷新，`/api/dec/guest/{challenge,login,me}` 对未登录访客开放，签名可由
  `scripts/guest-sign.mjs` 用身份私钥生成；
- **同一 master 多台 host**：`scripts/clone-master-identity.mjs` 复制 master 身份与组织账本（不复制 host 密钥），目标 host
  启动后在设置页点击「绑定本机 Host」或调用 `POST /api/dec/orgs/:id/hosts/bind`；
- **旧数据迁移与 Linux 服务化**：`scripts/migrate-to-federation.mjs` 导出旧 `localhost` 实例的房间历史/用户/Agent 元数据、
  归档旧数据与 Tuwunel 库并生成新 `server_name` 的联邦资产；`scripts/install-linux-service.mjs` 生成/安装 systemd 单元。

仍属可选/后续：E2EE 与推送通知；旧 `localhost` 实例的 Matrix 账号/房间历史无法原地改名，迁移工具导出 JSON 归档后需在新
`server_name` 上重建（密码需重置）。
