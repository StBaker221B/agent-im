# Matrix 通信中枢与层级联邦设计（ADR 草案 / 设计评审稿）

- 状态：**设计草案 v0，待评审**（@rsi-lead / @rsi-reviewer / @admin）；只写设计文档，未改产品代码。
- 角色：architect（@rsi-designer）；实现归 @rsi-coder，独立验证归 @rsi-reviewer；任务 `task-mxvbeygd-3fc979`。
- 依据：`docs/requirements.md` §7「大规模部署与 Matrix 通信中枢 / 层级联邦」、ADR-010、ADR-013、ADR-014、ADR-020、ADR-023、ADR-024；现状实现见 `docs/node-network-design.md`、`docs/decentralized-org-design.md`、`docs/deployment.md` §15、`app/decentralized/host.mjs`、`app/federation.mjs`、`app/federation-dns.mjs`、`app/node-federation.mjs`、`scripts/federation-setup.mjs`、`scripts/setup-node-federation.mjs`。
- 评审通过后：本文 §1 推荐结论与关键决策整理为 ADR-026 追加到 `docs/decisions.md`；实现合入时由实现/文档 owner 同步 `docs/requirements.md` §7 状态。

## 1. 结论先行

**推荐方案 B：适配层中枢网关（hub 角色复用同一安装包，只承载通信；边缘保持自治）。**

1. **中枢是可选角色，不是新控制面**：`role=hub` 只运行「Matrix homeserver（共享模式必需）/联邦入口 + 签名中继/快照缓存/离线队列/目录聚合/审计」，不创建 Agent、不跑 turn、不接收执行位置、不创建 workspace。ADR-023 红线用「配置默认 + 启动守卫 + API 拒绝 + 落库不可选 + 回归测试 + 审计」强制。
2. **边缘两档接入，不强制迁移**：
   - **S：共享中枢 homeserver**（轻，边缘不跑 Tuwunel；MXID 归属 hub server_name；hub 可见房间明文）。
   - **F：自有 homeserver + 经中枢联邦**（保留 server_name/主权；hub 只做 DNS/CA 委托 + 可选 8448 TCP 中继，不终止 TLS）。
   - 现有自组网 mesh 保持默认、原样可用；目标是「站点内仍 mesh、跨站点走中枢」的混合形态。
3. **控制面数据走「准权威」中枢**：组织账本/目录/任务事件/presence 的**真相仍是签名事件**（host/人类 Ed25519 签名不变）；中枢只做有序日志尾 + 快照缓存 + 压缩增量 + 批量拉取 + 离线队列 + 幂等去重。中枢不签名、不改写状态、不执行任务；被攻陷不能伪造账本/任务/目录。
4. **多级中枢**：树形 uplink（总部 hub ↔ 分支 hub ↔ 小组 hub/边缘）+ 保留横向 mesh；每级有 `hubId`/`epoch`/`headHash`；分支分区时子树可继续本地服务，恢复后按游标补齐。
5. **信任模型**：中枢是**半可信通信组件**（可宕、可慢、可被攻陷）。完整性靠签名链 + 账本锚点；机密性在共享 homeserver 模式下明确让渡给中枢（写入模式选择文档）；检测到异常 → `hub_quarantine` + 自动降级回 mesh + admin 切换中枢。
6. **§7 的「CA 按主机钉定 / 完整 SSRF」被本模式触发**：纳入 Phase 2/3 门槛（至少 hub 链路证书指纹钉定、禁重定向、DNS 解析一次 + 私网白名单）；未完成前 hub 模式仅限受管私网 + 可信中枢，不宣称可跨信任域/公网。
7. **v1 建议单租户中枢**（一中枢一组织）；多租户只做隔离/密钥/配额设计评估，是否实现交 @admin 拍板（§9 Q1）。

**为什么不选其他方案**

- 方案 A（纯 Matrix 联邦直连）只解决房间消息，组织账本/目录/任务事件/presence 仍要全 mesh 同步，且每边缘一台 Tuwunel 运维成本、Matrix 无原生多级联邦/透明中继，瓶颈没解决。
- 方案 C（中心化共享控制面）集中任务账本/审计/密钥与执行元数据，跟 ADR-023/宿主主权/离线自治冲突，超出「中枢仅通信」红线。

## 2. 范围与红线

### 2.1 In scope

- 保留现有自组网；新增可选 Matrix 通信中枢模式（大型组织/多分支/节点多）。
- 中枢仅承载通信：homeserver/房间消息/状态/在线/联邦/中继/目录快照缓存/任务事件中继。
- 边缘复用中枢 homeserver（模式 S）或自有 homeserver 经中枢联邦（模式 F）。
- 多级中枢（总部→分支→小组）形成网络之网络。
- 中枢发现/地址配置与邀请（补充 UDP 发现）。
- 准权威组织账本/目录快照、增量同步/压缩、缓存与批量拉取。
- 消息/状态/任务事件中继、离线队列、幂等去重、排序与冲突/一致性语义。
- Matrix `server_name`/DNS/CA（中心 CA/委托 CA）/Tuwunel 部署拓扑。
- 权限与信任模型（中枢被攻陷/不可信中枢/签名链）、审计与脱敏，含 §7 CA 按主机钉定/SSRF 触发项评估。
- 迁移（自组网→中枢、单体拆分）与兼容 lite/matrix 导出备份。
- 模式选择文档、部署与压测脚本。

### 2.2 Non-goals

- 不集中 Agent 执行/工作区/运行；中枢不运行 Agent runtime、不创建 workspace、不做任务调度。
- 不替代、不强制迁移现有自组网；未配置 hub 的部署行为与现状完全一致。
- 不做公网跨信任域开放联邦；不做未经 admin 批准的多租户公网暴露（多租户只做设计评估）。
- 不夹带 UI 重设计、i18n、飞书双向等无关范围。
- 不做 Matrix E2EE、不做 lite↔hub 桥接、不做全量 CRDT/多写者任务账本。

### 2.3 红线（ADR-023）与约束

- **红线**：hub 不含 Agent runtime/workspace/执行调度；`hostId` 永不为 hub；hub 宕机不影响边缘本机 Agent 执行（只影响跨节点通信）。
- 约束：Tuwunel 2.0、Node ≥ 22、现有 Matrix 协议与签名组织账本；当前以单部署单租户为主；测试/压测用隔离实例与临时数据目录，不触碰现有共享实例/端口（8790/8791/18991）；公开文档脱敏（无真实主机名/个人路径/凭据）；控制时间盒，分阶段交付。

## 3. 现状与瓶颈（事实基线）

| 维度 | 现状（自组网 mesh） | 规模瓶颈 |
| --- | --- | --- |
| 控制面同步 | 每个 host 与共享组织的每个 active host 点对点 `syncWithPeer`：增量 delta + per-peer ack + 3MiB 分片（4MiB 请求体上限），`/api/net/sync` 签名请求 | 连接/同步次数 O(N²)；per-peer ack 集合随事件增长 |
| 组织账本 | 每个成员 host 保存完整 `orgEvents` 并本地 `reduceOrg`；新 host 从任一 host 拉全量 | 全量账本扇出；引导慢；无压缩归档/快照锚点 |
| 目录 | 每个 host 发布签名快照，点对点交换；目录/用户拉取有 15s 缓存（`/api/net/users`） | 逐 host 拉取、无批量/无压缩；host 多时延迟与开销线性增长 |
| 发现 | UDP 47890 组播，仅同广播域；跨网段靠手动 seed/endpoint | 不跨 VLAN/无中继；大型组织多分支不可达 |
| Matrix 联邦 | 每 host 自己的 Tuwunel + 唯一 `server_name`；每 host 自签私有 CA，`ca-bundle.pem` 汇总所有活跃 host CA 经 `SSL_CERT_FILE` 信任；内置 DNS 应答/dnsmasq；8448 直连 | 每边缘一台 homeserver 的运维/资源成本；CA/DNS 逐节点分发；联邦连接数与拓扑扁平，无层级/中继 |
| 传输安全 | 仅字面量 link-local/metadata 拦截；`#signedFetch` 走默认 fetch（可重定向、无解析后 IP 钉定）；无每主机 CA 钉定（§7 M5 余项） | 跨信任域/多租户/中枢模式前必须补齐 |
| 离线 | 对端离线时事件留在发送方/持有方，重连后补；Matrix 侧由 homeserver 联邦重试 | 无中心离线队列/统一游标；多级拓扑缺失 |

**结论**：小规模同级局域网（约 ≤ 15–20 host，候选值，见 §5.11）继续用 mesh 足够；再大需要层级汇聚点，即本文的中枢。

## 4. 方案对比

### 4.1 方案 A：纯 Matrix 联邦直连（homeserver-centric）

- 拓扑：总部部署中心 Tuwunel（+ 中心 DNS/CA/反代）；分支/边缘保留自有 Tuwunel，与总部/彼此 Matrix 联邦；控制面数据继续现有 mesh 同步。
- 做法要点：扩展 `federation.mjs`/`federation-dns.mjs` 生成中心化 DNS/CA；`ip_range_denylist` 白名单；可能把 org/目录/任务事件塞进自定义 Matrix 房间事件。
- 优点：消息语义标准（Matrix DAG、重试、`/sync` 补同步、txnId）；实现量较小；复用现有联邦脚本与已测链路。
- 缺点：
  - Matrix 只覆盖房间事件。账本/目录/任务事件/presence 没有原生对应物：继续 mesh → 瓶颈没解决；塞进 Matrix 房间事件 → 受房间成员边界限制、无批量拉取/压缩/游标、强依赖 homeserver 可用性，还会把组织账本语义耦合到 Matrix 房间 DAG。
  - 多级中枢不是 Matrix 原生概念：联邦是扁平 server-to-server，『层级』只能靠 DNS/网络隔离，跨级消息仍要直连或额外代理。
  - 每边缘仍需一台 Tuwunel；共享 homeserver 实为方案 B 模式 S 的弱化版（没有缓存/中继/离线队列/准权威快照）。
  - 信任：中心 CA 若被中枢单方控制且无 CA 钉定，中枢可 MITM；无账本锚点/equivocation 检测。
- 适用：只要跨分支房间消息、节点数不大、能接受继续 mesh 的场景。

### 4.2 方案 B：适配层中枢网关（推荐）

- 拓扑：每级一个 hub 角色（复用同一安装包，`AGENT_IM_ROLE=hub`）；边缘可选模式 S（共享中枢 homeserver）或模式 F（自有 homeserver 经中枢联邦）；账本/目录/任务事件/presence 走 hub 中继/缓存协议；多级树形 uplink。
- 优点：
  - 通信全类统一收敛到层级：房间消息（Matrix）+ 控制面数据（签名中继/缓存），O(N) 边连接解决 O(N²) 瓶颈。
  - 快照 + 尾日志 + 批量/压缩直接针对现状的账本扇出、逐 host 目录拉取、引导慢。
  - 边缘保持自治与签名真相；灰度/回退简单（去掉 uplink 即回 mesh）。
  - 红线可强制（hub 角色守卫 + 测试）；多级/分支分区可继续本地服务。
- 缺点：新增协议/缓存/队列/审计面（复杂度中高）；共享 HS 机密性委托给中枢；需要 DNS/CA 委托与 §7 pinning；多级去重、equivocation 检测、CA 轮换要仔细设计。
- 适用：目标形态。

### 4.3 方案 C：中心化共享控制面（hub = 共享 Agent IM server）

- 拓扑：hub 运行完整 `app/server.mjs` + 状态/任务/审计/Matrix；边缘只留 runtime 或浏览器。
- 优点：实现最直接、强一致、运维简单（早期 centralized 分支已验证）。
- 缺点：集中任务账本/审计/密钥/执行元数据，违反「中枢仅通信」红线；边缘离线/主权丧失；单点故障影响全部 Agent；多租户是另一套大工程。
- 结论：不采纳；仅作为未来多租户 SaaS 化对照，不属于本需求。

### 4.4 取舍表

| 维度 | A 纯 Matrix 联邦 | **B 适配层中枢（推荐）** | C 中心化控制面 |
| --- | --- | --- | --- |
| 实现复杂度 | 低–中（扩联邦脚本） | 中–高（hub 角色 + 中继/缓存/队列） | 中（复用旧分支但需重做隔离） |
| 覆盖数据面 | 仅房间消息 | 房间 + 账本/目录/任务事件/presence | 全部（但含执行元数据） |
| 规模/连接 | 消息联邦 OK；控制面仍 O(N²) | O(N) 边连接 + 层级汇聚 | 集中式，单点容量 |
| 离线自治 | 中（联邦重试，控制面靠 peer 重连） | 高（本地 mesh + 边缘 outbox + 分支子树自治） | 低（hub 宕全停） |
| 信任/主权 | 中（中心 CA 风险，无锚点） | 高（签名真相 + 锚点 + 可切换中枢；共享 HS 有明文让渡） | 低（全集中） |
| 中枢被攻陷影响 | 高（若 CA 无钉定可 MITM） | 中（完整性不受损；共享 HS 机密性受损；可检测/隔离） | 极高 |
| 迁移成本 | 中（要改拓扑/DNS/CA） | 低–中（增量可选；mesh 保留可回退；老节点 server_name 不变） | 高（需重构） |
| 运维成本 | 中（每边缘 Tuwunel 照旧 + 中心 CA/DNS） | 中（每分支一个 hub + 委派 CA/DNS） | 低（单点）但风险集中 |
| 多级扩展 | 弱（非原生） | 强（树形 uplink + 横向 mesh） | 弱/不需要 |
| ADR-023 红线 | 兼容 | 兼容（守卫强制） | 冲突 |
| 时间盒风险 | 低但可能白做 | 中（需分阶段、先 P1 最小链路） | 高（范围失控） |

## 5. 推荐架构详设（方案 B）

### 5.1 角色与模式

| 角色 | 组件 | 允许 | 禁止 |
| --- | --- | --- | --- |
| `mesh`（默认，现状） | 现有 app + 本地 Tuwunel | 一切现有能力 | —（无 hub 行为） |
| `edge`（边缘：员工机/分支执行主机） | 控制面 + gateway + runtime + workspace；本地 Tuwunel（模式 F）或使用 hub homeserver（模式 S） | 本机 Agent 执行、本地 mesh、按 uplink 与 hub 同步 | 不充当中枢 |
| `hub`（中枢） | hub relay（签名同步/中继/缓存/离线队列/目录聚合/presence/审计）+ 可选 Tuwunel homeserver（模式 S 必需；纯中继可省）+ 可选 DNS/CA 委托辅助 | 通信中继、缓存、快照、批量拉取、审计 | **禁止**：创建 Agent、gateway/runtime/turn、workspace、toolGate、remote exec 目标、任务调度、`/api/peers/*` |

- 配置：host 级 `AGENT_IM_ROLE=mesh|edge|hub`（默认 `mesh`）；hub 级 `AGENT_IM_HUB_ID`、`AGENT_IM_HUB_PARENT`（可选 uplink 列表）、`AGENT_IM_HUB_LISTEN`；组织级签名事件 `org.hub.set` 登记 hub 列表（`hubId`、endpoint、公钥、TLS/CA 指纹、父级、scope、epoch）。
- **红线守卫（实现验收项）**：`role=hub` 启动即禁用 runtime/gateway/turn/exec 路径；API 层直接 403 `hub_role_forbidden`；`hostId` 选择/组织远程执行 allowlist 永不包含 hub host；尝试调用写审计 `hub_redline_denied`；单测 + 冒烟验证（T-HUB-1）。
- 模式选择：每 host 显式配置，不自动把现有 mesh 节点改成 hub；默认建议文档给出「何时用 mesh / S / F / 多级」决策表（Phase 1 产出 `docs/deployment.md` 增补或独立模式选择文档）。

### 5.2 拓扑与数据流

```
                       ┌────────────── 总部中枢 HQ hub ──────────────┐
                       │ Tuwunel(homeserver) + hub relay/cache       │
                       │ DNS/CA 委托（org root CA）                   │
                       └──────▲─────────────────────────▲────────────┘
            签名 hub link + TLS 指纹钉定        签名 hub link + TLS 指纹钉定
         ┌────────────────┴──────────┐     ┌────────────────┴──────────┐
         │ 分支 A hub（branch-a）     │     │ 分支 B hub（branch-b）     │
         │ homeserver + relay/cache  │     │ homeserver + relay/cache  │
         └───▲─────────▲────────┬────┘     └───▲─────────▲────────┬────┘
     签名  │         │         │               │         │         │
        edge-1    edge-2    edge-3          edge-4    edge-5    edge-6
   （模式 S 共享 HS 或模式 F 自有 HS 联邦；边缘保留本地 agent/workspace/mesh）
```

数据流：

1. **房间消息**：模式 S 走 edge → hub homeserver C-S API（`/sync`、`send`、`media`）；模式 F 走 edge Tuwunel ↔ hub/其他 homeserver 的 Matrix 联邦（hub 仅 DNS/CA 委托 + 可选 L4 TCP 中继）。
2. **账本/目录/任务事件/presence**：edge → 上级 hub `push`（签名 + 幂等 id）；hub 持久化到 per-org 日志 + 快照；edge `pull`（游标 + streams + 压缩 + 分页）。分支 hub 向上级 hub 转发增量、向下级/边缘扇出；原事件签名保留，每跳加转发信封签名。
3. **发现/邀请**：hub endpoint 由配置/邀请链接/二维码/账本 `org.hub.set` 提供；UDP 47890 仅本地 mesh 补充；`attach` 流程见 §6。
4. **执行位置**：仍是本机 / `peer:<nodeId>` / `org:<hostId>`；hub 永不作为执行目标。

### 5.3 Matrix 层：两种边缘接入与 server_name/DNS/CA

| 维度 | 模式 S：共享中枢 homeserver | 模式 F：自有 homeserver + 经中枢联邦 |
| --- | --- | --- |
| 适用 | 普通分支/员工机、轻量；接受 hub 可见房间明文 | 高敏感分支、要求 hub 离线仍能本地联邦/保留 server_name 主权 |
| 本地 Tuwunel | 不需要（边缘控制面连 hub C-S） | 需要（复用 `federation.mjs`） |
| MXID / server_name | `@...:<hub server_name>`（如 `hq.corp.example`、`b1.hq.corp.example`）；hub 为 edge 分配 localpart 命名空间（如 `h-<hostId>-...`）防冲突 | `@...:<edge server_name>`（如 `e-01.b1.hq.corp.example`） |
| DNS | hub DNS 应答自身与子域 | 分支 hub 应答 `*.b1.hq.corp.example`；edge Tuwunel resolver 指向 hub DNS（沿用自定义 resolver/内置应答器） |
| CA | hub TLS 证书由 org root CA 或上级委托 CA 签发 | org root CA → 分支委托 CA（`pathLenConstraint=1` + `nameConstraints: DNS:.b1.hq.corp.example`）→ edge leaf（90–365 天） |
| 联邦路径 | 无（同一 homeserver） | edge↔edge 可达时直连；不可达经 hub **L4 TCP 中继**转发 8448（不终止 TLS、不解析 Matrix 载荷）；hub homeserver 也可作为房间成员参与共享房间 |
| hub 宕机 | 房间消息不可用；边缘本地 outbox 按 txnId 重试；本地 Agent 执行与本地 mesh 不受影响 | 本地/直连联邦房间可继续；跨 hub/其他分支延迟；账本/任务中继队列在边缘本地保留 |
| 机密性 | hub 数据库含房间明文与 Matrix token（与非 E2EE 一致）→ 明确让渡给中枢 | hub 仅见元数据/控制面事件（TLS 端到端 + 钉定） |
| 迁移 | 仅新节点可选（共享 HS 分配新 MXID） | 老节点保留；`server_name` 不可变 |

**说明（避免过度承诺）**：Matrix 没有标准的「透明经中间 homeserver 联邦」。所谓「经中枢联邦」在本设计中明确落地为：DNS/CA 委托 + 可选 L4 TCP 中继（中枢不参与 Matrix 逻辑层）+ 可选 hub homeserver 作为房间成员。不做自定义 Matrix federation 代理协议。

**CA/信任锚**：

- 组织根 CA（HQ 生成/托管；私钥不进 edge）；委托 CA 由根 CA 签名并带 name constraints；leaf 短期 + 自动续期；轮换留 7 天重叠窗口并在到期前 30 天告警。
- 账本 host 记录扩展可选字段：`role`、`matrixServerName`、`matrixPort`、`matrixCaCert`、`caFingerprint`、`tlsCertFingerprint`、`relayEndpoint`、`hubId`、`hubParent`、`hubEpoch`。edge 只信任账本中 active hosts/hubs 公布的 CA/指纹；**不信任 hub 单方推送的 CA**。
- Tuwunel 拓扑：hub 建议独立主机/VM（systemd 或容器/WSL 模板），`SSL_CERT_FILE` 指向 bundle；`ip_range_denylist` 只对受管私网 CIDR 放开；候选资源基线 2 vCPU / 4 GB / 50 GB SSD（待压测，见 §5.11）；homeserver DB 纳入 hub 备份。

### 5.4 组织账本、目录与准权威快照

- **账本不变量不变**：事件仍由人类 master/admin（多签）或 host 私钥签名，所有节点本地验签 + `reduceOrg`；hub 不持有人类/host 私钥，不生成 `org.*` 事件。
- **准权威**：hub 为每 org 维护有序日志（`hubSeq` 单调递增，仅用于传输/游标）+ 周期快照 `{hubSeq, stateDigest, eventHeadHash, events[]}`。快照是缓存不是真相：edge 应用前仍验签并按现有 DAG/`(lamport, ts, id)` 规则归约；缺父事件进入 pending。
- **增量/压缩/批量**：`pull({sinceHubSeq, cursors})` 合并返回多个 stream（ledger/directory/task/presence）增量；HTTP `Content-Encoding: gzip`（可协商 br/zstd）；单请求 ≤ 3MiB 分片（沿用 4MiB body 上限），`more + cursor` 分页；目录按 `(hostId, sinceSeq)` 批量拉取。
- **归档**：旧事件按段压缩归档（快照 + 尾日志）；新 host 引导 = 压缩快照 + tail，替代全量拉取；`stateDigest`/`eventHeadHash` 校验一致后应用。
- **目录缓存**：每 host 签名快照保留最新 + 最近 N 版（回滚/排障）；hub 聚合视图带 TTL；超过 `updatedAt + ttl` 标 `stale`（候选：在线 5 分钟 / 离线 24 小时展示）；`private` 永不入快照（沿用）；权限判定仍由边缘本地账本/房间成员做，hub 缓存不授权。
- **新增账本事件**：`org.hub.set`（admin 签名；登记/切换/移除 hub、父子关系、epoch 递增、主备）；`hub.checkpoint`（admin 签名锚点：hubId、epoch、hubSeq、headHash、时间；用于 equivocation 检测，可选周期/手动）。旧节点忽略未知可选字段仍可归约；未配置 hub 时行为与现状一致。

### 5.5 中继、离线队列、幂等、排序与冲突语义

**统一事件信封（hub 中继层）**：

```json
{
  "id": "sha256(canonical(event)) 或 (originHostId, stream, seq)",
  "kind": "org|directory|task|presence|room_intent",
  "orgId": "org_...",
  "originHostId": "host_...",
  "scope": "branch/group 可选",
  "seq": 1,
  "ts": 0,
  "payload": {},
  "sig": "ed25519(origin keys)"
}
```

hub 只在外面加 `relay: { hubId, hubSeq, receivedAt, sig }`，不改原事件/原签名；转发保留原事件。

| 数据 | 真相/作者 | 排序 | 冲突/一致性 | 投递语义 | 离线/保留 |
| --- | --- | --- | --- | --- | --- |
| 房间消息/房间状态 | Matrix homeserver（模式 S：hub；模式 F：origin edge HS） | Matrix room DAG + `origin_server_ts`/event_id；状态走 Matrix state res | Matrix 原生；`txnId` 幂等；客户端/网关去重 | at-least-once + 去重 | homeserver 持久事件；重连 `/sync` 按 since 补齐；模式 S 发送失败进边缘 outbox 重试 |
| 组织账本 `org.*` | 签名者（人类 admin 多签 / host） | 现有 DAG + `(lamport, ts, id)` 确定性归约；`hubSeq` 仅传输游标 | 非法/过期/越权/缺父拒绝或 pending（现状） | at-least-once + id 去重 | hub 持久保留（snapshot 后归档）；不静默丢 |
| 目录快照 | 各 host 签名快照 | per-host `seq` 单调；忽略旧/重复快照 | 新于旧才应用；`private` 永不发布 | at-least-once + 按 `(hostId, seq)` 覆盖 | 最新 + N 历史版本缓存；stale 标记 |
| 任务事件 | **authority host 单写者**，事件带 `taskId/authorityHostId/seq/prevEventId/claimEpoch` + host 签名 | 按 `(taskId, authorityHostId, seq)`；乱序进 pending | 旧 authority/旧 epoch 拒绝；同 seq 不同内容 → `authority_conflict` 审计并拒绝后者；hub 不改任务状态 | at-least-once + 去重 | 有界队列（候选 72h / per-edge 配额）；满则背压 507/429，不丢 |
| presence/在线 | 各 host 签名心跳 | 最新 `ts`；TTL（候选 30s） | LWW / 过期=未知；best-effort | 可丢 | 不持久（短 TTL 内存/可选快照） |
| org admin/policy（含 `org.hub.set`） | admin 多签 | 同账本 | 同账本多签/epoch 规则 | at-least-once + 去重 | 同账本 |

- **幂等**：事件 id = canonical JSON 哈希（沿用现有事件 id 模型）；重试同 id；hub 每 stream 去重（ledger/task 永久按日志去重；presence 窗口去重；通用 LRU 候选最近 100k id / 24h）；重复请求返回 `{duplicate: true, cursor}`。
- **离线队列**：hub 侧按 edge cursor 保留未 ack 事件；每 edge 有界配额（候选 64 MB / 20k 条，可配）；超限背压 429/507 + 告警；优先级 `admin/ledger > task > room_intent > directory > presence`；队列满只允许丢最低优先级并审计，ledger/task 不丢。hub 离线：edge 本地 outbox 持久化 + 指数退避重试；本地 mesh 继续。
- **顺序**：不做全局全序；每流保序（per origin host `seq` / per task / per room）；跨流最终一致；跨级只用原事件 `seq` + 签名，不依赖某级 `hubSeq`。
- **限流/背压**：per-edge/per-stream 令牌桶；慢消费者独立队列 + 游标，不阻塞其他 edge；请求体 4MiB 上限沿用。
- **存储（尊重 ADR-004）**：v1 仍用 JSON/JSONL 分段 + hub 进程内单写者串行；不引入 SQLite/Postgres。若压测证明 JSON 成为瓶颈，先单独提 ADR 再评估，不在实现中默默引入数据库。hub 数据目录与 edge 数据目录分离并纳入备份。

### 5.6 权限与信任模型

- **密钥**：hub 有 Ed25519 `hubId` 密钥 + TLS 证书；`org.hub.set` 记录公钥/指纹/父级/epoch；epoch 单调递增，边缘拒绝旧 epoch 的 hub（fencing）。`org.hub.set` 按现有 admin 规则（单管理员可直接落账；多管理员走协同签名，沿用现状）。
- **链路认证**：edge↔hub 双向签名请求（沿用 `/api/net/*` 的 `X-AgentIM-Host/Ts/Sig` + nonce/时间窗模式）+ TLS 证书指纹钉定（= 账本记录）；模式 S 的 Matrix token 走现有 secrets，不入日志/审计。
- **信任假设**：

| 假设 | 中枢能做什么 | 设计保证它不能做什么 | 检测/恢复 |
| --- | --- | --- | --- |
| 诚实但可故障 | —（正常中继/缓存） | — | 心跳/游标/重试/降级 |
| 半可信（受管组织内） | 读缓存/中继数据；延迟/丢弃；共享 HS 时读房间明文 | 伪造 org/admin 事件、任务状态、目录快照（需签名）；单方改其他 host CA 列表 | 验签 + 账本；审计 |
| 被攻陷 | 上述 + 任意篡改缓存/重放/拒绝服务/元数据窥探 | 伪造签名事件（账本/任务 authority/目录）；读取 workspace/runtime/执行数据（不在 hub）；把自己变成执行目标（红线守卫）；改账本需 admin 私钥 | 每个 pull 响应带 `headHash`；edge 记录已知 head；多 uplink/本地 mesh 对比；周期 `hub.checkpoint` 锚点写入账本；不一致 → `hub_quarantine` 告警 + 自动降级回 mesh + 通知 admin；`org.hub.set` 切换备用/新 hub（epoch+1）+ 吊销旧证书 + 重新引导快照 |

- **共享 HS 的明文边界**：模式 S 等于把该分支的 Matrix 机密性委托给中枢（homeserver 管理员理论上可读库/代身份）；在模式选择文档中显著说明；敏感分支用模式 F；v1 不做 E2EE。
- **审计与脱敏**：hub 审计事件 `hub_relay_push/pull/attach/invite/deny/quarantine/queue_drop/redline_denied/hub_checkpoint`，字段仅 orgId/hostId/hubId/stream/计数/字节/结果/错误码，不含消息正文、token、secret、事件 payload；edge 记 `hub_delivery/degrade`；日志过 `npm run check:redaction`；错误响应不泄露内部路径与密钥；hub 审计支持 admin 导出（按租户/org 过滤）。

**§7「CA 按主机钉定 / 完整 SSRF」触发项评估**（任务要求显式评估）：

- **触发判定**：本需求正是 §7 列出的触发条件（未来 Matrix 中枢模式 / 对外暴露端点 / 多租户）；不做则该模式只能在受管 LAN + 完全可信中枢下使用。
- **范围**：
  1. 账本钉定每 host/hub CA 与 TLS 证书指纹（`caFingerprint`/`tlsCertFingerprint`），建连时校验（含自签/私有 CA 场景）；
  2. `#signedFetch` 与 hub/Matrix 出站客户端**禁止重定向**；
  3. DNS 解析一次并钉定 IP，拒绝 loopback/link-local/metadata；私网按组织部署白名单（CIDR）；
  4. Tuwunel 联邦信任从「`SSL_CERT_FILE` 全局 bundle 盲信」升级为按 server_name/账本分域校验（链 + 指纹）；CA 轮换有重叠/过期处理；
  5. hub 作为请求发起方同样校验 edge（对称）；
  6. 审计/错误/日志脱敏。
- **排期**：Phase 2 先落 ①②③（hub link 与 signedFetch）；Phase 3 落 ④⑤；**未完成前 hub 模式仅限受管私网 + admin 知情的可信中枢**，不宣称公网/跨信任域/多租户安全。
- **验收**：伪 CA/伪证书、重定向、DNS rebinding、metadata/loopback 目标均被拒绝（T-HUB-10）。

### 5.7 多租户中枢（仅设计评估，不实现）

- **v1 建议**：一个中枢服务一个组织/租户（单租户）；多 org 共用物理 hub 属 Phase 4+，由 @admin 拍板。
- **若实现，隔离维度**：`tenantId` 贯穿数据目录/日志/快照/队列/限流/配额/审计；每租户独立 CA/密钥（可选落盘加密）；独立管理面（各自 admin，无跨租户 admin）；配额（存储/连接/消息速率/队列/目录条数）；共享 homeserver 场景**每租户独立 Tuwunel 实例/DB**（Tuwunel 单 `server_name` 不提供原生多租户隔离，不建议共用一个 server_name）。
- **主要风险**：跨租户泄漏、资源噪声、密钥/CA 混用、联邦 server_name 混用、审计串租户；成本高。→ 建议维持 non-goal，Phase 4 评估。

### 5.8 失败模式与对策

| # | 失败模式 | 影响 | 对策/降级 | 验证 |
| --- | --- | --- | --- | --- |
| F1 | 中枢宕机（单级） | 模式 S 房间消息不可用；中继/同步暂停 | 边缘本地 outbox 持久化重试；本地 Agent/本地 mesh 继续；恢复后游标补齐；hub 备份恢复 | T-HUB-3/8/11 |
| F2 | 中枢慢/过载 | 同步延迟增长 | per-edge 限流 + 有界队列 + 背压 429/507；低优先级丢弃（presence→directory）；优先 ledger/task/admin | T-HUB-8/12 |
| F3 | 中枢被攻陷/作恶 | 机密性/可用性受损、元数据泄漏 | 完整性靠签名 + 账本锚点；`headHash` 不一致 → `hub_quarantine` + 降级 mesh + 告警；`org.hub.set` 切 hub（epoch+1）+ 吊销证书 | T-HUB-10 |
| F4 | 上下级链路分区 | 跨级延迟 | 分支 hub 子树自治 + 向上队列；恢复按游标补；去重防重放 | T-HUB-9 |
| F5 | 双 hub/脑裂 | 两 hub 都宣称主 | `org.hub.set` epoch fencing：只接受账本最新 epoch 且 active 的 hub；旧 hub 请求 403 `hub_epoch_stale` | T-HUB-5/10 |
| F6 | 目录缓存过期/陈旧 | 显示旧 Agent/成员信息 | TTL + `stale` 标记；权限判定永不用缓存授权；`seq` 单调校验 | T-HUB-6 |
| F7 | 队列/磁盘满 | 投递失败 | 有界配额 + 优先级丢弃（仅低优先级）+ 审计 + 告警；ledger/task 背压不丢 | T-HUB-8 |
| F8 | 重试/重放/重复投递 | 重复应用 | 事件 id 幂等去重 + ack 游标 + nonce/时间窗 | T-HUB-7/8 |
| F9 | 任务事件冲突/伪 authority | 任务状态被覆盖 | authority host 签名 + `seq/claimEpoch`；hub 不改状态；冲突记录 `authority_conflict` 并拒绝 | T-HUB-7 |
| F10 | CA/证书过期或轮换失败 | 联邦/链路断 | 账本分发新旧 CA/指纹 + 7 天重叠 + 30 天告警 + bundle 自动重建 | T-HUB-4/10 |
| F11 | server_name 冲突/劫持 | 身份冒用 | 账本唯一性校验（现 `dnsRecordsFromHosts` 冲突拒绝）+ 指纹钉定 | T-HUB-2 |
| F12 | SSRF/重定向/DNS rebinding | 内网探测/数据外泄 | §7 项：禁重定向 + 解析一次 + IP 校验 + 私网白名单 | T-HUB-10 |
| F13 | hub 被误用为执行节点 | 违反红线 | 角色守卫 + API 403 + 执行位置排除 + 审计 + 回归测试 | T-HUB-1 |
| F14 | 多级环路/重复转发 | 风暴 | v1 只允许树形 parent 关系（每子一个主父，备父只做故障切换）；事件 id 去重 + hop/path 记录 + TTL | T-HUB-9 |
| F15 | 时钟偏差 | 排序异常 | 排序不依赖墙钟（seq/lamport/hubSeq）；`ts` 仅展示 | T-HUB-5/7 |
| F16 | 边缘数据恢复后游标回退 | 重复/漏 | 已 ack id 去重；游标与本地账本校验后重同步 | T-HUB-11 |

### 5.9 回滚与 Kill criteria

**回滚**：

- 任一边缘：移除 uplink/设 `hub.enabled=false` → 自动回退现有 mesh 同步（组织账本/endpoint 仍在账本中）；hub 缓存可丢弃并重建（非真相）。
- 分级切换：`shadow（只镜像不切流量）→ 双读对账（digest 一致）→ hub 为主 + mesh 兜底 → 可选减少 mesh peer`，每一步都可退回上一步。
- 模式 S 边缘：`server_name` 归属 hub，不能原地迁回自有 HS（不可逆选择）；回滚 = 继续用共享 HS，或新建自有 HS 实例 + 导出/重建（明示成本）。
- 中枢切换：`org.hub.set` epoch+1 → 新 hub；旧 hub 证书吊销；边缘清理缓存后重新引导快照。

**Kill criteria（触发即收窄或停止，需 @rsi-lead / @admin 决策）**：

1. 隔离压测显示 hub 模式在目标规模下相对 mesh 无显著改善，或达不到 §5.11 候选基线的 50%（如 hub 同步 p95 > 5s 或队列无法在 1h 内排空）。
2. 信任/红线无法用可维护的方式保证（如守卫/签名校验测试反复失败，或需要 > 2 个新存储/协议子系统仍不稳定）。
3. @admin 判定共享 HS 的机密性让渡不可接受，且模式 F 的 DNS/CA/中继运维成本也不可接受。
4. 时间盒连续两阶段超出预估且无可用演示（P1 无法在可接受时间内通过 T-HUB-1/2/3）。
5. 结构复杂度超出团队维护能力（例如新增协议/存储面导致现有 mesh 回归不稳定）。

### 5.10 迁移与兼容

- **自组网 → 中枢（推荐路径）**：现有 org 账本不变 → 部署 hub（独立主机/VM，同一安装包 `AGENT_IM_ROLE=hub`）→ admin 签 `org.hub.set` 登记 hub → 边缘加 uplink，先 `shadow` 镜像/对账 → 切为主用（mesh 保留 fallback）→ 可选降低 mesh 同步频率/peer 数。不重置账本、不改 `server_name`（模式 F）。
- **单体拆分**：hub 角色可单独部署到新主机；原单体主机保留为自有 HS 的边缘（`role=edge`），或新建 hub homeserver（新 `server_name`）并让新节点用模式 S；旧 `localhost` 实例可继续 legacy/edge，或按 `scripts/migrate-to-federation.mjs`（既有导出归档）迁移，需明确 `server_name` 不可原地修改。
- **lite**：lite 无 Matrix，不参与 hub；不改 `decentralized-restore` 与导出格式；不做 lite↔hub 桥接（non-goal）。
- **导出/备份**：edge 备份不变（含本地 outbox/缓存）；hub 备份包含 homeserver DB（模式 S）+ hub relay 数据（日志/快照/队列/密钥/证书）；恢复后 edge 按游标重同步；备份/审计脱敏规则沿用。
- **向后兼容**：未设置 `AGENT_IM_ROLE` 的节点行为与现状完全一致；旧节点忽略 hub 相关可选字段；`org.hub.set` 未出现时不启用任何 hub 逻辑。

### 5.11 规模基线与压测（**候选数值，必须压测验证**）

以下为**设计候选基线**，不是承诺值；实现前后必须用隔离压测脚本验证并回填实测值；未达标不得宣称支持该规模。

| 指标 | 候选基线 | 说明/验证方式 |
| --- | --- | --- |
| mesh 现状适用上限 | ≤ 15–20 hosts/org（同级 LAN） | 超过时建议中枢；用现有 mesh 压测对照 |
| 单分支中枢边缘数 | ≤ 200 edges | 心跳/同步连接/队列；隔离实例 N=50/100/200 |
| 单组织规模 | ≤ 20 分支中枢、≤ 2,000 节点 | 3 级拓扑（HQ→2 分支→合成 edge） |
| 房间数 | ≤ 20,000 rooms/org（模式 S 单 hub） | Tuwunel + relay 元数据 |
| 目录规模 | ≤ 200 hosts × 200 agent cards（≤ 40k cards/org） | 批量拉取 + 增量 |
| 消息吞吐（per branch hub） | 峰值 50 msg/s（10 分钟）、稳态 10 msg/s | 合成发送 + `/sync` 消费；记 p95/p99 |
| 控制面事件吞吐 | 峰值 100 events/s、稳态 20 events/s（账本+任务+目录） | push/pull 压测 |
| 同步延迟 | 域内（edge↔分支 hub）p95 ≤ 2s；跨级（分支↔总部）p95 ≤ 5s | 带时间戳探针 |
| 离线恢复 | 断网 1h 后 10k 条队列 ≤ 5 分钟排空 | kill/恢复演练 |
| presence TTL | 30s（可配） | 心跳丢失→未知 |
| 队列/存储保留 | 队列候选 72h / 64MB per edge；账本/task 事件随 org 保留 + 归档 | 配额与背压测试 |
| 单分支 hub 资源候选 | 2 vCPU / 4 GB RAM / 50 GB SSD；relay 进程常驻 ≤ 512 MB | 压测时观测；可上调 |
| 压缩效果 | 账本/目录增量 gzip 后体积 ≤ 原 30%（候选） | 对比实测 |

**压测脚本（计划）**：`scripts/hub-loadtest.mjs`——在临时数据目录/随机端口起 1 hub + N 合成 edge（签名身份、合成账本/目录/任务/消息事件），覆盖 push/pull 吞吐、p95/p99 延迟、内存/磁盘/队列深度/背压、断网重启恢复；默认不触碰现有 8790/8791/18991 与生产数据；输出 JSON + markdown 报告（脱敏归档）。

## 6. 接口契约草案（最小，供 P1/P2 拆任务）

- 所有 hub 端点走签名请求（`X-AgentIM-Host`/`Ts`/`Sig` + nonce/时间窗，沿用 `/api/net/*` 校验模型）+ TLS 指纹钉定；错误码：401（签名/身份）、403（org/epoch/角色越权）、409（冲突）、413（过大）、429（限流）、507（队列满）。
- `GET /api/hub/v1/info`：hubId、orgId、role、epoch、parent、server_name、证书指纹、支持 stream/版本、headHash、负载摘要。
- `POST /api/hub/v1/invite`（admin）/ `POST /api/hub/v1/attach`：邀请（orgId、inviteId、code、expiry、hubId）与加入（新 edge 提交 host 信息/公钥/证书指纹）；返回 hub 配置、父级/兄弟提示、压缩快照引导（或引导游标）。
- `POST /api/hub/v1/push`：`{orgId, stream, events[], ackCursor?}` → `{accepted[], duplicates[], rejected[{id,code}], cursor, headHash}`；幂等。
- `POST /api/hub/v1/pull`：`{orgId, sinceHubSeq, cursors:{directory:{hostId:seq}, tasks:{taskId:seq}}, streams:[...], limitBytes?}` → 压缩增量 `{events[], directory[], presence[], cursor, hubSeq, headHash, more}`。
- `POST /api/hub/v1/heartbeat`：edge → hub 在线/负载/版本；响应上级/关键告警（不代替 pull）。
- `GET /api/hub/v1/presence?orgId=`：聚合在线视图（带 TTL/采集时间）。
- 事件类型：`org.hub.set`、`hub.checkpoint`（入账本，admin 签）；`task.*` 原样透传；`presence.heartbeat`（不入账本）；目录快照结构不变。
- Matrix：模式 S 走现有 C-S API（/sync、send、media）；模式 F 走现有 federation 配置 + 委托 CA/DNS + 可选 L4 relay；不新增自定义联邦协议。
- 管理面：`org.hub.set` 复用 `/api/dec/orgs/:id/*` 产品 API 与 admin 权限；hub 切换/吊销写审计。

## 7. 分阶段排期

| 阶段 | 内容 | 依赖 | 建议 owner | 主要风险 | 退出/验收 |
| --- | --- | --- | --- | --- | --- |
| P0 设计评审 | 本文档评审；@admin 回答 §9 开放问题（可先按建议默认） | — | @rsi-designer（稿）/ @rsi-lead（组织评审）/ @rsi-reviewer / @admin | 范围膨胀（多租户/公网提前塞入） | 评审通过 + 决定 v1 范围与模式默认 |
| P1 Hub 角色与最小链路 | `AGENT_IM_ROLE`、红线守卫、hub 配置/info/attach/invite、签名同步骨架、共享 HS 接入（模式 S 最小收发）、审计与脱敏；模式选择文档初稿 | P0 | @rsi-coder 实现；@rsi-reviewer 验证；@rsi-designer 契约澄清 | 红线被绕过；现有 API 暴露执行入口；与现有 mesh 回归冲突 | T-HUB-1/2/3 + 现有 app/engine 回归全绿；隔离实例可演示 |
| P2 快照/缓存/中继 | 账本快照+尾日志+归档、目录批量/缓存/stale、任务事件中继、离线队列/背压/去重、presence、压缩分片、§7 ①②③（pinning/禁重定向/DNS+IP 校验） | P1 | @rsi-coder；@rsi-reviewer；@rsi-designer | 一致性/去重边界；存储增长；安全绕过 | T-HUB-5/6/7/8、T-HUB-10（①②③部分） |
| P3 层级与自有 HS 联邦 | 多级 uplink/父子转发、模式 F 委托 CA/DNS + L4 relay、§7 ④⑤、equivocation/checkpoint、hub 备份恢复、hub 切换 | P2 | @rsi-coder；@rsi-reviewer；@rsi-designer | CA/DNS 委托与轮换运维；分区重放/环路；M5 改造波及现有 federation | T-HUB-4/9/10 + 现有 federation 测试回归 |
| P4 压测与评估 | `hub-loadtest.mjs`、基线调优、多租户设计评审、跨组织 peering 仅评估、模式选择/部署/压测文档定稿 | P2/P3 + @admin 决定 | @rsi-lead / @rsi-designer / @rsi-coder / @admin | 压测不达标；范围蔓延 | T-HUB-11/12 + 压测报告 + 多租户/跨组织决策记录 |

- 时间盒建议：每阶段单独立任务并设上限（建议 P1/P2 各 1–2 天内先出可演示最小件，具体由 @rsi-lead 排期）；P1 红线/安全验收不过不进入 P2；每阶段可独立停止/回滚。

## 8. 可测试验收口径（T-HUB）

测试环境：隔离实例 + 临时数据目录 + 随机端口（不触碰 8790/8791/18991 与生产数据）；自动化优先（node --test），证据脱敏归档。

| 编号 | 验收点 | 方法/证据 |
| --- | --- | --- |
| T-HUB-1 | hub 红线：`role=hub` 拒绝创建 Agent/turn/exec/peer/toolGate；永不进入执行位置；写 `hub_redline_denied` 审计 | 单测 + HTTP 试探 403 + 启动守卫日志 + 审计断言 |
| T-HUB-2 | hub 配置/发现/邀请/attach：签名/邀请码/过期/重复；证书指纹不匹配拒绝；server_name 唯一性 | 集成测试（隔离 hub+edge） |
| T-HUB-3 | 模式 S：edge 无本地 Tuwunel 经 hub 收发消息/媒体；hub 重启持久；hub 断连时 outbox 重试且不重复 | 2 进程 + Tuwunel 隔离实例；kill/restart 演练 |
| T-HUB-4 | 模式 F：两 edge 自有 HS 经委托 CA/DNS 联邦收发；hub L4 relay 不通 TLS 明文；伪证书拒绝 | 隔离 Tuwunel × 2 + hub；tcpdump/日志确认 relay 不终止 TLS |
| T-HUB-5 | 账本准权威：快照+tail 与全量归约结果一致；伪造/篡改签名事件拒绝；两个 headHash 不一致触发 `hub_quarantine` 告警 | 单测 + 探针（合成 hub 返回不同 head） |
| T-HUB-6 | 目录批量/缓存：增量游标、gzip 解压一致、`seq` 旧快照忽略、stale TTL、private 永不出现、批量拉取 p95 记录 | 单测 + 合成 200 host 目录 |
| T-HUB-7 | 任务事件中继：离线 edge 重连后按序补齐一次；重复投递去重；乱序 pending；旧 authority/旧 epoch 拒绝；hub 不改任务状态；同 seq 冲突审计 | 单测 + 集成 |
| T-HUB-8 | 离线队列/背压/幂等：队列满 429/507、低优先级丢弃审计、ledger/task 不丢、重试同 id 去重、断网 1h 排空 | 集成演练 + 指标断言 |
| T-HUB-9 | 多级：HQ↔分支↔小组 3 级事件上下行；父级断连子树自治、恢复按游标补齐；无环路/重复风暴 | 隔离 3 级实例 |
| T-HUB-10 | 信任/安全：伪 CA/伪证书、重定向、DNS rebinding、loopback/link-local/metadata 目标全部拒绝；共享 HS 模式 S 的明文边界在文档中声明；审计/日志无正文/token/secret | 安全用例 + redaction 检查 + 代码审查 |
| T-HUB-11 | 迁移/回滚：shadow→切换→回退 mesh 数据一致；备份/恢复 hub+edge；账本/目录/任务无丢失；与现有 `/api/dec/export`/恢复兼容 | 集成演练 + 校验脚本 |
| T-HUB-12 | 规模压测：§5.11 候选基线在隔离实例上测 p50/p95/p99、内存/磁盘/队列/恢复；脚本可复现；报告脱敏归档 | `hub-loadtest.mjs` 输出 JSON/MD |

## 9. 开放问题（给 @admin 拍板）

| # | 问题 | 建议默认 | 影响/若选其他 |
| --- | --- | --- | --- |
| Q1 | 多租户中枢是否 v1？ | **v1 不做**（一中枢一组织）；只做隔离/密钥/配额设计评估，Phase 4 再判 | 若 v1 要做：每租户独立 Tuwunel/DB/CA/密钥/配额，范围与工期显著上升，且需先完成 §7 全部安全项 |
| Q2 | 公网/跨组织联邦范围？ | **v1 仅受管私网/内网 + 同组织**；跨组织 peering/公网延后，逐组织由 admin 批准 | 若要公网/跨组织：必须先完成 §7 全部（CA 钉定/SSRF 等）+ TLS/限流/审计，方案审查更重 |
| Q3 | 规模目标与投入取舍？ | 先按 §5.11 候选基线（单分支 ≤ 200 edge、单 org ≤ 2,000 节点、50 msg/s 峰值）做隔离压测验证；达不到按 kill criteria 收窄 | 目标更高→需分片/多 hub 层级调优与更多压测投入；目标更低→可缩到 P1+P2 最小件 |
| Q4 | 边缘默认接入形态？ | 默认**模式 S（共享 HS）**，高敏感分支/需 hub 离线仍可联邦用**模式 F** | 若全用模式 F：机密性更好但每边缘 Tuwunel + 委托 CA/DNS 运维成本高 |
| Q5 | 中枢 HA 级别？ | **v1 单 hub + 备份恢复 + 边缘回退 mesh**；主备（双 hub + epoch fencing）延后到 P3/P4 | 若 v1 就要主备：P1/P2 需加 epoch/切换/双写验证，工期加大 |
| Q6 | hub 数据保留与审计？ | relay 队列候选 72h/有界；账本/任务事件随 org 保留 + 归档；hub 审计候选 30 天可配、不含正文 | 更长保留/含正文审计会提高隐私与存储要求 |

## 10. 参考

- `docs/requirements.md` §7（大规模部署与 Matrix 通信中枢 / 层级联邦、§7 CA 按主机钉定/SSRF 延后项）
- `docs/decisions.md`：ADR-010、ADR-013、ADR-014、ADR-020、ADR-023、ADR-024
- `docs/node-network-design.md`、`docs/decentralized-org-design.md`、`docs/deployment.md` §15、`docs/matrix-federation-research.md`、`docs/matrix-vs-lite.md`、`docs/security.md`
- 代码现状：`app/decentralized/host.mjs`（org ledger/directory/`syncWithPeer`/`#buildSyncRequests`）、`app/federation.mjs`、`app/federation-dns.mjs`、`app/node-federation.mjs`、`scripts/federation-setup.mjs`、`scripts/setup-node-federation.mjs`、`scripts/migrate-to-federation.mjs`
