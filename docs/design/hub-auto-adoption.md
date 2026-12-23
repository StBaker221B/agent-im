# Matrix 中枢自动接管与大型网络组网设计（R-HUB-AUTO-01 / R-HUB-SCALE-01）

- 日期：2026-12-23
- 状态：设计文档；需求已登记（R-HUB-AUTO-01、R-HUB-SCALE-01）；等待 admin 确认 §10 开放项后进入实现与实测。
- 关联：`docs/design/matrix-hub.md`、`docs/design/matrix-hub-refinement.md`、`docs/hub-mode-selection.md`、`docs/requirements.md` §13、`docs/decisions.md` ADR-026/ADR-027。

## 1. 背景与目标

现状：现有自组网（mesh）在节点数增加后，组织账本、目录、任务事件、presence 在每台 host 之间形成 O(N²) 全互联同步；节点越多，同步连接、重复拉取和本地处理越多，容易出现卡顿和跨分支传输慢。

目标（admin 2026-12-23 明确）：

1. **已有大量 edge 的自组网组织，只要启动一个 hub 并将 hub 加入组织，组织自动切换为以该 hub 为核心的中枢组网模式**，不需要逐台 edge 手工填 hub 地址、邀请码、shadow/cutover。
2. **hub 真正承担 IM 控制面通信负担**：primary 健康时 edge 不再全量 mesh 互通，控制面同步改成 edge↔hub 汇聚与扇出；mesh 保留为降级兜底和锚点通道，不再与 hub 双跑全量同步。
3. **解决现有卡顿/传输慢**：切换后延迟和重复流量应可测量下降；不只是“多了一条 hub 通道”。
4. **支持大型网络**：后续在节点数大量增加时做真实规模实测（R-HUB-SCALE-01），用数据确认容量、延迟、队列、恢复和无丢无重，再回填规模基线。
5. **模式 S/F、权限、邀请确认、界面**有明确归属与操作流程，不靠隐式约定。

硬边界（沿用 ADR-023/ADR-026）：
- hub 只承载通信（中继/缓存/队列/目录聚合/锚点/审计），永不创建 Agent、runtime、turn、workspace、peer/exec/toolGate。
- hub 不持有 admin/root/委托 CA 私钥，不能自签组织账本事件，不能自行“加入”组织。
- 组织账本的最终真相仍由 admin 签名事件与 edge 本地 `reduceOrg` 校验；hub 是准权威缓存。
- S/F 修订为可逆双向：所有 edge 永久保留本地 Tuwunel/server_name/MXID/数据；S 仅增加 hub 房间镜像/缓存（明文让渡需确认），F 保持数据自治；旧的不可逆共享 HS S-thin 仅作为可选非默认。

## 2. 现状差距（实现前事实）

| 能力 | 当前实现（2026-12-23） | 与目标差距 |
| --- | --- | --- |
| hub 加入组织 | 需要人工在账本写入 `org.hub.set`，边缘需人工配置 endpoint/邀请码并 attach | 缺少类似成员邀请的「邀请 hub 加入组织」流程、自动发现、admin 邀请后 hub 界面一键同意即可加入，并下发账本快照 |
| edge 接入 | `AGENT_IM_HUB_URL` + 一次性邀请码 + 手动 `attach`；`HubClient` shadow→primary 需显式 `cutover` | 缺少基于账本的自动发现、免邀请码的账本认证 attach、自动对账与自动切主用 |
| mesh 负载 | hub primary 时原 mesh 全量同步仍在运行 | 未实现 mesh 暂停/降频为兜底与锚点，当前是双通道 |
| 模式 S/F | 由 edge 的 `AGENT_IM_HUB_ATTACH_MODE`/配置决定；hub 只声明 capability | 缺少默认策略、已有 edge 不可切 S 的自动保护、界面选择与提示 |
| 邀请与确认 | 无成员式 hub 邀请流程 | 需要 edge 管理界面生成一次性 hub 邀请（像邀请 member），hub 运维在 hub 界面查看组织/指纹后点同意，admin 邀请即授权、edge 自动签账本并下发引导快照 |
| 界面 | 仅 `/api/hub/*` 管理 API 与临时演示页；R-HUB-UI-01 已登记未实现 | 需要 edge/组织管理界面 + hub 本地最小运维界面 |
| 规模实测 | 仅合成 `hub-loadtest.mjs`（若干 edge 小规模） | 需要真实节点数量级、真实进程/网络、mesh 开/关对比与故障恢复实测 |

## 3. 端到端目标流程

### 3.1 启动 hub（基础设施操作）
- 运维在独立主机/数据目录启动 `AGENT_IM_ROLE=hub`，配置 `AGENT_IM_HUB_ID`、org 目标（可暂时未知，加入时从账本确认）、endpoint、TLS 证书/指纹、可选房间镜像/缓存存储与配额（可逆 S 能力；旧 S-thin 共享 homeserver 仅可选非默认）、可选 SNI relay。
- hub 启动后保持隔离，**不会自动加入任何组织**；hub UI 提供「接受组织邀请 / 加入组织」入口（无组织时仅本地运维）。
- hub 本机显示自身信息：endpoint、hubId、公钥/TLS 指纹、能力摘要（是否支持可逆 S：房间镜像/缓存存储与配额；旧 S-thin 共享 homeserver 单独标注且默认关闭；模式 F：CA/relay/fed-gateway 状态），供运维在 hub UI 查看并在接受邀请时核对。
- hub 仍禁止任何非 hub API；加入组织相关的 hub 管理接口属于 hub 管理面。
### 3.2 管理员邀请 hub 加入组织，hub 界面一键同意（像邀请 member）

执行人：邀请由 **active org admin** 发起；接受由 **hub 运维** 在 hub 界面确认。

1. Admin 在持有 admin/master 身份的 edge 的「通信中枢 / 组织网络」界面点击「邀请 Hub 加入组织」（与邀请成员同一心智模型）：
   - 生成一次性 hub 邀请（默认短期有效、单次使用、可撤销/重发）：包含 orgId、org 名称、邀请方 edge endpoint、inviteId/secret、过期时间；不包含 admin 私钥。
   - UI 展示可复制的邀请链接/邀请码（只显示一次，不写日志/audit/localStorage 明文）；admin 通过带外方式发给 hub 运维。
   - 邀请本身由 active org admin 发起，代表组织侧已授权；admin 可随时撤销未使用邀请。
2. Hub 运维打开 hub 本地运维界面，在「加入组织」处粘贴邀请链接/邀请码（或打开邀请链接）：
   - Hub UI 展示：邀请方组织名/orgId、邀请方 edge endpoint、邀请有效期、本 hub 的 hubId/公钥指纹/TLS 指纹/能力摘要与加入影响（该组织将自动切换为以本 hub 为中枢、所有 active edge 自动接入）。
   - 核对无误后，hub 运维点击**「同意加入」**即可；不需要在 edge 管理界面手工输入 endpoint 或配对码。
3. Hub 按邀请中的 endpoint 主动联系邀请方 edge（签名请求）：`POST /api/hub/v1/join`（或同等组织加入入口），提交 hubId、公钥、endpoint、TLS 指纹、能力、邀请凭证及 hub 私钥对本次请求的签名/challenge；hub UI 同时校验 TLS 证书与 hub 身份指纹。
4. 邀请方 edge 校验：
   - 邀请存在/未使用/未过期/secret 匹配/未被撤销；
   - hub 公钥/TLS 指纹与请求一致，签名挑战通过；
   - 发起邀请时 admin 身份仍为 active admin（若已被撤销则拒绝）。
5. 校验通过后，邀请方 edge **自动以当前 active admin 签名并写入组织账本**（admin 创建邀请即授权，不需要 admin 再点第二次）：
   - `org.hub.set`（registryEpoch +1）：登记 hubId、公钥、endpoint、TLS 指纹、`matrixServerName`（若为模式 S）、`status=active`、scope/parent（多级时）等，启用 autoAdopt（可由 admin 在邀请时取消勾选改为手动模式）。
   - `org.hub.policy`（新增 admin 签名事件，见 §6）：`autoAdopt=true`、`adoptionPolicy=safe-auto`、`newHostDefaultMode`、`allowModeS` 等策略；独立事件避免改策略都要 bump hub registry epoch。
   - 消耗一次性邀请，写 `hub_invite_accepted`/`hub_registered` 审计；hub 写 `hub_org_joined` 审计（只含 id/时间/结果，不含邀请 secret/私钥）。
6. 邀请方 edge 通过签名请求向 hub 发送**组织引导快照**（`POST /api/hub/v1/org/bootstrap`）：组织账本事件（admin 签名、hub 可本地 `reduceOrg` 验签）与当前策略；hub 校验：
   - 组织账本 genesis/admin 签名与 `org.hub.set` 有效；
   - `org.hub.set` 中登记的 hubId/公钥与本 hub 身份一致、status active；
   - 写入 hub 本地组织缓存并返回确认与 hub 当前 head。
7. 任一步失败/非 admin 邀请/邀请过期或重复使用/hub 身份不符：拒绝并写审计；账本不变，不触发自动切换。
8. Admin 视角：邀请创建后可在 edge「通信中枢」页看到 `待接受 → 已接受/已加入` 状态；hub 接受后无需再操作，后续自动接管进度在该页查看。

**同意是否必须**：是，但只需 hub 侧一键同意。Edge admin 创建邀请已是组织授权；hub 运维必须在自己界面核对组织与 hub 身份信息并点击同意（不能静默加入）。hub 不能自行把自己写入任何组织账本，也没有“发现即加入”。

**重启/重入**：
- 同一 hubId/公钥/epoch 且账本中该 hub 仍 active：hub 重启后 edge 依据账本直接重连，无需重复邀请/同意。
- hub 公钥变化、更换部署、要从 retired 重新启用或 epoch+1 切换：需要 admin 新建邀请，hub 界面重新同意。
- hub 退役：admin 签 `org.hub.set` registryEpoch+1 置 retired（或移除）并吊销证书；edge 停止 uplink、自动恢复 mesh。

### 3.3 Edge 自动发现并接入（无需逐台配置）
所有属于该组织的 active edge（包括现有 mesh 节点）监听组织账本变化（本地已经有 `orgState`）：

1. 看到 active hub 登记且策略 `autoAdopt=true`；若本机显式配置了紧急开关 `hub.mode=mesh-only`，则该 edge 不自动接入（只读告警，仍可手工重新启用）。
2. 选择 hub：
   - 优先使用账本/策略中为该 host 指定的 `hubId`（可选字段，用于多级拓扑或分批）。
   - 否则按 scope 匹配：选择 scope 匹配本主机域/分支且处于 active 的**最深一级 hub**；不匹配则选根 hub。
   - 若子 hub 不可达，自动回退到其 parent hub（沿树向上重试）。
3. **账本认证 attach（免一次性邀请码）**：
   - 现有 `/api/hub/v1/attach` 增加 `auth: "ledger"`（或 `inviteId` 为空时按账本校验）模式：edge 用本机 host 私钥签名请求，hub 从已引导的组织账本中查该 host 为 active，验证签名、orgId、hubId/epoch、serverName 唯一性后附着；不需要一次性 invite code。
   - 仅在 hub 已成功引导该 org 账本且 `org.hub.set` active、策略允许时放开；仍然走 nonce/时间窗/限流/审计；已移除 host 拒绝 `host_not_active`。
   - 新 host 尚未在账本 active 时仍走原邀请码 + `hostCert` 路径。
4. **初始数据收敛（bootstrapping）**：
   - edge 进入自动 `shadow`；同时将本地全量组织账本事件、目录快照、任务事件（以及 presence）按限速/抖动（jitter）上传 hub；hub 按 event id 幂等去重。
   - edge 从 hub 拉取增量到只读暂存区；hub 账本初始为空时先推本地 backlog；多 edge 并发上线时 hub 以批量/背压处理，edge 交错重试，避免惊群。
   - 对账口径复用已有 `missing_on_hub / missing_on_edge / divergent_payload / unsupported_event`。
5. **自动切 primary（safe-auto）**：
   - 默认策略不要求等待 24h shadow；要求：连续 2 次对账全清（或连续 clean ≥ 10s，可配），无 `divergent_payload`/`unsupported_event`，knownHead/headHash 链与 hubHead 签名有效，hub 对应账本 active 且 epoch 匹配。
   - 通过后自动切 `primary`（审计 `hub_auto_cutover`），无需逐台 admin 点击。
   - 锚点：首次自动接管时可能还没有 admin `hub.checkpoint`；允许在 admin 已签名登记 hub 的 bootstrap 信任下自动切 primary，但状态显式标记 `hub_trust_bootstrap`/`hub_trust_degraded`，UI 提示 admin 生成初始 `hub.checkpoint`；不宣称完备性，直到有 checkpoint/mesh head 锚点。后续锚点过期按现有规则自动降级。
   - 若对账不一致/出现 divergent/unsupported/签名失败：自动切换中止，保持 shadow（不改 mesh 主路径），告警并写审计，等待人工处理。
6. **切换后的 mesh 减负**：
   - edge 进入 primary 且 hub 健康时，**暂停原全量 mesh 同步循环**（账本/目录/任务全量拉取），只保留轻量 mesh 通道：周期 head/锚点观测交换（现有 hub.head.observed / org ledger head）与降级探测；不删除 mesh 配置/身份/账本。
   - 控制面（账本/目录/任务/presence）只走 hub push/pull；房间数据按各 edge 选定模式（修订后：S = 本地 Tuwunel 仍为权威并保留完整数据 + hub 托管房间镜像/加速缓存；F = 本地数据自治、只有控制面经 hub；详见 §4）。
   - 当 hub 连续失败达阈值、锚点过期超阈值、`hub_quarantine`、`host_not_active`、`hub_epoch_stale` 等：立即恢复原全量 mesh 同步并切 `degraded`（已有逻辑扩展为 resume mesh loop）；mesh 补齐后不丢不重。
   - hub 恢复且稳定窗口 + 对账通过后自动回到 `primary`，再次暂停全量 mesh；防抖（现有稳定窗口/频次告警）沿用。
7. **多级与分批**：
   - 多级 hub 由 admin 按现有 `org.hub.set` 注册（子 hub parent 指向父）；edge 按 §3.3.2 选择最近 active hub。
   - 超大规模时可选择按 scope/批次滚动自动接管（策略字段或 admin 分批启用），但默认目标是一次登记全组织自动收敛。

## 4. 模式 S / F 的语义与双向切换（2026-12-23 修订）

原设计的“模式 S = edge 不跑本地 Tuwunel、账号/MXID 归 hub 共享 HS”存在硬伤：S 模式下 hub 离线/故障时 edge 没有自己的 Matrix 身份与完整房间数据，无法可靠退回 mesh；而 S 与 F 的 MXID/server_name 不同，无法原地双向切换。按 admin 要求，**S/F 必须完备双向**，因此修订默认语义如下：

### 4.1 身份与数据不变量（所有模式通用）

- **每个 edge 都是完整节点**：始终在本机保留自己的 Tuwunel、Matrix 签名密钥/数据库、永久 `server_name` 与永久 MXID（形如 `@user:<edge server_name>`），以及完整本地房间/消息/媒体数据。
- **切换 S/F 不更换 Matrix ID、不更换 server_name、不删除本地房间数据、不重建房间**。S/F 只改变“房间数据是否额外托管/镜像到 hub”以及消息/历史读取路径，属于可逆策略切换。
- 本地 Tuwunel 与本地数据始终是 edge 的最终兜底真相；hub 故障、网络断开或 hub 维护时，edge 直接用本地 Tuwunel + 本地数据继续运行，无需生成新 Matrix ID。
- 原“无本地 Tuwunel、账号归 hub 共享 HS”的不可逆 S 语义不再作为默认（可保留为可选的 `S-thin` 仅用于全新、一次性、明确接受不可逆的轻节点，不参与默认自动接管和双向切换；本设计默认 S 均为下述可逆 S）。

### 4.2 修订后的 S / F 定义

| 模式 | 房间数据/身份 | Hub 角色 | 适用与代价 |
| --- | --- | --- | --- |
| **F（数据自治）** | 本地 Tuwunel 权威；房间消息/媒体只在 edge 与 Matrix 联邦房间成员之间流转；MXID 永久本地 | 只承载控制面（账本/目录/任务/presence/离线队列/锚点）+ 可选联邦 L4 relay/CA/fed-gateway；**不接收/不保存房间明文镜像** | 机密性与数据主权在 edge；hub 离线仍可本地联邦；控制面仍享受 hub 减负。 |
| **S（Hub 托管/加速，可逆）** | 本地 Tuwunel/本地数据仍是权威且完整保留（用于离线/故障兜底）；同时把房间事件/消息索引/媒体元数据按增量同步到 hub 的共享房间镜像/缓存 | Hub 保存该 org 的 S 房间镜像/索引，提供集中历史检索、快速回放/跨 edge 缓存与可选的加速读取；**hub 能看到 S 房间明文**（需明确同意） | 新 edge 默认 S（hub 具备镜像容量/策略允许时）；已有 edge 也可按需 F→S 上传历史启用；代价是 hub 存储/隐私让渡与一定同步带宽；本地 Tuwunel 仍保留，运维轻量优势弱于原 S-thin，但换来完整兜底与双向切换。 |

### 4.3 双向切换与故障恢复状态机

| 转换 | 步骤 | 结果/保证 |
| --- | --- | --- |
| **F → S** | edge 在设置/组织策略允许下点击切换（需确认 S 会把房间明文副本交给 hub）→ 后台按每房间游标/事件 id 增量上传本地已有房间事件、消息与媒体元数据到 hub（可分批/限速/断点续传）→ hub 校验签名/完整性并返回覆盖摘要 → edge 校验收敛后进入 S 镜像持续同步 | 不换 MXID/server_name、不停本地 Tuwunel、不中断现有房间；切换期间仍可收发；未上传完成前保持 F 行为，失败回滚保持 F |
| **S 运行中** | edge 持续把新房间事件/消息/媒体元数据增量同步到 hub 镜像；本地 Tuwunel 同时正常保存完整数据；读历史/搜索可走 hub 缓存（需校验）或本地 | 本地始终完整；hub 镜像有滞后时以本地权威校正；镜像事件幂等去重、游标单调 |
| **S → F** | edge 在设置中切回 F（或 org 策略收紧/管理员触发）→ 立即停止向 hub 上传新镜像；本地 Tuwunel/数据不受影响；hub 侧镜像按组织保留策略保留只读或过期删除 | 即时完成、无身份变化、无数据丢失；可随时再 F→S 增量补齐 |
| **Hub 离线/故障（S 中）** | 控制面自动进入 `degraded` 并恢复全量 mesh；房间层自动回退到本地 Tuwunel/本地数据继续收发与读取（MXID 不变，无需新身份）；edge 记录镜像待同步游标/队列 | 房间消息通过本地 homeserver/现有联邦继续；控制面 mesh fallback；不出现“必须新建 Matrix ID 才能回 mesh” |
| **Hub 恢复（S 中）** | 控制面稳定窗口 + 对账后回 `primary`；房间层按本地每房间最后事件/游标与 hub 镜像摘要对比，只补传离线期间缺失的事件/媒体元数据，校验后恢复 S 实时镜像 | 无重复、无丢失；hub 镜像追平后恢复 S；不需要重新绑定账号或迁移房间 |
| **本地 Tuwunel/磁盘故障（S 中）** | 本地数据异常时可由本地备份/edge 离线备份恢复；hub 镜像作为 S 的可选加速恢复源（只读/校验后导入本机） | 常态下不以 hub 作为唯一数据源，避免 hub 单点 |

### 4.4 归属与决策链

| 决策 | 归属 | 说明 |
| --- | --- | --- |
| Hub 是否提供 S 镜像/缓存能力 | **hub 部署配置**（基础设施层） | hub 配置房间镜像存储/配额/保留策略/加密/搜索索引即具备 `modeS` 能力；配置 CA/relay/fed-gateway 具备 `modeF` 能力；hub 只声明能力，不替 edge 选模式 |
| 是否允许 S、默认模式 | **active org admin**（`org.hub.policy`） | `allowModeS`（S 会把房间明文副本交给 hub，默认由 admin 决定是否开放）、`newHostDefaultMode`（hub 有 S 能力时推荐默认 S，最终由 S/F 规模实测校准）、是否限制镜像容量/保留期 |
| 具体 edge 选 S 还是 F / 何时切换 | **该 edge 的 host admin/属主**（在组织策略允许范围内） | 所有 edge（包括已有 mesh edge）都可双向切换；不需要换 MXID；切换 S 前确认明文镜像与容量；紧急情况下可强制 `F/mesh-only`。org admin 可通过策略禁止 S 或设置新 edge 默认，但不静默改既有 edge 的本地数据 |
| 切换是否允许事后反悔 | **允许双向** | F↔S 均通过增量镜像游标切换，不改变 Matrix 身份；S 镜像可保留/删除；F 可随时重新打开 S（重新增量上传缺失历史） |

### 4.5 为什么“改 MXID 格式”不能解决原 S 的问题

- Matrix MXID 的 `@localpart:server_name` 中域名部分就是账号所属 homeserver 的 `server_name`；`server_name` 与 homeserver 的签名密钥、数据库和房间成员关系绑定，一个 `server_name` 同一时刻只能由一个 homeserver 权威服务。
- 改 localpart 格式、给 MXID 换前缀都不能让“hub 上的账号”和“edge 本地 Tuwunel 上的账号”成为同一个 Matrix 身份；原 S 若要回退本地必须换 MXID/重建房间或复制整个 Tuwunel DB+密钥并做单写者搬迁（Matrix/Tuwunel 不支持无脑双向实时复制）。
- 因此本设计不让账号所有权随 S/F 改动：**homeserver/身份永久锚定在 edge 本地，S/F 只是房间数据副本/托管策略**。这样双向切换、离线兜底、恢复后回 S 都不需要换 Matrix ID，也不存在“切回不来”。

### 4.6 与旧文档的关系

- 本节修订取代 `docs/design/matrix-hub.md` §5.3 中“模式 S 无本地 Tuwunel、MXID 归 hub、S 不可逆”作为默认模式的约束；旧的共享 HS 方式仅保留为可选 `S-thin`（全新轻节点，明确不可逆，不默认启用）。
- 控制面 auto-adopt、mesh 暂停/兜底、hub 邀请/权限等仍按本文件其余章节执行。

## 5. 权限、邀请确认与界面职责

### 5.1 权限矩阵

| 动作 | 允许角色 | 说明/审计 |
| --- | --- | --- |
| 启动/停止 hub、查看 hub 本机状态/队列 | hub 基础设施操作员（本机 hub admin token/loopback） | 不能借此加入组织；`hub_started` 等审计 |
| 创建/撤销 hub 加入邀请（edge 管理界面） | **active org admin** | 与邀请 member 同一模型：一次性链接/邀请码、短有效期、可撤销；明文只展示一次，不写日志/审计/localStorage；创建即授权，edge 自动签账本 |
| 在 hub 界面同意加入组织 | hub 本机运维（打开 hub UI，核对组织/指纹后点「同意加入」） | 只代表 hub 侧同意；不能替组织签名；因有 admin 邀请才进入此步；审计 `hub_org_joined` |
| 盖 admin 签名的 `org.hub.set`/`org.hub.policy` | 邀请方 edge（由 active org admin 的邀请触发，自动代签） | 非 admin、普通 host master 不可创建邀请；hub 不能自签；审计 `hub_invite_created`/`hub_registered` |
| 取消/退出自动接管、设置本机 `mesh-only` 紧急回退 | 本机 host admin；org admin 可设置组织级 autoAdopt 关闭 | 保留 mesh 可用；写审计 |
| 选择/切换 edge 的 S/F | 该 edge 的 host admin/属主在组织策略允许范围内选择并可双向切换；org admin 定 `allowModeS` 与 `newHostDefaultMode` | 所有 edge 本地始终保留 Tuwunel/MXID/数据；S 需确认房间明文镜像到 hub；F↔S 可逆、不换身份 |
| 设置组织 adoption 策略 / 默认模式 | active org admin | `org.hub.policy` 账本事件 + 审计 |
| 查看 hub 本机最小 ops 界面 | hub 本机管理员（admin token/loopback/受信内网） | 状态/接受组织邀请/附着 host/审计/备份/队列/relay/CA 状态；不暴露 Agent/房间/任务/执行 API |
| 查看/操作 edge 通信中枢设置页 | 本机 host admin（本机配置）；org admin（组织策略、邀请 hub、checkpoint） | 复用 `/api/hub/*` + 新增必要只读 API；脱敏 |

**邀请与同意是否必须**：必须。流程 = active org admin 在 edge 界面创建一次性 hub 邀请（像邀请 member，创建即授权，无需在 edge 手输 endpoint/配对码）→ 把邀请链接/码给 hub 运维 → hub 运维在 hub UI 核对组织/指纹并点「同意加入」→ hub 签名请求邀请方 edge → edge 验证邀请与 hub 身份后自动签 `org.hub.set`/`org.hub.policy` 入账并下发账本引导快照。没有“发现即信任/自动登记”。

### 5.2 谁有权邀请 hub 加入组织？

- 只有当前组织的 **active admin**（与 `org.hub.set` reducer 校验一致）可以登记/切换/退役 hub；hub 自身、普通 host master、普通成员均不能。
- 多管理员组织：沿用组织账本现有 admin 规则；若后续要求多签/阈值确认，作为 `org.hub.set` 的 admin 协同签名扩展单独定义，本设计不私自放宽/收紧现有签名模型。
- 操作入口在已有 edge/组织管理界面（或持有 admin 身份的机器 CLI），不需要在 hub 上登录组织账号。
- 邀请由 active org admin 创建，代表组织授权；hub 界面的「同意加入」只代表 hub 侧接受，不能替组织签名。邀请链接/码等同于成员邀请码的敏感级别，按一次性/短有效期/脱敏管理。

### 5.3 Hub 是否需要自己的前端界面？

推荐：**需要，但只是本地最小运维控制台，不是完整 Agent IM 产品界面**。

- **Hub 本地运维界面**（独立轻量页面，默认仅 loopback/受信管理网，hub admin token 鉴权）：
  - Hub 状态（hubId/orgId/epoch/hubHead、红线守卫、队列/限流、磁盘/日志）
  - 接受组织邀请页（粘贴邀请链接/码 → 展示组织/指纹/影响 → 一键「同意加入」）、加入组织结果/错误
  - 已附着 edge/presence、relay/fed-gateway/CA 能力状态（只读，不显示/不管理 CA 私钥）
  - 审计导出/备份状态、drain/retire 运维提示
  - 明确不提供：Agent、房间聊天、任务、成员管理、runtime/exec/workspace/peer API（红线不变）
- **Edge/组织界面**（现有产品 Web UI，纳入 R-HUB-UI-01）：
  - 「通信中枢」设置页：邀请 hub 加入组织（生成一次性邀请链接/码、查看已接受/待接受/撤销）、组织自动接管策略、S/F 默认策略与 allowModeS、checkpoint 创建、自动接管进度、每 edge 模式/状态、切主用/回退、失败/降级告警
  - 普通 host admin 看本机接入状态与紧急 mesh-only 开关；只有 org admin 能登记/改组织策略。
- Hub 本地控制台不保存组织 admin 凭据；组织操作始终在持有 admin 身份的 edge 上签名完成。

## 6. 需求实现落点（设计约束）

### 6.1 账本与策略
- 事件：
  - 复用 `org.hub.set` 登记 hub（registryEpoch 单调、active/draining/retired）。
  - 新增 `org.hub.policy`（admin 签名，不改 hubRegistryEpoch）：`{orgId, autoAdopt: boolean, adoptionPolicy: "safe-auto"|"manual", stableWindowMs, newHostDefaultMode: "S"|"F", allowModeS: boolean, updatedAt}`；hub 提供 S 镜像能力时 `newHostDefaultMode` 推荐默认 `S`（最终默认由 S/F 规模实测校准），无能力时为 F；reducer 存入 `state.hubPolicy` 并用 `publicOrgState` 暴露；非法值拒绝。
  - hub 加入过程本身不新增“hub 自签”事件；邀请创建、hub 同意、账本登记分别写审计。
- 需要确认升级闸门：`org.hub.policy` 是新事件类型，与 `org.hub.set` 一样，写入前所有 active edge 必须已支持该版本（旧节点会拒绝未知事件）；本设计默认随 R-HUB-AUTO-01 一起发布，旧账本无该事件时按默认 `autoAdopt=false/manual` 处理，不破坏未升级 org。

### 6.2 Hub 接口/状态
- 新增成员式邀请/加入流程：
  - Edge 管理面（现有产品 API）：active org admin 创建/撤销 hub 邀请 `POST/DELETE /api/orgs/:id/hub-invites`（等价产品 API 路径可实施时定稿）；返回一次性邀请链接/码（只展示一次），保存邀请 hash/过期/创建者；创建动作即授权，接受时由邀请方 edge 校验并自动以 admin 身份签账本。
  - Hub 管理面：`POST /api/hub/v1/join`（接受邀请并联系邀请方 edge，校验邀请后触发 bootstrap）；`POST /api/hub/v1/org/bootstrap`（接收并 `reduceOrg` 校验组织账本快照、确认 `org.hub.set` active 指向自身、保存缓存）；`POST /api/hub/v1/attach` 增加 `auth:"ledger"`（账本认证 attach，无需一次性邀请码）；hub 本地状态增加 `org` 账本缓存、邀请接受状态、策略缓存。
  - 邀请链接/码只包含 orgId/org 名/邀请方 edge endpoint/inviteId/secret/expiry；不含 admin 私钥/CA 私钥；hub 运维在 hub UI 核对组织/指纹后点击「同意加入」。
  - 房间镜像/双向 S/F 同步接口（实施规划）：edge 用签名请求增量上传/校验房间事件、消息与媒体元数据（如 `POST /api/hub/v1/rooms/mirror/upload` + 游标/摘要接口，或 hub 同步 stream 的 `room_mirror` 子流），hub 按 org/房间/游标幂等存储并支持摘要比对、配额/保留期与脱敏审计（审计不含消息正文）；切换/恢复只依赖本地权威数据与增量游标。
- 现有 push/pull/heartbeat/anchor/backup/audit 等继续复用；hub 本地状态增加 `org` 账本缓存、邀请接受状态、策略缓存。
- 审计/脱敏：所有新审计只含 id/计数/结果/错误码；邀请 secret、token、私钥、事件 payload 不写日志/审计/UI localStorage；邀请明文只在创建者 edge UI 展示一次，hub UI 接受时输入/打开后不落盘明文。

### 6.3 Edge 自动接管引擎
- 新增 `HubAutoAdopt` 状态机/组件（复用 `HubClient`）：
  - 监听本地 org ledger 变化；从 `org.hub.set` + `org.hub.policy` 解析 hub endpoint/公钥/指纹与策略，不依赖逐台手工 hub 环境变量；显式 `AGENT_IM_HUB_MODE=mesh-only` 保留为紧急禁用。
  - 账本认证 attach；初始 backlog 上传（按流分批 + 抖动 + 重试/背压）；shadow 对账；`safe-auto` 自动切 primary；失败不切并告警。
  - 与 `DecentralizedHost` mesh 同步循环联动：primary 健康时暂停全量 mesh 同步（只留轻量 head/锚点与降级探测），`degraded`/mesh 回退时恢复原 sync loop；恢复 primary 后再次暂停。
  - 持久化 `hub-link`/cursors/known-head/shadow 状态保留；自动接管相关审计 `hub_auto_attach`, `hub_auto_shadow`, `hub_auto_cutover`, `hub_auto_mesh_paused`, `hub_auto_mesh_resumed`。
- 组合/冲突规则：
  - 组织账本登记优先；显式本机 `mesh-only` > 自动接管；手动邀请码模式仍保留兼容（运维排障/灰度）。
  - edge 本地不存任何 hub 私钥；只存自己的身份密钥。

### 6.4 现有代码实施点（规划）
- `engine/src/decentralized/org-ledger.mjs`：`org.hub.policy` 事件类型/reducer/public state。
- `app/hub-server.mjs` / `app/hub-role.mjs`：hub 加入邀请接受（join 请求）、org bootstrap、ledger-auth attach、hub 最小 ops 静态页/API（或独立 `app/hub-ui` 静态文件，仍禁止非 hub API）。
- `app/hub-client.mjs` / `app/server.mjs`：自动接管 watcher、mesh 暂停/恢复、账本发现、backlog 上传、自动切 primary、UI API；新增 S/F 房间镜像同步器（读取本地 Tuwunel 房间事件/消息，增量上传 hub；F↔S 切换游标、hub 离线队列与恢复补传；不修改/不替换本地 Matrix 身份）。
- `web/src`：通信中枢设置页（R-HUB-UI-01：邀请 hub/状态/策略/模式/切换）+ hub 本地最小运维页（如独立静态页：接受邀请/状态/附着 host/审计/备份/relay/CA 状态）。
- `scripts/hub-loadtest.mjs`：扩展全栈规模实测。

## 7. 大型网络实测需求（R-HUB-SCALE-01）

后续节点数大量增加时必须实测，不只依赖合成小流量 demo。要求：

1. **规模梯度**：至少覆盖 50 / 200 / 500 edges（如环境允许扩展到 1000），含多级 hub（HQ→分支→小组）。**S/F 对比实验**：分别测全 S（本地 Tuwunel + hub 房间镜像/缓存）、全 F（无房间镜像，自有 Tuwunel 联邦）、混合 S/F（分组）在不同规模下的控制面延迟/吞吐、hub 房间镜像上行带宽/存储/索引/CPU/内存/队列、edge CPU/带宽/连接数、消息端到端延迟与失败恢复、运维复杂度与故障域；用实测数据决定默认模式（当前方向：有 S 能力时新 edge 默认 S，所有 edge 可双向切换）。
2. **真实组件**：真实 hub 进程 + 尽量真实 edge 进程/网络（含真实签名请求、事件积压、目录快照、任务事件、心跳、锚点）；可先用真实协议压测客户端模拟 N edge，再用真实 edge 进程抽检验证，报告明确区分。
3. **对比项**：
   - 现有全量 mesh 同步 vs 自动接管后 hub-primary（mesh 暂停），记录同步延迟 p50/p95/p99、每 edge 流量/连接数、CPU/内存、hub 队列深度、磁盘增长、错误/重试次数。
   - 自动接管收敛时间（N 台 edge 全部从发现到 primary）、惊群/背压表现。
   - 故障注入：hub kill/restart、网络分区、慢消费者、磁盘/队列满、锚点过期；验证 fallback mesh 恢复、无丢无重、恢复时间。
   - 房间消息（S：本地 Tuwunel + hub 镜像；F：本地 Tuwunel 直连/联邦）与媒体吞吐、镜像同步延迟/积压另列指标，不与控制面混算；注入 hub 离线再恢复，验证 S edge 仍用原 MXID/本地数据继续消息，恢复后增量补齐、不丢不重。
4. **报告与基线**：输出脱敏 JSON + Markdown 报告（脚本、参数、环境、结果、瓶颈与调优建议），回填 `docs/requirements.md`/`matrix-hub.md` §5.11 候选基线；未达标不得宣称对应规模。
5. **验收门槛（候选，待实测回填）**：控制面域内 p95 ≤ 2s、跨级 p95 ≤ 5s；单 branch hub 200 edges 无错误累积、队列可排空；断 hub 后 fallback 生效且恢复后无重复/丢失；内存/磁盘在预算内。

## 8. 安全与风险

| 风险 | 对策 |
| --- | --- |
| 伪 hub / 误加入 | 一次性 hub 邀请链接/码（admin 创建、短 TTL、单次、可撤销）+ hub UI 核对并点同意 + 邀请方 edge 验证 hub 公钥/TLS 指纹/签名挑战后签 `org.hub.set`；hub 不能自签 |
| 非 admin 擅自登记 | 只有 active org admin 能签 `org.hub.set`/`org.hub.policy`；审计 |
| 自动接管惊群/压垮 hub | edge jitter/指数退避、hub 限流/队列/背压；多级 hub/分批策略 |
| 自动切 primary 后 mesh 暂停导致风险 | 先对账全清才切；divergent/unsupported/签名错立即中止；保留 mesh head 锚点与探测；异常自动恢复全量 mesh；紧急 `mesh-only` 开关 |
| S 镜像开启导致房间明文副本到 hub | S 切换/新 edge 默认 S 前明确提示并二次确认；org 策略 `allowModeS` 控制；F 不镜像；镜像配额/保留期/删除策略；本地 Tuwunel 始终保留权威完整数据 |
| 邀请码/密钥泄漏 | hub 邀请短 TTL 单次、可撤销、明文只展示一次、不写日志/审计/localStorage；hub/edge 私钥不出本机；备份不含 CA 私钥 |
| S 模式房间明文镜像到 hub | UI 明确告知并二次确认；org 策略 `allowModeS` 控制；镜像配额/保留期/删除策略；审计不含正文；F 模式不镜像 |
| 镜像滞后/重复/恢复冲突 | 以本地 Tuwunel 为权威；矩阵事件不可变且带 event id/signature；按房间游标+摘要校验增量补传、幂等去重；hub 离线期间本地队列保留 |
| 多管理员组织授权争议 | 沿用现有 admin 规则，必要时单独评审多签；文档明确单 admin 签名边界 |
| 无 checkpoint 时自动接管 | 标 `hub_trust_bootstrap`/`hub_trust_degraded`、提示 admin 生成初始 checkpoint，不宣称完备性 |

## 9. 验收用例（建议测试编号）

- `T-HUB-AUTO-01`：edge admin 创建 hub 邀请（像成员邀请）；hub 界面展示组织/指纹并一键同意；邀请过期/重复/撤销/非 admin/hub 公钥不符/自签被拒；同意后自动签账本并引导账本；审计/secret 脱敏。
- `T-HUB-AUTO-02`：已有 2–3 edge mesh org → admin 登记 hub → 所有 edge 自动发现、账本认证 attach、backlog 上传、对账收敛、自动切 primary（safe-auto）。
- `T-HUB-AUTO-03`：切 primary 后全量 mesh 同步暂停（无全量 mesh 流量/连接），只保留兜底/锚点；kill hub → 自动恢复 mesh 且无丢无重；重启 hub → 自动恢复 primary 并再次暂停 mesh。
- `T-HUB-AUTO-04`：模式 S/F 规则：所有 edge 永久保留本地 Tuwunel/server_name/MXID/数据；新 edge 在 hub 有 S 镜像能力 + `allowModeS` 时默认 S、否则 F；F→S 增量镜像可断点重试、S→F 即时可逆；切换不换 MXID/不删本地数据；策略/默认值变更写账本并审计。
- `T-HUB-MODE-01`：S/F 完备双向与故障恢复：S edge 在 hub 离线期间仍用原 MXID/本地 Tuwunel 正常收发/读取并自动 mesh fallback；hub 恢复后按游标/摘要补传镜像、无重复/丢失并回 S；F→S→F→S 往返不换身份/不重建房间；hub 镜像配额满/滞后时降级不破坏本地数据；镜像数据/审计脱敏与明文同意提示。
- `T-HUB-AUTO-05`：hub 本地最小运维页与 edge 通信中枢设置页（R-HUB-UI-01）功能/权限/脱敏/双语。
- `T-HUB-AUTO-06`：divergent_payload/unsupported/签名失败时中止自动接管并告警；无 checkpoint 时标 `hub_trust_bootstrap`。
- `T-HUB-SCALE-01`：50/200/500 edges 实测报告（mesh vs hub-primary 对比、恢复、资源/延迟/队列），脱敏归档。

## 10. 待 admin 确认的开放项（含推荐默认）

| # | 问题 | 推荐默认 |
| --- | --- | --- |
| 1 | 登记 hub 后默认是否自动接管全组织？ | **是**（`autoAdopt=true`，UI 可取消勾选改为手动）；符合“启动 hub 加入组织即自动成网”的目标 |
| 2 | 自动切 primary 的门槛？ | `safe-auto`：连续 2 次对账全清或 clean ≥10s，无 divergent/unsupported，head 链/签名通过；**不等待 24h**；不一致则中止并告警 |
| 3 | 无 anchor checkpoint 时是否允许自动切？ | 允许，但标 `hub_trust_bootstrap`/`hub_trust_degraded`，UI 提醒 admin 生成初始 `hub.checkpoint`；不宣称完备性 |
| 4 | S/F 语义与现有 edge？ | **修订（2026-12-23）**：所有 edge 本地永久保留 Tuwunel/server_name/MXID/完整数据，可 F↔S 双向切换；S = 本地数据仍权威 + hub 保存房间镜像/缓存/索引（hub 可见明文，可逆）；F = 房间数据只在本地/联邦、hub 仅控制面；新 edge 默认 S（hub 有镜像能力且策略允许），无能力则 F；最终默认由 S/F 规模实测校准 |
| 5 | 谁邀请 hub 加入组织？ | 只有 **active org admin** 在 edge 管理界面创建一次性 hub 邀请（像邀请 member）；hub 运维在 hub 界面核对并点「同意加入」；hub 不能自签 |
| 6 | 是否必须确认？ | **必须**：admin 创建邀请即授权（不需要 admin 第二次确认），hub 运维必须在 hub 界面核对组织/指纹后一键同意；无需在 edge 手输 endpoint/配对码 |
| 7 | hub 是否需要自己的前端？ | 需要**本地最小运维控制台**（接受组织邀请、状态/附着 host/队列/审计/备份/relay/CA 状态），不提供完整 Agent IM 界面；组织级配置/邀请在现有 edge UI 的「通信中枢」页 |
| 8 | 新 edge 默认模式？ | hub 具备可逆 S 房间镜像能力且 `allowModeS=true` 时默认 **S**（本地 Tuwunel 仍保留）；否则 F；最终默认由 R-HUB-SCALE-01 的 S/F 实测对比决定并可策略调整 |
| 9 | 多管理员组织登记是否需要多签？ | 先沿用现有 admin 规则（单 active admin 可签）；若要求阈值多签，另立安全设计 |
| 10 | 多级/分批自动接管？ | 先默认全组织自动接管到根/最近 active hub；规模较大时支持按 scope/批次策略与多级 hub 树 |
| 11 | 大节点数实测规模目标？ | 至少 50/200/500 edges，目标 1000（环境允许），按 §7 输出报告并回填基线；包含全 S（hub 镜像）/全 F/混合 S/F 的表现对比，用数据决定默认模式 |

## 11. 参考
- `docs/design/matrix-hub.md` §5.5/§5.6/§6/§7
- `docs/design/matrix-hub-refinement.md` §1.7/§1.8/§2.3/§3.2
- `docs/hub-mode-selection.md`
- `docs/requirements.md` §13（R-HUB-01、R-HUB-UI-01、R-HUB-AUTO-01、R-HUB-SCALE-01）
