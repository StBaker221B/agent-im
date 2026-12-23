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
5. **模式 S/F、权限、配对确认、界面**有明确归属与操作流程，不靠隐式约定。

硬边界（沿用 ADR-023/ADR-026）：
- hub 只承载通信（中继/缓存/队列/目录聚合/锚点/审计），永不创建 Agent、runtime、turn、workspace、peer/exec/toolGate。
- hub 不持有 admin/root/委托 CA 私钥，不能自签组织账本事件，不能自行“加入”组织。
- 组织账本的最终真相仍由 admin 签名事件与 edge 本地 `reduceOrg` 校验；hub 是准权威缓存。
- 模式 S 的共享 homeserver 明文让渡与不可逆边界不变。

## 2. 现状差距（实现前事实）

| 能力 | 当前实现（2026-12-23） | 与目标差距 |
| --- | --- | --- |
| hub 加入组织 | 需要人工在账本写入 `org.hub.set`，边缘需人工配置 endpoint/邀请码并 attach | 缺少配对、自动发现、admin 一键登记 hub 并下发账本快照 |
| edge 接入 | `AGENT_IM_HUB_URL` + 一次性邀请码 + 手动 `attach`；`HubClient` shadow→primary 需显式 `cutover` | 缺少基于账本的自动发现、免邀请码的账本认证 attach、自动对账与自动切主用 |
| mesh 负载 | hub primary 时原 mesh 全量同步仍在运行 | 未实现 mesh 暂停/降频为兜底与锚点，当前是双通道 |
| 模式 S/F | 由 edge 的 `AGENT_IM_HUB_ATTACH_MODE`/配置决定；hub 只声明 capability | 缺少默认策略、已有 edge 不可切 S 的自动保护、界面选择与提示 |
| 配对与确认 | 无配对码/指纹确认流程 | 需要一次性配对码 + 指纹确认 + 显式 admin 确认，防伪 hub/误加入 |
| 界面 | 仅 `/api/hub/*` 管理 API 与临时演示页；R-HUB-UI-01 已登记未实现 | 需要 edge/组织管理界面 + hub 本地最小运维界面 |
| 规模实测 | 仅合成 `hub-loadtest.mjs`（若干 edge 小规模） | 需要真实节点数量级、真实进程/网络、mesh 开/关对比与故障恢复实测 |

## 3. 端到端目标流程

### 3.1 启动 hub（基础设施操作）
- 运维在独立主机/数据目录启动 `AGENT_IM_ROLE=hub`，配置 `AGENT_IM_HUB_ID`、org 目标（可暂时未知，加入时从账本确认）、endpoint、TLS 证书/指纹、可选共享 homeserver（模式 S 能力）、可选 SNI relay。
- hub 启动后保持隔离，**不会自动加入任何组织**；它生成一次性配对码（默认有效期 10 分钟、单次使用、限速尝试），在 hub 本地控制台/ops 界面和启动日志中显示：
  - `endpoint`
  - `hubId` / 公钥指纹
  - `pairing code`（仅显示在 hub 本机操作台，不写入 hub 审计/日志；日志只写“pairing started/expired”）
  - 能力摘要：是否支持模式 S（是否配置共享 homeserver 及 server_name）、模式 F（CA/relay/fed-gateway 状态）
- hub 仍禁止任何非 hub API；配对接口也属于 hub 管理面。

### 3.2 管理员配对并把 hub 加入组织（现有 edge 管理界面/CLI）
执行人：**该组织的 active admin**（在持有 admin/master 身份的 edge 上操作）。

1. Admin 在现有 edge 的「通信中枢 / 组织网络」界面输入 `hub endpoint` + `配对码`（或粘贴 hub 生成的 join bundle；bundle 只含 endpoint/hubId/公钥指纹/配对码过期时间，不含任何私钥）。
2. Edge 连接 hub：先校验 TLS 证书/指纹；调用配对挑战（hub 用 `hubId` 对应私钥签名 edge 给出的随机 nonce，证明持有 hub 私钥；同时校验配对码哈希，配对码本身不出现在 URL 日志）。
3. Edge 展示**显式确认对话框**：hubId、公钥指纹、endpoint、TLS 指纹、hub 能力（S/F 支持、是否已配置共享 HS）、登记后影响（该组织将自动切换为以该 hub 为中枢的组网、所有 active edge 自动接入）。
4. Admin 确认后，admin edge 本地签名并写入组织账本：
   - `org.hub.set`（registryEpoch +1）：登记 hubId、公钥、endpoint、TLS 指纹、`matrixServerName`（若为模式 S）、`status=active`、scope/parent（多级时）等，启用 autoAdopt（可由 admin 取消勾选改为手动模式）。
   - `org.hub.policy`（新增 admin 签名事件，见 §6）：`autoAdopt=true`、`adoptionPolicy=safe-auto`、`newHostDefaultMode`、`allowModeS` 等策略；若沿用现有字段也可合并，推荐独立事件避免每次改策略都要 bump hub registry epoch。
5. Admin edge 通过签名请求向 hub 发送**组织引导快照**（`POST /api/hub/v1/org/bootstrap`）：包含组织账本事件（admin 签名、hub 可本地 `reduceOrg` 验签）与当前 hubHead/策略；hub 校验：
   - 组织账本 genesis/admin 签名与 `org.hub.set` 有效
   - `org.hub.set` 中登记的 hubId/公钥与本 hub 身份一致、status active
   - 写入 hub 本地组织缓存并返回确认与 hub 当前 head。
6. 若 hub 侧校验失败/配对码错误/指纹不符/非 admin 操作：拒绝并写审计；账本不变，不触发自动切换。
7. 登记成功后 hub 审计 `hub_org_joined`（仅 id/时间/结果，不含配对码/私钥）；edge 审计 `hub_paired`、`hub_registered`。

**确认是否必须**：是。即使配对码正确，也必须由 admin 在界面上显式确认；不允许扫描发现后自动把 hub 加入组织。hub 不能自行把自己写入任何组织账本。

**重启/重入**：
- 同一 hubId/公钥/epoch 且账本中该 hub 仍 active：hub 重启后 edge 依据账本直接重连，无需重复配对/登记。
- hub 公钥变化、更换部署、要从 retired 重新启用或 epoch+1 切换：必须重新配对并由 admin 确认新的 `org.hub.set`。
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
   - 控制面（账本/目录/任务/presence）只走 hub push/pull；房间消息仍按各 edge 选定模式（S 走 hub 共享 HS；F 走自有 Tuwunel 联邦/中继）。
   - 当 hub 连续失败达阈值、锚点过期超阈值、`hub_quarantine`、`host_not_active`、`hub_epoch_stale` 等：立即恢复原全量 mesh 同步并切 `degraded`（已有逻辑扩展为 resume mesh loop）；mesh 补齐后不丢不重。
   - hub 恢复且稳定窗口 + 对账通过后自动回到 `primary`，再次暂停全量 mesh；防抖（现有稳定窗口/频次告警）沿用。
7. **多级与分批**：
   - 多级 hub 由 admin 按现有 `org.hub.set` 注册（子 hub parent 指向父）；edge 按 §3.3.2 选择最近 active hub。
   - 超大规模时可选择按 scope/批次滚动自动接管（策略字段或 admin 分批启用），但默认目标是一次登记全组织自动收敛。

## 4. 模式 S / F 的选择归属

这是两层不同决策，**不能混成一个 hub 全局开关**：

| 决策 | 归属 | 说明 |
| --- | --- | --- |
| hub 支持哪些接入模式 | **hub 部署配置**（基础设施层） | hub 配置共享 homeserver/server_name 就具备 `modeS` 能力；部署 CA/relay/fed-gateway 就具备 `modeF` 能力；`info`/attach 返回 capability；hub 不替 edge 选模式 |
| 既有 edge 的 Matrix 接入模式 | **edge 本地身份事实** | 已运行自有 Tuwunel/非 localhost `server_name` 的 host **只能 F**（`server_name`/MXID 不可变，不能原地切 S）；控制面自动经 hub，房间消息继续走 F 联邦；系统自动锁定为 F 并在 UI 解释原因 |
| 新 edge/无既有 Matrix 身份的模式 | **edge 创建/加入时的选择或组织默认策略** | 只有 hub 声明 modeS 且组织策略 `allowModeS` 时才可选 S；否则只能 F。可在新机 Web Setup/edge 设置里选择 S/F；组织 admin 可在组织网络策略设置 `newHostDefaultMode`（推荐默认 F，准备好共享 HS 后 admin 再改 S 或逐台选择） |
| 谁可以修改策略 | active org admin | 修改 `org.hub.policy` 的 `allowModeS`/`newHostDefaultMode` 需要 admin 签名并写账本；普通 edge 操作员只能看本机模式说明 |
| 模式能否事后切换 | 不能原地切换 | S 使用 hub 的 MXID/server_name，不能原地迁回自有 homeserver；F 保留自有 server_name，不能原地被 hub 接管账号。需要迁移时必须新建身份/重建房间，按迁移流程执行 |

推荐结论：
- **S/F 是 edge 属性 + 组织默认策略，不是 hub 全局模式**；hub 只声明自己有没有对应能力。
- **已有 mesh edge 自动接管控制面时，Matrix 模式自动保持/锁定 F**；不会因为 hub 加入就改变现有 server_name/MXID。
- 新 edge 默认 F；admin 在 hub 提供共享 HS 且策略放开后，可为新 edge 选择 S。
- 自动接管始终先接管**控制面**（账本/目录/任务/presence）；模式 S 再把房间消息切到共享 HS，模式 F 房间消息仍由自有 HS 联邦。

## 5. 权限、配对确认与界面职责

### 5.1 权限矩阵

| 动作 | 允许角色 | 说明/审计 |
| --- | --- | --- |
| 启动/停止 hub、查看 hub 本机状态/队列 | hub 基础设施操作员（本机 hub admin token/loopback） | 不能借此加入组织；`hub_started` 等审计 |
| 生成/查看 hub 配对码 | hub 基础设施操作员（hub 本机） | 一次性、短有效期、尝试限速；审计不含配对码明文 |
| 发起配对、确认加入组织、签 `org.hub.set`/`org.hub.policy` | **active org admin**（持有组织 admin/master 身份的 edge 上，或经 admin 协同签名流程） | 非 admin、普通 host master 不可登记 hub；hub 不能自签；审计 `hub_join_requested`/`hub_org_joined`/`hub_registered` |
| 取消/退出自动接管、设置本机 `mesh-only` 紧急回退 | 本机 host admin；org admin 可设置组织级 autoAdopt 关闭 | 保留 mesh 可用；写审计 |
| 选择新 edge 的 S/F | 创建/加入该 edge 的 host admin + 组织策略约束；org admin 可设默认/是否允许 S | 已有 edge 强制 F；S 不可逆需明确提示确认 |
| 设置组织 adoption 策略 / 默认模式 | active org admin | `org.hub.policy` 账本事件 + 审计 |
| 查看 hub 本机最小 ops 界面 | hub 本机管理员（admin token/loopback/受信内网） | 只读状态/配对/审计/备份/队列；不暴露 Agent/房间/任务/执行 API |
| 查看/操作 edge 通信中枢设置页 | 本机 host admin（本机配置）；org admin（组织策略、登记/配对、checkpoint） | 复用 `/api/hub/*` + 新增必要只读 API；脱敏 |

**配对确认是否必须**：必须。流程 = hub 本机生成一次性配对码 → admin 在 edge 界面输入 endpoint + 码 → 验证 TLS/公钥挑战 → admin 显式确认（展示指纹/影响）→ admin 签名入账。没有“发现即信任/自动登记”。

### 5.2 谁有权邀请 hub 加入组织？

- 只有当前组织的 **active admin**（与 `org.hub.set` reducer 校验一致）可以登记/切换/退役 hub；hub 自身、普通 host master、普通成员均不能。
- 多管理员组织：沿用组织账本现有 admin 规则；若后续要求多签/阈值确认，作为 `org.hub.set` 的 admin 协同签名扩展单独定义，本设计不私自放宽/收紧现有签名模型。
- 操作入口在已有 edge/组织管理界面（或持有 admin 身份的机器 CLI），不需要在 hub 上登录组织账号。
- 配对码由 hub 本机运维提供，仅证明“连接的是哪台 hub/持有 hub 私钥”，不赋予加入组织的权限；真正的授权是 admin 签名。

### 5.3 Hub 是否需要自己的前端界面？

推荐：**需要，但只是本地最小运维控制台，不是完整 Agent IM 产品界面**。

- **Hub 本地运维界面**（独立轻量页面，默认仅 loopback/受信管理网，hub admin token 鉴权）：
  - Hub 状态（hubId/orgId/epoch/hubHead、红线守卫、队列/限流、磁盘/日志）
  - 配对码生成/过期显示（或启动时一次性展示）、加入组织结果
  - 已附着 edge/presence、relay/fed-gateway/CA 能力状态（只读，不显示/不管理 CA 私钥）
  - 审计导出/备份状态、drain/retire 运维提示
  - 明确不提供：Agent、房间聊天、任务、成员管理、runtime/exec/workspace/peer API（红线不变）
- **Edge/组织界面**（现有产品 Web UI，纳入 R-HUB-UI-01）：
  - 「通信中枢」设置页：配对/加入组织、组织自动接管策略、S/F 默认策略、checkpoint 创建、自动接管进度、每 edge 模式/状态、切主用/回退、失败/降级告警
  - 普通 host admin 看本机接入状态与紧急 mesh-only 开关；只有 org admin 能登记/改组织策略。
- Hub 本地控制台不保存组织 admin 凭据；组织操作始终在持有 admin 身份的 edge 上签名完成。

## 6. 需求实现落点（设计约束）

### 6.1 账本与策略
- 事件：
  - 复用 `org.hub.set` 登记 hub（registryEpoch 单调、active/draining/retired）。
  - 新增 `org.hub.policy`（admin 签名，不改 hubRegistryEpoch）：`{orgId, autoAdopt: boolean, adoptionPolicy: "safe-auto"|"manual", stableWindowMs, newHostDefaultMode: "F"|"S", allowModeS: boolean, updatedAt}`；reducer 存入 `state.hubPolicy` 并用 `publicOrgState` 暴露；非法值拒绝。
  - hub 加入过程本身不新增“hub 自签”事件；配对成功与账本登记分别写审计。
- 需要确认升级闸门：`org.hub.policy` 是新事件类型，与 `org.hub.set` 一样，写入前所有 active edge 必须已支持该版本（旧节点会拒绝未知事件）；本设计默认随 R-HUB-AUTO-01 一起发布，旧账本无该事件时按默认 `autoAdopt=false/manual` 处理，不破坏未升级 org。

### 6.2 Hub 接口/状态
- 新增 hub 管理面：
  - `POST /api/hub/v1/pairing`（hub 本机 admin）：生成/刷新一次性 pairing code（hash 存内存/状态，不含明文日志，短 TTL，单次消费，尝试限速）。
  - `POST /api/hub/v1/pairing/challenge` / `verify`：证明 hub 私钥 + pairing code；返回 hub 公开信息（无敏感数据）。
  - `POST /api/hub/v1/org/bootstrap`（admin host 签名）：提交组织账本事件快照 + 可选策略/checkpoint；hub 本地 `reduceOrg` 验签并确认 `org.hub.set` active 指向自身后保存组织缓存、写 `hub_org_joined` 审计。
  - `POST /api/hub/v1/attach` 增加 `auth:"ledger"`：hub 以缓存组织账本中该 host active 公钥验签，无需邀请码；仍校验 orgId/hubId/epoch/serverName/nonce/限流；移除 host 拒绝。
  - 现有 push/pull/heartbeat/anchor/backup/audit 等继续复用；hub 本地状态增加 `org` 账本缓存、配对状态、策略缓存。
- 审计/脱敏：所有新审计只含 id/计数/结果/错误码；pairing code、token、私钥、事件 payload 不写日志/审计/UI localStorage；hub 启动日志不打印 pairing code（只在 hub 本机受保护控制台/交互式一次性输出显示）。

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
- `app/hub-server.mjs` / `app/hub-role.mjs`：pairing、org bootstrap、ledger-auth attach、hub 最小 ops 静态页/API（或独立 `app/hub-ui` 静态文件，仍禁止非 hub API）。
- `app/hub-client.mjs` / `app/server.mjs`：自动接管 watcher、mesh 暂停/恢复、账本发现、backlog 上传、自动切 primary、UI API。
- `web/src`：通信中枢设置页（R-HUB-UI-01）+ hub 本地最小运维页（如独立静态页）。
- `scripts/hub-loadtest.mjs`：扩展全栈规模实测。

## 7. 大型网络实测需求（R-HUB-SCALE-01）

后续节点数大量增加时必须实测，不只依赖合成小流量 demo。要求：

1. **规模梯度**：至少覆盖 50 / 200 / 500 edges（如环境允许扩展到 1000），含多级 hub（HQ→分支→小组）与混合 S/F（若能力允许）或至少 F 控制面 + 模式 S 独立验证。
2. **真实组件**：真实 hub 进程 + 尽量真实 edge 进程/网络（含真实签名请求、事件积压、目录快照、任务事件、心跳、锚点）；可先用真实协议压测客户端模拟 N edge，再用真实 edge 进程抽检验证，报告明确区分。
3. **对比项**：
   - 现有全量 mesh 同步 vs 自动接管后 hub-primary（mesh 暂停），记录同步延迟 p50/p95/p99、每 edge 流量/连接数、CPU/内存、hub 队列深度、磁盘增长、错误/重试次数。
   - 自动接管收敛时间（N 台 edge 全部从发现到 primary）、惊群/背压表现。
   - 故障注入：hub kill/restart、网络分区、慢消费者、磁盘/队列满、锚点过期；验证 fallback mesh 恢复、无丢无重、恢复时间。
   - 房间消息（模式 S 共享 HS / 模式 F 联邦）与媒体吞吐另列指标，不与控制面混算。
4. **报告与基线**：输出脱敏 JSON + Markdown 报告（脚本、参数、环境、结果、瓶颈与调优建议），回填 `docs/requirements.md`/`matrix-hub.md` §5.11 候选基线；未达标不得宣称对应规模。
5. **验收门槛（候选，待实测回填）**：控制面域内 p95 ≤ 2s、跨级 p95 ≤ 5s；单 branch hub 200 edges 无错误累积、队列可排空；断 hub 后 fallback 生效且恢复后无重复/丢失；内存/磁盘在预算内。

## 8. 安全与风险

| 风险 | 对策 |
| --- | --- |
| 伪 hub / MITM 诱导加入 | TLS 指纹钉定 + 公钥挑战 + 一次性配对码 + admin 显式确认 + 账本 `org.hub.set` 自验签；hub 不能自签 |
| 非 admin 擅自登记 | 只有 active org admin 能签 `org.hub.set`/`org.hub.policy`；审计 |
| 自动接管惊群/压垮 hub | edge jitter/指数退避、hub 限流/队列/背压；多级 hub/分批策略 |
| 自动切 primary 后 mesh 暂停导致风险 | 先对账全清才切；divergent/unsupported/签名错立即中止；保留 mesh head 锚点与探测；异常自动恢复全量 mesh；紧急 `mesh-only` 开关 |
| 已有 edge 误切 S 不可逆 | 已有 server_name/Tuwunel 的 edge 强制 F 并在 UI 解释；S 仅新身份选择并需二次确认；策略不可静默 |
| 配对码/密钥泄漏 | 配对码短 TTL 单次、只显示 hub 本机、不写日志/审计/localStorage；hub/edge 私钥不出本机；备份不含 CA 私钥 |
| 多管理员组织授权争议 | 沿用现有 admin 规则，必要时单独评审多签；文档明确单 admin 签名边界 |
| 无 checkpoint 时自动接管 | 标 `hub_trust_bootstrap`/`hub_trust_degraded`、提示 admin 生成初始 checkpoint，不宣称完备性 |

## 9. 验收用例（建议测试编号）

- `T-HUB-AUTO-01`：hub 启动生成配对码；错误码/过期/重放拒绝；非 admin 不能登记；hub 自签被拒；确认对话框/审计脱敏。
- `T-HUB-AUTO-02`：已有 2–3 edge mesh org → admin 登记 hub → 所有 edge 自动发现、账本认证 attach、backlog 上传、对账收敛、自动切 primary（safe-auto）。
- `T-HUB-AUTO-03`：切 primary 后全量 mesh 同步暂停（无全量 mesh 流量/连接），只保留兜底/锚点；kill hub → 自动恢复 mesh 且无丢无重；重启 hub → 自动恢复 primary 并再次暂停 mesh。
- `T-HUB-AUTO-04`：模式 S/F 规则：已有 edge 强制 F；新 edge 仅 hub modeS 能力 + `allowModeS` 时可选 S；非法/不可逆切换被拒；策略变更写账本并审计。
- `T-HUB-AUTO-05`：hub 本地最小运维页与 edge 通信中枢设置页（R-HUB-UI-01）功能/权限/脱敏/双语。
- `T-HUB-AUTO-06`：divergent_payload/unsupported/签名失败时中止自动接管并告警；无 checkpoint 时标 `hub_trust_bootstrap`。
- `T-HUB-SCALE-01`：50/200/500 edges 实测报告（mesh vs hub-primary 对比、恢复、资源/延迟/队列），脱敏归档。

## 10. 待 admin 确认的开放项（含推荐默认）

| # | 问题 | 推荐默认 |
| --- | --- | --- |
| 1 | 登记 hub 后默认是否自动接管全组织？ | **是**（`autoAdopt=true`，UI 可取消勾选改为手动）；符合“启动 hub 加入组织即自动成网”的目标 |
| 2 | 自动切 primary 的门槛？ | `safe-auto`：连续 2 次对账全清或 clean ≥10s，无 divergent/unsupported，head 链/签名通过；**不等待 24h**；不一致则中止并告警 |
| 3 | 无 anchor checkpoint 时是否允许自动切？ | 允许，但标 `hub_trust_bootstrap`/`hub_trust_degraded`，UI 提醒 admin 生成初始 `hub.checkpoint`；不宣称完备性 |
| 4 | 现有 mesh edge 的 S/F？ | 既有 server_name/自有 Tuwunel 的 edge **强制 F**（不能原地切 S）；控制面自动走 hub；新 edge 默认 F，hub 具备 shared HS 且 `allowModeS=true` 时才可选 S |
| 5 | 谁邀请 hub 加入组织？ | 只有 **active org admin**；hub 本机配对码只是证明 hub 身份，不赋予授权 |
| 6 | 是否必须配对确认？ | **必须**：一次性配对码 + TLS/公钥挑战 + admin 界面显式确认（展示指纹/影响）后再签账本 |
| 7 | hub 是否需要自己的前端？ | 需要**本地最小运维控制台**（状态/配对/附着 host/队列/审计/备份/relay/CA 状态），不提供完整 Agent IM 界面；组织级配置在现有 edge UI 的「通信中枢」页 |
| 8 | 新 edge 默认模式？ | 默认 F；admin 准备好 hub 共享 homeserver 后可在策略中改为默认 S（或逐台选择） |
| 9 | 多管理员组织登记是否需要多签？ | 先沿用现有 admin 规则（单 active admin 可签）；若要求阈值多签，另立安全设计 |
| 10 | 多级/分批自动接管？ | 先默认全组织自动接管到根/最近 active hub；规模较大时支持按 scope/批次策略与多级 hub 树 |
| 11 | 大节点数实测规模目标？ | 至少 50/200/500 edges，目标 1000（环境允许），按 §7 输出报告并回填基线 |

## 11. 参考
- `docs/design/matrix-hub.md` §5.5/§5.6/§6/§7
- `docs/design/matrix-hub-refinement.md` §1.7/§1.8/§2.3/§3.2
- `docs/hub-mode-selection.md`
- `docs/requirements.md` §13（R-HUB-01、R-HUB-UI-01、R-HUB-AUTO-01、R-HUB-SCALE-01）
