# Matrix 中枢自动接管与大型网络组网设计（R-HUB-AUTO-01 / R-HUB-MODE-01 / R-HUB-SCALE-01）

- 日期：2026-12-23
- 状态：设计文档（第三次修订：按 admin 反馈改为**单一权威存储、Hub 能力统一固定、迁移式双向 S/F 切换**）；需求已登记（R-HUB-AUTO-01、R-HUB-MODE-01、R-HUB-SCALE-01）；实现前需 admin 确认 §10 开放项。
- 关联：`docs/design/matrix-hub.md`、`docs/design/matrix-hub-refinement.md`、`docs/hub-mode-selection.md`、`docs/requirements.md` §13、`docs/decisions.md` ADR-026/ADR-027/ADR-029。

## 1. 背景与目标

现状：现有自组网（mesh）在节点数增加后，组织账本、目录、任务事件、presence 在每台 host 之间形成 O(N²) 全互联同步；节点越多，同步连接、重复拉取和本地处理越多，容易出现卡顿和跨分支传输慢。

目标（admin 明确）：

1. **核心原则**：hub 的存在是为了**减轻 IM 通信负担和规模扩张带来的累负**，让大型网络成为可能；不能把 hub 设计成“每条消息再多写一份/多传一遍”的新负担。
2. **已有大量 edge 的 mesh 组织，只要启动一个 hub 并把它加入组织，组织自动切换为以该 hub 为核心的中枢组网模式**，不需要逐台 edge 手工配置 hub 地址/邀请码/shadow/cutover。
3. **真正减负**：primary 健康时 edge 不再全量 mesh 互通，控制面同步改成 edge↔hub 汇聚与扇出；mesh 保留为降级兜底和锚点通道，不与 hub 双跑全量同步。
4. **Hub 能力统一固定**：所有 hub 软件统一支持模式 S 和模式 F，不存在“某个 hub 不支持 S 或 F”的能力阉割；部署只配置地址/端口/证书/容量，不把 S/F 变成可选插件。
5. **稳态单一权威副本**：每条房间消息/房间数据只存一份权威副本——S 存在 hub 共享 homeserver，F 存在 edge 本地 Tuwunel；不做本地+hub 双写/持续镜像。
6. **S/F 完备双向切换**：通过**权威存储迁移/切换**实现 F→S、S→F 双向（迁移期间临时传输，切换完成后旧副本冻结/删除，不长期双写）；Matrix 身份约束与代价见 §4。
7. **大规模节点数实测**：后续按 R-HUB-SCALE-01 做 50/200/500+ edges 真实规模实测，对比 S/F 与 mesh 减负效果并回填基线；未达标不宣称规模。
8. **权限、邀请、配对确认、界面**有明确归属与操作流程，不靠隐式约定。

硬边界（沿用 ADR-023/ADR-026）：
- hub 只承载通信（中继/缓存/队列/目录聚合/锚点/审计/可选共享 homeserver），永不创建 Agent、runtime、turn、workspace、peer/exec/toolGate。
- hub 不持有 admin/root/委托 CA 私钥，不能自签组织账本事件，不能自行“加入”组织。
- 组织账本的最终真相仍由 admin 签名事件与 edge 本地 `reduceOrg` 校验；hub 是准权威缓存。
- 模式 S 会把房间明文与 Matrix 账号数据放在 hub 共享 homeserver（明确让渡）；模式 F 数据留在 edge 自有机房，hub 不保存房间明文副本。

## 2. 现状差距（实现前事实）

| 能力 | 当前实现（2026-12-23） | 与目标差距 |
| --- | --- | --- |
| hub 加入组织 | 需要人工在账本写入 `org.hub.set`，边缘需人工配置 endpoint/邀请码并 attach | 缺少成员式邀请、hub 界面一键同意、自动发现与账本引导快照 |
| edge 接入 | `AGENT_IM_HUB_URL` + 一次性邀请码 + 手动 `attach`；`HubClient` shadow→primary 需显式 `cutover` | 缺少基于账本的自动发现、免邀请码账本认证 attach、自动对账与自动切主用 |
| mesh 负载 | hub primary 时原 mesh 全量同步仍在运行 | 未实现 mesh 暂停/降频为兜底与锚点，当前是双通道 |
| Hub S/F 能力 | hub 是否能跑 S/F 取决于环境变量/可选配置（如 `AGENT_IM_HUB_HOMESERVER`） | 需要统一固定：所有 hub 默认同时支持 S 共享 homeserver 与 F 联邦能力 |
| 模式 S/F 切换 | 旧 S 无本地 Tuwunel、不可逆；上一版“本地+hub 双写镜像”造成双倍开销，已否决 | 需要单一权威副本 + 可双向迁移的 S/F 设计（§4） |
| 邀请与确认 | 无成员式 hub 邀请流程 | edge 管理界面生成一次性邀请（像邀请 member），hub 界面一键同意即可 |
| 界面 | 仅 `/api/hub/*` 管理 API 与临时演示页；R-HUB-UI-01 已登记未实现 | edge/组织管理界面 + hub 本地最小运维控制台 |
| 规模实测 | 仅合成 `hub-loadtest.mjs`（若干 edge 小规模） | 需要真实节点数量级、真实进程/网络、S/F 对比与故障恢复实测 |

## 3. 端到端目标流程

### 3.1 启动 hub（基础设施操作）
- 运维在独立主机/数据目录启动 `AGENT_IM_ROLE=hub`。Hub 软件固定自带/启用两类平面：
  - **S 平面**：hub 共享 Matrix homeserver（内置 Tuwunel，统一分配 hub `server_name` 的账号/房间，S edge 不运行本地 Tuwunel、不在本地存房间库）；
  - **F 平面**：F edge 联邦支持（内置/统一提供 CA 工具、SNI L4 relay、fed-gateway、联邦路由校验；F edge 数据只在本地 Tuwunel，hub 不存房间明文）。
  - `capabilities.modeS` 与 `capabilities.modeF` 对所有正常运行的 hub 都为 `true`；只报告健康/容量/端口状态，不把 S/F 做成“部署可选能力”。部署配置只设置 `endpoint`、TLS 证书/指纹、共享 HS 的 server_name/端口、relay/CA 参数、容量/配额。
- hub 启动后保持隔离，**不会自动加入任何组织**；hub UI 提供「接受组织邀请 / 加入组织」入口（无组织时仅本地运维）。
- Hub 本机显示自身信息：endpoint、hubId、公钥/TLS 指纹、S/F 能力与健康摘要、共享 HS server_name/端口、relay/fed-gateway/CA 状态，供运维在 hub UI 查看并在接受邀请时核对。
- hub 仍禁止任何非 hub API；加入组织相关的 hub 管理接口属于 hub 管理面。

### 3.2 管理员邀请 hub 加入组织，hub 界面一键同意（像邀请 member）

执行人：邀请由 **active org admin** 发起；接受由 **hub 运维** 在 hub 界面确认。

1. Admin 在持有 admin/master 身份的 edge 的「通信中枢 / 组织网络」界面点击「邀请 Hub 加入组织」（与邀请成员同一心智模型）：
   - 生成一次性 hub 邀请（默认短期有效、单次使用、可撤销/重发）：包含 orgId、org 名称、邀请方 edge endpoint、inviteId/secret、过期时间；不包含 admin 私钥。
   - UI 展示可复制的邀请链接/邀请码（只显示一次，不写日志/audit/localStorage 明文）；admin 通过带外方式发给 hub 运维。
   - 邀请本身由 active org admin 发起，代表组织侧已授权；admin 可随时撤销未使用邀请。
2. Hub 运维打开 hub 本地运维界面，在「加入组织」处粘贴邀请链接/邀请码（或打开邀请链接）：
   - Hub UI 展示：邀请方组织名/orgId、邀请方 edge endpoint、邀请有效期、本 hub 的 hubId/公钥指纹/TLS 指纹/S/F 能力健康摘要与加入影响（该组织将自动切换为以本 hub 为中枢、所有 active edge 自动接入）。
   - 核对无误后，hub 运维点击**「同意加入」**即可；不需要在 edge 管理界面手工输入 endpoint 或配对码。
3. Hub 按邀请中的 endpoint 主动联系邀请方 edge（签名请求）：`POST /api/hub/v1/join`（或同等组织加入入口），提交 hubId、公钥、endpoint、TLS 指纹、能力健康信息、邀请凭证及 hub 私钥对本次请求的签名/challenge；hub UI 同时校验 TLS 证书与 hub 身份指纹。
4. 邀请方 edge 校验：
   - 邀请存在/未使用/未过期/secret 匹配/未被撤销；
   - hub 公钥/TLS 指纹与请求一致，签名挑战通过；
   - 发起邀请时 admin 身份仍为 active admin（若已被撤销则拒绝）。
5. 校验通过后，邀请方 edge **自动以当前 active admin 签名并写入组织账本**（admin 创建邀请即授权，不需要 admin 再点第二次）：
   - `org.hub.set`（registryEpoch +1）：登记 hubId、公钥、endpoint、TLS 指纹、`matrixServerName`、共享 HS 信息、`status=active`、scope/parent（多级时）等，启用 autoAdopt（可由 admin 在邀请时取消勾选改为手动模式）。
   - `org.hub.policy`（新增 admin 签名事件，见 §6）：`autoAdopt=true`、`adoptionPolicy=safe-auto`、`newHostDefaultMode`、`allowModeS` 等策略；独立事件避免改策略都要 bump hub registry epoch。
   - 消耗一次性邀请，写 `hub_invite_accepted`/`hub_registered` 审计；hub 写 `hub_org_joined` 审计（只含 id/时间/结果，不含邀请 secret/私钥）。
6. 邀请方 edge 通过签名请求向 hub 发送**组织引导快照**（`POST /api/hub/v1/org/bootstrap`）：组织账本事件（admin 签名、hub 可本地 `reduceOrg` 验签）与当前策略；hub 校验组织账本 genesis/admin 签名、`org.hub.set` 有效且 hubId/公钥与本 hub 身份一致、status active；写入 hub 本地组织缓存并返回确认与 hub 当前 head。
7. 任一步失败/非 admin 邀请/邀请过期或重复使用/hub 身份不符：拒绝并写审计；账本不变，不触发自动切换。
8. Admin 视角：邀请创建后可在 edge「通信中枢」页看到 `待接受 → 已接受/已加入` 状态；hub 接受后无需再操作，后续自动接管进度在该页查看。

**同意是否必须**：是，但只需 hub 侧一键同意。Edge admin 创建邀请已是组织授权；hub 运维必须在自己界面核对组织与 hub 身份信息并点击同意（不能静默加入）。hub 不能自行把自己写入任何组织账本，也没有“发现即加入”。

**重启/重入**：
- 同一 hubId/公钥/epoch 且账本中该 hub 仍 active：hub 重启后 edge 依据账本直接重连，无需重复邀请/同意。
- hub 公钥变化、更换部署、要从 retired 重新启用或 epoch+1 切换：需要 admin 新建邀请，hub 界面重新同意。
- hub 退役：admin 签 `org.hub.set` registryEpoch+1 置 retired（或移除）并吊销证书；edge 停止 uplink、自动恢复 mesh。

### 3.3 Edge 自动发现并接入（无需逐台配置）
所有属于该组织的 active edge（包括现有 mesh 节点）监听组织账本变化：

1. 看到 active hub 登记且策略 `autoAdopt=true`；若本机显式配置了紧急开关 `hub.mode=mesh-only`，则该 edge 不自动接管（只读告警，仍可手工重新启用）。
2. 选择 hub：
   - 优先使用账本/策略中为该 host 指定的 `hubId`（可选字段，用于多级/分批）；
   - 否则按 scope 匹配：选择 scope 匹配本主机域/分支且处于 active 的**最深一级 hub**；不匹配则选根 hub；子 hub 不可达时自动沿树向上回退重试。
3. **账本认证 attach（免一次性邀请码）**：
   - `/api/hub/v1/attach` 增加 `auth: "ledger"`（或 `inviteId` 为空时按账本校验）：edge 用本机 host 私钥签名请求，hub 从已引导的组织账本查该 host 为 active，验证签名、orgId、hubId/epoch、serverName 唯一性后附着；不需要一次性 invite code。
   - 仅在 hub 已成功引导该 org 账本且 `org.hub.set` active、策略允许时放开；仍走 nonce/时间窗/限流/审计；已移除 host 拒绝 `host_not_active`。
   - 新 host 尚未在账本 active 时仍走原邀请码 + `hostCert` 路径。
4. **初始数据收敛**：
   - edge 进入自动 `shadow`；将本地全量组织账本事件、目录快照、任务事件（以及 presence）按限速/抖动上传 hub；hub 按 event id 幂等去重。
   - edge 从 hub 拉取增量到只读暂存区；多 edge 并发上线时 hub 以批量/背压处理，edge 交错重试，避免惊群。
   - 对账口径复用已有 `missing_on_hub / missing_on_edge / divergent_payload / unsupported_event`。
5. **自动切 primary（safe-auto）**：
   - 默认策略不等待 24h；要求连续 2 次对账全清（或 clean ≥10s，可配），无 `divergent_payload`/`unsupported_event`，knownHead/headHash 链与 hubHead 签名有效，hub 对应账本 active 且 epoch 匹配。
   - 通过后自动切 `primary`（审计 `hub_auto_cutover`），无需逐台 admin 点击。
   - 锚点：首次自动接管时可能还没有 admin `hub.checkpoint`；允许在 admin 已签名登记 hub 的 bootstrap 信任下自动切 primary，但状态显式标记 `hub_trust_bootstrap`/`hub_trust_degraded`，UI 提示 admin 生成初始 `hub.checkpoint`；不宣称完备性，直到有 checkpoint/mesh head 锚点。后续锚点过期按现有规则自动降级。
   - 若对账不一致/出现 divergent/unsupported/签名失败：自动切换中止，保持 shadow（不改 mesh 主路径），告警并写审计。
6. **切换后的 mesh 减负与降级**：
   - edge 进入 primary 且 hub 健康时，**暂停原全量 mesh 同步循环**（账本/目录/任务全量拉取），只保留轻量 mesh 通道：周期 head/锚点观测交换与降级探测；不删除 mesh 配置/身份/账本。
   - 控制面（账本/目录/任务/presence）只走 hub push/pull；房间层按 §4 的 S/F 单一权威存储运行。
   - 当 hub 连续失败达阈值、锚点过期超阈值、`hub_quarantine`、`host_not_active`、`hub_epoch_stale` 等：立即恢复原全量 mesh 同步并切 `degraded`；mesh 补齐后不丢不重。
   - hub 恢复且稳定窗口 + 对账通过后自动回到 `primary`，再次暂停全量 mesh；防抖沿用。
7. **多级与分批**：
   - 多级 hub 由 admin 按现有 `org.hub.set` 注册（子 hub parent 指向父）；edge 按 §3.3.2 选择最近 active hub。
   - 超大规模时可按 scope/批次滚动自动接管；默认目标是一次登记全组织自动收敛。

## 4. 模式 S / F：统一 Hub 能力、单一权威存储与迁移式双向切换（2026-12-23 修订）

### 4.1 核心原则

- **Hub 减负原则**：稳态下每条房间消息只存储一份权威副本、只经过一条主路径；禁止“本地写一次 + hub 再同步一份”的常态双写/镜像（该方案会造成流量与存储翻倍，已否决）。
- **Hub 能力统一固定**：所有正常运行的 hub 都同时支持 S 与 F；S 共享 homeserver、F 联邦能力（CA/relay/fed-gateway）随 hub 软件统一提供，不按部署靠环境变量缺失能力。部署只配端口/证书/容量；组织策略可以决定本组织是否使用某模式，但不是 hub 技术上“不支持”。
- **单一权威存储**：
  - **模式 S（Hub 托管，默认新 edge）**：房间数据/账号只在 **hub 共享 homeserver** 存一份；S edge 不运行本地 Tuwunel、不维护本地完整 Matrix 数据库/房间历史，只保留必要的协议缓存与待发 outbox。房间消息由 hub 统一接收/存储/分发，不再要求 edge 间为每个房间做全互联联邦；这是 hub 减轻通信、存储与运维负担的核心形态。
  - **模式 F（数据自治）**：房间数据/账号只在 **edge 本地 Tuwunel** 存一份；edge 与房间成员 homeserver 联邦，hub 不保存房间消息/媒体副本；hub 只承载控制面（账本/目录/任务/presence/离线队列/锚点）并提供 F 联邦所需的 relay/CA/fed-gateway。适合高敏感、要求 hub 离线仍可本地联邦的分支。
- 一句话：**S 把房间层交给 hub（一份数据、一个共享 HS）；F 把房间层留在 edge（一份数据、本地 HS）；控制面两种模式都由 hub 减负。**

### 4.2 S/F 对比

| 维度 | 模式 S（hub 共享 HS） | 模式 F（edge 自有 HS） |
| --- | --- | --- |
| 房间数据存储 | 只在 hub 共享 homeserver（单副本） | 只在 edge 本地 Tuwunel（单副本） |
| Edge 本地 Tuwunel | 不运行 / 不保存房间库（仅缓存/outbox） | 运行并持久化房间库 |
| 消息路径 | edge 客户端 ↔ hub 共享 HS；无 edge 间逐房间联邦扇出 | edge Tuwunel ↔ 房间成员 homeserver 联邦（可经 hub relay/fed-gateway/CA） |
| Hub 明文可见性 | 可见（hub DB 含房间明文与 Matrix token，须明确让渡） | 不保存房间明文（只经控制面元数据/可选 L4 密文转发） |
| Hub 离线影响 | S 房间消息暂时不可用/发送进 edge outbox 重试，本地 Agent/控制面 mesh fallback 继续；hub 恢复后按 txnId/游标续传 | 本地/直连联邦房间继续；跨 hub 延迟；控制面 mesh fallback |
| 运维成本 | 边缘最轻，大规模首选 | 每 edge 运维 Tuwunel/CA/DNS/网关 |
| 身份 | MXID 归属 hub `server_name` | MXID 归属 edge 自有 `server_name` |

### 4.3 S/F 双向切换：单一权威迁移，不是双写镜像

稳态只允许一个权威副本；切换通过**迁移/切换流程**完成：

| 转换 | 流程 | 保证与边界 |
| --- | --- | --- |
| **F → S** | edge 本地 Tuwunel 冻结写入/短暂维护窗口或进入切换中（新发消息进 outbox）→ 导出该 edge 的账号/房间/房间状态/消息/媒体数据 → 在 hub 共享 HS 创建对应的组织身份/房间（复用/迁移房间别名与成员关系）并导入数据 → 校验完整性与房间可访问性 → 切换 edge 客户端/Agent 到 hub 共享 HS → 通知组织成员成员关系更新；旧本地权威副本冻结归档后删除（不作为持续副本） | 迁移完成后稳态只有 hub 一份权威数据；迁移窗口有短暂不可写/延迟；旧本地数据不长期保留（如需回滚备份属离线运维备份，不参与实时同步） |
| **S → F** | edge 短暂维护窗口 → 从 hub 共享 HS 导出该 edge 所属账号/房间数据 → 在 edge 本地 Tuwunel 以该 edge 的 `server_name` 创建账号/房间并导入历史（归档/导入或按应用层重建）→ 校验 → 切换客户端/Agent 到本地 Tuwunel → 在 hub 侧停用/清理该 edge 的 S 活跃数据（归档后删除） | 迁移完成后稳态只有 edge 本地一份权威数据；可能涉及 MXID/房间身份变化（见下）；可双向执行但非零停机瞬间切换 |
| **Hub 离线/故障（S 中）** | 控制面自动 `degraded` 并恢复全量 mesh；房间层：S edge 无本地完整副本，已发/新发消息进 edge outbox 按 txnId 重试，读取历史暂不可用，本地 Agent 执行与 mesh 控制面继续；hub 通过备份/恢复或 HA 返回后 outbox 续传 | 这是“单一权威副本、不双写”的必然代价；要求 hub 离线仍可房间自治的分支请选 F。Hub 高可用由备份/恢复/多级冗余承担，不靠每 edge 复制一份 |
| **Hub 恢复（S 中）** | hub 恢复/从备份恢复后，edge 重新心跳并重放 outbox（幂等去重）、按 `/sync` 游标补齐；不涉及本地房间副本回传 | 无重复、无丢失；无需新 Matrix ID 或本地数据库 |
| **迁移失败/回滚** | 任一步校验失败：保持原权威不变（F 仍在本地 / S 仍在 hub），回滚迁移临时状态，写审计；迁移完成确认后才删除旧副本 | 不允许两边同时长期作为权威写入（单写者/停写窗口） |

**关于“同一 MXID 不变”的限制（必须明确）**：
- Matrix MXID `@localpart:server_name` 的域名部分绑定账号所属 homeserver 的 `server_name`、签名密钥与数据库；一个 `server_name` 同一时刻只能由一个 homeserver 权威服务。改 localpart/前缀不能把 hub 共享 HS 账号与 edge 本地 Tuwunel 账号变成同一 Matrix 身份。
- 因此默认方案（共享 hub HS 的 S ↔ 自有 HS 的 F）切换时，Matrix 账号的 `server_name`/MXID 会变化，并需要账号/房间成员/历史迁移；**Agent IM 层面的用户/Agent 逻辑 ID 保持不变**，历史通过归档/迁移保留可读。这是“单一权威 + 共享 HS 规模减负”的代价。
- 若组织硬性要求**同一 MXID/server_name 不变**，可选替代方案 M2（非默认）：给每个 edge 分配稳定子域 `server_name`，S 时由 hub 托管该 edge 的独立 homeserver 实例/数据，F 时同一 Tuwunel DB+签名密钥迁回本机；切换搬移 DB/密钥并更新路由，MXID 不变、稳态仍单副本。但 hub 需承载每 edge 一个 homeserver 实例，规模效率和运维复杂度差于共享 HS，且 hub 离线仍无本地实时副本；不作为默认。
- 不支持也不设计“本地+hub 实时镜像”的 S：双倍存储/流量违背 hub 减负核心目标。

### 4.4 归属与决策链

| 决策 | 归属 | 说明 |
| --- | --- | --- |
| S/F 软件能力 | **Hub 软件统一固定** | 所有 hub 同时具备 S 共享 HS 与 F 联邦支持；部署只配置端口/证书/容量，不存在“此 hub 不支持 S/F”的部署阉割 |
| 是否允许某组织使用 S | **active org admin**（`org.hub.policy`） | S 会将分支房间明文与 Matrix 账号放到 hub；高敏感组织/分支可策略禁止 S（只能 F），默认允许 S |
| 新 edge 默认模式 | **active org admin 策略** | 默认 S（hub 共享 HS 减负最大；由 S/F 规模实测校准）；策略也可设默认 F；edge 创建者可在策略允许范围内显式选 F/S |
| 单台 edge 选 S 还是 F / 发起切换 | **该 edge 的 host admin/属主**（在组织策略允许范围内） | S↔F 通过受控迁移流程；需要短暂维护窗口/保留旧副本直至校验完成；需明确迁移影响（MXID/账号/房间） |
| 取消/退出自动接管、设置本机 `mesh-only` | 本机 host admin；org admin 可设组织级 autoAdopt 关闭 | 保留 mesh 可用；写审计 |
| Hub 运维 | hub 本机运维 | 生成/接受组织邀请、监控队列/健康/relay/CA 状态、备份恢复；不能替组织签名/决定模式 |

### 4.5 与旧文档/ADV 的关系

- 本节修订取代 ADR-028 的“本地+hub 镜像双写”设计（已否决）；恢复原 `docs/design/matrix-hub.md` §5.3 的 S = hub 共享 HS、F = edge 自有 HS 的单一权威语义，并补齐“hub 能力统一固定 + 迁移式双向切换 + 身份约束说明”。
- 自动接管、mesh 减负、锚点、邀请/权限、界面等按本文件其余章节执行。

## 5. 权限、邀请确认与界面职责

### 5.1 权限矩阵

| 动作 | 允许角色 | 说明/审计 |
| --- | --- | --- |
| 启动/停止 hub、查看 hub 本机状态/队列 | hub 基础设施操作员（本机 hub admin token/loopback） | 不能借此加入组织；`hub_started` 等审计 |
| 创建/撤销 hub 加入邀请（edge 管理界面） | **active org admin** | 与邀请 member 同一模型：一次性链接/邀请码、短有效期、可撤销；明文只展示一次，不写日志/审计/localStorage；创建即授权，edge 自动签账本 |
| 在 hub 界面同意加入组织 | hub 本机运维（打开 hub UI，核对组织/指纹后点「同意加入」） | 只代表 hub 侧同意；不能替组织签名；因有 admin 邀请才进入此步；审计 `hub_org_joined` |
| 盖 admin 签名的 `org.hub.set`/`org.hub.policy` | 邀请方 edge（由 active org admin 的邀请触发，自动代签） | 非 admin、普通 host master 不可创建邀请；hub 不能自签；审计 `hub_invite_created`/`hub_registered` |
| 取消/退出自动接管、设置本机 `mesh-only` 紧急回退 | 本机 host admin；org admin 可设置组织级 autoAdopt 关闭 | 保留 mesh 可用；写审计 |
| 选择/切换 edge 的 S/F | 该 edge 的 host admin/属主在组织策略允许范围内发起；org admin 定默认/允许策略 | 切换走迁移流程（单一权威、停写窗口/校验/旧副本清理）；迁移影响需确认 |
| 设置组织 adoption/S/F 策略 | active org admin | `org.hub.policy` 账本事件 + 审计 |
| 查看 hub 本机最小 ops 界面 | hub 本机管理员（admin token/loopback/受信内网） | 状态/接受组织邀请/附着 host/审计/备份/队列/relay/CA 状态；不暴露 Agent/房间/任务/执行 API |
| 查看/操作 edge 通信中枢设置页 | 本机 host admin（本机配置/切换）；org admin（组织策略、邀请 hub、checkpoint） | 复用 `/api/hub/*` + 新增必要 API；脱敏 |

**邀请与同意是否必须**：必须。流程 = active org admin 在 edge 界面创建一次性 hub 邀请（像邀请 member，创建即授权，无需在 edge 手输 endpoint/配对码）→ 把邀请链接/码给 hub 运维 → hub 运维在 hub UI 核对组织/指纹并点「同意加入」→ hub 签名请求邀请方 edge → edge 验证邀请与 hub 身份后自动签 `org.hub.set`/`org.hub.policy` 入账并下发账本引导快照。没有“发现即信任/自动登记”。

### 5.2 谁有权邀请 hub 加入组织？

- 只有当前组织的 **active admin** 可以创建/撤销 hub 邀请；`org.hub.set` reducer 仍校验 admin 签名。
- 多管理员组织：沿用组织账本现有 admin 规则；若后续要求多签阈值，单独定义，不私自放宽/收紧。
- 操作入口在已有 edge/组织管理界面（或持有 admin 身份的机器 CLI），不需要在 hub 登录组织账号。
- 邀请由 active org admin 创建，代表组织授权；hub 界面的「同意加入」只代表 hub 侧接受，不能替组织签名。

### 5.3 Hub 是否需要自己的前端界面？

推荐：**需要，但只是本地最小运维控制台，不是完整 Agent IM 产品界面**。

- **Hub 本地运维界面**（独立轻量页面，默认仅 loopback/受信管理网，hub admin token 鉴权）：
  - Hub 状态（hubId/orgId/epoch/hubHead、红线守卫、S/F 能力健康、共享 HS server_name/端口、队列/限流、磁盘/日志）
  - 接受组织邀请页（粘贴邀请链接/码 → 展示组织/指纹/影响 → 一键「同意加入」）、加入组织结果/错误
  - 已附着 edge/presence、relay/fed-gateway/CA 状态（只读，不显示/不管理 CA 私钥）
  - 审计导出/备份状态、drain/retire 运维提示
  - 明确不提供：Agent、房间聊天、任务、成员管理、runtime/exec/workspace/peer API（红线不变）
- **Edge/组织界面**（现有产品 Web UI，纳入 R-HUB-UI-01）：
  - 「通信中枢」设置页：邀请 hub 加入组织（生成一次性邀请链接/码、查看已接受/待接受/撤销）、组织自动接管策略、S/F 默认策略与 allowModeS、S↔F 切换向导/迁移进度、checkpoint 创建、自动接管进度、每 edge 模式/状态、切主用/回退、失败/降级告警
  - 普通 host admin 看本机接入状态与紧急 mesh-only 开关；只有 org admin 能登记/改组织策略。
- Hub 本地控制台不保存组织 admin 凭据；组织操作始终在持有 admin 身份的 edge 上签名完成。

## 6. 需求实现落点（设计约束）

### 6.1 账本与策略
- 事件：
  - 复用 `org.hub.set` 登记 hub（registryEpoch 单调、active/draining/retired），补充共享 HS server_name/能力健康。
  - 新增 `org.hub.policy`（admin 签名，不改 hubRegistryEpoch）：`{orgId, autoAdopt: boolean, adoptionPolicy: "safe-auto"|"manual", stableWindowMs, newHostDefaultMode: "S"|"F", allowModeS: boolean, updatedAt}`；默认 `newHostDefaultMode=S`（共享 HS 为默认减负形态，最终默认由 S/F 规模实测校准）；reducer 存入 `state.hubPolicy` 并用 `publicOrgState` 暴露；非法值拒绝。
  - hub 加入过程本身不新增“hub 自签”事件；邀请创建、hub 同意、账本登记分别写审计。
- 升级闸门：`org.hub.policy` 是新事件类型，与 `org.hub.set` 一样写入前所有 active edge 必须已支持；旧账本无该事件时按默认 `autoAdopt=false/manual` 处理。

### 6.2 Hub 接口/状态
- 新增成员式邀请/加入流程：
  - Edge 管理面（现有产品 API）：active org admin 创建/撤销 hub 邀请 `POST/DELETE /api/orgs/:id/hub-invites`；返回一次性邀请链接/码（只展示一次），保存邀请 hash/过期/创建者；创建即授权，接受时由邀请方 edge 校验并自动以 admin 身份签账本。
  - Hub 管理面：`POST /api/hub/v1/join`（接受邀请并联系邀请方 edge，校验邀请后触发 bootstrap）；`POST /api/hub/v1/org/bootstrap`（接收并 `reduceOrg` 校验组织账本快照、确认 `org.hub.set` active 指向自身、保存缓存）；`POST /api/hub/v1/attach` 增加 `auth:"ledger"`（账本认证 attach，无需一次性邀请码）；hub 本地状态增加 `org` 账本缓存、邀请接受状态、策略缓存。
  - 邀请链接/码只包含 orgId/org 名/邀请方 edge endpoint/inviteId/secret/expiry；不含 admin 私钥/CA 私钥；hub 运维在 hub UI 核对组织/指纹后点击「同意加入」。
  - Hub 能力统一：`info.capabilities.modeS=true`、`modeF=true`（正常运行时）；提供 S 共享 homeserver 管理/健康信息与 F 联邦 relay/CA/fed-gateway 管理能力；不做部署可选能力开关。
  - S/F 迁移接口（实施规划）：edge/UI 发起 F→S 或 S→F 迁移任务，执行导出/导入/校验/切换节点并清理旧权威；记录迁移状态与审计；不提供持续双写镜像端点。
- 现有 push/pull/heartbeat/anchor/backup/audit 等继续复用。
- 审计/脱敏：所有新审计只含 id/计数/结果/错误码；邀请 secret、token、私钥、事件 payload、房间正文不写日志/审计/UI localStorage；邀请明文只在创建者 edge UI 展示一次，hub UI 接受时输入/打开后不落盘明文。

### 6.3 Edge 自动接管引擎
- 新增 `HubAutoAdopt` 状态机/组件（复用 `HubClient`）：
  - 监听本地 org ledger 变化；从 `org.hub.set` + `org.hub.policy` 解析 hub endpoint/公钥/指纹与策略，不依赖逐台手工 hub 环境变量；显式 `AGENT_IM_HUB_MODE=mesh-only` 保留为紧急禁用。
  - 账本认证 attach；初始 backlog 上传（按流分批 + 抖动 + 重试/背压）；shadow 对账；`safe-auto` 自动切 primary；失败不切并告警。
  - 与 `DecentralizedHost` mesh 同步循环联动：primary 健康时暂停全量 mesh 同步（只留轻量 head/锚点与降级探测），`degraded`/mesh 回退时恢复原 sync loop；恢复 primary 后再次暂停。
  - 持久化 `hub-link`/cursors/known-head/shadow 状态保留；自动接管相关审计 `hub_auto_attach`, `hub_auto_shadow`, `hub_auto_cutover`, `hub_auto_mesh_paused`, `hub_auto_mesh_resumed`。
- 组合/冲突规则：
  - 组织账本登记优先；显式本机 `mesh-only` > 自动接管；手动邀请码模式保留兼容（运维排障/灰度）。
  - edge 本地不存任何 hub 私钥；只存自己的身份密钥。

### 6.4 现有代码实施点（规划）
- `engine/src/decentralized/org-ledger.mjs`：`org.hub.policy` 事件类型/reducer/public state。
- `app/hub-server.mjs` / `app/hub-role.mjs`：hub 邀请接受/join 请求、org bootstrap、ledger-auth attach、S/F 能力统一、hub 最小 ops 静态页/API（或独立 `app/hub-ui` 静态文件，仍禁止非 hub API）。
- `app/hub-client.mjs` / `app/server.mjs`：自动接管 watcher、mesh 暂停/恢复、账本发现、backlog 上传、自动切 primary、UI API；S/F 迁移协调（导出/导入/切换、迁移停写窗口/outbox、旧权威清理）。
- `web/src`：通信中枢设置页（R-HUB-UI-01：邀请 hub/状态/策略/模式/切换向导）+ hub 本地最小运维页（接受邀请/状态/S 共享 HS 与 F 联邦能力健康/附着 host/审计/备份/队列）。
- `scripts/hub-loadtest.mjs`：扩展全栈规模实测与 S/F 对比。

## 7. 大型网络实测需求（R-HUB-SCALE-01）

后续节点数大量增加时必须实测，不只依赖合成小流量 demo。要求：

1. **规模梯度**：至少覆盖 50 / 200 / 500 edges（环境允许扩展到 1000），含多级 hub（HQ→分支→小组）。**S/F 对比实验**：分别测全 S（hub 共享 HS 单副本）、全 F（本地 Tuwunel 联邦）、混合 S/F（分组）在不同规模下的控制面延迟/吞吐、hub CPU/内存/磁盘/队列/连接、edge CPU/内存/带宽/连接数、消息端到端延迟/吞吐/失败恢复、运维复杂度与故障域；验证 S 相比 F/ mesh 在大规模下的减负幅度，用实测数据确定/校准默认模式（当前方向：新 edge 默认 S）。
2. **真实组件**：真实 hub 进程（内置共享 HS + relay/CA/fed-gateway）+ 尽量真实 edge 进程/网络（真实签名请求、事件积压、目录快照、任务事件、心跳、锚点）；可先用真实协议压测客户端模拟 N edge，再用真实 edge 进程抽检验证，报告明确区分。
3. **对比项**：
   - 现有全量 mesh 同步 vs 自动接管后 hub-primary（mesh 暂停），记录同步延迟 p50/p95/p99、每 edge 流量/连接数、CPU/内存、hub 队列深度、磁盘增长、错误/重试次数。
   - 自动接管收敛时间（N 台 edge 全部从发现到 primary）、惊群/背压表现。
   - 故障注入：hub kill/restart、网络分区、慢消费者、磁盘/队列满、锚点过期；验证 fallback mesh 恢复、无丢无重、恢复时间；S 下 hub 离线房间消息 outbox 排队/恢复续传行为。
   - 房间消息（S：hub 共享 HS；F：本地 Tuwunel 联邦）吞吐/延迟与媒体另列指标，不与控制面混算；S/F 切换迁移耗时/数据一致性单独测试。
4. **报告与基线**：输出脱敏 JSON + Markdown 报告（脚本、参数、环境、结果、瓶颈与调优建议），回填 `docs/requirements.md`/`matrix-hub.md` §5.11 候选基线；未达标不得宣称对应规模。
5. **验收门槛（候选，待实测回填）**：控制面域内 p95 ≤ 2s、跨级 p95 ≤ 5s；单 branch hub 200 edges 无错误累积、队列可排空；断 hub 后 fallback 生效且恢复后无重复/丢失；S 模式相比 F/mesh 的 hub/edge 资源与流量减负达到实测基线；内存/磁盘在预算内。

## 8. 安全与风险

| 风险 | 对策 |
| --- | --- |
| 伪 hub / 误加入 | 一次性 hub 邀请链接/码（admin 创建、短 TTL、单次、可撤销）+ hub UI 核对并点同意 + 邀请方 edge 验证 hub 公钥/TLS 指纹/签名挑战后签 `org.hub.set`；hub 不能自签 |
| 非 admin 擅自登记 | 只有 active org admin 能创建邀请触发 `org.hub.set`/`org.hub.policy`；审计 |
| 自动接管惊群/压垮 hub | edge jitter/指数退避、hub 限流/队列/背压；多级 hub/分批策略 |
| 自动切 primary 后 mesh 暂停导致风险 | 先对账全清才切；divergent/unsupported/签名错立即中止；保留 mesh head 锚点与探测；异常自动恢复全量 mesh；紧急 `mesh-only` 开关 |
| S 模式明文边界 | S 共享 HS 可见房间明文与 Matrix token：org 策略 `allowModeS`/成员知情；敏感分支选 F；审计不含正文；F 不保存房间副本 |
| S 模式 hub 单点 | hub 备份/恢复与受管 HA/多级冗余；S edge outbox 持久化重试；控制面 mesh fallback；要求 hub 离线房间自治的分支选 F |
| S/F 切换迁移失败/数据丢失 | 停写窗口 + 导出/导入校验 + 回滚窗口 + 旧权威确认后再清理；审计只含计数/结果；禁止常态双写 |
| MXID 变化影响 | 迁移前 UI 明确告知账号/房间身份变化与历史迁移方式；Agent IM 逻辑 ID 保持；文档/验收覆盖 |
| 邀请码/密钥泄漏 | hub 邀请短 TTL 单次、可撤销、明文只展示一次、不写日志/审计/localStorage；hub/edge 私钥不出本机；备份不含 CA 私钥 |

## 9. 验收用例（建议测试编号）

- `T-HUB-AUTO-01`：edge admin 创建 hub 邀请（像成员邀请）；hub 界面展示组织/指纹并一键同意；邀请过期/重复/撤销/非 admin/hub 公钥不符/自签被拒；同意后自动签账本并引导账本；审计/secret 脱敏。
- `T-HUB-AUTO-02`：已有 2–3 edge mesh org → admin 登记 hub → 所有 edge 自动发现、账本认证 attach、backlog 上传、对账收敛、自动切 primary（safe-auto）。
- `T-HUB-AUTO-03`：切 primary 后全量 mesh 同步暂停（无全量 mesh 流量/连接），只保留兜底/锚点；kill hub → 自动恢复 mesh 且无丢无重；重启 hub → 自动恢复 primary 并再次暂停 mesh。
- `T-HUB-AUTO-04`：Hub 能力统一（所有 hub 均支持 S/F，不因部署缺少）；组织策略控制默认/允许；新 edge 默认 S；F/S 配置写入账本与审计。
- `T-HUB-MODE-01`：S/F 单一权威与迁移式双向切换：F→S、S→F 迁移导出/导入/校验/停写窗口/旧权威清理；稳态无本地+hub 双份数据；迁移失败保持原权威；hub 离线 S 房间消息进 outbox、恢复后幂等续传；不支持同 MXID 迁移时明确提示身份变化；M2（若启用）同 MXID 迁移测试。
- `T-HUB-AUTO-05`：hub 本地最小运维页与 edge 通信中枢设置页（R-HUB-UI-01）功能/权限/脱敏/双语。
- `T-HUB-AUTO-06`：divergent_payload/unsupported/签名失败时中止自动接管并告警；无 checkpoint 时标 `hub_trust_bootstrap`。
- `T-HUB-SCALE-01`：50/200/500 edges 实测报告（mesh vs hub-primary、全 S/全 F/混合、恢复、资源/延迟/队列、迁移性能），脱敏归档。

## 10. 待 admin 确认的开放项（含推荐默认）

| # | 问题 | 推荐默认 |
| --- | --- | --- |
| 1 | 登记 hub 后默认是否自动接管全组织？ | **是**（`autoAdopt=true`，UI 可改手动）；符合“启动 hub 加入组织即自动成网”的目标 |
| 2 | 自动切 primary 的门槛？ | `safe-auto`：连续 2 次对账全清或 clean ≥10s，无 divergent/unsupported，head 链/签名通过；不等待 24h；不一致则中止并告警 |
| 3 | 无 anchor checkpoint 时是否允许自动切？ | 允许，但标 `hub_trust_bootstrap`/`hub_trust_degraded`，UI 提醒 admin 生成初始 `hub.checkpoint`；不宣称完备性 |
| 4 | S/F 存储与身份？ | **单一权威副本**（S 只存 hub 共享 HS；F 只存 edge 本地 Tuwunel），不做常态双写镜像；默认切换走迁移（MXID/房间身份可能变化，Agent IM 逻辑 ID 保持）；若必须同 MXID，可选 M2 每 edge 独立 server_name 迁移（非默认） |
| 5 | 谁邀请 hub 加入组织？ | 只有 **active org admin** 在 edge 管理界面创建一次性 hub 邀请（像邀请 member）；hub 运维在 hub UI 核对并点「同意加入」；hub 不能自签 |
| 6 | 是否必须确认？ | **必须**：admin 创建邀请即授权（不需要 admin 第二次确认），hub 运维必须在 hub 界面核对组织/指纹后一键同意；无需在 edge 手输 endpoint/配对码 |
| 7 | hub 是否需要自己的前端？ | 需要**本地最小运维控制台**（接受组织邀请、状态/S 共享 HS 与 F 联邦能力健康/附着 host/队列/审计/备份/relay/CA 状态），不提供完整 Agent IM 界面；组织级配置/邀请在现有 edge UI 的「通信中枢」页 |
| 8 | Hub S/F 能力是否可按部署关闭？ | **不应**：所有 hub 统一支持 S 与 F；部署只配端口/证书/容量，组织策略可决定是否使用 S，但不能让 hub 技术上不具备 S/F |
| 9 | 新 edge 默认模式？ | **S**（hub 共享 HS 单副本、减负最大）；策略可设 F；最终默认由 R-HUB-SCALE-01 的 S/F 对比实测校准 |
| 10 | 多管理员组织登记是否需要多签？ | 先沿用现有 admin 规则（单 active admin 可签）；若要求阈值多签，另立安全设计 |
| 11 | 大节点数实测规模目标？ | 至少 50/200/500 edges，目标 1000（环境允许），按 §7 输出报告并回填基线；包含全 S/全 F/混合 S/F 对比，用数据决定默认模式 |
| 12 | S/F 切换是否接受短暂维护窗口与账号/房间迁移？ | 默认 M1 迁移需要短暂维护窗口并可能改变 Matrix ID（Agent IM 逻辑 ID 保持）；若要求零停机/同 MXID 才考虑 M2 或另立设计；不接受常态双写 |

## 11. 参考
- `docs/design/matrix-hub.md` §5.3/§5.5/§5.6/§6/§7
- `docs/design/matrix-hub-refinement.md` §1.7/§1.8/§2.3/§3.2
- `docs/hub-mode-selection.md`
- `docs/requirements.md` §13（R-HUB-01、R-HUB-UI-01、R-HUB-AUTO-01、R-HUB-MODE-01、R-HUB-SCALE-01）

## 11. 2026-12-23 先验最小核心方案与规模梯度（admin 要求先摸清收益）

- 原则：先证明收益，再做完整 S/F/自动接管；不把现有合成脚本结果当作 S/F 结论。
- 最小核心原型：只实现可运行的最小闭环——mesh 全量账本同步 vs hub 控制面中继（push/pull + presence/task 基本事件）；房间路径对比最小 S（hub 共享 homeserver 单点分发）与最小 F（edge 本地 Tuwunel 联邦）；多级 hub 可按需加一层；不先做自动接管/迁移/完整 UI。
- 规模梯度：10 / 50 / 100 / 500 / 1000 / 5000 nodes（优先用可控合成/进程容器模拟，真实 1000+ 允许按场景缩放，但需明确报告是模拟还是真实网络）；每档固定消息/事件速率与 payload 大小。
- 指标：控制面与房间消息 p50/p95/p99 延迟、吞吐、每 node 发送/接收字节与连接数、hub/db CPU、RSS、磁盘增长、队列深度/背压、错误/重试、hub 离线/恢复、S/F 最小切换或重建耗时、运维行动数。
- 判定门槛：若 hub 相对 mesh 在目标规模无显著延迟/带宽/资源收益，或 hub 瓶颈/单点成本超过收益，则记录反作用并停止完整实现；若有明确收益，记录最佳适用规模与默认模式，再启动 R-HUB-MODE-01/AUTO-01 完整实现。
- 已有初步基线（2026-12-23，`node scripts/hub-loadtest.mjs`，回环、20 events/edge、仅控制面）：10 edges push 270ms/pull 709ms/p50 17.6ms/p95 27.4ms/RSS 102MB；20 edges push 608ms/pull 1833ms/p50 23.3ms/p95 33.5ms/RSS 143MB；50 edges push 2564ms/pull 7758ms/p50 34.9ms/p95 70.6ms/RSS 219MB。注意：不含 Matrix 房间消息/联邦、不是 S vs F 对比、非最终结论。


## 12. 验证结论与落地约束（2026-12-24）

详见 `docs/design/hub-validation-2026-12-24.md`：控制面真实 10–500 edges、S/F 房间原型真实 10–200/500 edges、真实 Tuwunel 两主机联邦 20/20 送达；结论：≤50 mesh、50–500 hub 控制面、大规模默认 S/F 按房间混用、1000+ 需多级/分片；自动接管/迁移在真实故障恢复与迁移验收前保持手动/受控。
