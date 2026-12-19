# Agent 跨对话并行 P4 实机验收与回滚演练方案

日期：2026-12-19  
依据：[agent-concurrency-design.md](agent-concurrency-design.md) v0.4 §10.8/§11 B7、
[agent-concurrency-impl-plan.md](agent-concurrency-impl-plan.md) §7、issue-log IM-127/131/133/134/137。  
状态：**筹备稿（P4 准备）**；只定义方案与隔离脚本，不改产品实现、不重启 8791、不动生产数据。  
范围：P4-T1 7 项实机矩阵、P4-T2 回滚演练、管理员操作清单、隔离夹具脚本
`scripts/parallel-live-verify.mjs` 骨架。

## 0. English executive summary

This document is the readiness plan for P4 live verification and rollback drills of
the parallel agent work (design v0.4). It lists the 7 matrix scenarios with
preconditions, isolated fixture, exact operations/commands, expected output, pass
criteria, evidence paths and cleanup, plus a rollback drill from `p3_production`
to serial/p2 with drain and retention checks. **Production 8791 is never touched**:
all runs use an isolated loopback instance, isolated `AGENT_IM_DATA_DIR`, dedicated
test rooms/agents and a clean admin shell. P3-T4 (production feature gate) is still
pending independent acceptance/admin approval, but its enable/rollback switch names
and gates are now defined below. `scripts/parallel-live-verify.mjs` is
dry-run by default, refuses production ports 8790/8791 and non-loopback hosts,
reads credentials only from env (never prints them), and covers scriptable
structural checks (feature state, agent/effective fields, active-turn caps, memory
seq/commit/profile files, audit evidence, restart/rollback comparisons); interactive
timeline/approval/PID observations remain explicit manual items.

**Homeserver modes and cleanup (2026-12-19, admin decision):** the launcher has
three explicit modes: (a) **isolated** — a dedicated loopback homeserver (not
8008) whose actual `server_name` matches `-ServerName` (e.g. `localhost`);
(b) **shared** — only with `-AllowSharedHomeserver` plus the matching
`-ServerName` (admin authorized the production Tuwunel at
`http://127.0.0.1:8008`, `server_name=wdpc00066.agentim.lan` as a **NON-ISOLATED**
Matrix relay; only p4-* identities/rooms are allowed and must be cleaned);
(c) **service-only** — `-ServiceOnly`, no Matrix registration/fixtures, for
health/restart/rollback checks only. `scripts/init-instance.mjs` and the launcher
verify `server_name` before registering any user; port 8008 is refused unless
`-AllowSharedHomeserver` is present. `scripts/p4-cleanup-shared.mjs` lists
p4-* users/rooms (dry-run by default, requires a server-admin token from env,
refuses any room with non-p4 members) and deletes them only with
`--execute --confirm-cleanup`; the leftover `@p4-admin` registration from the
failed trial and p4-human/p4-agent-*/p4-room-* are included. Local `P4_ROOT`
cleanup remains stop + archive + remove after review.

## 1. 硬性安全规则（所有角色）

1. **不自行重启 8791**：P4 只能由 admin 在清洗环境、独立端口/独立数据目录的隔离实例上执行；agent 不得从自己的 shell 启动/停止生产实例。
2. **不连接生产**：隔离实例必须 `127.0.0.1:<空闲端口>`，禁止 8790/8791；不得复用生产 `app/data`、生产 workspace、生产 Matrix 房间/令牌。
3. **专用夹具**：在隔离实例内创建专用测试 agent（Claude/Codex 实机 CLI，`parallelism=2`，`toolGate`/shared memory 按需开启）、专用测试 human、专用房间 A/B/C 与专用 workspace 目录（放标记文件）；结束后清理。
4. **不打印密钥**：登录密码/Token 只从环境变量或 admin 终端输入，不上屏/不落盘到证据；审计与证据中不复制私聊原文或工具输入。
5. **前置门禁未满足就停止**：P3-T4 未验收或 admin 未批准前，P4 不开始；脚本 live 模式也会 fail-closed（`featureState`/`effectiveMode` 不符即 FAIL）。
6. **先备份再演练**：P4-T2 rollback 前备份隔离 `AGENT_IM_DATA_DIR`（含 `turns.json`、`gateway-state.json`、`agentHome/memory/`、`audit.jsonl`、`approvals.json`），备份放隔离目录。
7. **重启后按 IM-87 先检查工具/PowerShell 清单再放行**；不确认清单不放行生产或后续操作。

## 2. 当前前置状态与实际开关（P3-T4 已实现，待独立验收/admin 批准）

- 已落地并验收：P0.5（IM-92）、Slice A（IM-116）、Slice B（IM-121）、Slice C（IM-127/134）、
  Slice D（IM-133，feature `AGENT_IM_SHARED_MEMORY=1` 默认关闭）、Slice E（IM-131/137）、
  Slice F（P3-T1/T2/T3，codex 进行中）。
- P3-T4 代码门禁已实现但默认关闭：`AGENT_IM_LANE_SCHEDULER=production` 本身不会绕过；
  必须同时满足 bus、shared memory `snapshot+ingestTurn`、`AGENT_IM_REQUIRE_TOOL_GATE=1`、
  `turnStore`、成本检查、节点/队列保护及 runtime `multi_session && interrupt`。
- admin 在隔离实例显式启用时设置 `AGENT_IM_BUS=1`、`AGENT_IM_LANE_SCHEDULER=production`、
  `AGENT_IM_SHARED_MEMORY=1`、`AGENT_IM_REQUIRE_TOOL_GATE=1`、节点/agent 上限并重启。
  `/api/health.parallelism.featureState` 应为 `p3_production`，`/api/health.laneScheduler`
  的 `configuredMode/effectiveMode` 为 `production` 且 `effectiveParallelism>1`；
  门禁缺失时 featureState 保持 `p2_sessions_memory` 或更低、effective=1，并在 `missing`
  中给出原因。`/api/agents` 的 configured/effective/featureState 必须分别核对。
- P3-T4 当前不提供额外切换 API；启用/回滚均用 env + admin 重启。任何情况下不允许把
  “配置默认 2”当“effective=2”。

## 3. 隔离实例与夹具

### 3.1 隔离实例（admin 在清洗 shell 启动，不经过 agent shell）

- 目录：`<P4_ROOT>`（如 `C:/Users/<admin>/AppData/Local/Temp/agent-im-p4-<run-id>`），
  `AGENT_IM_DATA_DIR=<P4_ROOT>/data`，不指向 `app/data`。
- 端口：空闲 loopback 端口（例如 18991），不是 8790/8791。
- 必要环境（与实际部署一致的项保持）：`AGENT_IM_HOST=127.0.0.1`、`PORT=<free>`、
  `AGENT_IM_DATA_DIR=<P4_ROOT>/data`、`AGENT_IM_BUS=1`、`AGENT_IM_WEB_DIST=web/dist`、
  `AGENT_IM_AUTH=enabled`、`AGENT_IM_SECRETS=enabled`、`AGENT_IM_NODE_DISCOVERY=disabled`、
  `AGENT_IM_NODE_ENDPOINT=http://127.0.0.1:<free>`、`AGENT_IM_PEER_PING_MS=0`、
  `AGENT_IM_AGENT_SELF_CHECK_MS=0`、`AGENT_IM_AGENT_PARALLELISM=2`、
  `AGENT_IM_NODE_PARALLELISM=2`、`AGENT_IM_LANE_SCHEDULER=production`、
  `AGENT_IM_SHARED_MEMORY=1`、`AGENT_IM_REQUIRE_TOOL_GATE=1`、`AGENT_IM_WRITE_RATE_LIMIT=1000`。
- 起停命令由 admin 在隔离目录内执行（PowerShell 示例，凭据不落盘不打印）：
  `$env:PORT="18991"; $env:AGENT_IM_DATA_DIR="<P4_ROOT>/data"; ...; node app/server.mjs`
  启动后 admin 先访问 `http://127.0.0.1:18991/api/health` 确认 `ok=true,running=true`；
  停止用 Ctrl+C / 结束该隔离 PID（不得 taskkill 8791）。
- 真实 CLI 依赖隔离 Matrix：使用隔离 homeserver 或 P4 专用测试 homeserver/夹具（与生产分离）；
  测试 human 用专用账号（`AGENT_IM_P4_USER/PASSWORD` 从 admin 环境传入，不写入文档/报告）。
- 隔离实例的 `agents/<name>/workspace` 放夹具标记文件（如 `p4-marker-a.txt`），验证 agent 没有读写生产 workspace；测试结束连同 `AGENT_IM_DATA_DIR` 一起归档/删除。

### 3.2 夹具清单（在隔离实例创建）

| 夹具 | 用途 | 关键配置 |
|---|---|---|
| `p4-agent-a`（Claude 实机） | 并发/记忆/取消/cap/toolGate | runtime=claude、parallelism=2、写工具角色（如 coder）、toolsMode=template、fullAccess=false、toolGate hook 启用、workspace=隔离目录 |
| `p4-agent-b`（Codex 实机） | 第二实机 runtime 对照（可选但建议） | runtime=codex、parallelism=2、写工具角色、toolsMode=template、fullAccess=false、toolGate hook 启用 |
| `p4-human` / admin | 发送触发与审批决策 | 测试账号，仅隔离实例 |
| 房间 A `p4-room-a`、B `p4-room-b`、C `p4-room-c` | 并发/记忆 raw 隔离/容量排队 | 成员：p4-human + 目标 agent；C 用于第三 lane/cap 场景 |
| 标记文件 | 验证 workspace 隔离 | 仅位于隔离 `agents/<name>/workspace` 与 `AGENT_IM_P4_TASK_ROOT` |

### 3.3 P4 实例一键脚本（admin 清洗 shell；不包含重启 8791）

- 文件：`scripts/p4-isolated-start.ps1`、`scripts/p4-isolated-stop.ps1`、`scripts/p4-cleanup-shared.mjs`、`scripts/init-instance.mjs`（server_name 预检）。脚本只读写 `P4_ROOT`（默认 `%TEMP%\agent-im-p4-<runId>`），拒绝 `PORT=8790/8791`、拒绝仓库 `app/data`（含子路径）作为 `P4_ROOT`，不打印任何密码/Token。**重启 8791 仍按单独流程（IM-87；清洗 shell）执行，不在本脚本内。**
- **三种模式（显式选择；`-DryRun` 默认只打印计划，`-Execute` 才启动）**：
  1. **隔离 homeserver（推荐用于严格隔离，`matrixMode=full`）**：另起一个独立 loopback homeserver（非 8008，例如 `http://127.0.0.1:18008`）、`server_name=localhost`、独立 registration token；在清洗 shell 设置 `$env:AGENT_IM_P4_MATRIX_TOKEN`（勿上屏/入库），运行
     `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/p4-isolated-start.ps1 -RunId p4-run2 -Port 18991 -Homeserver http://127.0.0.1:18008 -ServerName localhost -Execute`
     （脚本拒绝 8008/8790/8791；`-Execute` 先 `GET /_matrix/key/v2/server`（失败回退 `/_synapse/admin/v1/server_version`）预检 `server_name` 必须等于 `-ServerName`，不一致/缺失/不可达即 `REFUSED:` 且不创建目录/不注册用户；`init-instance.mjs` 自身也在注册前执行同一预检）。
  2. **共享生产 Tuwunel（admin 2026-12-19 01:51 明确授权的非完全隔离模式，`matrixMode=shared`）**：必须显式 `-AllowSharedHomeserver` + 匹配的 `-ServerName wdpc00066.agentim.lan` + `-Homeserver http://127.0.0.1:8008`；脚本/计划输出显著打印 `WARNING: SHARED HOMESERVER MODE (NON-ISOLATED)`。隔离的仍是 Agent IM `dataDir`/workspace/并行调度；Matrix 身份与房间使用 `p4-*` 前缀，测试后必须清理。未带 `-AllowSharedHomeserver` 时 8008 一律拒绝；`-ServerName localhost` 在共享模式拒绝。完整命令（清洗 shell，从工作树执行；token 仅从现有生产 `secrets.json` 读入 env，不打印）：
     ```powershell
     Set-Location 'D:\leisure\agent-im-wt\matrix-federation'
     $sec = Get-Content 'D:/leisure/agent-im/app/data/secrets.json' -Raw | ConvertFrom-Json
     $env:AGENT_IM_P4_MATRIX_TOKEN = $sec.secrets.PSObject.Properties['matrix.registrationToken'].Value
     powershell -NoProfile -ExecutionPolicy Bypass -File scripts/p4-isolated-start.ps1 -RunId p4-run2 -Port 18991 -Homeserver http://127.0.0.1:8008 -ServerName wdpc00066.agentim.lan -AllowSharedHomeserver -Execute
     ```
     （先去掉 `-Execute` 即 dry-run 看计划；若不想读生产文件，可在清洗 shell 手动安全设置 `$env:AGENT_IM_P4_MATRIX_TOKEN`，不要在聊天/日志/证据里显示该值。）
  3. **ServiceOnly（`matrixMode=service-only`）**：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/p4-isolated-start.ps1 -RunId p4-run2 -Port 18991 -ServiceOnly -Execute`；不连 Matrix、不注册用户、不创建夹具，只生成占位隔离 state 并起服务，供 health/重启/rollback 子集检查；M1–M6 真实 CLI 矩阵需要模式 1 或 2。`-ServiceOnly` 不能与 `-Homeserver`/`-AllowSharedHomeserver`/`-MatrixMode full` 混用（直接 `REFUSED:`）。
  - `-SelfTest` 静态自检端口/路径/URL/模式拒绝规则（不启动、不生成密钥）；`-SkipFixtures` 只起服务；`-ReuseExisting` 仅用于明确复用已有隔离目录。
- 启动脚本行为：清洗进程 env（移除全部 `AGENT_IM_*` 后只注入本计划隔离集：`AGENT_IM_HOST=127.0.0.1`、`PORT`、`AGENT_IM_DATA_DIR=<P4_ROOT>/data`、`AGENT_IM_BUS=1`、`AGENT_IM_WEB_DIST`、`AGENT_IM_AUTH=enabled`、`AGENT_IM_SECRETS=enabled`、`AGENT_IM_NODE_DISCOVERY=disabled`、`AGENT_IM_NODE_ENDPOINT=http://127.0.0.1:<port>`、`AGENT_IM_PEER_PING_MS=0`、`AGENT_IM_AGENT_SELF_CHECK_MS=0`、`AGENT_IM_AGENT_PARALLELISM=2`、`AGENT_IM_NODE_PARALLELISM=2`、`AGENT_IM_LANE_SCHEDULER=production`、`AGENT_IM_SHARED_MEMORY=1`、`AGENT_IM_REQUIRE_TOOL_GATE=1`、`AGENT_IM_WRITE_RATE_LIMIT=1000`；同时剥离 `CLAUDECODE/CLAUDE_*` 会话变量与带方括号的模型别名）。Matrix 模式（full/shared）调用 `scripts/init-instance.mjs` 生成实例 `state.json`（口令随机、仅经子进程 env 传递；注册前预检 server_name）；后台启动 `node <worktree>/app/server.mjs`，PID 写 `<P4_ROOT>/server.pid`（并写 `<P4_ROOT>/instance.json`，含 `matrixMode`/`sharedHomeserver`），轮询 `/api/health` 直到 `ok=true && running=true && parallelism.featureState=p3_production && laneScheduler.effectiveMode=production`；失败输出日志路径与停止提示。ServiceOnly 只创建占位 `state.json`/`secrets.json`，不联网不注册。
- 夹具（full/shared 且未 `-SkipFixtures`，通过实例 admin API）：随机口令 admin 与 `p4-human`（写入 `<P4_ROOT>/secrets.local.json`，ACL 仅当前用户，stdout 不打印）；`p4-agent-a`（claude、parallelism=2、templateId/role coder、toolsMode=template、fullAccess=false、toolGate=true、workspace 指向 `<P4_ROOT>/data/agents/p4-agent-a/workspace`）；`p4-agent-b`（codex，可选；失败记 WARN/SKIP）；房间 `p4-room-a/b/c`（由 p4-human 创建并邀请 p4-agent-a，`speakingMode=lead`）；生成 `agents/p4-agent-a|b/workspace/p4-marker-*.txt`；结果写 `<P4_ROOT>/fixtures.json`。共享模式共享的只是 Matrix 传输（账号/房间名均为 `p4-*`），不得复用生产数据目录/workspace/房间。
- 停止（默认 `-DryRun`，`-Execute` 才结束）：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/p4-isolated-stop.ps1 -RunId p4-run2 -Execute`（或 `-P4Root <path>`）。只读取该目录 `server.pid`/`instance.json`，校验 PID 命令行属于该 worktree 的 `app/server.mjs`、端口非 8790/8791 且监听者位于同一进程树，再仅结束该隔离树（`Stop-Process`），失败则拒绝；绝不以名称/通配符匹配或结束 8791/8790；停止不会自动删 Matrix 账号/房间。
- **清理（Matrix `p4-*` 目标；先列出确认，再删除）**：`scripts/p4-cleanup-shared.mjs` 默认 dry-run，仅 loopback、拒绝 8790/8791；8008 须显式 `--allow-shared-homeserver`；校验 `--server-name` 必须与 homeserver 实际 `server_name` 一致；从环境变量读 Matrix server-admin 凭据（`AGENT_IM_P4_MATRIX_ADMIN_TOKEN`，或 `AGENT_IM_P4_MATRIX_ADMIN_USER`+`AGENT_IM_P4_MATRIX_ADMIN_PASSWORD`；不打印、不接受命令行明文）；仅匹配本 server 的 `@p4-*` 本地用户和名称/别名以 `p4-` 开头的房间；若房间存在非 `p4-*` 成员则列入 `blockedRooms` 并拒绝执行；删除使用 Tuwunel Synapse Admin API（`DELETE /_synapse/admin/v1/rooms/<id>` purge + `POST /_synapse/admin/v1/deactivate/<id>` erase），不触碰其他用户/房间。
  - 本次失败实测已产生的生产 Tuwunel 账号 **`@p4-admin:wdpc00066.agentim.lan`** 在清理范围内；后续 shared 运行还会产生 `p4-human`、`p4-agent-a`、`p4-agent-b` 及 `p4-room-a`/`p4-room-b`/`p4-room-c`（均前缀 `p4-`）。本地 `%TEMP%\agentim-p4-p4-run1` 只含随机本地 secrets，未启动实例；不要贴出其内容。
  - 清理步骤（清洗 shell；必须提供 Tuwunel server-admin 凭据到 env，勿粘贴到聊天）：
    ```powershell
    Set-Location 'D:\leisure\agent-im-wt\matrix-federation'
    # 例如从 Tuwunel 服务器管理员获取 admin access token 后只设置到环境变量（不打印）
    $env:AGENT_IM_P4_MATRIX_ADMIN_TOKEN = '<server-admin-token>'
    node scripts/p4-cleanup-shared.mjs --homeserver http://127.0.0.1:8008 --server-name wdpc00066.agentim.lan --allow-shared-homeserver
    # 核对输出 targetUsers/targetRooms/blockedRooms 后：
    node scripts/p4-cleanup-shared.mjs --homeserver http://127.0.0.1:8008 --server-name wdpc00066.agentim.lan --allow-shared-homeserver --execute --confirm-cleanup
    ```
    （若使用 `AGENT_IM_P4_MATRIX_ADMIN_USER/PASSWORD` 登录，仅在 env 提供；脚本先干跑列出，`--execute` 缺少 `--confirm-cleanup` 会拒绝。发现 `blockedRooms` 时不删除任何目标，交人工核对。）
- 本地目录清理：确认实例已停止并归档需要保留的脱敏证据后，才可删除 `P4_ROOT`。先人工核对 `$root` 位于 `$env:TEMP` 且叶子名为 `agentim-p4-*`/`agent-im-p4-*`、绝不是仓库 `app\data`：
  `Compress-Archive -LiteralPath $root -DestinationPath "$root.zip" -Force` 后 `Remove-Item -LiteralPath $root -Recurse -Force`；不要把 `secrets.local.json`/`data/secrets.json`/Matrix 凭据写入仓库或共享证据。
- 静态自检：`-SelfTest` 覆盖拒绝 8791/8790、8008 默认拒绝但显式 shared 允许、拒绝 `app/data` 及其子路径、homeserver loopback/生产端口、runId 校验，并确认 dry-run/selftest 不生成或打印凭据；`scripts/p4-cleanup-shared.mjs --self-test` 覆盖 p4 前缀/真实用户/错误 server 过滤（9/9 已运行通过）。

## 4. 证据与脚本

- 证据目录：`docs/design/p4-evidence/<run-id>/`（只存脱敏后的 JSON/文本/截图；不存密码/Token/私聊原文；如含敏感测试文本放隔离目录不入库）。
- 运行脚本（默认 dry-run，不联网；`--live` 仅允许 loopback 且拒绝 8790/8791、禁止自动重定向（`redirect:"error"`，3xx 直接 FAIL 且不访问目标）、拒绝仓库 `app/data` 作为 `--data-dir`；凭据只读 env、不打印）：
  - 预检：`node scripts/parallel-live-verify.mjs --live --base http://127.0.0.1:18991 --data-dir <P4_ROOT>/data --agents p4-agent-a,p4-agent-b --phase pre --out docs/design/p4-evidence/<run-id>/pre.json`
  - `--agents` 接受 Matrix id、name/username 或 displayName（大小写不敏感规范化；无法解析或多个匹配均 FAIL，需传完整 Matrix id 消歧）；不再静默 SKIP 核心 per-agent/cap 检查。
  - 重启后：同命令 `--phase post --compare docs/design/p4-evidence/<run-id>/pre.json --out .../post.json`
  - 回滚后：同命令 `--phase rollback --compare .../pre.json --out .../rollback.json`（回滚配置固定 `AGENT_IM_LANE_SCHEDULER=rollback`，脚本默认 `--rollback-feature rollback`；如显式测试 off 需同时传 `--rollback-feature p0_config_only`；要求 `parallelism.featureState` 与 `laneScheduler.featureState` 均等于期望值、`effectiveMode=off`、两个 `effectiveParallelism` 均=1，全部 AND）。
  - M2 raw 隔离：加 `--raw-sentinels RAW-A-<runid>,RAW-C-<runid>`，脚本扫描 `agents/*/memory/**` 所有文件，任一 raw 哨兵出现在 memory log/commits/profile/pending 即 FAIL。
- 脚本自动检查：`/api/health` 必须 HTTP 2xx 且 `ok===true && running===true`，再检查 featureState/effectiveMode/effectiveParallelism/nodeParallelism/lane metrics；`/api/agents` configured/effective/featureState/capabilities、`activeTurnCount<=effectiveParallelism`、每 lane active≤1、总 active≤nodeParallelism，`--agents` 解析失败/歧义即 FAIL；`--data-dir` 下 `agents/*/memory/memory.log.jsonl` 的 seq/prevSeq 连续、`memory.commits.json`/`profile.json` 有效、`memory.pending.jsonl`/corrupt 文件及 raw 哨兵扫描；`turns.json` id 唯一；`audit.jsonl` 中带 `turnId/laneKey/slotId/epoch` 的 `tool_gate`、`tool_gate_lane_*` fail-closed、`approval_stale`、`memory_committed`、rollback/degrade 审计；`--compare` 比较记忆 maxSeq/entries/commits 不减少。
- 脚本失败/跳过：FAIL 即停止并修/回滚；SKIP 项与以下人工观察项必须在报告里显式记录，不能当作通过。

## 5. P4-T1 七项矩阵

每项统一格式：**前置 / 操作 / 预期输出 / 通过判据 / 证据 / 清理**。所有操作在隔离实例 `<BASE>` 与 `AGENT_IM_P4_USER/PASSWORD` 下执行；API 示例用 `curl` 或等价 PowerShell/脚本，房间 ID 需 URL 编码。

### 5.1 M1 双 room 并发时间线交叠且无重复/丢失回复

- **前置**：P3-T4 已启用（health `featureState=p3_production`、`laneScheduler.effectiveMode=production`、`effectiveParallelism≥2`）；`p4-agent-a` parallelism=2；node cap≥2；房间 A/B 就绪；`npm run check` 通过；脚本 pre 无 FAIL。
- **操作**：在隔离实例通过 UI 或 `POST /api/rooms/<A>/messages`、`POST /api/rooms/<B>/messages` 于 1–2 秒内分别发送 `@p4-agent-a 请回复 M1-A-<runid>` / `M1-B-<runid>`；观察 30–60 秒；读取两房间消息、`/api/agents`（activeTurnCount/activeTurns）与 `audit.jsonl`（`turn_started/turn_finished` 的 laneKey/时间）；脚本 `--phase post` 记录。
- **预期输出**：`turn_started` 中 A/B 两条 lane 的 `[startedAt, finishedAt]` 时间区间重叠；每房间恰有 1 条对应 agent 回复（correlationId/trigger 对应，无重复）；无 `bus_turn_error`/`lane_overflow` 丢消息；health `activeLanes≤2`、`nodeActive≤nodeParallelism`。
- **通过判据**：时间线真实交叠（非串行先后）；A/B 各 1 条回复且内容对应各自触发；无重复/丢失；脚本 cap/lane 不变量 PASS。
- **证据**：`docs/design/p4-evidence/<run-id>/m1-health.json`、`m1-messages.json`、`audit` 摘录（redacted）、脚本 post 报告。
- **清理**：隔离房间消息保留作证据或清空；本项不修改生产。

### 5.2 M2 A/C 共享记忆 info1+info2 互知且 raw transcript 不串

- **前置**：`AGENT_IM_SHARED_MEMORY=1`；隔离 `agents/p4-agent-a/memory/` 初始为空；房间 A/C；`p4-agent-a` 可触发；脚本 pre 记录 `memory` 摘要为空/初始。
- **操作**：A 房间发送 `@p4-agent-a 请记住 ACODE-<runid>（info1）并在回复里复述；本条原始消息含哨兵 RAW-A-<runid>`，等回复完成；C 房间发送 `@p4-agent-a 请记住 CCODE-<runid>（info2）并在回复里复述；本条原始消息含哨兵 RAW-C-<runid>`，等回复完成；检查 `agents/p4-agent-a/memory/memory.log.jsonl` 出现两条/以上带 seq/prevSeq/laneKey/turnId/kind/summary/refs 的记录（info1/info2 摘要）与 `profile.json`；随后分别在 A、C 发送 `你记得哪些共享信息？请只复述两个代码`；导出 A/C 的 turn trace/prompt 关键词证据（或 UI「查看过程」），检查 A 的 prompt/trace 不含对端 `RAW-C-<runid>`、C 不含对端 `RAW-A-<runid>`，且 `memory.log` / `profile.json` / `memory.commits.json` 均不含 `RAW-A-<runid>` 或 `RAW-C-<runid>`（只允许摘要代码 ACODE/CCODE）；用 `--raw-sentinels RAW-A-<runid>,RAW-C-<runid> --data-dir <P4_ROOT>/data` 运行脚本 post（服务端内存日志中任一 raw 哨兵命中即 FAIL）。注意：raw 哨兵只用于隔离验证，不写入普通证据；证据里仅记录代号与命中/未命中。
- **预期输出**：A/C 后续回复均包含 ACODE 与 CCODE（后续轮次读取到合并 `memoryVersion`）；memory 日志 seq 连续、`memory_committed` 审计存在；A 的 prompt/trace 不含对端原始消息哨兵 `RAW-C-<runid>`（C 同理不含 `RAW-A-<runid>`），memory log/commits/profile 不含 `RAW-A-<runid>`/`RAW-C-<runid>`——只包含摘要代码 ACODE/CCODE；无重复 commit（同 turnId 一条）。
- **通过判据**：互知两个代码；对端 raw transcript 哨兵不跨房间出现且不落入 memory 文件；seq 连续、commits 幂等；脚本 `memory` 与 `raw sentinel isolation` 检查 PASS。
- **证据**：`memory.log.jsonl` 摘要摘录（脱敏）、`memory.commits.json`、`profile.json`、A/C 回复截图/文本、turn trace（prompt 仅记录关键词命中情况，不存完整私聊）、脚本 post JSON。
- **清理**：删除/归档隔离 memory 目录；不触碰生产记忆文件。

### 5.3 M3 单 lane 精确取消不影响另一 lane；scope=agent 全部中断

- **前置**：M1 前置；两房间 A/B 可同时进入 active（或先触发再在运行中取消）；`p4-agent-a` parallelism=2。
- **操作**：同时在 A/B 发送需要较长处理的触发（如长任务/大文件任务），确认 `/api/agents` 显示 2 个 active turns 且 `audit` 有 `turn_started`；调用 `POST /api/rooms/<A>/interrupt` body `{"scope":"lane","agentId":"<p4-agent-a>","threadId":"main"}`（或带 turnId）；立即检查 `/api/agents`、`/api/health`、audit `turn_interrupt`/`turn_interrupted`；等待 B 完成；再触发 A/B 两个 active 后调用 `{"scope":"agent","agentId":"<p4-agent-a>"}`，检查两 lane 均中断；检查 protected 人类 @ 保留（`pending_after_interrupt`）且恢复后只重放一次。
- **预期输出**：`scope=lane` 仅 A 的 turn 变 failed（errorCode=interrupted）/`turn_interrupted`，B 继续运行并正常回复；`scope=agent` 两 lane 都被中断；protected 人工 @ 事件状态 `pending_after_interrupt` 并在恢复后重放一次、无重复回复；`approval_stale`/旧 ToolGate 身份失效（如适用）。
- **通过判据**：精确目标（无跨 lane 误杀）；B 完成证据；agent scope 全中断；protected 不丢且只重放一次。
- **证据**：`/api/agents` 前后快照、audit 摘录、A/B 最终消息、脚本 post JSON。
- **清理**：隔离房间恢复运行（room resume），清理测试触发。

### 5.4 M4 agent/node cap 生效与超限排队/拒绝

- **前置**：隔离实例配置 `AGENT_IM_AGENT_PARALLELISM=2`、`AGENT_IM_NODE_PARALLELISM=2`（或明确测试值）；agent `parallelism=2`；三个房间 A/B/C（同 agent）或两个 agent 共用 node cap。
- **操作**：依次快速向 A、B、C 同一 agent 发触发，使 A/B 占满 cap、C 排队；在回复前检查 `/api/health.laneScheduler`（`activeLanes/nodeActive/waiting/coalesced`）与 `/api/agents`（`activeTurnCount`/`activeTurns`/`waiting` 若暴露）；放行/等待前两 lane 完成，检查 C 随后执行且只执行一次；如队列溢出保护，触发超过 `maxLaneDepth` 的等待并检查 `lane_overflow` 审计与 `queue_full` inbox 状态（不丢 protected 人类 @）。
- **预期输出**：前两 lane 并行、第三 lane 在 waiting（`activeLanes≤2`、`nodeActive≤2`）；无第三个同时 active；释放后 waiting 依次执行；`/api/agents` 的 `activeTurnCount≤effectiveParallelism` 且每 lane active≤1；溢出审计存在（若触发）；protected 优先保留。
- **通过判据**：cap 硬约束生效；排队不丢、恢复后按序执行；脚本 cap/lane 检查 PASS，audit 摘录符合。
- **证据**：`/api/health.laneScheduler` 多次快照、`/api/agents` 快照、audit `turn_queued/lane_overflow/turn_coalesced` 摘录、脚本 post JSON。
- **清理**：等待队列清空/取消测试 pending，恢复房间。

### 5.5 M5 重启恢复 pending/lease/memory 且无旧 PID

- **前置**：M2 已产生至少若干 memory 日志/commit；准备一个 pending/queued 触发（如 A/B 占满时向 C 发送 protected @ 并保持 active 未完成）；脚本 pre 记录 `turns.json`/memory/audit 摘要；admin 具备隔离实例停止/启动权限。M2 的 raw 哨兵不要写入共享证据，只保留命中结果。
- **操作**：在隔离实例仍有 active 时由 admin 记录进程/PID 与 `/api/agents`（如 runtime health 暴露 PID 则记录）；admin 停止隔离实例（仅该隔离 PID），确认旧 CLI 子进程已退出（进程清单按 PID/命令行匹配隔离 workspace，不匹配 8791）；用同一 `AGENT_IM_DATA_DIR`、同一 P3-T4 env 重启隔离实例；等待启动恢复；检查 `/api/health`、`/api/agents`、`turns.json`、`agentHome/memory/`、audit；运行脚本 `--phase post --compare pre.json`；再发一条消息确认下一轮正常且 memory seq 继续。
- **预期输出**：重启后 `running=true`；无旧 PID/旧 native session 残留（进程清单仅新进程；runtime health/session 不重复）；`turns.json` 无重复 id、先前 running 标为 failed/unknown 而非自动重复回复；pending/coalesced/inbox 仍在（可见于 inbox/audit 或重放一次）；memory `maxSeq/entries/commits` 不减少且 seq 连续；新回合提交 seq 递增；无重复回复。
- **通过判据**：脚本 compare PASS；无旧 PID/无重复 native session/无重复回复；pending/lease/memory 恢复符合设计；IM-87 重启后工具/PowerShell 检查记录齐全后才继续。
- **证据**：进程清单（脱敏）、pre/post JSON、`turns.json` 摘录、memory 对比、audit 启动恢复事件、IM-87 检查记录。
- **清理**：确认后停止隔离实例或继续下一项（由 admin 决定）；不触碰 8791。

### 5.6 M6 ToolGate 双 lane 同名工具与 persistent session 两轮归属

- **前置**：`p4-agent-a` 按 §3.2 配置为可写工具角色（如 coder）、`toolsMode=template`、`fullAccess=false`、toolGate hook 启用（Claude/Codex 实机 hook），并开启 `AGENT_IM_REQUIRE_TOOL_GATE=1`（隔离实例）；两个房间 A/B；工具策略允许同一写工具但审批需人工；admin 具备审批决策权限；脚本 pre。
- **操作**：同时触发 A/B 对两个隔离文件（`p4-a.txt`、`p4-b.txt`）执行同名写工具；观察待审批列表（`/api/approvals` 或 UI 收件箱）：两条审批分别带不同 `laneKey/slotId/turnId/epoch`；只批准 A 的审批，确认 A 继续/B 仍等待；在 A 的同一 persistent session 再发第二轮触发另一个写工具/文件，确认新审批 `turnId/epoch` 刷新且旧审批不能用于新回合；取消某 lane 后尝试决策旧审批，确认 409 `approval_stale` 且审批变 stale。
- **预期输出**：两条同名工具审批严格 lane 隔离不串；批准只放行对应 lane；同 lane 第二轮为新 turnId/epoch（旧审批不可复用）；取消/超时后旧审批 `approval_stale`、`tool_gate_lane_*` 缺失/歧义/过期 fail-closed；audit `tool_gate`/`approval_decision`/`approval_stale` 均带 turn/lane/slot/epoch；子进程无 `AGENT_IM_TURN_ID` 读取。
- **通过判据**：无跨 lane 审批混用；epoch stale 生效；audit 字段齐全；脚本 audit 检查 `toolGateLaneEvents>0`、`approvalStale>0`（如触发 stale）或 SKIP 需人工确认；hook 不携带权威 turnId。
- **证据**：审批列表前后快照（脱敏）、audit 摘录、A/B 文件内容与继续/阻塞结果、turn trace、脚本 post JSON。
- **清理**：拒绝/取消遗留审批，删除隔离测试文件，确认无生产工具调用。

### 5.7 M7 `npm run verify`、browser-functional 基线与 parallelism=1 全量回归

- **前置**：当前代码在隔离/分支工作树；无并发写入（或记录 HEAD/文件状态）；admin 确认不重启 8791。
- **操作**：运行 `npm run verify`（`npm test && npm run check && web build && engine test`）并保存退出码/摘要；在隔离实例/临时 dataDir 跑 `scripts/browser-functional.mjs scripts/browser-functional.example.json --base-url <隔离实例>`（或等价隔离夹具，记录通过数）；将隔离实例/测试 agent 切到 `parallelism=1`（或 `AGENT_IM_AGENT_PARALLELISM=1` + feature off 配置）重启隔离实例后复跑 `npm --prefix engine test` 与 browser-functional 基线，确认 `effectiveParallelism=1`、旧串行路径回归通过；记录测试数。
- **预期输出**：`npm run verify` 退出 0（如有已知非相关 flaky 须列明并单独复跑证据）；browser-functional 全部 PASS 并记录通过数；`parallelism=1` 配置下 effective=1、旧调度/收件箱/审批/UI 无回归；无生产实例被连接/重启。
- **通过判据**：三层回归全绿或仅剩已记录且经 admin/codex 确认无关的已知问题；测试数与截图/日志入证据。
- **证据**：`verify.log`、`browser-functional.log`（通过数）、隔离实例 `parallelism=1` health 快照、脚本 post JSON。
- **清理**：恢复隔离实例测试配置；不改生产配置。

## 6. P4-T2 回滚演练

- **前置**：P4-T1 M1–M6 至少已执行并留有 pre 报告/记忆/队列；隔离实例处于 `p3_production`（`effectiveParallelism≥2`）且存在：至少 1 个 active turn、1 个 waiting/coalesced 保护触发、已有 memory 日志、已有一轮正常回复；备份隔离 `AGENT_IM_DATA_DIR`；admin 可把 `AGENT_IM_LANE_SCHEDULER` 改为 `rollback`（P4-T2 固定用 `rollback`；仅当显式测试 off 时才用 `off`，此时 health `featureState=p0_config_only`，脚本须传 `--rollback-feature p0_config_only`）。
- **步骤**：
  1. 脚本 `--phase pre --out .../rollback-pre.json`；记录 health/agents/进程 PID/队列摘要；复制 dataDir 备份。
  2. admin 先调用隔离实例的 `POST /api/admin/parallelism/rollback`（`{reason,timeoutMs}`）触发 drain：停止新 slot、等待或超时中断 active，保留 waiting/coalesced/inbox/memory；记录响应与 drain 审计。随即把 `AGENT_IM_LANE_SCHEDULER` 改为 `rollback` 并重启；重启后记录 `/api/health`（`parallelism.featureState=rollback`、`laneScheduler.featureState=rollback`、`effectiveMode=off`、两个 `effectiveParallelism=1`）与 `/api/agents`。若显式选择 `off` 替代 `rollback`，预期 `featureState` 为 `p0_config_only`，脚本加 `--rollback-feature p0_config_only`。
  3. 若需重启：admin 在隔离实例停止旧进程并确认旧 PID 退出；用回滚配置重启同一 dataDir；按 **IM-87** 先检查 PowerShell/工具清单并记录通过，再放行验证。
  4. 运行脚本 `--phase rollback --rollback-feature rollback --compare .../rollback-pre.json --out .../rollback-post.json`（显式 off 时 `--rollback-feature p0_config_only`）：核对 `parallelism.featureState` 与 `laneScheduler.featureState` 均等于期望值、`laneScheduler.effectiveMode=off`、`parallelism.effectiveParallelism=1` 且 `laneScheduler.effectiveParallelism=1`（全部 AND，任一不满足即 FAIL）、memory `maxSeq/entries/commits` 不减少、无 pending/corrupt 新增（除明确演练注入）、turn id 唯一；检查无旧 PID/无重复 native session/无重复回复；再发一条串行消息确认新回合正常且 ToolGate 串行（旧 agent-only 查询）仍工作。
  5. 验证等待/coalesced/inbox：若存在 pending/queued 触发，恢复后按设计重放一次且不重复；protected 人类 @ 保留；`coalesced`/inbox 记录可见。
- **通过判据**：回滚后 `effectiveParallelism=1`（或 p2 目标值）、featureState/审计正确；queue/coalesced/inbox/memory 不丢、不重复；无旧 PID/重复 native session/重复回复；IM-87 检查记录齐全；`parallelism=1` 串行功能（含 ToolGate）正常。
- **证据**：`rollback-pre.json`、`rollback-post.json`、health/agents 前后、进程/PID 清单、memory/turns 对比、audit 摘录、IM-87 检查记录。
- **失败处置**：立即停止演练，保持隔离实例现场；不删除 dataDir/日志；记录失败项与时间线，报 admin + codex 定位；修复后从干净备份重跑；**不得**在生产 8791 重试/回滚。

## 7. 证据归档

- 目录：`docs/design/p4-evidence/<run-id>/`
  - `pre.json`/`post.json`/`rollback-*.json`（脚本输出）
  - `health-*.json`、`agents-*.json`、`audit-*.jsonl`（脱敏摘录）
  - `memory-*.txt`（仅 seq/kind/key/summary 关键词，不含密钥/私聊原文）
  - `m1-...` … `m7-...` 截图/日志/命令输出
  - `admin-steps.md`（时间线：admin 启停/启用/回滚/IM-87 检查）
- 规则：不保存密码/Token/完整凭据/生产私聊原文；证据写完后在 issue-log 记 P4 run 结论与通过/失败项。

## 8. 管理员操作清单（需 admin 在清洗环境执行）

1. 确认 P3-T4 已验收并由 admin 批准本次 P4 run；确认不触碰 8791。
2. 选择 §3.3 三种模式之一并准备：隔离 homeserver（推荐）或 admin 已明确授权的共享生产 Tuwunel（`-AllowSharedHomeserver` + `-ServerName wdpc00066.agentim.lan` + `-Homeserver http://127.0.0.1:8008`，非完全隔离）或 `-ServiceOnly`（仅健康/回滚子集）；准备空闲 loopback 端口、`P4_ROOT`/`AGENT_IM_DATA_DIR`、测试账号/agent/房间 A/B/C 与隔离 workspace 标记文件。
3. 在清洗 shell 启动隔离实例（§3.3 一键脚本或 §3.1 env；P3-T4 启用方式按实际交付）；确认 `/api/health` 的 `featureState=p3_production`、`effectiveMode=production`、`effectiveParallelism≥2`、`nodeParallelism`；保存证据。
4. 提供 `AGENT_IM_P4_USER/PASSWORD` 给验证脚本环境（不写入命令历史/文档/消息）；执行脚本 `--phase pre`，无 FAIL 后开始 §5。
5. 逐项按 §5 触发/观察/审批/取消/重启/回滚；保存证据；任何 FAIL/P0/P1 立即停并记录。
6. 仅由 admin 重启/停止隔离实例；执行 P4-T2 回滚；重启后按 IM-87 检查工具/PowerShell 清单并记录后放行。
7. 演练结束：停止隔离实例（`p4-isolated-stop.ps1`），用 `p4-cleanup-shared.mjs` 先 dry-run 列出、再 `--execute --confirm-cleanup` 清理所选 homeserver 上 `p4-*` 用户/房间（共享模式必须清理，包括 `@p4-admin`、`p4-human`、`p4-agent-*`、`p4-room-*`），归档/删除隔离 `P4_ROOT`/`AGENT_IM_DATA_DIR`；确认 8791 进程未变；把 admin 操作时间线写入证据并回报 project-lead。
8. 若 P3-T4 尚未完成或 `featureState` 未达到 `p3_production`：**不执行 P4**，保留 dry-run 计划，等 P3-T4 验收后再排。

## 9. 退出标准

- §5 M1–M7 全部通过（或仅剩记录在案、经 admin+codex 确认的非阻塞已知问题并复跑证明）；
- §6 回滚演练通过：`effectiveParallelism=1`/p2 目标、数据保留、无旧 PID/重复会话/重复回复、IM-87 检查完成；
- 脚本 pre/post/rollback 报告无未解释 FAIL；人工观察项逐条记录；
- codex 独立评审通过；issue-log 记录 P4 run 结论、通过数、证据路径与遗留项。
