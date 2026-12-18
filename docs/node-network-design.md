# Agent IM 节点网络设计（草案 / Spike）

简体中文 | [English](en/node-network-design.md)

> 状态：多节点协作 V1 已实现（节点身份、LAN 发现/配对、peer 执行与在线状态、peer toolGate、跨节点任务/审批事件镜像与离线 outbox/inbox、节点 workspace root、单安装包节点打包、联邦配置/证书辅助脚本；已用两个真实 app 实例 + Tuwunel 验证配对 → peer-hosted agent → 群消息回复与对方节点 workspace 创建；双 Tuwunel 局域网双向联邦已验证）。V1 采用“控制面共享 Matrix 房间/任务 + 配对节点执行 runtime”模式；每节点独立 homeserver 的跨服房间/任务复制不在 V1 范围（见 ADR-014）。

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
- 多控制面各自独立 Matrix homeserver 的跨服房间/任务自动复制（V1 用共享控制面 Matrix + peer 执行；联邦配置/证书生成由 `scripts/setup-node-federation.mjs` 辅助，跨服复制留作后续扩展）。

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
- **发现报文草案**（待实现）：UDP 广播/组播端口默认 `47890`（可配置），周期性发送 JSON `{v:1, nodeId, name, endpoint, version, fingerprint, ts, sig}`；每 5–10s 广播，30s 无心跳视为离线；配对后交换已知 peer 列表（gossip）。报文签名防止伪造节点；发现包只 advertise 公开元数据，不包含 agent 配置/密钥。
- **配对草案**：管理员在节点 A 输入节点 B 地址/NodeId 或扫描二维码 → 生成一次性 6 位配对码（2 分钟有效）→ 节点 B 管理员确认 → 双方保存对方 NodeId 公钥指纹与 TLS 证书指纹 → 后续 peer RPC 使用签名请求/短期 peer token；默认拒绝未配对节点。
- **发现原型**：`engine/src/node-discovery.mjs` 实现 UDP 组播 beacon（默认 `239.255.42.99:47890`，JSON 编解码校验、TTL 过期、忽略自身 nodeId），`engine/test/node-discovery.test.mjs` 已验证两个实例在 loopback 上互相发现；真实 LAN 需要网络允许组播且防火墙放行对应 UDP 端口（可回退到广播/手动 seed）。

## 4. 房间与消息：Matrix 联邦

- 每个节点运行 homeserver，使用唯一 `server_name`；房间、成员、消息历史由 Matrix 联邦在各参与 homeserver 之间复制。
- Matrix 原生只把房间事件发给房间成员的 homeserver；节点 B 没有用户/agent 在房间 A 时不会收到房间 A 的事件，符合“不相关就不需要信息”。
- 邀请远端 agent/用户入房即建立联邦同步关系；`history_visibility` 决定新加入者能看到多少加入前历史（共享历史还是仅加入后）。
- **局域网联邦的工程注意点（验证发现）**：
  - 当前 Tuwunel 配置默认开启 federation；`[global.network.http].ip_range_denylist` 默认拒绝私有/回环/链路本地地址，局域网联邦需要放开对应网段；
  - Tuwunel 使用自有 DNS resolver，不读取 `/etc/hosts`；局域网需要可控 DNS（本地 DNS 服务/mDNS/SRV/well-known）解析各节点 `server_name`；
  - 联邦默认走 HTTPS/8448 等 TLS 路径；需要证书信任（私有 CA）或 TLS 反向代理。Spike 已验证当前 Tuwunel 2.0.0 支持 `[global.tls]` 直接配置 cert/key 并成功启动第二个独立实例（独立 `server_name`/数据库/端口、自签证书）；跨实例实际联邦握手、邀请与历史同步仍需继续验证 DNS、`ip_range_denylist` 和证书信任；
  - 因此建议继续完成双 Tuwunel 局域网联邦 spike 验证证书/发现/邀请/历史同步，再决定是否直接采用 Matrix 联邦，或改用更轻量的自定义 peer 协议承载房间事件。

### 4.1 已验证的局域网联邦方案（Spike 结果）

在两个本地 Tuwunel 2.0.0 实例（`node-a.agentim.test` / `node-b.agentim.test`）上验证通过：

1. 启动本地 UDP DNS（A 记录：`node-a.agentim.test → A 实例地址`、`node-b.agentim.test → B 实例地址`），Tuwunel 配置 `[global.network.dns] servers = ["<dns>:5353"]`。
2. 私有 CA 签发带 `subjectAltName=DNS:node-*.agentim.test` 的 leaf 证书，把 CA 安装进系统信任库（`/usr/local/share/ca-certificates` + `update-ca-certificates`）；两个实例用 `[global.tls] certs/key` 直接 TLS，均监听 `8448`（测试用不同 IP，真实 LAN 两台机器各自使用自己的 IP）。
3. `[global.network.http] ip_range_denylist = []`（生产可只移除实际 LAN 网段，保留 loopback/其他拒绝项）。
4. 注册 token 是两步 UIAA：第一步 `POST /register?kind=user&token=...` 返回 401 + `flows:[m.login.registration_token]` + `session`；第二步带 `auth:{type:"m.login.registration_token", token, session}` 成功。
5. A 注册 `@alice:node-a.agentim.test` 并建房邀请 `@bob:node-b.agentim.test`，B 的 bob 调用 `POST /join/{roomId}` 经联邦加入成功；A 发消息后 B `/sync` 收到，B 回消息 A `/sync` 收到（双向成功）。
6. 日志出现联系 `matrix.org` notary 超时告警（离线环境），不影响本地联邦 join/消息投递；可忽略或后续配置 notary。

**结论**：当前 Tuwunel 2.0.0 可以直接作为节点内嵌 homeserver 做局域网 Matrix 联邦，不需要改二进制；需要节点安装/启动时管理 DNS 名称、TLS 证书信任和 8448 防火墙端口。Spike 未覆盖：历史可见性策略（加入前后历史）、节点离线后重连补同步、多房间/多用户规模、以及每个节点自动生成/轮换证书的 UX。

## 5. 归属与一致性模型

> V1 实现说明：当前代码采用“共享控制面 Matrix 房间/任务/审批 + 配对节点执行 runtime + peer 事件镜像”模式（ADR-014）。下表关于每节点独立 homeserver / 多控制面权威节点 / 房间事件流的条目是后续联邦扩展目标；V1 已落地的是控制面任务台账 + peer 执行 + 持久 outbox/inbox 事件镜像与离线补发。

归属不是中心服务器，而是**每类对象有明确 home/authority 节点**：

| 对象                         | 归属/权威节点                                        | 复制方式                       |
| ---------------------------- | ---------------------------------------------------- | ------------------------------ |
| 用户账号                     | 用户注册所在节点                                     | 仅 Matrix 身份/成员关系跨节点  |
| Agent 身份、runtime、session | agent 的 home node                                   | 其他节点只看到 agent card/状态 |
| Workspace、cwd、lease        | 执行 agent 的 home node                              | 只暴露逻辑 workspace 信息      |
| 房间消息、成员、历史         | Matrix 房间参与者 homeserver                         | Matrix 联邦按房间成员复制      |
| Task 台账与状态              | 未分配：创建者节点；已分配：owner agent 的 home node | 房间事件流 + 节点投影          |
| Claim / Lease                | 执行节点（task authority）                           | 权威事件写回房间/peer          |
| 审批                         | 请求发起/执行节点                                    | 房间事件/peer RPC 路由决定     |
| 审计                         | 各操作节点本地记录 + 房间可见关键事件                | 不做全量汇总                   |

- 任务派发到跨节点 agent 后，task authority 跟随 owner agent 的 home node；转派时发出权威转移事件，旧节点停止写入。
- Matrix 联邦是最终一致 DAG，不是全局线性锁；因此同一任务的状态变更、claim/lease 校验由 authority node 串行化并携带 `claimEpoch` 围栏，其他节点只做投影。
- 节点离线：其 agent 不可用，其负责的 task/approval 保持 pending，不做自动假完成；节点上线后按 Matrix 事件补同步。

房间任务事件内容草案（事件类型使用 `agentim.*` 命名空间，字段可按版本演进）：

```json
{
  "type": "agentim.task",
  "content": {
    "schemaVersion": 1,
    "taskId": "task-abc",
    "authorityNode": "node-b",
    "ownerAgent": "@claude-general-hp:node-b.agentim.test",
    "title": "检查 pipeline",
    "status": "pending",
    "dependsOn": [],
    "workspace": { "hostId": "node-b", "workspaceId": "ws_123", "provider": "folder" },
    "seq": 1,
    "prevEventId": "$...",
    "ts": 0
  }
}
```

- `authorityNode` 负责校验状态机/lease/`claimEpoch` 并递增 `seq`；非 authority 节点不得直接发 `agentim.task_state` 变更，只能提交请求或等待转发。
- 任务事件和聊天消息一样受 Matrix 房间成员权限约束；未入房节点看不到事件。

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
- **路径不跨节点共享**：workspace 是节点本地资源。任务/房间中只保存逻辑 workspace 引用（节点 + workspaceId/provider）；执行节点解析成本地路径。跨节点协作优先使用 `git` provider（repo URL + branch/worktree）或两边都挂载的共享目录；A 机绝对路径不能假设 B 机存在。建议引用结构：
  ```json
  {
    "hostId": "node-b",
    "workspaceId": "ws_123",
    "provider": "folder|git",
    "repoUrl": "https://...",
    "branch": "feat/x"
  }
  ```
  `path` 字段只在该 host 本地解析，不写入跨节点任务定义；需要共享目录时显式声明并在每个 host 上校验存在；
- 远端 runtime host 上配置 `AGENT_IM_WORKSPACE_ROOT` 后，远端 agent 的 cwd 使用该节点下的 `agents/<name>/`；旧式 `host_*` 远端 host 仍不支持显式 workspace 租约任务（`remote_host_unsupported`）；peer-hosted agent 在执行节点使用 `<root>/peers/<发起节点nodeId>/agents/<name>/`，带 `taskId` 的 turn 创建 `<root>/peers/<发起节点nodeId>/tasks/<taskId>/`（避免多个控制面节点同名 agent 的工作区冲突）；
- 已实现：本地节点 agent 默认 cwd、HTTP/TASK/ASSIGN 创建任务的自动 `tasks/<task-id>/` 工作区、远端 host/peer 的节点级 agent workspace、peer 任务子空间。

## 8. 分阶段落地建议

1. **Phase 0 spike**：双 Tuwunel 局域网联邦验证（server_name/DNS/证书/邀请/历史）——双向联邦消息已验证（见 §4.1）；UDP 组播发现、节点配对/执行与真实双实例 Tuwunel 端到端已实现验证。
2. **Phase 1 单安装包与 workspace root**：本地 workspace root、节点身份/配对/发现、peer 执行与 Agent 运行位置选择 UI、单安装包节点打包（`scripts/package-server.mjs` + installer，默认 in-process gateway）均已实现。
3. **Phase 2 房间联邦与跨节点任务**：跨节点任务/审批事件镜像（持久 outbox/inbox、幂等重试）、peer toolGate、peer 任务 workspace 已实现；独立 homeserver 联邦配置由 helper 提供，跨服房间自动复制作为后续扩展。
4. **Phase 3 运维与恢复**：节点备份/迁移、断线重连、历史可见性策略；暂不做全量 CRDT。

## 9. 迁移与兼容

- 现有实例的 `state.json` 使用 `server_name=localhost` 和 `@admin:localhost` / `@agent:localhost`；Tuwunel 的 `server_name` 写入数据库后不可原地修改。因此已有单机实例不能直接“变成联邦节点”，需要选择：
  1. 保留旧节点作为 legacy 单机节点（不参与联邦），通过导出/导入历史或桥接迁移房间；
  2. 新节点使用唯一 `server_name`（如 `node-<id>.agentim.local`）重新注册用户/agent；旧房间历史作为只读归档导入或保留在旧节点。
- 节点配置目录持久化：节点 NodeId 私钥、TLS 证书/CA、homeserver `server_name`、数据目录、workspace root；备份必须包含节点身份与 TLS/CA（否则配对和联邦关系失效）。
- 已有 agent 的自动迁移/导入工具留作后续扩展；V1 通过保留旧节点或重新初始化处理。

## 10. 待定问题

- 独立 homeserver 跨服房间/任务复制是否需要后续产品化：双 Tuwunel 联邦已验证可跑通，证书/配置生成有 `setup-node-federation.mjs` 辅助；V1 采用共享控制面 Matrix + peer 执行（ADR-014）。
- 跨节点用户身份是否需要单点登录，还是各节点本地账号 + Matrix 身份即可？
- 跨节点审批：peer 的 `claude`/`codex` toolGate 已支持回调控制面 gate；remote host（`host_*`）仍不支持 toolGate，是否需要统一？
- 节点间共享 agent 的默认策略与配额、以及 `member` 创建的 agent 是否默认对网络可见。
- `ip_range_denylist` 在 LAN 场景下的安全默认：建议只放开实际 LAN CIDR，并对 peer 发现/联邦端口做显式防火墙策略。

## 11. V1 已知限制与后续加固

- **传输安全**：peer RPC 为局域网明文 HTTP + 按方向 Bearer token，后续调用无 TLS/mTLS、证书 pinning 和防重放；配对 proof 仅覆盖握手。生产化需加 TLS/签名或复用受信任私网通道。
- **发现**：UDP beacon 未签名，可能被局域网主机伪造展示；发现会枚举所有非虚拟网卡接口组播（跨子网/VLAN 仍需手动填地址配对），并需放行 UDP 47890。
- **密钥存储**：`node.json` 私钥、`peers.json` token 仅靠文件权限（0600/chmod），Windows 需额外 ACL/凭据目录保护。
- **执行生命周期**：peer 远端 turn 不支持取消/中断传播，客户端超时不会保证执行节点终止 CLI；执行节点 runtime 缓存上限 200、会话/任务目录需后续清理策略。
- **事件同步**：outbox 上限 5000 条，无死信/告警 UI；`peer ping` 默认 15s，关闭后只在启动/来话时补发。
- **运行模式**：`AGENT_IM_GATEWAY=process` 不支持 peer-hosted agents（API 会拒绝指定 `peer:` hostId）；单安装包默认 `inprocess`。
- **范围边界**：显式 workspace 租约任务仅支持本机 runtime host；每节点独立 homeserver 的跨服房间/任务复制与自动迁移工具留作后续扩展（ADR-014）。
- **单安装包**：包含控制面/UI/node 网络/peer 执行/workspace，但仍需外部 Tuwunel/Matrix 与 Claude/Codex 等 CLI；独立 homeserver 联邦配置由 `scripts/setup-node-federation.mjs` 辅助。
