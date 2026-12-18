# Matrix 版与 Lite（去中心化）版对照

简体中文 | [English](en/matrix-vs-lite.md)

> 面向选择部署形态、维护分支和排障的使用者/维护者。当前仓库包含两个部署方向：**matrix 分支的 Matrix 模式**（本工作树的主线）和 **lite 分支的 Lite/去中心化便携版**；matrix 分支同时也内置了 standalone 去中心化 host 启动器与 `web/decentralized` 轻量 UI，便于验证/临时使用。

## 1. 一句话区分

| 形态                  | 一句话                                                                                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Matrix 版**         | 以 Matrix/Tuwunel 为聊天历史与身份传输，应用内嵌组织账本/联邦管理；支持真实多人类、跨主机 Matrix 联邦、访客、完整工作台与 peer/runtime-host；主 Web UI 为 `web/src` 的 React 应用。                        |
| **Lite / 去中心化版** | 不依赖 Matrix/Tuwunel；单进程 `DecentralizedHost` 自带签名组织账本、房间/任务 DAG、LAN 同步、备份导出/恢复；可直接 `npm run decentralized:node` 启动，lite 分支额外提供专用便携 UI 与去中心化打包/安装器。 |

## 2. 能力对照

| 能力              | Matrix 模式                                                                                                                   | Lite / 去中心化模式                                                                                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 聊天/身份底座     | Matrix（Tuwunel）client-server API；每个真人/agent 是 Matrix 用户                                                             | 自签身份（`user_`/`agent_`/`host_`）+ 签名事件日志（org/room/task DAG）；无 homeserver                                                                                               |
| 依赖              | Node ≥22 + 外部/内置 Tuwunel；矩阵联邦需 DNS/TLS 配置                                                                         | 仅 Node ≥22；零外部数据库/服务                                                                                                                                                       |
| Web UI            | `web/src` 完整 React UI（聊天/工作台/Agents/任务/待办/设置/管理台/组织网络等）                                                | matrix 分支：`web/decentralized` 静态管理 UI（组织/房间/任务/Agents/审批/访客/审计备份）；lite 分支：适配过的 `web/src` 便携 UI                                                      |
| 多人类/租户       | 完整 auth、多用户、租户隔离、session、注册/邀请码                                                                             | 通常单人/机主；组织成员通过账本 + 其他 host 同步（无统一登录/租户体系）                                                                                                              |
| 房间/线程         | Matrix 房间、线程、编辑/撤回、reaction、媒体上传/联邦                                                                         | 房间事件 DAG：消息、回复、编辑/撤回、reaction、receipt、成员、设置、任务；审批/产物/任务事件                                                                                         |
| 跨主机            | 多 Tuwunel 矩阵联邦（私有 CA/DNS/8448）+ 内嵌组织账本/通讯录/远端任务                                                         | LAN UDP 发现 + 签名 HTTP 同步/快照、组织邀请/加入、blob 复制                                                                                                                         |
| 真实 Agent 运行时 | Claude/Codex/Hermes/OpenClaw/DSH/script + peer-hosted + runtime host                                                          | 同一套 runtime adapter（`createLocalRuntime`），本机运行；无 Matrix token 流程                                                                                                       |
| ToolGate 审批     | 完整（Claude/Codex；UI 待办/审批/always-allow；见 [runtimes.md](runtimes.md)）                                                | 审批存储/API/UI 存在；hook 路径与 Matrix 相同，Lite 便携包内含 `claude-tool-gate.mjs`                                                                                                |
| 任务/工作台       | 完整工作台（工作图、依赖/拆解/验证/产物/工作区/租约/重复任务等） + UI                                                         | 任务 DAG + 任务派发/认领/产物/验证 API 与 `web/decentralized` 任务页；无完整 React 工作台                                                                                            |
| 组织网络          | 内嵌 org-network 账本 + 组织管理 UI（管理员多签协同、访客授权、Host/成员管理、CA/DNS 自动配置）                               | 组织账本即核心；创建组织、邀请/加入、主机/成员、团队、策略、guest challenge/login、备份导入导出                                                                                      |
| 实名 Guest        | 支持（`/api/dec/guest/*` + 登录页 Guest 模式）                                                                                | 产品 API 支持 guest 授权/挑战/登录；静态 UI 仅说明机制                                                                                                                               |
| 通知/运维         | Operator 房间 + Webhook（generic/feishu）+ SMTP（STARTTLS/隐式 TLS/内网明文）、备份、审计、issue/log patrol、管理台 Oversight | 审计/备份导出导入、guest、审批；无 SMTP/webhook/管理台等 Matrix 控制面运维项                                                                                                         |
| 节点网络 peer     | 支持（UDP 发现/配对/peer 执行/事件镜像/`hostId=peer:`）                                                                       | 有 LAN 发现/同步；无 Matrix 控制面 peer runtime 体系                                                                                                                                 |
| 打包              | `package-server`、`package-matrix`（含 Tuwunel WSL rootfs）、`package-matrix-installer`（Inno Setup EXE）                     | lite 分支：`package-decentralized`（bundle + `web/dist` + Node 可选）与 `package-decentralized-installer`（Inno Setup EXE）；matrix 分支已含 `decentralized-node.mjs` / restore 脚本 |
| 数据目录          | `app/data/`（state/auth/secrets/tasks/turns/approvals/gateway-state/agents/media/backups）                                    | `<dataDir>/decentralized/`（master/host 身份、state.json、org/room/task 事件、blob、audit 等）                                                                                       |
| 默认端口          | app 8790；Tuwunel 8008（联邦 8448）                                                                                           | decentralized-node `PORT`/`AGENT_IM_PORT` 默认 8790                                                                                                                                  |
| 公网安全          | 需自行加 TLS/反向代理/隔离；无 E2E                                                                                            | 需自行加 TLS（`AGENT_IM_TLS_KEY/CERT`）/隔离；无 E2E；HTTP 签名请求需保护                                                                                                            |

## 3. 启动与脚本

### Matrix 模式（matrix 分支）

```bash
# 1) Tuwunel（见 deployment.md / federation-setup.mjs）
# 2) 初始化管理员与数据目录
node scripts/init-instance.mjs --homeserver http://127.0.0.1:8008 --server-name localhost \
  --username admin --password '<strong>' --registration-token '<token>' --out app/data
# 3) 启动（或使用打包后的 start.cmd / 自己的 systemd 单元）
cd app && PORT=8790 AGENT_IM_BUS=1 node server.mjs
```

跨主机联邦：`node scripts/federation-setup.mjs ...` 生成 CA/证书/Tuwunel 配置与 DNS 记录，两机分别设置唯一 `server_name`、启动 `AGENT_IM_ORG_NETWORK=1`，在设置页创建组织并邀请另一台主机。详细见 [deployment.md](deployment.md) §15。

### Lite / standalone 去中心化模式

matrix 分支内可直接启动 standalone host（用于验证、单机轻量或开发 Lite UI）：

```bash
node scripts/decentralized-node.mjs      # 或 npm run decentralized:node
# 环境变量：AGENT_IM_DATA_DIR / AGENT_IM_PORT / AGENT_IM_BIND / AGENT_IM_NODE_ENDPOINT /
# AGENT_IM_NODE_NAME / AGENT_IM_WORKSPACE_ROOT / AGENT_IM_SYNC_MS / AGENT_IM_DISCOVERY=0 /
# AGENT_IM_TLS_KEY+AGENT_IM_TLS_CERT / AGENT_IM_KEY_PASSPHRASE / AGENT_IM_DECENTRALIZED_WEB
```

- 默认托管 `web/decentralized`（静态 UI）；可用 `AGENT_IM_DECENTRALIZED_WEB` 指定构建目录。
- 备份导出：`GET /api/dec/export?identities=1`（或 UI「审计 / 备份」）；恢复：`scripts/decentralized-restore.mjs --backup <file> --data-dir <dir> [--identities]`。
- lite 分支额外提供 `npm run package:decentralized`、`npm run package:decentralized-installer`（生成 `dist/decentralized-node` / `agent-im-decentralized-setup.exe`），并使用适配过的 React `web/dist`。

## 4. 如何选择

- **需要多人类账号/权限、完整 IM UI、工作台/任务协作、组织账本管理界面、实名访客、Matrix 联邦、peer/runtime host、运维通知/备份/管理台** → 用 **Matrix 模式**。
- **只需要单机/小团队轻量节点、零外部依赖（不装 WSL/Tuwunel）、便携包双击运行、以组织账本 + 房间/任务 DAG 为主** → 用 **Lite / 去中心化模式**；发行便携包建议基于 `lite` 分支打包。
- 两条路径的数据/身份模型不同：Matrix 身份与房间历史在 Tuwunel；去中心化身份/事件在 `decentralized/` 目录。**不要直接混用数据目录**；迁移需使用对应模式的备份导出/恢复脚本，并确认目标版本。
- Matrix 分支内置的 standalone 模式适合功能验证/临时演示；正式 Lite 便携发行请使用 `lite` 分支的打包产物，UI 与 `web/decentralized` 的差异见下。

## 5. 维护注意（分支与文档）

- `matrix` 分支：Matrix 联邦、org-network、完整 React UI、管理台、运维/通知、peer/runtime host、Matrix/Lite 打包脚本；文档 `docs/` 默认描述该分支。
- `lite` 分支：去中心化便携 UI、`package-decentralized*`、`packaging/agent-im-decentralized.iss`；不包含 Matrix 联邦与完整 org-network 管理 UI。修改共享协议/知识库/运行时逻辑时注意同步两边并按分支验证。
- 共同部分：`engine/`、`app/store.mjs`、`app/role-knowledge/`、`app/tool-gate.mjs`、`app/approvals.mjs`、`app/smtp.mjs`（Lite 若启用邮件）、`web/decentralized/` 静态 UI、`scripts/decentralized-node.mjs`/`decentralized-restore.mjs`。
- 文档维护：新增能力/修复请更新 [requirements.md](requirements.md)、[issue-log.md](issue-log.md) 与本表；分支特有行为必须在对应分支文档注明，避免把 Matrix 能力误写到 Lite 文档。
