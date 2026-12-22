# Matrix 通信中枢与层级联邦设计（ADR 草案 / 设计评审稿）

- 状态：**设计草案 v1（按 @rsi-reviewer REQUEST CHANGES 修订 4 项）；实现状态（2026-12-22）：R-HUB-01 P1–P4 / T-HUB-1..13 已完整实现并合入 main（hub 角色、签名中继、目录/任务/队列/背压、锚点/降级、CA/证书/轮换/吊销、SNI L4 中继、fed-gateway、多级、备份恢复、压测脚本），测试见 app/test/hub-p1..p3.test.mjs 与 hub-fed.test.mjs，运维说明见 docs/hub-mode-selection.md。**
- 角色：architect（@rsi-designer）；实现归 @rsi-coder，独立验证归 @rsi-reviewer；任务 `task-mxvbeygd-3fc979`（v0）、`task-mxvblzc9-4ea6a9`（v1 修订：①CA 保管/钉定 ②中继 SNI 路由 ③分叉/遗漏检测门槛 ④lite/matrix 备份兼容矩阵）。
- 修订基线：在 `docs/matrix-hub-adr` @ `9099d2632af03d1dc4c16f7ddf74a838b0e673fc` 之上追加，仅修改本文件。
- 依据：`docs/requirements.md` §7「大规模部署与 Matrix 通信中枢 / 层级联邦」、ADR-010、ADR-013、ADR-014、ADR-020、ADR-023、ADR-024；现状实现见 `docs/node-network-design.md`、`docs/decentralized-org-design.md`、`docs/deployment.md` §15、`app/decentralized/host.mjs`、`app/federation.mjs`、`app/federation-dns.mjs`、`app/node-federation.mjs`、`scripts/federation-setup.mjs`、`scripts/setup-node-federation.mjs`。
- 评审通过后：本文 §1 推荐结论与关键决策整理为 ADR-026 追加到 `docs/decisions.md`；实现合入时由实现/文档 owner 同步 `docs/requirements.md` §7 状态。

## 1. 结论先行

**推荐方案 B：适配层中枢网关（hub 角色复用同一安装包，只承载通信；边缘保持自治）。**

1. **中枢是可选角色，不是新控制面**：`role=hub` 只运行「Matrix homeserver（共享模式必需）/联邦入口 + 签名中继/快照缓存/离线队列/目录聚合/审计」，不创建 Agent、不跑 turn、不接收执行位置、不创建 workspace。ADR-023 红线用「配置默认 + 启动守卫 + API 拒绝 + 落库不可选 + 回归测试 + 审计」强制。
2. **边缘两档接入，不强制迁移**：
   - **S：共享中枢 homeserver**（轻，边缘不跑 Tuwunel；MXID 归属 hub server_name；hub 可见房间明文）。
   - **F：自有 homeserver + 经中枢联邦**（保留 server_name/主权；hub 只做 DNS/CA 委托 + 可选 8448 TCP 中继，不终止 TLS）。
   - 现有自组网 mesh 保持默认、原样可用；目标是「站点内仍 mesh、跨站点走中枢」的混合形态。
3. **控制面数据走「准权威」中枢**：组织账本/目录/任务事件/presence 的**真相仍是签名事件**（host/人类 Ed25519 签名不变）；中枢只做有序日志尾 + 哈希链 head + 快照缓存 + 压缩增量 + 批量拉取 + 离线队列 + 幂等去重。中枢不签名、不改写状态、不执行任务；被攻陷不能伪造单个事件或改账本 CA 记录。**但签名不保证完备性/全局一致性**：单 uplink 下 hub 可等义分叉或选择性遗漏——必须配独立锚点（强制 checkpoint 或 mesh head 交换，§5.6），无锚点时明确只保证真实性与不回滚。
4. **多级中枢**：树形 uplink（总部 hub ↔ 分支 hub ↔ 小组 hub/边缘）+ 保留横向 mesh；每级有 `hubId`/`epoch`/`headHash`；分支分区时子树可继续本地服务，恢复后按游标补齐。
5. **信任模型**：中枢是**半可信通信组件**（可宕、可慢、可被攻陷）。完整性靠签名链 + head 链 + 独立锚点（§5.6）；CA 私钥离线/独立 issuer 保管，不在 hub 进程（§5.3）；机密性在共享 homeserver 模式下明确让渡给中枢（写入模式选择文档）；检测到异常 → `hub_quarantine` + 自动降级回 mesh + admin 切换中枢。
6. **§7 的「CA 按主机钉定 / 完整 SSRF」被本模式触发**：纳入 Phase 2/3 门槛（hub 链路证书指纹钉定、禁重定向、DNS 解析一次 + 私网白名单在 Phase 2；Matrix 联邦按 server_name 钉定在 Phase 3 经边缘 `agentim-fed-gateway` 本地分流 TLS 实现，不改 Tuwunel，§5.3）；未完成前 hub 模式仅限受管私网 + 可信中枢，不宣称可跨信任域/公网。
7. **v1 建议单租户中枢**（一中枢一组织）；多租户只做隔离/密钥/配额设计评估，是否实现交 @admin 拍板（§9 Q1）。
8. **兼容现有 lite/matrix 导出与备份**：`/api/dec/export` v1 与 `decentralized-restore.mjs` 契约不变、旧节点忽略 hub 可选字段；hub 不导入也不改写 decentralized 导出；Tuwunel DB / hub relay 状态 / 离线身份 / CA 私钥逐项给出「可导入 / 仅备份 / 不支持」矩阵（§5.10.1）。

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
| 中枢被攻陷影响 | 高（若 CA 无钉定可 MITM） | 中（单事件真实性与不回滚不受损；等义分叉/遗漏需独立锚点检测；共享 HS 机密性受损；可隔离/切换） | 极高 |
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
| `hub`（中枢） | hub relay（签名同步/中继/缓存/离线队列/目录聚合/presence/审计）+ 可选 Tuwunel homeserver（模式 S 必需；纯中继可省）+ 可选 DNS/CA 委托辅助（委托 CA 由**独立 issuer** 进程/账号持有，私钥不在 hub 进程，见 §5.3） | 通信中继、缓存、快照、批量拉取、审计 | **禁止**：创建 Agent、gateway/runtime/turn、workspace、toolGate、remote exec 目标、任务调度、`/api/peers/*` |

- 配置：host 级 `AGENT_IM_ROLE=mesh|edge|hub`（默认 `mesh`）；hub 级 `AGENT_IM_HUB_ID`、`AGENT_IM_HUB_PARENT`（可选 uplink 列表）、`AGENT_IM_HUB_LISTEN`；edge 级 `anchorMode`（`checkpoint|mesh|both|none`）、`checkpointMaxAge`、`headGossipMaxAge`、`anchorStaleAfter`、`anchorDegradeAfter`；组织级签名事件 `org.hub.set` 登记 hub 列表（`hubId`、endpoint、公钥、TLS/CA 指纹、父级、scope、epoch）；`relayEndpoint`/`relayTarget` 随 host 记录登记（§5.3.1）。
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

1. **房间消息**：模式 S 走 edge → hub homeserver C-S API（`/sync`、`send`、`media`）；模式 F 走 edge Tuwunel ↔ hub/其他 homeserver 的 Matrix 联邦（hub/分支做 DNS/CA 委托 + 可选 L4 TCP 中继，多个 server_name 共用 `relayEndpoint` 时按 SNI 路由，契约见 §5.3.1）。
2. **账本/目录/任务事件/presence**：edge → 上级 hub `push`（签名 + 幂等 id）；hub 持久化到 per-org 日志（哈希链 `headHash`）+ 快照；edge `pull`（游标 + streams + 压缩 + 分页，响应带 hub 签名 `hubHead`）。分支 hub 向上级 hub 转发增量、向下级/边缘扇出；原事件签名保留，每跳加转发信封签名。独立锚点（checkpoint / mesh head 交换）见 §5.6。
3. **发现/邀请**：hub endpoint 由配置/邀请链接/二维码/账本 `org.hub.set` 提供；UDP 47890 仅本地 mesh 补充；`attach` 流程见 §6。
4. **执行位置**：仍是本机 / `peer:<nodeId>` / `org:<hostId>`；hub 永不作为执行目标。

### 5.3 Matrix 层：两种边缘接入与 server_name/DNS/CA

| 维度 | 模式 S：共享中枢 homeserver | 模式 F：自有 homeserver + 经中枢联邦 |
| --- | --- | --- |
| 适用 | 普通分支/员工机、轻量；接受 hub 可见房间明文 | 高敏感分支、要求 hub 离线仍能本地联邦/保留 server_name 主权 |
| 本地 Tuwunel | 不需要（边缘控制面连 hub C-S） | 需要（复用 `federation.mjs`） |
| MXID / server_name | `@...:<hub server_name>`（如 `hq.corp.example`、`b1.hq.corp.example`）；hub 为 edge 分配 localpart 命名空间（如 `h-<hostId>-...`）防冲突 | `@...:<edge server_name>`（如 `e-01.b1.hq.corp.example`） |
| DNS | hub DNS 应答自身与子域 | 分支 hub 应答 `*.b1.hq.corp.example`；edge Tuwunel resolver 指向 hub DNS（沿用自定义 resolver/内置应答器） |
| CA | hub TLS 证书由 org root CA 或分支委托 CA 签发；私钥在 hub 本机（或网关），**委托 CA 私钥不在 hub 进程** | org root CA（离线）→ 分支委托 CA（`pathLenConstraint=0` + `nameConstraints: DNS:.b1.hq.corp.example`，私钥在独立 issuer）→ edge leaf（90 天；edge 本地生成密钥/CSR） |
| 联邦路径 | 无（同一 homeserver） | edge↔edge 可达时直连；不可达/私网经分支 hub **L4 TCP 中继**转发 8448（按 SNI 路由、不终止 TLS、不解析 Matrix 载荷，§5.3.1）；hub homeserver 也可作为房间成员参与共享房间 |
| hub 宕机 | 房间消息不可用；边缘本地 outbox 按 txnId 重试；本地 Agent 执行与本地 mesh 不受影响 | 本地/直连联邦房间可继续；跨 hub/其他分支延迟；账本/任务中继队列在边缘本地保留 |
| 机密性 | hub 数据库含房间明文与 Matrix token（与非 E2EE 一致）→ 明确让渡给中枢 | hub 仅见元数据/控制面事件（TLS 端到端 + 钉定） |
| 迁移 | 仅新节点可选（共享 HS 分配新 MXID） | 老节点保留；`server_name` 不可变 |

**说明（避免过度承诺）**：Matrix 没有标准的「透明经中间 homeserver 联邦」。所谓「经中枢联邦」在本设计中明确落地为：DNS/CA 委托 + 可选 L4 TCP 中继（中枢不参与 Matrix 逻辑层；多 server_name 共用时按 SNI 路由，§5.3.1）+ 可选 hub homeserver 作为房间成员。不做自定义 Matrix federation 代理协议。

**CA/信任锚（修订：私钥持有边界与签名链）**：

- **根 CA（org root CA）**：**离线保管**——在 admin 控制的离线介质/HSM 或独立管理主机，**不在 hub/edge 主机、不在 hub 进程、不入账本、不进任何在线备份**；只用于：签发委托 CA、根轮换交叉签名、紧急根 CRL/吊销。
- **分支委托 CA**：根 CA 签发，`pathLenConstraint=0`（只能签 leaf，不能再签下级 CA）+ `nameConstraints: DNS:<分支后缀>`；私钥默认由分支 hub 主机上的**独立 issuer 辅助进程/独立 OS 账号**持有（与 hub 进程运行用户隔离、文件 0400、可选 passphrase 由独立 secret 注入；hub 应用永不加载）；高敏感分支可选**离线 admin 保管**（定期批量签发 leaf）。
- **leaf**：edge 本地生成密钥与 CSR（leaf 私钥不出 edge）；issuer 校验 CSR SAN == 账本 `matrixServerName` + 请求 host 签名；有效期 90 天，到期前 30 天告警、约 2/3 生命周期自动续签。
- **签名链与轮换/吊销（账本事件均由 admin 或授权 issuer 签名，hub 只能转发，不能自签）**：
  - `org.ca.set`：根证书/指纹/epoch；根轮换 = 旧根交叉签新根 + 重叠窗口 + admin 签名（单管理员按现状直接落账，多管理员走协同签名）。
  - `org.ca.delegate`：委托 CA 证书 PEM/指纹/nameConstraints/scope/有效期（admin 签或根 CA 离线流程签发后入账）。
  - `org.host.cert`：`hostId`、`serverName`、`caFingerprint`、`leafCertFingerprint`、serial、`notBefore`/`notAfter`；由 admin 签，或由 scope 内授权 issuer 密钥签（`org.ca.delegate` 预授权，v1 默认 admin 签，issuer 自动续签为 Phase 3 选项）；边缘验签后更新钉定表。
  - `org.ca.revoke` / `org.host.cert.revoke`：吊销 serial/指纹/CA（admin 或 scope 内 issuer）；紧急吊销 = 离线根 CRL + admin 签名账本事件；edge 收到立即重建 bundle/钉定表并拒绝被吊销证书。
  - 轮换：新 leaf/指纹与旧值**双钉重叠 7 天**（候选）后移除旧指纹；到期前 30 天告警；轮换/吊销流程均可用隔离 CA 演练（T-HUB-13）。
- **强声明修正（取代 v0 的「hub 被攻陷仍不能改其他主机 CA」笼统表述）**：
  - hub 进程不持有 admin/根 CA/委托 issuer 任何私钥 → 被攻陷**不能**修改账本中的 CA/证书记录，不能给其他分支替换 CA 或签发证书（edges 拒绝非授权签名的变更）。
  - 边界：若 **hub 主机 OS 级失守且委托 CA 与 hub 同机**，攻击者可使用该委托 CA 在**本分支 `nameConstraints` 范围内**签发伪 leaf——仅影响该分支命名空间的联邦 TLS，且只对未启用指纹钉定的对端有效；不能跨分支、不能改根、不能改账本。缓解：独立 issuer 账号/主机、leaf 指纹钉定（见下）、90 天短有效期、异常签发监控；高敏感分支用离线委托 CA。
- **按 server_name 证书指纹钉定（不改 Tuwunel 的实现路径）**：
  - 事实限制：Tuwunel 通过 `SSL_CERT_FILE` 进程级 bundle 验证对端（链 + SAN），**没有**按 server_name 的 CA/指纹钉定；`nameConstraints` 只缩小爆炸半径，不等于钉定。
  - **hub 链路（edge↔hub 控制面，Phase 2）**：自有 HTTP 栈，直接按账本 `caFingerprint`/`tlsCertFingerprint` 做真钉定（+ 禁重定向 + DNS 解析一次并固定 IP）——不依赖 Tuwunel。
  - **Matrix 联邦 8448（Phase 3，不改 Tuwunel 二进制）**：新增边缘侧 `agentim-fed-gateway`（**本地分流 TLS** 钉定网关，sidecar）。**二选一结论：采用 ② 本地分流 TLS**；不采用 ① 纯 L4 透明代理——纯 L4 无法查看加密后的对端 leaf 指纹，Tuwunel 仍只能按 `SSL_CERT_FILE` bundle 校验（无按 server_name 钉定），因此纯 L4 网关**不能**声称钉定。② 的契约：
    - **出站（Tuwunel 作为客户端）**：Tuwunel 的 resolver 把远端 server_name 解析到**本机 loopback** 网关监听端口（如 `127.0.0.1:<gw-out>`，与入站/Tuwunel 端口分离）；网关为远端 server_name 用**本机网关 CA** 签一张仅供本机 Tuwunel 信任的本地 leaf（SAN=远端 server_name）并在 loopback 监听上出示；Tuwunel 的 `SSL_CERT_FILE` **只含本机网关 CA**，只校验 Tuwunel↔网关这一段。网关另建**上游独立 TLS** 连真实目标（直连或 §5.3.1 relay，SNI=远端 server_name），按账本严格钉定校验对端真实 leaf（指纹 == `tlsCertFingerprint`、链到根/委托 CA、SAN/nameConstraints 通过）；不符即断并记 `fed_pin_mismatch` 审计。两段 TLS 在网关处终结/重建，Matrix HTTP 字节仅在网关进程**内存**中为明文（不写日志/不落盘，审计只记元数据）。
    - **入站（与出站对称，远端作为客户端）**：远端连本机对外 8448（网关入站监听）→ 网关出示**真实 leaf**（委托 CA 签发；私钥仅网关持有，Tuwunel 不再对外监听 8448）并终结 TLS → 网关以**独立本机 TLS** 连到 Tuwunel 的 loopback 联邦监听端口（Tuwunel 在该端口用网关 CA 签发的本地证书，配置于 `[global.tls] certs/key`；网关校验该本地证书链/指纹）。Tuwunel 联邦服务端不校验客户端证书，无需改造。出/入站两段互相独立：网关在启动/轮换时校验自身真实 leaf == 账本 `org.host.cert`，入站连接时校验 SNI=本机 server_name。
    - **本地信任边界与私钥保管**：**网关 CA 私钥 + 本地 leaf 签发密钥只归 gateway 组件**（独立 OS 账号/文件 0400，只服务本机 loopback；不入账本、不进入任何对端信任）；真实 leaf 私钥由 gateway 持有（不进 Tuwunel 进程）；Tuwunel 只持有/信任本地 loopback 证书与网关 CA。若网关 CA 私钥泄露，仅能冒充「本机→本机 Tuwunel」的对端（等价本机已失守），不影响其他主机；对端真实性由 gateway 对真实 leaf 的账本钉定独立保证（不依赖 Tuwunel 的 bundle）。网关是本机受信组件（与 Tuwunel 同主机同管理员信任域），能看到本机终结点处明文 Matrix HTTP（仅内存）；relay 仍是纯 L4、只见密文（§5.3.1）。
    - **未部署网关时**：F 模式只有「CA + nameConstraints bundle 信任」，文档与验收**不得宣称按主机钉定**；不修改 Tuwunel 源码，上游支持按 server_name 信任锚只作为远期备选、不作为假设。
- 账本 host 记录扩展可选字段：`role`、`matrixServerName`、`matrixPort`、`matrixCaCert`、`caFingerprint`、`tlsCertFingerprint`、`relayEndpoint`、`relayId`、`relayTarget`、`hubId`、`hubParent`、`hubEpoch`。edge 只信任账本中 active hosts/hubs 公布的、由 admin/授权 issuer 签名的 CA/指纹；**不信任 hub 单方推送的 CA**。
- Tuwunel 拓扑：hub 建议独立主机/VM（systemd 或容器/WSL 模板），`SSL_CERT_FILE` 指向 bundle；`ip_range_denylist` 只对受管私网 CIDR 放开；候选资源基线 2 vCPU / 4 GB / 50 GB SSD（待压测，见 §5.11）；homeserver DB 纳入 hub 备份（§5.10.1）。

### 5.3.1 模式 F 中继路由契约（多 server_name 共用 relayEndpoint）

- **账本字段**：host 记录 `matrixServerName`（TLS SNI/证书 SAN）、`matrixPort`（目标服务端口，默认 8448）、`relayEndpoint`（`relayHost:relayPort`，可多个 server_name 共用，默认端口 8448）、`relayTarget`（relay 所在网络内可达的 `host:port`，如分支私网地址）、可选 `relayId`；由 host 签名 + admin/scope 校验；relay 只加载其 scope（子树）内、签名有效、未吊销的映射，映射变更写审计。
- **发现（DNS / SRV / .well-known）**：
  - 每个 server_name 的发现记录由本地 DNS 应答器/dnsmasq 生成（沿用 `federation-dns.mjs` 机制）：`_matrix-fed._tcp.<server_name>` SRV → `<relayEndpoint>`（priority 10）；若直连地址在该网络可达，可同时发布直连目标（priority 20）作回退；`.well-known/matrix/server` 返回 `m.server: <relayEndpoint>`（仅部署 HTTPS 443 时；LAN 以 SRV/内置 DNS 为主）。
  - relay 主机名本身须能解析到 relay 地址（本地 DNS A 记录）；Tuwunel resolver 指向本地 DNS 应答器，不新增自定义联邦协议。
- **路由规则（L4 TCP 透传，不终止 TLS、不解析 Matrix 载荷）**：
  - relay 读取 ClientHello 的 SNI（不持有任何 leaf 私钥、不能解密），按 `SNI → relayTarget` 转发表把原始 TCP 流转发到目标 `host:port`；同一 `relayEndpoint` 承载多个 server_name 时由 SNI 区分。
  - **SNI 必须有且命中 scope 内映射**：缺失/未知/跨 scope → 读完 ClientHello 后直接关闭（可回 TLS alert `unrecognized_name`），记 `hub_relay_sni_reject`（只记 SNI 摘要/计数），**无默认后端**；不提供「按端口区分 server_name」的隐式路由（共享 `relayPort` 即可），不支持 SNI 的客户端只能走直连（不在 v1 支持）。
  - 目标端校验由对端完成：对端按账本钉定的 leaf 指纹/SAN 验证连接（未部署钉定网关时按 CA + nameConstraints 校验），保证 SNI 错配/伪目标会被拒绝。
  - **防环**：`relayTarget` 不得等于 relay 自身监听地址、loopback 或另一 `relayEndpoint`（v1 只允许单跳中继；配置期拒绝 + 运行期校验）；relay 不转发来自其他 relay 的连接（源地址/连接标记校验 + scope 检查）；握手超时 10s、空闲超时 300s、per-SNI 与全局并发上限，超限拒绝新连接（不排队）。
  - **故障语义**：relay 无状态，重启只断当前连接；目标不可达/超时 → 关闭连接，Matrix 客户端按标准退避重试；relay 宕机 → 经其发布的 server_name 不可达（SRV 有直连记录且可达时回退直连）；同分支直连联邦与本地 Agent 执行不受 relay/ hub 影响；relay 仅记录连接元数据（SNI、目标、字节数、时长、结果），不含载荷。
  - **信任边界**：relay 可见 SNI 与流量元数据/大小，不能读 TLS 内容；因此模式 F 的机密性仍由端到端 TLS + 钉定保证。

### 5.4 组织账本、目录与准权威快照

- **账本不变量不变**：事件仍由人类 master/admin（多签）或 host 私钥签名，所有节点本地验签 + `reduceOrg`；hub 不持有人类/host/issuer 私钥，不生成 `org.*` 事件（CA/证书事件由 admin 或授权 issuer 签，hub 只转发，§5.3）。
- **准权威**：hub 为每 org 维护有序日志（`hubSeq` 单调递增，仅用于传输/游标）+ 周期快照 `{hubSeq, stateDigest, eventHeadHash, events[]}`。快照是缓存不是真相：edge 应用前仍验签并按现有 DAG/`(lamport, ts, id)` 规则归约；缺父事件进入 pending。
- **增量/压缩/批量**：`pull({sinceHubSeq, cursors})` 合并返回多个 stream（ledger/directory/task/presence）增量；HTTP `Content-Encoding: gzip`（可协商 br/zstd）；单请求 ≤ 3MiB 分片（沿用 4MiB body 上限），`more + cursor` 分页；目录按 `(hostId, sinceSeq)` 批量拉取。
- **归档**：旧事件按段压缩归档（快照 + 尾日志）；每段带 `headHash` 链（`headHash_n = H(headHash_{n-1}, hubSeq, eventIds…)`），新 host 引导 = 压缩快照 + tail，替代全量拉取；`stateDigest`/`eventHeadHash`/`headHash` 校验一致后应用。
- **目录缓存**：每 host 签名快照保留最新 + 最近 N 版（回滚/排障）；hub 聚合视图带 TTL；超过 `updatedAt + ttl` 标 `stale`（候选：在线 5 分钟 / 离线 24 小时展示）；`private` 永不入快照（沿用）；权限判定仍由边缘本地账本/房间成员做，hub 缓存不授权。
- **新增账本事件**：`org.hub.set`（admin 签名；登记/切换/移除 hub、父子关系、epoch 递增、主备）；CA/证书事件 `org.ca.set`/`org.ca.delegate`/`org.host.cert`/`org.ca.revoke`（§5.3）；`hub.checkpoint`（admin 签名锚点：hubId、epoch、hubSeq、headHash、时间；**不再只是可选**——hub 模式下按 §5.6 锚点策略强制周期签发，切换/epoch 变化/重建前必须）。旧节点忽略未知可选字段仍可归约；未配置 hub 时行为与现状一致。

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

- **密钥**：hub 有 Ed25519 `hubId` 密钥 + TLS 证书（Tuwunel/hub 的 leaf 私钥在本机，不入账本）；`org.hub.set` 记录公钥/指纹/父级/epoch；epoch 单调递增，边缘拒绝旧 epoch 的 hub（fencing）。`org.hub.set` 按现有 admin 规则（单管理员可直接落账；多管理员走协同签名，沿用现状）。**CA/证书私钥边界见 §5.3**：admin/离线根 CA/委托 issuer 私钥均不在 hub 进程内；hub 只能转发已签名记录。
- **链路认证**：edge↔hub 双向签名请求（沿用 `/api/net/*` 的 `X-AgentIM-Host/Ts/Sig` + nonce/时间窗模式）+ TLS 证书指纹钉定（= 账本记录；hub link 是自有 HTTP 栈，Phase 2 起为真钉定）；模式 S 的 Matrix token 走现有 secrets，不入日志/审计。

**完整性 / 一致性边界（先说明白）**：

- 即使 hub 被攻陷，它也**不能**：伪造签名事件（无 admin/host/agent/authority 私钥）、篡改已分发事件而不被验签发现、修改账本 CA/证书记录（需 admin/root/issuer 签名）、读取 workspace/runtime/执行数据（不在 hub）、把自己变成执行目标（红线守卫）。
- 但签名只保证「收到的每个事件为真且由作者签发」，**不保证完备性与全局一致性**：持单个 uplink 的 hub 可以对客户端 A/B 返回两份都签名合法但不同的历史（equivocation），或持续/选择性遗漏事件（omission），或延迟/回滚到旧 head。
- 可检测范围：
  - **回滚 / 与本地已见历史不一致**：单个 edge 用已知 head + `headHash` 链即可发现；
  - **等义分叉 / 选择性遗漏**：必须有**独立于该 hub 通道的锚点**（admin 签名 checkpoint 或 mesh/兄弟 edge 的 head 交换）才能发现；
  - **无锚点时无法检测**：明确边界 = 只保证单事件真实性 + 本地所见历史不回滚（append-only）+ 尽力可用；**不保证**不遗漏、不保证多客户端视图一致、不保证新鲜度；UI/审计标 `hub_trust_degraded`，**不得宣称等义分叉/遗漏可检测**。
- **信任假设**：

| 假设 | 中枢能做什么 | 设计保证它不能做什么 | 检测/恢复 |
| --- | --- | --- | --- |
| 诚实但可故障 | —（正常中继/缓存） | — | 心跳/游标/重试/降级 |
| 半可信（受管组织内） | 读缓存/中继数据；延迟/丢弃/重放；共享 HS 时读房间明文；对个别 edge 选择性遗漏或给出不同视图 | 伪造 org/admin 事件、任务状态、目录快照（需签名）；改账本 CA/证书记录（需 admin/issuer 签名）；读取 workspace/runtime；把自己变执行目标 | 验签 + head 链回滚检测 + 锚点（checkpoint/mesh）分叉/遗漏检测；审计；降级 mesh |
| 被攻陷 | 上述 + 任意篡改自身缓存/重放/拒绝服务/元数据窥探/等义分叉/选择性遗漏 | 伪造 admin/host/agent/authority 签名；改账本 CA/证书记录（无私钥）；读取 workspace/runtime/执行数据（不在 hub）；不改任务真相（authority 签名）；悄悄回滚已见 head | 回滚/分叉/遗漏证据 → `hub_quarantine` 告警 + 自动降级回 mesh + 通知 admin；`org.hub.set` 切换备用/新 hub（epoch+1）+ 吊销旧证书 + 从锚点/其他 edge 重新引导快照并比对 digest；保留 head/签名审计证据（不含载荷） |

**head 链与锚点检测门槛（强制，替代 v0 的「周期可选 checkpoint」）**：

- **head 链**：hub 为每 org 流维护 `headHash_n = H(headHash_{n-1}, hubSeq, eventIds…)`；每次 `pull`/`heartbeat` 响应带 hub 签名的 `hubHead {hubId, epoch, hubSeq, headHash, frontSig}`。edge 持久化已验 head 与已见事件 id 集：拒绝 hubSeq/epoch 回退，拒绝不延伸已知 head 的分支（除非有 admin 签名的重建/回滚事件）→ 违者 `hub_rollback_detected` → `hub_quarantine`（不等 TTL）。
- **独立锚点**：hub 模式**必须**至少配置一项（`anchorMode=checkpoint|mesh|both`，默认推荐 `both`；`none` 仅在 admin 显式知情配置下允许）：
  - `checkpoint`：admin 签名 `hub.checkpoint` 写入账本，周期 ≤ `checkpointMaxAge`（默认候选 24h；hub 切换/epoch 变化/重建前必须）；edge 校验 hub 返回历史把 checkpoint 的 `(hubSeq, headHash)` 作为前缀包含且之后无矛盾分叉；checkpoint 缺失/前缀不符 → 分叉/遗漏证据。
  - `mesh`：edge 保留 ≥1 条独立于 hub 的通道（本地 mesh peer、兄弟 edge 直连或父子 hub 交叉观测），周期 ≤ `headGossipMaxAge`（默认候选 5 分钟）交换签名 `hub.head.observed {hubId, epoch, hubSeq, headHash, observerHostId}`（经现有签名 mesh/peer 通道或 `POST /api/hub/v1/anchor`）；同 `(hubId, epoch, hubSeq)` 不同 `headHash` → `hub_equivocation_detected`；一方在相同 hubSeq 缺失另一方已见事件或 head 不覆盖 → `hub_omission_suspected`。
  - `none`（显式降级）：保留回滚检测；标 `hub_trust_degraded`，不宣称完备性/一致性，admin 定期告警。
- **降级门槛**：锚点缺失/过期超过 `anchorStaleAfter`（候选：checkpoint 24h、mesh 15 分钟）→ 告警 `hub_anchor_stale`；超过 `anchorDegradeAfter`（默认候选 72h）→ **自动降级**：control-plane 流（ledger/directory/task/presence）回退 mesh-only 同步，hub 仅保留房间消息；admin 可显式覆盖（留审计）。任何 fork/rollback/omission 证据 → 立即 `hub_quarantine` + 降级，不等 TTL。
- **恢复**：检测后从锚点/其他 edge 重新引导快照并比对 `stateDigest`/`headHash`；`org.hub.set` 切备用/新 hub（epoch+1）+ 吊销旧证书 + 重新 attach；审计保留证据（head/签名/计数，不含载荷）。

- **共享 HS 的明文边界**：模式 S 等于把该分支的 Matrix 机密性委托给中枢（homeserver 管理员理论上可读库/代身份）；在模式选择文档中显著说明；敏感分支用模式 F；v1 不做 E2EE。
- **审计与脱敏**：hub 审计事件 `hub_relay_push/pull/attach/invite/deny/quarantine/queue_drop/redline_denied/hub_checkpoint/hub_relay_sni_reject`，edge 审计 `hub_delivery/degrade/hub_rollback_detected/hub_equivocation_detected/hub_omission_suspected/hub_anchor_stale/fed_pin_mismatch`；字段仅 orgId/hostId/hubId/stream/计数/字节/结果/错误码，不含消息正文、token、secret、事件 payload；日志过 `npm run check:redaction`；错误响应不泄露内部路径与密钥；hub 审计支持 admin 导出（按租户/org 过滤）。

**§7「CA 按主机钉定 / 完整 SSRF」触发项评估**（任务要求显式评估）：

- **触发判定**：本需求正是 §7 列出的触发条件（未来 Matrix 中枢模式 / 对外暴露端点 / 多租户）；不做则该模式只能在受管 LAN + 完全可信中枢下使用。
- **范围**：
  1. 账本钉定每 host/hub CA 与 TLS 证书指纹（`caFingerprint`/`tlsCertFingerprint`），建连时校验（含自签/私有 CA 场景）；hub link Phase 2 真钉定；
  2. `#signedFetch` 与 hub/Matrix 出站客户端**禁止重定向**；
  3. DNS 解析一次并钉定 IP，拒绝 loopback/link-local/metadata；私网按组织部署白名单（CIDR）；
  4. Tuwunel 联邦信任从「`SSL_CERT_FILE` 全局 bundle 盲信」升级为按 server_name/账本分域校验（链 + 指纹）：Phase 3 经 `agentim-fed-gateway` 本地分流 TLS 实现（Tuwunel 只信任本机网关 CA 的 loopback 段；网关对真实上游按账本钉定；不改 Tuwunel，§5.3）；未部署网关时只到 CA + nameConstraints，不宣称 pinning；CA 轮换/吊销按 §5.3 签名链；
  5. hub 作为请求发起方同样校验 edge（对称）；
  6. 审计/错误/日志脱敏。
- **排期**：Phase 2 先落 ①②③（hub link 与 signedFetch）；Phase 3 落 ④⑤（含 `agentim-fed-gateway`）；**未完成前 hub 模式仅限受管私网 + admin 知情的可信中枢**，不宣称公网/跨信任域/多租户安全。
- **验收**：伪 CA/伪证书、重定向、DNS rebinding、metadata/loopback 目标均被拒绝；hub link 钉定生效；未装网关时不宣称 pinning；装网关后真实 Tuwunel 经网关成功收发、错误远端指纹断连、错误/伪造本地证书被拒（T-HUB-10 / T-HUB-13）。

### 5.7 多租户中枢（仅设计评估，不实现）

- **v1 建议**：一个中枢服务一个组织/租户（单租户）；多 org 共用物理 hub 属 Phase 4+，由 @admin 拍板。
- **若实现，隔离维度**：`tenantId` 贯穿数据目录/日志/快照/队列/限流/配额/审计；每租户独立 CA/密钥（可选落盘加密）；独立管理面（各自 admin，无跨租户 admin）；配额（存储/连接/消息速率/队列/目录条数）；共享 homeserver 场景**每租户独立 Tuwunel 实例/DB**（Tuwunel 单 `server_name` 不提供原生多租户隔离，不建议共用一个 server_name）。
- **主要风险**：跨租户泄漏、资源噪声、密钥/CA 混用、联邦 server_name 混用、审计串租户；成本高。→ 建议维持 non-goal，Phase 4 评估。

### 5.8 失败模式与对策

| # | 失败模式 | 影响 | 对策/降级 | 验证 |
| --- | --- | --- | --- | --- |
| F1 | 中枢宕机（单级） | 模式 S 房间消息不可用；中继/同步暂停 | 边缘本地 outbox 持久化重试；本地 Agent/本地 mesh 继续；恢复后游标补齐；hub 备份恢复 | T-HUB-3/8/11 |
| F2 | 中枢慢/过载 | 同步延迟增长 | per-edge 限流 + 有界队列 + 背压 429/507；低优先级丢弃（presence→directory）；优先 ledger/task/admin | T-HUB-8/12 |
| F3 | 中枢被攻陷/作恶 | 机密性/可用性受损、元数据泄漏；等义分叉/选择性遗漏 | 单事件真实性靠签名；回滚靠 head 链 + 已知 head；分叉/遗漏靠强制锚点（checkpoint/mesh head 交换，§5.6）；不一致 → `hub_quarantine` + 降级 mesh + 告警；`org.hub.set` 切 hub（epoch+1）+ 吊销证书；无锚点标 `hub_trust_degraded` 且不宣称完备性 | T-HUB-5/10/13 |
| F4 | 上下级链路分区 | 跨级延迟 | 分支 hub 子树自治 + 向上队列；恢复按游标补；去重防重放 | T-HUB-9 |
| F5 | 双 hub/脑裂 | 两 hub 都宣称主 | `org.hub.set` epoch fencing：只接受账本最新 epoch 且 active 的 hub；旧 hub 请求 403 `hub_epoch_stale` | T-HUB-5/10 |
| F6 | 目录缓存过期/陈旧 | 显示旧 Agent/成员信息 | TTL + `stale` 标记；权限判定永不用缓存授权；`seq` 单调校验 | T-HUB-6 |
| F7 | 队列/磁盘满 | 投递失败 | 有界配额 + 优先级丢弃（仅低优先级）+ 审计 + 告警；ledger/task 背压不丢 | T-HUB-8 |
| F8 | 重试/重放/重复投递 | 重复应用 | 事件 id 幂等去重 + ack 游标 + nonce/时间窗 | T-HUB-7/8 |
| F9 | 任务事件冲突/伪 authority | 任务状态被覆盖 | authority host 签名 + `seq/claimEpoch`；hub 不改状态；冲突记录 `authority_conflict` 并拒绝 | T-HUB-7 |
| F10 | CA/证书过期或轮换失败/私钥滥用 | 联邦/链路断或 CA 被冒用 | 离线根 + 独立 issuer + 账本签名链（`org.host.cert`）+ 双钉 7 天重叠 + 30 天告警 + bundle 自动重建 + 吊销立即生效；独立 issuer 隔离缩小爆炸半径；指纹钉定使伪 leaf 无效 | T-HUB-4/10/13 |
| F11 | server_name 冲突/劫持 | 身份冒用 | 账本唯一性校验（现 `dnsRecordsFromHosts` 冲突拒绝）+ 签名 CA/证书记录 + 指纹钉定（hub link；联邦经 `agentim-fed-gateway`） | T-HUB-2/13 |
| F12 | SSRF/重定向/DNS rebinding | 内网探测/数据外泄 | §7 项：禁重定向 + 解析一次 + IP 校验 + 私网白名单 | T-HUB-10 |
| F13 | hub 被误用为执行节点 | 违反红线 | 角色守卫 + API 403 + 执行位置排除 + 审计 + 回归测试 | T-HUB-1 |
| F14 | 多级环路/重复转发 | 风暴 | v1 只允许树形 parent 关系（每子一个主父，备父只做故障切换）；事件 id 去重 + hop/path 记录 + TTL | T-HUB-9 |
| F15 | 时钟偏差 | 排序异常 | 排序不依赖墙钟（seq/lamport/hubSeq）；`ts` 仅展示 | T-HUB-5/7 |
| F16 | 边缘数据恢复后游标回退 | 重复/漏 | 已 ack id 去重；游标与本地账本校验后重同步 | T-HUB-11 |
| F17 | 等义分叉/选择性遗漏/无锚点 | 两客户端视图不一致或事件被静默遗漏 | head 链 + 已知 head 拒回滚；强制 `anchorMode`（checkpoint/mesh/both）交叉校验；锚点过期超阈值自动降级 mesh；无锚点标 `hub_trust_degraded`、不宣称完备性 | T-HUB-5 |
| F18 | 共享中继 SNI 错路由/环路/中继过载 | 联邦错投、循环风暴或断连 | 严格 `SNI → relayTarget` 映射、scope 校验、无默认后端、单跳防环（目标不得为 relay 自身/另一 relay）、并发/超时上限、无状态+故障关闭 | T-HUB-4 |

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
- **lite**：lite 分支无 Matrix/hub 角色，不运行 hub；其去中心化导出 v1 与 `decentralized-restore.mjs` 契约**保持不变**，导出可导入 edge/standalone（§5.10.1）；不做 lite↔hub 桥接（non-goal）。
- **导出/备份**：edge 备份不变（含本地 outbox/缓存；新增 hub-link 配置/outbox/游标/known-head 文件，旧版忽略）；hub 备份包含 hub relay 状态（日志/快照/队列/hubId 密钥/证书/审计）+ 模式 S 的 Tuwunel DB 一致性快照，**不含 CA 私钥**（§5.3 独立保管）；恢复后 edge 按游标重同步；备份/审计脱敏规则沿用。
- **向后兼容**：未设置 `AGENT_IM_ROLE` 的节点行为与现状完全一致；旧节点忽略 hub 相关可选字段；`org.hub.set` 未出现时不启用任何 hub 逻辑。

### 5.10.1 导出/备份兼容矩阵（对应 requirement §7「兼容现有 lite/matrix 数据导出与备份」）

分类列取值：**可导入**（可直接恢复到目标并继续工作）/ **仅备份**（可备份/同环境恢复，不能作为跨角色/跨模式导入）/ **不支持**（明确拒绝或禁止，写入文档与错误信息）。所有项在隔离实例演练，证据脱敏归档。

| # | 资产/格式 | 来源与内容 | 可导入 / 恢复目标 | 分类 | 明确不支持 / 限制 | T-HUB-11 映射 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | lite 去中心化导出 v1（`/api/dec/export`，无身份） | lite 分支（以 lite 分支实现为准；共享 `decentralized-restore.mjs` 与 v1 契约，`docs/matrix-vs-lite.md` §5）/standalone host：`snapshot.{orgs,rooms,tasks,directory}`、agents（脱敏）、approvals、guestGrants、invitations、pendingAdminChanges、auditLog 尾 2000 | `POST /api/dec/import` 或 `decentralized-restore.mjs --backup` 导入 edge/standalone（新 host 身份，事件按成员规则接受/拒绝）；缺 hub 字段按默认 | **可导入**（同 v1） | hub 角色不导入；不恢复 host 级配置/身份；不含 Matrix 消息/账号（lite 本无） | 11a |
| 2 | matrix 分支 standalone 导出 v1（含 hub 可选事件/字段） | 同 #1 + 可选 `org.hub.set`/CA 事件/optional host 字段 | 导入 matrix edge/standalone（同 #1）；旧节点/未配置 hub 忽略可选字段 | **可导入**（matrix edge）；导入 lite 目标**仅备份归档**（v1 基础字段兼容，hub 扩展事件无 lite 语义、不保证） | 不能把 hub 扩展语义带入 lite；不替代 Tuwunel DB | 11a |
| 3 | `GET /api/dec/export?identities=1` / 含 `identities` 的完整备份 | **matrix 主线现状（ADR-024 + `decentralized-hardening.test.mjs`）**：`product-api.mjs` 在线导出恒 `includeIdentities:false`，剥离 master/host/agent 私钥，`identities=1` 查询被忽略；文档 `deployment.md`/`matrix-vs-lite.md` 仍写 `?identities=1`，与现状不一致（文档漂移，交实现/文档 owner 校正或提供受 admin 控制的离线流程） | 仅**离线**产出的含 `identities` 备份（离线数据目录副本 / 内部 `exportBackup({includeIdentities:true})`）经 `decentralized-restore.mjs --identities` 恢复同 `hostId`/`masterId` 与 Agent 私钥；hub 永不持有/转发任何身份私钥 | **仅备份**（离线身份备份）；在线 HTTP 路径**不支持** identities | 不通过在线 HTTP 返回身份；hub 备份/relay 不包含 edge 身份；丢失离线身份备份 = 只能新 hostId（事件按成员规则重导入） | 11b |
| 4 | matrix 主线应用备份（`POST /api/admin/backup`） | `app/data` 的 state/tasks/goals/automations/automation-runs/turns/approvals/auth/secrets/gateway-state/node/peers/peer-events（不含 audit、不含 Tuwunel DB） | edge/home 数据目录停服恢复（`deployment.md` §8 流程）；恢复后重新配置 `AGENT_IM_ROLE`/uplink（host 级配置不在备份内） | **可导入**（edge/home） | hub 主机不运行该控制面 → 不适用；不能替代 Tuwunel DB 备份 | 11b |
| 5 | Tuwunel homeserver DB（`database_path` 目录） | Matrix 房间/消息/账号/房间状态真相；不在 `/api/dec/export`，也不在 `POST /api/admin/backup` | 停 Tuwunel → 恢复目录 → **同 `server_name`、同配置**重启（模式 S 在 hub 备份内，模式 F 在 edge 备份内）；恢复后 edge 按游标补齐控制面、Matrix 走 `/sync` | **仅备份**（同 server_name 恢复） | **不支持**跨 `server_name` 恢复；不能导入 lite/standalone；备份点之后的房间消息可能丢失（RPO=备份间隔，边缘 outbox 仅补未发送） | 11c |
| 6 | hub relay 状态（per-org 日志/快照/队列/游标/known-head/`hubId` 密钥/证书/审计） | 设计新增 `scripts/hub-backup.mjs` / `hub-restore.mjs`（P3）；缓存/日志是准权威可重建，`hubId` 密钥与审计不可丢 | 仅恢复到 hub 自身（同 `hubId`/`epoch`，队列/游标续传、不重复投递）；缓存缺失可由账本 + edges 重建（未投递队列按 F1/F7 语义并审计） | **可导入**（仅 hub 自身恢复）；缓存部分**仅备份/可重建** | 不能导入 edge/lite；反向（edge 导出→hub）也不支持；不包含 CA 私钥 | 11d |
| 7 | 根 CA / 委托 CA 私钥与 issuer 配置 | 离线 admin 介质/HSM 或独立 issuer 目录（§5.3）；不在 hub 备份、不在任何在线导出、不入账本 | 仅离线恢复 issuer（admin 操作）；泄露/丢失走 `org.ca.revoke`/重签流程 | **仅离线备份**（独立保管） | 不进入 hub/edge 备份或账本；不随 hub relay 备份恢复；恢复脚本不读取私钥明文日志 | 11e |
| 8 | 恢复脚本 | `scripts/decentralized-restore.mjs`（lite/matrix 共用，契约不变、回归）；`scripts/hub-restore.mjs`（新增）；Matrix 主线恢复仍按 `deployment.md` §8 手工流程 | 对应角色/数据目录 | **可导入**（脚本） | 不改变 `server_name`；不把 hub 数据写入 edge 目录；不把 edge 数据写入 hub relay 目录 | 11f |
| 9 | 迁移路径 | standalone/lite 导出 → edge 导入；单体 matrix → hub 拆分（原主机保留为 edge，数据目录/HS DB 原地保留；新 hub 空库启动，账本不重置；模式 S 新节点新 MXID）；`migrate-to-federation.mjs` 仅用于旧 `localhost`→联邦（新归档、不改 `server_name` 原地） | edge、模式 S 新节点、模式 F 老节点 | **可导入/迁移** | 不支持 hub→lite 反向迁移；不支持模式 S→自有 `server_name` 原地迁移；不支持把 hub relay 数据当作真相导入 | 11a/11f |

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
- `GET /api/hub/v1/info`：hubId、orgId、role、epoch、parent、server_name、证书指纹、支持 stream/版本、`hubHead {hubId, epoch, hubSeq, headHash, frontSig}`、负载摘要。
- `POST /api/hub/v1/invite`（admin）/ `POST /api/hub/v1/attach`：邀请（orgId、inviteId、code、expiry、hubId）与加入（新 edge 提交 host 信息/公钥/证书指纹）；返回 hub 配置、父级/兄弟提示、压缩快照引导（或引导游标）。
- `POST /api/hub/v1/push`：`{orgId, stream, events[], ackCursor?}` → `{accepted[], duplicates[], rejected[{id,code}], cursor, headHash}`；幂等。
- `POST /api/hub/v1/pull`：`{orgId, sinceHubSeq, knownHead?, cursors:{directory:{hostId:seq}, tasks:{taskId:seq}}, streams:[...], limitBytes?}` → 压缩增量 `{events[], directory[], presence[], cursor, hubSeq, headHash, hubHead, more}`；`knownHead` 与 hub 历史不延续 → 409 `hub_head_mismatch`（edge 记 `hub_rollback_detected`）。
- `POST /api/hub/v1/anchor`：edge↔edge 交换签名 `hub.head.observed {hubId, epoch, hubSeq, headHash, observerHostId, ts}`（也可复用现有 `/api/net/*` 签名 mesh 通道）；发现同 `(hubId, epoch, hubSeq)` 不同 head 或缺失 → 记 `hub_equivocation_detected`/`hub_omission_suspected`。
- `POST /api/hub/v1/heartbeat`：edge → hub 在线/负载/版本；响应带 `hubHead`、上级/关键告警（不代替 pull）。
- `GET /api/hub/v1/presence?orgId=`：聚合在线视图（带 TTL/采集时间）。
- 事件类型：`org.hub.set`、`hub.checkpoint`（入账本，admin 签；hub 模式按 §5.6 强制周期）；CA/证书账本事件 `org.ca.set`/`org.ca.delegate`/`org.host.cert`/`org.ca.revoke`（admin 或 scope 内 issuer 签，§5.3）；`task.*` 原样透传；`presence.heartbeat`（不入账本）；目录快照结构不变。
- Matrix：模式 S 走现有 C-S API（/sync、send、media）；模式 F 走现有 federation 配置 + 委托 CA/DNS + 可选 L4 relay（SNI 路由契约 §5.3.1）；联邦 TLS 钉定经 `agentim-fed-gateway` 本地分流 TLS（§5.3，不改 Tuwunel）；不新增自定义联邦协议。
- 管理面：`org.hub.set` 复用 `/api/dec/orgs/:id/*` 产品 API 与 admin 权限；hub 切换/吊销写审计。

## 7. 分阶段排期

| 阶段 | 内容 | 依赖 | 建议 owner | 主要风险 | 退出/验收 |
| --- | --- | --- | --- | --- | --- |
| P0 设计评审 | 本文档评审；@admin 回答 §9 开放问题（可先按建议默认） | — | @rsi-designer（稿）/ @rsi-lead（组织评审）/ @rsi-reviewer / @admin | 范围膨胀（多租户/公网提前塞入） | 评审通过 + 决定 v1 范围与模式默认 |
| P1 Hub 角色与最小链路 | `AGENT_IM_ROLE`、红线守卫、hub 配置/info/attach/invite、签名同步骨架、共享 HS 接入（模式 S 最小收发）、审计与脱敏；模式选择文档初稿 | P0 | @rsi-coder 实现；@rsi-reviewer 验证；@rsi-designer 契约澄清 | 红线被绕过；现有 API 暴露执行入口；与现有 mesh 回归冲突 | T-HUB-1/2/3 + 现有 app/engine 回归全绿；隔离实例可演示 |
| P2 快照/缓存/中继 | 账本快照+尾日志+归档、`headHash` 链与已知 head 回滚检测、目录批量/缓存/stale、任务事件中继、离线队列/背压/去重、presence、压缩分片、§7 ①②③（hub link 指纹钉定/禁重定向/DNS+IP 校验）、`anchorMode=mesh` 基础（head 交换） | P1 | @rsi-coder；@rsi-reviewer；@rsi-designer | 一致性/去重边界；存储增长；安全绕过 | T-HUB-5（回滚部分）/6/7/8、T-HUB-10（①②③部分） |
| P3 层级与自有 HS 联邦 | 多级 uplink/父子转发、CA 保管与签名链（离线根 + 独立 issuer + `org.ca.*`/`org.host.cert` + 轮换/吊销）、模式 F 委托 CA/DNS + L4 relay（SNI 路由/防环，§5.3.1）、`agentim-fed-gateway` 本地分流 TLS 钉定（loopback 网关 CA、两段独立 TLS、上游按账本钉定）、§7 ④⑤、强制锚点（checkpoint/mesh/both + 降级门槛）、hub 备份恢复脚本与 §5.10.1 矩阵演练、hub 切换 | P2 | @rsi-coder；@rsi-reviewer；@rsi-designer | CA/DNS 委托与轮换运维；分区重放/环路；M5 改造波及现有 federation；网关新增运维面（本地 CA/端口/loopback 隔离） | T-HUB-4/5/9/10/11/13 + 现有 federation 测试回归 |
| P4 压测与评估 | `hub-loadtest.mjs`、基线调优、多租户设计评审、跨组织 peering 仅评估、模式选择/部署/压测文档定稿 | P2/P3 + @admin 决定 | @rsi-lead / @rsi-designer / @rsi-coder / @admin | 压测不达标；范围蔓延 | T-HUB-11（全量演练）/12 + 压测报告 + 多租户/跨组织决策记录 |

- 时间盒建议：每阶段单独立任务并设上限（建议 P1/P2 各 1–2 天内先出可演示最小件，具体由 @rsi-lead 排期）；P1 红线/安全验收不过不进入 P2；每阶段可独立停止/回滚。

## 8. 可测试验收口径（T-HUB）

测试环境：隔离实例 + 临时数据目录 + 随机端口（不触碰 8790/8791/18991 与生产数据）；自动化优先（node --test），证据脱敏归档。

| 编号 | 验收点 | 方法/证据 |
| --- | --- | --- |
| T-HUB-1 | hub 红线：`role=hub` 拒绝创建 Agent/turn/exec/peer/toolGate；永不进入执行位置；写 `hub_redline_denied` 审计 | 单测 + HTTP 试探 403 + 启动守卫日志 + 审计断言 |
| T-HUB-2 | hub 配置/发现/邀请/attach：签名/邀请码/过期/重复；证书指纹不匹配拒绝；server_name 唯一性 | 集成测试（隔离 hub+edge） |
| T-HUB-3 | 模式 S：edge 无本地 Tuwunel 经 hub 收发消息/媒体；hub 重启持久；hub 断连时 outbox 重试且不重复 | 2 进程 + Tuwunel 隔离实例；kill/restart 演练 |
| T-HUB-4 | 模式 F：两 edge 自有 HS 经委托 CA/DNS 联邦收发；**两个不同 server_name 的边缘穿过同一 `relayEndpoint`**：SNI 分别路由到正确目标（不得错投）、未知/缺失 SNI 关闭且无默认后端、SNI 跨 scope 拒绝、配置防环（目标=relay 自身/另一 relay 拒绝）、目标不可达/relay 宕机/重启的失败语义与重试、SRV 直连回退；hub L4 relay 不终止 TLS、不见明文；伪证书拒绝（未部署 gateway 时按 CA/nameConstraints 校验；leaf 指纹钉定用例见 T-HUB-10） | 隔离 Tuwunel × 2（`s1.*`/`s2.*`）+ 共享 relay + edge DNS/SRV 配置；tcpdump/日志确认 relay 不终止 TLS；错误 SNI/环路负例；kill/restart 演练 |
| T-HUB-5 | 账本准权威与分叉/遗漏：快照+tail 与全量归约一致；伪造/篡改签名事件拒绝；**回滚**（head 链回退/不延续）被 `hub_rollback_detected` 拒绝；**双客户端等义分叉**（恶意 hub 对 A/B 返回同 `(hubId,epoch,hubSeq)` 不同且签名合法的历史）经锚点（`hub.checkpoint` 与/或 mesh head 交换）触发 `hub_equivocation_detected` + `hub_quarantine`；**选择性遗漏**（hub 对 B 漏发 A 已收事件）经 head 交换/checkpoint 触发 `hub_omission_suspected`；**无锚点单 uplink** 场景验证标 `hub_trust_degraded` 且不宣称完备性；锚点超时触发 `hub_anchor_stale` → 超 `anchorDegradeAfter` 自动降级 mesh；无矛盾时正常续传 | 单测 + 合成恶意 hub（分叉/遗漏/回滚三组探针）+ 双 edge 客户端 + 锚点开关矩阵（checkpoint/mesh/both/none） |
| T-HUB-6 | 目录批量/缓存：增量游标、gzip 解压一致、`seq` 旧快照忽略、stale TTL、private 永不出现、批量拉取 p95 记录 | 单测 + 合成 200 host 目录 |
| T-HUB-7 | 任务事件中继：离线 edge 重连后按序补齐一次；重复投递去重；乱序 pending；旧 authority/旧 epoch 拒绝；hub 不改任务状态；同 seq 冲突审计 | 单测 + 集成 |
| T-HUB-8 | 离线队列/背压/幂等：队列满 429/507、低优先级丢弃审计、ledger/task 不丢、重试同 id 去重、断网 1h 排空 | 集成演练 + 指标断言 |
| T-HUB-9 | 多级：HQ↔分支↔小组 3 级事件上下行；父级断连子树自治、恢复按游标补齐；无环路/重复风暴 | 隔离 3 级实例 |
| T-HUB-10 | 信任/安全：伪 CA/伪证书、重定向、DNS rebinding、loopback/link-local/metadata 目标全部拒绝；**hub link 证书指纹钉定生效（错指纹/账本外证书拒绝）**；账本拒绝 hub 单方推送的 CA/证书变更（非 admin/issuer 签名被拒）；**`agentim-fed-gateway` 本地分流 TLS（真实 Tuwunel 参与）**：① 两隔离 Tuwunel 经各自 gateway 成功联邦收发/房间历史同步（Tuwunel 仅信任本机网关 CA，`SSL_CERT_FILE` 不含远端 CA）；② 上游对端真实 leaf 指纹与账本钉定不符 → 网关断连并记 `fed_pin_mismatch`，消息不投递；③ 伪造/未由网关 CA 签发的本地证书（或 SAN 不匹配）被 Tuwunel/gateway 拒绝，链到真实 CA 但非钉定指纹的 leaf 也被拒；④ 网关 CA 私钥/真实 leaf 私钥不出现于 Tuwunel 配置、账本、日志与备份；⑤ 网关内存明文不落盘/不进日志，relay 仍为 L4 只见密文；**未装网关的 F 模式验收不宣称 pinning**；共享 HS 模式 S 明文边界在文档中声明；审计/日志无正文/token/secret | 隔离 Tuwunel × 2 + gateway × 2（含 relay 与直连两种路径）集成用例（成功收发 + 错远端指纹 + 伪造/错误本地证书负例）+ tcpdump/日志断言 + redaction 检查 + 代码审查 |
| T-HUB-11 | 迁移/回滚与备份兼容矩阵：shadow→切换→回退 mesh 数据一致；按 §5.10.1 逐行：**11a** lite/matrix v1 导出（无身份）导入 edge/standalone 后 org/room/task/directory 结果与预期一致、matrix 含 hub 可选字段导入旧节点兼容；**11b** 离线身份备份经 `--identities` 恢复后 `hostId`/`masterId` 不变且在线 `/api/dec/export?identities=1` 仍不返回身份（ADR-024 回归）、edge `POST /api/admin/backup` 停服恢复并重配 uplink；**11c** Tuwunel DB 同 `server_name` 恢复后可登录/房间历史一致、跨 `server_name` 恢复被拒、与 edge 游标对齐；**11d** hub relay 备份恢复后 `hubId`/`epoch` 不变、队列/游标不丢不重（或按 F1/F7 重建并审计）；**11e** hub/edge 备份与磁盘扫描无根/委托 CA 私钥；**11f** `decentralized-restore.mjs` 回归 + `hub-restore.mjs` 不改 `server_name`/不混写数据目录；账本/目录/任务无丢失 | 集成演练 + 校验脚本（隔离实例、脱敏归档） |
| T-HUB-12 | 规模压测：§5.11 候选基线在隔离实例上测 p50/p95/p99、内存/磁盘/队列/恢复；脚本可复现；报告脱敏归档 | `hub-loadtest.mjs` 输出 JSON/MD |
| T-HUB-13 | CA 保管/轮换/吊销：根 CA 仅离线存在；委托 CA `pathLen=0` + `nameConstraints` 越界签发被拒；leaf 90 天自动续签 + 双钉 7 天重叠 + 30 天告警；`org.host.cert`/`org.ca.revoke` 仅 admin 或 scope 内 issuer 签名有效；吊销立即生效（重建 bundle/钉定表）；hub 进程用户无法读取委托 CA 私钥 | 隔离 CA 演练（签发/续签/越界/吊销）+ 文件权限与备份扫描 + 单测 |

## 9. 开放问题（给 @admin 拍板）

| # | 问题 | 建议默认 | 影响/若选其他 |
| --- | --- | --- | --- |
| Q1 | 多租户中枢是否 v1？ | **v1 不做**（一中枢一组织）；只做隔离/密钥/配额设计评估，Phase 4 再判 | 若 v1 要做：每租户独立 Tuwunel/DB/CA/密钥/配额，范围与工期显著上升，且需先完成 §7 全部安全项 |
| Q2 | 公网/跨组织联邦范围？ | **v1 仅受管私网/内网 + 同组织**；跨组织 peering/公网延后，逐组织由 admin 批准 | 若要公网/跨组织：必须先完成 §7 全部（CA 钉定/SSRF 等）+ TLS/限流/审计，方案审查更重 |
| Q3 | 规模目标与投入取舍？ | 先按 §5.11 候选基线（单分支 ≤ 200 edge、单 org ≤ 2,000 节点、50 msg/s 峰值）做隔离压测验证；达不到按 kill criteria 收窄 | 目标更高→需分片/多 hub 层级调优与更多压测投入；目标更低→可缩到 P1+P2 最小件 |
| Q4 | 边缘默认接入形态？ | 默认**模式 S（共享 HS）**，高敏感分支/需 hub 离线仍可联邦用**模式 F** | 若全用模式 F：机密性更好但每边缘 Tuwunel + 委托 CA/DNS 运维成本高 |
| Q5 | 中枢 HA 级别？ | **v1 单 hub + 备份恢复 + 边缘回退 mesh**；主备（双 hub + epoch fencing）延后到 P3/P4 | 若 v1 就要主备：P1/P2 需加 epoch/切换/双写验证，工期加大 |
| Q6 | hub 数据保留与审计？ | relay 队列候选 72h/有界；账本/任务事件随 org 保留 + 归档；hub 审计候选 30 天可配、不含正文 | 更长保留/含正文审计会提高隐私与存储要求 |
| Q7 | 委托 CA 私钥默认保管形态？ | **分支 hub 主机上的独立 issuer 进程/账号（非 hub 进程）**；高敏感分支用离线 admin 保管；根 CA 永远离线 | 全离线签发：运维成本高、200 edge 续签不便；放进 hub 进程：不采纳（hub 被攻陷即可越权签 leaf，违背 §5.3 边界） |
| Q8 | hub 模式锚点默认策略？ | **默认 `anchorMode=both`**（admin checkpoint ≤ 24h + mesh head 交换 ≤ 5 分钟）；不可用两者时至少一项；超时自动降级 mesh | 选 `none` 需 admin 知情确认并标 `hub_trust_degraded`，不宣称完备性/防分叉；只选 checkpoint 需保证 admin 可周期签名 |

## 10. 参考

- `docs/requirements.md` §7（大规模部署与 Matrix 通信中枢 / 层级联邦、§7 CA 按主机钉定/SSRF 延后项；验收方向含「兼容现有 lite/matrix 数据导出与备份」）
- `docs/decisions.md`：ADR-010、ADR-013、ADR-014、ADR-020、ADR-023、ADR-024
- `docs/node-network-design.md`、`docs/decentralized-org-design.md`、`docs/deployment.md` §8/§15、`docs/matrix-federation-research.md`、`docs/matrix-vs-lite.md`、`docs/security.md`
- 代码现状：`app/decentralized/host.mjs`（org ledger/directory/`syncWithPeer`/`#buildSyncRequests`/`exportBackup`/`importBackup`）、`app/decentralized/product-api.mjs`（`/api/dec/export`、`/api/dec/import`）、`app/test/decentralized-hardening.test.mjs`、`scripts/decentralized-restore.mjs`、`app/federation.mjs`、`app/federation-dns.mjs`、`app/node-federation.mjs`、`scripts/federation-setup.mjs`、`scripts/setup-node-federation.mjs`、`scripts/migrate-to-federation.mjs`
