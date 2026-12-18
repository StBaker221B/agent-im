# Matrix/Tuwunel 去中心化路线研究

简体中文 | [English](en/matrix-federation-research.md)

> **本文档为历史调研/决策记录（分支与部分缺口描述已过时）**。当前实现已在 `matrix` 分支主线落地并合并；最新状态与限制以 [requirements.md](requirements.md)、[issue-log.md](issue-log.md)、[decisions.md](decisions.md) 为准（M2 Matrix 联邦已完成；组织管理在独立「组织网络」页；Guest 仅实验性签名登录、scope 未接入；独立去中心化模式默认 loopback + API token；组织远程执行默认关闭、需目标主机授权）。

## 1. 目标

评估“每台个人主机内嵌/连接 Tuwunel，通过 Matrix 联邦承载房间与消息，再叠加组织账本/任务/Agent 策略”的可行性，与自研轻量协议路线做对比。

## 2. Matrix/Tuwunel 能直接提供的

- 成熟的房间事件 DAG、成员权限、历史同步、断线重连、回执、媒体（mxc）、E2EE（Megolm）语义；
- 原生 homeserver 联邦：只向房间成员所在 homeserver 复制事件，符合“不相关房间不同步”；
- 现成客户端/服务端 API，长期维护成本低于自建房间/同步协议；
- 仓库已有 `scripts/setup-node-federation.mjs` 生成配置/证书计划，双 Tuwunel 局域网双向联邦已验证可行。

## 3. 仍需自研的层（Matrix 非原生）

- 组织/tenant 账本、admin 多数签名、邀请/加入/退出/解散；
- host 发现（UDP 组播）、host 认证、成员目录、public/team Agent 目录、visible/grant 规则；
- 液态组织任务 DAG、任务 authority、claim/lease、审批策略、workspace root；
- guest 授权、host 主权边界、审计/用量摘要。

## 4. 关键工程问题

1. **`server_name` 不可变**：现有单机实例用 `localhost`，已写入数据库，不能原地改成节点域名；新节点必须从首次启动生成稳定 `server_name`。
2. **局域网 DNS**：Tuwunel 不读 `/etc/hosts`，需要可控 DNS（本地 DNS 服务 / overlay DNS），否则联邦解析不到其他节点。
3. **TLS/证书**：联邦走 HTTPS/8448（或配置端口），需要私有 CA 分发/信任/轮换；需要自动生成并分发到组织成员。
4. **发现到联邦地址**：UDP 发现得到 host endpoint 后，需要把节点 `server_name` 映射到可路由 IP/端口，并处理多网卡（192/172/VM 桥接）和主机 IP 变化。
5. **主机离线/休眠**：笔记本 host 离线时其 homeserver 不可达，其他节点投递需 Matrix 重试/远端重发；个人主机可靠性与服务器不同。
6. **资源与运维**：每台员工电脑跑一个 homeserver 的 CPU/内存/磁盘、升级、备份、防火墙、证书；公共部署另需 Tailscale/WireGuard/中继。
7. **老数据迁移**：旧 Matrix 房间/账号要从 `localhost` 迁到新 server_name，无法直接原地改，需要导出/导入或桥接/双身份过渡。

## 5. 候选架构

```
每台 host：
  Web UI + 控制面（组织账本/目录/任务/Agent 执行）
  + 内嵌 Tuwunel（唯一 server_name，绑定 overlay/LAN 地址）
  + 自研 host 网络（UDP 发现、组织账本、任务/事件同步）
        │ Matrix Client-Server API           │ 自研 peer HTTP
        ▼                                    ▼
  Matrix 联邦房间/消息/E2EE          组织账本、目录、任务 DAG、审批
```

- 房间/消息/媒体优先走本地 Tuwunel + Matrix 联邦；
- 组织/租户/任务/Agent 目录继续走自研同步（或自定义 Matrix 事件，但会受房间成员边界限制）；
- 旧单控制面模式保留，提供数据导出/导入迁移路径。

## 6. 首轮 Spike 清单

- [ ] 用 `scripts/setup-node-federation.mjs` 为两台 host 生成独立 `server_name`、私有 CA、TLS 配置；
- [ ] 验证自动发现 → host 证书信任 → 联邦房间邀请/双向消息/离线补同步；
- [ ] 验证多网卡/虚拟机桥接下的 DNS 映射与防火墙配置；
- [ ] 测量每节点空载内存/磁盘/启动时间与证书更新流程；
- [ ] 验证从旧 `localhost` 单控制面实例导出房间/账号到新 host 的方案；
- [ ] 评估与自研组织账本/任务 DAG 的接口边界。

## 7. 当前倾向（待 spike 数据确认）

- 如果目标是**长期生产级 IM + 完整房间能力/E2EE/多端**：Matrix/Tuwunel 作为消息底座更好，但必须接受每台 host 运行 homeserver 与 DNS/TLS/overlay 运维复杂度；适合通过 VPN/overlay 或统一内网 DNS 解决可达性。
- 如果目标是**零基础设施、员工电脑即装即用、局域网自组网优先**：自研轻量协议更轻、安装包无需 homeserver，但需要继续补齐增量同步、认证、E2EE、故障恢复等能力。
- 两条分支并行做对比验证后再定主线。

## 8. 轻量协议（lite）能否直接对接 Matrix？

不能“直接”互通。lite 的 host 不是 Matrix homeserver，也不是 Matrix client：身份是 `user_...` Ed25519、事件是自研 JSON DAG、同步走 `/api/net/*`；Matrix 需要 `@localpart:server_name`、Matrix 事件格式、room DAG 与 federation API。

可选桥接方式（都需要额外组件，不是原生互通）：

1. **Matrix Application Service/桥接器**：在组织内某个 host（带 Tuwunel）上运行 bridge，把 lite room/message 与 Matrix room/message 双向映射；需要维护 ghost 用户、房间映射、消息幂等与附件映射；桥接器故障会造成断链。
2. **lite 实现 Matrix Client-Server API 适配器**：把 lite 房间映射成远端 homeserver 上的 Matrix room，由 Matrix 负责其他主机房间同步；仍依赖 homeserver，并失去纯 P2P。
3. **双栈**：lite 节点内部同时维护 lite 事件和 Matrix 事件，成本最高，不建议。

结论：lite 可以“通过桥接/适配器与 Matrix 互通”，但原生 Matrix 联邦、E2EE、多端能力必须真正运行 Matrix 协议栈才能获得；不要把“桥接”当作主线方案。

## 9. 完整目标架构（Matrix 分支）

### 9.1 每台 host 的角色

- `host` 进程：本地控制面（原 Web UI、Agent 运行时、组织账本/目录/任务 DAG、UDP 发现、host 网络同步）；
- 内嵌 Tuwunel：只服务本机，使用固定 `server_name`（首次启动生成，不以 `localhost`/IP 作为身份）；绑定 LAN/overlay 地址；
- 旧单控制面模式继续保留，用于已有数据与回退。

### 9.2 组织与账号

- 组织账本、admin 多数签名、邀请/加入/退出/解散沿用已验证的签名事件模型；
- 人类身份仍以 `user_` 为主键；加入矩阵层时映射到本机 Tuwunel 的 Matrix 用户（本地 part 可由 user id 派生）；是否把主身份迁移为 Matrix 账号是单独迁移决策；
- Agent 由 host 登录本机 Tuwunel 的专用 Matrix 用户，加入 Matrix 房间后由原 Agent runtime 处理消息；
- guest 保持 org/host 侧授权，不自动成为 Matrix 联邦成员。

### 9.3 发现、DNS、TLS

- UDP 发现保留，用于“有哪些 host + 组织邀请/加入”；beacon 增加 `matrixServerName`、`matrixEndpoint`、证书指纹；
- 组织账本 host 记录增加 `matrixServerName` / `matrixEndpoint` / 证书指纹；
- LAN DNS 方案二选一：
  - 每台 host 提供轻量 DNS/解析表（不权威，只解析组织成员 `server_name`），Tuwunel 配置自定义 resolver 指向它；
  - 或组织内 overlay（WireGuard/Tailscale 等）提供稳定 IP + 私有 DNS；
- 私有 CA：组织创建时生成或由 host 生成 CA 证书，经组织账本分发/轮换；节点 TLS 证书由 CA 签发；新 host 加入时验证 CA 链；
- `server_name` 绑定进 host 身份证书/组织 host 记录，发现后自动解析联邦地址；IP 变化只更新账本 endpoint，不改 server_name。

### 9.4 房间与消息

- 人类群聊/私聊、Agent 房间使用 Matrix room；创建时 `m.federate=true`；成员邀请由本地 host 以用户身份发起；
- 组织内 public Agent 可被邀请进任意成员房间；跨 host Agent 由其 home host 上 Tuwunel 用户加入房间；
- 消息/编辑/撤回/reaction/已读/附件优先用 Matrix 原生事件与媒体仓库；
- 房间元数据（room id ↔ 业务房间、任务绑定、visibility）存本地控制面，并可用自定义 room state event 同步给成员 host；
- 离线同步依赖 Matrix sync token；各 host Tuwunel 负责重试投递。

### 9.5 任务/审批/工作区

- 任务 DAG、authority host、claim/lease、审批策略、workspace root 仍走 lite 已验证的签名事件层（可复用 `engine/src/decentralized/task-ledger.mjs` 与 host 同步接口），不用 Matrix 事件表达以避免受房间成员边界限制；
- 任务与 Matrix room 通过 roomId 关联；Agent 在房间收到消息后可创建/认领任务。

### 9.6 通讯录与组织管理

- 人类通讯录：组织账本 active 成员投影；同一 tenant 内自动可联系，不跨租户；
- Agent 通讯录：host 签名目录快照，仅 public（以及按需 team）；private 不发布；
- Matrix 模式下账号联系人可额外显示 Matrix 用户 id/在线状态，但权威成员名单仍以组织账本为准；
- Team 暂缓：tenant 已提供主要隔离边界；Team 事件结构保留但 UI 默认隐藏；
- 组织管理页：成员名单、Hosts、邀请/加入通知、同步、解散/退出/本机移除与 lite 共用 UI 设计，数据来自组织账本而非 Matrix room。

## 10. 迁移与兼容

- 旧 `localhost` 实例：保留只读旧库；提供导出脚本，把用户/房间/消息/任务导入新 host 的 Matrix/Tuwunel 数据库和事件库（新 `server_name`）；不原地重命名旧库；
- lite 分支数据：若最终切到 Matrix，需要把 lite room/message 映射为 Matrix room/event 的一次性迁移工具；
- 双模式回退：保留 lite host 与 Matrix host 两种启动配置，按组织切换前先做兼容验证。

## 11. 里程碑与验收

- **M0（已完成文档/spike 规划）**：双 Tuwunel 局域网联邦连通性验证脚本 `scripts/setup-node-federation.mjs`；
- **M1（已完成）**：单 host 内嵌 Tuwunel 生命周期管理 + Web UI 经 Matrix 收发消息；
- **M2（已完成，见 `docs/deployment.md` §15）**：每个 host 唯一稳定 `server_name` + 自签 CA/证书、org 账本分发 `matrixServerName`/`matrixCaCert`、内置局域网 DNS（Linux）/dnsmasq hosts（WSL）、Tuwunel federation 配置自动生成与 CA bundle 变化自动重启、WSL 联邦端口透传代理；双 host 发现 → 邀请加入 → 联邦房间双向消息已实测通过；
- **M3（核心已实现）**：组织成员/公开 Agent 的 Matrix ID 进入通讯录；跨主机人类 DM、Agent DM、群聊（含远端人类 + 远端 Agent）与 @ 远程 Agent；人类/Agent 自动接受组织成员邀请（含加入竞态重试）；跨主机任务 owner 与 done/failed/blocked 回写；Matrix 显示名改动回写组织账本；同一 tenant 显示名唯一与冲突安全的 @ 解析；多 host 同 master 绑定、「组织网络」独立管理 UI 已实现；Guest 仅实验性签名登录（scope 未接入、登录入口已下线）。
- **M4（部分）**：现有 `docs/deployment.md` 提供 Linux systemd/迁移到新 `server_name` 的重新初始化流程；旧 `localhost` 数据自动迁移工具、Linux 安装包、升级/备份自动化、资源与安全审计仍待完成。

## 12. 主线建议

若目标是正式的公司 IM（多端、完整房间能力、E2EE、长期维护），建议以 `matrix` 分支为主线：Matrix 负责房间/消息/联邦/加密，组织账本、目录、任务和 Agent 策略作为共享控制面复用。`lite` 分支保留为无基础设施的轻量/试用方案与回归参考；两分支共享组织/通讯录/任务协议设计，避免 UI 与数据模型分裂。

## 13. 组织（Tenant）在 Matrix 模式的落地（已实现 V1）

Matrix 模式的“组织”就是 tenant，先以部署级租户落地，和 lite 的组织语义对齐：

- **数据模型**：组织记录在 `state.tenants`（`id` = 组织 ID/tenantId，当前单部署一个组织，默认内部 id 为 `default`；`name` 可在界面修改）；`kind`（public/company）、`registrationPolicy` 保留。
- **成员**：`auth` 中 `tenantId` 等于该组织的账号；成员状态 active/disabled；角色为 `admin`（组织管理员）或 `member`。
- **权限**：组织管理员可重命名组织、在「用户管理」创建/禁用/重置成员密码、调整成员角色；成员可查看同组织成员名单。禁止把最后一个 active 管理员降级。
- **隔离**：房间、Agent、用户列表、审计/用量、通讯录都按 tenantId 过滤，跨组织不可见。
- **通讯录**：同组织 active 成员 + 该组织可见 public/team Agent 自动生成（`/api/bootstrap` 的 humans/agents 与左侧「通讯录」），private 不出现。
- **接口/UI**：
  - `GET /api/org` 返回组织信息 + 成员名单 + admin 列表；
  - `PATCH /api/org`（admin）修改组织名称；
  - `PATCH /api/users/:id`（admin）支持 `role`（设/取消组织管理员）、`status`、`password`；
  - 设置页新增「组织（Tenant）」区块：展示组织名/ID/成员/公开 Agent，支持管理员改名与成员角色切换，并提示用户管理和通讯录入口。
- **与 lite 签名组织账本的关系**：
  - Matrix V1 使用本地租户记录 + 账号角色，满足单部署的组织名单/管理/隔离与通讯录；
  - 跨主机多组织、host 加入/邀请/审计多数签名仍按本文档前文的自研组织账本设计实现：后续把 Matrix host 记录映射到组织账本（host 证书、server_name、endpoints），由账本驱动组织成员/host 同步，Matrix 房间按组织成员进行联邦；
  - 不在本文档 V1 范围内做 Matrix 内多 tenant homeserver 联邦隔离，仍是一个部署一个组织。

## 14. 功能对照（Matrix 包 vs lite）

- Matrix 包保留原版完整功能：登录/多用户、Teams、Workspaces/worktree、intake、完整备份/审计、运营/审批/通知等；
- Matrix 包新增：通讯录、组织（Tenant）管理（本节）、内置 Tuwunel + WSL2 自动导入/启动/卸载清理；
- 共享控制面已接入 Matrix：UDP 局域网自动发现、签名组织账本（跨主机 host/邀请加入）通过内嵌 `DecentralizedHost` 实现（见第 15 节）；lite 与 Matrix 的差异主要是：lite 用自研房间事件同步与即时 kick，Matrix 用本地 Tuwunel 房间、跨主机房间联邦仍为 M2。

## 15. Matrix 模式嵌入自组网 / 组织账本（已实现）

为补齐 Matrix 版本缺少的“组织 + 自组网”，Matrix 服务端进程内嵌了共享的 `DecentralizedHost`（与 lite 相同的签名组织账本与主机网络实现，不使用其中的房间/任务同步作为 Matrix 会话）：

- **身份**：Matrix 部署首次启动时生成独立的 host/master Ed25519 身份，保存在 `<dataDir>/org-network/decentralized/`；master 显示名/用户名同步自 Matrix 管理员账号；
- **发现**：使用 UDP 47890 组播，在所有物理网卡上宣告 endpoint（默认 `http://<LAN-IP>:8790`）；Matrix 旧节点发现让位，避免重复信标；
- **协议**：`/api/net/*`（签名 host 请求的 info/join/events/sync/blobs/invitations）与 `/api/dec/*`（本地产品 API）由 Matrix 服务端代理到内嵌 host；`/api/dec/*` 要求 Matrix 登录会话，`/api/net/*` 保持 host 签名校验；
- **组织功能**：创建签名组织、发现局域网其他 Agent IM 主机、一键邀请、对方界面弹出通知并确认后自动加入、组织成员/Hosts 列表、同步、解散/退出/从本机移除；与组织账本成员/admins 一致；
- **UI**：设置页新增「自组网 / 组织账本（Matrix 主机）」区块；全局邀请确认通知条；原「组织（Tenant）」卡片保留用于 Matrix 账号租户；
- **与 Matrix 房间的关系**：当前仍是一个 host 运行本地 Tuwunel（`localhost`，federation 关闭），组织账本负责跨 host 组织/成员/Hosts 自组网；跨 host Matrix 房间消息联邦仍需 M2 的 DNS/私有 CA/overlay/Tuwunel 联邦配置；
- **数据位置**：`app/data/org-network/` + Matrix 原有 `app/data` + WSL 内 Tuwunel 数据库；组织账本数据独立备份。
