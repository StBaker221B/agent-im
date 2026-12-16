# Agent IM 节点网络设计（草案 / Spike）

简体中文 | [English](en/node-network-design.md)

> 状态：设计草案 + 首个验证切片（节点 workspace root 原型已实现）；节点发现、Matrix 联邦和跨节点任务协议尚未实现。

## 1. 目标与非目标

**目标**

- **一个安装包 = 一个节点**：内置 Web UI、本地控制面、本地 runtime adapter（Claude/Codex/Hermes/OpenClaw/DSH/script）、本地 workspace 和可选的内嵌 Matrix homeserver；不区分 server 端/客户端安装，浏览器即客户端。
- **节点各司其职**：agent 在创建时归属某节点（home node），session、cwd、工具进程和 workspace 永远在该节点执行；节点离线时其 agent 不可用，数据备份独立。
- **局域网发现**：节点自动发现同网段节点，并通过已知节点交换/手动 seed 扩展到可路由的其他网段；不盲目扫网段。
- **按成员关系复制**：只把节点用户/agent 参与的房间事件同步到该节点，不做全量复制；没有成员在房间里的节点不保存该房间信息。
- **工作空间归节点管理**：节点配置一个 workspace 根目录，本节点 agent 的默认工作区和承接任务的工作区都自动创建子目录；`fullAccess` 开启时仍可访问根目录之外。

**非目标（V1）**

- 全量复制 / CRDT 多写者、离线编辑合并。
- 跨节点统一登录（用户先在各节点本地账号登录）。
- 全局搜索离线节点的数据。

## 2. 节点组成

每个节点是同一套进程/安装包：

1. Web UI（静态资源由本地节点托管）；
2. 本地控制面/API（Matrix 客户端、房间/任务/审批/审计投影）；
3. 本地 runtime adapter 与 agent 执行环境；
4. 本地 homeserver（Tuwunel，可内嵌；同节点用户/agent 的 MXID 属于本节点 `server_name`）；
5. 节点级 workspace 根目录。

“server 也是 client”：节点间是对等联邦关系；本机浏览器只访问本节点 UI，节点再通过 Matrix 联邦/peer 协议与其他节点交互。

## 3. 发现、身份与信任

- **发现**：mDNS（如 `_agentim._tcp.local`）或每网卡 UDP 广播发现同广播域节点；节点间交换已知 peer 列表（gossip）；支持手动添加 `host:port` / 二维码 seed。跨 VLAN/子网依赖 seed/路由，不默认扫描网段。
- **节点身份**：首次启动生成长期密钥对与稳定 Node ID（不以 IP 作为身份，适配 DHCP 和多网卡）；节点展示指纹。
- **信任**：发现不等于信任。加入网络需要配对码/管理员确认（TOFU + 指纹确认），peer 请求签名并使用节点间 TLS；每个 agent 有共享策略（private / team / network），显式授权后其他节点才能看到/调用。
- **安全边界**：远端 agent 可在自己的节点执行本机命令，未配对节点不能调用；共享 agent 的能力、工具模式和 `fullAccess` 由 home node 配置决定。

## 4. 房间与消息：Matrix 联邦

- 每个节点运行 homeserver，使用唯一 `server_name`；房间、成员、消息历史由 Matrix 联邦在各参与 homeserver 之间复制。
- Matrix 原生只把房间事件发给房间成员的 homeserver；节点 B 没有用户/agent 在房间 A 时不会收到房间 A 的事件，符合“不相关就不需要信息”。
- 邀请远端 agent/用户入房即建立联邦同步关系；`history_visibility` 决定新加入者能看到多少加入前历史（共享历史还是仅加入后）。
- **局域网联邦的工程注意点（验证发现）**：
  - 当前 Tuwunel 配置默认开启 federation；`[global.network.http].ip_range_denylist` 默认拒绝私有/回环/链路本地地址，局域网联邦需要放开对应网段；
  - Tuwunel 使用自有 DNS resolver，不读取 `/etc/hosts`；局域网需要可控 DNS（本地 DNS 服务/mDNS/SRV/well-known）解析各节点 `server_name`；
  - 联邦默认走 HTTPS/8448 等 TLS 路径；需要证书信任（私有 CA）或 TLS 反向代理。Spike 已验证当前 Tuwunel 2.0.0 支持 `[global.tls]` 直接配置 cert/key 并成功启动第二个独立实例（独立 `server_name`/数据库/端口、自签证书）；跨实例实际联邦握手、邀请与历史同步仍需继续验证 DNS、`ip_range_denylist` 和证书信任；
  - 因此建议继续完成双 Tuwunel 局域网联邦 spike 验证证书/发现/邀请/历史同步，再决定是否直接采用 Matrix 联邦，或改用更轻量的自定义 peer 协议承载房间事件。

## 5. 归属与一致性模型

归属不是中心服务器，而是**每类对象有明确 home/authority 节点**：

| 对象 | 归属/权威节点 | 复制方式 |
|---|---|---|
| 用户账号 | 用户注册所在节点 | 仅 Matrix 身份/成员关系跨节点 |
| Agent 身份、runtime、session | agent 的 home node | 其他节点只看到 agent card/状态 |
| Workspace、cwd、lease | 执行 agent 的 home node | 只暴露逻辑 workspace 信息 |
| 房间消息、成员、历史 | Matrix 房间参与者 homeserver | Matrix 联邦按房间成员复制 |
| Task 台账与状态 | 未分配：创建者节点；已分配：owner agent 的 home node | 房间事件流 + 节点投影 |
| Claim / Lease | 执行节点（task authority） | 权威事件写回房间/peer |
| 审批 | 请求发起/执行节点 | 房间事件/peer RPC 路由决定 |
| 审计 | 各操作节点本地记录 + 房间可见关键事件 | 不做全量汇总 |

- 任务派发到跨节点 agent 后，task authority 跟随 owner agent 的 home node；转派时发出权威转移事件，旧节点停止写入。
- Matrix 联邦是最终一致 DAG，不是全局线性锁；因此同一任务的状态变更、claim/lease 校验由 authority node 串行化并携带 `claimEpoch` 围栏，其他节点只做投影。
- 节点离线：其 agent 不可用，其负责的 task/approval 保持 pending，不做自动假完成；节点上线后按 Matrix 事件补同步。

## 6. 房间与 Work Graph 关系

- **房间 = 消息总线 + 共享结构化事件流**：除聊天消息外，可定义自定义 Matrix 事件（如 `agentim.task`、`agentim.task_state`、`agentim.approval_request`、`agentim.approval_decision`）写入房间，参与节点都可投影。
- **任务台账/工作图 = 投影层**：每个节点由本地权威任务 + 收到的房间任务事件投影出自己的 task graph；不要求全量复制。
- **跨节点任务**：
  - 房间绑定的任务要求 owner agent 是房间成员；派发时自动邀请其 Matrix 用户入房（联邦同步房间事件）；邀请失败或节点离线则任务 pending/blocked 并记录原因。
  - 无房间上下文的任务只通过 peer RPC 传给目标 agent 的 home node，不携带房间历史；结果回传发起节点。
  - 不允许“agent 没进房却执行房间任务”的隐式行为。
- **依赖**：任务依赖可以跨节点；依赖任务状态通过房间事件或向 authority 节点查询，未完成前不派发。

## 7. 工作空间与 cwd

节点级配置：`AGENT_IM_WORKSPACE_ROOT`（配置文件 `paths.workspaceRoot`）。该节点管理的目录布局：

```
<root>/
  agents/<agent-name>/    # 该节点的 agent 默认 cwd（未显式设置 agent.cwd 时）
  tasks/<task-id>/        # 非重复任务自动创建的工作区（folder provider）
```

- 显式 `agent.cwd` / 任务显式 `workspaceId` 或 `workspace` 仍然优先于自动目录；
- 重复任务（`intervalMinutes`/`cron`）按现有约束不绑定 workspace；
- `fullAccess=true` 时 agent 可访问根目录之外的路径；需要限制范围时使用 `workspaceOnly`/工具门禁/角色只读约束；
- **路径不跨节点共享**：workspace 是节点本地资源。任务/房间中只保存逻辑 workspace 引用（节点 + workspaceId/provider）；执行节点解析成本地路径。跨节点协作优先使用 `git` provider（repo URL + branch/worktree）或两边都挂载的共享目录；A 机绝对路径不能假设 B 机存在；
- 远端 runtime host 上配置 `AGENT_IM_WORKSPACE_ROOT` 后，远端 agent 的 cwd 使用该节点下的 `agents/<name>/`；当前 V1 仍不支持远端 host 的任务 workspace 租约（`remote_host_unsupported`），后续补 `tasks/<task-id>/` 与远端 claim/lease；
- 当前原型已实现：本地节点 agent 默认 cwd、HTTP/TASK/ASSIGN 创建任务的自动 `tasks/<task-id>/` 工作区、远端 host 的节点级 agent workspace。

## 8. 分阶段落地建议

1. **Phase 0 spike**：双 Tuwunel 局域网联邦验证（server_name/DNS/证书/邀请/历史）；节点发现与配对原型。
2. **Phase 1 单安装包与 workspace root**：合并 app/ui/runtime 到同一安装包；本地 workspace root（本分支原型）；节点目录发现；远端 agent 选择/绑定 UI。
3. **Phase 2 房间联邦与跨节点任务**：Matrix 联邦接入房间；任务/审批事件 schema 与 authority node 校验；逻辑 workspace 映射；跨节点派发与离线规则。
4. **Phase 3 运维与恢复**：节点备份/迁移、断线重连、历史可见性策略；暂不做全量 CRDT。

## 9. 待定问题

- Matrix 局域网联邦的证书/发现方案是否足够简单，还是自研房间事件 peer 协议更合适？
- 跨节点用户身份是否需要单点登录，还是各节点本地账号 + Matrix 身份即可？
- 跨节点审批的强阻断能力：当前 remote host 的 toolGate 尚不支持，是否 Phase 2 必须补齐？
- 节点间共享 agent 的默认策略与配额、以及 `member` 创建的 agent 是否默认对网络可见。
