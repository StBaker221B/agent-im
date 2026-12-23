# Matrix 通信中枢模式选择与完整实现说明（R-HUB-01）

本文是 `docs/design/matrix-hub.md` 与 `docs/design/matrix-hub-refinement.md` 的配套运维/模式选择说明。R-HUB-01（hub 角色、签名中继、准权威快照、锚点、CA/证书、模式 F 中继与联邦网关、多级树形中枢、备份恢复、压测脚本、边缘接入）已完整实现并通过自动化测试；未设置 `AGENT_IM_ROLE` 的自组网节点行为保持不变。

## 1. 角色与默认兼容

`AGENT_IM_ROLE` 取值为 `mesh | edge | hub`，未设置或为空时默认为 `mesh`。非法值在启动时 fail-fast。

| 角色 | 启动内容 | 边界 |
| --- | --- | --- |
| `mesh`（默认） | 现有控制面 + gateway/runtime/workspace + 本地 Tuwunel | 行为与既有版本一致，无 hub 行为 |
| `edge` | 现有控制面 + 本地执行；通过 `HubClient` 接入 hub 控制面（shadow/primary/degraded/mesh-only），保留本地 mesh fallback 与模式 S/F 房间路径 | 本机 Agent 执行，不充当中枢 |
| `hub` | 独立通信进程：控制面中继/目录缓存/任务事件/presence/审计/可选 SNI L4 中继与 CA 辅助；可选共享 Tuwunel（模式 S） | 不创建 Store、gateway host、runtime、turn、workspace、peer/exec 或 toolGate；所有非 hub API 返回 403 `hub_role_forbidden` + `hub_redline_denied` 审计 |

**红线**：hub 永不进入 `hosts` 或执行位置候选；执行 RPC（`/api/net/exec/turn`）只由 host 直连，不经 hub。hub 进程不持有 admin/root CA/委托 CA/issuer 私钥，不签发或改写组织账本事件。

## 2. 模式选择

| 场景 | 推荐 | 原因 |
| --- | --- | --- |
| 小团队/单主机/无跨分支需求 | `mesh`（默认） | 零迁移，行为不变 |
| 普通分支/员工机，接受 hub 可见房间明文 | 模式 S：`hub` + `edge` 共享 hub homeserver | 边缘最轻；共享 HS 数据库含房间明文与 Matrix token，需明确让渡给受信中枢 |
| 高敏感分支、保留自有 `server_name`、hub 断连仍可本地联邦 | 模式 F：`edge` 自有 Tuwunel + 委托 CA/SNI L4 relay/本地分流 TLS 网关 | 机密性与主权在边缘；委托 CA 私钥由独立 issuer 进程/目录持有 |
| 总部 → 分支 → 小组 | 多级 hub 树（最多 3 级 hub + edge，每 hub 单父） | 父子 hub 自动上行汇聚/下行扇出、防环、按游标补齐 |
| 现有部署 | 不设 `AGENT_IM_ROLE` | 不自动改变现有节点 |

**保密边界**：v1 无 E2EE。模式 S 将分支房间机密性委托给 hub homeserver；模式 F 仅委托元数据/控制面，叶子证书 90 天、按账本指纹钉定。未部署 `agentim-fed-gateway` 时模式 F 只具备 CA + `nameConstraints` 信任，不宣称按主机钉定。

## 3. Hub 配置（`AGENT_IM_ROLE=hub`）

- `AGENT_IM_HUB_ID`：hub 逻辑 ID（默认使用持久化 `hub-<hash>` 密钥身份）
- `AGENT_IM_ORG_ID`：单组织 id（默认 `default`，hub 只服务一个组织）
- `AGENT_IM_HUB_EPOCH`：正整数（默认 1）；请求 epoch/hubId 不匹配返回 403 `hub_epoch_stale`
- `AGENT_IM_HUB_ENDPOINT` / `AGENT_IM_HUB_LISTEN`：公告 endpoint 与监听地址
- `AGENT_IM_HUB_SERVER_NAME`：hub server_name（默认 `hub.local`）
- `AGENT_IM_HUB_HOMESERVER`：可选共享 homeserver（模式 S）；未配置时 attach 模式 S 返回 `mode_s_unavailable`
- `AGENT_IM_HUB_CERT_FINGERPRINT`：公告 TLS 证书指纹（SHA-256，小写去冒号）
- `AGENT_IM_HUB_ADMIN_TOKEN`：管理面 Bearer token（invite/remove/backup/audit）；未设置时仅 `AGENT_IM_AUTH=disabled` 的隔离实例可管理
- `AGENT_IM_HUB_MAX_EVENTS`：有界日志/队列上限（默认 10000）
- `AGENT_IM_HUB_RATE_PER_MINUTE`：每 host 每分钟请求配额（默认 600；429 + Retry-After）
- `AGENT_IM_HUB_PRESENCE_TTL_MS`：presence 在线 TTL（默认 30000）
- `AGENT_IM_HUB_DIRECTORY_STALE_MS`：目录缓存 stale 阈值（默认 30 分钟）
- `AGENT_IM_HUB_ANCHOR_MODE`：`checkpoint|mesh|both|none`（默认 `both`）
- `AGENT_IM_HUB_ANCHOR_STALE_AFTER_MS` / `AGENT_IM_HUB_ANCHOR_DEGRADE_AFTER_MS`：锚点过期告警/自动降级阈值
- `AGENT_IM_HUB_CHECKPOINT_MAX_AGE_MS` / `AGENT_IM_HUB_HEAD_GOSSIP_MAX_AGE_MS`：checkpoint 与 mesh head 交换周期策略
- 多级：`AGENT_IM_HUB_PARENT`、`AGENT_IM_HUB_PARENT_ID`、`AGENT_IM_HUB_PARENT_PUBLIC_KEY`、`AGENT_IM_HUB_ATTACH_INVITE_ID`、`AGENT_IM_HUB_ATTACH_INVITE_CODE`、`AGENT_IM_HUB_PARENT_SYNC_MS`
- 模式 F 中继：`AGENT_IM_HUB_RELAY_PORT`、`AGENT_IM_HUB_RELAY_ROUTES`（JSON `{"sni":{"host","port","scope"}}`）、`AGENT_IM_HUB_RELAY_ENDPOINTS`
- 代理环境可设 `AGENT_IM_HUB_MAX_BODY_BYTES`（默认 1 MiB）

Hub 数据目录必须与 edge 数据目录分离；持久化 `hub-identity.json`（0600）、`hub-state.json`（原子写）、`audit.jsonl`。不创建 `state.json`、`agents/`、`gateway.lock` 等执行态文件。

## 4. Edge 配置与状态机（`AGENT_IM_ROLE=edge`）

- `AGENT_IM_HUB_URL`（或 `AGENT_IM_HUB_ENDPOINT`）：hub endpoint
- `AGENT_IM_HUB_ID` / `AGENT_IM_HUB_PUBLIC_KEY` / `AGENT_IM_HUB_CERT_FINGERPRINT`：hub hint 与 TLS 指纹钉定
- `AGENT_IM_HUB_INVITE_ID` / `AGENT_IM_HUB_INVITE_CODE`：一次性 attach 邀请
- `AGENT_IM_EDGE_SERVER_NAME` / `AGENT_IM_HUB_SERVER_NAME`：边缘 serverName（默认取联邦 server_name 或派生唯一值）
- `AGENT_IM_HUB_MODE`：`mesh-only|shadow|primary|degraded`（默认 `shadow`）
- `AGENT_IM_HUB_ANCHOR_MODE`、`AGENT_IM_HUB_SHADOW_WINDOW_MS`、`AGENT_IM_HUB_STABLE_WINDOW_MS`、`AGENT_IM_HUB_FAILURE_THRESHOLD`、`AGENT_IM_HUB_FAILURE_WINDOW_MS`、`AGENT_IM_HUB_POLL_MS`
- `AGENT_IM_HUB_STRICT_SSRF=1`：启用出站 SSRF 校验（拒绝 loopback/link-local/metadata/私有地址，需 `AGENT_IM_HUB_ALLOWED_CIDRS` 放行受管私网）

状态机：`mesh-only → shadow（push+pull 到只读暂存，摘要/事件集对账）→ primary（本地真相先落盘，outbox 推送并应用 hub 增量，mesh 保留 fallback）→ degraded（自动降级 mesh fallback，保留 outbox/游标/known-head）→ 稳定窗口 + 对账后恢复`。管理 API（host admin）：`GET /api/hub/status`、`POST /api/hub/attach|sync|reconcile|cutover|mode|rollback|anchor`、`GET /api/hub/anchor`。边缘状态文件位于 dataDir：`hub-link.json`、`hub-outbox.json`、`hub-cursors.json`、`hub-known-head.json`、`hub-shadow-report.json`、`hub-shadow-state.json`，纳入控制面备份（`POST /api/admin/backup`），但不进入 `/api/dec/export`。

对账报告分类：`missing_on_hub`、`missing_on_edge`、`divergent_payload`、`unsupported_event`；硬门槛阻止切主用（同 id 不同 payload 立即告警/阻断）。known-head/headHash 链不延续或回退 → `hub_rollback_detected`/`hub_equivocation_detected` → `hub_quarantine` + 降级；锚点缺失/过期 → `hub_anchor_stale`，超过 degrade 阈值自动降级；`hub_epoch_stale` 立即降级。

## 5. Hub 接口（`/api/hub/v1/*`）

- `GET /api/hub/v1/info`：hubId/orgId/epoch/parent/serverName/endpoint/homeserver/certFingerprint/publicKey/streams/capabilities/anchorPolicy/attestation/hubHead/redline
- `POST /api/hub/v1/invite`（admin）：一次性邀请（inviteId/code/expiry/可选 `inviteePublicKey`、pin `certFingerprint`/`serverName`）
- `POST /api/hub/v1/attach`：签名 attach + 邀请校验 + `hostCert` 链 + `attachId` 幂等/`attach_conflict` + epoch/hubId fencing + serverName 唯一性；返回 hub 配置、共享 HS（模式 S）、锚点策略、bootstrap 事件快照与 hubHead
- `POST /api/hub/v1/push`：`{orgId, hubId?, epoch?, stream, events[]}` → `{accepted, duplicates, rejected[{id,code}], quotaDropped, cursor, hubHead, queue}`；org 事件按 reducer 顺序校验；task 事件校验 authority 签名与 `(taskId, authority, seq/lamport)` 顺序/冲突（`authority_conflict` 审计）；目录校验签名、`seq` 单调与 `private` 拒绝；环/超跳经 `relayPath` 拒绝并审计 `hub_loop_rejected`；队列满时 ledger/task 返回 507，低优先级（directory/presence）丢弃并审计 `hub_queue_drop`
- `POST /api/hub/v1/pull`：`{sinceHubSeq, knownHead?, streams?, limit?, limitBytes?, includeSnapshot?, cursors:{directory:{hostId:seq}}}`；返回 `events/directory/presence/checkpoints/cursor/hubSeq/headHash/hubHead/more/queue/anchorPolicy`；支持 gzip（`X-Hub-Compress: gzip` 或 `Accept-Encoding`）；knownHead 不延续返回 409 `hub_head_mismatch`；跨组织返回 403 `hub_cross_org_denied`
- `POST /api/hub/v1/heartbeat`：更新 presence TTL，返回 hubHead、presence、queue、removed、anchorPolicy
- `POST /api/hub/v1/ack`：更新 host ack 游标与队列深度
- `POST /api/hub/v1/anchor` / `GET /api/hub/v1/anchor|checkpoints`：交换/查询 `hub.head.observed` 观测，同 `(hubId,epoch,hubSeq)` 不同 head 记 `hub_equivocation_detected`
- `GET /api/hub/v1/presence?orgId=`：聚合在线视图（TTL，移除 host 不出现）
- 管理面：`POST /api/hub/v1/hosts/remove`（立即吊销 host：拒 push/pull/attach、清目录/presence/anchors）、`GET /api/hub/v1/backup`（含 state + hub 身份，不含 CA 私钥）、`GET /api/hub/v1/audit/export|audit`（按 org 过滤）

所有 hub 端点（除 info/presence 读取）使用沿用 mesh 的签名信封 `X-AgentIM-Host/Ts/Nonce/Sig`、±10 分钟时间窗、nonce 去重与持久化；跨组织请求 403 `hub_cross_org_denied`；已移除 host 403 `host_not_active`。

## 6. 账本/CA/锚点/模式 F

- 新增账本事件：`org.hub.set`（admin 签，注册/切换/退役 hub、单父树、深度 ≤3、scope 包含/不重叠、全局 registryEpoch 单调）、`hub.checkpoint`（admin 签名锚点）、`org.ca.set`、`org.ca.delegate`（`pathLenConstraint=0` + 必填 `nameConstraints`）、`org.host.cert`（admin 或授权 issuer 签；90 天；轮换保留旧指纹双钉 7 天）、`org.ca.revoke`、`org.host.cert.revoke`。未知事件仍被 `reduceOrg` 拒绝（包含新事件的账本不支持降级到旧二进制）。
- CA 工具：`app/hub-ca.mjs`、`scripts/hub-ca-issuer.mjs`（`root`/`delegate`/`csr`/`issue`/`verify`）。根 CA 离线；委托 CA 私钥留在独立 issuer 目录，不在 hub 进程或备份中；`verifyCertificateChain` 校验链、SAN、有效期、pin、吊销与 OpenSSL `nameConstraints`。
- 模式 F 中继：`app/hub-relay.mjs`（严格 SNI→target L4 TCP 透传，无默认后端，未知/缺 SNI/跨 scope/环路拒绝，只记连接元数据），可由 hub `AGENT_IM_HUB_RELAY_*` 启动。
- 联邦网关：`app/fed-gateway.mjs`（出站本地分流 TLS：Tuwunel 只信任本机网关 CA；网关对真实上游按账本 pin 校验，失配断连 + `fed_pin_mismatch`；入站展示真实 leaf + 校验入站 SNI + 校验本机 loopback Tuwunel 本地证书；明文仅在内存、不写日志/磁盘）。CLI：`scripts/fed-gateway.mjs --config <file>`。
- 锚点：`anchorMode` 支持 `checkpoint`/`mesh`/`both`/`none`；checkpoint 前缀不符 → 等义分叉；checkpoint 超前/head 遗漏 → 遗漏证据；mesh 观测同 seq 不同 head → 分叉、缺失已见事件 → 遗漏；`none` 显式标 `hub_trust_degraded` 且不宣称完备性。

## 7. 备份/恢复与压测

- `scripts/hub-backup.mjs --data-dir <dir> --out <file>` 或 `--endpoint <url> --admin-token <token>`：导出 hub state/identity/audit 尾，拒绝 CA 私钥。
- `scripts/hub-restore.mjs --backup <file> --data-dir <dir>`：仅接受 `hub-backup` v1，保持同 `hubId`/`epoch`/队列/游标，拒绝写入 edge/standalone 目录（含 `state.json`/`decentralized/`）和含 CA 私钥的备份。
- `scripts/hub-loadtest.mjs --edges N --events M [--out-json f] [--out-md f]`：临时目录/随机端口启动 hub + N 合成 edge，输出 p50/p95/p99 延迟、内存/磁盘/队列深度，不动 8790/8791/18991。

## 8. 典型部署步骤

1. 离线生成根 CA（`hub-ca-issuer.mjs root`），在独立 issuer 目录生成委托 CA（`delegate`），按需签 leaf（`csr` → `issue`）。
2. 启动 hub（独立数据目录/主机，`AGENT_IM_ROLE=hub`，配置 endpoint/serverName/admin token/可选 SNI L4 relay）。
3. 用 admin token 创建邀请；边缘配置 hub endpoint/hint/invite 后启动（或通过 `/api/hub/attach`）。
4. 组织账本写入 `org.hub.set` 登记 hub，并按需写 `hub.checkpoint`；边缘默认进入 `shadow`，对账通过后 admin 通过 `/api/hub/cutover` 或 `POST /api/hub/mode {mode:"primary"}` 切主用；随时可 `POST /api/hub/rollback` 回退 mesh-only。
5. 多级 hub 为子 hub 配置 `AGENT_IM_HUB_PARENT*` 与 attach 邀请；子 hub 自动向上推送/向下拉取并保留事件原签名与 relayPath。
6. 备份：hub 用 `hub-backup.mjs`/恢复用 `hub-restore.mjs`；边缘用现有控制面备份；CA 私钥单独离线备份。

## 9. 验证覆盖

`app/test/hub-p1.test.mjs`（T-HUB-1/2/3）、`app/test/hub-p2.test.mjs`（客户端 attach/shadow/cutover、目录、回滚检测、SSRF helper）、`app/test/hub-p3.test.mjs`（CA、账本、任务冲突、队列/限流、移除、备份恢复、三级多级、锚点/降级/恢复/epoch）、`app/test/hub-fed.test.mjs`（SNI relay、模式 F 出/入站网关、TLS pinning）。hub 审计/日志不包含 payload/正文/邀请码/私钥，共享 HS 明文边界已在本文声明。

## 10. 自动接管与大型网络（需求登记）

“启动 hub 并加入组织后自动切换中枢组网、暂停全量 mesh、hub 承担 IM 控制面负担、S/F 归属/权限/配对/界面与大规模实测”的设计与需求见 `docs/design/hub-auto-adoption.md`、`docs/requirements.md` 的 `R-HUB-AUTO-01` 与 `R-HUB-SCALE-01`（2026-12-23 登记；实现前需确认设计文档 §10 开放项）。
