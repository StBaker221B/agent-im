# Matrix 中枢模式选择与 P1 Hub 角色说明（初稿）

本文是 `docs/design/matrix-hub.md`（已评审设计稿）的 P1 配套模式选择文档初稿，说明 `AGENT_IM_ROLE` 角色配置、何时使用 mesh / 模式 S / 模式 F / 多级中枢，以及 P1 已实现的最小链路与边界。P1 只做可行性最小件，不代表 P2/P3 的快照、离线队列、多级、CA 与联邦网关已完成。

## 1. 角色与默认兼容

`AGENT_IM_ROLE` 取值为 `mesh | edge | hub`，未设置或为空时默认为 `mesh`，行为与之前完全一致。非法值在启动时 fail-fast（非零退出）。

| 角色 | 用途 | 启动内容 | 执行能力 |
| --- | --- | --- | --- |
| `mesh`（默认） | 现有自组网节点 | 现有控制面 + gateway/runtime/workspace + 本地 Tuwunel | 全部现有能力，无 hub 行为 |
| `edge` | 分支/员工机边缘；复用本地执行与工作区，按模式 S 或 F 接入 hub | 现有控制面 + gateway/runtime/workspace；模式 S 时把 `state.json.homeserver` 指向 hub 共享 homeserver，不运行本地 Tuwunel | 本机 Agent 执行、本地 mesh；不充当中枢 |
| `hub` | 通信中枢节点（独立进程/主机/数据目录） | 仅 P1 hub HTTP 服务（配置/info/invite/attach/签名同步骨架）+ 可选共享 Tuwunel homeserver；**不创建 Store、gateway host、runtime、turn、workspace、peer/exec 或 toolGate 路径** | 只做通信中继/骨架；禁止所有 Agent 创建、turn、exec、peer、workspace 等执行路径 |

`edge` 通过 `AGENT_IM_HUB_ENDPOINT` 指向 hub；模式 S 的共享 homeserver 地址由 hub `info/attach` 返回（`AGENT_IM_HUB_HOMESERVER`）。P1 的 edge 角色使用现有 Agent IM 服务与共享 homeserver，不新增本地 Matrix 服务；P1 为 edge 增加持久化房间消息 outbox，自动 attach 消费仍留待 P2/P3。

## 2. Hub 环境变量（P1）

- `AGENT_IM_ROLE=hub`
- `AGENT_IM_HUB_ID`：hub 标识（未设置时使用持久化 `hub-<hash>` 密钥身份）
- `AGENT_IM_ORG_ID`：单组织 id（默认 `default`；P1 hub 只服务单组织）
- `AGENT_IM_HUB_EPOCH`：正整数（默认 1，用于 fencing/兼容后续切换）
- `AGENT_IM_HUB_PARENT`：可选上级 hub endpoint
- `AGENT_IM_HUB_ENDPOINT`：对外公告 endpoint（默认 `http://<host>:<port>`）
- `AGENT_IM_HUB_SERVER_NAME`：模式 S 的 hub server_name（默认 `hub.local`）
- `AGENT_IM_HUB_HOMESERVER`：模式 S 共享 homeserver 基础 URL（未配置时 attach 模式 S 返回 `mode_s_unavailable`）
- `AGENT_IM_HUB_CERT_FINGERPRINT`：可选公告证书指纹（规范化小写去冒号；公网/TLS 钉定在 P2/P3 实现）
- `AGENT_IM_HUB_ADMIN_TOKEN`：admin invite 的 Bearer token；未设置时仅 `AGENT_IM_AUTH=disabled` 的隔离实例允许 invite
- 监听仍使用 `AGENT_IM_HOST`/`PORT`（或 `--port`）

Hub 密钥持久化在 `<dataDir>/hub-identity.json`（0600 best effort），状态与邀请/附着主机/同步骨架在 `<dataDir>/hub-state.json`（原子写），审计在 `<dataDir>/audit.jsonl`。Hub 数据目录不创建 `state.json`、`agents/`、`gateway.lock` 等执行态目录/文件。

## 3. 何时选哪种模式

| 场景 | 推荐 | 原因 |
| --- | --- | --- |
| 现有小团队 / 单主机 / 无跨分支需求 | `mesh`（默认） | 零迁移成本，行为不变 |
| 普通分支/员工机，接受 hub 可见房间明文，想省去本地 Tuwunel 运维 | 模式 S：`hub` + `edge` 共享 hub homeserver | 边缘最轻；共享 HS 的数据库含房间明文与 Matrix token，须明确让渡给受信中枢 |
| 高敏感分支、需保留自有 `server_name`、要求 hub 断连仍可本地联邦/执行 | 模式 F：`edge` 自有 homeserver + 中枢联邦/委托 CA/L4 relay | 机密性与主权在边缘；P3 才落 CA/联邦网关/中继，P1 仅保留角色与设计边界 |
| 总部→分支→小组多级 | 多级 `hub` 链（P3） | P1 仅单 hub 骨架；多级父子转发/防环/锚点在 P2/P3 |
| 现有部署 | 不设置 `AGENT_IM_ROLE` | 与现状完全一致；不会自动把既有节点变成 hub |

**机密性提示**：模式 S 把分支房间机密性委托给中枢 homeserver（P1 不做 E2EE）；敏感分支必须选模式 F 或保持 mesh。Hub 是半可信通信组件，不持有 admin/root/委托 CA 私钥，不改写账本事件；P1 尚未实现 P2/P3 的锚点/分叉检测/CA 钉定，仅限受管私网与知情可信中枢。

## 4. P1 已实现接口与验收点

- 红线守卫（T-HUB-1）：`role=hub` 启动日志写明 `redline guard active: runtime/gateway/turn/exec/workspace/peer disabled`；不创建 Store/gateway/runtime/turn/workspace/peer 路径；除 `/api/health` 与 `/api/hub/v1/*` 外所有 API 返回 `403 {"code":"hub_role_forbidden"}` 并写 `hub_redline_denied` 审计（只记 method/path/code，不含请求体/凭据）。`info` 中 `executable:false`、`hostId:null`，hub 永不进入执行位置。
- `GET /api/hub/v1/info`（发现，公开只读）：返回 `hubId/orgId/epoch/parent/serverName/listen/endpoint/homeserver/certFingerprint/publicKey/streams/capabilities/redline/hubHead`；`hubHead` 带 Ed25519 `frontSig`，可用 `publicKey` 验证。
- `POST /api/hub/v1/invite`（admin）：`AGENT_IM_HUB_ADMIN_TOKEN` Bearer（未配置时仅 auth-disabled 隔离实例放行）；body `{orgId?, inviteId?, code?, expiresAt?|ttlMs?, certFingerprint?, serverName?}`；默认 24h、最长 30 天；仅存 invite code hash，响应一次性返回 code，审计不含 code。错误：`hub_admin_required`(401)、`org_mismatch`(403)、`invalid_invite_id`/`invalid_invite_code`/`invalid_invite_expiry`/`invalid_cert_fingerprint`/`invalid_server_name`(400)、`invite_exists`(409)。
- `POST /api/hub/v1/attach`（签名）：沿用 `/api/net/*` 签名信封头 `X-AgentIM-Host/Ts/Nonce/Sig`（10 分钟时间窗、nonce 防重放），签名原文绑定 hostId 且强制 `X-AgentIM-Host === body.hostId === hostIdForPublicKey(body.publicKey)`（不匹配返回 `invalid_hub_signature` 401 或 `host_id_mismatch` 403）；body 携带 `publicKey`（Ed25519）与 host 信息；校验邀请码 hash、过期、重复使用、证书指纹 pin/变更（`cert_fingerprint_mismatch`）、`serverName`（DNS 语义 trim、小写、去单个尾点后）唯一性（`server_name_conflict`）与重复 host（`host_already_attached`）；成功后消费邀请并持久化 host，返回 hub 配置、`uplink`、`config`、`modeS:{homeserver,serverName}`。错误码另含 `signed_request_required`/`invalid_hub_signature`/`stale_hub_request`/`replayed_hub_request`(401)、`host_not_attached`(403)、`invite_invalid`/`invite_expired`(403)、`invite_used`(409)、`mode_s_unavailable`(409)。
- 签名同步骨架：`POST /api/hub/v1/push`（attached host 签名；幂等 accepted/duplicates/rejected、每事件递增 `hubSeq`、`headHash` 链与签名 `hubHead`、审计只记计数/游标）、`POST /api/hub/v1/pull`（`sinceHubSeq`/`knownHead` 校验，head 不延续/回退返回 409 `hub_head_mismatch`）、`POST /api/hub/v1/heartbeat`、`GET /api/hub/v1/presence`。P1 仅保留小容量骨架（默认 1000 事件），完整快照/压缩/离线队列/多 stream/presence TTL 在 P2。
- 模式 S 最小收发（T-HUB-3）：隔离 hub + edge（`AGENT_IM_ROLE=edge`）+ 真实隔离 Tuwunel（临时数据库/配置、随机 loopback 端口、无本地 Tuwunel 于 edge）；edge 经共享 homeserver 收发房间消息与媒体，`txnId` 幂等去重；hub 控制面重启后身份/状态/已附着 host/head 保留，通信继续；hub 共享 homeserver（Tuwunel）断连时 edge 持久化 outbox（`<dataDir>/hub-outbox/<hash>.json`，仅本地 payload、不存 token）按稳定 `txnId` 重试，恢复后按序投递且不重复；outbox 在 edge 进程重启后仍可恢复排空。P1 outbox 仅覆盖 `m.room.message` 房间消息发送（含已上传媒体的消息发送）；媒体上传本身、reaction/edit/redact 与完整 P2 离线队列/背压/优先级/台账任务事件队列不在 P1 范围，真实 TLS/证书钉定仍为 P2/P3。
- 审计/日志脱敏：audit 仅含 orgId/hubId/hostId/inviteId/serverName/mode/count/cursor/result/error code 等元数据，不含 invite code、token、请求体、事件 payload、私钥；日志与 `npm run check:redaction` 检查通过。

## 5. 隔离演示步骤（不触碰 8790/8791/18991）

自动化演示（临时数据目录 + 随机端口；T-HUB-3 用例使用真实隔离 Tuwunel）：

```bash
node --test app/test/hub-p1.test.mjs
```

Tuwunel 隔离用例优先使用 `AGENT_IM_TUWUNEL_BIN` 指定的原生二进制或 PATH 中的 `tuwunel`；Windows 下若 `agentim` WSL 发行版存在默认 `/opt/tuwunel/usr/sbin/tuwunel` 则自动使用（`AGENT_IM_TUWUNEL_WSL_DISTRO` 可覆盖），两者都不存在时该用例显式 skip，不会回退成 mock 冒充真实 Tuwunel。仓库另保留 mock Matrix 的模式 S 快速回归用例用于无 Tuwunel 的 CI。

手工最小验证：

```bash
# 1) 启动 hub（独立临时数据目录和端口）
AGENT_IM_ROLE=hub AGENT_IM_HUB_ID=hub-demo AGENT_IM_ORG_ID=org-demo \
AGENT_IM_HUB_SERVER_NAME=localhost AGENT_IM_HUB_HOMESERVER=http://127.0.0.1:18008 \
AGENT_IM_HUB_ENDPOINT=http://127.0.0.1:18000 AGENT_IM_DATA_DIR=/tmp/hub-demo \
PORT=18000 node app/server.mjs

# 2) 另一终端读取 hub info，验证红线与发现
curl http://127.0.0.1:18000/api/hub/v1/info
curl -i http://127.0.0.1:18000/api/agents   # 期望 403 hub_role_forbidden
```

模式 S 的边缘节点把 `state.json.homeserver` 指向 hub 的 `AGENT_IM_HUB_HOMESERVER`（共享 homeserver），用 `AGENT_IM_ROLE=edge` 启动即可通过同一 homeserver 收发；真实 Tuwunel 与完整 attach 消费流程在 P2 联调。

## 6. 已知边界 / 未覆盖（P1 时间盒）

- 未实现 P2/P3：账本快照/压缩/批量拉取/完整 relay、P2 离线队列（台账/任务/目录/presence 流、背压/优先级）、真实 presence TTL、anchor/checkpoint、head 分叉/遗漏检测、多级 hub、模式 F 委托 CA/DNS/L4 relay/`agentim-fed-gateway`、hub link TLS 真钉定、SSRF 白名单与备份恢复演练。模式 S 的 P1 outbox 只覆盖房间消息发送重试/去重，媒体上传前失败、reaction/edit/redact 尚未进 outbox。
- 模式 S 的共享 homeserver 明文边界：hub 数据库/管理员可见房间明文与 token；v1 不做 E2EE。
- P1 的 hub 状态为单 org、小容量内存/JSON 骨架（事件保留上限 1000，适合可行性验证）；生产容量、持久化格式与压测在 P4。
- `info`/`presence` 为发现/只读公开接口；`invite` 使用 admin token/local disabled 隔离模式；`attach/push/pull/heartbeat` 强制签名信封。管理员认证与 hub link TLS 钉定的生产化在后续阶段补齐。
