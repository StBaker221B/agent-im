# Matrix 通信中枢 v2 细化：切换、新 host 加入与网络之网络（增补稿）

- 状态：**设计细化草案 v2（增补）；实现状态（2026-12-22）：切换/新 host 加入/多级 T-HUB-14..24 已完整实现并合入 main（HubClient shadow/primary/degraded 状态机与对账、锚点强制、attach 幂等/移除/重入、CA/issuer/relay/fed-gateway 与入站网关、三级树形 hub、备份恢复、边界与跨组织拒绝），测试见 app/test/hub-p2.test.mjs / hub-p3.test.mjs / hub-fed.test.mjs。**
- 角色与任务：architect（@rsi-designer）；任务 `task-mxvemet9-2270e0`；实现归 @rsi-coder，独立验证归 @rsi-reviewer。
- 基线与依赖：
  - 原基于 `main` `c0d86b9d4a3df6bde17f6cffdbd5f81df701f952` 新建；已 rebase 到含 #26 的最新 `main` `bc80706d41e9661c6e52adc59e55b516e1cfc381`，**仅新增本文件**，不改动其他文件。
  - 依赖 `docs/design/matrix-hub.md`（原 `docs/matrix-hub-adr @ 61a8f3e570d035abbc9c4341116edf4a91116b10`，已获 @rsi-reviewer APPROVE，并已随 #26 合入 main `bc80706`，内容与 `61a8f3e5` 一致；下称「approved 设计」或「61a8f3e5」）。
  - **本文是 61a8f3e5 的增补与细化，不修改、不替代其结论；如遇冲突，以 61a8f3e5 为准并回报 @rsi-lead/@rsi-reviewer 澄清。** 合入顺序：前置的 #26（`docs/matrix-hub-adr`）已合入，本文可独立评审合入。
- 标记约定：`【事实】`＝当前仓库/文档可核验（附证据）；`【假设】`＝设计假设，需验证；`【待决策】`＝需 @admin 拍板（汇总 §7，续 61a8f3e5 §9 的 Q1–Q8，编号 Q9–Q18）。
- 范围：只细化三块——① 无 hub → 有 hub 切换；② 有 hub 后新 host 的发现与加入；③ 网络之网络（多级 hub）。不扩 61a8f3e5 的 non-goals。
- 依据：`docs/design/matrix-hub.md @ 61a8f3e5`、`docs/requirements.md` §7、`docs/decisions.md` ADR-023/ADR-024、`docs/decentralized-org-design.md` §3/§4/§11、`docs/node-network-design.md` §3/§4、`docs/deployment.md` §13–§15，以及下列源码现状（§6 列出）。

## 0. 结论先行

1. **切换是「升级闸门 → 登记 → shadow 对账 → 分批切主用」的可回退流程，不是一次开关**。推荐组合：新 org/隔离环境试点 + 存量 org 走 shadow 对账后分批切主（方案 T2+T3，§1.4）。
2. **必须先升级、再写 hub 事件**：`reduceOrg` 对未知事件类型直接拒绝（`default: throw new Error("unsupported org event")`），`#mergeOrgEvent` 不落库被拒事件 → **只要还有 active host 不认识 hub 事件，就不能写 `org.hub.set`/`org.ca.*`/`org.host.cert`**，否则账本分歧（事实，§1.1）。新增 host 字段也被旧 reducer 白名单丢弃，同理。
3. **`org.hub.set` 只做「登记/切换/退役」，不切流量**：登记后由各 edge 本地显式配置 `uplink` + 先 `shadow`；切主用是 admin 显式、分批动作，每步可退回 `mesh-only`（§1.6–§1.7）。
4. **shadow 对账有硬门槛**：连续 ≥ 24h（候选）无差异、无 `unsupported-event`、锚点就绪、回滚演练完成才允许切主；`stateDigest`/`eventHeadHash` 不一致或同 id 不同 payload 即阻断（§1.7、T-HUB-14/16）。
5. **mesh 永不删，v1 作为 fallback + 锚点通道保留**；hub 故障/锚点过期/quarantine/epoch stale 自动降级 mesh，恢复需稳定窗口 + 再对账，防抖（§1.8）。
6. **回退只回退到同版本的 mesh-only，不支持降级到旧二进制**：账本一旦含 hub 事件，旧版 reducer 会拒绝 → 发布说明必须写明（§1.9，【待决策 Q11】）。
7. **新 host 加入：双入口并存（推荐 J-C）**——已有邀请方 host 可直连走现有 `/api/net/join`（路径 M），跨分支/仅 hub 可达走 hub `attach`（路径 H）；**两条路径的共同不变量不变：admin 签的 `org.invite` + 一次性 codeHash 是唯一准入依据，hub 只验证/转发，不签准入、不批准成员**（§2.3）。
8. **发现 ≠ 信任**：v1 权威来源是「邀请包（invite + hubHint）+ 账本 `org.hub.set` 自验签」；UDP 47890 仅提示（不做扩展，Q12）；DNS SRV 延后；hubHint 与账本不一致必须拒绝并审计（§2.2）。
9. **attach 有完整校验链与幂等语义**：`org.invite` → invitee 公钥 → `hostCert` → 请求签名；`attachId` 幂等、nonce 重放窗口、一次性邀请、expiry、旧 epoch 403（§2.3–§2.5）。
10. **网络之网络：v1 只做「同 org、单父、树形、最多 3 级 hub + edge」**；兄弟分支经最近公共祖先 hub 转发；跨组织/多租户/公网/hub 网状/多主均明确 non-goals，需另立 ADR 与 @admin 拍板（§3.1、§3.7）。
11. **执行 RPC 不经 hub**：`/api/net/exec/turn` 仍由 host 直连，hub 永不成为执行位置或代理执行流量；hub 只承载房间消息（Matrix）与控制面中继（§3.6）。
12. **红线与信任边界沿用 61a8f3e5**：hub 不签账本、不改写状态；可检测回滚靠 head 链，分叉/遗漏靠强制锚点；无锚点只能标 `hub_trust_degraded`，不得宣称完备性。

---

## 1. 无 hub → 有 hub 的切换（Cutover）

### 1.1 关键事实与切换约束

| # | 事实（可核验） | 对切换的含义 |
| --- | --- | --- |
| F1 | `reduceOrg` 对未知事件类型抛 `unsupported org event`（`engine/src/decentralized/org-ledger.mjs:771-772`）；`#mergeOrgEvent` 将被拒事件丢弃、不写入 `orgEvents`（`app/decentralized/host.mjs:724-757`） | **升级闸门（R1）**：组织内任一 active host 未升级，都不能写入 `org.hub.set`/`org.ca.*`/`org.host.cert`/`hub.checkpoint` 等新事件，否则该 host 永久拒绝并与组织分歧 |
| F2 | `matrixHostFields` 只保留 `matrixServerName`/`matrixPort`/`matrixCaCert`/`masterMatrixId` 白名单字段（`org-ledger.mjs:156-173`），`org.member.join`/`org.host.bind` 只写这些字段（`org-ledger.mjs:218-225, 641-651`） | 新增 host 字段（如 `tlsCertFingerprint`/`relayEndpoint`/`role`/`hubId`）在旧 reducer 会被丢弃；**要么随升级后的新事件承载，要么等全部 host 升级**。不依赖「旧节点保留未知字段」的假设 |
| F3 | 现有邀请/加入：`org.invite`（admin 签、一次性、可带 `codeHash`、`expiresAt`）→ `POST /api/net/join` → `org.member.join` → `POST /api/net/orgs/:id/events`（`host.mjs:812-898, 4419-4476`；reducer 校验 `org-ledger.mjs:556-654`）；`org.member.join`/`org.host.bind` 允许 bootstrap 无 active-host 签名（`host.mjs:4458-4471`） | 路径 H（hub attach）可复用同一邀请与归约语义；hub 的 bootstrap 校验镜像此例外，但**仍由 reducer/各 edge 判有效** |
| F4 | 现有同步：`syncTargets` 取所有 active host 的 endpoint（`host.mjs:2627-2645`），`syncNow` 逐目标 `/api/net/sync`（`host.mjs:2673-2685`、`4539-4575`），呈 O(N²) 扁平 mesh | 切换前后 mesh 保留即天然 fallback；shadow 对账以「mesh 结果 vs hub 结果」比对 |
| F5 | 签名请求：`X-AgentIM-Host/Ts/Nonce/Sig`，±10 分钟时间窗，nonce 16–64 hex、去重缓存持久化 11 分钟；签名公钥从账本中 active host 查（`host.mjs:2252-2317`） | hub 链路沿用同一模型；**bootstrap 阶段（host 尚未 active）需以 `hostCert → invitee 公钥` 链验签**（§2.3） |
| F6 | 发现：UDP 组播 `239.255.42.99:47890`（`engine/src/node-discovery.mjs:11-12`；`docs/decentralized-org-design.md` §3.1），仅同广播域，发现≠信任；邀请可经 `/api/net/invitations` 投递（`host.mjs:4055-4208`） | 跨分支/跨 VLAN 不可依赖 UDP；v1 用邀请包/账本/手工 seed |
| F7 | 联邦：每 host 自签私有 CA + leaf、`ca-bundle.pem` 汇总活跃 host CA、本地 DNS 应答器（`app/federation.mjs`、`app/federation-dns.mjs`、`docs/deployment.md` §15）；非 `localhost` 的 `server_name` 首次启动后不可更改（`docs/deployment.md` §15、`docs/requirements.md` §7） | **已有联邦 host 默认只能走模式 F**，不能原地改 S；S 只适合新 host/新 MXID |
| F8 | 移除：`org.host.remove` 置 removed 并清理目录快照（`host.mjs:759-770, 1289-1297`；`org-ledger.mjs:674-699`）；`org.member.remove` 连带移除其 hosts（`org-ledger.mjs:685-699`） | 移除语义可直接驱动 hub 侧停投递/清缓存；注意传播窗口（§2.6） |
| F9 | `org.host.bind` 只拒绝已 active 的 hostId（`org-ledger.mjs:640`）；`org.member.join` 同样只检查 active（`org-ledger.mjs:602-603`） | 被移除 hostId 技术上可重新加入 → 需策略决定（【待决策 Q15】） |

### 1.2 前置闸门（Readiness Gates，R0–R7）

切换前逐项检查并留审计（建议脚本化输出 JSON 报告，脱敏归档）：

| 闸门 | 要求 | 证据/判定 | 失败处置 |
| --- | --- | --- | --- |
| R0 范围 | 选定试点 org 与第一级 hub 位置；每 host 选定 S/F/mesh（§1.3） | 切换计划记录（orgId、host 列表、模式、批次、负责人、回滚窗口） | 不启动 |
| R1 版本/能力 | 所有 active host 已升级到支持 hub 事件与字段的版本 | 探测每个 active host 的能力（细化建议：`GET /api/net/info` 增加 `capabilities`，如 `hub.v1`/`org.hub.v1`；未实现前以版本号 + 隔离演练代替）；全部通过 | 阻断写 `org.hub.set`；只在隔离/新 org 试点 |
| R2 备份 | 全部 edge 备份（含离线身份备份）、Tuwunel DB 备份（若适用）、CA 私钥独立备份；恢复演练完成 | 按 61a8f3e5 §5.10.1 矩阵；备份文件不含 CA 私钥于 hub 目录 | 不启动 |
| R3 CA/证书 | 模式 F/多级：根 CA 离线；分支委托 CA 由独立 issuer 进程/账号持有（不在 hub 进程）；hub TLS 证书/指纹就绪；`org.ca.set`/`org.ca.delegate`/`org.host.cert` 流程可签 | 61a8f3e5 §5.3；私钥不落 hub 备份/日志 | 只用模式 S/纯中继或延后 F |
| R4 网络 | hub 主机/端口/防火墙、证书指纹、受管私网内（v1 前提）；隔离演示用临时目录+随机端口，不触碰 8790/8791/18991 | 连通性/端口检查清单 | 不启动 |
| R5 锚点 | `anchorMode=both`（默认），checkpoint 周期、mesh 观测通道至少 1 条 | 61a8f3e5 §5.6；未配置则只能 `none` 并标 degraded（【待决策】是否允许生产） | 补齐后才切主用 |
| R6 红线 | 隔离实例通过 T-HUB-1/2/3；hub 启动守卫、API 403 `hub_role_forbidden`、审计 | 测试报告 | 不进入 P2/切换 |
| R7 回滚演练 | 至少一次「shadow → 回退」与「primary → fallback → 恢复」演练 | 演练记录 + 审计 | 不切主用 |
### 1.3 接入模式选择（S / F / mesh）

在 61a8f3e5 §5.3 基础上，给切换期的决策表（按 host 判定，不是按 org 一刀切）：

| 条件 | 推荐模式 | 理由/限制 |
| --- | --- | --- |
| 新 host、轻量分支、接受 hub 可见房间明文 | **S** | 不跑本地 Tuwunel；MXID 属 hub `server_name`；**不可原地迁回自有 HS** |
| 已有非 `localhost` `server_name` 的联邦 host | **F**（保持） | `server_name` 与 MXID 不可变（事实 F7）；保留房间历史/主权；需 CA/DNS/relay/网关（P3） |
| 只有 `localhost`/无联邦的存量 mesh host | **mesh 或 F** | v1 不强制接入；接入 hub 控制面可先做「模式无关」的 uplink（控制面 relay 对 S/F/mesh 都可用），房间消息按所选 HS 模式 |
| 高敏感分支、需 hub 离线仍可联邦 | **F** | hub 只做元数据/控制面中继 + DNS/CA 委托 + 可选 L4 relay |
| 无本地运维能力/资源受限站点 | **S** | 资源候选见 61a8f3e5 §5.11（需压测） |

- **混合模式**：一个 org 可存在 S/F/mesh 混合。注意：同一 Matrix 房间跨 S 边缘（MXID 在 hub HS）与 F 边缘（MXID 在自有 HS）需要 hub homeserver 与分支 HS 之间的联邦（DNS/CA 委托 + P3 网关钉定）【假设 A3，需 T-HUB-4/10 验证】。**P1/P2 只做单模式隔离演练；混合 S/F 从 P3 且 T-HUB-10 通过后才允许**（【待决策 Q9】）。
- **「mesh host 不接 hub」的语义**：它继续按现有 mesh 与所有 active host 同步；hub 模式下其他 edge 仍可经 mesh 交换它的账本事件（因为 mesh 保留）；它不能享受 hub 的批量/缓存/离线队列。若后续要接入，按 §1.7 走 attach+shadow 即可。

### 1.4 切换策略对比（方案 ≥ 2）

| 维度 | T1：Big-bang 一次切主 | **T2：shadow 对账 → 分批切主（推荐存量）** | T3：新 org/隔离试点（推荐先行） |
| --- | --- | --- | --- |
| 做法 | 升级全部 → 部署 hub → `org.hub.set` → 所有 edge 直接 primary | 升级 → 部署 hub → `org.hub.set` → 各 edge attach 为 shadow → 对账达标 → 逐批切 primary（mesh 保留） | 不改存量 org；新建试点 org/隔离环境跑全套 hub；稳定后再按 T2 处理存量 |
| 风险 | 无对账窗口；配置/数据问题直接暴露；回滚靠 fallback | 多一步流程、shadow 期间有额外带宽；但每步可退 | 存量暂不受益；需维护两套拓扑文档 |
| 可验证性 | 弱 | 强（digest/head/游标对账 + 演练） | 强（隔离、不碰现网） |
| 回滚 | 切回 mesh-only（秒级到分钟级） | 任何一步退回上一步 | 不影响存量 |
| 复杂度/工期 | 低 | 中 | 低 |
| 结论 | 不单独采用 | **采用（存量）** | **采用（先行）**；组合 = T3 试点 → T2 存量 |

### 1.5 部署 hub（步骤与边界）

沿用 61a8f3e5 §5.1/§5.10，不重复其细节；切换期要点：

1. **独立实例/主机**：同一安装包，`AGENT_IM_ROLE=hub`，独立数据目录与独立进程；建议独立主机/VM（资源候选 2 vCPU / 4 GB / 50 GB SSD，待压测）。
2. **配置**：`AGENT_IM_HUB_ID`、`AGENT_IM_HUB_LISTEN`（及 TLS 证书/指纹）、可选 `AGENT_IM_HUB_PARENT`；不配置 runtime/gateway/turn/exec/workspace。
3. **模式 S 附加**：hub 运行 Tuwunel homeserver（独立 `server_name`，如 `hq.corp.example`）；模式 F/纯中继可不跑 homeserver。
4. **启动核对**：启动守卫日志（禁用 runtime/gateway/turn/exec）、`GET /api/hub/v1/info` 返回 `hubId/orgId/role/epoch/parent/server_name/指纹/协议版本/hubHead`、红线试探 403 + `hub_redline_denied` 审计、审计可导出。
5. **隔离优先**：临时数据目录 + 随机端口 + 合成 edge 演练（不触碰 8790/8791/18991 与生产数据）；P1 不宣称安全（hub link 真钉定在 Phase 2，见 61a8f3e5 §5.6）。
6. **不变量**：hub 数据目录与 edge 数据目录分离；CA 私钥不入 hub 进程/备份；hub 身份 `hubId` 独立于 `hostId`（细化建议：`hub_` 前缀），**永不进入 `hosts`/执行位置候选**。

### 1.6 `org.hub.set` 登记与校验（细化建议，字段以 61a8f3e5 §5.1/§5.4 为准）

- **语义**：admin 签名的账本事件，声明本 org 的 hub 注册表；不直接切流量（流量由 edge 本地 `hub.mode` 控制）。
- **记录字段（细化建议）**：每条 hub：`hubId`、`publicKey`（Ed25519）、`endpoint`、`tlsCertFingerprint`/`caFingerprint`、`parent`（hubId 或 null）、`scope`（如 `branch:b1`、`subtree:b1/a1`，根为 `org`）、`epoch`、`status: active|draining|retired`、可选 `matrixServerName`、`matrixPort`、`protocolVersion`。
- **reducer 校验（建议）**：
  - 仅当前 active admin 可签；签名规则沿用 61a8f3e5 §5.6 现状（单管理员直接落账；多管理员走现有协同签名）。后续若加严为多数签属安全加固，单独评审，本文不改 61a8f3e5 结论。
  - `hubId` 唯一；`parent` 必须存在/为 active 且不能自指、不能成环；层级深度 ≤ 候选 3（§3.2）。
  - `scope` 必须是父级 scope 的子集（`scope ⊆ parent.scope`）；同一父下 scope 不重叠。
  - `epoch` 单调递增（同一 org 的 hub 注册表或每 hub 各自计数，二选一，实现契约定稿；建议**全局注册表 epoch**，边缘只认最新）。
  - 拒绝旧 epoch 复活：边缘/ hub 收到低于已知 epoch 的请求 → 403 `hub_epoch_stale`。
  - **hub 不签 `org.hub.set`**；hub 只能转发；任何 hub 单方推送的 CA/登记变更无效（61a8f3e5 §5.3/§5.6）。
- **写入时机**：R0–R7 通过后才签；先登记 `status=active`，各 edge 仍默认 `mesh-only`；admin 逐个 host 配置 `uplink` 进入 shadow（§1.7）。
- **变更/切换 hub**：新 `org.hub.set` epoch+1（新增/替换 endpoint/指纹）→ 边缘清理旧游标并重新 attach → 旧 hub 收到请求返回 403 `hub_epoch_stale`；证书/指纹轮换沿用 61a8f3e5 §5.3 双钉 7 天重叠（候选）。
- **退役/移除**：新 `org.hub.set` epoch+1 将 hub 置 `retired` 或移除 → edges 停 uplink、回退 mesh、清缓存；旧 hub 证书吊销（复用证书吊销版本 + 账本事件，见【待决策 Q10】）；审计保留。
- **旧节点视角**：写 `org.hub.set` 前必须过 R1；新 reducer 必须把 hub 登记派生到可查询状态（如 `state.hubs`），且不改变 `state.hosts` 语义（hub 不是 host）。

### 1.7 Uplink attach、shadow 对账与切主用状态机

**每 host 每 org 的状态机**（细化建议；配置项与 61a8f3e5 §5.1 对齐）：

```
S0 mesh-only ──(admin 配置 uplink + attach)──▶ S1 shadow
S1 shadow ──(对账连续通过 + admin 确认 + 锚点就绪)──▶ S2 primary
S2 primary ──(自动降级条件 / admin)──▶ S3 degraded(fallback mesh)
S3 degraded ──(稳定窗口 + 对账通过 [+admin 确认])──▶ S1 shadow（再入）──▶ S2
任意状态 ──(admin 回滚)──▶ S0 mesh-only
```

| 状态 | 触发进入 | edge 行为 | 对 hub 的访问 | 退出/条件 |
| --- | --- | --- | --- | --- |
| S0 mesh-only | 默认；回滚目标 | 现状行为不变（`syncTargets`/`syncNow`，`host.mjs:2627-2685`） | 不联系 | 配置 `uplink` + `POST /api/hub/v1/attach` → S1 |
| S1 shadow | attach 成功；或 admin 指定 | **以 mesh 为主同步不变**；额外把本地账本事件/目录快照/任务事件/presence 按游标 push 给 hub；从 hub pull 到**只读暂存区**，不写本地主状态；按摘要/游标对账并写 shadow 报告（只记计数/摘要，不含 payload） | push/pull/heartbeat | 达标 → S2；差异/不支持事件/超时 → 告警或 S0 |
| S2 primary | admin 显式动作（逐 host/分批，写 `hub_cutover` 审计） | 本地事件先落本地账本（真相/离线可用）→ 入 outbox → push hub → pull hub 增量 → 验签/归约/去重；**mesh 保留**（锚点头交换 + fallback）；Matrix 模式 S 经 hub C-S，模式 F 经联邦 | push/pull/heartbeat/anchor | 降级条件 → S3；admin 回滚 → S0 |
| S3 degraded | 自动降级条件（§1.8）或 admin | 控制面同步回退 mesh 为主；停止依赖 hub 增量；保留 outbox/cursor/known-head 以便恢复；写 `hub_degrade` 审计；UI/状态标 `hub_trust_degraded`（无锚点时） | 停止 push/pull（可保留心跳探测） | 稳定窗口 + 对账通过 → S1（或 admin 确认直接 S2）；admin → S0 |

**shadow 对账口径（建议，P2 定稿实现）**：

- 比较项：`stateDigest`（hub 快照字段 vs 本地同函数计算）、`eventHeadHash` / `headHash` 链、事件 id 集合差（hub 有本地无 / 本地有 hub 无）、目录快照 `(hostId, seq)` 差、任务事件 `(taskId, authorityHostId, seq)` 差、presence 不做强对账（best-effort）。
- 差异分类：`missing_on_hub`、`missing_on_edge`（shadow 期间允许 hub 尚未收到，标观察）、`divergent_payload`（同 id 不同内容 → **立即停止切主用并告警**，属异常/攻击信号）、`unsupported_event`（版本闸门失败 → 阻断）。
- 通过门槛（候选，P2 压测/演练校准）：连续 ≥ 24h；至少覆盖 1 次本地新事件写入并被 hub 正确回传；`missing_on_edge`/`divergent_payload`/`unsupported_event` = 0；`missing_on_hub` = 0 持续 ≥ 1 个同步周期；锚点已配置且未 stale；本 org 完成过一次回滚演练；admin 确认。对**新加入 host**（账本由邀请方/ hub 快照而来）可缩短窗口（如对账一致即可，候选 10 分钟），由 admin 确认。
- 对账结果与切主决策写审计（`hub_shadow_report`、`hub_cutover`），只含摘要/计数/结果。

**切主用顺序（单 host）**：admin 置 `hub.mode=primary` → 先执行一次全量 push（outbox 清空到 cursor）→ pull 到最新 → 与本地合并 → 校验 `hubHead` 延续已知 head → 开启主路径 → 写审计。**切主用是逐 host 显式动作**；org 级「切换完成」= 目标 host 集合全部 primary 且稳定 ≥ 24h。

**并发/幂等**：push/pull 的事件 id 幂等（61a8f3e5 §5.5）；同一事件同时从 hub 与 mesh 到达去重；`knownHead` 不延续 → 409 `hub_head_mismatch` → 记 `hub_rollback_detected`（61a8f3e5 §6）。
### 1.8 mesh fallback、自动降级与恢复

- **自动降级触发（任一）**：hub 连续 N 次心跳/拉取失败（候选 3 次且 ≥ 30s）；`hub_anchor_stale` 超 `anchorDegradeAfter`（61a8f3e5 §5.6）；`hub_quarantine`（检测到回滚/分叉/遗漏证据，立即）；403 `hub_epoch_stale`；hub `status=draining`/维护；连接错误/超时超阈值。→ 进入 S3：控制面回退 mesh（原 `syncTargets` 路径），模式 S 房间消息仍依赖 hub HS（hub 宕则不可用，写 outbox 重试），模式 F 本地/直连联邦继续。
- **恢复**：hub 恢复且心跳/拉取成功、锚点新鲜；**稳定窗口**（候选 10 分钟）后自动回 S1 做一次对账，通过后回 S2；或 admin 显式确认直接 S2。**防抖**：窗口内再次失败不重试主路径；24h 内降级 ≥ 3 次 → 告警并建议回退 S0（见 kill criteria）。
- **锚点/Audit**：`hub_degrade`、`hub_recover`、`hub_anchor_stale`、`hub_quarantine`；不记录正文/令牌/payload。
- **v1 不减少 mesh peer**：61a8f3e5 §5.10 提到「可选减少 mesh peer」，v1 建议**不做**（mesh 是 fallback 与锚点通道；减少 peer 需单独验证并另立任务）。

### 1.9 回滚、数据/导出兼容与降级约束

**回滚步骤**：

- **单 edge 回滚（秒级–分钟级）**：设 `hub.mode=mesh-only`（或移除 uplink 配置）→ 停 push/pull → 保留 `hub-link`/known-head 审计副本（可选清理游标）→ 让既有 `syncNow` 覆盖所有 active host endpoints → 校验下一次 mesh 同步成功并补齐（digest 对账）→ 写 `hub_rollback` 审计。
- **org 级回滚**：全部 edge 切回 S0 → admin 签 `org.hub.set`（epoch+1，`status=retired` 或移除）→ 停 hub、吊销/替换指纹 → 保留审计证据 → hub 缓存可丢弃重建；账本事件不回滚（append-only）。
- **模式 S 的不可逆边界**：S 边缘的 `server_name`/MXID 归属 hub，不能原地迁回自有 HS（61a8f3e5 §5.3/§5.9）。回滚 mesh 只回退**控制面**；房间消息仍依赖 hub homeserver 继续运行，或按新 HS 重建（导出/重建成本明示，属单独迁移）。**因此 S 模式切换前必须让 admin 书面确认此不可逆点**。
- **数据兼容**：
  - edge 新增本地文件（建议 additive，旧版忽略）：`hub-link.json`（hubId/endpoint/指纹/mode/epoch）、`hub-outbox`/`hub-cursors`（per stream 游标）、`hub-known-head`（head 链与已见摘要）、`hub-shadow-report`。纳入 edge 停服备份与恢复（同 hostId 恢复后按游标重同步）；**不写入 `/api/dec/export` v1**，不改 `decentralized-restore.mjs` 契约（61a8f3e5 §5.10.1）。
  - hub 状态是准权威缓存 + 队列 + 审计；丢弃缓存可从账本 + edges 重建；`hubId` 密钥与审计不可丢（61a8f3e5 §5.10.1 #6）。
  - **降级（downgrade）约束**：账本一旦含 `org.hub.set`/`org.ca.*`/`org.host.cert`/`hub.checkpoint` 等新事件，旧二进制 reducer 会拒绝并无法收敛（事实 F1）→ **不支持回退到不认识这些事件的旧版本**；回滚只到「同版本的 mesh-only」。发布说明与升级文档必须写明（【待决策 Q11】）。
- **导出/备份兼容**：直接沿用 61a8f3e5 §5.10.1 的 9 行矩阵；本文只补：hub 相关新增文件属 edge 备份的一部分（行 4 的补充），Tuwunel DB（模式 S 在 hub 备份内；模式 F 在 edge 备份内）不变。

### 1.10 验收（T-HUB 增补）与 kill criteria

- **T-HUB-14 切换全流程演练（隔离实例，P2/P3）**：2–3 个 host 的 mesh org → 能力探测（含「1 个未升级 host」负例：阻断 `org.hub.set`）→ 隔离部署 hub（临时目录/随机端口）→ `org.hub.set` → 各 edge attach `shadow` → 写入合成账本/目录/任务事件 → 对账 `stateDigest`/`eventHeadHash`/游标一致 → 切 `primary` → 事件经 hub 传播且 mesh 仍在 → kill hub 触发 `hub_degrade`（mesh 恢复同步、审计/状态正确）→ 恢复 hub → 稳定窗口后对账补齐、无重无丢 → 回滚 S0 → `org.hub.set` retired → 清理。断言：全程事件集合/归约状态一致、无重复、审计字段不含 payload。
- **T-HUB-15 版本/降级/导出兼容（P2）**：构造含 `org.hub.set` 的账本，用旧 reducer 断言 `unsupported org event`（证明不能降级）→ 文档/发布说明含「不支持降级」声明；edge 新增 hub 文件随备份恢复（同 hostId）后被旧版忽略；`/api/dec/export` 输出不含 hub 私有状态；`decentralized-restore.mjs` 回归通过（对应 61a8f3e5 T-HUB-11b/11f 补充）。
- **T-HUB-16 shadow 差异阻断与 fallback 防抖（P2）**：注入 `divergent_payload`（同 id 不同内容）→ 阻断切主用并告警；注入 `missing_on_edge`/`unsupported_event` → 阻断；hub 抖动（kill/restart 循环）→ 只降级一次、稳定窗口内不回切、24h ≥3 次触发告警/回退建议；锚点过期超阈值 → 自动降级；`hub_epoch_stale` → 立即降级并拒绝旧 hub。

**Kill criteria（切换层面，补充 61a8f3e5 §5.9）**：

1. 任一 active host 无法升级到支持 hub 事件的版本 → 不做该 org 的 `org.hub.set`；只在隔离/新 org 试点。
2. shadow 对账 ≥ 48h 不收敛，或出现无法解释的 `divergent_payload` → 停止切主用，回退 mesh-only，定位后再评估。
3. 24h 内降级 ≥ 3 次（flapping）→ 回滚 S0，重新评估网络/容量/锚点配置。
4. 模式 S 的不可逆成本 admin 不能接受，且 F 的 CA/DNS/relay 运维也不可接受 → 按 61a8f3e5 §5.9 #3 收窄或停止。
5. 触发 61a8f3e5 §5.9 任一 kill criteria（性能/信任/复杂度/时间盒）→ 收窄或停止。

---

## 2. 有 hub 后新 host 的发现与加入

### 2.1 场景与目标

| 场景 | 说明 | 复用/新增 |
| --- | --- | --- |
| J1 新成员 + 新 host | 新人类成员首次安装，加入已有 hub 的 org | 现有 `org.invite` + 新 attach（路径 M/H） |
| J2 已有成员的新 host | 同一 master 绑定第二台 host | 现有 `org.host.bind` + attach |
| J3 子 hub 加入父 hub | 多级拓扑（§3） | `org.hub.set`（parent/scope）+ hub-to-hub attach |
| J4 替换/重装 host | 旧 host 移除后新 host 加入 | 新 hostId + 新邀请（或 Q15 决策） |

目标：新 host **只需 hub（或邀请方 host）可达**即可完成加入；不依赖 UDP 跨广播域；不绕过账本/邀请校验；hub 不获得签发成员资格的能力。

### 2.2 发现不是信任（发现阶梯）

| 方式 | v1 | 权威性 | 信任来源 | 说明/限制 |
| --- | --- | --- | --- | --- |
| **邀请包（Join Bundle）** | ✅ 推荐 | 权威（最终以账本为准） | 账本自验签（genesis→admin→`org.invite`→`org.hub.set`）+ 邀请码带外确认 | 含 `orgId`、`inviteId`、一次性 `code`、`expiresAt`、inviter endpoint（路径 M）、`hubHint {hubId, endpoint, publicKey 指纹, tlsCertFingerprint, epoch}`；**hint 不是信任源**：与账本 `org.hub.set` 不一致 → 拒绝 + 审计 `hub_hint_mismatch` |
| **手工 seed（admin 输入）** | ✅ | 同上 | 同上 | 输入 inviter endpoint（现有 `/api/dec/orgs/join`）或 hub endpoint + 邀请；同样必须账本校验 |
| **LAN UDP 47890 提示** | 可选，不扩展（Q12） | 非权威 | 无（发现≠信任） | 现状仅同广播域（事实 F6）；可提示同网段 hub/邀请方，**必须**经账本/邀请校验后才能 attach；跨分支不可达 |
| **DNS SRV / well-known** | ❌ 延后（P3+） | 若做只作提示 | 账本/证书 | 如 `_agentim-hub._tcp.<org-domain>`；不在 v1 验收；不与 Matrix SRV 混用 |
| **hub 主动发现新 host** | ❌ | — | — | 方向相反；v1 只由新 host 主动 attach（或邀请） |

**不变量**：发现方式只决定「先联系谁」，不决定「是否信任」；信任判定永远来自账本签名事件（admin 公钥链）与 TLS 指纹钉定（Phase 2 起）。
### 2.3 加入流程：路径 M 与路径 H（含 attach 校验链）

**入口方案对比**：

| 维度 | J-A 只走 hub | J-B 只走邀请方 host（现状 `/api/net/join`） | **J-C 两者并存（推荐）** |
| --- | --- | --- | --- |
| 跨分支/仅 hub 可达 | ✅ | ❌（要求新 host 能直连邀请方 host） | ✅（用 H） |
| 改动量/兼容 | 中（hub 承担加入引导） | 最小（现状） | 中（两条路径 + 共用不变量） |
| 信任风险 | hub 入口集中，需防 hub 伪造引导（靠本地验签） | 低 | 低（相同校验） |
| 单点可用性 | hub 不可达则不能加入 | 邀请方离线则失败 | 可切换 |
| 测试面 | 一条路径 | 一条路径 | 两条路径 + 共享断言（T-HUB-17/18） |
| 结论 | 不单独采用 | 保留为默认路径 M | **采用**：默认 M；跨分支/仅 hub 可达或 admin 显式生成 hub 绑定时用 H |

**路径 M（邀请方 host 协助，默认；复用现状）**：

1. 新 host 首启：生成 host 密钥/master 身份（或导入已有 master），得到本地 `hostId`。
2. admin 签 `org.invite`（含 invitee 公钥、`expiresAt`、可选 `codeHash`；`org-ledger.mjs:123-148`）；通过邀请包/链接/带外把 `inviteId + code + inviter endpoint + hubHint` 给新 host。
3. 新 host → `POST <inviter>/api/net/join`（`host.mjs:4419`）→ 校验邀请 → 返回组织账本事件快照（现含 `org.hub.set`）。
4. 新 host 本地 `reduceOrg` 验证全部签名；核对 `hubHint` 与账本 `org.hub.set` 一致（`hubId`/公钥指纹/TLS 指纹/epoch/endpoint）；不一致 → 中止 + `hub_hint_mismatch` 审计。
5. 新 host 签 `org.member.join`（`host.mjs:876-890`）→ POST `/api/net/orgs/:id/events` → 邀请方/其他 host 归约；mesh 传播。
6. 新 host → hub `POST /api/hub/v1/attach`（见下）→ 获取 hub 配置/锚点策略/游标；默认进入 **shadow**，对账一致后切 primary（§1.7；新 host 窗口可缩短）。
7. 模式 S：Matrix 账号供给按 Q13；模式 F：自有 Tuwunel + leaf CSR/`org.host.cert`/DNS/relay（§2.4）。

**路径 H（hub 协助，跨分支/仅 hub 可达）**：

1. admin 签 `org.invite`（账本）；另在 hub `POST /api/hub/v1/invite`（admin 签名）登记一次性绑定：`inviteId`、invitee 公钥（若已知）、`codeHash`、`expiresAt`、`maxUses=1`、`hubId/epoch`。**hub 不生成 `org.invite`，只引用账本事件**；绑定是本 hub 的本地记录（不改变账本真相）。
2. 新 host → `POST /api/hub/v1/attach`（bootstrap；见下），带 `orgId/hubId/epoch/inviteId/code/invitee/host/hostCert/mode/protocolVersion`。
3. hub 校验通过后返回：hub 配置/指纹、锚点策略、**组织账本压缩快照 + 引导游标**（来自 hub 缓存的已签名事件）。
4. 新 host 本地 `reduceOrg` 全量验签（含 genesis、admin、`org.invite`、`org.hub.set`、CA 事件）；失败 → 拒绝加入并审计。
5. 新 host 签 `org.member.join` → 通过 `POST /api/hub/v1/push`（bootstrap 信封：携带 `hostCert` + `inviteId`；事件类型限 `org.member.join`/`org.host.bind`，镜像 `host.mjs:4458-4471` 的 bootstrap 例外）提交；hub 用 reducer 校验后入日志并向 edges 转发；**各 edge 仍本地验签/归约**——hub 不批准成员资格。
6. `attach` 状态从 `awaiting_join` → `active`（hub 账本归约见到该 host 为 active）；新 host 同时以「自己 pull 到自己的 join 事件 + 本地 reduce 成功」为最终确认；随后同路径 M 第 6–7 步。

**`POST /api/hub/v1/attach` 细化契约（建议，字段以 61a8f3e5 §6 为准）**：

- **认证（两种情形）**：
  - (a) 账本中已 active 的 host（路径 M 第 6 步 / 存量 host 接 hub）：沿用 `X-AgentIM-Host/Ts/Nonce/Sig`（±10 分钟、nonce 去重，事实 F5），公钥从 hub 所持账本的 `state.hosts[hostId]`（active）取。
  - (b) 尚未 active 的新 host（路径 H bootstrap）：`X-AgentIM-Host: <新 hostId>` + 签名用 host 私钥，但 hub 的验签公钥来自请求内 **`hostCert` 链**：账本 `org.invite`（admin 签）→ `invitee.publicKey`（账本内）→ 校验 `hostCert`（invitee master 签，绑定 `hostId`/host 公钥，复用 `verifyHostCert`）→ 用 `hostCert.hostPublicKey` 验请求签名；同时校 `inviteId` 存在/未用/未过期/codeHash 匹配/invitee 匹配。**任一环失败 401/403 + 审计；不信任请求里任何未经账本锚定的公钥**。
- **请求体（建议）**：`{orgId, hubId, epoch, mode: "shadow"|"primary", inviteId?, code?, invitee?, host: {hostId, publicKey, name, endpoint, endpoints}, hostCert?, protocolVersion}`。
- **校验**：`org.hub.set` 中 hubId 为 active、epoch 匹配（否则 403 `hub_epoch_stale`）；`mode=primary` 仅允许已 active 的 host 且须 admin 配置确认（hub 侧无法知道本地配置，按 host 签名 + 账本 active 校验；切主用的授权在 edge 本地 admin 动作）；scope 校验（host 所选 hub 在该 host 所属分支/子树 scope 内）；速率限制。
- **响应（建议）**：`{ok, hubId, orgId, epoch, attachId, status: "awaiting_join"|"active", hub: {endpoint, publicKey, tlsCertFingerprint, serverName?, protocolVersion}, bootstrap: {hubSeq, stateDigest, eventHeadHash, events[]} | {cursor, more}, anchorPolicy: {anchorMode, checkpointMaxAge, headGossipMaxAge, anchorStaleAfter, anchorDegradeAfter}, hubHead, retryAfterMs?}`。
- **错误码**：400 参数；401 签名/时间窗/nonce 重放；403 非 active/invite 不匹配/code 错/scope 越界/hub epoch；404 invite/hub 不存在；409 invite 已用/attach 冲突/`hub_join_pending`（附 `retryAfterMs`，因 hub 账本尚未同步到 join 事件）；410 邀请过期；429 限流。
- **幂等**：`attachId = sha256("agentim-hub-attach-v1\n" + orgId + "\n" + hubId + "\n" + hostId + "\n" + (inviteId ?? ""))`；同 `attachId` 重复请求（新 nonce、同参数）返回当前状态，不重复建游标/不重复消费；同 `attachId` 不同 hostId/公钥/invite → 409 `attach_conflict` + 审计。**nonce 去重（防重放）与 attachId 幂等（防重复提交）是两件事，都要实现**。
- **hub 账本滞后**：`hub_join_pending` + 重试（`retryAfterMs`，候选 1–5s，指数退避至上限）；新 host 可同时走邀请方 host 的 mesh 路径推进 join 事件传播。

### 2.4 endpoint、信任、CA/DNS（新 host）

| 维度 | 模式 S（新 host） | 模式 F（新 host） | 说明 |
| --- | --- | --- | --- |
| 控制面 hub link | `org.hub.set` 的 endpoint + TLS 指纹钉定（Phase 2 起真钉定）+ 签名请求 | 同左 | 首次提示来自邀请包，但**必须与账本一致**；不一致拒绝 |
| hub 身份 | `hubId` Ed25519 公钥（账本） | 同左 | 边缘拒绝非 active/旧 epoch hub |
| Matrix `server_name` | hub 的 `matrixServerName`（如 `hq.corp.example`）；localpart 命名空间由 hub 分配（如 `h-<hostId>-...`） | 新 host 自选/分支子域（如 `h1.b1.hq.corp.example`），受委托 CA `nameConstraints` 约束 | S 不可迁回自有 HS；F 不可改已有 server_name |
| TLS 证书 | hub HS leaf 由 org root CA/委托 CA 签发（61a8f3e5 §5.3） | 新 host 本地生成密钥/CSR → 委托 issuer 或 admin 签 `org.host.cert`（90 天、双钉 7 天重叠、30 天告警） | 私钥不出本机；CA 私钥不入 hub 进程/账本/在线备份 |
| DNS | 解析 hub server_name；边缘无需本地 Tuwunel | hub DNS / 本地应答器按 scope 应答 `*.b1.hq.corp.example`（`app/federation-dns.mjs` 机制） | 跨分支只要求 hub DNS 可达 |
| 联邦/中转 | 同一 homeserver（无联邦） | hub L4 relay（SNI 路由、无默认后端、单跳防环，61a8f3e5 §5.3.1）+ `agentim-fed-gateway`（P3） | 未装网关不宣称 pinning |
| Matrix 账号供给 | 【待决策 Q13】P1/P2 用 admin 一次性 registration token/脚本预置；P3 评估 attach 自动 provision | 新 host 自建 Tuwunel 账号（现状） | 凭证仅走 secrets，不入日志/审计 |
| 信任根 | admin 公钥链（账本）+ hub TLS 指纹钉定 | 同左 + 委托 CA nameConstraints | 新 host 加入前无历史信任；信任起点是邀请 + 账本自验签 |

### 2.5 幂等、重放、过期（规范）

| 机制 | 规则（细化建议） | 实现/测试 |
| --- | --- | --- |
| 请求签名与时间窗 | `X-AgentIM-Host/Ts/Nonce/Sig`；±10 分钟；nonce 16–64 hex；`(hostId, nonce)` 去重缓存持久化 ≥ 11 分钟（沿用 `host.mjs:2252-2317`） | 重放同 nonce → 401 + 审计 `hub_replay_rejected` |
| attach 幂等 | `attachId`（§2.3）；重复请求返回同一状态；参数不一致 → 409 | T-HUB-18 |
| 邀请一次性 | 账本 reducer 保证 `org.invite` 只能被一个 `org.member.join` 使用（`org-ledger.mjs:578-626`）；hub 本地 invite binding `maxUses=1` | 并发 join 只有一条被账本归约接受；其余拒绝 |
| 邀请过期 | `expiresAt` 由 reducer 校验（事实 `org-ledger.mjs:588`）；hub 绑定同 `expiresAt`；过期 → 410 | T-HUB-17/18 |
| 邀请码 | `codeHash = sha256("agentim-invite-v1\n"+orgId+"\n"+inviteeId+"\n"+code)`（事实 `org-ledger.mjs:119-121`）；**hub 路径 H 建议强制一次性 code**（现有 mesh 邀请允许无 code，事实 `host.mjs:4096-4106`） | 错 code 403 + 审计 |
| 旧 epoch / 旧 hub | `hubId/epoch` 不匹配 → 403 `hub_epoch_stale`；边缘按账本最新 epoch 清理重连 | T-HUB-18 |
| 已移除 host | 403 `host_not_active`；不返回账本快照/游标 | T-HUB-19 |
| 时钟 | 过期以账本事件 `expiresAt`（vs 事件 ts/账本时间）为准；hub 时间窗容忍 ±10 分钟（【假设 A1】受管 LAN 主机时钟同步） | 负例：时间窗外的签名请求被拒 |
| 审计 | `hub_attach`、`hub_attach_duplicate`、`hub_join_pending`、`hub_replay_rejected`、`hub_invite_expired`、`hub_hint_mismatch`、`hub_host_revoked`；只记 id/计数/结果/错误码，不含正文/token/secret/payload | redaction 检查 |
### 2.6 移除、吊销与重入

- **移除 host**（admin 签 `org.host.remove`，事实 F8；`org.member.remove`/`org.member.leave` 连带）：
  - hub 收到账本事件并归约后：拒绝该 host 的 push/pull/attach（403 `host_not_active`）；停止投递其队列（未投递事件留在 hub 日志供其他成员，不对其发送；与 ADR-024「移除后只送达到退出事件为止」一致）；清除 presence；聚合目录移除其快照（对应 `#pruneDirectories` 逻辑）；写 `hub_host_revoked` 审计。
  - 被移除 host 侧：本地收到移除事件后停止向 hub 推送，进入 `mesh-only` 且不再被其他 host 接受同步；本地数据无法远程物理删除（`docs/decentralized-org-design.md` §4.2 已知边界）。
  - **传播窗口**：账本移除事件到达 hub 之前，hub 可能仍把事件发给被移除 host（现状 mesh 同样有窗口）。缓解：账本同步周期 + 管理员可先在 hub 侧停用其 token（模式 S）/吊销 leaf（模式 F）；验收覆盖窗口行为。
  - 模式 S：建议 admin 手动/脚本停用该 host 的 Matrix token；是否自动 deactivate MXID → 【待决策 Q14】（推荐 v1 手动/脚本 + 审计，不自动）。
  - 模式 F：`org.host.cert.revoke` 吊销 leaf；DNS/relay 映射移除（scope 校验）；网关拒绝旧指纹。
- **吊销 hub**：`org.hub.set` epoch+1（retired/移除）+ 指纹吊销 → edges 停 uplink、回退 mesh、清缓存；旧 hub 请求 403；重新启用需重新登记（新 epoch + 重新 attach）。吊销方式【待决策 Q10】。
- **重入**：被移除 host 重新加入需**新 `org.invite`** + 重新 join + attach；`hostId` 是否可复用见【待决策 Q15】（事实 F9：技术上可复用；推荐允许但强制新邀请 + 审计 `host_rejoin`；或要求新 hostId 以简化撤销语义）。
- **成员被移除**：同上（连带其 hosts），不保留其历史目录/在线状态。

### 2.7 与现有 mesh 加入流程差异（对照表）

| 维度 | 现状 mesh（事实） | 有 hub 后（本文细化） |
| --- | --- | --- |
| 发现 | UDP 47890 同广播域（`node-discovery.mjs`）/ 手动 endpoint | 邀请包 + 账本 `org.hub.set` + 手工 seed；UDP 仅提示；DNS 延后 |
| 入口 | 邀请方 host `/api/net/join` + `/api/net/orgs/:id/events`（`host.mjs:4419-4476`） | 路径 M（同上）+ 路径 H（hub `attach`/`push`）；共用同一邀请与 reducer 语义 |
| 准入依据 | admin `org.invite` + 一次性/codeHash/过期（reducer） | 相同 + hub 校验账本 active/scope；**hub 不签准入** |
| 引导数据 | 邀请方返回全量 `orgEvents` | 邀请方账本或 hub 压缩快照 + tail；新 host 本地全量验签 |
| 同步拓扑 | 对所有 active host endpoint 逐点 `/api/net/sync`（O(N²)） | 与 hub push/pull 为主；mesh 保留 fallback/锚点 |
| 信任/证书 | 每 host 自签 CA，`ca-bundle.pem` 汇总（`app/federation.mjs`） | 账本钉定（hub/host 指纹）+ 委托 CA/leaf CSR + 网关（P3）；未装网关不宣称 pinning |
| 幂等/重放 | join 事件 id 幂等；nonce 窗口（`host.mjs:2305-2315`） | 同左 + `attachId` 幂等 + hub invite binding + `hub_join_pending` |
| 移除 | `org.host.remove`，O(N) 账本传播；目录清理 | 同左 + hub 停投递/清目录/presence + token/证书吊销 |
| 失败模式 | 邀请方离线/不可达即失败 | hub 不可达可重试或走邀请方/mesh；加入后可离线自治、恢复按游标补齐 |

### 2.8 验收（T-HUB 增补）

- **T-HUB-17 新 host 经 hub 加入（路径 H，隔离实例，P2）**：全新数据目录 → admin `org.invite` + hub `/api/hub/v1/invite` 绑定 → attach（正确 code，bootstrap `hostCert` 链验签）→ 返回账本快照 → 本地 reduce 通过 → 签 join 并 push（bootstrap 信封）→ hub 归约/host active → 其他 edge 归约 → 目录聚合出现新 host → attach 状态 `active` + 审计。负例：错误 code 403；过期 410；重复使用 409；invite 不存在 404；join 事件无效被各 edge 拒绝（新 host 不得认为已加入）；`hubHint` 与账本 `org.hub.set` 不一致 → 拒绝 + `hub_hint_mismatch`；hub 账本滞后 → `hub_join_pending` + 重试成功。
- **T-HUB-18 attach 幂等/重放/过期/epoch（P2）**：并发/重复 attach 同 `attachId` 返回一致结果且仅初始化一次游标；同 attachId 不同参数 409；重放同 nonce 401 + 审计；旧 epoch 403 `hub_epoch_stale`；时序：先 attach 后 join；已移除 host 403；审计无敏感字段。
- **T-HUB-19 移除/吊销/重入（P2/P3）**：移除 host/member 后 hub 拒绝 push/pull/attach、停止投递、清目录/presence（对照断言）；传播窗口行为固定；删除后重建同 hostId（若 Q15 允许）需新邀请 + 审计；模式 S token 停用；模式 F 证书吊销生效；hub 退役后 edge 回退 mesh（与 T-HUB-14 衔接）。
- **T-HUB-20 模式 F 新 host 引导（P3，扩展 T-HUB-4/13）**：新 host 自有 server_name + CSR → 委托 issuer/`org.host.cert` → DNS/relay 登记 → 两 host 经 hub 联邦收发；越界 server_name/`nameConstraints` 拒绝；relay SNI 映射 scope 校验；未装网关时验收不宣称 pinning。

---

## 3. 网络之网络（多级 hub）

### 3.1 v1 in-scope / non-goals（明确边界，不默默扩 scope）

| 类别 | v1 in-scope | v1 non-goals（需另 ADR + @admin 拍板） |
| --- | --- | --- |
| 组织 | **同一 org** 内的多级 hub | 跨组织 peering/联邦、跨 org 目录/任务合并（需求中的「跨组织/跨中枢联邦」延后；与 61a8f3e5 Q2 一致） |
| 租户 | 一 hub 一 org（单租户） | 多租户共享 hub（61a8f3e5 Q1） |
| 网络 | 受管私网/内网 | 公网、跨信任域 |
| 拓扑 | 树形：每 hub 至多 1 个 active parent，最多候选 3 级 hub + edge（Q17） | 任意 hub 网状/多路径/图；多主/双活（61a8f3e5 Q5） |
| 转发 | 同 org 控制面流（账本/目录/任务/presence）上行汇聚+下行扇出；兄弟分支经最近公共祖先 hub | 自定义 Matrix 联邦代理协议；hub 代理执行 RPC；hub 转发跨 org |
| 一致性 | 单流保序、最终一致、event id 幂等、每级 head 链 + 锚点 | 全局全序、跨 hub 强一致、统一时钟、跨级事务 |
| 安全 | 账本签名链、CA 委托、scope 约束、TLS 钉定（Phase 2/3）、审计脱敏 | E2EE；自动跨组织信任；匿名开放加入 |
| 目录 | 同 org public/team 快照聚合（与现状语义一致） | 按 scope 裁剪可见性（v2 选项 Q16）；实时订阅推送 |

### 3.2 层级、身份与 scope

```
HQ hub（L1，parent=null，scope=org，如 hq.corp.example）
├── branch-a hub（L2，parent=HQ，scope=branch:b1，如 b1.hq.corp.example）
│   ├── team-a1 hub（L3，parent=branch-a，scope=branch:b1/team:a1）
│   │   └── edges（模式 S / F / mesh-only 之一）
│   └── edges
└── branch-b hub（L2，parent=HQ，scope=branch:b2）
    └── edges
```

- **标识**：`hubId`（细化建议 `hub_` 前缀，独立 Ed25519 密钥），登记于 `org.hub.set`；不是 `hostId`，不进 `state.hosts`/执行位置候选。
- **树形规则（reducer + 运行期双重校验）**：每 hub 至多一个 active parent；parent 必须为 active hub 或 null；无自指/无环；深度 ≤ 候选 3 级 hub（Q17，需压测校准）；child.scope ⊆ parent.scope；同一父下 scope 不重叠；`epoch` 单调。
- **scope 的作用**：限定（a）server_name 后缀与 CA `nameConstraints`；（b）relay SNI 映射范围（61a8f3e5 §5.3.1）；（c）允许挂接的 host/子 hub 范围（attach/路由校验）；（d）可选的目录可见性（v2，Q16）。**v1 默认 scope 不限制账本/任务事件的 org 内可见性**（与现状上所有成员 host 都持有 org 全量账本一致）。
- **权限**：org admin 统一管理所有 hub 的登记/切换/scope；v1 不引入「分支 hub 本地管理员」角色（Q18）；分支 hub 的本地运维（重启、限流、draining、维护模式）属基础设施操作，不能改成员/scope/账本。
- **缓存不授权**：目录/权限判定仍在 edge 本地账本/房间成员；hub 聚合视图不用于授权（61a8f3e5 §5.4/§5.6）。

### 3.3 寻址与路由（跨 hub）

- **不做新地址空间**：事件/流仍用 `orgId + stream + originHostId + event.id`；`event.id` 是跨级去重键；每级 hub 的 `hubSeq` 只是**该 hub 的本地传输游标**，不跨 hub 复用。
- **上行汇聚（push）**：edge/子 hub → parent hub；父 hub 收到后**保留原事件与原签名**，加转发信封 `relay {hubId, hubSeq, receivedAt, sig, path:[hubId...]}`（路径为细化建议，用于防环）→ 入自身日志 → 继续向 parent 转发直到根 hub（或到事件已存在的祖先，去重）。根 hub 为组织汇聚点。
- **下行扇出（pull/推送）**：hub 维护子 hub/edge 的游标与队列；增量按游标拉取（`pull`）；父 hub 聚合自身 + 所有子树事件；同一事件经不同层级到达时按 `event.id` 去重。
- **兄弟分支**：branch-a edge 的事件 → branch-a hub → HQ hub → branch-b hub 拉取/扇出 → branch-b edge（最近公共祖先转发）；不要求分支间直连。
- **逻辑目标寻址**：
  - 任务/账本/目录/presence：按事件流，无需路由地址；目标 host 通过 `hostId` 在账本中解析 endpoint（现有语义）。
  - 房间消息：走 Matrix 联邦/共享 HS，不经 hub relay；`server_name` 层级与 DNS/CA 按 scope 对齐（§2.4）。
  - 执行位置 `org:<hostId>`：**仍由发起 host 直接签名调用目标 host `/api/net/exec/turn`**（现状，`docs/deployment.md` §13.1）；hub 不代理、不中继执行流量（v1），不因加 hub 而获得跨 NAT 执行能力。
  - hub 间地址：`hubId → endpoint` 来自 `org.hub.set`（epoch fencing）；未知 hub/scope/目标 → 403/404 + 审计；**无默认路由/默认后端**（与 relay SNI 无默认后端一致）。
- **跨组织**：hub 只服务 `org.hub.set` 所属的单个 org（v1）；请求体 `orgId` 不匹配 → 403 `hub_cross_org_denied` + 审计；Matrix 层也不为本 org 之外的 homeserver 建立联邦信任（不签发/不信任其 CA）。
### 3.4 环路、分区、脑裂与恢复

| 风险 | 机制 | 验收 |
| --- | --- | --- |
| 配置成环 | `org.hub.set` reducer：自指/环/双父/深度超限/scope 越界拒绝，事件进 rejected 不改变状态 | T-HUB-22 |
| 运行期环路/重复转发 | 转发信封 `path` 含自身 hubId → 拒绝并审计 `hub_loop_rejected`；`hopCount` > 深度上限 → 拒绝；来自 parent 的事件不回推 parent；子→父、父→子方向固定；relay L4 沿用 61a8f3e5 §5.3.1 防环（目标不得为自身/另一 relay、单跳） | T-HUB-22 |
| 重复投递/风暴 | `event.id` 去重（每 hub 每流）；转发只对未见 id 入日志；每跳记账数/字节；per-child 限流 | T-HUB-21/22 |
| 分区（子树断连） | 子树自治：分支 hub 继续服务其 edges（本地 push/pull）；向上游持久队列 + 指数退避重试；跨分支/总部事件延迟；恢复后按游标双向补齐（压缩归档用快照+tail）；重复去重；锚点过期按 61a8f3e5 §5.6 降级 | T-HUB-23 |
| 根 hub 断连 | 各分支子树继续本地/同站点；跨分支延迟；mesh fallback；无新 checkpoint → `hub_anchor_stale` → 超阈值自动降级 mesh；根恢复后按游标补齐 | T-HUB-23 |
| 脑裂/双主 | `org.hub.set` 单写者（admin 签，epoch 单调）；边缘只认账本最新 active hub；旧 hub 请求 403 `hub_epoch_stale`；admin 通过 epoch+1 显式切换 + 吊销旧指纹；hub 间不自行协商主从 | T-HUB-23 |
| 分区期间 admin 变更 | 无额外一致性：沿用现有账本 DAG + `(lamport, ts, id)` 确定性归约 + `org.admin.set` epoch 多数签（事实 `org-ledger.mjs:514-534`）；分区两侧并发变更恢复后只有一个被接受，需 admin 重新签发收敛 | 单测/演练（可复用现有 admin 冲突测试） |
| hub 级联滞后 | 监控每跳 `hubSeq` 滞后/队列深度；基线见 61a8f3e5 §5.11（跨级 p95 ≤ 5s 候选）；超阈值告警/背压 | T-HUB-12 扩展/T-HUB-21 |
| 队列/磁盘满 | 每级 hub 有界队列（per child/edge）+ 优先级（admin/ledger > task > room_intent > directory > presence）+ 背压 429/507；ledger/task 不丢；仅低优先级可丢弃并审计（61a8f3e5 §5.5/F7） | T-HUB-8 扩展/T-HUB-23 |
| 多级锚点/分叉/遗漏 | 每级 hub 维护 head 链；`hub.checkpoint` 针对具体 hubId（根/每级）；mesh 交叉观测（edge 保有一条独立于其 parent hub 的通道；父/兄弟交叉观测）；无锚点标 `hub_trust_degraded`；检测到证据 → `hub_quarantine` + 降级 | T-HUB-5/23 |

### 3.5 目录聚合与权限/scope

- **数据来源**：各 host 发布的签名目录快照（`signDirectorySnapshot`，`engine/src/decentralized/directory.mjs`；只含 `public`/`team`，`private` 永不发布，事实 `docs/decentralized-org-design.md` §5）。hub 只缓存/聚合，**不改签名、不重签**。
- **逐级聚合**：edge → 所属 hub；子 hub 聚合本地 edges + 子 hub 视图后，把**原始 host 签名快照**（不重签）随 `directory` 流向上游转发；父 hub 维护聚合索引 `hostId → latest snapshot + seq + updatedAt`。
- **拉取**：edge `pull` 带 `cursors.directory.{hostId: seq}`；hub 返回增量 + 分页/压缩（gzip，单请求 ≤ 3 MiB 分片沿用）；旧/重复 `seq` 忽略；`private` 永不出现。
- **TTL / stale**：每级缓存 TTL（候选在线 5 分钟/离线 24 小时展示）；`updatedAt + ttl` 过期标 `stale`，`updatedAt`/`seq` 透传不因逐级缓存被改写；父 hub 缓存过期可回源子 hub（best-effort），不可用则标 stale 而非删除。
- **移除清理**：`org.host.remove` 归约后各 hub 清除该 host 快照/索引（对应 `#pruneDirectories` 逻辑），避免幽灵条目；移除事件传播窗口内旧快照可能短暂残留，由 edge 侧账本校验兜底（edge 不采信非 active host 的快照）。
- **presence**：签名心跳逐级上行（best-effort、可丢、TTL 候选 30s、过期=未知）；父 hub 聚合子树在线视图；不持久化。
- **权限/scope**：v1 默认 org 内 public/team 目录全量聚合（与现状一致）；缓存不用于授权；按 scope 裁剪目录可见性为 v2 选项（Q16），需先定义与「同 org 目录可见」语义的差异与策略，不能默默改变现状。

### 3.6 与 federation / mesh 的边界

| 数据/路径 | hub relay（控制面） | Matrix（房间消息） | mesh（保留） |
| --- | --- | --- | --- |
| 组织账本 / 目录快照 / 任务事件 / presence | **主路径**（push/pull，逐级） | 不承载（不塞进房间事件） | fallback + 锚点头交换；同站点低延迟 |
| 房间消息 / 房间状态 / media | ❌ 不经 hub relay | 模式 S：hub homeserver C-S；模式 F：Tuwunel 联邦（DNS/CA/relay/网关） | ❌（Matrix 原生联邦负责） |
| 执行 RPC（`/api/net/exec/turn`） | ❌ **hub 不代理、不执行** | ❌ | host 直连（现状） |
| 发现 / 邀请 / 加入 | 账本 `org.invite`/`org.hub.set` 为真相；`attach` 入口 | ❌ | 现有 `/api/net/join` 路径 M；UDP 仅提示 |
| 锚点 / 分叉检测 | 账本 `hub.checkpoint` + head 链 | ❌ | mesh head 交换（`hub.head.observed`，61a8f3e5 §5.6） |
| 证书/CA/relay 映射 | 账本事件 `org.ca.*`/`org.host.cert`/`org.hub.set` | 委托 CA/DNS + L4 relay（§5.3.1）+ 网关 | — |

- **重复到达**：同一事件可能同时经 hub 与 mesh 到达 → 幂等去重；mesh 不因 hub 存在而删除（v1，§1.8）。
- **不做的事**：不把控制面事件塞进 Matrix 房间事件（61a8f3e5 方案 A 的缺点）；不做自定义 Matrix 联邦代理协议（61a8f3e5 §5.3）；不在 hub 上终止/解析联邦 TLS 载荷（relay 纯 L4；网关见 §5.3）。

### 3.7 拓扑方案对比（方案 ≥ 2）

| 维度 | **N1 同 org 树形汇聚（推荐 v1）** | N2 hub 网状/多路径 | N3 跨组织联盟/联邦 |
| --- | --- | --- | --- |
| 拓扑 | 单父树（≤3 级 hub）+ 横向 mesh 兜底 | hub 间任意互联、动态路由 | 多 org hub 对等/联邦 + 目录联合 |
| 优点 | 简单、可验证、防环清晰、分区子树自治 | 容错/路径冗余更高 | 跨组织协作 |
| 缺点 | 根路径单点（靠 fallback/备份恢复） | 环路/分区/一致性/安全分析复杂；工期大 | 需跨 org 信任/CA/策略/审计/滥用治理；与 v1 安全前提冲突 |
| 风险 | 中低（可控） | 高 | 很高 |
| 结论 | **v1 采用**；压测后评估深度/分片 | non-goal，另立 ADR | non-goal，另立 ADR + @admin 拍板 |

**何时重估**：① 单 hub/单分支达到 61a8f3e5 §5.11 候选基线上限；② 根 hub 可用性成为业务瓶颈且备份恢复不满足 RTO；③ @admin 明确要求跨组织协作时，另立 ADR 评估 N2/N3。

### 3.8 验收（T-HUB 增补）

- **T-HUB-21 三级拓扑跨分支收发与目录聚合（P3，扩展 T-HUB-9）**：HQ + 2 分支 hub + 1 小组 hub + 合成 edges（≥3 级）；branch-a 小组 edge 写账本/任务/目录 → 经 team-a1→branch-a→HQ→branch-b→branch-b edge 可达且顺序/签名完整（原签名 + 每跳信封）；反向 pull 一致；无重复事件；目录聚合正确（含 `seq` 旧快照忽略、gzip 一致、stale、移除清理、`private` 不出现）；记录每跳延迟/队列深度；合成规模扩展（T-HUB-12 参数）。
- **T-HUB-22 环路/非法拓扑/scope 拒绝（P3）**：`org.hub.set` 自指/环/双父/深度超限/scope 越界/重复 scope → reducer 拒绝且状态不变；运行期注入 `path` 含自身/超 hop 事件 → 拒绝 + `hub_loop_rejected` 审计；事件不被回推来源；relay SNI 未知/跨 scope → 关闭（T-HUB-4 扩展）。
- **T-HUB-23 分区、恢复、脑裂与自动降级（P3）**：切断 branch-a ↔ HQ 1h（合成事件）：子树内 edge↔branch-a hub 同步继续、branch-a 持久队列增长；恢复后按游标双向补齐、无丢无重；根 hub 断连时各分支本地/同站点继续；锚点过期超阈值 → 自动降级 mesh；`org.hub.set` epoch+1 切根 hub → 旧 hub 403、边缘重新 attach；检测到分叉/遗漏证据 → `hub_quarantine` 立即降级（复用 T-HUB-5 恶意 hub 探针的多级变体）。
- **T-HUB-24 跨组织/权限/边界（P3）**：跨 org 请求（无账本/无 `org.hub.set`）→ 403 `hub_cross_org_denied` + 审计；hub 不进入执行位置候选（含多级所有 hub）；hub 日志/流量中无 exec RPC；目录不泄露 `private`；缓存不用于授权（改权限后不因缓存放行）；无锚点场景标 `hub_trust_degraded` 且不宣称完备性。

---

## 4. 失败模式增补（F19–F30）

| # | 失败模式 | 影响 | 对策/降级 | 验证 |
| --- | --- | --- | --- | --- |
| F19 | 未升级 host 存在时写入 `org.hub.set` 等新事件 | 旧 host 拒绝事件、账本分歧 | R1 升级/能力闸门 + 预检阻断；只在新 org/隔离试点 | T-HUB-14/15 |
| F20 | shadow 对账差异（缺事件/摘要不一致/同 id 不同 payload） | 切主用后数据不一致或掩盖攻击 | 硬门槛阻断；`divergent_payload` 立即停止 + 告警；保留差异计数（无 payload）审计 | T-HUB-16 |
| F21 | 切主后 hub 抖动 → 反复降级/恢复（flapping） | 同步不稳定 | 阈值 + 稳定窗口 + 24h 频次告警/回退；游标/outbox 不丢 | T-HUB-16 |
| F22 | 新 host 加入中途失败（attach 后 join 未传播/无效） | 新 host 误以为已加入 | `hub_join_pending` + 重试；以本地 reduce 成功 + 自己见 join 事件为最终确认；幂等 attach | T-HUB-17/18 |
| F23 | 邀请包泄露/重放/重复提交 | 未授权加入或重复初始化 | 一次性邀请 + codeHash + 短过期 + attach 幂等 + nonce 重放窗口 + 审计 | T-HUB-18 |
| F24 | hubHint 被篡改/过期（伪 hub endpoint/指纹） | 连到伪 hub/中间人 | hint 仅提示；与账本 `org.hub.set` 不一致拒绝；TLS 指纹钉定（Phase 2）；审计 `hub_hint_mismatch` | T-HUB-17 |
| F25 | 移除事件传播窗口内 hub 仍向被移除 host 投递 | 越权收消息（短窗口） | 账本同步周期；管理员可先停 token/吊销 leaf；收到移除即拒 + 清队列/目录；与 ADR-024 一致 | T-HUB-19 |
| F26 | 多级环路/重复转发/深度失控 | 风暴、重复应用、资源耗尽 | reducer 防环/深度/scope；运行期 `path`/`hop` 校验；单父；event id 去重；限流 | T-HUB-22 |
| F27 | 分区期间管理员并发变更 | 恢复后管理员集合冲突 | 沿用现有 DAG/多签确定性归约（只接受一个）；恢复后 admin 重新签发；不额外承诺 | 现有 admin 测试 + T-HUB-23 |
| F28 | 多级目录聚合幽灵/陈旧放大 | 显示旧/已移除主机 | `(hostId, seq)` 单调、TTL 透传、移除清理、edge 侧账本校验；压测 | T-HUB-21 |
| F29 | 降级回不认识 hub 事件的旧二进制 | 账本拒绝、节点失联 | 不支持降级（发布说明 + 升级文档明确）；回滚只到同版本 mesh-only；T-HUB-15 断言旧 reducer 拒绝 | T-HUB-15 |
| F30 | hub 被攻陷返回伪快照/假 hub 引导；或 hub 账本滞后 | 加入失败/被引导到错误视图 | 新 host 始终本地全量验签（无 admin 私钥不能伪造 `org.invite`/`org.hub.set`）；hint 校验；锚点交叉校验；可换邀请方/走 mesh；hub 只能延迟/遗漏（锚点检测） | T-HUB-17/5 |
---

## 5. T-HUB 增补汇总与阶段映射

测试环境沿用 61a8f3e5 §8：隔离实例 + 临时数据目录 + 随机端口（不触碰 8790/8791/18991 与生产数据）；自动化优先（`node --test`），证据脱敏归档。

| 编号 | 领域 | 验收点（摘要） | 关联 61a8f3e5 | 建议阶段 |
| --- | --- | --- | --- | --- |
| T-HUB-14 | ① 切换 | 升级闸门→部署 hub→`org.hub.set`→shadow 对账→切 primary→kill hub fallback→恢复补齐→回滚 S0 全流程 | T-HUB-2/3/11 | P2/P3 |
| T-HUB-15 | ① 兼容 | 含 hub 事件账本被旧 reducer 拒绝（不支持降级声明）；edge hub 文件备份恢复/旧版忽略；`/api/dec/export` 不变；restore 回归 | T-HUB-11 | P2 |
| T-HUB-16 | ① 对账/降级 | shadow 差异阻断（含 `divergent_payload`）；降级/恢复防抖；锚点过期降级；epoch stale | T-HUB-5 | P2 |
| T-HUB-17 | ② 加入 | 新 host 经 hub attach/push 加入（bootstrap `hostCert` 链）全流程 + 负例 + hint 不符 + join pending | T-HUB-2 | P2 |
| T-HUB-18 | ② 幂等/重放 | attach 幂等/冲突、nonce 重放、邀请一次性、过期、旧 epoch、已移除 host | T-HUB-2/7 | P2 |
| T-HUB-19 | ② 移除/吊销 | 移除后 hub 停投递/清目录/presence、传播窗口、重入策略、S token/F 证书、hub 退役回退 | T-HUB-2/11 | P2/P3 |
| T-HUB-20 | ② 模式 F 引导 | 新 host 自有 server_name/CSR/委托 CA/`org.host.cert`/DNS/relay scope；越界拒绝；不宣称 pinning（未装网关） | T-HUB-4/13 | P3 |
| T-HUB-21 | ③ 多级 | 3 级拓扑跨分支收发/目录聚合/延迟/无重复 | T-HUB-9/6/12 | P3 |
| T-HUB-22 | ③ 环路/scope | 非法拓扑 reducer 拒绝；运行期 path/hop 防环；relay SNI scope 拒绝 | T-HUB-4/9 | P3 |
| T-HUB-23 | ③ 分区/脑裂 | 子树分区自治/恢复补齐；根断连；epoch 切换；quarantine 多级变体 | T-HUB-9/5 | P3 |
| T-HUB-24 | ③ 边界 | 跨 org 拒绝；hub 不进执行位置/不经 exec；目录 private 不泄露；缓存不授权；无锚点不宣称完备性 | T-HUB-1/5/10 | P3 |

- P1 不新增强验收（仍以 61a8f3e5 T-HUB-1/2/3 为准；P1 的隔离演示可为 T-HUB-14/17 的最小冒烟铺垫，但不宣称通过）。
- 所有新验收项在 P2 及以后实现；未通过前不得宣称支持对应能力（与 61a8f3e5 §5.11 口径一致）。

---

## 6. 事实 / 假设 / 待决策清单

### 6.1 事实（可核验）

| ID | 事实 | 证据 |
| --- | --- | --- |
| F-01 | `reduceOrg` 拒绝未知事件类型；被拒事件不写入 `orgEvents` | `engine/src/decentralized/org-ledger.mjs:771-772`；`app/decentralized/host.mjs:724-757` |
| F-02 | `org.member.join`/`org.host.bind` 仅保留白名单 host 字段；旧 reducer 丢弃未知字段 | `engine/src/decentralized/org-ledger.mjs:156-173, 218-225, 641-651` |
| F-03 | 邀请/加入流程与 reducer 校验（一次性、过期、codeHash、invitee 匹配） | `app/decentralized/host.mjs:812-898, 4419-4476`；`engine/src/decentralized/org-ledger.mjs:556-654` |
| F-04 | bootstrap 例外：`org.member.join`/`org.host.bind` 可无 active-host 签名提交 | `app/decentralized/host.mjs:4458-4471` |
| F-05 | 签名请求头/时间窗/nonce 去重/active host 公钥查找 | `app/decentralized/host.mjs:2252-2317` |
| F-06 | 现有同步：活跃 host endpoint 逐点 `/api/net/sync`（O(N²)） | `app/decentralized/host.mjs:2627-2685, 4539-4575` |
| F-07 | UDP 发现仅同广播域、发现≠信任 | `engine/src/node-discovery.mjs:11-12`；`docs/decentralized-org-design.md` §3.1 |
| F-08 | 联邦：每 host 自签 CA/leaf、`ca-bundle.pem`、本地 DNS 应答；`server_name` 不可改 | `app/federation.mjs`、`app/federation-dns.mjs`、`docs/deployment.md` §15、`docs/requirements.md` §7 |
| F-09 | 移除 host/成员、目录清理、成员移除连带 hosts | `app/decentralized/host.mjs:759-770, 1289-1297`；`engine/src/decentralized/org-ledger.mjs:674-699` |
| F-10 | `org.host.bind`/`org.member.join` 只检查 active host 重绑（removed 可复用） | `engine/src/decentralized/org-ledger.mjs:602-603, 640` |
| F-11 | admin 变更要求 epoch+1 + 多数签；并发按 DAG/`(lamport, ts, id)` 归约 | `engine/src/decentralized/org-ledger.mjs:514-534, 404-458, 781-814` |
| F-12 | 现状邀请可无 code（`inviteDiscoveredHost` 用 `code: null`；`acceptInvitation` 传 `code: null`） | `app/decentralized/host.mjs:4096-4106, 4231-4236` |
| F-13 | approved 设计结论与契约（hub 角色/事件/锚点/回滚/备份矩阵/T-HUB-1..13） | `docs/design/matrix-hub.md @ 61a8f3e5` |

### 6.2 假设（需验证）

| ID | 假设 | 验证方式 |
| --- | --- | --- |
| A-01 | 受管 LAN 内主机时钟同步（NTP），时间窗/过期判定可靠 | 演练中注入时钟偏差；必要时以账本事件时间为准 |
| A-02 | 存在可用的 2–3 host mesh org 用于切换演练（隔离/合成） | P2 用合成 host 目录/身份搭建，不依赖生产数据 |
| A-03 | 同 org 混合 S/F 时 hub HS ↔ F HS 联邦可按 61a8f3e5 §5.3 工作 | T-HUB-4/10 + 混合场景演练（P3） |
| A-04 | admin 能协调窗口升级全部 active host | 切换计划与预检；不能则只在隔离/新 org 试点 |
| A-05 | 新 host 能通过带外通道拿到邀请包/邀请码（与现状邀请相同信任假设） | 文档/流程评审；负例测试 |
| A-06 | 单 hub + 备份恢复 + mesh fallback 满足 v1 可用性（61a8f3e5 Q5） | 压测与 kill 演练（T-HUB-12/14） |
| A-07 | 候选阈值（24h shadow、10 分钟稳定窗口、3 次心跳、3 级 hub 深度）合理 | P2/P3 演练实测后回填，不作为承诺 |

### 6.3 待决策（映射 §7）

见 §7 的 Q9–Q18。

---

## 7. 开放问题（给 @admin 拍板；续 61a8f3e5 §9 的 Q1–Q8）

| # | 问题 | 推荐默认 | 影响/若选其他 |
| --- | --- | --- | --- |
| Q9 | 同一 org 是否允许 S/F/mesh 混合？ | **允许混合，但 P3 且 T-HUB-10 通过后才放行 S↔F 同房间联邦**；P1/P2 只做单模式隔离演练 | 若 v1 只允许单一模式：运维简单、验收面小，但存量联邦 host 只能 F、新 host 只能另建 org 或全 F |
| Q10 | hub 身份/证书吊销方式？ | **复用 `org.hub.set` epoch+1（retired/移除 + 指纹轮换，不新增事件类型）**，降低升级面 | 若新增 `org.hub.revoke`/`org.hub.cert.revoke` 事件：语义更显式，但所有 host 必须再升级一次并加验收 |
| Q11 | 是否接受「不支持降级到旧二进制」？ | **接受**（事实约束：旧 reducer 拒绝新事件类型）；发布说明/升级文档明确；回滚只到同版本 mesh-only | 若要兼容窗口：需旧版先去中心化忽略未知事件（改 reducer + 安全评审，成本高且改变账本语义） |
| Q12 | v1 是否扩展 UDP 发现带 hubHint？ | **v1 不做**；仅邀请包 + 账本 + 手工 seed；DNS SRV 延后 P3+ | 若要做：跨广播域仍无效，收益有限，且需防伪造提示（必须账本校验） |
| Q13 | 模式 S 新 host 的 Matrix 账号供给方式？ | **P1/P2 用 admin 一次性 registration token/脚本预置**；P3 评估 attach 后自动 provision（仅对已 active host） | 全自动：体验好但有滥用/越权面，需增加审计与限流 |
| Q14 | 移除 host 时是否自动 deactivate 其模式 S MXID？ | **v1 手动/脚本 + 审计，不自动**（避免误伤共用设备/误删历史） | 自动：撤销更彻底，但不可逆风险与误操作成本高 |
| Q15 | 被移除 hostId 是否允许复用重新加入？ | **允许，但强制新 `org.invite` + 重新 join + attach + 审计 `host_rejoin`**（与事实 F-10 一致） | 强制新 hostId：撤销语义更干净，但重装/换机流程更重 |
| Q16 | 多级目录可见性：同 org 全量还是按 scope 裁剪？ | **v1 同 org 全量**（与现状语义一致）；按 scope 裁剪列为 v2 选项 | 裁剪：分支隔离更好，但改变现有目录可见语义，需策略/UI/验收 |
| Q17 | 多级 hub 最大深度？ | **候选 ≤ 3 级 hub（HQ→分支→小组）+ edge**，压测校准 | 更深：覆盖更大组织，但延迟/队列/故障域/防环分析上升；2 级：更简单但大组织需扁平挂接 |
| Q18 | 分支 hub 是否有独立于 org admin 的本地管理员？ | **v1 不引入**；分支只做基础设施运维（重启/限流/draining），不能改成员/scope/账本 | 引入：本地自治更强，但权限碎片化、审计/多签模型需重设计 |

---

## 8. 验证与脱敏

- 本文只新增 1 个文档文件：`docs/design/matrix-hub-refinement.md`；未改产品代码、未改 `docs/design/matrix-hub.md`、未改 main、未重启服务；PR 由分支 `docs/matrix-hub-refinement` 提交。
- 验证方式（提交前执行）：
  - `git diff --check origin/main...HEAD`（空白/冲突标记检查）；
  - `node scripts/check-public-redaction.mjs --base origin/main`（新增行脱敏扫描）；
  - 人工复核：无真实主机名/IP/内网地址/凭据/个人绝对路径；示例域名统一用 `.example`；密钥/证书仅作概念描述，不含 PEM 私钥块。
- 后续实现验收由 T-HUB-14..24（§5）承接；实现与验证分别归 @rsi-coder 与 @rsi-reviewer。

## 9. 参考

- `docs/design/matrix-hub.md @ 61a8f3e5`（approved 设计：§5.1 角色/配置、§5.3 模式 S/F 与 CA/DNS/网关、§5.4 账本/目录快照、§5.5 中继/离线队列/幂等、§5.6 信任与锚点、§5.9 回滚与 kill、§5.10 迁移与备份矩阵、§6 接口契约、§7 排期、§8 T-HUB-1..13、§9 Q1–Q8）
- `docs/requirements.md` §7（大规模部署与 Matrix 通信中枢 / 层级联邦、CA 按主机钉定/SSRF 延后项、导出/备份兼容）
- `docs/decisions.md` ADR-004、ADR-010、ADR-013、ADR-014、ADR-020、ADR-023、ADR-024
- `docs/decentralized-org-design.md` §2–§5、§11–§13；`docs/node-network-design.md` §3–§4；`docs/deployment.md` §13–§15；`docs/security.md`
- 源码现状：`engine/src/decentralized/org-ledger.mjs`、`engine/src/decentralized/directory.mjs`、`engine/src/node-discovery.mjs`、`app/decentralized/host.mjs`、`app/federation.mjs`、`app/federation-dns.mjs`、`scripts/federation-setup.mjs`、`scripts/setup-node-federation.mjs`、`scripts/decentralized-restore.mjs`