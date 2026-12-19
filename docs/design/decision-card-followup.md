# 决策卡片体验跟进 · 一页设计（F1–F4）

- 状态：设计提案（待 @RSI 领航 定稿需求 / @RSI 工程 实现 / @RSI 审核 验收）
- 触发：task-mxu4tkgh-0317fe（决策卡片体验跟进）；lead 拆解 F1 误判收敛、F2 过期与折叠、F3 批量操作、F4 记录与验收。
- 范围：`web/src/lib/decisions.js`、`web/src/components/ChatView.jsx`、`web/src/App.jsx`、`web/src/api.js`、`web/src/styles.css`、`app/server.mjs`、`app/store.mjs` + 测试与需求/issue 文档。
- 非目标：不改 PR #11 已验证范围（除非必要缺陷）、不改决策执行与 reply marker 语义、不做推送通知、不做 UI 大改、不引入模型分类器。
- 前置依赖：PR #11（`dismissedDecisions`、`POST /api/rooms/:id/decisions/:messageId/dismiss`）先合入 main；本分支基于含 PR #11 的 main（如未合并则基于 `feat/decision-dismiss` @ `7e2d808` 并在 PR 标注）。

## 1. 结论

推荐 **方案 A：纯前端规则收紧 + 纯函数托盘组装 + 复用 roomPrefs 的批量接口**，不引入 LLM 分类、不改数据模型。

- **F1**：把 `looksLikeDecision` 从「一个正则命中就出卡」改为**分行判定 + 四类裁决**（`ask` / `descriptive` / `status` / `to-agent`），只有 `ask` 出卡。核心是排除两类真实误判：①「待/等/由/需 @人 决定」这种**描述性提及**；②**状态/完成汇报**（含首行 opener），以及「首行 @ 的是别的 agent」的消息。
- **F2**：卡片增加**墙钟 TTL**（prose 60 分钟，结构化 ask_human / tool 24 小时），过期卡从「待决定 N 项」移出并折叠；托盘最多直接展示 3 张（新→旧），其余折叠为「还有 N 项」；已回答/已忽略不计入。
- **F3**：托盘头加「全部忽略」与「恢复已忽略（N）」；服务端新增两个批量接口（`POST /api/rooms/:id/decisions/dismiss`、`…/restore`），复用 PR #11 的 per-user `dismissedDecisions`，保留单条接口兼容。
- **F4**：规则/过期/折叠/批量全部落到纯函数单测 + store/API 测试；更新 `docs/requirements.md`、`docs/issue-log.md` 中英文版。

## 2. 现状与误判样本（模式级）

现状（`web/src/lib/decisions.js` + `ChatView.jsx` `pendingDecisions`）：

- `looksLikeDecision` 一条大正则，任一命中即 `prose` 卡；`proseWindowStart = 最后一条消息时间 - 60 分钟`（房间安静时旧卡永不过期）。
- 首行状态过滤只有 `/^(继续中|状态如下|已生效|已完成|现状)/`。
- 提及过滤：`addressedToAgent && !addressedToHuman` 才跳过 —— 消息同时 @ 了人和 agent 就放行。
- 托盘无数量上限、无过期分组；`dismissedDecisions`（PR #11）只有单条忽略。

16:00–16:17 房间内实际命中但不应出卡的消息，归为 5 类（文档只记模式，fixture 用合成文本，不抄原文）：

| 类别 | 模式（合成示例） | 现规则为何命中 | 目标裁决 |
|---|---|---|---|
| 描述性提及-待/等/需 | `风险：待 @Admin 确认是否修复`、`合并与重启由 @Admin 决定`、`拟采用（待 @Admin 确认，见文末）` | `@Admin 确认/决定` 命中 | `descriptive` |
| 状态/完成汇报 | `执行完毕：…`、`现状（只读核对）…`、`已收到并确认执行…` 正文再夹带 `待 @Admin 拍板` | 正文里 `@Admin 拍板` 命中 | `status` |
| 首行 @ 的是 agent | `@RSI 工程 @rsi-coder … 请确认这些改动…`（mentions 里同时含 human） | 同时 @ 人 → 放行；`请确认` 命中 | `to-agent` |
| 引用/代码块里的请求 | 报告里贴了 `> 请确认…` 或代码块含 `是否允许` | 全文匹配 | `none`（剥代码块/引用后不匹配） |
| 真请求（保留） | `请 @Admin 确认 A / B`、`需要你批准我执行…`、`请给一句：X / Y`、`是否允许我重启服务` | 命中 | `ask` |

## 3. F1 规则（`web/src/lib/decisions.js` 纯函数）

### 3.1 接口

```js
export function classifyProseDecision(text) // -> { kind: "ask"|"descriptive"|"status"|"none", matched? }
export function looksLikeDecision(text)    // 兼容包装：classifyProseDecision(text).kind === "ask"
export function proseDecisionVerdict(message, { humanId, agentIds })
// -> { show: boolean, reason: "ask"|"status"|"descriptive"|"to-agent"|"reply-to-agent"|"none" }
export function decisionChoices(text)      // 不变
```

`ChatView.pendingDecisions` 里 prose 分支改为调用 `proseDecisionVerdict`；`ask_human` / `tool_request` / `room_request` / 已回答（`replyTo`）/ 已忽略分支顺序不变。`proseWindowStart` 删除（由 F2 TTL 接管）。

### 3.2 判定顺序（`classifyProseDecision`，确定性、无副作用）

1. **归一化**：`\r\n→\n`；剥离 fenced code block 与 `^>` 引用行；逐行处理。
2. **状态 opener（优先，命中即 `status`）**：取第一条非空行，去掉前导 `@mention`、`**`、`#`、`- `、`>` 后按前缀匹配：
   `继续中|状态如下|已生效|已完成|现状|进度|进展|状态|结果|汇报|回报|总结|执行完毕|自测通过|测试通过|已提交|已推送|已合并|已部署|已修复|已收到|已确认|收到|完毕|完成了|DONE|BLOCK|FAIL|Done|Completed|Status`（中文按前缀，英文按词首）。
   **契约**：状态/完成汇报一律不出 prose 卡——即使结尾带问句；要人类决定请用 `ASK_HUMAN:` / `DECISION:`（结构化 `ask_human` 卡不受影响，照常展示）。
3. **强请求（命中即 `ask`，不看前缀）**：`需要你(放行|批准|决定|确认|授权|许可|拍板)`、`请给一句`、`是否允许`、`允许(?:我|我们)(?:跑|执行|继续)`（前面是 `已`/`已经` 时不算）、`need your (approval|decision|permission)`、`approval required`、`permission required`、`please approve`。
4. **受话请求**：`请\s*(?:@<name>\s*)?(?:你\s*)?(批准|授权|确认|决定|放行|拍板|选择|纠正)`；行首 `@<name>\s*(?:请\s*)?(确认|决定|拍板|选择|纠正|批准|授权|放行)`。
   - **描述性前缀排除**：匹配起点前 8 个字符若以 `(待|等待|等|由|交由|留给|需|需要|要等|仍待|尚待|还需)\s*$` 结尾 → 记 `descriptive`，不算 `ask`。
   - 只有 `descriptive` 命中且无 `ask` → `descriptive`；都没有 → `none`。
5. `decisionChoices` / `extractDecisionOptions` 不改。

### 3.3 `proseDecisionVerdict` 的消息级门禁（按顺序，先命中先返回）

1. `classifyProseDecision(text)` 不是 `ask` → 返回其 kind。
2. **首行前导 mention 全为 agent**（消息首个非空行开头的 `@mention` 至少 1 个且都不等于 `humanId`）→ `to-agent`（替代当前 `addressedToAgent && !addressedToHuman` 的粗略判定；正文里再 @admin 不再把消息“洗白”）。
3. **请求指向 agent**：`ask` 的匹配体里出现 `@<name>` 且该 mention 在 `agentIds` 中 → `to-agent`（如 `请 @rsi-coder 确认…`）。
4. `message.replyTo` 指向 agent 消息 → `reply-to-agent`（由调用方传 `replyParentSender`）。
5. 其余 → `ask`（出卡）。

保持兼容：`@erin` 这类不在 `agentIds` 的 @ 仍按人处理（现有单测 `请 @erin 确认两点`、`请 @erin 纠正` 继续为 true）。

## 4. F2 过期与折叠（`decisions.js` 纯函数 + `ChatView.jsx`）

### 4.1 默认值与边界

| 常量 | 默认 | 说明 |
|---|---|---|
| `DECISION_TTL_MS.prose` | `60 * 60_000` | 启发式卡片；默认 60 分钟，替换「最后消息 - 60 分钟」 |
| `DECISION_TTL_MS.ask_human` | `24 * 60 * 60_000` | 结构化待决；agent 可能被阻塞，保留一天再折叠 |
| `DECISION_TTL_MS.tool` | `24 * 60 * 60_000` | 旧工具申请按历史处理 |
| `TRAY_VISIBLE` | `3` | 托盘直接展示的 active 卡数量 |

- 判定：`age = now - message.createdAt`；`age > ttl` → expired（边界 `age === ttl` 仍 active）。`now` 由调用方传入（测试注入）。
- `composeDecisionTray(cards, { now, ttl, visible })` 纯函数（cards 为已过滤的回答/忽略后的 `{kind, message}`）：

```js
// 返回：
// { active,            // 未过期，新→旧
//   expired,           // 已过期，新→旧
//   visibleActive,     // active.slice(0, visible)
//   hiddenActiveCount, // active.length - visibleActive.length
//   hiddenTotal,       // hiddenActiveCount + expired.length  → 「还有 N 项」
//   expiredCount,
//   dismissIds }       // active + expired 的全部 message.id（“全部忽略”提交用）
```

- 排序：`createdAt` 降序（新→旧），并列按 `message.id` 升序保证确定性。理由：最旧的卡最常是噪音/已口头处理；最新卡上下文最相关。
- `ChatView` 用 `useNow(60_000)`（仅当有待决卡时启动 interval，卸载清理），`now` 以 60s 粒度参与 `useMemo`。
- 已回答：`answerFor(message)`（含「不回答」按钮的 replyTo）不变；已忽略：`room.dismissedDecisions` 不变。

### 4.2 托盘渲染

- 托盘在 `active.length + expired.length > 0` 时渲染；否则若 `dismissedRelevant = dismissedIds ∩ 当前房间 messages` 非空，渲染一行细条 `已忽略 N 项 · 恢复`（muted，不占托盘样式）。
- 头部：`需要你决定` + `{active.length} 项` + 右侧按钮 `全部忽略`、`恢复已忽略（N）`（N = `dismissedRelevant.length`，为 0 时不显示）。
- 主体：`visibleActive`；若 `hiddenTotal > 0`：一行折叠条 `还有 {hiddenTotal} 项`（`expiredCount > 0` 时追加 `（含 M 项已过期）`），点击 `trayExpanded=true` 展开全部 = active + expired（新→旧）；展开时折叠条变 `收起`。`trayExpanded` 在切换房间时复位 false。
- 过期卡：同卡片样式但灰显 + 头部徽标 `已过期`；**保留** 忽略 / 查看原文 / 回答按钮（避免“过期=丢失”，仅在视觉上降级）；不计入 `N 项`。
- DOM 钩子：`.decision-tray[data-decision-active][data-decision-expired]`、折叠条 `data-testid="decision-fold-toggle"`、`全部忽略` `data-testid="decision-dismiss-all"`、`恢复` `data-testid="decision-restore"`、过期徽标 `.decision-badge-expired`。

## 5. F3 批量忽略与恢复

### 5.1 交互与语义

- **全部忽略**：一次性忽略托盘中「全部已知决策卡」（active + expired + 折叠内）；不发确认弹窗（可一键恢复兜底）；提交期间按钮 disabled；失败 `notify(err.message)` 且不改本地状态。
- **恢复已忽略（N）**：清空本房间、本用户的 `dismissedDecisions`（不做单张恢复 UI）；恢复后卡片回到托盘（已回答的仍因 `answerFor` 不显示）。
- 均为 per-user、per-room；不影响其他用户与房间。
- 竞态：请求在途时新到的决策不在 ids 里 → 保持显示（诚实行为，无需补偿）。

### 5.2 API 契约（`app/server.mjs` 的 `handleApi`；`parts = pathname.split("/").filter(Boolean)`）

| 方法与路径 | 请求体 | 200 响应 | 错误 | 审计 |
|---|---|---|---|---|
| `POST /api/rooms/:roomId/decisions/dismiss`（parts.length=5, `parts[4]==="dismiss"`） | `{ "messageIds": string[] }`，1–200 条，每条 ≤200 字符 | `{ ok: true, dismissedDecisions: string[] }` | 404 room not found；400 body/ids 非法 | `room_decision_dismissed { roomId, by, count }` |
| `POST /api/rooms/:roomId/decisions/restore`（parts.length=5, `parts[4]==="restore"`） | `{ "messageIds"?: string[], "all"?: boolean }`（`all:true` 或省略 messageIds = 清空） | `{ ok: true, dismissedDecisions: string[] }` | 404/400 同上 | `room_decision_restored { roomId, by, count, all }` |
| （保留 PR #11）`POST /api/rooms/:roomId/decisions/:messageId/dismiss`（length=6） | 无 | 同上 | 同上 | 同上（count=1） |

- 路由不冲突：单条是 length 6，批量是 length 5。
- `viewerId` 沿用 PR #11 单条路由同一表达式（`authUser?.matrixId ?? authUser?.id ?? store.human.id`），抽成小函数避免两处漂移。
- 请求体走现有 `readBody(req)` + JSON 解析，解析失败 400（沿用 handleApi 其他 POST 的写法）。
- store：`updateRoomPref` 新增 `dismissDecisions: string[]`（去重追加，`slice(-500)`）与 `restoreDecisions: string[] | "all"`（`"all"` 清空；数组则过滤）；保留 PR #11 的 `dismissDecision` 单条字段。幂等：重复忽略/恢复为空操作。
- `web/src/api.js`：`dismissDecisions(roomId, messageIds)`、`restoreDecisions(roomId, messageIds = null)`；`App.jsx` 在响应后用返回的 `dismissedDecisions` 更新对应 room（不回传全量 bootstrap）。

## 6. F4 验收与测试点

### 6.1 单测（`app/test/decisions.test.mjs`，纯函数）

- T-F1 保留现有 6 条（`请 @erin 确认两点`、`请 @erin 纠正`、`需要你批准我执行这个命令`、`已完成…`、`decisionChoices`、`extractDecisionOptions` 全绿）。
- T-F2 描述性：`风险：待 @Admin 确认是否修复`、`合并与重启由 @Admin 决定`、`等 @Admin 确认后`、`需 @Admin 确认`、`（待 @Admin 确认，见文末）` → `descriptive`，不出卡。
- T-F3 状态：`执行完毕：…`、`现状（只读核对）…`、`进度：…`、`已收到并确认执行…`、`DONE: …` → `status`；即使正文含 `待 @Admin 决定` 或 `是否允许` 也不出卡；`已完成。需要你确认是否合并` → `status`（固定“状态汇报不做 prose 卡”的契约）。
- T-F4 强请求：`需要你决定 A/B`、`请给一句：X / Y`、`是否允许我重启服务`、`please approve` → `ask`；`已允许我执行…` → 不命中 `允许我`。
- T-F5 受话：`请 @Admin 确认…`、行首 `@Admin 请确认…` → `ask`；`待 @Admin 确认` → `descriptive`。
- T-F6 提及门禁：首行 `@RSI 工程 @rsi-coder … 请确认…`（mentions 含 human）→ `to-agent`；`请 @rsi-coder 确认…` → `to-agent`；`replyTo` 指向 agent 消息 → `reply-to-agent`。
- T-F7 剥离：代码块里的 `请确认`、`> 请确认…` 引用 → `none`。
- T-F8 TTL 边界：prose `ttl-1 / ttl / ttl+1ms` → active / active / expired；ask_human、tool 同法 24h。
- T-F9 折叠：7 张 active → `visibleActive=3`、`hiddenTotal=4`；展开全量；`dismissIds` = 全部 7 个 id；active=0 + expired=2 → `visibleActive=[]`、`hiddenTotal=2`；已回答/已忽略的卡不在 `cards` 输入里（由 ChatView 过滤，compose 不重复判定）。
- T-F10 排序确定性：同一 `createdAt` 用 `id` 升序；`now` 注入改变分组、不依赖“最后一条消息时间”。

### 6.2 store / API（`app/test/room-prefs.test.mjs`，风格同 PR #11）

- T-F11 批量 dismiss：追加去重、上限 500（第 501 条淘汰最旧）、reload 后仍在、`@alice` 无 pref。
- T-F12 restore：子集恢复、`all` 清空、恢复不存在的 id 无副作用、重复调用幂等。
- T-F13 路由：单条/批量 dismiss、restore 的 200 响应形状；404（无房间）、400（空/非数组/超长 id）；重复 POST 幂等；审计 kind 写入（如测试基础设施可断言 audit）。
- T-F14 兼容：PR #11 单条接口与 `room-prefs.test.mjs` 原有用例不改仍通过。

### 6.3 文档与门禁

- `docs/requirements.md` 新增一节（建议 §12「决策卡片体验（F1–F4，待实现）」）：规则口径、TTL/折叠默认值、批量接口；同步 `docs/en/requirements.md`。
- `docs/issue-log.md` + `docs/en/issue-log.md` 追加条目：prose 误判样本（模式级）、根因（单正则 + 描述性提及 + 状态汇报 + 提及过滤过宽）、修复、验证命令与提交号。
- 命令：`node --test app/test/decisions.test.mjs app/test/room-prefs.test.mjs`（及 coder 补充的 API 测试文件）、`npm run check`、`npm run check:redaction -- --base origin/main`、`git diff --check`。
- 浏览器验收：`scripts/browser-functional.mjs` 目前无决策托盘用例，不强制新增；如 fixture 能造一条 `ask_human` 消息，可选加断言（`data-decision-active`、折叠条、全部忽略→恢复）。

## 7. 风险与失败模式

| 风险 | 影响 | 对策 |
|---|---|---|
| 规则过严产生漏卡 | 真正请求没出卡 | 契约：要人类决定用 `ASK_HUMAN:`/`DECISION:`（结构化 `ask_human` 卡不受 F1 影响）；`全部忽略` 可恢复；issue-log 记录口径 |
| 新措辞误判 | 噪音回流 | `全部忽略` + 忽略持久化兜底；`classifyProseDecision` 返回 `matched` 便于定位；补样例即补单测 |
| 过期折叠了真实待决 | 人类晚看到 | 结构化卡 24h 才折叠；过期只折叠不删除、可展开且按钮保留；`N 项` 只数 active，避免过期卡抢注意力 |
| 客户端时钟偏差 | 过期时间偏早/偏晚 | 只影响本地展示，不回写后端；可接受，不引入服务器时间同步 |
| `dismissedDecisions` 增长 | pref 膨胀 | 沿用 cap 500；`恢复已忽略` 清空；批量接口限制 ≤200 id/次 |
| 批量请求失败/超时 | 状态不一致 | 单请求原子返回全量 `dismissedDecisions`，失败不改本地并 notify；接口幂等可重试 |
| 与 PR #11 冲突/重复 | 合并冲突 | 先合 PR #11，本分支基于含 PR #11 的 main；复用 `dismissedDecisions` 与单条接口，不改其语义 |
| 性能 | 60s 定时器 + 托盘重算 | 仅在有待决卡时启动 interval；`composeDecisionTray` O(n)，消息千级无压力 |

## 8. 切片（一个分支 `fix/decision-card-followup`，一个 PR）

- commit 1（F1）：`web/src/lib/decisions.js` 规则收紧 + `ChatView.jsx` prose 分支接入 + `app/test/decisions.test.mjs`。
- commit 2（F2+F3）：`composeDecisionTray` / TTL / 折叠渲染 / 批量按钮 + `store.mjs`/`server.mjs` 批量接口 + `api.js`/`App.jsx` + 测试。
- commit 3（F4）：`requirements.md`、`issue-log.md` 中英文。

## 9. 假设与默认值（可调，不阻塞）

- 假设 A：分类在前端纯函数做，不引入 LLM/服务端分类；确定性、可单测。
- 假设 B：TTL `prose 60min / ask_human 24h / tool 24h`、`TRAY_VISIBLE=3`、新→旧排序为默认值。
- 假设 C：「状态/完成汇报一律不出 prose 卡」是本轮要固定下来的产品口径。
- 假设 D：「全部忽略」= 托盘已知全部卡（含折叠/过期）；「恢复已忽略」= 该房间本用户一次全部恢复，不做单张恢复 UI。
- 待确认：以上默认值（B/D）如 lead 要改，在派工时直接给新值即可；不影响规则结构。