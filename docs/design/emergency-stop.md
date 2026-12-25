# Agent 急停设计（Esc 式直接中断，R-EMERGENCY-STOP-01）

- 日期：2026-12-25
- 状态：**设计稿（待 admin 评审）**
- 相关需求：新增 `R-EMERGENCY-STOP-01`；相关 `R-AGENT-DM-01`、`R-EXT-03`、`R-EXT-04`

## 0. 结论先行

1. **当前已有“停止/暂停”能力，但没有像在 agent 窗口按 Esc 那样统一、即时、可直接按下的急停**：
   - 内部 gateway 驱动的 CLI agent：`interruptAgent`/`interruptTurn` 可以中断 turn 并 kill CLI 进程树（Windows `taskkill /T /F`、POSIX `SIGKILL`），房间暂停会中断当前活跃 turn；但入口藏在会话头/活动面板/设置里，没有 Esc 快捷键，也没有全局急停。
   - 外部 agent（`driver=external`，bridge/MCP）：gateway 没有其 turn 记录，`interruptAgent` 基本 no-op；bridge 正在跑的 CLI 子进程无法被 Agent IM 杀掉；MCP 宿主（如 Hermes）完全不受控。暂停房间只是阻止新唤醒，已开始的执行和晚到的发送没有被硬拒绝。
2. **设计目标**：提供与 agent 窗口 Esc 等价的“立即生效、可预期、全链路”的急停：
   - **Esc = 当前会话急停**（无弹窗/菜单时）：立即中断当前房间所有活跃 turn、清空排队；
   - **全局急停**：一键/快捷键停止所有房间所有活跃 agent，并冻结外部 agent 投递；
   - **外部 agent 可取消**：新增控制通道，让 bridge 能杀掉运行中的 CLI；对 MCP/常驻宿主提供取消事件 + 平台硬拒绝兜底；
   - **所有结果可审计、可恢复**（急停 ≠ 永久暂停；恢复后按正常消息继续）。

## 1. 现状审计（代码事实）

| 能力 | 现状 | 位置 |
|---|---|---|
| 中断单 agent 当前 turn | `interruptAgent()`：标记 turn interrupted、inbox failed、runtime.interrupt、审计 `turn_interrupt` | `engine/src/gateway.mjs:1054` |
| 中断房间活跃 turns | `interruptTurn()` / `setRoomPaused()`：清空队列、调用 runtime.interrupt、`turn_interrupt` 审计 | `gateway.mjs:1277`、`gateway.mjs:1361` |
| CLI 进程强杀 | `CliAdapter.interrupt()` → `#kill(child)`（Windows `taskkill /PID … /T /F`，其他 `SIGKILL`）；ClaudeAdapter 同 | `engine/src/cli-adapter.mjs:772-795`、`engine/src/claude-adapter.mjs:646` |
| 房间暂停 | `POST /api/rooms/:id/pause`（成员 + 房间 owner/admin）；`setRoomPaused` 中断活跃 turn、清队列、阻止新唤醒 | `app/server.mjs:17590`、`gateway.mjs:1361` |
| 中断接口 | `POST /api/rooms/:id/interrupt`（成员 + 房间 owner/admin；可传 `scope/agentId/turnId`） | `app/server.mjs:17608` |
| 管理台暂停 | `POST /api/admin/rooms/:id/pause`（admin） | `app/server.mjs:15487` |
| UI 按钮 | 会话头「停止」（停止所有活跃轮次）、「暂停」（房间）、活动面板每个 agent「停止」、输入框「全部停止」、设置「暂停所有 agent」「硬 kill」 | `web/src/components/ChatView.jsx:1297-1317`、`App.jsx:1134-1147`、`1751-1782` |
| Esc 键 | 仅用于关闭菜单/弹窗/回复编辑等，不触发急停 | `ChatView.jsx:561-601`、`App.jsx:308` |
| 外部 agent | `driver=external` 时 gateway 只往 inbox 记 pending，不创建 turn/不拉起 runtime；`interruptAgent` 找不到 turn → `no active turn`；bridge 轮询 `/wait` 后 spawn CLI 并 await，期间无法被服务端中断；`externalSend` 在房间 paused 时是否拒绝需补齐（当前未见统一 409 校验） | `gateway.mjs:2791/2947/3197`、`scripts/agent-im-bridge.mjs` |
| 暂停所有 agent | 设置页「暂停所有 agent」当前轮会跑完，仅阻止下一轮（UI 提示如此） | `App.jsx:1751` |

### 缺口清单

1. 无 Esc 快捷键；无统一「急停」语义（停止/暂停/暂停所有/硬 kill 各自语义不同、入口分散）。
2. 无全局「停止所有房间所有 agent」的一键/快捷键（管理台 pause 只针对房间）。
3. 外部 agent 无法被真正中断：bridge 子进程不能杀；MCP/常驻宿主无取消信号；暂停房间未硬拒绝外部发送/晚到结果。
4. 中断后待处理事项（排队 turn、inbox、pending 审批/决策）清理不完整/行为不一致。
5. 急停后 UI 反馈与最终状态缺少统一（乐观显示“停止中…”、结果、失败提示）。
6. 子 agent（Claude Task/Codex 子进程）随父 CLI 进程树被杀（Windows `/T` 可覆盖），但外部宿主内的子 agent 不可控，需要在 UI 明示。

## 2. 目标与非目标

**目标**

- 用户在任何会话界面按 `Esc`（在没有其他 Esc 语义时）立即停止当前会话的活跃 agent 运行；目标延迟：本地 CLI < 500ms（发出 kill 到进程终止），外部 bridge 在线时 < 1s 收到取消并杀子进程。
- 提供全局急停（header 按钮 + 命令栏 + 快捷键），一次冻结全部活跃执行（内部 CLI 强杀 + 外部 agent 暂停投递/发送 + 队列清空）。
- 外部 agent 控制通道：bridge 可被取消；MCP/常驻宿主收到取消事件（best-effort）且平台层硬拒绝继续写入。
- 急停后的状态、审计、恢复语义明确且可测试。

**非目标**

- 不提供“按 Esc 立即杀死宿主进程”（如 Hermes 整个 gateway/桌面进程）；不跨机器杀远端主机上的外部进程。
- 不改变模型/工具权限与审批策略（急停只取消当次执行，不撤销权限配置）。
- 不替代现有「暂停房间/暂停所有 agent/硬 kill」；这些能力保留并统一到急停分层中。

## 3. 急停分层与语义

### 3.1 三个层级

| 层级 | 触发 | 作用范围 | 行为 |
|---|---|---|---|
| **L1 单 Agent 停止** | 活动面板/消息头单 agent「停止」按钮 | 指定 agent（当前房间或跨房间 scope=agent） | 中断其活跃 turn + 杀本地 CLI；保留房间其他 agent/队列 |
| **L2 会话急停（Esc）** | 会话内按 `Esc`（无更高优先级 Esc 上下文）或会话头「停止」 | 当前房间所有活跃 turn | 中断并清理该房间所有活跃 turn、清空排队；房间不持久暂停（可继续新消息）；外部 agent 发 `interrupt` 控制事件并拒绝其本轮晚到发送 |
| **L3 全局急停** | 顶部常驻「急停」按钮 / 命令栏「急停全部 Agent」/ 快捷键 `Ctrl/Cmd+Shift+X`（可配）；仅 admin（或 owner 对自己 agents） | 所有房间所有活跃执行 + 所有外部 agent 投递 | 内部 agent：同 L2 全量中断；外部 agent：全部暂停投递/发送（或按配置暂停其活跃房间）；清空所有队列；审计 `emergency_stop` |

> 说明：L3 会选择「暂停投递 + 中断当前」而不是「永久暂停所有 agent」，避免急停后忘记恢复导致全线静默；可在 UI 顶部显示「已于 HH:mm 急停，N 个 agent 待恢复」并提供恢复入口/自动恢复新消息规则。具体是否自动恢复由现有 `paused` 语义决定：建议 L3 后处于“已暂停投递”状态，需要用户点「恢复」或在设置中恢复；并提供明确提示。

### 3.2 Esc 按键优先级

在 ChatView 中按 `Esc` 时依次判断，第一个命中的生效：

1. 图片 lightbox / modal / 右键菜单 / 命令栏打开 → 关闭该层（现有行为）。
2. 正在编辑消息 / 回复中 / 输入法组合中 → 退出编辑/取消回复（现有行为）。
3. 右面板内输入态聚焦 → 清空/退出输入态（现有 `RightPanel` 行为）。
4. 否则 → **L2 会话急停**：调用急停 API，显示短暂 toast「已停止 N 个运行中的 agent」（0 个时提示「没有运行中的 agent」或不打扰）。

键盘可发现性：会话头「停止」按钮 title 增加「跳过 Esc 停止当前对话中的 Agent」；输入框占位/提示在有活跃 turn 时可显示 `Esc 停止`。

### 3.3 外部 agent 的控制与硬约束

**控制通道（server → external agent）**

- Agent API 新增控制事件：在现有 inbox/SSE `/events` 中增加 `type: "interrupt"` 事件（payload：`roomId`、`turnId?`、`reason`、`at`）；或提供独立 `GET /api/agent/v1/control?after=&timeout=` 长轮询/SSE，专供取消信号，避免与业务 inbox 混用。
  - 推荐：复用 `/events` SSE（已有通道）并新增 `/wait` 返回 `interrupt` 事件；bridge 在运行 CLI 期间并行监听 `/events` 或 `/control`。
- Bridge（`scripts/agent-im-bridge.mjs`）改造：
  - 主循环拆成「事件触发」+「运行期取消监听」：运行 CLI 时启动取消监听（SSE 长连或短轮询 `GET /control?agentSession=...`）；收到 `interrupt` → `taskkill /T /F`（Windows）或 `SIGKILL`（POSIX）杀掉子进程树；不再发送回复；ack 当前事件 `skipped/interrupted`；记录日志/审计。
  - 每个 bridge 运行实例向 server 注册 `bridgeSessionId/currentEventId`（可通过新接口 `POST /api/agent/v1/control/claim` 或 heartbeat），使 server 能把 interrupt 精确送到正在执行的 bridge。
- 常驻宿主（Hermes 等 MCP 模式）：
  - 收不到进程信号时，平台层做到：房间/agent 置为 paused/interrupted 状态；**拒绝该 agent 的后续 send（409 `agent_interrupted` / `room_paused`）**；清空未消费 inbox 或标 `skipped`；webhook 订阅者收到 `interrupt` 事件（扩展 `AGENT_WEBHOOK_EVENTS`），由宿主（如 Hermes 插件）决定是否 `cancel` 本地 turn。
  - UI 在外部 agent 被急停时显示准确提示：「已暂停平台投递/发送；外部宿主（如 Hermes）的本地执行可能仍在运行，需宿主配合取消」。

**平台硬约束**（无论外部 agent 是否配合）：

- `externalSend` / `externalSendMedia` / `agentim_send` 在房间 paused 或 agent interrupted 状态下拒绝（409），不写消息、不唤醒其他人；
- `wakeExternal` 在 paused 状态不投递；inbox 中 pending 的唤醒标记 `skipped` 或保留待恢复按设计；
- 晚到的发送结果丢弃并审计 `send_rejected_interrupted`。

## 4. 中断后的状态与恢复

- Turn 状态：`interrupted`（保留已有 `turn_interrupt` 审计、`interruptedTurns` fence；`TurnTrace` 显示中断原因/操作者）。
- 队列：L2/L3 清空当前房间/全局队列（与 `engine.interrupt(clearQueue:true)` 一致）；被清空事件标记 `interrupted` 或 `skipped`（不自动重放，避免“按了停止又自己跑起来”）。
- 审批/决策：当前 turn 关联的 pending 工具审批/决策标记失效（复用 `invalidateDecision`/`reserveDecisionAnswer` 思路），UI 托盘中显示「已随急停取消」；不影响其他 agent 的审批。
- 房间/agent 暂停状态：L2 不改变房间长期 `paused`；L3 暂停外部投递，提供顶部恢复条/管理台恢复入口；恢复后不重放已作废事件。
- 幂等：重复按 Esc 不报错，返回 `{ok:true, interrupted:[]}` 或上次结果；API 设计为幂等。

## 5. 接口设计（建议）

- `POST /api/rooms/:id/interrupt`（扩展/保持兼容）：
  - 允许房间成员、房间 owner/admin、以及 **agent owner 监督者**（见 DM 设计）调用；
  - 默认 `scope: "room"`（当前房间全部活跃 turn，等价 Esc），返回 `{ok, interrupted:[{agentId,turnId}], external:[{agentId,eventId}], skipped:[...]}`。
- `POST /api/agents/:id/interrupt`：owner/admin；中断该 agent 跨房间活跃 turn，并向其外部 driver 发控制事件。
- `POST /api/emergency-stop`：admin（或 scope 内 owner）；L3 全局；返回受影响统计与当前暂停状态；写审计 `emergency_stop`。
- `GET /api/emergency-stop/status`（可选）：当前是否处于急停暂停、待恢复 agent 列表。
- 控制事件：`GET /api/agent/v1/events` 新增 `interrupt` 事件类型；`POST /api/agent/v1/control` 可选（bridge 注册当前执行）。
- 审计：`turn_interrupt`（已有）、`emergency_stop`、`emergency_stop_resume`、`external_interrupt_delivered`、`external_interrupt_rejected`。

## 6. UI 交互

- 会话头「停止」按钮：保留并作为 Esc 的可点击等价物；有活跃 turn 时高亮/显示计数；点击后进入“停止中…”短暂态（≤1.5s 或直到 API 返回）。
- 顶部/命令栏「急停全部 Agent」：仅 admin 可见；确认弹窗（或长按）防误触，但要一键可达；显示影响范围「将停止 N 个房间 / M 个 agent」。
- 快捷键：`Esc`（会话内，遵循 §3.2 优先级）与 `Ctrl/Cmd+Shift+X`（全局，避开系统快捷键；在 `web/src/platform.mjs` 扩展平台化提示）。命令栏加入「急停当前会话」「急停全部 Agent」。
- 外部 agent 反馈：在活动面板/会话中区分 `gateway` 与 `external`，急停对 external 显示“已请求中断；宿主可能稍后停止”或“已暂停平台投递”。

## 7. 测试与验收

1. 内部 CLI：启动一个慢命令（`script` runtime/真实 CLI sleep），按 Esc / 点停止 → <1s 内进程树被杀、turn 标记 interrupted、队列清空、UI 状态更新、审计记录。
2. 多 agent 房间：一个活跃、一个排队，Esc 后两者都不再运行；新消息可重新开始（L2 非持久暂停）。
3. 外部 bridge：fake CLI 环境 sleep → 服务端 trigger L2/L3 → bridge 收到控制事件杀掉子进程、不发送旧回复、ack interrupted；日志/审计可见。
4. MCP/常驻宿主：发送 interrupt 后平台拒绝该 agent 的 `agentim_send`（409）、inbox pending 清零/标记；UI 提示宿主可能仍在执行。
5. 房间暂停：暂停后 gateway 与 Agent API（含 bridge/MCP）都拒绝发送（409 `room_paused`），恢复后可发送。
6. Esc 优先级：弹窗/菜单/编辑/右面板输入态时 Esc 仍然先关闭它们，不误触急停。
7. 全局急停：admin 触发后全房间无新 turn；外部投递暂停；恢复后可继续；审计 `emergency_stop` 完整。
8. 幂等/并发：双击/并发 Esc 只产生一组中断记录，无异常。

## 8. 实施切片

- **S1 会话 Esc 急停 + 反馈**：会话内 Esc 优先级、调用现有 interruptTurn(scope=room)、UI 停止中状态/toast、命令栏入口、审计补充；单测 + browser-functional。
- **S2 房间/agent 发送硬约束**：paused/closed/interrupted 状态在 gateway、Agent API、externalSend、media send 的统一校验与 409；测试覆盖。
- **S3 外部 bridge 取消**：控制事件、bridge 并行取消监听、杀子进程树、ack skipped；测试（fake runtime）。
- **S4 全局急停**：`POST /api/emergency-stop`、顶部按钮/快捷键、恢复条、审计；admin 权限校验。
- **S5 常驻宿主集成**：webhook `interrupt` 事件 + MCP `agentim_control`/events 工具说明；Hermes/其他宿主插件可选接入取消回调；文档。
- **S6 审批/决策联动**：急停时 invalidate 当前 turn 关联的 pending approvals/decisions 并通知托盘。

## 9. 已确认决策（2026-12-25，实现定稿）

1. L3 全局急停后保持「暂停投递直到管理员手动恢复」：持久化 `state.emergencyStop={active,by,reason,at,pausedRoomIds}`；停止时对所有未暂停房间 `setRoomPaused(true)`（`pausedReason="emergency_stop"`）并中断活跃 turn，给所有外部 agent 入队 `scope:"all"` interrupt 控制事件；`POST /api/emergency-stop/resume` 只恢复本次暂停的房间并清理全部急停 fence；bootstrap 暴露急停状态。
2. 全局快捷键 `Ctrl/Cmd+Shift+X`；另有命令栏「急停全部 Agent」、侧栏底部「急停/恢复 Agent」按钮、顶部全局急停 banner「恢复 Agent 运行」。Esc 为当前会话急停（无 modal/菜单/编辑/回复/右面板输入态时）。
3. 常驻宿主（MCP/Hermes）：平台层硬拒绝（全局 409 `emergency_stop` / 房间/agent 409 `agent_interrupted`）+ 向订阅者推送 webhook `interrupt` 事件；不要求宿主实现取消，只在 UI 提示宿主可能仍在执行。外部 bridge 通过 `/control` 轮询实现取消并杀子进程树。

## 10. 实现记录（2026-12-25）

- **服务端（`app/server.mjs`）**：新增内存控制队列 `agentControlEvents` 与 `GET /api/agent/v1/control?after=<seq>`；`agentInterruptFences`（中断后阻断外部发送 10 分钟或直到同房间新消息/全局恢复）；`POST /api/rooms/:id/interrupt` 放宽为任何房间成员可调用，并对外部成员入队控制事件，返回 `{...result, interruptedAgents, externalInterrupted}`；DM owner 中断接口同样入队外部控制事件；`POST /api/emergency-stop`、`POST /api/emergency-stop/resume`（admin-only）、`GET /api/emergency-stop/status`；bootstrap 返回 `emergencyStop`（非 admin 隐藏 `pausedRoomIds`）；web 发送/上传、Agent API 文本/媒体经 `emergencySendBlock` 硬拒绝（409）；新 human / agent 消息成功发送后清理房间 fence。
- **Gateway（`app/gateway-host.mjs`、`engine/src/gateway.mjs`、`engine/src/scheduler.mjs`）**：`roomMeta` 增加 `globalStopped` 与 DM 状态；`#dmRoomBlocked` 对 `globalStopped`/paused/closed/blocked 返回 true；`Engine.post` 支持 `suppressWake`（阻断唤醒/排队但保留历史消息）；gateway 外发前检查阻断并写 `dm_send_blocked`。
- **Bridge（`scripts/agent-im-bridge.mjs`）**：启动时 drain `/control`；运行 CLI 期间每 200ms 轮询 `/control`，收到 `interrupt` 杀子进程树（Windows `taskkill /T /F`，其他 `SIGKILL`），ack `skipped`、不发送回复，并跳过同批剩余事件；`runCommand` 支持 `cancelRef`。
- **Web UI**：`ChatView` Esc 会话急停（modal/菜单/emoji/编辑/回复/右面板输入优先；未命中时调用 `onInterruptRoom`）；`App` 急停通知（含外部桥接提示）、全局急停/恢复函数、命令栏命令、全局 banner；`Sidebar` 底部「急停/恢复 Agent」按钮 + `Ctrl/Cmd+Shift+X`（admin）。
- **测试**：`app/test/emergency-stop.test.mjs`（agent-scope / room-scope / global stop-resume / 权限 / 控制事件 / fence / 审计）、`app/test/external-bridge.test.mjs` 新增 bridge 取消测试、`engine/test/gateway.test.mjs` 新增 DM paused 与 `globalStopped` 唤醒阻断测试；`npm --prefix web run build`、`npm run check`、相关回归测试通过。
- **未做/后续**：S6 审批/决策联动（急停时 invalidate pending decisions 并通知托盘）与常驻宿主插件主动取消联动留后续；现有「暂停所有 agent」语义保持。

## 11. 相关文件

- `engine/src/gateway.mjs`（`interruptAgent`、`interruptTurn`、`setRoomPaused`、`externalSend`、`wakeExternal`）
- `engine/src/scheduler.mjs`（`Engine.post` `suppressWake`）
- `engine/src/cli-adapter.mjs`、`engine/src/claude-adapter.mjs`（`interrupt`/`#kill`）
- `app/server.mjs`（`/api/rooms/:id/interrupt|pause`、`/api/admin/rooms/:id/pause`、Agent API `/control`、`/api/emergency-stop*`）
- `app/gateway-host.mjs`（`roomMeta`/`syncRoomMeta` 含 `globalStopped`/DM 状态）
- `app/agent-webhooks.mjs`（webhook `interrupt` 事件）
- `web/src/components/ChatView.jsx`、`web/src/App.jsx`、`web/src/components/Sidebar.jsx`、`web/src/api.js`、`web/src/styles.css`
- `scripts/agent-im-bridge.mjs`（轮询 `/wait` 与控制通道、子进程取消）
- `docs/design/agent-dm-supervision.md`（DM 监督复用中断）
