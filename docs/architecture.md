# 架构

简体中文 | [English](en/architecture.md)

Agent IM 是一个可自托管、支持 Matrix 联邦与多节点协作的 IM 平台：人类和 agent 都是房间成员，agent 看到房间历史后自行决定是否回复。它只负责 **连接层**——持久身份、房间、消息、投递/唤醒、回执、审计、runtime adapter，以及基于这些原语的工作台/任务层；prompt、上下文和 session 归各 runtime 自己管理。

## 1. 进程模型

一个进程同时是控制面和 gateway 宿主：

```
web/ (React 19 + Vite 8)
   │  /api + SSE（同源；开发时 Vite 代理到 8790）
   ▼
app/server.mjs ──────────────── app/store.mjs
   │                              └─ app/data/state.json（人类/agent/房间/策略）
   ├─ app/matrix-admin.mjs（注册、登录、建房、邀请、加入、成员管理）
   └─ app/gateway-host.mjs
         ├─ Engine            engine/src/scheduler.mjs
         ├─ Gateway           engine/src/gateway.mjs
         ├─ MatrixClient × N  engine/src/matrix-transport.mjs
         └─ runtime × N       engine/src/claude-adapter.mjs / cli-adapter.mjs / script-peer.mjs
   │
   ▼
Matrix homeserver（默认 127.0.0.1:8008，如 Tuwunel）
```

- 浏览器只和 `/api` 通信；Matrix access token 不离开服务端。
- `AGENT_IM_GATEWAY=process` 是实验性的 gateway 子进程模式（`app/gateway-process.mjs`），控制面通过 Node IPC 与其交互；默认仍是同进程。
- 远端 runtime host 可以轮询控制面的 host/turn 协议执行 turn（`app/host-turns.mjs`、`app/remote-runtime.mjs`、`scripts/runtime-host.mjs`），host 不接触 Matrix token。

### `engine/` 与 `app/`

`engine/` 是独立的运行时引擎库（协议引擎、gateway、Matrix 传输、runtime adapter、回复解析、原子写、审计、配置加载），无第三方依赖；`app/` 通过 `../engine/src/*.mjs` 引用它。引擎测试位于 `engine/test/`，与 `app/test/` 分开运行；打包脚本会把 `engine/` 与 `app/` 一起编译进 server 分发包。

## 2. 代码布局

| 路径                                                                        | 职责                                                                                                                                                  |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine/src/scheduler.mjs`                                                  | 协议引擎：投递/唤醒、floor、quiescence、consensus、agent 链上限                                                                                       |
| `engine/src/gateway.mjs`                                                    | Matrix ↔ Engine ↔ runtime 桥；动态 `addAgent`/`addRoom`；turn 生命周期、任务标记、看门狗事件                                                          |
| `engine/src/matrix-transport.mjs`                                           | Matrix client-server API：sync/send/thread/mention/txn id 等                                                                                          |
| `engine/src/claude-adapter.mjs`                                             | Claude Code CLI 作为 runtime；持久 session；stream-json 解析、工具/文本流                                                                             |
| `engine/src/cli-adapter.mjs` + `cli-runtimes.mjs`                           | 通用 CLI runtime：Codex / Hermes / OpenClaw / DSH 的 profile、输出解析与参数构造                                                                      |
| `engine/src/script-peer.mjs`                                                | 确定性测试 participant（`script` runtime，不调用 LLM）                                                                                                |
| `engine/src/reply.mjs`                                                      | 回复解析：`PASS`/`ACK`/`DONE`/`BLOCK`/`FAIL`/`TASK`/`ASSIGN`/`ASK_HUMAN`/`DECISION`/`REQUEST_ROOM` 等标记                                             |
| `app/server.mjs`                                                            | HTTP API、SSE、静态文件、认证/租户/可见性、房间与消息、任务、审批、审计、SSE 事件                                                                     |
| `app/gateway-host.mjs`                                                      | 装配 Engine/Gateway/clients/runtimes、onEvent 回调、turn 执行上下文                                                                                   |
| `app/store.mjs`                                                             | `state.json` 读写、实体归一化、系统提示拼装、旧数据导入                                                                                               |
| `app/role-templates.mjs`                                                    | 21 个内置角色模板与知识包渲染                                                                                                                         |
| `app/team-templates.mjs`                                                    | 5 个团队模板                                                                                                                                          |
| `app/tasks.mjs` / `app/task-graph.mjs` / `app/task-wiring.mjs`              | 持久任务台账、任务图投影、任务与房间/工作区接线                                                                                                       |
| `app/goals.mjs`                                                             | 持久 Goal 台账、状态/检查点、关联任务进度与到期/停滞判定                                                                                              |
| `app/automations.mjs`                                                       | 自动化规则台账与严格校验、Webhook publicId/secretRef、HMAC 验签、防重放、body hash 与有界入站限流                                                     |
| `app/automation-runner.mjs`                                                 | 自动化运行历史、schedule/task/webhook 匹配、条件/模板、五类动作、去重/限流/防环与 effect causation                                                    |
| `app/outbound-url.mjs`                                                      | 出站 Webhook 公共校验、DNS 全量解析/固定 IP、私网与元数据地址拦截、禁重定向、响应体上限                                                               |
| `app/turns.mjs`                                                             | 持久 turn receipt（`turns.json`、状态机、`markStale`）                                                                                                |
| `app/workspaces.mjs` / `app/worktrees.mjs` / `app/orca-workspaces.mjs`      | 工作区、git worktree、Orca worktree provider                                                                                                          |
| `app/approvals.mjs` / `app/tool-gate.mjs`                                   | 审批状态机与执行前工具门禁                                                                                                                            |
| `app/auth.mjs` / `app/secrets.mjs` / `app/tenants.mjs`                      | 认证与会话、文件 secret store、租户                                                                                                                   |
| `app/matrix-admin.mjs`                                                      | Matrix 用户注册/登录/房间管理                                                                                                                         |
| `app/admin-*.mjs`                                                           | 管理台：房间列表/详情/成员/暂停/解散、Oversight 只读                                                                                                  |
| `app/issues.mjs` / `app/log-patrol.mjs` / `app/notify.mjs` / `app/smtp.mjs` | 反馈/问题收集、日志巡检、通知（桌面/邮件）                                                                                                            |
| `app/backups.mjs` / `app/audit-log.mjs`                                     | 备份（可选 AES 加密）与审计日志轮转                                                                                                                   |
| `app/decentralized/`                                                        | 内嵌去中心化 host：签名组织账本、房间/任务 DAG、LAN 同步、guest、审批、备份、产品 API（`/api/dec`）与 legacy API 兼容层；Matrix 模式下由 app 内嵌运行 |
| `app/federation.mjs` / `app/federation-dns.mjs` / `app/node-federation.mjs` | Matrix 局域网联邦：Tuwunel 配置/私有 CA/leaf 证书/CA bundle/DNS 记录/内置 UDP DNS 应答器/WSL ingress 配置                                             |
| `app/peer-runtime.mjs` / `app/host-turns.mjs` / `app/peer-events.mjs`       | 配对节点执行（`/api/peer/turn`）、远程 Runtime Host 协议（`/api/hosts/*`）与 peer 事件 outbox/inbox 镜像                                              |
| `web/src/`                                                                  | 单页界面：聊天、工作台、Agents、任务、设置、搜索、管理台、组织网络、访客、审批                                                                        |
| `web/decentralized/`                                                        | standalone 去中心化 host 的轻量静态 UI（组织/房间/任务/Agents/审批/访客/审计备份）                                                                    |
| `scripts/`                                                                  | 运维/初始化/联邦/迁移/Lite standalone/打包（server、matrix、decentralized）/冒烟与 E2E 脚本                                                           |

## 3. 数据模型

数据目录默认 `app/data/`（可用 `AGENT_IM_DATA_DIR` 覆盖；gitignored，含敏感信息）：

| 文件/目录              | 内容                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `state.json`           | 人类与 agent 身份（token 只存引用）、房间、策略、工作区、团队                                                 |
| `secrets.json`         | 文件 secret store：Matrix token、密码等明文值（权限 0600）                                                    |
| `auth.json`            | 应用用户（用户名/密码哈希/角色/租户）与 session 哈希                                                          |
| `tasks.json`           | 持久任务台账（任务、依赖、checkpoint、验证、租约）                                                            |
| `goals.json`           | 持久 Goal 台账（状态、负责人、验收、checkpoints；任务进度动态计算）                                           |
| `automations.json`     | 自动化规则定义（触发器、条件、动作、启停、owner、revision；Webhook 仅存 publicId/secretRef，不存明文 secret） |
| `automation-runs.json` | 有界自动化运行历史（规则 revision 快照、触发器摘要、去重键、步骤结果；默认 30 天/5000 条，支持 cursor 分页）  |
| `turns.json`           | turn receipt：状态、trace、工具调用、context 元数据                                                           |
| `approvals.json`       | 执行前审批状态机持久化                                                                                        |
| `gateway-state.json`   | 每 agent 的 Matrix sync since、已处理 event、lastTs                                                           |
| `audit.jsonl`          | 审计事件追加日志：inbound/outbound/usage/tool/turn/task/admin 等                                              |
| `agents/<name>/`       | agent home：workspace、sessions、knowledge、产物                                                              |
| `media/`               | 房间图片/文件缓存                                                                                             |
| `backups/`             | 备份归档                                                                                                      |

`state.json` 的关键实体：

- **human**：服务人类 / 管理员账号对应的 Matrix 身份（默认种子 `admin`，可用 `AGENT_IM_ADMIN_USER` 覆盖）。多人类模式下，每个登录用户有独立的 Matrix 身份（MXID），其 token 存 secrets。
- **agent**：永久 Matrix 身份、runtime、角色模板、systemPrompt、wakePolicy、toolsMode、model、预算、contextWindow、sessionScope、fullAccess、workspaceOnly、hostId 等。
- **room**：`kind: dm | group`，成员（人类 + agent）、owner、leader、visibility、invitePolicy、speakingMode（默认 `lead`，可选 `mentions`/`all`，控制唤醒）、mode（`brief|discussion` 房间元数据，仅 owner/admin 经管理台房间详情或 `PATCH /api/rooms/:id` 修改，普通房间设置不暴露）、paused、dailyBudgetUsd、tenantId 等。
- **policy**：agent 建房/联系策略、审批策略、自动重放/重试等。

## 4. 消息与 agent 流程

1. 人类或 agent 向房间发消息；Matrix 是该聊天历史的真相来源。
2. Gateway 的每个 agent Matrix client 通过 `/sync` 收到事件，归一化为消息并按房间/线程保序。
3. 调度器按 wakePolicy/mention/bus 模式决定唤醒哪些 agent，创建 turn receipt。
4. Adapter 为该 agent 组装 InboundEnvelope（系统提示、角色卡、房间快照、最近消息、任务/工作区上下文）并调用 runtime。
5. Runtime 流式输出文本/工具事件；gateway 转发实时事件（SSE）并写入 trace/审计。
6. 回复经 `reply.mjs` 解析标记（`PASS`、`DONE`、`ASSIGN` 等），发出 Matrix 消息并执行副作用（任务、审批、转交等）。

详见 [protocol.md](protocol.md) 与 [runtimes.md](runtimes.md)。

## 5. 调度模式

- **经典 floor 模式**（`AGENT_IM_BUS=0`）：同一 thread 单写者，按候选优先级授予 floor；PASS/回复后释放；静默收敛到 quiescent。适合小规模、顺序发言。
- **Bus 模式**（`AGENT_IM_BUS=1`，启动脚本默认）：mention-only 唤醒、per-agent lane 并行、无跨 agent floor；每个 agent 有独立队列和 in-flight turn，支持按 agent 停止、全员停止与暂停。当前产品默认模式。

## 6. 唤醒、防循环与长期运行

- `wakePolicy` 控制哪些消息唤醒 agent；mention/reply/task-owner 有更高注意力。
- 规则 triage 以零成本跳过冷却/超频的 ambient turn；`dailyBudgetUsd` 超预算跳过。
- Agent 链上限防止 agent 之间无限互相 @；同一 agent 的 turn 在队列深度限制内合并/排队。
- 任务台账到期派发、重复任务、退避重试、needsAttention。
- Session 生命周期：`sessionScope=room|agent`、手动 reset、上下文阈值自动 handoff（摘要写 `knowledge/handoff-latest.md` 后重启 native session）、手动 compact。
- 平台级 stuck-turn watchdog（默认 6 分钟无进展）：只中断并重置目标 agent 的 turn；进展信号包括文本流、工具调用/结果、`progress` 事件；ACK 等终态会清理 live 状态。详见 [protocol.md](protocol.md)。

## 7. 多人类与租户

- 应用用户（`auth.json`）有角色 `admin`/`member` 与 `tenantId`，登录后获得 HttpOnly session；脚本可用 `Authorization: Bearer <token>`。
- 每个真人用户有独立 Matrix 身份用于发消息/已读/审计。
- `tenantId` 是硬隔离边界：可见性（`canSeeAgent`/`canAccessRoom`）、管理台、审计、用户管理都按租户收口；跨租户返回 403/404。默认公共租户为 `default`。
- 普通成员（`member`）也可以创建 agent：agent 归属创建者（`ownerId`/`tenantId`），`visibility=public` 对同租户所有成员可见并可私聊/邀请/使用；管理员仍可管理租户内全部 agent。
- 更多边界见 [security.md](security.md)。

## 8. 工作台与任务

- 默认首页 `#/workbench`：工作图、工作项驾驶舱、"需要我"、Agents/租约视图；`#/chat` 保留完整 IM。
- 工作项是 `tasks.json` 中的 Task；工作区是 `state.json.workspaces`（provider：`local | git | folder | orca`）；认领/派发产生租约（rw 独占、ro 共享），DONE/BLOCK/FAIL/cancel/中断/暂停释放租约。
- Goal 是 `goals.json` 中的长期结果；Task 通过独立 `goalId` 关联，Goal progress 由关联任务（含兼容 `taskIds` 根任务的后代）动态 rollup；Goal 状态由 owner/creator/host admin 显式修改。
- 支持父子任务/依赖、任务专属房间、验收标准、独立 `verify` 任务、产物与快照、人工验证。
- 详见 [workbench.md](workbench.md)。

## 9. 安全姿态与限制

- 默认开启认证与 secret store；不内置默认管理员密码，首次启动必须通过 `scripts/init-instance.mjs` 创建管理员，或提供 `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD`。
- 所有路径（数据目录、agent home、worktree、团队工作区、快照、runtime 可执行文件）都可以通过 `agent-im.config.json` 或 `AGENT_IM_*` 环境变量配置，不写死在代码里。
- 无 E2E 加密；不是硬 OS 沙箱；工具门禁 hook 只是应用层约束；数据层为本地 JSON + 单写者，面向单机/局域网内网规模（Matrix 模式下聊天历史/身份以 Tuwunel 为真相来源，可跨主机联邦与多节点协作）。
- 面向公网或不可信网络前需要额外的 TLS、限流、retention/DLP 与容器隔离。详见 [security.md](security.md)。

## 10. 运行模式

Agent IM 支持多种部署形态，详细对照见 [matrix-vs-lite.md](matrix-vs-lite.md)：

- **Matrix 模式**：`app/server.mjs` 控制面 + gateway + React UI（`web/src`），以 Matrix/Tuwunel 为聊天历史/身份真相来源；可内嵌 `DecentralizedHost` 作为组织账本/局域网邀请/目录来源，并通过 Tuwunel 进行多主机 Matrix 联邦。
- **standalone 去中心化 / Lite 模式**：`scripts/decentralized-node.mjs` 启动单个 `DecentralizedHost`（无 Matrix/Tuwunel），提供 `/api/dec/*` 产品 API、签名事件日志（org/room/task DAG）、LAN 发现/同步与 `web/decentralized` UI（lite 分支为便携 React UI + 打包器）。主机间同步为按对端确认事件 ID 的增量 delta（`peerSync` 游标持久化），发送端按 `syncChunkBytes`（默认 3MiB）分片以避开 4MiB 请求体上限，超限原始请求返回 413。
- **远程 Runtime Host**：外部进程通过 `POST /api/hosts` 注册，轮询 host/turn 协议执行 agent，不接触 Matrix token。
- **Peer 节点**：另一台安装实例通过 `/api/peer/turn` 执行 `hostId=peer:<nodeId>` 的 agent；Matrix 身份/房间/任务仍在控制面。
- **组织节点（org host）**：同一联邦组织内活跃主机可作为执行位置 `hostId=org:<hostId>`：控制面把 turn 通过签名 `/api/net/exec/turn` 发到目标组织节点，在其本地 `createLocalRuntime` 执行并创建 workspace（`org-exec-hosts/<发起节点>/` 或 `WORKSPACE_ROOT/org-hosts/<发起节点>/`），审计 `org_host_exec_turn`；可用 `AGENT_IM_ORG_REMOTE_EXEC=0` 关闭；toolGate 暂不支持。通信（组织账本/Matrix）与执行解耦，不集中执行。

## 11. 运行时与节点生命周期（稳定不变式）

以下约束是多次实测/修复后必须保持的行为：

1. **系统提示拼装与知识注入**：`composeSystemPrompt(agent)` 只在 runtime 构建时调用（启动、`host.updateAgent`、`resume`、handoff 重建）。私有知识/角色知识/身份文件修改后需重建 runtime；handoff/compact 写 `knowledge/handoff-latest.md` 后立即重建 runtime 以注入下一轮（`reloaded` 审计字段）。详见 [knowledge-management.md](knowledge-management.md)。
2. **在线配置更新**：影响 runtime 的 PATCH 字段触发 `host.updateAgent`：创建新 runtime、替换 Gateway/控制面共享 `runtimes` Map 中的实例，并**只关闭旧 runtime**。由于 host 与 gateway 共享同一 Map，调用 `Gateway.replaceRuntime(agentId, runtime, previousRuntime)` 时必须显式传入旧实例并判断 `old !== runtime`，否则会误关新 runtime（实测 `adapter closed`）。
3. **Peer runtime 可用性**：`peer:<nodeId>` 节点缺失/离线时，`createRuntime` 返回 `UnavailableRuntime`（不抛异常、不阻塞启动），turn 报 `peer node unavailable`；配对成功（主动 /api/peers/pair 与被动 /api/node/pair 两侧）都会刷新该 peer 上现有 agent 的 runtime。
4. **Hard kill / resume 串行化**：`setKilled` 通过 promise 队列串行执行；并发 kill/resume 不会因旧 `killed` 标志产生状态反转。
5. **组织控制面权限**：内嵌 `/api/dec/*` 除 guest challenge/login/me 外仅本地 admin 可调用，普通 member 只读 `/api/dec/bootstrap`；多管理员组织的 `org.admin.set` 走跨主机 pending 请求/签名/合并（严格多数）。
6. **工具策略与 ToolGate**：平台 shell 工具名归一化（Windows PowerShell / 其他 Bash，gate 接受 Bash/PowerShell/Shell 别名）；Windows CLI 的 npm `.cmd` shim 由 `resolveWindowsCommandShim` 解析为 node + JS 入口直接 argv 启动，避免引号二次解析；Codex hook 使用 `timeout` 字段（秒）。详见 [runtimes.md](runtimes.md)。
7. **限流与状态**：写 API 120/min/IP、登录 5 次/10 分钟失败限流；任务/审批/turn/gateway-state 持久化；联邦补投递、硬 kill/重启后状态恢复。

## 12. 配置、打包与发布

- **server package**：`scripts/package-server.mjs` 用 rolldown 打包 server/gateway/init + web/dist + role-knowledge + tool-gate hook，生成 `checksums.sha256`，`verify-package.mjs` 校验。
- **Matrix package**：`scripts/package-matrix.mjs` 打包 Node runtime + server bundle + web/dist + Tuwunel WSL2 rootfs + 启动/WSL 辅助脚本；`package-matrix-installer.ps1` 用 Inno Setup 生成 `agent-im-matrix-setup.exe`。
- **Lite/decentralized package**：lite 分支 `package-decentralized.mjs` + `package-decentralized-installer.ps1`；main 分支提供 `scripts/decentralized-node.mjs` 与 `decentralized-restore.mjs` 作为 standalone 启动/恢复入口。
- 所有路径/端口/环境变量配置见 [deployment.md](deployment.md)；问题与修复历史见 [issue-log.md](issue-log.md)。

## 13. 自动化规则

- `app/automations.mjs` 持久化规则并对 trigger（`schedule`/`task`/`message`/`attachment`/`webhook`）、条件路径、动作（`room.message`/`task.create`/`task.dispatch`/`agent.wake`/`webhook.post`）、目标和 owner 做严格校验；管理 API 仅 host admin 可用并按租户隔离。
- `app/automation-runner.mjs` 在控制面进程内运行单进程有界队列：定时 tick、任务状态事件与入站 Webhook 生成 run；条件/模板求值后串行执行动作，持久化 run/step 结果，并实现幂等去重、每规则/租户限流、同规则重叠跳过和 causation 防环。
- `room.message` 使用确定性 Matrix transaction id 与自动化 metadata；`task.create`/`task.dispatch` 复用 TaskStore 并记录 automation origin；`agent.wake` 只向目标 Agent 注入内部提示，不写 Matrix；`webhook.post` 经 `app/outbound-url.mjs` 的 DNS 钉定与 SSRF 防护发出。
- `POST /api/automation-hooks/:publicId` 是唯一公开自动化入口：HMAC-SHA256、±300 秒时间戳、规范化 body hash 10 分钟去重、64 KiB/深度 8 限制、每 publicId/IP 限流与失败退避；未知或验签失败的响应统一为 401，不泄露具体原因，审计不记录 body/签名/secret/IP。
- 运行历史与审计通过 `GET /api/automations/:id/runs`（status/limit/cursor，删除规则后仍可按快照读取）、`GET /api/automation-runs/:runId` 与 `GET /api/audit?ruleId&runId` 查询；规则定义不参与联邦同步。
