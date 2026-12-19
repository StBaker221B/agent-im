# P4 实机验收报告（p4-run2）

- 日期：2026-12-19（Asia/Shanghai）
- 执行人：hermes-general（task-mxtaq8r3-484959）
- 代码基线：`61be2552dbb2554fba7749082bb85e3fdaeae903`（`verify-head.txt`；工作树有并行 agent 未提交改动，未由本次 P4 修改产品代码）
- 隔离实例：`http://127.0.0.1:18991`，`P4_ROOT=C:\Users\user\AppData\Local\Temp\agent-im-p4-p4-run2`，`dataDir=<P4_ROOT>\data`，隔离 homeserver `http://127.0.0.1:18008`（`server_name=localhost`）；生产 8791/8790 未触碰（8791 全程 `p0_config_only` / `effective=1`）。
- 证据目录：`docs/design/p4-evidence/p4-run2/`（密码/token/私聊原文未写入；M2 raw 哨兵值已替换为 `[redacted]`，仅保留命中结果）。

## 总结论

| 项 | 结论 | 要点 |
|---|---|---|
| pre/post/rollback 脚本 | PASS | pre 18/0/0、post 19/0/0、post2 19/0/0、rollback 13/0/0（pass/fail/skip；均 8 manual） |
| M1 双 room 并发时间线 | PASS | 2 lane 时间交叠，各 1 条正确回复，无重复/错误 |
| M2 共享记忆与 raw 隔离 | PASS | A/C 互知 ACODE/CCODE；memory seq 1..6 连续；memory 文件 0 raw 命中；turns/audit 无跨房间 raw |
| M3 取消（lane vs agent） | **FAIL（部分）** | lane 取消 PASS；scope=agent 两 turn 均中断，但 B 的 protected @ 重放失败 `session: lane session is already active`，未重放 |
| M4 cap 与排队 | PASS（溢出 SKIP） | cap=2 硬约束；C waiting 后只执行一次；溢出保护未触发（3 房间夹具 < maxLaneDepth 32） |
| M5 重启恢复 | PASS（附注） | 忙碌重启命中 1 active；`1 turn receipt marked unknown` + `inbox reconciled: 1`；B2 unknown/stale 未重复回复；memory 30→34 连续；无旧 PID/重复 session |
| M6 ToolGate | **FAIL（部分）** | 双 lane 审批隔离/字段、B 批准后继续、第二轮新 turnId/epoch、旧审批/取消后 409 stale 均 PASS；A 审批后未继续写文件（回合已结束）FAIL |
| M7 回归 | 部分 PASS / SKIP | `npm run verify` PASS（app 685/685、engine 239/239、lint/prettier/build）；browser-functional 到 116 checks 因隔离夹具缺未读 mention 停止（SKIP）；parallelism=1 下 engine 239/239、串行消息、串行 ToolGate 通过；IM-87 重启检查未由 admin 记录（SKIP 待补） |
| P4-T2 回滚 | 部分 PASS / **FAIL（队列重放）** | rollback/off/effective=1、drain 响应、memory/无重复/无旧 PID/新串行消息与 ToolGate 均 PASS；但 3 条保留 inbox（C + A/B coalesced）重启后一直 `pending attempts=0`，未重放 |

## 逐项记录

### M1 双 room 并发（PASS）
- A/B 约 1 秒内触发 `p4-agent-a`；health/agents 观测 `activeTurns=2`、两条 lane 时间交叠（`m1-audit.json` 的 `overlap=true`、`turn_started/turn_finished` 各 1）。
- 房间 A/B 各只有 1 条 agent 回复（`M1-A-p4run2-OK` / `M1-B-p4run2-OK`），无错误。
- 证据：`m1-audit.json`、`m1-messages.json`、`m1-health.json`（证据中 `m1-messages.json` 显示 2 条消息/房间；`m1` 脚本首次等待条件未正确 break，但原始快照与 audit 完整）。

### M2 共享记忆与 raw 隔离（PASS）
- A/C 分别注入 ACODE/CCODE（info1/info2）；A 与 C 的回忆回复都包含两个代码（`aRecallHasA/C=true`、`cRecallHasA/C=true`）。
- `memory.log.jsonl` seq 1..6 连续（`prevSeq` 连续、无空洞）；`memory.commits.json` 与 snapshot/profile 可读。
- memory 目录 4 个文件均无 raw 哨兵命中；turns/audit 中 A 房间记录不含 C 哨兵、C 房间记录不含 A 哨兵（`crossRoomRaw=[]`）；M2 唯一 raw 命中仅来自原始触发文本自身，未进入 memory。
- 证据：`m2-memory.json`。

### M3 取消（lane PASS；agent FAIL）
- **lane scope**：A/B 两 lane active（长文任务）+ C protected @ 排队；对 A `POST /api/rooms/<A>/interrupt {scope:"lane",agentId:"@p4-agent-a:localhost",turnId:...}` → A 中断、B 继续并回复 `M3L-B-p4run2-OK`、C 只重放一次（1 条 `M3L-C-p4run2-OK`）；无重复回复。
- **agent scope**：A/B 再次两 lane active，`{scope:"agent"}` 后两个原始 turn 均 `turn_interrupted`；A 的 protected @ 重放一次成功；**B 的 protected @ 未重放**：`gateway-state.json` inbox 记录 `status=failed, reason="session: lane session is already active", attempts=0`，B 无回复；对应旧 turn 最终 `status=failed, errorCode=session_error`。
- 初步定位（待 codex 确认）：`engine/src/gateway.mjs` `#interruptMockAgent` 在中断 slot 后很快按 `keptProtectedEventIds` 调度 protected 重放，B lane session 尚未释放/清理完成即撞上 `lane session is already active`，事件被标 failed 且无重试；lane scope 未同时命中该竞态。
- 证据：`m3-cancel.json`（lane scope + 初次 agent scope）、`m3-agent-scope.json`（agent scope turns/audit/inbox 复盘）。

### M4 cap/排队（PASS；溢出 SKIP）
- `AGENT_IM_AGENT_PARALLELISM=2`、node cap=2；A/B 占满后 C 进入 waiting，观测 `activeTurns/activeLanes≤2`、`nodeActive≤2`、无第三 lane 同时 active。
- A/B 释放后 C 才启动且仅回复 1 次（`M4-C-p4run2-OK`）；audit 有 `turn_queued`，`C` 首个 `turn_started` 晚于 A/B 首个 `turn_finished`。
- **SKIP**：maxLaneDepth=32 / queueDepth=1000；3 房间夹具只达到 waiting=1，未触发 `lane_overflow/queue_full`（未虚报通过）。
- 证据：`m4-cap.json`。

### M5 重启恢复（PASS，附注）
- 第 1 次（09:49 本地）为**干净重启**：实例已空闲；新 PID 77408；旧 PID 80080 无残留；memory 25→30 连续、turn id 唯一、无重复回复；`post-clean-restart.json` / `m5-post-clean-restart.json`（仅作干净重启证据，不冒充忙碌重启）。
- 第 2 次（忙碌重启）：重启前 `m5-busy2.json` 记录 `activeTurns=2 / activeLanes=2 / waiting=1 / coalesced=2`，备份 `backups/m5-pre2`（41 文件）；admin 09:56 重启，新 PID 5516；启动日志：`1 turn receipt(s) marked unknown after restart`、`inbox reconciled: 1`。
- 重启后：`runningTurns=0`；B2 turn `status=unknown, errorCode=stale`（未自动重复回复）；A1/A2/B1 各 1 条回复、C 1 条回复；turn 40 条、id 唯一、pre ids 全保留；memory 30→34、seq 连续、commits 34；native session map 3/3 唯一；旧 PID 77408 已退出；`--phase post --compare pre.json` **19 pass / 0 fail / 0 skip**。
- 附注：重启瞬间实际仅 1 个 active turn（A2/B1/C 在管理员操作前已自然完成），pending/coalesced 重放窗口未完全覆盖；1 条 inbox 被 reconcile 为 `failed: stale after restart`。
- 证据：`m5-busy2.json`、`m5-pre2.json`、`post2.json`、`m5-post2.json`；干净重启见上。

### M6 ToolGate（部分 PASS；A 续跑 FAIL）
- 双 lane 同时触发同名 `Write`：两条审批分别带不同 `laneKey/slotId/turnId/epoch`（`dualLaneDistinct=true`），工具均为 `Write`。
- 只批准 B（或批准后 B 仍 active）：B 继续写 `p4-m6-b.txt` 并回复 `DONE-M6-B-1-p4run2`；A 的审批保持 pending 期间未跨 lane 放行（`bPendingWhileA=true`）。
- 第二轮同 persistent session：新审批 `turn-h0s3j7` / epoch `1:24`（旧 `turn-582gej` / `1:22`），旧审批状态 stale，复用决定返回 **409 `approval_stale`**。
- 取消 lane 后决定 A/B 旧审批：均 **409 `approval_stale`**；audit `approval_stale=11`；`tool_gate` lane-scope 事件 19 条全部带 `laneKey/slotId/turnId/epoch`，缺失 0。
- **FAIL**：A 的审批在 pair 出现后 6ms 内批准（`latencyMs=6`），但 A 的回合此前已因 hook 拒绝而结束，A 只回复 `Write 工具调用被审批拦截...`，未写 `p4-m6b-a.txt` / `p4-m6-a.txt`（`fileA=null`）；审批虽 200 approved，随后随回合结束变 stale。B 成功是因为其回合在批准到达时仍 active 并在重试中消费审批。
- 初步定位（待 codex 确认）：Claude PreToolUse hook 返回 deny 后模型结束回合，控制面审批是“下一次工具调用才 consume”；没有 hold/pause 回合或批准后重新驱动，导致人类来不及在回合存活期内批准时出现“批准成功但无效果”。
- 证据：`m6-toolgate.json`、`m6b-approve-flow.json`。

### M7 回归（部分 PASS / SKIP）
- `npm run verify`：**exit 0**；app `npm test` 685/685 pass、engine 239/239 pass、eslint/prettier 通过、vite build 通过（`verify.log`、`verify.exit`）。
- browser-functional 基线（脚本 `scripts/browser-functional.example.json`，隔离 18991，admin 登录）：先因隔离实例无房间（0 rooms）失败；补建 `P4 Browser Room`/`P4 Browser Room 2`/`smoke-room` 及消息后推进到 **116 checks**，因隔离夹具缺“未读 mention”（`@p4-after` 提及被打开房间清掉/无 MentionView fixture）在 STEP 7 停止；不是已证伪的产品断言，但也没有完整通过，**记 SKIP（夹具不足）**，日志 `browser-functional-default.log`。
- rollback/parallelism=1 回归：见 P4-T2；`npm --prefix engine test` 在 rollback 状态下 239/239 pass（`engine-test-rollback.log`）；新串行消息正常回复（`rollback-serial-message.json`）；串行 ToolGate 创建 approval（`laneKey=null, slotId=null, epoch=null, turnId` 存在，Write high risk），deny 200 且未写文件（`rollback-serial-toolgate.json`）；browser-functional 在 p1 未重跑（同一夹具缺口，SKIP）。
- **IM-87**：admin 重启后仅回报 health/PID，未提供 PowerShell/工具清单检查记录；记为 **SKIP/待补**（本次证据不伪造）。

### P4-T2 回滚演练（部分 PASS；队列重放 FAIL）
- 前置（`rollback-api.json`）：备份 `backups/p4-rollback-pre`；置为 `activeTurns=2 / activeLanes=2 / waiting=1 / coalesced=2`；`POST /api/admin/parallelism/rollback {reason:"p4-t2-rollback-p4run2"}` → HTTP 200 `{ok:true, drained:true, cancelled:2, waiting:1, coalesced:2, pendingInbox:3, featureState:"rollback", effectiveParallelism:1, restartRequired:true, nextLaneSchedulerMode:"rollback"}`；audit `parallel_rollback_drain` / `parallelism_admin_rollback_requested`。
- 回滚重启：admin 10:02 停旧 PID 5516（4 进程），新 PID **7412**；health `featureState=rollback`、`parallelism.effectiveParallelism=1`、`laneScheduler.configuredMode=rollback`、`effectiveMode=off`、`effectiveParallelism=1`、`blockedReason=rollback_requested`、`fallbackDraining=false`、active/waiting/coalesced=0；旧 PID 无残留（`rollback-post.json`）。
- `--phase rollback --compare pre.json`（含 `--rollback-feature rollback`）：**13 pass / 0 fail / 0 skip**；memory 34→34 连续、commits 34、无减少；turn 42 条 id 唯一、running=0；native session 3/3 唯一；无重复回复；rollback audit 事件 3 条可见。
- 串行回归：新消息 `@p4-agent-a 请只回复 RB-SERIAL-p4run2-OK` 正常回复（`rollback-serial-message.json`）；串行 ToolGate 行为见 M7。
- **FAIL（pending/coalesced 重放）**：rollback API 保留的 3 条 inbox（C 的 protected @ + A/B 的 coalesced）在重启后仍为 `status=pending, attempts=0`（无新 turn、无回复；`rollback-post.json` 的 `inboxPreserved`），发新串行消息后仍 pending、未被唤醒处理；即“保留在数据里”成立，但“恢复后按设计重放一次/保护触发可见恢复”不成立（用户消息永久悬置）。初步定位（待 codex 确认）：rollback/off 模式下无调度器重放 drain 留下的 `pendingInbox`（或重启恢复仅 reconcile active-origin inbox，不处理 pending/coalesced 条目）。
- 证据：`rollback-api.json`、`rollback.json`、`rollback-post.json`、`rollback-serial-message.json`、`rollback-serial-toolgate.json`、`engine-test-rollback.log`。

## 失败/待修清单（交 codex 定位与回归）
1. **M3 agent-scope protected @ 重放竞态**：B 事件 `failed: session: lane session is already active`（attempts=0），未重放；`m3-agent-scope.json`。
2. **M6 ToolGate 审批后回合不续跑**：A 6ms 内批准仍无效，回合结束→审批 approved 后 stale；`m6b-approve-flow.json`。
3. **P4-T2 回滚后 3 条 pending inbox 不重放**：`rollback-post.json`、`rollback-serial-message.json`。
4. 待补/非阻塞：M4 溢出保护未触发（SKIP）；browser-functional 隔离夹具缺未读 mention（SKIP/116 checks）；IM-87 重启检查记录缺失（SKIP）。

## 未完成/风险
- 本次 P4 发现 3 个并行/回滚路径缺陷（M3、M6、P4-T2），**不建议启用生产并行**；按 claude-general 安排由 codex 修复并回归。
- 实例 18991 保持运行（PID 7412，rollback 配置），按要求未自行清理；P4_ROOT、隔离 homeserver 18008、p4-* 夹具待 admin 决定统一清理。
- 生产 8791 未触碰；本次未改产品实现，仅生成证据/报告/issue-log。
