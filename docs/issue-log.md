# 问题与修复记录（Issue Log / Lessons Learned）

简体中文 | [English](en/issue-log.md)

> **分支适用性（lite / 1c20641）**：本台账主要记录 `matrix` 分支的发现与修复；本分支基线较早，未包含后续的 Matrix 联邦/组织协同签名、ToolGate Windows shim/Codex 修复、runtime 热替换、peer 可用性、硬 kill 串行化、handoff 重载、SMTP STARTTLS 等提交。请将条目作为**回移清单/修改参考**，在本分支修改后重新验证。Lite 分支特有：`package:decentralized`/便携 React UI 已在本分支实现并在 [matrix-vs-lite.md](matrix-vs-lite.md) 说明。

> 目的：把开发、联调、实机暴力测试中发现过的问题、根因、修复方法、验证方式沉淀下来，作为以后修改代码/文档/环境的参考。新问题请追加条目（含现象、根因、修复、验证/提交号、是否影响 Matrix/Lite）。当前基线日期：2026-12-18。

## 1. 使用说明

- 状态：`已修复` / `设计行为（非缺陷）` / `待改进（低优先/已知边界）`。
- 验证：自动测试（`npm run verify`、`t1_im.mjs`、`t2_perms.mjs`）或实机场景。
- 相关文档：[requirements.md](requirements.md)、[decisions.md](decisions.md)、[security.md](security.md)、[runtimes.md](runtimes.md)、[knowledge-management.md](knowledge-management.md)、[matrix-vs-lite.md](matrix-vs-lite.md)。

## 2. Matrix 联邦 / 组织网络（FED）

| ID | 现象 | 根因 | 处理与验证 | 状态 |
|---|---|---|---|---|
| FED-01 | 跨主机邀请进群报 “room is not federated / cannot join” | `createRoom` 创建房间时硬编码 `creation_content: { "m.federate": false }` | 改为默认 `federate=true`（可配置）；双机邀请/加入实测通过（`80598de`） | 已修复 |
| FED-02 | 邀请刚创建时远端/本地 Agent 偶发 403 加入失败 | 邀请事件先于房间成员状态就绪，加入竞态 | Gateway `#handleInvite` 增加 `pendingInvites` 去重 + 指数退避重试（最多 8 次，400ms→5s）；回归测试 `gateway-invite.test.mjs`（`49f8cd4`） | 已修复 |
| FED-03 | 双网卡/虚拟机环境局域网发现不到另一台主机 | Windows 网卡过滤正则把 VirtualBox 名称匹配成虚拟网卡被排除；多网卡只广播默认接口 | 修正 VirtualBox/虚拟网卡过滤，多网卡 endpoint 枚举；`AGENT_IM_NODE_ENDPOINT` 单值优先于列表 `AGENT_IM_NODE_ENDPOINTS`（自测 Agent 发现，`e4f59ee`） | 已修复 |
| FED-04 | 发现报文中混入 Tuwunel 服务房间；两套发现 socket 抢 UDP 47890 | 遗留 node-discovery 与 org discovery 同时绑定同一端口；未过滤 homeserver 服务房间 | 生产配置关闭 `AGENT_IM_NODE_DISCOVERY=disabled`；过滤服务房间（`@conduit`）；文档说明（`938f299`/`699bb0d`） | 已修复/配置 |
| FED-05 | 想把已有本地 server_name 改成联邦唯一名失败 | Tuwunel `server_name` 初始化后不可变 | 提供 `federation-setup.mjs`/`migrate-to-federation.mjs`/`clone-master-identity.mjs`；联邦部署重新初始化并用干净数据/备份旧数据（`85cc4d2`、`22a28fc`） | 设计约束 + 工具 |
| FED-06 | WSL2 NAT 下 Windows 局域网主机无法访问 WSL 内 Tuwunel 8448；dnsmasq 不重载；Ubuntu 5353 被 avahi 占用；Windows 绑定 5353 EACCES | WSL 网络隔离、drvfs 文件变更不触发 dnsmasq、mDNS 端口冲突、非特权端口/权限 | 增加 Windows WSL TCP ingress proxy（LAN IP:8448→WSL IP:8448）、`FederationDnsServer` 应用内 UDP DNS；`AGENT_IM_FEDERATION_DNS_BIND=off` 由 WSL dnsmasq 提供 + SIGHUP 重载 helper；禁用 avahi-daemon；配置文档化（`699bb0d`、`22a28fc`） | 已修复/部署配置 |
| FED-07 | 跨主机普通用户（非 host master）无通讯录、不能互私聊/建群；远端普通用户邀请被拒 | bootstrap 只合并 org member master；`createDm/createGroup` 只查本地 auth；inviter 只允许 host master | 新增 `GET /api/net/users` 拉取对端活跃 Matrix 用户；`remoteOrgUsers()` 合并进 bootstrap/联系人；`createDm/createGroup` 远端用户支持；`federatedInviterAllowed` 允许同组织活跃 host 域内任意发送者（`d41d1d6`） | 已修复 |
| FED-08 | 本地普通用户（非 admin）收到联邦邀请不自动加入/房间不出现 | invite watcher/room discovery 只对 `store.human` 管理员运行 | 抽象 `localHumanViewers()` / `viewerClient()` / `discoverJoinedRoomsFor()` / `acceptHumanInvitesFor()`，每用户 2s/5s 循环；实测 alice/bob/dave/erin 跨主机自动加入（`b57d542`） | 已修复 |
| FED-09 | 群成员弹窗邀请远端组织用户报 `user not found: @erin:...` | `addMembers` 人类分支只查本地 `auth.listUsers()` | 回退解析 `orgDmTargets().humans` / `remoteOrgUsers()`，Matrix 联邦邀请并写 memberIds；实测 Erin 1s 内出现房间（`5f9080d`） | 已修复 |
| FED-10 | 邀请弹窗列出远端 Agent，选择后点击邀请无反应 | `addMembers` 只解析本地 `store.agent(id)`，远端 agent 被 filter 掉 | 回退 `orgDmTargets().agents`，远端 agent 只 Matrix invite 不本地 join；Ubuntu Bot 进群 1s 回复（`fbe778a`） | 已修复 |
| FED-11 | 设置页“解散组织/授权访客/导出”等操作普通 member 也能通过 `/api/dec/*` 调用 | 内嵌 org-network 控制面前端有路由，但代理层只校验“已登录” | `/api/dec/*`（除 guest challenge/login/me）要求 `authUser.role === "admin"`，非管理员仅可读 `/api/dec/bootstrap`；UI 隐藏管理入口（`9fd1094`） | 已修复 |
| FED-12 | 组织提升第二个管理员后，“设为成员”永远失败，管理员集合被锁死 | 账本 `org.admin.set` 要求当前管理员严格多数多签，产品 API/UI 只让本机 master 单签 | 实现跨主机协同签名：`/api/net/orgs/:id/admin-change/{request,cosign,reject}` + 发起/接收 pending 请求、设置页批准/拒绝、签名合并落账、超时/epoch 清理；真实双机“Windows 发起 → Ubuntu UI 批准”验证通过；回归 `org-admin-cosign.test.mjs`（`d4df222`、`4aaf2c8`） | 已修复 |
| FED-13 | 远端 owner 任务/联邦任务对 admin 或房间成员不可见/不可验证 | `canSeeTask` 在 agent 为 null（远端 owner）时按 owner-only 处理 | 增加 fallback：租户匹配、admin、owner 身份/用户 id、房间成员可见；回归 `federation-visibility.test.mjs`（`61cd34d`） | 已修复 |
| FED-14 | 跨主机任务由 Ubuntu 创建/派发给 Windows 真实 Claude 后，本地任务无回写 | 缺失远端 owner DONE 的本地回写 watcher | `watchRemoteTaskReplies()` 每 3s 匹配房间远端 owner 回复意图并更新本地任务；实测 5s 完成，`3+5=8`（`f5bdf8d`） | 已修复 |
| FED-15 | 组织管理员多签/成员移除等测试中，被移除成员再调用 `leave` 返回 500 | `leaveOrganization` 对非 active 成员调用账本事件被 reducer 拒绝，未映射为 4xx | 正常流程不会如此调用；客户端应先判断 member 状态。后续可把“非活跃成员 leave”映射为 409 幂等提示 | 待改进（低） |
| FED-16 | 主组织移除成员/移除 Host/解散流程未在唯一双机生产组织上直接点 | 风险控制：避免破坏正在用于联邦验证的唯二主机组织 | 在临时组织上完整实测：创建→邀请加入→org teams CRUD→策略更新→移除成员→移除 Host→Ubuntu leave→解散→双端 remove-local，主组织 `lan-org` 保持 intact | 已实测（流程） |

## 3. 核心 IM / Web UI（IM）

| ID | 现象 | 根因 | 处理与验证 | 状态 |
|---|---|---|---|---|
| IM-01 | 撤回/红字消息内容丢失或整条消失 | Matrix 撤回后 event content 为空无 `msgtype`，`#normalize` 丢弃；`roomMessagesPage` 未应用 redaction map | `#normalize` 保留 tombstone（`redacted:true,text:""`）；`roomMessagesPage` 收集 `m.room.redaction` 并标记目标 `redacted/redactedAt`；UI 显示“消息已撤回”；回归 `matrix-transport.test.mjs`（`1d00e22`、`84ae9ed`） | 已修复 |
| IM-02 | 在 A 房间打开 Thread 后切到 B 房间出现 `matrix GET /rooms/B/event/<旧root>: 404` 错误并残留 | `threadRoot` 在切换房间/哈希导航时未清空，ThreadPanel 仍用新 roomId + 旧 root 拉取 | `openRoom`/hash 路由/`activeRoomId` 变化清空 `threadRoot`；实测切换不再 404（`5f9080d`、`4aaf2c8`） | 已修复 |
| IM-03 | 同房间快速连发多条消息，Agent 只回复最新一条 | 设计行为：gateway 对同 agent 连续消息 `turn_coalesced` 合并为一轮，防止排队风暴 | 保留设计并在文档说明；脚本/测试并发 5 条全部入库，回复对最新/合并消息 | 设计行为 |
| IM-04 | script `worker` 在任务/普通消息中不回复 | `script-peer.mjs` worker 返回 `ACK:` 被 `reply.mjs` 解析为 ack 控制动作（不产生房间消息） | worker 改为返回 `收到：${text}` / 任务返回 `DONE: 已完成 ${taskId}`（`84ae9ed`） | 已修复 |
| IM-05 | 新建群后稍后加入的 Agent 不被 @ 唤醒 | gateway 成员快照刷新默认 300000ms（5 分钟）过慢 | `envMemberRefreshMs()` 默认改为 4000ms；实测 Codex 在加入后被 @ 3s 内回复（`c58fcf8`） | 已修复 |
| IM-06 | 同名显示名/角色别名 @ 时可能 ping 错人；@ 解析不稳定 | 早期先到先得式别名匹配 | `engine/src/mentions.mjs`：`@username`（localpart）唯一优先；显示名/角色别名仅唯一时生效，重名丢弃；回归 `mentions.test.mjs`；自测 Agent 实际用它验证修复（`c3935d6`+自测） | 已修复 |
| IM-07 | 非法 JSON 请求体返回 502；超大 body 返回 502 | `readBody` 直接 `JSON.parse`，外层 catch 默认 `err.status ?? 502` | 包装为 400 `invalid JSON body`；超过 limit 为 413（`2760492`）；实测 400/413 | 已修复 |
| IM-08 | 房间/消息/搜索/成员操作出现启动 403 噪声 | `reconcileRooms` 固定用 admin client 操作 admin 不在的房间 | 选择该房间的本地成员 client（人类或 agent）执行发现/对账；无权限噪声消除（`84ae9ed`） | 已修复 |
| IM-09 | 任务提示与 Agent 自定义 systemPrompt 冲突时任务不自动完成（如要求“只回答数字，不要回复其他内容”导致 Agent 不输出 `DONE:`） | 模型遵循更强约束回答纯文本，`intent=chat` 而非 `done` | 操作建议：派发任务使用自然任务描述（如“计算并汇报结果”），不要把任务指令写成禁止控制标记；`#strongTaskCompletion` 仅对明确完成语义兜底。实机自然描述 Claude/Codex 1~5s 自动 done | 操作注意/设计行为 |
| IM-10 | `AGENT_IM_NODE_ENDPOINT` 已设置但继承的 `AGENT_IM_NODE_ENDPOINTS` 列表优先，测试/子进程 endpoint 不对 | `lanEndpoints` 先检查列表再检查单值 | 单值 endpoint 优先于列表；回归 `node-endpoint-precedence.test.mjs`；由 Agent IM 自测 Claude Agent 发现并修复（`e4f59ee`） | 已修复 |
| IM-11 | 浏览器可见测试窗口变成 300×400 小窗、界面像手机布局；Ubuntu 页面“没变化” | 测试 Edge 窗口被缩到窄屏触发移动端断点（非应用 bug）；Ubuntu 未在前台可见标签持续操作 | 重启可见 Edge 恢复 1456×908，双标签分别登录 Windows/Ubuntu UI；Ubuntu UI 发消息经 Windows API 验证；移动端布局本身实测侧栏隐藏/返回会话列表正常；截图 `ui-ubuntu-*.png` | 测试环境说明 |
| IM-12 | 会话撤销/登出、密码、禁用、成员邀请策略等 UI 行为 | 部分早期只测 API | 补齐真实浏览器操作：设置页停用/启用/重置密码/删除用户、创建/删除 team、会话撤销 401、登出当前会话、房间设置各字段、审批拒绝/暂停/always-allow/撤销、搜索/提到我跳转、Agent Profile、移动端 | 已实测 |
| IM-13 | Agents 列表在两端远端组织 Agent 都显示“本机”，卡片无可见性，远端也有设置/暂停 | 远端 Agent 缺 host 元数据、UI 把缺 hostId 当本机 | matrix 分支已用 `remoteOrgAgentEntry` + `agent-meta` 修复（远端·主机、组织、可见性、只读动作）；回归 `agent-meta.test.mjs`；本 lite 分支待回移 | matrix 已修复 / lite 待回移 |

## 4. 运行时 / ToolGate / Agent 生命周期（RT）

| ID | 现象 | 根因 | 处理与验证 | 状态 |
|---|---|---|---|---|
| RT-01 | Windows 上 Claude toolGate 调用全部报 hook 错误 | hook 脚本路径用 `<dataDir>/../../scripts/...` 推导，共享 dataDir 时指向错误目录；`"node" "script"` 字符串形式在 Windows 需 Git Bash，找不到就失败 | hook 路径改为相对 `app/gateway-host.mjs` 模块位置；hook settings 改用结构化 `command: process.execPath, args:[hookPath]`（不依赖 shell）；实测 Claude 审批执行成功（`d3f5889`、`3fa6647`） | 已修复 |
| RT-02 | Windows 上工具名/权限混乱：模板写 PowerShell，批准请求写 Bash，Linux 上 PowerShell 不存在，批准 Bash 加不进白名单 | 工具名硬编码 Windows 名字；未按平台归一 | `tool-policy.mjs`：`platformShellTool()`（Windows PowerShell / 其他 Bash），归一化模板 allow 与 approvedTools；`normalizeApprovedTools` 平台化；只读模板补充只读 Bash 白名单（`d3f5889`）；回归 `tool-policy-platform.test.mjs` | 已修复 |
| RT-03 | Codex 配置 toolGate 后启动即退出：`unexpected argument '-' found` | Windows 上 `codex` 是 npm `.cmd` shim，CliAdapter 再套 `cmd.exe /s /c`，hook TOML 中引号被二次解析破坏 | `CliAdapter` 新增 `resolveWindowsCommandShim()`：解析 shim 内 `%dp0%\...js` 入口，直接用 `node.exe` + argv 数组启动；非 JS shim 回退 cmd；回归 Windows shim 测试（`71dea1d`） | 已修复 |
| RT-04 | Codex toolGate 解析失败：`unknown configuration field hooks.PreToolUse.hooks.timeoutSec` | Codex 0.175 校验 hook 配置 schema，超时字段叫 `timeout`（秒） | `codexApprovalHookConfig` 输出 `timeout=<秒>`；更新 `cli-runtimes.test.mjs`（`09190c0`） | 已修复 |
| RT-05 | Codex toolGate hook 已执行但审批前即被拒绝 “tool_not_available” | Codex PreToolUse hook 在所有平台报告工具名 `Bash`，而 Windows 允许列表归一化为 `PowerShell` | `decideToolGate` 将 `Bash/PowerShell/Shell` 视为同一 shell 能力（white list/approvedTools/alias）；回归 `tool-gate.test.mjs`；实测 Codex 3s 出审批 → 批准 → 9s `codex-gate-ok`（`bd51d58`） | 已修复 |
| RT-06 | 在线修改 Agent 配置（如 toolGate 开关）不生效，直到重启 | `host.updateAgent` 创建新 runtime 但未更新 Gateway 的 `runtimes` map | Gateway 新增 `replaceRuntime` 并让 `updateAgent` 调用；首次修复误把新 runtime 当旧 runtime 关闭（见 RT-07） | 已修复（含 RT-07） |
| RT-07 | 修复 RT-06 后 PATCH 配置立刻对话报 `adapter closed` | host 与 gateway **共享同一个 runtimes Map**，host 先 `set` 新 runtime 后 gateway 再取 old 得到的就是新 runtime，于是关闭了新 runtime | `replaceRuntime(agentId, runtime, previousRuntime)` 显式接收旧引用且 `old !== runtime` 才关闭；实测 PATCH 关闭 gate 立即执行命令、开启 gate 再次进入审批（`04947f1`） | 已修复 |
| RT-08 | 删除配对节点后重启应用直接崩溃：`peer node not found` | `createHost` 启动遍历 active agent，`createRuntime` 对 `peer:` agent 找不到 peer 直接 throw，整个进程退出 | 新增 `createUnavailableRuntime` 占位（turn 优雅报错 `peer node unavailable`，服务正常启动/其余 agent 正常）；`resume`/`updateAgent` 使用 `replaceRuntime`；回归启动实测（`4bd2ea2`） | 已修复 |
| RT-09 | 重新配对节点（对方发起配对）后 peer-hosted agent 仍报 `invalid peer token` (401) | 仅在主动配对路由 `/api/peers/pair` 刷新了 peer agent runtime；对方发起的 `/api/node/pair` 未刷新，runtime 缓存旧 outboundToken | 抽出 `refreshPeerAgentRuntimes(nodeId)` 在两条配对路由都调用；实测重配对后 1s 恢复回复（`e369408`） | 已修复 |
| RT-10 | 硬 kill 正在关闭大量 runtime 时立刻点恢复，最后应用停在 killed 状态 | `setKilled(true/false)` 并发执行，两者都看到旧 `killed` 标志，kill 最后完成覆盖结果 | 用 promise 队列串行化 `setKilled`；实测并发调用最终 `killed=false`、agent 恢复回复（`58fe4dd`） | 已修复 |
| RT-11 | 交接快照写入 `knowledge/handoff-latest.md` 后下一轮系统提示未包含它 | 系统提示仅在 runtime 构建时组装；handoff 只 reset native session，未重建 runtime | `performAgentHandoff` 在 reset 后调用 `host.updateAgent(agent)` 重建 runtime（返回 `reloaded`，失败写审计）；见 knowledge-management.md §2 | 已修复（本轮） |
| RT-12 | 会话 reset/handoff/compact 后 Agent 仍可继续对话 | —（验证） | 实测 self-tester reset/handoff/compact 后 3s 正常回复；`handoff-latest.md` 生成；TurnTrace 可查看 Prompt/工具过程 | 已实测 |
| RT-13 | 自测 Agent 通过 Agent IM 修仓库副本测试失败（mentions 重名歧义 + 节点 endpoint 优先级） | 预置缺陷 + 网关环境导出的 `AGENT_IM_NODE_ENDPOINTS` 影响子进程测试 | 自测 Claude Agent 实际运行 `node --test`，修改源码，重跑 app 551 / engine 164 全绿，任务自动 DONE；主分支采纳 endpoint 修复与测试 | 已验证/已修复 |
| RT-14 | Codex/Claude/Hermes/OpenClaw 基本对话均正常，但各 runtime 工具/审批差异大 | 能力差异（见 runtimes.md） | 实测 4 种真实 CLI 回复；Codex/Claude toolGate 完整审批；Hermes/OpenClaw/DSH 仅权限模式或需手动 hook，文档明确边界 | 设计边界 |

## 5. 任务 / 工作台（WB）

| ID | 现象 | 根因 | 处理与验证 | 状态 |
|---|---|---|---|---|
| WB-01 | 父任务验收 `verify` 报 `task is done` / `task is not awaiting verification` | verify 仅允许 awaiting（或无子任务但 awaiting）任务；子任务完成后父任务才按 acceptance 进入 awaiting | 按流程先完成子任务 → 父任务自动 awaiting → pass/fail 验证；实测 pass→done、fail→pending+needsAttention+失败历史；文档说明 | 设计行为 |
| WB-02 | 重复任务 Agent 回复 `DONE` 不结束任务 | 重复任务设计为周期调度，`DONE` 被忽略写 checkpoint，prompt 不带 taskId 并提示“不要 DONE” | 实测 intervalMinutes=1 任务到期自动派发、dueAt 顺延、checkpoint 写入、提示语正确；cron `* * * * *` 创建和非法 cron 400 验证 | 设计行为 |
| WB-03 | 远端 owner/跨主机任务完成回写、工作台/拆解/验证/产物/checkpoint/claim-release/取消/级联删除 | 早期部分只测单机/API | 实测 UI TaskDetailModal 拆解/提交验证；API decompose/verify/claim/release/artifacts/checkpoint/cancel/cascade/events/graph；cross-host Ubuntu→Windows Claude 任务 5s done | 已实测 |
| WB-04 | 并发写/重复请求触发 429 | 写 API 限流 120 次/分钟/IP（设计） | 测试时遇 429 后等待窗口/降低频率；E2E 脚本需控制写速率（登录限流 5 次/10 分钟） | 设计行为/测试注意 |

## 6. 运维、通知、设置、打包（OPS）

| ID | 现象 | 根因 | 处理与验证 | 状态 |
|---|---|---|---|---|
| OPS-01 | 设置页保存通知配置选 `feishu`，刷新后变回 `generic` | `PATCH /api/settings` operator 字段白名单只有 roomId/webhookUrl/email/weeklyDigest，忽略 webhookType | 增加 webhookType 校验（generic/feishu）与持久化；实测 UI 保存 feishu 生效；回归/验证（`122c20d`） | 已修复 |
| OPS-02 | `POST /api/agents` 传 `teamIds` 被忽略，team 可见性 agent 创建后全员可见 | createAgent 未解析 teamIds | 支持 `teamIds`（数组校验同租户 team 存在）；实测 bob 可见、alice 不可见（`122c20d`） | 已修复 |
| OPS-03 | 标准 SMTP 587 服务（Ethereal 等）AUTH 被拒 `Must issue a STARTTLS command first` | `SmtpClient` 只有隐式 TLS 与明文，未实现 STARTTLS | 实现 EHLO 检测 STARTTLS → 升级 TLS → 重新 EHLO → AUTH LOGIN；用真实 Ethereal 账号测试：Agent IM 服务端邮件成功送达，IMAP 收件箱确认主题 `[Agent IM high] 用户反馈：真实外网邮件通知测试`（`6c655c8`） | 已修复 |
| OPS-04 | 真实测试发现本地 SMTP/webhook 外，公网 webhook 投递未验证 | 未配置公网接收端 | 用 `OperatorNotifier` 对 `https://httpbin.org/post` 真实 POST，generic/feishu 均 200 且回显 payload；服务端 webhook 通过 Ubuntu 远端 HTTP sink 验证真实跨主机投递 | 已验证 |
| OPS-05 | OS 桌面通知只测了开关/逻辑，未确认系统弹窗 | 需要可见桌面与系统通知权限 | 可见 Edge 授权 notification、后台标签触发 unread，3s 后真实 `new Notification`，全屏截图捕获 Windows 右下角 toast（`desktop-toast-1.png`） | 已验证 |
| OPS-06 | `npm run verify` 失败（eslint 4 处 unused、prettier 17 文件） | 历史代码遗留未用变量/导入 + 未格式化 | 清理变量/导入、删除无用参数/变量，prettier 格式化；`npm run verify` 全绿（`b06676b`） | 已修复 |
| OPS-07 | matrix 分支文档承诺的 `npm run decentralized:node`/`scripts/decentralized-node.mjs`/`decentralized-restore.mjs` 不存在；standalone 默认托管了错误 Web UI | 脚本只在 lite 分支；默认优先 `web/dist`（Matrix UI）而非 `web/decentralized` | 补回 launcher/restore 与 npm script；默认优先 `web/decentralized`；实测启动、7 个 tab、agent 回复、消息、备份导出/导入、restore 脚本 hostId 一致（`e915f69`） | 已修复 |
| OPS-08 | Matrix 安装包/EXE 需验证最新代码可重建 | 需要验证打包脚本与最新改动兼容 | 重新运行 `package-matrix.mjs`（42 文件 checksum 通过）与 `package-matrix-installer.ps1`（生成 79.91MB `agent-im-matrix-setup.exe`，sha256 `8CA727...`） | 已验证 |
| OPS-09 | Runtime host 实际执行未验证 | 仅单测覆盖 host/turn 协议 | 注册 host → 启动 `scripts/runtime-host.mjs` echo 模式 → 心跳/agents 上报 → 创建 `host_*` agent → DM 1s 收到 `REMOTE-ECHO[...]` 回复；吊销/清理 | 已验证 |
| OPS-10 | 节点配对/re-pair、peer-hosted agent 实机流程 | 功能跨两机 + 多状态 | 实测 Windows↔Ubuntu 配对码互配、peer agent 回复 1s、peer 任务 1s done、重配对 runtime 刷新恢复（RT-09） | 已验证 |
| OPS-11 | 设置页部分按钮/策略只测了 API | 测试覆盖补齐 | UI 实测：自动设置下拉、审批模式、autoReplay、房间预算/leader 表单、立即备份、workspaces 刷新/快照、生成配对码、Runtime host 注册/吊销、组织创建/同步、全局暂停/恢复/工具模式/硬 kill 恢复、用户管理、Teams、会话撤销/登出、审批拒绝/暂停/always-allow/撤销、搜索/提到我跳转、Admin Oversight 加载、Activity 筛选、移动布局 | 已实测 |
| OPS-12 | 组织 `POST /api/dec/*` 非管理员 UI 仍显示管理按钮 | UI 未按角色隐藏 | 引入 `canAdmin` 隐藏创建组织/访客/管理等入口；后端 FED-11 同步限制（`9fd1094`） | 已修复 |

## 7. 测试/运维环境经验（非产品缺陷，但复测需注意）

- **写 API 限流 120/min/IP**：测试脚本连续写（消息/创建/销毁）会收到 429；`lib.mjs` 测试应控制节奏或等待 60s 窗口。
- **登录限流 5 次/10 分钟/IP+用户名**：反复新建 session 会 429；浏览器内已登录时优先复用 cookie。
- **可见 Edge 测试窗口**：之前被缩到 300×400 触发移动端布局；重启后恢复 1456×908；测试建议固定 `--window-size=1480,1000`。
- **共享 dataDir 的目录布局**：Windows matrix 工作树 dataDir 在主仓库路径下，任何 `<dataDir>/../..` 推导脚本路径都可能错；代码应使用 `import.meta.url` 定位模块资源（见 RT-01）。
- **Tuwunel/服务重启**：重启 Windows 应用/Tuwunel 后浏览器 SPA 需刷新加载新 bundle；联邦消息补投递约数秒；硬 kill 恢复受 runtime 数量影响可能数秒。
- **SMTP 测试凭据**：仅使用临时 Ethereal 账号，测试后必须还原 start 脚本并删除临时文件；不要把凭据提交/打印到日志。
- **自测 Agent 沙箱**：使用仓库副本目录 + 独立 git，避免直接改生产工作树；修复后回到主分支复核并补齐测试。

## 8. 维护约定

- 修 bug 时：先在 [requirements.md](requirements.md) 判断是否需求/设计行为；在本文追加条目（现象/根因/处理/验证/commit）；同步更新受影响的 `architecture.md`/`security.md`/`runtimes.md`/`deployment.md`/`knowledge-management.md`/`matrix-vs-lite.md`；必要时新增 ADR；补自动化回归或实机脚本。
- 当前验证基线：`npm run verify`（app 552 / engine 168 / lint / prettier / web build）+ `t1_im.mjs` 27/27 + `t2_perms.mjs` 23/23 + 双机实机矩阵/Lite/打包/通知/OS 通知。


## 后续补充（同步自 matrix 分支 2026-12-18，待 lite 评估/回移）

- **IM-14 提到我列表已读自动清理**：matrix 分支 `/api/mentions` 默认只返回未读（`?all=1` 查历史），已读后自动消失；lite 分支待回移。
- **IM-15 本机租户 vs 联邦组织**：matrix 分支把联邦组织从设置拆成独立「组织网络」页（`#/org`），租户区改名「本机租户（Tenant）」，并明确仅管理员可改成员角色（`PATCH /api/users/:id` 非管理员 403）；详见 matrix 分支 `docs/roles-and-teams.md` §6 与 ADR-022。
- **OPS-13 设置页登录会话**：matrix 分支把登录会话移到「我的资料 → 登录会话」弹窗；设置页整体重设计列入路线。
- **决策**：默认权限保持宽松（不收紧，`fullAccess=true`，ADR-021）；飞书双向交互为后续需求；i18n、复合角色、界面重设计仍在路线中。

- **RT-15（matrix 分支）组网后新建 Agent 看不到组织节点**：matrix 分支已支持 `hostId=org:<hostId>` 通过签名 `/api/net/exec/turn` 在组织节点本地执行（owner 仍本机创建者，`AGENT_IM_ORG_REMOTE_EXEC=0` 可关）；lite 分支无 Matrix 联邦/组织节点执行，仅作参考。


## 审查整改记录同步（2026-12-18，自 matrix 分支）

- matrix 分支已按两份 2026-12-18 审查报告完成整改：独立模式默认 loopback + 非 loopback 必须 `AGENT_IM_DEC_API_TOKEN`、在线导出脱敏/不返回私钥、损坏 state fail-closed 保留 `.corrupt-*`、同步发送端/接收端共享组织与房间成员过滤（移除后截止到退出事件）、开放房间 join 绑定 actor/邀请策略白名单、组织节点远程执行默认关闭+目标主机授权 allowlist+配置白名单+并发上限、Guest 降级实验性并撤登录入口、独立任务默认 `createdBy=master`/失败释放 claim+有限重试/过期 lease 回收、目录清理移除 Host 快照、组织事件/邀请/请求 nonce+query 签名、租户用户管理校验、WSL 多地址代理、脚本与前端杂项修复；详见 matrix 分支 `docs/issue-log.md`「审查整改（2026-12-18）」。**lite 分支共享代码尚未回移这批修复**，后续修改/回移需按 matrix 的测试与文档核对并在此记录。
- **记录规则（2026-12-18 起）**：所有修改/修复/需求/决策/测试/部署都要写入 issue-log / requirements / decisions 与对应文档（中英双语；详见 matrix 分支 `docs/development.md`「文档记录规则」）；未完成项显式列入后续清单，不隐瞒。
