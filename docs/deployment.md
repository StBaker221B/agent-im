# 部署与运维

简体中文 | [English](en/deployment.md)

本文覆盖：Matrix homeserver（推荐 Tuwunel）、首次初始化、启动、环境变量、认证与 secrets、备份恢复、日志审计、排障与升级。

## 1. 组件与端口

| 组件                         | 默认位置                      | 端口             | 说明                                  |
| ---------------------------- | ----------------------------- | ---------------- | ------------------------------------- |
| Matrix homeserver（Tuwunel） | WSL2 / Docker / Linux 主机    | `127.0.0.1:8008` | 聊天历史与身份真相来源                |
| Agent IM app                 | `app/server.mjs`（Node ≥ 22） | `127.0.0.1:8790` | 控制面 + gateway + runtime + 静态 Web |
| Web dev server（可选）       | `web/`（Vite）                | `127.0.0.1:5173` | 仅开发，代理 `/api` 到 8790           |

- 默认只绑定 loopback（安全默认）。局域网其他主机访问：设置 `AGENT_IM_HOST=0.0.0.0`（或指定网卡 IP），并把浏览器访问地址加入 `AGENT_IM_ALLOWED_ORIGINS`（如 `http://192.168.1.12:8790`，逗号分隔）；Host 校验会同步接受这些来源；局域网主机通过本机网卡 IP 访问（Host 等于请求到达的本地网卡地址:端口，如 http://172.19.16.172:8790）会自动放行，无需配置 `AGENT_IM_ALLOWED_ORIGINS`，自定义域名/反向代理仍需加入该变量。浏览器只访问 app 的 8790，Tuwunel 8008 仅需 app 本机访问，无需对外暴露。
- 内网访问建议放在带 TLS 的反向代理后面；不要把 8790/8008 直接暴露到公网。
- **不要同时运行两个 app**：同一 agent token 只允许一个 sync 客户端，否则会重复回复。

## 2. Matrix homeserver

任选一种方式部署 Matrix client-server API（`server_name` 建议保持 `localhost` 用于本地开发）。下面给出单二进制 Tuwunel 的 WSL2 示例（也可用 Docker 或 Linux 主机，配置等价）：

```bash
# 在 WSL2 Ubuntu 发行版中（root）
mkdir -p /etc/tuwunel /var/lib/tuwunel
TOKEN=$(head -c 32 /dev/urandom | base64)
cat > /etc/tuwunel/tuwunel.toml <<EOF
[global]
server_name = "localhost"
database_path = "/var/lib/tuwunel"

[global.http.listen]
address = ["127.0.0.1"]
port = 8008

[global.registration]
enable = true
token = "$TOKEN"

[global.federation]
enable = false
EOF
/opt/tuwunel/usr/sbin/tuwunel -c /etc/tuwunel/tuwunel.toml
```

- 记下注册 token（`$TOKEN`），首次初始化需要它。完成用户创建后可关闭注册或保留 token 以便后续加人。
- `server_name` 决定 MXID 域名（如 `@admin:localhost`）；**首次启动后不要修改**。
- 验证：`curl http://127.0.0.1:8008/_matrix/client/versions` 应返回 JSON。
- 后台常驻（WSL）：`nohup /opt/tuwunel/usr/sbin/tuwunel -c /etc/tuwunel/tuwunel.toml > /var/log/tuwunel.log 2>&1 &`。注意 WSL 会话退出后普通后台进程可能被回收，可用 `setsid -f` 或在任务计划/服务中启动。
- Windows 便捷脚本 `scripts/start-agent-im.ps1` 的 WSL 发行版、Tuwunel 可执行文件/配置/日志路径、端口都可以通过参数或环境变量配置（`-Distro`/`AGENT_IM_WSL_DISTRO`、`-TuwunelBin`/`AGENT_IM_TUWUNEL_BIN`、`-TuwunelConfig`/`AGENT_IM_TUWUNEL_CONFIG`、`-MatrixPort`、`-Port`），默认使用 `AGENT_IM_BUS=1` 启动 app。

## 3. 配置文件（可选）

所有与部署环境相关的配置都可以写在 JSON 配置文件里，避免在代码或 shell 里重复写死：

```bash
cp agent-im.config.example.json agent-im.config.json   # 已被 .gitignore 忽略
# 或使用 AGENT_IM_CONFIG=/path/to/config.json 指向任意位置
```

配置文件支持：`server`（host/port/dataDir/webDist/allowedOrigins）、`matrix`（homeserver/serverName）、`auth`（adminUser/adminPassword）、`runtimes`（claude/codex/hermes/openclaw/dsh/orca 的命令或可执行文件路径、defaultModel）、`paths`（agentHomes/worktrees/teamWorkspaces/snapshots）、`scripts`（baseUrl/browserPath）。

加载器 `engine/src/config.mjs` 会把配置项映射到对应的 `AGENT_IM_*` 环境变量；**显式环境变量优先于配置文件**；配置文件中的相对路径相对配置文件所在目录解析。没有配置文件时使用环境变量和内置通用默认值。

## 4. 首次初始化

`scripts/init-instance.mjs` 是干净部署的第一步：注册/登录管理员 Matrix 账号、写入 secrets、创建空白 `state.json` 以及空的任务/turn/approval 等 store（不导入任何示例用户/房间/任务）。

```bash
node scripts/init-instance.mjs \
  --homeserver http://127.0.0.1:8008 \
  --server-name localhost \
  --username <admin-user> \
  --password '<strong-password>' \
  --registration-token '<TOKEN>' \
  --out app/data
```

`--username`、`--password` 必填，不使用任何默认账号；参数也支持环境变量形式（`AGENT_IM_HOMESERVER`、`AGENT_IM_USERNAME`、`AGENT_IM_PASSWORD`、`AGENT_IM_REGISTRATION_TOKEN`、`AGENT_IM_OUT` 等）。`--out` 必须是空目录或加 `--force`。

## 5. 启动

```bash
cd app
AGENT_IM_BUS=1 npm start
# 或指定端口: npm start -- --port 8890  /  PORT=8890 npm start
```

先构建 Web（或使用 `web/dist` 预构建产物）：

```bash
npm --prefix web install
npm --prefix web run build
```

打开 `http://127.0.0.1:8790`，用 admin 账号登录。健康检查：`GET /api/health`。

日志：`app/data/server.log`、`app/data/server.err.log`（通过脚本启动时）；前台直接运行时输出到终端。

### 优雅重启

改代码后建议先暂停 agent / 等在途 turn 收尾再重启（`scripts/restart-agent-im.mjs`，需设置 `AGENT_IM_ADMIN_PASSWORD` / `AGENT_IM_ADMIN_USER` 以登录 API）。直接 `Stop-Process` 会中断在途 turn，重启后 turn 状态变为 `unknown`，不会自动重放。

## 6. 常用环境变量

| 变量                                                                                                                | 默认                                         | 说明                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT`                                                                                                              | `8790`                                       | 控制面/API 端口（也可 `--port`/配置 `server.port`）                                                                                                                                                                      |
| `AGENT_IM_HOST`                                                                                                     | `127.0.0.1`                                  | 监听地址（配置 `server.host`）                                                                                                                                                                                           |
| `AGENT_IM_CONFIG`                                                                                                   | —                                            | 可选 JSON 配置文件路径（默认查找 `./agent-im.config.json`）                                                                                                                                                              |
| `AGENT_IM_WEB_DIST`                                                                                                 | `web/dist`                                   | 静态 Web 构建目录                                                                                                                                                                                                        |
| `AGENT_IM_DATA_DIR`                                                                                                 | `app/data`                                   | 数据目录（state/secrets/tokens 等）                                                                                                                                                                                      |
| `AGENT_IM_WORKSPACE_ROOT`                                                                                           | —（不设则沿用原有 agentHome/workspace 行为） | 节点级 workspace 根目录（配置 `paths.workspaceRoot`）：agent 默认目录 `<root>/agents/<name>/`，非重复任务自动创建 `<root>/tasks/<taskId>/`；远端 runtime host 同样生效                                                   |
| `AGENT_IM_BUS`                                                                                                      | `0`（启动脚本设为 `1`）                      | `1` 启用 bus 模式；默认串行。生产并行需同时通过 P3-T4 gate                                                                                                  |
| `AGENT_IM_AGENT_PARALLELISM`                                                                                        | `2`                                          | 新 agent 的 `configuredParallelism` 默认值（1–64）；script 强制 1；实际 `effectiveParallelism` 由 gate/节点 cap 决定                                                                    |
| `AGENT_IM_AGENT_PARALLELISM_MAX`                                                                                    | `4`                                          | agent 级 `parallelism` 的默认上限；可调高，保护上限 64；须 ≥ 默认值；非法环境值启动失败                                                                                                                                |
| `AGENT_IM_NODE_PARALLELISM`                                                                                         | `4`                                          | 节点总并发保护阈值（1–1024）；生产 gate 打开时由 LaneScheduler 强制执行                                                                                                                    |
| `AGENT_IM_LANE_SCHEDULER`                                                                                           | `off`                                        | host env 仅接受 `off / production / rollback`；`mock` 仅供直接构造 Gateway 的内部测试，经 host env 设置会被强制 off/effective=1 并记 `mock_mode_internal_only`。`production` 仅在 P3-T4 全部门禁满足时放开；默认/不满足时保持 `effectiveParallelism=1`；`rollback` 明确强制串行 |
| `AGENT_IM_SHARED_MEMORY`                                                                                            | `0`（关闭）                                  | `1` 启用每 agent 共享记忆 broker（`<agentHome>/memory/memory.log.jsonl`、`profile.json`、`memory.commits.json`、`memory.snapshot.json`）；也是生产并行的必要门禁；关闭时不创建/写入记忆，不删除已有日志 |
| `AGENT_IM_REQUIRE_TOOL_GATE`                                                                                        | `0`                                          | `1` 强制受 tool 保护；P3-T4 生产并行与 `turnStore`/lane 身份解析同时作为身份门禁，缺失时保持串行                                              |
| `AGENT_IM_RUNTIME_DRAIN_TIMEOUT_MS`                                                                                 | `5000`                                       | runtime 替换/rollback drain 的最长等待（毫秒）；超时后只中断活跃 slot，等待队列/coalesced/inbox 继续保留                                                      |
| `AGENT_IM_AUTH`                                                                                                     | 启用                                         | `disabled`/`0` 关闭认证（仅本地单用户）                                                                                                                                                                                  |
| `AGENT_IM_SECRETS`                                                                                                  | 启用                                         | `disabled` 关闭文件 secret store                                                                                                                                                                                         |
| `AGENT_IM_ADMIN_USER`                                                                                               | —（必填，或 init-instance 创建）             | auth 启用且无用户时首次建 admin 的用户名                                                                                                                                                                                 |
| `AGENT_IM_ADMIN_PASSWORD`                                                                                           | —（必填，或 init-instance 创建）             | 首次建 admin 时的密码；无内置默认密码                                                                                                                                                                                    |
| `AGENT_IM_SESSION_TTL_HOURS`                                                                                        | `0`（不过期）                                | 登录 session 过期小时数（上限 720）                                                                                                                                                                                      |
| `AGENT_IM_REGISTRATION`                                                                                             | `open`                                       | `invite`/`closed` 控制自助注册                                                                                                                                                                                           |
| `AGENT_IM_REGISTRATION_CODE`                                                                                        | —                                            | invite 模式邀请码                                                                                                                                                                                                        |
| `AGENT_IM_ALLOWED_ORIGINS`                                                                                          | —                                            | 扩展允许的 Origin 及对应 Host（逗号分隔，如 `http://192.168.1.12:8790`）                                                                                                                                                 |
| `AGENT_IM_SECURE_COOKIES`                                                                                           | `0`                                          | 反代 HTTPS 后设为 `1`                                                                                                                                                                                                    |
| `AGENT_IM_WRITE_RATE_LIMIT`                                                                                         | `120`/分钟/IP                                | 写 API 限流                                                                                                                                                                                                              |
| `AGENT_IM_SEARCH_RATE_LIMIT`                                                                                        | `120`/分钟/用户                              | `GET /api/search` 每主体限流，超出 429 + Retry-After                                                                                                                                                                     |
| `AGENT_IM_SEARCH_CONCURRENCY`                                                                                       | `2`                                          | 每主体搜索并发上限，超出 429 + Retry-After                                                                                                                                                                               |
| `AGENT_IM_STUCK_MS`                                                                                                 | `360000`（6 分钟）                           | 卡死看门狗阈值（无进度）                                                                                                                                                                                                 |
| `AGENT_IM_TURN_TIMEOUT_MS`                                                                                          | `0`（不限）                                  | 单 turn 墙钟上限（按 agent 可覆盖）                                                                                                                                                                                      |
| `AGENT_IM_BACKUP_KEY`                                                                                               | —                                            | 64 位 hex，启用备份 AES-256-GCM 加密                                                                                                                                                                                     |
| `AGENT_IM_AUDIT_MAX_BYTES`                                                                                          | 50MB                                         | `audit.jsonl` 轮转阈值（保留 3 份）                                                                                                                                                                                      |
| `AGENT_IM_TLS_CERT` / `AGENT_IM_TLS_KEY`                                                                            | —                                            | 直接启用 HTTPS（可选；通常由反代终止 TLS）                                                                                                                                                                               |
| `AGENT_IM_SMTP_*`                                                                                                   | —                                            | 邮件通知（HOST/PORT/USER/PASS/FROM/TO/SECURE/TIMEOUT_MS）；支持 465 隐式 TLS、587 STARTTLS（自动升级）、内网明文中继与 AUTH LOGIN；凭据仅 env，不落盘/日志                                                               |
| `AGENT_IM_CLAUDE_BIN` / `AGENT_IM_CODEX_BIN` / `AGENT_IM_HERMES_BIN` / `AGENT_IM_OPENCLAW_BIN` / `AGENT_IM_DSH_BIN` | 各 runtime 命令名                            | runtime 可执行文件覆盖（见 [runtimes.md](runtimes.md)）                                                                                                                                                                  |
| `AGENT_IM_DSH_EXE` / `AGENT_IM_DSH_CLI` / `AGENT_IM_DSH_PROVIDER`                                                   | — / `deepseek-official`                      | DSH Desktop 路径 / DSH 默认 provider（model patch）                                                                                                                                                                      |
| `AGENT_IM_DEFAULT_MODEL`                                                                                            | —（不设则不默认）                            | 非 Claude runtime 未指定 model 时的默认模型                                                                                                                                                                              |
| `AGENT_IM_AGENTS_DIR` / `AGENT_IM_WORKTREES_DIR` / `AGENT_IM_TEAMS_DIR` / `AGENT_IM_SNAPSHOTS_DIR`                  | `<dataDir>/agents` 等                        | agent home、worktree、团队工作区、工作区快照目录                                                                                                                                                                         |
| `AGENT_IM_ORCA_CLI`                                                                                                 | `orca`                                       | Orca workspace provider 使用的命令                                                                                                                                                                                       |
| `AGENT_IM_NODE_NAME`                                                                                                | 主机名                                       | 节点显示名（持久化到 `<dataDir>/node.json`，首次生成时使用）                                                                                                                                                             |
| `AGENT_IM_NODE_ENDPOINT`                                                                                            | 自动选非虚拟网卡 IPv4 + `PORT`               | 其他节点访问本节点的地址，如 `http://192.168.1.12:8790`（多网卡/隧道环境建议显式设置）                                                                                                                                   |
| `AGENT_IM_NODE_DISCOVERY`                                                                                           | 启用                                         | `disabled`/`0` 关闭 UDP 组播节点发现                                                                                                                                                                                     |
| `AGENT_IM_DISCOVERY_ADDRESS`                                                                                        | `239.255.42.99`                              | 节点发现组播地址                                                                                                                                                                                                         |
| `AGENT_IM_DISCOVERY_PORT`                                                                                           | `47890`                                      | 节点发现 UDP 端口（防火墙需放行）                                                                                                                                                                                        |
| `AGENT_IM_DISCOVERY_INTERVAL_MS`                                                                                    | `5000`                                       | 广播间隔                                                                                                                                                                                                                 |
| `AGENT_IM_DISCOVERY_TTL_MS`                                                                                         | `15000`                                      | 无心跳视为离线的时间                                                                                                                                                                                                     |
| `AGENT_IM_PEER_PING_MS`                                                                                             | `15000`                                      | 已配对节点健康检查间隔（`0`/`disabled` 关闭）；失败会标记 peer `offline`，有来话或 ping 成功恢复 `active`                                                                                                                |
| `AGENT_IM_TASK_HEARTBEAT_MS`                                                                                        | `300000`                                     | 空闲 Agent 待办心跳冷却（毫秒；`0` 关闭）；每轮调度最多给每个 idle owner 补发一个无 dueAt 的 pending 任务，实际精度受 30s 调度周期限制                                                                                   |
| `AGENT_IM_GOAL_STALL_MS`                                                                                            | `86400000`                                   | active Goal 无任务活动多久后触发停滞提醒（毫秒，最小 60s）；只通知并置 needsAttention，不改 Goal 状态                                                                                                                       |
| `AGENT_IM_AGENT_SELF_CHECK_MS`                                                                                      | `300000`                                     | Agent 空闲自检冷却（毫秒；最小 30s；`0` 关闭；实际精度受 30s 调度周期限制）；空闲且存在未读消息/@ 或 ready 任务信号时唤醒一次，无信号不唤醒；可用 agent 字段 `selfCheck`/`selfCheckMs` 覆盖                                 |
| `AGENT_IM_AUTOMATION_MAX_RUNS`                                                                                      | `5000`                                       | `automation-runs.json` 最大历史条数（至少 100；活动 run 不淘汰）                                                                                                                            |
| `AGENT_IM_AUTOMATION_RUN_RETENTION_MS`                                                                              | `2592000000`                                 | 已结束自动化 run 的保留时间（毫秒，默认 30 天）                                                                                                                                             |
| `AGENT_IM_AUTOMATION_WEBHOOK_ALLOWLIST`                                                                             | —                                            | 可选逗号分隔精确 `host:port` 列表，显式允许受管 LAN 私网 Webhook 目标；loopback/link-local/metadata 等仍始终拒绝                                                                              |
| `AGENT_IM_UPLOAD_MAX_MB`                                                                                            | `25`                                         | 单个附件上限（MB，1–200）；音视频/图片/文件共用，超过该值返回 400；分片上传的总大小同样受此限制                                                                                      |
| `AGENT_IM_UPLOAD_TTL_MS`                                                                                            | `900000`                                     | 未完成分片上传会话的过期时间（毫秒，最小 60s）；过期会话及内存缓冲由定时清扫自动清理                                                                                                  |
| `AGENT_IM_UPLOAD_SWEEP_MS`                                                                                          | `30000`                                      | 分片上传会话定时清扫间隔（毫秒，1s–60s）；按 TTL 清理过期会话                                                                                                                        |
| `AGENT_IM_UPLOAD_MAX_SESSIONS`                                                                                      | `20`                                         | 全局同时存在的分片上传会话总量上限；满额时新 init 返回 429，不淘汰他人会话                                                                                                          |
| `AGENT_IM_UPLOAD_MAX_SESSIONS_PER_USER`                                                                             | `4`                                          | 单个用户同时存在的分片上传会话上限；满额时新 init 返回 429，不影响其他用户                                                                                                          |
| `AGENT_IM_ORG_REMOTE_EXEC`                                                                                          | 未设置（默认关闭）                           | 组织节点远程执行环境覆盖：未设置时使用本机持久策略（默认关闭，需在「组织网络 → 本机作为执行节点」开启并勾选允许的发起 host）；`1`/`true`/`on` 临时允许所有同组织活跃 host（仅测试/受信环境）；`0`/`false`/`off` 强制关闭 |
| `AGENT_IM_ORG_EXEC_MAX_CONCURRENT`                                                                                  | `4`                                          | 每个发起 host 在本机同时执行的远程 turn 上限，超出返回 429                                                                                                                                                               |
| `AGENT_IM_ORG_EXEC_RUNTIME_TTL_MS`                                                                                  | `1800000`                                    | 组织远程执行 runtime 空闲回收 TTL（最小 60s）；只清理无活跃租约实例，服务关闭时全部回收                                                                                                                                  |

完整列表可在代码中搜索 `AGENT_IM_`。

**并行状态与生产启用说明**：默认 `laneSchedulerMode=off`、`featureState=p0_config_only`、
`effectiveParallelism=1`；`configuredParallelism` 只是配置，不代表正在并行。
生产并行只允许由 admin 批准后显式开启并重启加载：
① 界面：管理员在「设置 → 自动化与通知 → 并行执行」切换（写入 `state.policy.parallelismMode` 为 `production` 或 `off`，保存后需重启服务生效；`production` 会自动启用 BUS、共享记忆与工具门禁前置）；
② 环境变量（兼容/紧急回滚）：`AGENT_IM_BUS=1`、`AGENT_IM_LANE_SCHEDULER=production`、`AGENT_IM_SHARED_MEMORY=1`、`AGENT_IM_REQUIRE_TOOL_GATE=1`；`AGENT_IM_LANE_SCHEDULER=rollback` 始终优先。Gateway 还会校验
`featureState=p3_production`、共享记忆 `snapshot+ingestTurn`、TurnStore、
成本预算检查和节点/队列保护；任一项缺失即保持 `effectiveParallelism=1`，并在
`/api/health.laneScheduler` 返回 `missing`/`blockedReason`。只有支持 `multi_session &&
interrupt` 的本地 runtime 实际获得并行度；script、remote/peer/org 能力不足仍自动降级。
`/api/agents` 与 `/api/health` 分开展示 `configuredParallelism/effectiveParallelism/featureState`。
`AGENT_IM_REQUIRE_TOOL_GATE=1` 下，未开启 `toolGate` 且未关闭工具的 Agent 会被跳过（`unprotected_tools_blocked`）；`fullAccess=true` 是显式管理员信任决定，按设计绕过 toolGate，在生产并行中同样放行（并发工具副作用风险由管理员承担）。非 fullAccess 的受保护 Agent 仍需 `claude`/`codex` + `toolGate` 或 `toolsMode=off`。
`AGENT_IM_*PARALLELISM*` 配置非法时服务拒绝启动；agent API 非法值返回 400。

**紧急回滚**：不要把生产实例直接改成并行。先在隔离实例演练。生产活跃时，admin 先调用
`POST /api/admin/parallelism/rollback`（可选 `{reason,timeoutMs}`）：Gateway 停止新 slot，
等待/超时中断 active，保留 waiting/coalesced/pending inbox 和 `agentHome/memory/`；响应
`restartRequired:true` 后，将 `AGENT_IM_LANE_SCHEDULER` 改为 `rollback`（或 `off`）并重启。
以 `rollback` 启动时 `featureState=rollback`、`effectiveMode=off`、`effectiveParallelism=1`；
不删除记忆、队列或历史 turn；启动时会以串行模式恢复 `pending` inbox（含 drain 保留的
protected/coalesced 触发）各执行一次，不依赖人工重放，随后新串行消息继续按队列处理。
生产启用与重启后的回滚模式都必须重启加载。

**共享记忆（Slice D）说明**：每轮开始快照的 `memoryVersion` 捕获为 turn 的 `baseVersion`，
并从 `MemoryBroker.ingestTurn` 这一唯一写入入口提交；日志/提交/审计记录 `baseVersion`，
若提交时记忆已前进则仍按序追加并标记 `baseVersionStale`，同 key 后到者写 `supersedes`。
`sharedMemory=null`（`AGENT_IM_SHARED_MEMORY` 关闭）、`enabled:false`、broker 缺少
`snapshot/ingestTurn` 或 `MemoryBroker.close()` 都必须视为记忆门禁失败：Gateway 在 mock 与
production 模式都把 `effectiveParallelism` 强制为 1，并在 `/api/health.laneScheduler` 的
`missing` 报 `shared_memory`、`blockedReason` 报 `shared_memory_disabled` /
`shared_memory_unavailable` / `memory_broker_closed`、`memoryGateReason` 报对应原因，
同时写一次性 `parallel_degraded` 审计；关闭后的 broker 拒绝新提交
（`status=skipped, reason=broker_closed` 与
`memory_commit_failed{error=memory_broker_closed}`），已有日志不删除、不继续追加。
需要并行的 mock 测试必须显式注入可用 broker。

**Slice C（P2a）说明**：lane session registry 与能力门禁已合入；`mock` 仅用于
内部/MockRuntime，`production` 必须通过 P3-T4 gate；未通过时走旧串行路径并保持
`effectiveParallelism=1`。
只有同时支持 `multi_session && interrupt` 的 runtime 可通过并行门禁；script
以及缺少任一能力的 remote/peer/org runtime 自动降级为 1 并写审计。
Claude/CLI 持久进程只注入稳定的 `AGENT_IM_AGENT_ID`、`AGENT_IM_LANE_KEY`、
`AGENT_IM_SLOT_ID`，不注入 `AGENT_IM_TURN_ID`；中断后按原 lane 的 native
session id resume。代码合入需重启加载；生产是否并行由 P3-T4 gate 决定。

**Slice E（P2c）说明**：ToolGate hook 只向控制面发送稳定的
`agentId`、`laneKey`、`slotId`，不透传或信任子进程 `turnId`。mock lane
路径由 Gateway 的 `activeTurnByLane` 按 `agentId+laneKey` 解析唯一
`turnId/epoch` 并校验 slot↔lane 与 lease；缺 lane、槽位不匹配、歧义或
回合已取消时会 fail-closed，旧 pending/approved 审批转为 `stale` 并写
`approval_stale` 审计。默认 `off`/被门禁拒绝的串行路径保留旧的 agent-only 查询；
production gate 打开后按 lane 解析。代码合入需重启加载，默认仍 `effectiveParallelism=1`。

**Slice F（P3-T1/T2/T3）说明**：selfCheck 只有在 agent 所有 lane 空闲时才追加内部提示；
automation `agent.wake` 按 room/thread 进入目标 lane，`runId:actionIndex` 幂等且保留
内部可见性与 causation/防环。取消支持精确 `turnId` 或 `scope=agent`，room pause
覆盖全部 thread；runtime 替换先停止新派发并 drain 活跃 lane，超时才中断，随后关闭
旧 runtime 并回放 pending。TurnStore 新增 `parallelism/errorCode/usage/costUsd`，
审计新增 `turn_started/turn_finished/turn_interrupted`，`/api/agents` 暴露
`activeTurns/activeTurnCount`，`/api/health.laneScheduler` 暴露活跃/等待/合并与
node cap 指标。P3-T4 门禁默认关闭，默认仍 `effectiveParallelism=1`；代码合入需重启加载。

## 7. 认证、账号与 Secrets

- 默认 auth on；没有内置默认管理员账号/密码。推荐用 `init-instance.mjs` 初始化；若 `auth.json` 为空且用户不存在，服务器要求同时提供 `AGENT_IM_ADMIN_USER` 与 `AGENT_IM_ADMIN_PASSWORD`，否则拒绝启动并给出提示。
- 改密在设置页“账号安全”（保留当前 session、撤销其他）。忘记密码：停 app，删除 `auth.json`（会重建 admin/session；Matrix 身份不变），设置新密码后重启。用户管理与登录 session 见 [api-reference.md](api-reference.md)。
- `secrets.json` 保存 Matrix token/密码等，`state.json` 只存引用。首次迁移会自动备份 `state.pre-secrets-*.json.bak`；引用缺失会拒绝启动。回滚时用旧备份恢复 `state.json` 并可在 `AGENT_IM_SECRETS=disabled` 下启动。
- secret 文件与备份均按凭据保护（Unix 0600 / Windows ACL），不要提交到版本库。
- Session 默认无 TTL；设置 `AGENT_IM_SESSION_TTL_HOURS` 可加过期。

## 8. 备份与恢复

- 启动时若最近备份超过 24 小时，自动备份到 `app/data/backups/agentim-<timestamp>/`，保留最近 7 份。
- 手动备份：设置页“备份 → 立即备份”或 `POST /api/admin/backup`（admin）。
- 备份包含 state/tasks/goals/automations/automation-runs/turns/approvals/auth/secrets/gateway-state/node/peers/peer-events；不含 audit（用 `GET /api/audit/export` 导出）。
- 可选加密：设置 `AGENT_IM_BACKUP_KEY` 后备份为 `.enc`（AES-256-GCM，key 不在备份内）。解密：`AGENT_IM_BACKUP_KEY=... npm run restore:decrypt -- <backup-dir> <out-dir>`。
- 恢复：停 app → 备份当前 `app/data` → 把目标备份文件复制回 `app/data`（保留对应的 secrets）→ 启动 → 跑健康检查与 `npm run smoke`。

## 9. 审计与日志

- 审计追加写入 `app/data/audit.jsonl`；`GET /api/audit` 支持按 kind/agentId/turnId/taskId/roomId/eventId 过滤，`/api/audit/export` 下载 JSONL（admin，按租户过滤）。
- 启动时 `audit.jsonl` 超过阈值（默认 50MB）轮转为 `audit.jsonl.<ISO>`，保留 3 份。
- `/api/alerts` 汇总待处理审批、需关注任务、unknown turn、上下文/预算告警等；admin 可见系统日志计数。
- 日志：`app/data/server.log`（应用 stdout）、`server.err.log`（stderr）、gateway 日志、Tuwunel 日志；`scripts/agent-im-watch.ps1` 提供 Windows 下的简单守护/监控示例。

## 10. 排障

| 现象                     | 检查                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| 401 unauthorized         | 是否登录/会话过期；`/api/auth/me`；重新登录或检查 `auth.json`                                               |
| 429                      | 登录 5 次/10 分钟；写 API 限流；看 `Retry-After`                                                            |
| gateway 不 running       | `server.log`/`server.err.log`；Matrix token 是否有效；Tuwunel 8008 是否可达                                 |
| 重复回复                 | 是否有多个 app 同时 sync；只保留一个                                                                        |
| secrets missing          | 从 `secrets.json` 或备份恢复；不要手改 state.json                                                           |
| 媒体 403                 | 未登录或不属于对应房间（`/api/media` 需登录并校验 `canAccessRoom`）                                         |
| workspace 400            | 工作区路径必须是已存在的绝对目录                                                                            |
| 任务不派发               | owner 是否暂停、依赖是否完成、dueAt 时间、blocked/needsAttention                                            |
| 审批不阻塞工具           | 只有 Claude/Codex 执行前 hook 已接；其余 runtime 为合作式（见 [runtimes.md](runtimes.md)）                  |
| agent 长时间无输出被中断 | 看 `audit.jsonl` 的 `turn_stalled` 与 `server.log`；确认 runtime 是否发出进度事件；可调 `AGENT_IM_STUCK_MS` |
| 备份失败                 | 磁盘权限/空间；查看启动日志                                                                                 |

## 11. 升级

```bash
git pull
npm install
npm --prefix web install && npm --prefix web run build
npm run verify
```

1. 停 app（或优雅重启）；2. 备份 `app/data`；3. 部署新代码并构建 Web；4. 启动；5. 确认 `/api/health`、gateway running、跑 `npm run smoke`；6. 关注 state/auth/secrets 迁移日志。

## 12. 远程 Runtime Host

控制面可以登记外部 runtime host（`POST /api/hosts`，host token 只显示一次），host 通过 `GET /api/hosts/:id/turns/next` 拉取 turn、`POST /api/hosts/:id/turns/:turnId/events` 回传事件、`GET /api/hosts/:id/control-events` 轮询审批决策。示例客户端见 `scripts/runtime-host.mjs` 与 `app/remote-runtime.mjs`；host 不接触 Matrix token。

## 13. LAN 节点网络（同一安装包作为节点）

每个安装包都可以同时作为本地控制面/UI，以及其他节点可调用的执行节点（不需要单独安装 runtime host）：

1. 首次启动在 `<dataDir>/node.json` 生成持久 `nodeId`（`node_...`）与 Ed25519 密钥对；通过 `AGENT_IM_NODE_NAME` 设置显示名，多网卡时用 `AGENT_IM_NODE_ENDPOINT` 显式指定其他节点可访问的 `http://ip:port`。
2. 节点默认通过 UDP 组播 `239.255.42.99:47890` 广播自身并发现同网段节点（`AGENT_IM_NODE_DISCOVERY=disabled` 可关闭；发现不等于信任）。防火墙需允许该 UDP 端口；跨网段或组播被阻断时使用手动配对。
3. 管理员在 `设置 → 节点网络` 生成一次性 6 位配对码（2 分钟有效），在另一节点输入对方地址 + 配对码完成双向配对（Ed25519 proof + 每方向 token，保存在 `peers.json`）。
4. 新建/编辑 Agent 时选择 **运行位置**（本机 / 已配对节点）：`hostId=peer:<nodeId>` 时，控制面保留 Matrix 身份、房间、任务和审计；每个 turn 通过 `POST /api/peer/turn` 在对方节点执行。对方节点按自身的 `AGENT_IM_WORKSPACE_ROOT`（未设置为 `<dataDir>/peer-hosts/<发起节点>/`）创建 `<root>/peers/<发起节点>/agents/<agent>/` 工作区，不接收发起方的本地绝对路径；带 `taskId` 的 turn 使用 `<root>/peers/<发起节点>/tasks/<taskId>/`。
5. 限制：对方节点离线时其 agent/turn 不可用（任务保持 pending/blocked）；peer agent 支持 `claude`/`codex` 的 `toolGate`（执行节点通过控制面的 `peerUrl/api/agent-tools/gate` 回调审批，控制面地址需对执行节点可达且审批仍走控制面 UI/ApprovalStore）；显式 workspace 租约任务仍只支持本机 runtime host；native session 保存在执行节点，切换运行位置不会迁移。

### 13.1 组织节点执行（`hostId=org:<hostId>`）

- 通过「组织网络」加入同一联邦组织并处于 active 的 Host 会出现在新建/编辑 Agent 的「执行位置」中（`bootstrap.orgHosts`）；选择后 Agent 仍在本机创建（owner=创建者），runtime/workspace 通过签名 `POST /api/net/exec/turn` 在执行节点本地创建。
- 执行节点校验 `X-AgentIM-Host/Ts/Sig` 签名与共同组织（`sharedOrgIds`），执行时显式传 `cwd:null`，workspace 创建在 `AGENT_IM_WORKSPACE_ROOT/org-hosts/<发起节点>/agents/<agent>/`（未设置则为 `<dataDir>/org-exec-hosts/<发起节点>/agents/<agent>/`）；每次 turn 写 `org_host_exec_turn` 审计。
- 默认关闭：目标主机 admin 需在「组织网络 → 本机作为执行节点」开启并勾选允许的发起 host；`AGENT_IM_ORG_REMOTE_EXEC=0/1` 可强制关闭/开启（环境覆盖优先）；执行端按白名单清洗 agentConfig、限制每发起 host 并发，组织节点暂不支持 toolGate；执行节点离线时 turn 报错，不阻塞其他 Agent；组织网络仅用于通信/状态，不集中执行 Agent。
- **归属与管理权**：Agent 记录、Matrix 身份、`ownerId`（创建者）、`tenantId` 都在创建主机 A；A 的 owner、租户 admin 或拥有 `admin` grant 的用户可修改/删除它，普通用户按可见性/授权访问。执行主机 B 没有该 Agent 的本地记录，不能在 B 的 Agent 列表/设置里管理它；B 的管理员只能在基础设施层控制（`AGENT_IM_ORG_REMOTE_EXEC=0`、退出/移除组织 Host、停服务、清理本地文件）。
- **凭证与 token 计费**：runtime 进程在 B 上运行，使用 **B 本机的 CLI 登录/API Key/环境变量**（A 的环境变量和凭证不会传到 B）；模型 token/额度计入 B 的账号/套餐。A 只从事件流记录 usage/成本估算并用于 A 的预算/审计展示，不等于账单归属，也不会用 A 的凭证扣费；当前 B 侧尚无按 Agent/按发起主机的配额/白名单强制执行（后续需求）。
- **审计可见性**：A 侧审计/TurnTrace 包含消息、回合、工具调用、用量等（A 的 admin/owner 可看）；B 侧审计只记录 `org_host_exec_turn`（发起 hostId/agentId/runtime），但 B 管理员可直接读取本地 `org-exec-hosts/<A hostId>/...` 下的 system prompt、session 与 workspace 文件；因此加入同一组织的 Host 必须是受信任主机。
- **任务与环境（按执行节点 B 的环境）**：任务的 OS、已装 CLI/工具、网络、文件系统与 cwd 都以 B 为准；A 发往 B 时强制 `cwd:null`，B 创建 `<B_WORKSPACE_ROOT>/org-hosts/<A hostId>/agents/<agent>/`（或 `<dataDir>/org-exec-hosts/<A hostId>/...`），带 `taskId` 时用 `<...>/tasks/<taskId>/`。**task 若绑定了 A 的 workspaceId/路径，会在 A 侧被阻止（`remote_workspace_unsupported`）**，不会静默在空的远程目录执行；提示词/脚本中写死 A 的绝对路径在 B 上会失败。需要文件的任务请把仓库/文件放到 B（或共享存储），或改在本机执行。
- **删除**：删除 Agent 在 A 执行（离开房间、软删除记录、移除 runtime）；B 上的 workspace/session 文件不会自动清理（后续可加远程清理接口）；B 离线不影响 A 删除记录。

6. 跨节点任务/审批事件：与 peer-hosted agent 相关的 `task_*`/`approval_*`/`tool_gate` 审计事件会写入 `peer-outbox.json`，通过 `POST /api/peer/events` 投递到对方 `peer-inbox.json`（按 event id 幂等去重）；对方离线或重启时事件保留，peer ping 恢复/节点启动/收到对方来话时自动补发。`GET /api/peer/events` 可由管理员查看本节点收到的事件。

## 14. 节点联邦配置辅助（可选）

对于希望每个节点运行独立 Tuwunel homeserver 的部署，提供 `scripts/setup-node-federation.mjs` 自动生成配置包：

```bash
node scripts/setup-node-federation.mjs \\
  --server-name node-a.agentim.local --host 192.168.1.12 \\
  --dns-server 192.168.1.53:53 --out dist/federation-node-a
```

脚本会生成/复用私有 CA、签发带 SAN 的节点证书、写入可直接使用的 `tuwunel.toml`（`[global] server_name`/`database_path`、`[global.http.listen]` 8008+8448、`[global.tls]`、`[global.registration]`、`[global.network.dns]`、去掉 RFC1918 的 `ip_range_denylist`），并输出 `federation-plan.json`、`ca.crt`（分发给其他节点信任）与 DNS 记录；Linux 上可加 `--install-ca` 安装到系统信任库。该流程已在双 Tuwunel 局域网联邦 spike 中验证（见 [node-network-design.md](node-network-design.md) §4.1）。

## 15. Matrix 局域网联邦（org-network 自组网，应用内自动管理）

`AGENT_IM_ORG_NETWORK=1` 的 host 若使用非 `localhost` 的 `server_name`（例如 `node-a.agentim.lan`），应用启动时会自动启用 Matrix 联邦：生成/复用私有 CA 与节点证书、按组织账本同步各 host 的 `matrixServerName`/`matrixCaCert`、更新 `federation/ca-bundle.pem` 并在变化时重启 Tuwunel，同时提供本机 DNS 应答（Linux）或写入 dnsmasq hosts 文件（Windows/WSL）。

**首次部署（两台 Linux 主机示例）**

```bash
# 1) 初始化联邦资产与 Tuwunel 配置（每个 host 唯一且固定的 server_name）
node scripts/federation-setup.mjs --data-dir /srv/agent-im/data \
  --server-name node-a.agentim.lan \
  --registration-token "$REG_TOKEN" --http-port 8008 --federation-port 8448 --dns-port 5353

# 2) Tuwunel 使用生成的配置与 CA bundle（systemd 单元片段）
#    Environment=SSL_CERT_FILE=/srv/agent-im/data/federation/ca-bundle.pem
#    ExecStart=/opt/tuwunel/usr/sbin/tuwunel -c /srv/agent-im/data/federation/tuwunel.toml

# 3) 用同一个 server_name 初始化实例并启动应用
node scripts/init-instance.mjs --server-name node-a.agentim.lan \
  --homeserver http://127.0.0.1:8008 --username admin --password '<password>' \
  --registration-token "$REG_TOKEN" --out /srv/agent-im/data

# 4) 应用环境变量（federation 自动启用）
#    AGENT_IM_ORG_NETWORK=1
#    AGENT_IM_ALLOWED_ORIGINS=http://node-a.agentim.lan:8790   # 或使用 IP/可访问地址
#    AGENT_IM_TUWUNEL_RESTART_CMD="sudo -n /usr/bin/systemctl restart tuwunel"  # 需给运行用户 NOPASSWD 授权
```

- 需要放行的端口：UDP `47890`（自组网发现）、TCP `8448`（Matrix 联邦，TLS）与应用端口（如 `8790`，可配 `AGENT_IM_NODE_ENDPOINTS` 只宣告实际可达地址）。
- Ubuntu 桌面若启用 `avahi-daemon` 会占用 UDP `5353`，可停用 `avahi-daemon`/`avahi-daemon.socket` 或设置 `AGENT_IM_FEDERATION_DNS_PORT` 并同步到 `AGENT_IM_FEDERATION_*` 配置。
- OpenSSL 不在 PATH 时可用 `AGENT_IM_OPENSSL_BIN` 指定；`AGENT_IM_FEDERATION=0` 可关闭自动联邦。
- **Windows + WSL2 部署**：Tuwunel 运行在 WSL 中时设置 `AGENT_IM_FEDERATION_WSL=1`（配置内证书路径按 `/mnt/<盘符>/...` 生成），
  app 会在宿主 LAN IP 上为联邦端口启动 TCP 透传代理；WSL 内用 dnsmasq 读取
  `data/federation/dns-hosts/agentim.hosts`（如 `port=5353`、`listen-address=127.0.0.1`、`hostsdir=/mnt/<盘符>/<data>/federation/dns-hosts`），并设置
  `AGENT_IM_FEDERATION_DNS_BIND=off`、`AGENT_IM_FEDERATION_DNS_RELOAD_CMD` 在 hosts 变化时执行 `kill -HUP`。
- 两台 host 都启动后：管理员在任一节点的「组织网络」页创建组织并邀请发现的另一台 host，对方界面确认加入；两端 CA bundle
  与 DNS 记录自动更新，随后通讯录即可跨主机私聊、建群、@ 远程 Agent；把远端 Agent 设为任务 owner 后任务派发/完成也会经联邦同步。
- 已知限制：`server_name` 首次启动后不可更改（旧 `localhost` 实例需重新初始化）；组织管理的高级操作（团队/admin 多数签名/policy/移除成员）
  由 `/api/dec/orgs/:id/*` 提供，Matrix UI 在独立「组织网络」页面暴露成员设为管理员/成员、移除成员、移除 Host、绑定本机 Host、以及本机远程执行授权策略；guests 仅保留实验性 API 签名登录验证（登录页入口已下线，scope 尚未生效）。
- 配套脚本：`scripts/clone-master-identity.mjs`（同一 master 绑定多台 host：复制 master 身份与组织账本，不复制 host 密钥，
  目标 host 启动后点击「绑定本机 Host」）、`scripts/migrate-to-federation.mjs`（旧 `localhost` 实例导出归档并生成新联邦资产）、
  `scripts/install-linux-service.mjs`（生成/安装 systemd 单元，`--install` 写入 `/etc/systemd/system`）。

## 16. Lite / standalone 去中心化模式与打包

main 分支内置 standalone 去中心化 host 的启动与恢复入口（正式 Lite 便携发行使用 `lite` 分支的 UI/打包器；完整对照见 [matrix-vs-lite.md](matrix-vs-lite.md)）：

```bash
# 启动 standalone host（无需 Matrix/Tuwunel）
node scripts/decentralized-node.mjs      # 或 npm run decentralized:node
# 可选环境变量：
#   AGENT_IM_DATA_DIR（默认 app/data）、AGENT_IM_PORT/PORT（默认 8790）、AGENT_IM_BIND（默认 0.0.0.0）
#   AGENT_IM_NODE_ENDPOINT、AGENT_IM_NODE_NAME、AGENT_IM_WORKSPACE_ROOT
#   AGENT_IM_SYNC_MS（默认 2000；0 关闭自动同步）、AGENT_IM_DISCOVERY=0（关闭 UDP 发现）
#   AGENT_IM_TLS_KEY + AGENT_IM_TLS_CERT（HTTPS）、AGENT_IM_KEY_PASSPHRASE（私钥落盘加密）
#   AGENT_IM_DECENTRALIZED_WEB（默认 web/decentralized）

# 备份与恢复（也可用 /api/dec/export?identities=1 与 /api/dec/import）
node scripts/decentralized-restore.mjs --backup backup.json --data-dir app/data [--identities]
```

- UI：默认托管 `web/decentralized`（组织/房间/任务/Agents/审批/审计备份；访客页签标注实验）；lite 分支打包后使用适配过的 React `web/dist` 便携 UI。
- 安全默认：独立节点默认绑定 `127.0.0.1`；非 loopback 绑定必须设置 `AGENT_IM_DEC_API_TOKEN`（启动时强制），`/api/dec/*` 与 legacy `/api/*` 需要 `Authorization: Bearer <token>`（guest challenge/login/me 例外）；`/api/dec/export` 在线导出不包含 master/host/Agent 私钥；损坏的 `state.json` 启动时报错并保留 `.corrupt-*` 备份，不再静默清空覆盖。
- 数据目录：`<dataDir>/decentralized/`（master/host 身份、state.json、org/room/task 事件、blob、audit）；备份整个数据目录或使用导出，勿与 Matrix 模式数据目录混用。
- 知识库：`app/role-knowledge/` 随包分发；Matrix app 的 per-agent `agents/<name>/knowledge` 机制不适用于 standalone host（见 [knowledge-management.md](knowledge-management.md)）。

### 打包与校验

| 命令/脚本                                                                                                                | 产物                                                           | 说明                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `node scripts/package-server.mjs --out dist/server-xxx [--no-node]` + `scripts/verify-package.mjs --dir ...`             | `dist/server-xxx`（34+ 文件 checksums）                        | 单 server 包：rolldown 打包 server/gateway/init、web/dist、role-knowledge、tool-gate hook；`verify:package` 校验 sha256 |
| `npm run package:matrix`（`package-matrix.mjs --out dist/matrix-node --rootfs dist/matrix-build/tuwunel-rootfs.tar.gz`） | `dist/matrix-node`（含 checksums/package-manifest）            | 含 Node runtime、server bundle、web/dist、Tuwunel WSL2 rootfs（含 dnsmasq/hostname/mount）、Windows OpenSSL/openssl.cnf、自动局域网 Matrix 联邦启动（唯一 server_name、CA/8448/WSL DNS）、start/stop/enable-wsl/enable-lan-firewall 脚本 |
| `npm run package:matrix-installer`                                                                                       | `dist/agent-im-matrix-setup.exe`（约 80MB）                    | Inno Setup 6 编译；未签名；构建前要求 package 的 `app/data` 为空                                                        |
| lite 分支 `npm run package:decentralized` / `package:decentralized-installer`                                            | `dist/decentralized-node` / `agent-im-decentralized-setup.exe` | 去中心化便携包（bundle `decentralized-node.mjs` + web + role-knowledge + 可选 Node）                                    |

## 17. 通知与告警运维

- 触发源：`/api/feedback` 创建 high/critical issue、LogPatrol 高严重度日志问题、任务阻塞/等待/失败、Runtime Host 上下线等通过 `OperatorNotifier` 发送（`app/notify.mjs`）。
- 配置（管理员设置页「运营 / 通知」或 `PATCH /api/settings` → `policy.operator`）：
  - `roomId`：在指定房间发 `[severity] title\ntext` 消息；
  - `webhookUrl` + `webhookType`：`generic` 发送 `{source:"agent-im",title,text,severity,issueId,at}` JSON；`feishu` 发送 `{msg_type:"text",content:{text}}`；
  - `email`：SMTP 邮件（需 `AGENT_IM_SMTP_*` env）。
- SMTP：465 隐式 TLS / 587 STARTTLS / 明文内网中继；`AUTH LOGIN`（USER/PASS 可选）；凭据只在服务 env，不进状态/日志/提示；发送失败不阻塞 issue 创建（notifier 捕获并返回 attempts）；验证方式：本地/远端 SMTP sink + 真实 Ethereal 587 STARTTLS + IMAP 收件确认。
- 桌面通知是浏览器端能力（用户授权 + 设置页开关 + localStorage）；后台标签有未读消息时调用浏览器 `Notification`（操作系统弹窗由浏览器/OS 控制）。
- 故障排查：`/api/issues` 查看 issue、日志巡检与 runtime 状态（`server.log`/`server.err.log` 行数）、`/api/health`、`GET /api/alerts`。

## CI（Gitee Go）

Gitee Go 流水线定义位于 `.workflow/pr-pipeline.yml`（PR 目标 main 触发）与 `.workflow/main-pipeline.yml`（push main 触发），通过 `execute@docker` 步骤使用 `node:22.12.0-bookworm` 镜像（满足项目 Node ≥ 22 与 Vite 8 要求；`build@nodejs` 内置版本过旧）执行依赖安装、脱敏扫描、lint、app/engine 测试与 web 构建。需在 Gitee「服务 → Gitee Go」关联/启用；PR 触发读取源分支最新提交的 `.workflow`。
**Matrix Windows 安装包 WSL2 排障**：若 `start.cmd` 报 `HCS_E_SERVICE_NOT_AVAILABLE` 或 `wsl --import` 失败：以管理员运行安装目录下 `enable-wsl.cmd`（启用 WSL 与 Virtual Machine Platform、设置 hypervisorlaunchtype auto、安装 WSL2 内核），重启 Windows；确认 BIOS/UEFI 已开启 Intel VT-x/AMD-V；若当前 Windows 运行在虚拟机内，请在宿主虚拟机设置中开启嵌套虚拟化；重启后用 `wsl --status` 与 `systeminfo` 的 Hyper-V Requirements 复核。原始错误写入 `app/data/wsl-error.txt`。

## 18. Matrix 通信中枢（R-HUB-01 完整实现）

- 角色：`AGENT_IM_ROLE=hub` 独立进程/数据目录/主机；`edge` 保持本地执行并通过 `/api/hub/*` 与本机 `HubClient` 接入；未设置 `AGENT_IM_ROLE` 行为不变。hub 红线：不创建 Store/gateway/runtime/turn/workspace/peer/exec/toolGate，非 hub API 返回 403 `hub_role_forbidden` 并写 `hub_redline_denied` 审计。
- Hub 关键配置：`AGENT_IM_HUB_ID/ORG_ID/EPOCH/ENDPOINT/SERVER_NAME/HOMESERVER/CERT_FINGERPRINT/ADMIN_TOKEN/MAX_EVENTS/RATE_PER_MINUTE/PRESENCE_TTL_MS/DIRECTORY_STALE_MS/ANCHOR_MODE/ANCHOR_STALE_AFTER_MS/ANCHOR_DEGRADE_AFTER_MS/RELAY_PORT/RELAY_ROUTES`，多级再加 `AGENT_IM_HUB_PARENT/PARENT_ID/PARENT_PUBLIC_KEY/ATTACH_INVITE_ID/ATTACH_INVITE_CODE/PARENT_SYNC_MS`。完整清单与端点契约见 [hub-mode-selection.md](hub-mode-selection.md)。
- Edge 关键配置：`AGENT_IM_ROLE=edge`，`AGENT_IM_HUB_URL`（或 `ENDPOINT`）、`AGENT_IM_HUB_ID/PUBLIC_KEY/CERT_FINGERPRINT`、`AGENT_IM_HUB_INVITE_ID/INVITE_CODE`、`AGENT_IM_HUB_MODE=shadow|primary|mesh-only`、`AGENT_IM_HUB_ANCHOR_MODE`、`AGENT_IM_HUB_SHADOW_WINDOW_MS`、`AGENT_IM_HUB_STABLE_WINDOW_MS`、`AGENT_IM_HUB_STRICT_SSRF`。边缘会先校验组织账本 `org.hub.set`（hubId/公钥/endpoint/指纹）以拒绝和账本不一致的 hubHint。
- 管理：`GET /api/hub/status`；`POST /api/hub/attach|sync|reconcile|cutover|mode|rollback|anchor`（host admin）。切换流程：`shadow` 对账通过（无 missing/divergent/unsupported、窗口满足、锚点就绪）后 `cutover`/`mode=primary`；异常自动降级 mesh fallback 并写审计；回滚 `mode=mesh-only`。
- CA/模式 F：`scripts/hub-ca-issuer.mjs root|delegate|csr|issue|verify`（根离线、issuer 独立目录、leaf 90 天/双钉 7 天/吊销），`scripts/fed-gateway.mjs --config <json>` 启动本地分流 TLS 钉定网关（出/入站），hub 可用 `AGENT_IM_HUB_RELAY_PORT/ROUTES` 启动严格 SNI L4 relay。未部署网关时不宣称模式 F 按主机钉定。
- 备份恢复：`node scripts/hub-backup.mjs --data-dir <dir> --out <file>` / `--endpoint <url> --admin-token <token>`；`node scripts/hub-restore.mjs --backup <file> --data-dir <dir>`（保持 hubId/epoch/队列，拒绝混写 edge 目录与 CA 私钥）。边缘 hub 状态文件纳入 `POST /api/admin/backup`。
- 压测：`node scripts/hub-loadtest.mjs --edges 20 --events 500 --out-json report.json --out-md report.md`（临时目录/随机端口，输出延迟 p50/p95/p99、内存/磁盘/队列，脱敏报告）。
- 验证：`node --test app/test/hub-p1.test.mjs app/test/hub-p2.test.mjs app/test/hub-p3.test.mjs app/test/hub-fed.test.mjs`。

### 三面板（R-UI-THREEPANE-01）补充

右侧面板五类内容（讨论/活动/消息详情/文件预览/会话内搜索）完整；会话内搜索结果行提供次级「详情」打开消息详情快照（未加载消息显示快照提示与「加载并定位」），跳转定位/根消息缺失提示同时显示在搜索面板内。验证：`node --test app/test/right-panel.test.mjs app/test/search-jump.test.mjs app/test/search-ui-helpers.test.mjs app/test/search-route.test.mjs` 与 `npm --prefix web run build`。
