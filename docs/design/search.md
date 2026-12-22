# 聊天记录查找 / IM 搜索补全（R-SEARCH-01）设计稿

- 状态：**设计评审稿 v2（2026-12-22，回应 rsi-reviewer 对 v1 固定 SHA `8f15891` 的 4 项 CHANGES）**；**实现状态（2026-12-22 同步）**：S0 实测（PR #68 @ `fc55b06`）、S1 后端（PR #70 @ `e10bd46`）、S2 全局前端（PR #71 @ `aea8739`）、S3 跳转/线程定位（PR #72 @ `984f26e`）与 RoomSearchPanel 执行（PR #73 @ `37f1bdc`）均已合入 main，R-SEARCH-01 MVP S0–S3 完成。
- 角色与任务：architect（@rsi-designer）；任务 `task-mxye7lhj-d5e4c0`；需求/评审 @rsi-lead；独立复核 @rsi-reviewer；拍板 @admin。
- 修订摘要（v2）：① 分页改为「首页合并 scan 补充 + 后续页只续 Matrix 流」，游标携带 `rx`（已交付 scan 项排除）与 `bt`（Matrix 时间边界）保证跨页不重；`order_not_recent` 时 Matrix 不翻页（单页、不签发游标）；② 删除 Matrix 原始 `count` 例外：`total` 恒为可见结果下界、`totalExact` 仅空查询短路为 `true`；③ 定义唯一操作者主体 `principal`（认证关闭时 = 本机操作者 `store.human`），租户/成员/`clearedAt` 两种模式无条件执行，身份不可确定 → `503 principal_unavailable` fail closed；④ 补齐会话列表明显入口（S2 归属、与 `R-UI-01` 边界）与可点击验收 T-S-30。
- 基线：`origin/main` = `9d44444`（本机当前无法连接 github.com，以本地 `origin/main` 为准）；设计分支 `docs/search-design`，**仅新增本文件**（一份设计稿一个 PR）。
- 依据：`docs/requirements.md` §7「聊天记录查找 / IM 搜索补全」（2026-12-18 记录、2026-12-20 admin 再次反馈）、§14 `R-SEARCH-01` 排期行；`docs/design/three-pane.md` v1.2（分支 `docs/three-pane-design`，评审固定 SHA `7935053`；§7.6 会话内搜索面板、§7.7 跳转与有界回填、§8.1 `GET /api/search?roomId` 契约、§7.9 与 `R-SEARCH-01` 的边界）；以及 §2 列出的源码事实。
- 标记约定：`【事实】`＝当前仓库可核验（附文件/行号）；`【设计】`＝本文取舍；`【待确认】`＝需 @rsi-lead / @admin 拍板（汇总 §13）；`【待验证】`＝需实现前在隔离环境实测（§11.1）。
- 术语：
  - **搜索代理（search proxy）**：`GET /api/search` 服务端处理链，负责鉴权、过滤、合并、游标与降级。
  - **本地窗口扫描（bounded local scan）**：服务端用 `roomMessagesPage()` 读取各可访问房间最近 `pages×100` 个事件并做字面匹配的有界回退路径。
  - **Matrix 搜索**：经用户自己的 Matrix client 调用 homeserver `POST /search`（`engine/src/matrix-transport.mjs:213-238`）。
  - **会话内搜索**：限定单个房间（`roomId`）的查询；UI 消费端为三栏设计的 `RoomSearchPanel`。
  - **全局搜索**：跨当前用户可访问房间的查询；现有 UI 为 `SearchView`。
  - **消息类别（category）**：`text` / `task` / `approval` / `request` / `attachment` 五类互斥归类（§5.3）。
  - **操作者主体（principal）**：执行搜索的唯一主体。`authEnabled=true` 时为登录会话用户 `authUser`（无会话 → 401）；`authEnabled=false` 时为本机操作者 `store.human`（唯一匿名 principal）。`principalId = authUser?.matrixId ?? authUser?.id ?? store.human?.id`，与「清空历史」端点及 `roomMessagesPage` 的 viewer 键一致；principal 缺失/无 id → fail closed（`503 principal_unavailable`，§5.6）。
  - **scan 补充（supplement）**：首页并入 `results` 的本地窗口扫描命中（≤ `SCAN_SUPPLEMENT_MAX`=20 条），只用于索引滞后/CJK/特殊字符的近期兜底；不参与后续页（§5.5）。

---

## 0. 结论先行

1. **推荐方案 B「Matrix search 代理增强」作为 MVP 实施路径；方案 C「混合（代理 + 可插拔本地索引）」作为演进目标；MVP 拒绝方案 A（新建本地持久化 FTS 索引）。** 理由：控制面不持久化消息、聊天历史以 Tuwunel 为真相源（`docs/architecture.md` §9–§10）；本地索引要新增数据副本、全量回填、增量同步、清理与打包依赖，成本与隐私面远大于本期收益；lead 也已把「大规模索引」列为非目标。
2. **对外只扩展 `GET /api/search`**：在现有 `q/cursor/limit/pages` 之上向后兼容地新增可选参数 `roomId / sender / from / to / type`；响应只做加字段（`totalExact / degraded / warnings / filters / scanned / results[].category`）。全局 `SearchView` 与会话内 `RoomSearchPanel`（三栏 S3）共用同一个接口与契约。
3. **`roomId` 契约不重复设计**：沿用三栏设计 §8.1（`store.room` 校验 + `canAccessRoom` + `clearedAt` + `pages` + 响应形状不变；无权限/不存在统一 404；`total` 口径按本设计 §5.2 统一为可见下界，不用 Matrix `count`）。若三栏 S3 先合入，本项在其上扩展；若本项先做，按 §8.1 完整实现，S3 只做面板 UI。
4. **过滤语义**：服务端后过滤为准（`canAccessRoom(principal)` → principal 的 `clearedAt` → `sender` 精确 MXID → `from/to` 毫秒闭区间 → `type` 类别 + 优先级归类 → 去重）。Matrix 侧的 `rooms/senders` 过滤与 `order_by` 只作加速手段，不作为安全边界；是否支持以 §11.1 的实测为准。
5. **分页用不透明复合游标**：`base64url(JSON)`，绑定「principal + 租户 + 查询 + 全部筛选」指纹 `fp`；正常模式（`mode:"m"`）携带 Matrix `next_batch`（`bs`）、首页已交付 scan 补充项的排除表（`rx`，≤ `SCAN_SUPPLEMENT_MAX`=20 项）与 Matrix 已交付结果的时间边界（`bt`）；Matrix 不可用的降级模式（`mode:"s"`）携带本地扫描键集（`sk`，`(createdAt,id)` 严格倒序）。游标无服务端状态（上限 4096 字符）；篡改/换查询复用 → `400 invalid_cursor`；游标不构成权限能力，任何一页都重新做权限与过滤。**首页之后只翻 Matrix 流（scan 不参与后续页），`rx`/`bt` 使已交付项不可能在后续页再次出现。**
6. **不重不漏的取数规则**：Matrix 侧按「剩余所需条数」逐次 refill（每次 `limit = limit − 已有合格数`），消费到的每个原始事件要么通过过滤被返回、要么确定不匹配 → 不因过滤被截断丢失；本地窗口扫描**只在首页作为补充**并入（最多 `SCAN_SUPPLEMENT_MAX`=20 条，作为索引延迟/CJK/特殊字符的近期兜底），首页去重后把实际交付的 scan 项写入游标 `rx`，后续 Matrix 页先排除 `rx` 与不严格早于 `bt` 的命中；`order_by:"recent"` 未确认/不生效（`order_not_recent`）时 Matrix 流不翻页（`nextCursor:null`、`hasMore:false`），宁可明确降级也不提供不可证明的跨页分页；每请求有硬预算（Matrix 上游 ≤4 次 / ≤2s，扫描 ≤50 房 / ≤5 页 / ≤1.5s，结果硬上限 100）。
7. **权限与隐私是硬边界**：定义唯一操作者主体 `principal`——`authEnabled` 时 = 登录用户（无会话 → 401，Matrix 查询用其自己的 client `senderContext(authUser)` → `clientForUser`）；`authEnabled=false` 时 = 本机操作者 `store.human`（唯一匿名主体，Matrix 用 human client，与现状一致）。**两种模式下都无条件执行** `canAccessRoom(principal, room)`（租户 + `memberIds`）与 principal 的 `clearedAt`（键取 `principal.matrixId ?? principal.id ?? store.human.id`，与清空历史端点一致）；principal 无法确定 → fail closed（`503 principal_unavailable`，不调 Matrix、不扫描）；admin 不因角色越权；`roomId` 无权限与不存在一律 404；查询词不写日志、不写审计、不落服务端持久化。`total` 只在全部可见性过滤后计算，不返回 Matrix 原始 `count`（§5.2、§5.6）。
8. **覆盖口径（本地与联邦）**：查询在 `store.homeserver` 上执行（`mesh` 本机 Tuwunel；`edge` 模式 S 共享 hub homeserver；模式 F 本机 homeserver + Matrix 联邦）。因此「覆盖本地与联邦/远端」= **该 homeserver 已持有、且 viewer 可访问房间内的事件**（包含联邦房间中已同步/已回填的远端消息）。**不做跨 homeserver 扇出搜索**，不承诺远端全量历史；本机 homeserver 不可用时只返回最近有界窗口（`source:"scan"`、`degraded:true`）。
9. **中文 / 大小写 / 特殊字符**：对进入本地窗口的消息给出**可验收的最小保证**——Unicode NFC + 大小写折叠后的字面子串匹配（中文、大小写、`+ - " ( ) @ #` 等特殊字符按字面处理）；窗口外依赖 homeserver 全文检索，其分词/特殊字符行为记为【待验证】，不达标时按 §3.5 触发条件重估（必要时提前引入本地索引）。
10. **编辑与撤回**：结果中不得出现已撤回消息或独立的编辑事件；编辑后的文本需能命中（现有测试 `app/test/chat-room-dm-functional.test.mjs:662-670` 已覆盖编辑文本可搜）；Matrix 命中里发现 `kind==="edit"` 的条目只作为指向目标的线索，不直接展示；无法确认最新文本时按 §5.7 的降级策略处理并记 `warnings`。
11. **MVP 分片**：S0 隔离实测（§11.1，gate）→ S1 后端契约/过滤/游标/权限/降级 + 测试 → S2 全局 `SearchView`（筛选/片段/URL/搜索历史/降级/空错态）+ **会话列表明显入口**（`Sidebar.jsx`，归属见 §4.4）→ S3 跳转定位与线程（与三栏 §7.7 共享同一实现）。每片独立 PR、独立验收。
12. **非目标**：本地持久化全文/向量索引与大规模历史回填（→ Phase 2，触发条件见 §9）；跨 homeserver 联邦全量搜索；附件二进制/OCR 内容检索；正则/布尔高级语法、自动补全、相关性调优；管理员越权搜索（沿用 Oversight）；Lite/去中心化模式对齐（【待确认】）；三栏右侧面板布局与交互重设计（归 `R-UI-THREEPANE-01`）；任何写操作、审计或持久化副作用。

---

## 1. 目标、范围与非目标

### 1.1 需求原文与目标

`docs/requirements.md` §7（2026-12-22 文本）：

> 现状仅有 `GET /api/search` + `SearchView` 的基础全局搜索（Matrix search + 有界本地扫描），入口不显眼、缺少会话内查找和细粒度筛选。目标需求：支持当前会话内查找与跨会话历史检索；按关键词/房间/发送者/时间范围/消息类型（文本/任务/审批/请求/附件）筛选；结果展示上下文片段、房间、发送者、时间并可跳转到原消息；分页/游标与结果计数；严格按登录/租户/`canAccessRoom`/已清空本地记录过滤，覆盖本地与联邦/远端消息；聊天头部与会话列表提供明显入口，支持中文/大小写/特殊字符与搜索历史；作为 IM 功能补全排期实现。

拆成可验收目标：

| # | 目标 | 设计落点 |
| --- | --- | --- |
| G1 | 会话内查找（仅当前房间） | `roomId` 作用域（沿三栏 §8.1）+ `RoomSearchPanel` 消费端（§6.2） |
| G2 | 跨会话历史检索 | 默认不带 `roomId` 的全局搜索（§5.1、§5.5） |
| G3 | 关键词 + 房间/发送者/时间范围/类型筛选 | `q/roomId/sender/from/to/type` 请求参数 + 服务端后过滤（§5.1–§5.3） |
| G4 | 结果含上下文片段、房间、发送者、时间 | 客户端片段+高亮；结果项沿用 `{room,message}` + 新增 `category`（§5.2、§6.1） |
| G5 | 点击跳转到原消息（含跨房间、线程回复、不在窗口） | 复用 `openSearchResult` + 三栏 §7.7 有界回填/线程定位（§6.3） |
| G6 | 分页/游标与结果计数 | 复合游标（`bs/rx/bt` 或 `sk`）+ refill + 首页 scan 补充；`total/totalExact/hasMore` 口径（§5.2、§5.5） |
| G7 | 严格权限/租户/`canAccessRoom`/`clearedAt` 过滤；覆盖本地与联邦可见消息 | 唯一 `principal`（认证关闭时 = `store.human`）+ 应用层后过滤 + 逐房间 `clearedAt`；覆盖口径见 §5.6、§5.9 |
| G8 | 中文/大小写/特殊字符与搜索历史 | 本地窗口字面子串保证 + homeserver 行为实测；历史仅浏览器本地（§5.4、§6.1、§13 Q4） |
| G9 | 明显入口（聊天头部、会话列表等） | ① 会话头「搜索」按钮（三栏 S3 `RoomSearchPanel`）；② **会话列表顶部常驻「搜索聊天记录」入口（本项 S2，`Sidebar.jsx`；与 `R-UI-01` 的归属见 §4.4）**；③ 既有全局 `SearchView` 入口与命令栏保留（不在本项重设计侧栏布局） |
| G10 | 可验收、可降级、可演进 | §5.8 降级表、§8 预算、§10 拆分、§11 验收用例、§9 演进 |

### 1.2 非目标（MVP）

| 非目标 | 理由 / 后续 |
| --- | --- |
| 本地持久化全文索引（FTS/倒排/向量）与大规模历史回填 | 新派生数据副本、回填/同步/清理/打包成本高，违反「不新增存储」的最小改动原则；列为方案 A，Phase 2 视触发条件再评估（§3.1、§9） |
| 跨 homeserver 联邦查询扇出、远端 homeserver 全量历史 | Matrix 协议 `/search` 只作用于本机 homeserver；跨主机扇出涉及信任、滥用与隐私，无标准协议；明确不做（§5.9） |
| 附件二进制正文 / OCR / PDF 内容检索 | 需解析与存储管道；MVP 只检索附件的文本字段（文件名/说明，即 Matrix `body`） |
| 正则、布尔语法、字段限定（`from:` 等）、自动补全、拼写纠错、个性化排序/相关性调优 | 与「简单可用」目标无关，且 homeserver 语义不受控；记 P2 |
| 管理员/审计越权全局搜索 | 管理台只读 Oversight 是既有独立能力，不走 `/api/search`；本项不改变 |
| 系统/通知类独立筛选类别 | 需求只列 5 类；`status/system_notice/automation` 等归入 `text`，如需独立类别由 Q2 确认后再加枚举值（向后兼容） |
| Lite/去中心化模式（`app/decentralized/legacy-api.mjs:836-870`）对齐 | 单机内存 `roomEvents` 实现，与 Matrix 模式不同构；是否纳入见 Q5 |
| 三栏右侧面板的布局/交互重设计 | 属 `R-UI-THREEPANE-01`；本项只定义共享查询契约并说明复用边界（§4.4） |
| 任何写操作 / 审计 / 状态持久化 | 搜索是只读 GET；不写 `state.json`、不写审计、不触发 turn/唤醒 |

### 1.3 成功标准（验收方向）

- §11 用例全部通过；`npm run verify` 全绿；既有 `/api/search` 调用方（不传新参数）无行为回归（除本文明确修正的口径，见 §5.2）。
- 隔离环境量测达到 §8 的候选目标，或在 PR 报告中给出实测值、预算调整与残余风险（**实测值不是承诺值**）。
- 安全矩阵（§7）无越权路径；日志/审计/响应无查询词、token、raw event 泄露。

---

## 2. 现状与缺口

### 2.1 代码与部署事实（基线 `origin/main` `9d44444`）

| 位置 | 事实 |
| --- | --- |
| `app/server.mjs:14758-14833` | `GET /api/search` 唯一实现：参数仅 `q`、`cursor`、`limit`(1–100，默认 50)、`pages`(1–5，默认 1)。先 `sender.client.search({term:q, limit, nextBatch:cursor})`（14770），逐条 `store.room` 存在性 + `canAccessRoom` + viewer `clearedAt` 过滤去重（14775–14787）；再遍历 `store.rooms` 做有界本地扫描（14797–14820，只读 `chunk.messages` 主时间线，`m.text.toLowerCase().includes(needle)`）；合并按 `createdAt` 倒序（14821）；响应 `{query, results, total: Math.max(matrixTotal, combined.length), visible, nextCursor, hasMore: Boolean(nextCursor), pages, source, limit}`（14822–14832）。 |
| `engine/src/matrix-transport.mjs:213-238` | `search()`：`POST /search`，`search_categories.room_events = { search_term, event_types: ["m.room.message"] }`；未传 `filter`（rooms/senders/types）、未传 `order_by`；返回 `{events, count, nextBatch}`。 |
| `engine/src/matrix-transport.mjs:455-602` | `#normalize`：`m.room.message` 仅接受 `m.text/m.notice/m.image/m.file/m.audio/m.video`（508）；编辑事件归一为 `kind:"edit"` + `targetId` + `next.body`（511–523）；`threadId`/`replyTo`（525–532）；`intent` 取 `com.agentim.intent`（581）；`taskId`（585）；`url/fileInfo`（579–580）。 |
| `app/server.mjs:1331-1339`、`1152-1167` | `senderContext(user)` → `clientForUser(user)`：按登录用户自己的 Matrix 身份/Token 构造 client（`userClients` 缓存）；只有 `!user` 或 user 即 `store.human` 时回落 human client。 |
| `app/server.mjs:2953-3027` | `roomMessagesPage()`：读 `getMessagesPage` → 在**本页内**解析 edit/redaction → 按 `clearedAtFor` 过滤 → 返回 `messages`（主时间线）、`threadMessages`（该页窗口内的线程回复）、`reactions`、`threadCounts`、`next`。 |
| `app/server.mjs:3058-3091` | `messageView()` 输出：`id/sender/senderName/displayName/avatarUrl/kind/msgtype/text/redacted/edited/editedAt/url/fileInfo/intent/.../tool/room/options/question/turnId/taskId/taskOwner/.../mentions/replyTo/threadId/createdAt/envelope`。 |
| `app/visibility.mjs:72-79` | `canAccessRoom(user, room)`：`tenantId` 相等（缺省 `default`）+ `room.memberIds` 含 `user.matrixId ?? user.id`。 |
| `app/admin-oversight.mjs:55-60`、`app/store.mjs:584-607` | `clearedAtFor({viewer, roomPref})` 取 viewer 在 `roomPrefs[viewerId][roomId].clearedAt`；`clearedAt` 只增不减（`Math.max`）。 |
| `app/server.mjs:11591-11594`、`15878-15892` | `authEnabled` 时非公开 `/api/*` 无会话 → 401；写限流（`FixedWindowLimiter` 120/min/IP，`app/rate-limit.mjs:4-25`）只套 `POST/PATCH/DELETE`，**GET 搜索当前无限流**。 |
| `web/src/components/SearchView.jsx:30-104` | 现有全局搜索 UI：`api.search(query,{limit: deep?50:20})`；结果列表（房间、发送者、时间、`highlight`）、「加载更多」按 `nextCursor` 追加并按 `room.id-message.id` 客户端去重；无筛选、无搜索历史、无上下文片段；`highlight()` 为组件内内联函数（9–28）。 |
| `web/src/api.js:445-448` | `search(q,{cursor,limit})` 仅拼 `q/limit/cursor`，未透传 `roomId` 等。 |
| `web/src/App.jsx:856-861`、`1350-1354`、`2062-2075` | `openSearch(q)` 设置 `view="search"` 与 `#/search?q=`；`openSearchResult(roomId,messageId)` = `openRoom` + `setFocusMessageId` + `#/room/:id/message/:id`；`SearchView` 渲染（无筛选/历史 props）。 |
| `app/decentralized/legacy-api.mjs:836-870` | Lite/去中心化模式另有 `/api/search`：内存 `host.roomEvents` 全量 `toLowerCase().includes`，无过滤/分页/权限（单机形态）。 |
| `docs/design/three-pane.md`（分支 `docs/three-pane-design` @ `7935053`） | §7.6 `RoomSearchPanel` 状态机与跳转规则；§7.7 `loadUntilMessage` 有界回填（≤10 页 / 1000 条）与线程定位；§8.1 `GET /api/search?roomId` 契约（`pages`、房间内 `total` 口径、本地扫描覆盖主时间线+线程回复、响应形状不变）；§7.9 明确「会话内搜索是 `R-SEARCH-01` 的一个 UI 消费端」，`R-SEARCH-01` owns 全量搜索 API 与筛选/跨会话/历史。三栏 S1 在 `feat/three-pane-s1`（61cfb33）收口中，**S3 未实现**。 |
| `app/test/chat-room-dm-functional.test.mjs:662-670` | 现有路由测试：编辑后的消息文本可被 `/api/search` 搜到（结果含原 `msgId`）。 |
| `docs/hub-mode-selection.md`、`docs/architecture.md` §9–§10 | 运行模式 `mesh`（默认，本机 Tuwunel）/`edge`（模式 S 共享 hub homeserver，模式 F 自有 homeserver + 联邦）/`hub`；Matrix 模式聊天历史/身份以 Tuwunel 为真相源；数据层为本地 JSON + 单写者；无 E2EE。 |

### 2.2 缺口清单

| # | 缺口 | 依据 |
| --- | --- | --- |
| P1 | 无任何筛选：房间 / 发送者 / 时间范围 / 类型均不支持 | 14758–14764 仅 q/cursor/limit/pages |
| P2 | 无会话内作用域 `roomId`（三栏 S3 尚未实现） | 14758–14833；三栏 §8.1 仍为设计 |
| P3 | 全局本地扫描只读 `chunk.messages`，**不含线程回复**；Matrix 不可用/延迟时线程回复漏检 | 14807；`roomMessagesPage` 把线程回复放在 `threadMessages` |
| P4 | 分页与合并语义混用：`total=Math.max(matrixTotal, combined.length)` 把 Matrix 全站 raw count 当可见数；Matrix 未传 `order_by`（默认按 rank）；合并后按时间排序跨页不保证有序；本地扫描每页重复执行；`hasMore` 只反映 Matrix 游标 | 14770、14821–14832 |
| P5 | Matrix 结果未解析编辑/撤回：可能返回 `kind:"edit"` 条目自身、旧文本或被撤回事件（本地扫描只在页内解析） | 14774–14788；455–523 |
| P6 | 无后过滤稀疏分页处理：按类型/时间/发送者过滤后每页可能极少甚至为空，且无 over-fetch/预算概念 | 无过滤能力 |
| P7 | 全局本地扫描**串行**遍历 `store.rooms` 且无房间上限/总超时；房间多时延迟线性增长 | 14797–14820 |
| P8 | 无片段/搜索历史；`highlight` 内联在 `SearchView`，三栏计划抽出 `web/src/lib/highlight.js`（尚未落地） | SearchView 9–28；三栏 §5.1 |
| P9 | 读接口无限流/并发预算；`limit=100`、`pages=5` 可放大 homeserver 与扫描负载 | 15878–15892 |
| P10 | Lite 模式与 Matrix 模式搜索语义分裂（无过滤/分页/权限） | `legacy-api.mjs:836-870` |

### 2.3 设计约束

| # | 约束 | 影响 |
| --- | --- | --- |
| C1 | 真相源是 Matrix/Tuwunel；控制面 `state.json` 只放元数据（JSON + 单写者） | 不在 MVP 新建消息副本/索引 |
| C2 | 安全硬边界：登录/租户/`canAccessRoom`/`clearedAt`；token 不出服务端 | 权限必须在服务端逐条后过滤，不依赖 Matrix 过滤或前端 |
| C3 | 向后兼容：`/api/search` 现有调用方不传新参数时行为不变 | 新参数全部可选；响应只加字段；`roomId` 语义与三栏 §8.1 一致 |
| C4 | 部署目标为单机/局域网内网规模，但不做无界工作 | 每请求有硬预算与超时；降级可解释 |
| C5 | 无 E2EE（`docs/architecture.md` §9） | homeserver 可读明文、可做全文检索；未来若启用 E2EE，服务端搜索不可用（记录为边界，不预做） |
| C6 | 复用三栏设计：`roomId`、`pages`、响应形状、`RoomSearchPanel` 消费端 | 不重复定义 UI/参数；实现顺序需协调（§4.4） |

---

## 3. 方案对比

### 3.1 方案 A：本地 FTS 索引（控制面自建）

**做法**：在控制面新增派生索引库（如 SQLite FTS5/trigram 或等价倒排），把 Matrix 事件归一化后写入（`roomId/tenantId/threadId/sender/createdAt/category/text`）；查询走本地索引 + 查询时 `canAccessRoom`/`clearedAt`/撤回编辑过滤；Matrix 仅作为数据源。

**收益**：分页/排序/总数可控且稳定；中文可配 trigram/ICU 分词；不受 homeserver 搜索能力限制；homeserver 不可用仍可搜；过滤稀疏问题消失。

**成本与风险**：
- 新存储 + 新依赖（原生 SQLite 需多平台打包：server bundle、Inno Setup、Linux、WSL 打包链）并违背「JSON + 单写者、无运行期依赖」现状（`package.json` 仅 devDependencies）。
- 全量历史回填：分页、限速、断点/恢复、去重、编辑/撤回增量、重启追赶；漏同步即索引失真。
- 隐私：DM/私聊明文副本落盘，涉及备份、加密、清理（`clearedAt` 是 per-viewer 过滤，不能删共享数据）、保留策略。
- 多节点/联邦：每个 homeserver 各自索引，口径仍受本地已持有事件限制；联邦历史缺口不会因本地索引消失。
- 测试面与迁移/回滚成本大；Phase 1 交付周期显著变长。

**结论**：MVP 不采用；作为 Phase 2 的可插拔后端保留（§9）。

### 3.2 方案 B：Matrix search 代理增强（推荐 MVP）

**做法**：`/api/search` 保持唯一入口；代理到用户 client 的 `POST /search`（尽力传 `filter.rooms/senders`、`order_by:"recent"`，以实测为准），服务端做参数校验、权限/`clearedAt`、编辑撤回解析、时间/类型/发送者后过滤、refill 取数、有界本地窗口扫描兜底、复合游标与降级；响应向后兼容加点字段。

**收益**：
- 零新存储、零迁移、零新依赖；不产生消息明文副本；权限沿用用户 token + `canAccessRoom`。
- 覆盖 homeserver 已持有的事件（含联邦房间本地副本），与现有部署形态（mesh/edge 模式 S/F）一致。
- 改动集中在 `app/search.mjs`（新纯函数模块）+ `/api/search` handler + `transport.search` 选项 + `SearchView`；回退容易（新参数/新字段可选）。
- 可快速交付 S1–S3，先满足 admin 反馈的「找不到历史消息」核心问题。

**缺点与风险**：
- 依赖 Tuwunel `/search` 的过滤/排序/中文/特殊字符/延迟表现【待验证】；不达标时召回或体验受限。
- 后过滤稀疏需 refill 预算；`total` 只能给下界/估计（新增 `totalExact` 标明）。
- Matrix 仅覆盖本机 homeserver 已有事件：远端旧历史未回填即搜不到（口径边界）。
- 编辑/撤回解析在 Matrix 命中上不完整（§5.7 降级策略）。
- 合并两源（Matrix 游标 + 本地窗口）的分页语义需严格定义（§5.5），实现/测试比 A 精细但比 A 小得多。

### 3.3 方案 C：混合（B + 可插拔本地索引；演进目标）

**做法**：对外契约/权限/过滤/游标/降级语义完全由方案 B 定义；服务端内部把「检索候选来源」抽象为可插拔后端：
- `matrix`（MVP 默认）：即方案 B；
- `local` / `hybrid`（Phase 2，可选）：在控制面增加本地派生索引（可只索引近期窗口或按需回填的房间/租户），路由规则如「本地索引优先、Matrix 回源补深历史」或「Matrix 不可用/CJK 召回不足时走本地」；开关（如 `AGENT_IM_SEARCH_BACKEND=matrix|hybrid`）默认 `matrix`，不改变默认行为。

**收益**：MVP 零索引成本；演进不换契约（前端/调用方无感）；可按部署规模/合规需要选择性开启；本地索引可重建、可丢弃，回滚简单（切回 `matrix`）。

**成本**：多一层内部接口与测试矩阵；本地索引本身的成本同 A（但被触发条件推迟，且可限定范围如仅近期窗口，避免全量回填）。
**结论**：作为目标架构与演进路径；MVP 不实现 `local/hybrid`。

### 3.4 取舍对比

| 维度 | A 本地 FTS 索引 | B Matrix 代理增强（推荐 MVP） | C 混合（B + 可插拔本地索引） |
| --- | --- | --- | --- |
| 新存储/依赖 | 新索引库 + 原生依赖，重 | 无 | MVP 无；Phase 2 有 |
| 权限边界 | 查询时过滤（可做对，但副本在盘上） | 用户 token + `canAccessRoom` + `clearedAt`，无双份 | 同 B |
| 中文/特殊字符 | 可控（trigram/ICU） | 本地窗口字面保证；窗口外依赖 homeserver【待验证】 | 可补齐（本地索引） |
| 过滤/排序/总数 | 精确可控 | 后过滤 + refill；`total` 下界/估计 | 同 B，后续可精确 |
| 联邦/远端覆盖 | 仍受本机已持有事件限制 | 同左（口径明示） | 同左 |
| 编辑/撤回 | 增量同步需正确处理 | 按命中解析 + 降级策略（§5.7） | 同 B（索引侧需处理） |
| 延迟 | 低且可预测（前提：同步正常） | 受 homeserver 与扫描预算影响 | 低（本地）+ 回源 |
| 实现量/周期 | 大（回填/同步/打包/迁移） | 中（一个 handler + 纯函数 + UI） | 中 + 后续增量 |
| 迁移/回滚 | 需回填；回滚要清库 | 无迁移；回退参数/字段即可 | 开关切回 `matrix` |
| 主要风险 | 同步失真、隐私副本、打包 | homeserver 能力未知、稀疏过滤 | 复杂度增加但被开关隔离 |

### 3.5 推荐与重估条件（kill criteria）

**推荐**：MVP 采用 **B**；把 **C** 写进契约与内部边界（`SearchBackend` 语义可替换），不实现 A。

**实现前必须做 S0 实测（§11.1）**；出现以下任一情况立即重估并向 @rsi-lead / @admin 升级：

1. Tuwunel `/search` 对 `m.room.message` 不可用/极不稳定，或中文与特殊字符在**本地窗口之外**的召回无法满足验收用例，且无法通过放宽扫描窗口/预算在可接受延迟内兜底；
2. 带筛选的稀疏分页在隔离量测中频繁耗尽 refill 预算（p95 > §8 候选目标 2 倍以上）且调参无效；
3. 需求方要求「全量历史必中 / 精确总数 / 跨 homeserver 远端回源」——超出 B 的覆盖口径；
4. homeserver 搜索不可用成为常态而非偶发。

上述任一情况 → 提前启动 `LocalIndexBackend` 评估（C 的 `hybrid`），或与 lead/admin 重新划定 MVP 覆盖口径；**不静默降低验收标准**。

---

## 4. 推荐架构（方案 B）

### 4.1 组件与边界

```
┌────────────────────────── Web（浏览器） ──────────────────────────┐
│  SearchView（全局搜索：筛选/片段/历史/分页/降级）                  │
│  RightPanel → RoomSearchPanel（会话内搜索：三栏 S3，只传 roomId）   │
│  App.openSearchResult() + loadUntilMessage()（跳转定位/回填/线程）  │
└───────────────┬──────────────────────────────────────────────────┘
                │ api.search(q, { roomId, sender, from, to, type, cursor, limit, pages })
                ▼
┌──────────────── 控制面 app/server.mjs（只读 GET，不写状态/审计） ────────────────┐
│ GET /api/search handler（薄编排）                                               │
│   ├─ app/search.mjs（新纯函数模块，可单测）                                      │
│   │   参数校验/归一化 → SearchQuery；type 分类；消息资格过滤；游标编解码+fingerprint │
│   │   合并/去重/排序/截断；响应组装                                             │
│   ├─ Matrix 候选源：sender.client.search({ term, limit, nextBatch, rooms?,     │
│   │    senders?, orderBy? })（engine/src/matrix-transport.mjs:213-238 扩展选项） │
│   ├─ 本地窗口源：roomMessagesPage(roomId,{limit:100,from,viewer})（主时间线+线程）│
│   ├─ 只读元数据：store.rooms / canAccessRoom / roomPrefs.clearedAt / 名称映射    │
│   └─ 预算/超时/降级/限流（FixedWindowLimiter + KeyedConcurrencyLimiter 复用）     │
└───────────────┬──────────────────────────────────┬──────────────────────────────┘
                ▼                                  ▼
   Matrix/Tuwunel（store.homeserver，用户 token）   store（内存只读：room/member/tenant/clearedAt）
```

| 模块 | 变更 | 职责边界 |
| --- | --- | --- |
| `app/search.mjs`（新） | 新增纯函数：`parseSearchQuery`、`classifyMessage`、`matchesSearch`、`encodeCursor/decodeCursor`、`mergeSearchPage`、`buildSearchResponse` | 不含 IO、不读 `store` 全局；输入输出可单测（纯函数风格对齐 `admin-oversight.mjs`） |
| `app/server.mjs` `/api/search` | 重写 handler 为薄编排：校验 404/400 → 预算内调用 Matrix/scan → 调用纯函数 → 响应 | 不新增路由；不改其他端点；不写审计/状态 |
| `engine/src/matrix-transport.mjs` `search()` | 增加可选 `rooms/senders/orderBy/eventTypes` 参数（默认行为不变，仍 `event_types:["m.room.message"]`）；保留 `{events,count,nextBatch}` 返回 | 仅参数透传，不在 transport 做业务过滤 |
| `web/src/api.js` `search()` | 透传 `roomId/sender/from/to/type/cursor/limit/pages`（未传不拼） | 保持旧调用签名兼容 |
| `web/src/components/SearchView.jsx` | 筛选控件、片段、URL 同步、搜索历史、降级横幅、竞态/去重 | 不做权限判断（服务端为准） |
| `web/src/components/Sidebar.jsx` | 会话列表顶部新增常驻「搜索聊天记录」入口（`openSearch("")` → `#/search`；桌面/移动端侧栏均可见） | 只加最小入口，不改侧栏信息架构；与 `R-UI-01` 的归属见 §4.4 |
| `web/src/lib/highlight.js`（可选，新） | 抽出 `SearchView` 的 `highlight` + 片段截取纯函数（三栏 S3 可复用） | 与三栏计划一致，避免两份实现 |
| `web/src/App.jsx` | 复用/抽取 `loadUntilMessage`（三栏 §7.7）供全局搜索跨房跳转；搜索状态（筛选/历史）轻量接入 | 不改现有 `openSearchResult` 外部行为 |
| `web/src/components/panel/RoomSearchPanel.jsx` | 属三栏 S3；本项仅要求其 `api.search` 调用带 `roomId` 且能接收新增响应字段（忽略即可） | 不重复设计 |
| 测试 | `app/test/search.test.mjs`（纯函数）、`app/test/search-route*.test.mjs`（路由/隔离/权限/降级）、`engine/test/matrix-transport.test.mjs`（filter/order_by 请求体断言）、`scripts/browser-functional.mjs`（E2E 扩展） | 沿既有测试形态 |

### 4.2 数据流

1. 用户提交 `q` 与筛选（全局 `SearchView`）或在会话内面板提交（带 `roomId`）→ `api.search` → `GET /api/search`。
2. 现有 auth gate（`app/server.mjs:11591-11594`）校验会话；新增搜索限流（§8）。
3. 解析操作者主体（§5.6）：`principal = authEnabled ? authUser : store.human`；`authEnabled && !authUser` → `401 unauthorized`（现有 auth gate）；`principal` 缺失或无 `principalId` → `503 {error:"principal_unavailable"}`（fail closed，不调 Matrix、不扫描）。
4. `app/search.mjs` 校验/归一化参数：
   - `roomId` 存在 → `store.room(roomId)`；不存在、与 principal 跨租户或 `!canAccessRoom(principal, room)` → `404 {error:"room not found"}`（不可区分；认证开关两种模式同一规则）。
   - 其余非法参数 → `400 {error:<code>}`（稳定错误码，§5.1）。
   - `q` 为空且 `roomId` 合法 → 直接返回空结果集（沿三栏 §8.1）。
5. 解游标（若有）：校验 `v/fp/mode`；计算 `fp = base64url(sha256(principalKey‖tenantId‖q‖roomId‖sender‖from‖to‖type))`；不符 → `400 invalid_cursor`。
6. 组装 principal 上下文：`principalId = principal.matrixId ?? principal.id ?? store.human.id`；每房间 `clearedAt = store.roomPref(principalId, roomId)?.clearedAt ?? 0`；扫描调用 `roomMessagesPage(room.id, { ..., viewer: principal })`（与清空历史端点同一键）。
7. 取候选（§5.5）：
   - Matrix 源（mode `m` 或首页）：`senderContext(principal).client.search(...)` 在预算内 refill；
   - 本地窗口源（**仅首页**或 mode `s`）：`roomMessagesPage` 有界扫描（`roomId` 时单房；否则按提示排序取前 `SCAN_ROOMS_MAX` 房）；
   - mode `s`：只走本地窗口（Matrix 已在之前请求失败）。
8. 解析与过滤（§5.3、§5.6、§5.7）：Matrix 命中先剔除 `kind==="edit"`/`redacted` 并按策略解析；所有候选过 `canAccessRoom(principal)` → `clearedAt` → `sender` → `from/to` → `type` → 去重 `room|id`。
9. 合并/排序/截断（`mergeSearchPage`）：**首页**把 scan 命中作为补充并入（本地扫描版本优先；最多 `SCAN_SUPPLEMENT_MAX`=20 条，硬上限 100；实际交付的 scan 项记入 `rx`），**后续页只返回 Matrix 流**并先排除 `rx` 与 `(createdAt,id) >= bt` 的命中；`createdAt` 倒序、`id` 倒序 tiebreak；`total` 恒为可见结果下界、`totalExact` 仅空查询短路为 `true`；生成 `nextCursor`、`warnings/degraded/scanned`。
10. 响应返回；前端渲染（片段/高亮/类别徽标/线程徽标）或显示降级/空/错态。
11. 点击结果 → §6.3 跳转（只读、无副作用）。

### 4.3 预算与常量（初始候选，实测后调整）

| 常量 | 初始值 | 作用 |
| --- | --- | --- |
| `HARD_RESULTS_MAX` | 100 | 单页 `results` 条数硬上限（首页 = `limit` + scan 补充，超出时先保 Matrix 再截 scan） |
| `SCAN_SUPPLEMENT_MAX` | 20 | 首页并入的本地窗口 scan 补充命中上限（同时是游标 `rx` 的条目上限） |
| `MATRIX_UPSTREAM_MAX_CALLS` | 4 | 每请求对 `/search` 的最多调用次数（refill 循环） |
| `MATRIX_DEADLINE_MS` | 2000 | Matrix 候选总时间预算（超时按已得结果返回） |
| `SCAN_PAGES_MAX` | 5 | `pages` 夹取上限（沿用现状；每页 100 事件） |
| `SCAN_ROOMS_MAX` | 50 | 全局扫描最多房间数（`roomId` 时仅 1） |
| `SCAN_CONCURRENCY` | 4 | 每房间扫描并发上限 |
| `SCAN_DEADLINE_MS` | 1500 | 本地窗口扫描总时间预算 |
| `SEARCH_RATE_LIMIT` | 120 次/分钟/用户（`AGENT_IM_SEARCH_RATE_LIMIT` 可配） | 读接口限流（建议；见 Q8） |
| `SEARCH_CONCURRENCY` | 2 并发/用户 | `KeyedConcurrencyLimiter`；超出 → 429 |
| `CURSOR_MAX_LEN` | 4096 字符 | 游标长度上限（`mode:"m"` 含 `rx` 全量 id 后通常 < 2.5 KB），超出 → `400 invalid_cursor` |
| `QUERY_MAX_LEN` | 256 字符（trim 后） | 超出 → `400 invalid_query` |

- 所有预算/常量集中定义在 `app/search.mjs`（可导出供单测注入更小值）；是否环境变量可配由 Q8/实现决定（默认值固定即可）。
- 预算耗尽的语义：返回已有结果 + `warnings:["matrix_budget"]` 或 `["scan_budget"]` + 可续游标（若上游仍有游标）→ `hasMore:true`；**不返回错误**（除非参数非法或彻底不可用且无结果，见 §5.8）。
- `MATRIX_ORDER_RECENT`（布尔，非数值预算）：由 S0 V1 判定并固化；**未确认前默认 `false`**（`order_not_recent`：Matrix 结果单页、不签发 `mode:"m"` 游标），避免用未经验证的 `next_batch` 翻页产生重复。

### 4.4 与三栏设计 / `R-UI-01` 的边界与实现顺序

| 主题 | 归属 | 本设计的关系 |
| --- | --- | --- |
| `roomId` 作用域语义、`pages`、`RoomSearchPanel` UI/状态机/快捷键/跳转回填 | `R-UI-THREEPANE-01` S3（§7.6、§7.7、§8.1） | 直接沿用，不重复定义；本项保证 `/api/search?roomId=` 契约与 §8.1 兼容（响应形状不变；`total` 统一为可见下界、`totalExact:false`，不用 Matrix `count`，见 §5.2）；S3 的 `RoomSearchPanel` 是消费端 |
| `/api/search` 参数与响应契约（筛选/游标/类型/降级字段） | **本设计** | S3 只用到 `q/roomId/limit/cursor/pages`；新增字段旧消费端忽略即可 |
| 会话内搜索的筛选控件 | 本设计（非必须） | MVP 筛选在全局 `SearchView`；`RoomSearchPanel` 后续可复用同一筛选控件（三栏 §7.9 已预留） |
| `loadUntilMessage` 有界回填、线程回复定位、`focusRequest` 高亮 | 三栏 §7.7（S3 产出） | 本项复用同一 helper，不另写第二套；若 S3 未合入，先在 `App.jsx` 抽出共享函数（行为同 §7.7） |
| 侧栏分组/⌘K 命令栏/工作台/收件箱 | `R-UI-01` | 不改整体信息架构；全局搜索入口沿用现有 `SearchView` 路由与命令栏入口 |
| **会话列表顶部搜索入口**（`Sidebar.jsx` 房间列表标题/顶部工具行常驻放大镜按钮 → `#/search`） | **本设计 S2**（最小增量；与 `R-UI-01` 的归属以本行为准） | 需求明确要求「会话列表提供明显入口」：S2 在现有 `Sidebar.jsx` 加常驻入口（桌面与 ≤860px 移动端侧栏抽屉均可见、不折叠隐藏；`aria-label="搜索聊天记录"`；键盘可达），不等待 `R-UI-01`；`R-UI-01` 负责侧栏整体布局/分组时**必须保留**该入口与行为（同路由 `#/search`、同 `openSearch`、同 aria-label），若 `R-UI-01` 先合入则 S2 复用其侧栏顶部插槽；T-S-30 作为回归项 |
| `highlight()` 纯函数抽出 | 三栏 §5.1 已计划（可选） | 本项 S2 落 `web/src/lib/highlight.js`（预览 + 片段截取），三栏 S3 直接复用 |

**实现顺序建议**（由 @rsi-lead 排期时确认，见 Q9）：
- 三栏 S3 先合入 → 本项 S1 以 S3 后的 `app/server.mjs`/`api.js` 为基线，只做增量；冲突面小。
- 若本项先启动 → S1 按 §8.1 完整实现 `roomId`（含 `pages`、主时间线+线程扫描、`total` 口径），三栏 S3 只需做面板 UI 并透传 `roomId`；不重复实现服务端。
- 双方都会触碰 `web/src/api.js` 的 `search()` 签名：建议一次改到位（本项 S1 或 S3 先合入者按本设计 §5.1 加全可选参数，另一方不再改签名）。

---

## 5. API 契约：`GET /api/search`

### 5.1 请求参数（全部可选，除 `q` 外均可省略；省略时行为向后兼容）

```
GET /api/search?q=<term>[&roomId=<roomId>][&sender=<mxid>][&from=<ms>][&to=<ms>]
               [&type=<csv>][&cursor=<opaque>][&limit=<1..100>][&pages=<1..5>]
```

| 参数 | 类型/范围 | 默认 | 语义 | 非法输入 |
| --- | --- | --- | --- | --- |
| `q` | string，trim 后 ≤256 字符 | —（缺少等同空） | 关键词（字面量，无查询语法）；空 `q` 且 `roomId` 合法 → 空结果集；空 `q` 且无 `roomId` → `{query:"",results:[],total:0,totalExact:true,visible:0,hasMore:false,nextCursor:null}`（现状） | 超长 → `400 {error:"invalid_query"}` |
| `roomId` | string | 无（全局） | 仅搜该房间；校验顺序优先于空 `q` 返回（沿 §8.1） | 不存在/跨租户/无权限 → `404 {error:"room not found"}` |
| `sender` | Matrix 用户 ID，形如 `@localpart:server`（`^@[^:\s]+:\S+$`，≤255） | 无 | 精确匹配 `message.sender`；不存在的发送者 → 空结果（不 404，避免枚举） | 格式非法/超长 → `400 {error:"invalid_sender"}` |
| `from` | 非负整数（epoch ms） | 无 | `createdAt >= from`（闭区间） | 非整数/负数 → `400 {error:"invalid_time_range"}` |
| `to` | 非负整数（epoch ms） | 无 | `createdAt <= to`（闭区间） | 非整数/负数/`from > to` → `400 {error:"invalid_time_range"}` |
| `type` | `all` 或逗号分隔子集：`text,task,approval,request,attachment` | 无（=all） | 类别过滤；多值 OR（§5.3）；`all` 等价不传 | 含未知值 → `400 {error:"invalid_type"}` |
| `cursor` | 不透明字符串，≤4096 字符（`CURSOR_MAX_LEN`） | 无（首页） | 上一页响应的 `nextCursor`；绑定查询指纹；`mode:"m"` 含 `bs/bt/rx`，`mode:"s"` 含 `sk`（§5.5） | 非法/超长/指纹不符 → `400 {error:"invalid_cursor"}` |
| `limit` | 1–100 整数（数字强制转换后夹取） | 50（现状保留） | Matrix 流每页目标条数；**首页**可额外并入至多 `SCAN_SUPPLEMENT_MAX`=20 条 scan 补充（`results.length ≤ min(limit + 20, 100)`），后续页 `results.length ≤ limit` | 非数字 → 回落默认（沿用现状夹取语义，不报 400） |
| `pages` | 1–5 整数（夹取） | 1（现状保留；三栏面板传 5） | 本地窗口扫描每房页数（每页 100 事件） | 非数字 → 回落默认（现状） |

- 校验顺序（稳定、可测试）：⓪ principal 解析（`401 unauthorized` / `503 principal_unavailable`）→ ① `roomId` 校验（404 优先）→ ② 其余参数格式校验（400）→ ③ 空 `q` 短路返回空集 → ④ 游标解码/指纹校验（400）→ ⑤ 取数。
- 空字符串参数（如 `from=`、`sender=`、`type=`）视为未传；`type=all` 等价未传；`q` 缺失/空字符串同义。
- **兼容**：旧客户端只传 `q/limit/cursor/pages` 时，除本文明确修正的 `total` 口径（§5.2）、分页稳定性（§5.5）与认证关闭下的权限口径（§5.6，按 principal 收口）外，响应结构与过滤行为不变；`results` 的首页形状不变（仍含合并后的 scan 补充命中，旧 `SearchView` 无需改动即可继续工作）。
- 旧式游标（非本设计复合格式、例如直接回传 Matrix `next_batch` 字符串）：按 `mode:"m"` 透传使用、不做指纹校验、不执行本地窗口扫描（避免旧实现每页重复扫描造成的重复项）、不含 `bt/rx` 排除；属兼容兜底，新客户端不应产生此类游标。

### 5.2 响应（向后兼容 + 加字段）

```json
{
  "query": "验收",
  "results": [
    {
      "room": { "id": "!abc:example.org", "kind": "group", "name": "示例房间" },
      "message": {
        "id": "$ev1",
        "sender": "@alice:example.org",
        "senderName": "alice",
        "displayName": "Alice",
        "msgtype": "m.text",
        "text": "请在本轮完成验收",
        "intent": "chat",
        "threadId": "main",
        "createdAt": 1790000000000
      },
      "category": "text"
    }
  ],
  "total": 20,
  "totalExact": false,
  "visible": 20,
  "nextCursor": "eyJ2IjoxLCJmcCI6Ii4uLiIsIm1vZGUiOiJtIiwiYnMiOiIuLi4ifQ",
  "hasMore": true,
  "pages": 1,
  "source": "matrix+scan",
  "limit": 20,
  "degraded": false,
  "filters": { "roomId": null, "sender": null, "from": null, "to": null, "type": [] },
  "warnings": [],
  "scanned": { "rooms": 12, "pages": 1, "events": 1200 }
}
```

（示例中 `message` 为节选；实际为完整 `messageView`。）

| 字段 | 状态 | 语义 |
| --- | --- | --- |
| `query` | 现有 | 回显 trim 后的 `q` |
| `results[]` | 现有 | `{room:{id,kind,name}, message: messageView}`；`message` 字段不变（`messageView`） |
| `results[].category` | **新增** | `text｜task｜approval｜request｜attachment`（§5.3；客户端用于徽标，旧客户端忽略） |
| `total` | 现有（口径修正，v2 收紧） | **可见命中的下界，恒等于本次响应的 `results.length`**（与 `visible` 同值）。**任何情况下都不采用 Matrix 原始 `count`**：homeserver 计数不知道 `canAccessRoom`/`clearedAt`/撤回/编辑/类型后过滤，既不是可见数，也会在用户清空历史后泄漏已清空消息的数量；不作为权限/存在性泄漏面。沿三栏 §8.1 的 `roomId` 响应形状不变（字段保留，口径统一为下界） |
| `totalExact` | **新增** | 仅当 `total` 是作用域内**完整可见**计数时为 `true`；MVP 只允许：空 `q` 短路（`total:0`）或 `roomId` + 空 `q` 空集。**其余一律 `false`**（含带 `roomId` 且 Matrix 返回 `count` 的查询：后过滤未穷尽前不得声称精确）。精确总数属 Phase 2 本地索引（应用层过滤后计数，§9） |
| `visible` | 现有 | `results.length`（现状字段，保留） |
| `nextCursor` | 现有 | 下一页游标或 `null` |
| `hasMore` | 现有 | `Boolean(nextCursor)`；降级扫描模式同样适用 |
| `pages` | 现有 | 回显实际使用的扫描页数（夹取后） |
| `source` | 现有 | `"matrix+scan"`（Matrix 候选调用成功）或 `"scan"`（Matrix 失败/不可用） |
| `limit` | 现有 | 回显夹取后的 `limit` |
| `degraded` | **新增** | `true` 当 `source==="scan"` 或存在影响完整性/顺序的 warning |
| `filters` | **新增** | 归一化后的筛选回显：`{roomId,sender,from,to,type:[]}` |
| `warnings` | **新增** | 稳定代码数组：`matrix_failed`、`matrix_budget`、`scan_budget`、`scan_partial`、`scan_truncated`、`scan_supplement_capped`（首页 scan 补充被 `SCAN_SUPPLEMENT_MAX`/硬上限截断）、`order_not_recent`（Matrix 未按时间倒序 → 仅单页、不可翻页）、`search_unavailable`、`legacy_cursor`、`edit_unresolved`（§5.7；含义见 §5.5/§5.7/§5.8） |
| `scanned` | **新增** | `{rooms,pages,events}`：本地窗口扫描实际统计（可观测/测试断言） |

- 响应不包含：Matrix raw event、access token、内部路径、其他用户/房间信息、查询词以外的服务端日志信息、任何未经过滤的 homeserver 计数（Matrix `count`/房间事件数）。
- **计数不变式（v2）**：`total`/`visible`/`totalExact` 必须在完成全部可见性过滤（`canAccessRoom(principal)` → `clearedAt` → `sender/from/to/type` → 编辑/撤回解析 → 去重）之后计算；清空历史（`clearedAt` 前移）后，同一查询的 `results` 与 `total` 均不得再包含/计入已清空消息（T-S-16、T-S-18）。
- 现有测试未断言 `total/nextCursor` 的具体值（已核对 `app/test/*.test.mjs` 中的 `/api/search` 引用）；`app/test/chat-room-dm-functional.test.mjs:662-670` 的「编辑后文本可搜」行为必须保持（首页 `results` 仍含 scan 补充；若该用例仅靠编辑事件解析命中，首页 scan 补充会覆盖）。

### 5.3 过滤与类型分类

**组合语义**：不同维度之间 AND；`type` 多值之间 OR；同维度单值为主（`roomId` 单值、`sender` 单值、`from/to` 一对）。

**类别（互斥，按优先级判定；输入为 `messageView` 或归一化消息）**：

| 优先级 | category | 判定（满足即归入，后面的不再检查） |
| --- | --- | --- |
| 1 | `attachment` | `url` 非空，或 `msgtype` ∈ `{m.image,m.file,m.audio,m.video}`，或 `fileInfo` 非空 |
| 2 | `request` | `intent` ∈ `{tool_request, room_request}` |
| 3 | `approval` | `intent` ∈ `{ask_human, proposal, decision}` 或 `question` 非空 或 `options` 非空 |
| 4 | `task` | `taskId` 非空 或 `intent === "task"` |
| 5 | `text` | 其余（`chat`、`status`、`automation`、`system_notice`、`self_check`、`done/handoff/agree/...` 等） |

- 依据：`messageView` 字段（`app/server.mjs:3058-3091`）；`intent` 来自 `com.agentim.intent`（`engine/src/matrix-transport.mjs:581`）；`taskId`（585）；`options/question`（590–591）；`url/fileInfo`（579–580）；协议 intent 列表见 `docs/protocol.md` §3.2。
- 归类函数 `classifyMessage(message)` 是纯函数，服务端用它计算 `results[].category` 与 `type` 过滤；前端不重复实现（避免口径漂移）。
- 归类耦合产品语义（「审批」是否包含 `proposal`/`decision`、「请求」是否只含 `tool_request/room_request`）→【待确认】Q2。
- `type` 过滤只针对候选消息的归一化字段，**不能**下推给 Matrix（Matrix 只能按事件类型过滤，后者的 `m.room.message` 包含全部类别）→ 服务端后过滤 + §5.5 的 refill。

### 5.4 匹配语义（中文 / 大小写 / 特殊字符 / 附件 / 线程）

| 场景 | 语义 | 保证级别 |
| --- | --- | --- |
| 本地窗口扫描（进入扫描窗口的任意消息） | `text.normalize("NFC").toLowerCase()` 对 `q.normalize("NFC").toLowerCase()` 做**字面子串** `includes`；不做分词、不解释特殊字符 | **保证**：中文词/单字、英文大小写、`+ - " ( ) @ # : / * ?` 等特殊字符、emoji 均按字面命中（验收 T-S-09） |
| Matrix 候选（窗口外/历史） | 把 `q` 原样作为 `search_term` 发给 homeserver 全文检索；不同 homeserver 的分词/大小写/特殊字符处理不一致【待验证】 | **best-effort**：召回与排序以 Tuwunel 实测为准；不承诺与本地窗口一致；差异记入空态文案与 §11.1 |
| 合并 | Matrix 命中 + 本地窗口命中按 `room` + `id` 去重（同一消息取本地扫描版本——其编辑/撤回已按页解析）；`createdAt` 倒序、`id` 倒序 tiebreak | 同一条消息不重复 |
| 附件消息 | 检索 `text`（Matrix `body`，通常是文件名/说明）；可搜文件名；不解析文件内容 | 同文本规则 |
| 线程回复 | 本地扫描同时收集 `chunk.messages` 与 `chunk.threadMessages`（修复 P3）；Matrix 命中若为线程回复保留 `threadId`（非 `"main"`） | 线程回复可被搜到并带 `threadId` 供跳转（T-S-10） |
| 空/纯空白 `q` | 沿现状返回空结果集 | 不执行查询（避免全量列举） |
| `q` 仅特殊字符 | 本地窗口按字面匹配；Matrix 行为以实测为准（可能被当作运算符） | 本地保证；Matrix 不保证 |

- 归一化只影响扫描匹配与高亮；不改写 `q` 回显（保留用户输入）。
- 高亮/片段由前端基于 `message.text` 与 `query` 用 `indexOf` 式字面匹配（现有 `SearchView` 的 `highlight` 已是 `indexOf` 实现，`SearchView.jsx:9-28`，无正则注入风险）；片段：首个匹配位置前 ~30 字符、总长 ~120 字符，前后省略号；首尾空格压缩。

### 5.5 分页、合并与游标

**分页模型（v2）**：搜索会话由两类页组成——**首页（无 `cursor`）**可含「Matrix 命中 + 本地窗口 scan 补充」，**后续页（有 `cursor`）只续翻 Matrix 流**（或 Matrix 不可用时的纯 scan 降级流）。跨页不重复由游标内两个排除字段保证：`rx`（首页已交付的 scan 项）与 `bt`（已交付 Matrix 结果的时间边界）；scan 不参与后续页。

**游标结构（不透明）**：

```
cursor = base64url(JSON.stringify({ v: 1, fp, mode: "m" | "s", bs?, bt?, rx?, sk? }))
```

| 字段 | 说明 |
| --- | --- |
| `v` | 版本号（1）；未知版本 → `400 invalid_cursor` |
| `fp` | 指纹：`base64url(sha256([principalKey, tenantId, q, roomId, sender, from, to, typeCsv].join("\n")).slice(0,16))`；`principalKey = principal.matrixId ?? principal.id`（认证关闭时为 `store.human`）；防跨查询/跨用户/跨主体复用游标 |
| `mode` | `"m"`：Matrix 流（首页之后只返回 Matrix 命中）；`"s"`：Matrix 不可用的本地窗口扫描降级流（整段查询改为纯 scan 分页） |
| `bs` | `mode:"m"` 时必填；上一页消费到的 Matrix `nextBatch`（非空字符串） |
| `bt` | `mode:"m"` 可选；`[createdAt, id]` = 已交付 Matrix 结果中最小的时间键；下一页只接受**严格更旧**的 Matrix 命中：`createdAt < bt[0]`，或 `createdAt === bt[0] && id < bt[1]`。首页尚无已交付 Matrix 结果时缺省（下一页不设时间边界，只做 `rx` 排除） |
| `rx` | `mode:"m"` 可选；首页实际交付的 scan 补充项的 `roomId|eventId` 数组（≤ `SCAN_SUPPLEMENT_MAX`=20 项）；后续 Matrix 页遇到其中任何一项即丢弃；首页无 scan 补充时缺省/`[]` |
| `sk` | `mode:"s"` 时必填；上一页最后一条结果的 `[createdAt, id]`；下一页只取严格更旧的命中：`createdAt < sk[0]` 或（`createdAt === sk[0]` 且 `id < sk[1]`） |

- **无状态**：服务端不保存游标/会话状态；游标不是能力凭证（每页都重新做 §5.6 的校验与过滤）。篡改 `bs/bt/rx/sk` 只会在同一 principal、同一查询的可见范围内移动读取位置；`fp` 不符直接 400。
- **`fp` 不含 `limit/pages`**：允许在翻页间调整页大小/扫描页数（不破坏游标）；`rx/bt` 与 `limit` 无关。
- **游标长度**：`CURSOR_MAX_LEN`=4096 字符；`rx` 满 20 项时通常 < 2.5 KB。

**首页取数（无 `cursor`）**：

1. **Matrix refill 循环**（预算内）：
   - `need = limit − eligibleMatrix.length`；每次调用 `client.search({ term:q, limit: need, nextBatch: bs, rooms: roomId?[roomId]:undefined, senders: sender?[sender]:undefined, orderBy: "recent" })`（`need` 上限 100；选项支持度以 §11.1 V1 为准）。
   - 对返回的每个归一化事件：`kind === "edit"` 的单列解析（§5.7）；`kind === "redaction"`/`redacted` 剔除；`store.room(event.roomId)` 不存在 → 跳过；`canAccessRoom(principal)` → `clearedAt` → `sender/from/to/type` 过滤；`room|id` 去重；合格者进入 `eligibleMatrix`。
   - 记录最新 `bs = nextBatch`；停止条件：`eligibleMatrix.length === limit`、`nextBatch` 为空、上游调用次数达到 `MATRIX_UPSTREAM_MAX_CALLS`、`MATRIX_DEADLINE_MS` 到期、或 Matrix 抛错。
   - **不丢 Matrix 合格项的依据**：本次消费的每个原始事件要么成为合格结果、要么确定不满足过滤条件（丢弃是永久的、正确的）；因此不存在「被截断丢掉但仍可能匹配」的 Matrix 候选。低于 `limit` 时不截断已取候选；预算耗尽时返回已有 + `bs` 游标（`hasMore:true`），下一页继续。
2. **本地窗口 scan 补充**（仅首页；Matrix 首页成功时作为补充，失败时见第 5 条整段降级）：
   - 房间集合：`roomId` → 仅该房（`canAccessRoom(principal)` 已校验）；否则 `store.rooms` 过滤 `canAccessRoom(principal)` 后，按启发式「最近活跃」排序取前 `SCAN_ROOMS_MAX` 房（排序键建议：`max(room.lastReadTs ?? 0, ...Object.values(room.readBy ?? {}), room.createdAt ?? 0)`；无持久 `lastMessageAt`，排序只影响扫描覆盖优先级，不影响 Matrix 覆盖；被截断时记 `scan_truncated`）。
   - 每房（并发 `SCAN_CONCURRENCY`）：循环 `pages` 页调用 `roomMessagesPage(room.id, { limit: 100, from, viewer: principal })`；**同时收集 `messages` 与 `threadMessages`**；对每条消息做 §5.4 字面匹配与 §5.3 过滤（`clearedAt` 已由 `roomMessagesPage` 按 `viewer: principal` 过滤）；`from = chunk.next`，无 `next` 或预算（`SCAN_DEADLINE_MS`）耗尽即停并记 `scan_budget`；单房异常跳过并记 `scan_partial`。
   - 命中按 `(createdAt, id)` 倒序取前 `SCAN_SUPPLEMENT_MAX`（20）条作为候选补充；超出则记 `scan_supplement_capped`。
3. **首页合并**：
   - `supplementHits` 中与 `eligibleMatrix` 同 `room|id` 的命中不新增条目，而是用 scan 版本替换对应 Matrix 项的 `message`（本地扫描已按页解析编辑/撤回，信息更准）。
   - `results = sort(eligibleMatrix ∪（supplementHits 中未在 eligibleMatrix 出现的项）, createdAt desc, id desc)`；硬上限 `HARD_RESULTS_MAX`=100：先保全部 `eligibleMatrix`，再按排序补入新 supplement 至 100；被截断的补充项记 `scan_supplement_capped`。
   - **`results.length ≤ min(limit + SCAN_SUPPLEMENT_MAX, HARD_RESULTS_MAX)`**；`total = visible = results.length`、`totalExact = false`（空 `q` 短路除外，§5.2）。
4. **首页游标生成**：
   - `rx` = `supplementHits` 中**实际交付的每一项**（含与 Matrix 命中同 `room|id`、以 scan 版本合并展示的项；≤20）的 `roomId|eventId`。
   - `bt` = `results` 中来源为 Matrix 的已交付项的最小 `(createdAt, id)`；本页没有已交付 Matrix 项则缺省。
   - `mode:"m"`（Matrix 首页成功且允许翻页）：若 `bs` 非空且 `MATRIX_ORDER_RECENT` 为真 → `nextCursor = {v:1, fp, mode:"m", bs, bt?, rx}`；否则 `null`。`hasMore = Boolean(nextCursor)`。
   - **`order_not_recent`（Matrix 不翻页）**：若 S0 V1 判定 homeserver 不支持/不遵守 `order_by:"recent"`（`MATRIX_ORDER_RECENT=false`）→ **不签发 `mode:"m"` 游标**：`nextCursor:null`、`hasMore:false`、`warnings` 含 `order_not_recent`、`degraded:true`；首页 `results` 仍返回（页内按时间倒序；`bt/rx` 不适用）。理由：rank 排序下 `next_batch` 跨页既不保序、也无法在无服务端状态下证明互斥；**宁可不翻页，也不提供会重复的游标**。若需要深翻页 → 触发 §3.5 重估（V1 为 gate）。
5. **Matrix 失败/不可用（首页）**：整段查询进入 `mode:"s"` 纯 scan 降级流：`results = scanHits`（已按 §5.3/§5.6 过滤，`viewer: principal`；同法取前 `limit`）；`total = visible = results.length`、`totalExact:false`；若扫描窗口内仍有更多（按已扫窗口内命中计数判断）→ `nextCursor = {v:1, fp, mode:"s", sk:[last.createdAt, last.id]}`，否则 `null`；`source:"scan"`、`degraded:true`、`warnings` 含 `matrix_failed`（双源失败则 `search_unavailable`）。

**后续页取数（有 `cursor`）**：

- **`mode:"m"`（Matrix 流）**：
  1. 校验 `fp/v`；用游标里的 `bs` 继续 `client.search`，预算内 refill（同首页第 1 步）；`rx` 中的 `room|id` 一律丢弃；命中还必须满足 `bt` 边界：`(createdAt, id) < bt`（`bt` 缺省则不设边界）。
  2. **不执行本地窗口扫描**（scan 只在首页并入；`rx` 已把首页交付的 scan 项排除，故后续页不可能重复）。
  3. 过滤后 `out = sort(eligibleMatrix, createdAt desc, id desc)`；`out.length ≤ limit`（无 scan 补充）；`total = visible = out.length`（本页下界）、`totalExact:false`。
  4. 新 `bt'` = `out` 中最小 `(createdAt,id)`（若本页无交付则沿用旧 `bt`）；`bs'` = 最新 `nextBatch`；若 `bs'` 非空、未触发预算/失败且 `bs' !== bs` → `nextCursor = {v:1, fp, mode:"m", bs', bt', rx}`，否则 `null`。防循环：`nextBatch` 与请求 `bs` 相同或为空 → 视为无更多（参考 `oversightNextCursor`，`app/admin-oversight.mjs:69-75`）。
  5. 翻页中途 Matrix 失败/预算耗尽：返回已取得的合格结果；`bs` 不推进到失败页（保留请求时的 `bs` 以便续取；若本页已有交付则推进 `bt'` 以免重复）；`warnings` 记 `matrix_failed`/`matrix_budget`、`degraded:true`。
- **`mode:"s"`（scan 降级流）**：用 `sk` 继续扫描，只取严格旧于 `sk` 的命中（`(createdAt,id) < sk`）；`results` 取前 `limit`；`nextCursor = {v:1, fp, mode:"s", sk:[last.createdAt,last.id]}`（若仍有命中）否则 `null`；`total = visible = results.length`、`totalExact:false`。

**为什么不会重复（证明草图）**：

- 首页交付的每一项要么是 **Matrix 项**（其时间键 ≥ `bt`），要么是 **scan 补充项**（其 `room|id` ∈ `rx`）。
- 后续 `mode:"m"` 页只接受 `(createdAt,id) < bt` 的 Matrix 命中（排除所有首页已交付 Matrix 项），并丢弃 `rx` 中的 `room|id`（排除所有首页已交付 scan 项）；后续页不扫描，不产生新的 scan 项。归纳得任意两页之间 `room|id` 不相交。
- **索引滞后**：晚入索引的消息若时间键 ≥ `bt` 会在后续页被忽略（不重复；可能缺失，由首页 scan 补充或接受最终一致）；若时间键 < `bt` 则它从未被交付过，返回它不产生重复。新发送的消息只会比 `bt` 更新，不会进入后续页。
- **跨页 reload**：`rx/bt/sk/bs` 全部在游标内，服务端无状态；进程重启或客户端刷新后带旧游标继续请求，仍按同一排除规则计算，不会与刷新前页面重叠（客户端若从首页重开，则按新会话重新计算）。
- **`order_not_recent`**：`mode:"m"` 不签发游标（单页），不存在「下一页」，因此不会重复。
- 已知边界：同一毫秒内多条命中的 tie 在 `bt` 边界处可能少返（宁可不重、不可重复）；scan 补充超过 20 条或受硬上限截断时只展示部分并记 `scan_supplement_capped`。

**不变式（供测试断言）**：

- **I1 不重复**：同一查询会话内（首页 `results` ∪ 后续各页 `results`）`room|id` 唯一；覆盖 `order_by:"recent"`、`order_not_recent`（单页）、索引滞后（页间插入更晚/更早/重复命中）、跨页 reload（带游标重启后继续）四类夹具（T-S-11）。前端仍按 `room.id-message.id` 去重作防御（不作为服务端口径的替代）。
- **I2 不丢 Matrix 合格项**：`eligibleMatrix` 全部返回（除非首页 scan 补充挤占硬上限——此时优先保留 Matrix，丢 scan 并记 `scan_supplement_capped`）；过滤掉的原始事件确实不满足条件；`bt` 边界过滤掉的晚入索引项按已知边界（§5.10 R5/R8）处理。
- **I3 排序**：每页内 `createdAt` 倒序（`id` 倒序 tiebreak）；`MATRIX_ORDER_RECENT` 为真时 `mode:"m"` 跨页严格更旧（由 `bt` 保证单调）；`order_not_recent` 时单页 + 警告 + 降级，不签发 `mode:"m"` 游标（§11.1 V1、T-S-11）。
- **I4 有界**：每请求的 Matrix 上游调用次数、扫描房间/页数/时长、返回条数、游标长度都不超过 §4.3；预算耗尽返回部分结果 + 可续游标，不报 5xx（`principal_unavailable` 除外）。
- **I5 首页扫描可解释**：`scanned` 字段反映实际扫描；`warnings` 反映截断/预算/失败/补充截断；`degraded` 与 `source` 一致。
- **I6 计数不泄漏**：`total` 恒等于 `results.length`，在各页均按已过滤结果计算；响应不含 Matrix 原始 `count`（T-S-16、T-S-18）。

### 5.6 权限与隐私（服务端硬校验）

| 检查 | 规则 | 失败表现 |
| --- | --- | --- |
| 操作者主体 `principal`（唯一） | `authEnabled=true`：`principal = authUser`；无会话 → 401（现有 auth gate，`app/server.mjs:11591-11594`）。`authEnabled=false`：`principal = store.human`（本机操作者，唯一匿名主体；与 `POST /api/rooms/:id/clear` 的 `store.human.id` 回退及 `senderContext` 的 human client 属于同一身份）。`principalId = principal?.matrixId ?? principal?.id ?? store.human?.id`。**若 `principal` 缺失或 `principalId` 为空** → fail closed：不调用 Matrix、不扫描、不返回任何结果 | `401 {error:"unauthorized"}`（认证开启无会话）；`503 {error:"principal_unavailable"}`（身份不可确定） |
| `roomId` 作用域 | `store.room(roomId)` 存在 + 与 principal 同租户 + `canAccessRoom(principal, room)`（**认证开关两种模式都执行**）；不可区分「不存在/无权」 | `404 {error:"room not found"}`（沿三栏 §8.1） |
| 房间可见性（全局） | Matrix 返回的每条事件：`store.room(event.roomId)` 必须存在；`!canAccessRoom(principal, room)` → 丢弃（**无条件**，不再以 `authEnabled` 为前提）；`store.rooms` 之外/未加入房间的事件一律丢弃 | 静默丢弃（不暴露存在性） |
| 租户隔离 | `canAccessRoom` 内含 `tenantId` 相等（principal 的租户；认证关闭时 = `store.human.tenantId`）；扫描房间集合先按 `canAccessRoom(principal, room)` 过滤 | 丢弃 / 404 |
| 已清空本地记录 | 每房间 `clearedAt = store.roomPref(principalId, room.id)?.clearedAt ?? 0`（键与清空历史端点一致；认证关闭时即 `store.human` 的记录）；要求 `createdAt > clearedAt`（`<=` 丢弃）。Matrix 与 scan 双路径一致；`roomMessagesPage(..., { viewer: principal })` 内部同样按 principal 过滤 | 过滤 |
| Matrix 查询身份 | 始终 `senderContext(principal)` → `clientForUser(principal)`：认证开启时为登录用户自己的 token/client（**不得**回落到 human/其他用户）；认证关闭时 `principal = store.human`，即 human client（与现状一致） | — |
| 管理员 | `admin` 角色**不**自动越权：只能搜自己可访问的房间（`canAccessRoom` 对 admin 同样要求成员）；管理台 Oversight 是独立端点 | 同普通用户 |
| 计数 | `total`/`visible`/`totalExact` 只在完成全部可见性过滤后按 `results` 计算（§5.2）；不使用/不返回 Matrix `count`；清空历史前后不得通过计数暴露已清空消息 | 同过滤 |
| 游标 | `fp` 绑定 principal/租户/查询/筛选；不符 → 400；`rx/bt/sk` 篡改不越权（每页重新过滤）；游标不含任何消息内容 | `400 {error:"invalid_cursor"}` |
| 日志 | 不记录 `q` 原文、不记录结果文本；仅记录耗时/计数/错误码/警告码（现有失败日志 `matrix search failed` 只记 `err.message`，保持） | — |
| 审计 | 搜索是只读 GET，不写审计（现状）；返回结果不包含 raw Matrix event | — |
| 响应净化 | 仅 `messageView` + `room{id,kind,name}` + 新增统计字段；不回显 Matrix 内部游标结构以外的敏感信息 | — |

- **认证关闭实例的兼容说明**：`AGENT_IM_AUTH=0` 时 `/api/search` 既往跳过成员检查（`authEnabled && canAccessRoom(...)`）并忽略 `clearedAt`（`viewerId=null`）；v2 统一按 `principal=store.human` 执行同样的租户/成员/`clearedAt` 硬边界——这是有意的收紧（需求「严格按登录/租户/`canAccessRoom`/已清空本地记录过滤」），与「清空历史」端点既有的 `store.human` 回退一致。若单机实例存在 `store.human` 不在 `memberIds` 中的房间，这些房间的搜索会按设计返回空/404；S0 增加 V7 检查 `store.human` 身份与成员覆盖，缺口交 lead 决定修数据还是记录差异。

### 5.7 编辑与撤回解析

- **本地窗口命中**：`roomMessagesPage` 已在页内把 edit 合并到目标文本、把 redaction 标为 tombstone（`app/server.mjs:2963-2996`）；扫描侧直接跳过 `redacted === true` 的条目、保留编辑后的文本。跨页编辑（目标在上一页、编辑在下一页）在窗口扫描中可能仍显示旧文本 → 已知边界，Matrix 结果作为补充。
- **Matrix 命中**（`normalize` 会把编辑事件归一为 `kind:"edit"`、`text=next.body`、`targetId`；`511-523`）：
  1. `kind === "redaction"` 或 `redacted === true` → 丢弃（不返回 tombstone；搜索不是消息列表）。
  2. `kind === "edit"` → **不作为独立结果**；把 `targetId` 加入待解析集合；用用户 client `getEvent(roomId, targetId)` 取目标（预算内去重、并发 ≤2、超时 500ms），以编辑文本作为候选文本、`id=targetId` 计入结果；若 `getEvent` 失败/预算耗尽 → 丢弃该编辑事件并记 `warnings:["edit_unresolved"]`（不展示 `* 新文本` 形式的编辑事件）。
  3. 原始事件命中（非 edit）：若本地窗口有同一 `room|id` 的扫描版本（已含最新编辑）→ 取扫描版本；否则展示 Matrix 返回的 `messageView` 文本；若该原文已被后续编辑但无法获知，可能显示旧文本——记为已知限制（§5.10 R3），不阻断。
  4. 同一 `targetId` 的多个编辑命中去重为一条（按 `editedAt`/`createdAt` 取最新）。
- **验证要求**：§11.1 V3 实测 Tuwunel `/search` 对编辑/撤回事件的实际返回形态（是否返回 edit 事件、是否返回已撤回事件/旧文本、`unsigned.redacted_because` 是否带出）；据实测固化上述分支的测试夹具。若 Tuwunel 支持 `relations` 查询 `m.replace`（类似 `getThread` 的能力，`matrix-transport.mjs:240-271`），可把「原始事件 → 最新编辑」的解析升级为一次关系查询；不支持则维持上述降级。
- **不可接受的行为（测试阻断项）**：搜索结果出现 `kind:"edit"` 的独立条目、出现 `redacted:true` 条目、已撤回消息的旧文本出现在结果中。

### 5.8 降级、失败模式与可观测性

| 失败模式 | 检测 | 行为 | 响应/用户可见 |
| --- | --- | --- | --- |
| Matrix `/search` 抛错/超时（首页） | catch + deadline | 走本地窗口扫描（`source:"scan"`）；按 `mode:"s"` 游标可分页 | `degraded:true`、`warnings:["matrix_failed"]`；UI 顶部提示「服务端搜索暂不可用，仅显示最近消息」，可重试 |
| Matrix 翻页中途失败（有游标） | catch | 返回已取得的合格结果；不推进 `bs` 到失败页（保留请求游标以便续取；本页已交付则推进 `bt`）；无更多游标则 `hasMore:false` | `warnings:["matrix_failed"]`、`degraded:true` |
| Matrix 预算耗尽（4 次/2s） | 计数/截止 | 返回已有 + `bs` 游标（可续；已交付则带 `bt`/`rx` 排除） | `warnings:["matrix_budget"]`、`degraded:true`；不报错 |
| 本地扫描单房失败 | 每房 catch | 跳过该房，继续其他房 | `warnings:["scan_partial"]` |
| 本地扫描预算耗尽 | 截止时间/页数 | 停止扫描，返回已得 | `warnings:["scan_budget"]`；`scanned` 反映实际 |
| 扫描房间被截断（>50 房） | 房间计数 | 只扫启发式排序前 `SCAN_ROOMS_MAX` 房 | `warnings:["scan_truncated"]` |
| 首页 scan 补充被截断（>20 条或硬上限 100 已满） | 计数 | 只并入最新 20 条（或剩余额度），先保 Matrix | `warnings:["scan_supplement_capped"]`；`scanned` 反映实际扫描 |
| `order_not_recent`（未确认/不遵守 `order_by:"recent"`） | S0 V1 判定 `MATRIX_ORDER_RECENT=false` | Matrix 结果仅首页，不签发 `mode:"m"` 游标；`nextCursor:null`、`hasMore:false` | `warnings:["order_not_recent"]`、`degraded:true`；UI 提示「结果排序不可靠，仅显示当前结果，可缩小时间/筛选范围」；深翻页需求 → §3.5 重估 |
| principal 不可确定（认证关闭但 `store.human` 缺失/无 id） | 入口检查 | fail closed：不调 Matrix、不扫描、不返回结果 | `503 {error:"principal_unavailable"}` |
| 双源都无结果且 Matrix 失败 | `source:"scan"` + 0 条 | 返回 200 空结果 + 警告（仍由前端显示降级/重试，而非 500） | `warnings:["matrix_failed"]`；若扫描也失败 → `warnings:["search_unavailable"]`，`degraded:true` |
| 参数非法 | 校验 | 400 稳定错误码（`invalid_query/invalid_sender/invalid_time_range/invalid_type/invalid_cursor`） | UI 内联提示（如 `invalid_time_range` → 「起始时间不能晚于结束时间」） |
| 超限流/并发 | `FixedWindowLimiter`/`KeyedConcurrencyLimiter` | 429 + `Retry-After` | UI「搜索过于频繁，请稍后重试」 |
| 超长 `q`/游标 | 长度检查 | 400 | 同上 |

- **降级边界说明**：本地窗口扫描经 `roomMessagesPage` 读取 Matrix `/messages`（不是本地落盘副本），因此仅当 `POST /search` 失败而 `/messages` 仍可用时 `scan` 可用；homeserver 整体不可用（两者皆失败）→ `warnings:["search_unavailable"]`，由前端显示错误+重试。
- **可观测性**：`log('[search] ...')` 单行结构化字段：`ms`、`source`、`degraded`、`warnings`、`matrixCalls`、`results`、`scan{rooms,pages,events}`、`userId` 哈希/ID（可选，不含查询词与消息内容）；慢请求阈值日志（如 `ms > 1500`）。不新增审计事件、不改 `/api/audit`。
- **测试注入**：`app/search.mjs` 的预算常量和依赖（时间函数、Matrix 调用器、扫描器）可注入，便于单测覆盖超时/预算/失败分支（参考 `admin-oversight.test.mjs` 的纯函数测试形态）。

### 5.9 覆盖口径：本地与联邦/远端

- 【事实】Matrix 模式以 Tuwunel 为聊天历史真相源；`store.homeserver` 指向本机或共享 hub 的 homeserver（`docs/hub-mode-selection.md`；`edge` 模式 S 共享 hub homeserver、模式 F 自有 homeserver 联邦、`mesh` 本机）。
- 【事实】`sender.client.search` 调用 `POST /search` 于该 homeserver；Matrix 规范中该端点只检索 **本 homeserver 数据库中的事件**，不向远端 homeserver 扇出。
- 【设计】因此本功能对「本地与联邦/远端消息」的承诺是：**本机 homeserver 已持有（本地产生 + 联邦同步/回填）且 principal 依 §5.6 可访问的事件**。远端发送者的消息一旦已被本机 homeserver 接收，即可被 Matrix 搜索与本地窗口扫描检索；**未同步/未回填的远端更早历史不保证可搜**。
- 【设计】不实现跨 homeserver 搜索扇出：无标准协议、会把查询词与访问模式暴露给对端、易被滥用、且对端历史可见性规则不可控；如需跨节点搜索，属于 `R-HUB-01` 的通信层能力，不在本项。
- 【设计】模式 S（共享 hub homeserver）下搜索在共享 homeserver 上执行，其数据库含房间明文（`docs/hub-mode-selection.md` 的机密性提示已声明此让渡），本项不新增数据副本；模式 F/mesh 同口径。
- 空态文案需写明范围：「搜索覆盖当前可访问房间中已同步到本服务的历史消息；更早或未同步的远端历史可能不在结果中」。

### 5.10 已知限制与假设

| # | 限制/假设 | 影响 | 处理 |
| --- | --- | --- | --- |
| R1 | homeserver 的分词/特殊字符/排序行为未知 | 窗口外召回与排序 | §11.1 实测；本地窗口保证字面命中；不达标触发 §3.5 |
| R2 | `total` 恒为下界（`= results.length`），`totalExact` 仅空查询为 `true` | UI 不能显示「共 N 条」 | UI 改为「已显示 N 条」+「加载更多」；`totalExact` 为 false 时不显示总数/不显示服务端原始计数；精确总数属 Phase 2 本地索引（§9） |
| R3 | Matrix 原始事件的旧文本/未解析编辑可能显示旧文本 | 少量编辑过的旧消息展示偏差 | §5.7 解析 edit 条目；本地窗口优先；记入设计限制与 issue-log（实现时） |
| R4 | 全局扫描只覆盖前 50 个可访问房间（启发式排序）与 `pages×100` 事件/房 | 大房间数时近期兜底不完整 | `scan_truncated` 警告；Matrix 仍覆盖；后续可缓存房间 `lastMessageAt` 或引入 Phase 2 索引 |
| R5 | Matrix 游标/搜索索引有延迟 | 刚发送的消息可能暂缺；晚入索引项在后续页被 `bt` 跳过 | 本地窗口 scan 仅在首页补充（≤20 条，`rx` 排除后续重复）；后续页 `bt` 边界保证不重；接受最终一致（§5.5） |
| R6 | 未来 E2EE | homeserver 无法读明文，服务端搜索失效 | 明确不在本项；如立项 E2EE 需客户端侧搜索，另行设计 |
| R7 | 并发编辑/撤回与搜索竞争 | 结果可能短暂过期 | 接受最终一致；跳转后以消息列表为准 |
| R8 | 同一毫秒多条命中的 tie 在 `bt` 边界或补充截断处可能少返 | 极少数 tie 场景结果条数偏少 | 宁可不重、不可重复；可缩小时间范围/增大 `limit`；记入已知限制（T-S-11 显式记录） |
| R9 | `order_not_recent` 时 Matrix 结果仅单页 | 深翻页不可用 | S0 V1 gate 决定；不签发不可证明的游标；若需深翻页 → §3.5 重估（Phase 2 本地索引） |

---

## 6. 前端行为（MVP）

### 6.1 全局 `SearchView`（升级）

**入口与路由**（需求「聊天头部与会话列表提供明显入口」逐项落点）：
- **会话列表入口（S2 本项新增，必需）**：`Sidebar.jsx` 会话列表标题行/顶部工具行常驻「搜索聊天记录」按钮（放大镜图标 + 可见 tooltip/`aria-label="搜索聊天记录"`；桌面与 ≤860px 移动端侧栏抽屉中均可见、不折叠隐藏；键盘 Tab 可达、Enter/Space 触发）→ `openSearch("")` 进入 `#/search`（空态展示搜索框与「最近搜索」，自动聚焦搜索框）。与 `R-UI-01` 的归属见 §4.4：入口归本项 S2，`R-UI-01` 重设计侧栏时必须保留。会话行右键菜单可另加「在会话中查找」→ `#/search?room=<roomId>`（可选、非阻断；若实现需覆盖 T-S-30）。
- 既有入口保留：`#/search?q=`、侧栏/命令栏 `openSearch(q)`（`App.jsx:856-861`）；查询与筛选同步到 hash：`#/search?q=…&room=…&sender=…&from=…&to=…&type=…`（只写非空项；刷新/返回/分享可恢复；hash 不进入 HTTP 请求行）。`MentionsView`/`InboxView` 等既有入口不受影响。
- **聊天头部入口**：三栏会话头「搜索」按钮打开会话内 `RoomSearchPanel`（三栏 S3 提供；本项 S1 保证其 `roomId` 后端契约，§6.2）；S3 未合入前该入口不存在，属三栏排期依赖（§4.4、Q9），不在本项重复实现右侧面板。

**筛选区**（位于搜索栏下方，一行/可折行；全部为现有查询参数的前端映射）：

| 控件 | 选项/行为 | 请求映射 |
| --- | --- | --- |
| 房间 | 下拉：全部可访问房间 + 我的房间（选项来自现有 bootstrap rooms/`api.rooms`；选中后作为 `roomId`）；选中后发送者候选收窄为该房成员 | `roomId` |
| 发送者 | 可搜索下拉（displayName + `@localpart`）：候选 = 选中房间的成员，否则通讯录/已知用户（复用现有 `directory`/房间成员数据）；清空 = 全部；只提交 MXID | `sender` |
| 时间 | 预设：不限 / 今天 / 近 7 天 / 近 30 天 / 自定义（两个 `date` 输入，本地时区）；转 epoch ms（`from` = 起始日 00:00:00.000，`to` = 结束日 23:59:59.999） | `from`、`to` |
| 类型 | 单选 chips/下拉：全部 / 文本 / 任务 / 审批 / 请求 / 附件；预留多选（`type` 逗号） | `type` |
| 深搜（保留） | `limit` 20 ↔ 50；文案改为「每次加载 50 条」；不改协议 | `limit` |
| 清除筛选 | 重置所有筛选（保留 `q`），重新查询 | — |

- 触发：`Enter`/「搜索」按钮提交；已提交状态下修改任意筛选 → 自动重查（300ms debounce，重置 `cursor`）；输入中不逐键请求（与三栏 §7.6 一致）。
- 竞态：新查询/筛选变化/切视图用请求序号 + `AbortController` 丢弃迟到响应；重复提交同一 query+filters 不并发；客户端继续按 `room.id-message.id` 去重。

**结果项**：
- 头像、房间名、发送者显示名、`timeShort` 时间、**类别徽标**（任务/审批/请求/附件；`text` 不显示）、线程徽标（`threadId !== "main"` → 「讨论」）、**上下文片段**（匹配位置附近，`<mark class="search-hit">` 高亮，文本节点渲染，无 `dangerouslySetInnerHTML`）。
- 附件消息片段前缀 `[文件]`/`[图片]` 等（复用现有 `previewLabel` 语义，见三栏 §7.6）；`redacted` 不出现（服务端已过滤）。
- 点击整行 → §6.3 跳转；加载更多 → `api.search(q, {..., cursor: nextCursor})`，追加去重。

**状态与文案**：
- `idle`（无 `q`）：提示 + **最近搜索**（见下）；`loading`：骨架/「搜索中…」（保留输入可编辑）；`success`：`已显示 N 条`（`hasMore` 时「· 还有更多」；`totalExact` 为 true 仅空查询场景，正常搜索不显示「共 N 条」）；`empty`：无结果 + 当前筛选摘要 + 「清除筛选」；`error`：inline error + 重试（保留 query/filters）；`degraded`：结果上方 banner（`warnings` 映射文案，如「服务端搜索暂不可用，仅显示最近消息」；`order_not_recent` → 「结果排序不可靠，仅显示当前结果，可缩小时间/筛选范围」）。
- 计数口径：`totalExact===true` → `已显示 visible 条（共 total 条）`（MVP 仅空查询）；否则 `已显示 visible 条`（不显示 `服务端命中 total 条` 的旧误导文案，也不显示服务端原始计数）。

**搜索历史**（【待确认】Q4）：
- 默认仅浏览器本地：`localStorage["agentim.search.history"]` 存最近 10 条查询词（字符串数组，JSON；读取时校验数组/长度/类型，损坏时忽略并重置）；提交搜索时去重前插；空态显示「最近搜索」chips，点击重搜；提供「清除搜索历史」；`logout` 时清除该键。
- 不上传服务端、不写审计、不跨设备同步；历史项只存 `q`（不存筛选）。若 admin 要求跨设备同步 → 需新增服务端持久化（隐私成本，另行设计）。

**移动端/响应式**：≤860px 筛选折叠为「筛选」按钮（底部 sheet 或展开行）；结果单列；沿用现有 `SearchView` 响应式断点与样式 tokens；不新增主题。

### 6.2 会话内搜索与三栏联动（边界）

- `RoomSearchPanel`（三栏 S3）继续按三栏 §7.6 实现：固定 `roomId=activeRoom.id`，`limit=20`、`pages=5`，调用 `api.search(q,{ roomId, cursor, limit:20 })`；本项保证后端 `roomId` 语义（§5.6）与线程回复扫描（§5.4）一致，S3 的跳转/回填/线程定位复用 §6.3 的共享 helper。
- 筛选器在 MVP 不进 `RoomSearchPanel`；其查询适配层（`api.search` 单一入口）已预留，后续可复用 `SearchView` 的筛选控件与 `lib/search-filters.mjs`（S2 可抽为纯函数模型，供两个消费端共用；不改变面板布局）。
- 三栏 S3 若尚未合入：本项不实现 `RoomSearchPanel`/右侧面板；全局 `SearchView` 的 `roomId` 筛选即提供「会话内查找」的 MVP 可用路径（选中房间）。

### 6.3 跳转定位（复用与共享）

- 复用 `App.openSearchResult(roomId, messageId)`（`App.jsx:1350-1354`：`openRoom` → `setFocusMessageId` → hash `#/room/:id/message/:id`）。
- **同房间**：目标在当前 `messages` → `focusRequest` 滚动 + 高亮（现有 effect）；不在 → 共享 `loadUntilMessage(roomId, messageId, { maxPages: 10 })`（等价三栏 §7.7：循环 `api.messages(roomId,{from,limit:100})` 合并，≤10 页/1000 条，命中即停；推进 `historyNext` 等价「加载更早」）；耗尽/找不到 → 内联提示「消息不在已加载历史中（可能更早、已被撤回或已清空）」。
- **跨房间**：先 `openRoom(roomId)` 再走同一回填/定位；用 `jumpSeq` 取消过期跳转（房间已切走/新跳转则丢弃）；回填期间结果行显示「正在定位…」并禁用重复点击。
- **线程回复**（`message.threadId !== "main"`）：按三栏 §7.6/§7.7——优先打开/激活「讨论」页签并带 `focusMessageId` 定位；根消息找不到 → 面板内提示；若三栏 S3 未合入，使用现有 `ThreadPanel` 等价行为（打开线程并定位）作为兼容路径。
- **目标已撤回/已清空**：跳转后消息不存在/tombstone → 显示提示（不弹全局错误，不清空结果列表）。
- 跳转不写任何状态/审计；hash 深链刷新后由现有 hash 解析恢复（`App.jsx:697-706`，三栏 §2.3）。

---

## 7. 安全与隐私

| 威胁/场景 | 控制 | 验证 |
| --- | --- | --- |
| 越权读（IDOR：改 `roomId` / `sender` / `cursor` 读他人房间） | 每页重新 `canAccessRoom(principal)`（租户+成员）；`roomId` 无效/无权统一 404；游标 `fp` 绑定 principal；Matrix 用 principal 自己的 token | T-S-17、T-S-13 |
| 跨租户泄漏 | `canAccessRoom` 的 `tenantId` 检查（principal 租户）；扫描房间先过滤；`/api/search` 不提供管理员跨租户入口 | T-S-17 |
| 关闭认证（`AGENT_IM_AUTH=0`）绕过成员/租户/`clearedAt` | 唯一匿名 principal = `store.human`；仍执行 `canAccessRoom(principal, room)`、租户与 principal 自己的 `clearedAt`；principal 缺失/无 id → fail closed `503 principal_unavailable`（不调 Matrix/不扫描） | T-S-17、T-S-18、T-S-19（认证关闭子用例） |
| 忽略「清空本地记录」/ 通过计数泄漏已清空消息 | 每房间 `clearedAt`（per principal）在 Matrix 与 scan 双路径过滤，条件统一 `createdAt > clearedAt`；`total` 只在过滤后按 `results.length` 计算，不返回 Matrix `count` | T-S-18 |
| 管理员越权 | admin 同样受 `canAccessRoom` 约束；Oversight 独立 | T-S-17 |
| 游标篡改/跨用户复用 | `fp`（principal+租户+查询+筛选）校验；篡改只影响同用户可见范围读取位置；未知 `v`/超长 400 | T-S-13 |
| 响应/日志泄露查询词或内容 | 日志只记计数/耗时/码；不写审计；错误消息不回显查询词与内部细节 | T-S-20 |
| XSS（`q`/文本/片段注入） | React 文本节点渲染；高亮用 `indexOf` 切片（无正则构造）；禁止 `dangerouslySetInnerHTML`；URL 回显用 `encodeURIComponent` | T-S-22 + 代码审查 |
| 资源耗尽/滥用（大 `limit/pages`、高频查询、扫描多房） | 参数夹取；§4.3 预算/超时；限流 120/min/用户 + 2 并发/用户 → 429 + `Retry-After`；超长 `q` 400 | T-S-21、T-S-28 |
| 搜索历史泄露（共享设备） | 默认仅本地 `localStorage`（最近 10 条 `q`）；可清除；`logout` 清除；不上传 | T-S-25；Q4 |
| URL/hash 携带查询词 | hash 不进入 HTTP 请求行/访问日志；浏览器历史可见属预期；提示文案不含敏感数据 | 设计说明 |
| Token 暴露 | Matrix token 不出服务端；前端只拿 `messageView`/统计字段；不返回 raw event | T-S-20 |
| 附件/媒体安全 | 搜索只返回既有 `messageView` 文本字段；不新增 `/api/media` 语义、不代理/内联附件内容 | 代码审查 |
| 将来越权/审计规避 | 本项不新增写路径/配置/审计面；无 `state.json` 变更 | 代码审查 |

---

## 8. 性能与规模（候选目标，非承诺值）

| 场景 | 候选目标（p95，暖） | 预算保障 |
| --- | --- | --- |
| 会话内搜索（`roomId`，`pages=5`，无筛选） | ≤ 800 ms | Matrix refill ≤4 次/2s；单房扫描 ≤5 页/1.5s |
| 全局搜索（无筛选，`pages=1`，≤50 房） | ≤ 2 s | 扫描并发 4、总预算 1.5s；Matrix 2s |
| 带筛选稀疏查询 | ≤ 2 s（返回部分 + 可续游标可接受） | `MATRIX_UPSTREAM_MAX_CALLS=4` |
| 降级（Matrix 失败） | ≤ 1.8 s | 仅扫描预算 |

- 以上为**需在隔离环境实测的候选值**（`docs/design/` 惯例：候选基线不是承诺；实现前后用隔离脚本/浏览器量测回填）。量测项：`app/search.mjs` 纯函数基准、路由隔离测试（mock Matrix 统计上游调用数）、`scanned` 字段、真实隔离实例的 `/api/search` 延迟（参考现有隔离验证脚本形态）。
- 若实测不达标：先调预算/并发/扫描房间上限并记录；仍不达标 → §3.5 重估。
- 不引入缓存、不引入后台任务、不改写路径；`limit` 默认 50（旧客户端）可能单页较大，文档提示 UI 用 20。

---

## 9. 演进（Phase 2）与迁移成本

- **触发条件**（任一满足 → 评估 `LocalIndexBackend`）：§3.5 的 1–4；或需求新增「全量历史必中 / 精确总数 / 跨节点搜索 / 附件正文」。
- **演进形态（方案 C）**：同一 `GET /api/search` 契约；内部把「候选获取」换成可插拔后端：
  - `matrix`（默认）：本文方案 B；
  - `local`：控制面派生索引（SQLite FTS5 trigram 或等价），仅索引被选择回填的房间/近期窗口；查询时 `canAccessRoom`/`clearedAt`/撤回编辑过滤仍在应用层；
  - `hybrid`：本地索引与 Matrix 回源合并（同一套去重/游标语义）。
  - 开关：`AGENT_IM_SEARCH_BACKEND=matrix|local|hybrid`，默认 `matrix`，关闭即零行为变化。
- **迁移成本**：无数据迁移（索引可重建、可丢弃；丢弃即回落 `matrix`）；回填是独立后台任务（限速、断点、可暂停）；打包需评估原生依赖（避免破坏 server bundle/安装器）。
- **不可逆点**：一旦引入索引库，需定义 schema/版本/清理/备份与加密策略；在批准前不落地。
- **永远不做（除非协议层变化）**：跨 homeserver 搜索扇出；管理员跨租户搜索；把查询词写入审计/遥测。

---

## 10. 实现拆分与测试计划（建议，供 @rsi-lead 拆任务）

| 切片 | 内容 | 文件（预计） | 退出门槛 |
| --- | --- | --- | --- |
| **S0 隔离实测（gate）** | 执行 §11.1 V1–V7，产出实测记录（`docs/design/search-spike-notes.md` 或 PR 描述；不写实现代码） | 无产品代码改动（只读/隔离实例） | V1/V2/V3/V6 结果明确；V1 明确 `MATRIX_ORDER_RECENT`（false → Matrix 单页降级）；V7 核对认证关闭实例的 `store.human` 成员覆盖；决定参数/降级开关/是否触发 §3.5 |
| **S1 后端** | `app/search.mjs` 纯函数 + `/api/search` handler 扩展 + `transport.search` 选项 + principal/权限/`clearedAt` + 游标 `bs/rx/bt/sk` + 计数下界 + 限流/预算/降级 + 测试 | `app/search.mjs`（新）、`app/server.mjs`、`engine/src/matrix-transport.mjs`、`app/test/search*.test.mjs`、`engine/test/matrix-transport.test.mjs` | 纯函数单测 + 路由隔离测试（principal/权限/过滤/分页不重/计数/降级/编辑撤回/游标/限流）全绿；T-S-11/16/17/18/19 覆盖；旧测试不回归；无产品 UI 依赖 |
| **S2 前端全局搜索** | `api.search` 透传、**会话列表明显入口**（`Sidebar.jsx`；归属见 §4.4）、筛选控件、片段/高亮（抽 `web/src/lib/highlight.js`）、URL 同步、搜索历史、降级/空/错态、移动端 | `web/src/api.js`、`web/src/components/SearchView.jsx`、`web/src/components/Sidebar.jsx`、`web/src/lib/highlight.js`、`web/src/styles.css`（按需）、`scripts/browser-functional.mjs`（扩展） | T-S-22/25/26/27/30 通过；`npm --prefix web run build` 通过 |
| **S3 跳转与线程（与三栏协调）** | `loadUntilMessage` 共享 helper、跨房跳转、线程回复定位、不可达提示 | `web/src/App.jsx`、`web/src/components/ChatView.jsx`（如需）、`web/src/components/SearchView.jsx` | T-S-23/24 通过；三栏 §8.1/T-TP-19..22 不回归 |
| 文档/收口 | 实现 PR 同步更新 `docs/requirements.md` §14 / `docs/issue-log.md`（中英双语，由实现/lead 完成）；本设计稿合入 `docs/design/search.md` | — | 脱敏检查 `node scripts/check-public-redaction.mjs --base origin/main` 通过 |

- 每个切片独立分支（`feat/search-s1` 等，按任务命名）、独立 PR、独立验收；开发者不自证完成；独立复核对照本设计与 `requirements.md`。
- 验证命令（在各自 worktree）：`npm test`、`npm run check`、`npm --prefix web run build`、`npm --prefix engine test`（合称 `npm run verify`）、`node scripts/check-public-redaction.mjs --base origin/main`。
- 与三栏 S3 的协调：见 §4.4（`api.js` 签名一次改到位；`loadUntilMessage`/`highlight` 单一实现；先后顺序由 lead 排期）。

---

## 11. 验收标准

### 11.1 实现前实测清单（S0 gate）【待验证】

| # | 验证项 | 方法（隔离实例） | 通过/记录标准 |
| --- | --- | --- | --- |
| V1 | Tuwunel `/search` 能力 | 用测试用户 token 调 `POST /search`：`filter.rooms`、`filter.senders`、`order_by:"recent"`、`limit`、`next_batch` | 记录各项是否生效/被忽略；**明确判定 `MATRIX_ORDER_RECENT`**：仅当返回按时间倒序且 `next_batch` 可稳定续翻时置真；否则 `order_not_recent` 生效（Matrix 结果单页、不签发 `mode:"m"` 游标），并评估 §3.5 |
| V2 | 中文/大小写/特殊字符 | 构造消息（中文词、单字、英文大小写、emoji、`+ - " ( ) @ # : / * ?`）逐项搜索 | 记录命中/漏检；确定本地窗口兜底范围与空态文案；不达标评估 §3.5 |
| V3 | 编辑/撤回返回形态 | 编辑消息后再搜旧文本/新文本；撤回后搜原文 | 记录 edit 事件/原事件/撤回事件是否返回、文本是否旧；固化 §5.7 分支与测试夹具 |
| V4 | 联邦房间覆盖 | 联邦房间内远端用户消息（已同步/未回填）分别搜索 | 记录本机 `/search` 覆盖情况；确认 §5.9 口径表述 |
| V5 | 延迟与负载 | 单房/全局（多房）搜索、`pages=1/5`、并发 5 的耗时与错误 | 记录 p50/p95；用于校准 §4.3 常量/§8 候选目标 |
| V6 | 线程回复 | 线程回复消息能否被 `/search` 命中并返回/归一化（`threadId`） | 记录结果；确认扫描侧收集 `threadMessages` 的必要性 |
| V7 | 认证关闭实例的 principal 覆盖 | `AGENT_IM_AUTH=0` 的隔离实例：检查 `store.human` 存在且 `store.human.matrixId ?? store.human.id` 出现在目标房间 `memberIds`；对照 `/api/search` 与 `POST /api/rooms/:id/clear` 使用的 viewer 键 | `store.human` 缺失/无 id → `/api/search` 返回 `503 principal_unavailable`；成员覆盖不足的房间按设计搜不到，记录并交 lead 决定修数据/文档；两处 `clearedAt` 键一致 |

### 11.2 用例表（实现后验收；编号供 PR/复核引用）

**契约与兼容**

| ID | 用例 | 期望 |
| --- | --- | --- |
| T-S-01 | 不带新参数调用 `/api/search?q=…` | 结果/过滤与现有一致；既有编辑文本可搜测试通过；响应含新字段且不影响旧字段 |
| T-S-02 | `roomId` 语义（沿三栏 §8.1） | 合法 → 仅该房；不存在/跨租户/非成员 → 404 `room not found`；空 `q` + 合法 `roomId` → 空结果集；非法 `roomId` + 空 `q` → 404 优先 |
| T-S-03 | 参数校验 | `sender` 格式非法 → 400 `invalid_sender`；`from/to` 非整数、负数、`from>to` → 400 `invalid_time_range`；未知 `type` → 400 `invalid_type`；`q` 超长 → 400 `invalid_query`；`cursor` 非法/超长 → 400 `invalid_cursor`；未知 `sender` 合法格式 → 200 空结果 |
| T-S-04 | 响应加字段 | `totalExact/degraded/warnings/filters/scanned/results[].category` 存在且类型稳定；旧客户端忽略；`hasMore === Boolean(nextCursor)` |

**过滤与匹配**

| ID | 用例 | 期望 |
| --- | --- | --- |
| T-S-05 | `sender` 精确过滤 | 仅返回该 MXID 的消息；与 `roomId`/时间/类型组合为 AND |
| T-S-06 | `from/to` 闭区间 | 等于边界值的消息包含；区间外排除；与 `clearedAt` 叠加仍按较大下界过滤 |
| T-S-07 | 类型归类（夹具） | `m.file`/`url` 非空 → attachment（即使带 intent/taskId）；`tool_request`/`room_request` → request；`ask_human`/`proposal`/`options` → approval；`taskId`/`intent:"task"` → task；其余 → text；`type` 过滤与 `results[].category` 一致；多值 OR |
| T-S-08 | 组合筛选 | 房间+发送者+时间+类型同时生效；每维度缺省为不限 |
| T-S-09 | 本地窗口字面保证 | 中文词/单字、英文大小写变体、特殊字符（`+ - " ( ) @ # : / * ?`）与 emoji 在窗口内命中；`q` 回显保持原样 |
| T-S-10 | 线程回复 | 全局与 `roomId` 搜索均能命中线程回复且 `message.threadId !== "main"`；本地扫描覆盖 `messages + threadMessages`（Matrix 不可用时仍能命中窗口内线程回复） |

**分页、合并、编辑撤回**

| ID | 用例 | 期望 |
| --- | --- | --- |
| T-S-11 | 分页不重不漏（含 `order_not_recent`、索引滞后、跨页 reload） | ① `recent` 夹具（≥150 条、含窗口内 scan 命中）：逐页跟随 `nextCursor`，首页 = Matrix + ≤20 scan 补充，后续页只含 Matrix 且排除 `rx`/`(createdAt,id) >= bt`；累计 `room|id` 无重复、Matrix 合格项不丢、`limit` 生效（首页 ≤ `min(limit+20,100)`）。② **索引滞后**：页 1 后 mock 在 Matrix 流插入更晚/更早/重复命中（含首页 scan 项）再取页 2 → 无重复；晚入的更晚项被忽略（记录为已知边界）。③ **`order_not_recent`**：mock 忽略 `order_by` 按 rank 返回 → `warnings` 含 `order_not_recent`、`degraded:true`、`nextCursor:null`、`hasMore:false`、单页内 `room|id` 无重复。④ **跨页 reload**：用页 1 的游标在新请求上下文（模拟进程重启/刷新）取页 2 → 与页 1 的 `room|id` 不相交 |
| T-S-12 | 稀疏过滤 refill | mock 中前 2 页 Matrix 原始结果多为不匹配；预算内继续取至 `limit`；预算耗尽时返回已有 + 可续游标（不丢合格项）；`warnings` 含 `matrix_budget` |
| T-S-13 | 游标指纹 | 换 `q`/筛选/另一用户复用旧游标 → 400 `invalid_cursor`；篡改 `bs/sk` 不产生越权结果（400 或安全位置偏移）；旧式 raw Matrix 游标兼容（`warnings` 含 `legacy_cursor`） |
| T-S-14 | 编辑/撤回 | 撤回消息不出现；编辑后新文本可搜；`kind:"edit"` 不作为独立条目、不展示 `* ` 前缀文本；`getEvent` 失败时丢弃并 `warnings:["edit_unresolved"]`；旧文本不展示（除非按 §5.7 降级的原始事件限制被测试显式记录） |
| T-S-15 | 降级 scan-only | Matrix 抛错 → `source:"scan"`、`degraded:true`、`warnings` 含 `matrix_failed`；`mode:"s"` 游标可翻页；双源失败且无结果 → 200 + `search_unavailable` |
| T-S-16 | 排序与计数 | 每页 `createdAt` 倒序、`id` 倒序 tiebreak；**任何查询（含带 `roomId`、Matrix 返回大于可见数的 `count`）`total === results.length === visible`、`totalExact:false`**；仅空 `q` 短路 `total:0,totalExact:true`；响应不出现 Matrix 原始 `count` |

**权限、隐私与限流**

| ID | 用例 | 期望 |
| --- | --- | --- |
| T-S-17 | 权限过滤（认证开/关） | 认证开启：Matrix mock 返回非成员房间/跨租户事件 → 结果中不出现；`roomId` 越权/跨租户 → 404；admin 访问非成员房间同样 404/不返回。**认证关闭（`authEnabled=false`）**：`principal=store.human`，非成员/跨租户房间事件不返回、`roomId` → 404；扫描也不遍历非成员房间 |
| T-S-18 | `clearedAt` 与计数不泄漏 | viewer 清空房间历史后，`createdAt <= clearedAt` 的消息在 Matrix 与 scan 路径均不出现；**清空前后同一查询的 `total`/`visible`/`totalExact` 不得计入已清空消息（Matrix mock 返回含已清空消息的 raw `count` 时，`total` 仍等于 `results.length`、不透出 raw count）**；其他 viewer 不受影响；**认证关闭时使用 `store.human` 的 `clearedAt`**（同一断言） |
| T-S-19 | 认证与 principal | `authEnabled` 下无会话 → 401；`authEnabled=false` 且 principal 不可用（无 `store.human`/无 id）→ `503 {error:"principal_unavailable"}`；两种失败均未调用 Matrix/扫描、无结果返回（fail closed） |
| T-S-20 | 日志/审计/响应净化 | 捕获日志无 `q` 原文、无消息文本；无审计写入；响应无 Matrix raw event/token/内部路径 |
| T-S-21 | 限流与并发 | 超过每分钟限额 → 429 + `Retry-After`；单用户并发超限 → 429；未超限请求不受影响 |

**前端 E2E（`scripts/browser-functional.mjs` 扩展或等价脚本）**

| ID | 用例 | 期望 |
| --- | --- | --- |
| T-S-22 | 全局搜索筛选 | 选择房间/发送者/时间/类型后结果随之变化；空态带筛选摘要与「清除筛选」；URL hash 刷新后恢复 query+筛选；无 XSS（输入 `<img onerror>` 类文本按字面显示） |
| T-S-23 | 跨房跳转定位 | 点击结果 → 切换房间、回填并高亮目标；目标不在 ≤10 页/1000 条内 → 内联提示；目标已撤回/已清空 → 提示（不崩溃） |
| T-S-24 | 线程回复跳转 | 线程回复结果 → 打开讨论/线程视图并定位回复；根消息缺失 → 提示 |
| T-S-25 | 搜索历史 | 提交后出现在「最近搜索」；点击重搜；上限 10；「清除」后清空；`logout` 后清空；不产生网络上传（localStorage 检查） |
| T-S-26 | 移动端 | 390px 宽：筛选可展开/收起、结果单列、加载更多可用、无横向溢出 |
| T-S-27 | 降级展示 | 模拟 Matrix 失败：出现降级 banner，结果仅窗口内，可重试；重试成功后 banner 消失 |
| T-S-28 | 性能/预算量测 | 隔离实例记录 `roomId`/全局/带筛选的 p50/p95、`scanned`、上游调用次数；写入 PR 报告（实测值 + 是否达候选目标/调整） |
| T-S-29 | 三栏 S3 回归（若已合入） | 三栏 §8.1 与 T-TP-19..22 在本次改动后仍通过；`RoomSearchPanel` 的 `api.search` 调用兼容 |
| T-S-30 | 明显入口可达（会话列表 + 全局/命令栏；会话头随三栏 S3） | 浏览器：桌面与 390px 视口下，会话列表顶部搜索入口可见、可键盘聚焦（`aria-label="搜索聊天记录"`）、点击进入 `#/search` 且搜索框可聚焦；既有命令栏入口仍可用；三栏 S3 合入后会话头「搜索」按钮可打开会话内 `RoomSearchPanel`（未合入时由 T-S-29 回归补验）；`R-UI-01` 若改写侧栏，同步更新选择器并保持本用例通过 |

### 11.3 复核所需证据（供 @rsi-reviewer）

- 分支固定 SHA + diff（仅预期文件）；`npm run verify` 输出摘要（测试数量/退出码）；新增/修改用例逐条对应上表 ID；脱敏检查输出；隔离量测记录（T-S-28）；S0 实测记录（V1–V7）。
- 分页/计数/权限专项证据：T-S-11 的四类夹具（`recent`、索引滞后、`order_not_recent`、跨页 reload）、T-S-16（raw `count` 不采用）、T-S-18（清空前后 results 与 total、raw `count` mock）、T-S-17/18/19（认证关闭 principal）的测试日志。
- 不采信口头「已完成」；不以 dev 的解释替代 `requirements.md` 与本设计。

---

## 12. 风险登记（pre-mortem）

| 类型 | 风险 | 依据/信号 | 对策 / owner |
| --- | --- | --- | --- |
| Tiger（阻断级） | Tuwunel `/search` 的 `order_by:"recent"` 或 `filter.rooms/senders` 不支持/行为异常，导致排序/稀疏分页不成立 | 未实测【待验证】 | S0 先测（V1）；不支持时按 §5.5 降级：Matrix 结果仅单页、不签发 `mode:"m"` 游标（`order_not_recent`）或调预算；仍不达标 → §3.5 重估。owner：coder/lead |
| Tiger（阻断级） | 中文/特殊字符在窗口外召回差，用户仍「搜不到」 | V2 结果未知 | 本地窗口保证 + 实测决定窗口/预算；不达标评估 Phase 2 本地索引。owner：designer/lead |
| Tiger（高） | 编辑/撤回解析不完整，返回旧文本/编辑事件 | V3 结果未知；现状按页解析 | §5.7 分支 + 测试 T-S-14 + 实测固化；`getEvent` 预算/失败降级明确。owner：coder |
| Tiger（高） | 权限后过滤漏一条（Matrix 返回非成员房间），或认证关闭路径绕过成员/`clearedAt`/计数泄漏 | 回归风险 | 唯一 `principal`（认证关闭 = `store.human`）+ 无条件 `canAccessRoom`/`clearedAt`；纯函数过滤 + T-S-17/18/19 隔离测试（含认证关闭与 raw `count` mock）；权限过滤在合并/截断/计数之前。owner：coder/reviewer |
| Tiger（中） | `R-UI-01` 侧栏重设计移除/弱化会话列表搜索入口，或三栏 S3 排期滞后导致会话头入口缺失 | 需求明确要求两处明显入口 | §4.4 归属契约（入口归 S2；`R-UI-01` 必须保留）+ T-S-30 回归 + S3 依赖在 Q9 排期确认。owner：designer/lead |
| Paper Tiger（不做） | 「跨 homeserver 联邦全量搜索」 | 无标准协议、隐私/滥用风险、对端不可控 | 明确非目标（§1.2、§5.9）；口径写进空态文案；若强需求由 lead/admin 另立 `R-HUB-01` 议题 |
| Paper Tiger（低） | 深搜（limit=50）比 20 慢 | 仅结果条数变化，Matrix 调用次数不变 | 保留开关；实测 V5 观察；必要时文案提示 |
| Elephant（需正视） | 将来 E2EE 使服务端搜索失效 | 无 E2EE 现状（architecture §9），但可能演进 | 记录边界（§5.10 R6）；如立项 E2EE，搜索需客户端方案，另立设计 |
| Elephant（需正视） | Lite/去中心化模式用户仍无完整搜索，体验分裂 | `legacy-api.mjs:836-870` 仅内存 substring | Q5 明确是否纳入；不纳入则在需求/文档标注差异，避免「全局搜索已补全」被误解 |
| Elephant（需正视） | 查询词隐私（URL/浏览器历史/本地搜索历史） | 共享设备/截图场景 | 历史仅本地+可清除+登出清除；不上传/不审计；提示文案不含查询词；Q4 确认 |

---

## 13. 待确认（交 @rsi-lead 汇总 @admin）

| # | 问题 | 建议默认 | 影响/备注 |
| --- | --- | --- | --- |
| Q1 | 是否确认 `R-SEARCH-01` 升 P1 并排期（S0→S1→S2→S3） | 是；先 S0 实测再定 S1 细节 | 排期与资源 |
| Q2 | 类型 5 类映射与优先级（§5.3）：`attachment > request > approval > task > text`；是否把 `status/automation/system_notice` 独立为「系统」类 | 按 §5.3 五类，不新增系统类 | 前后端 `category` 口径（非阻断：按建议默认，S0/S1 启动时冻结进测试约定） |
| Q3 | 【**S1 冻结前必须确认**】「覆盖本地与联邦/远端」口径：接受「本机 homeserver 已同步/已回填且 principal 可访问的联邦消息；不做跨 homeserver 扇出」 | 接受（§5.9） | 改变 MVP 验收边界与空态文案；@admin 确认前不冻结 S1 验收 |
| Q4 | 搜索历史：仅浏览器本地（推荐）还是不保存/或服务端同步 | 仅本地（last 10，可清除，登出清） | 隐私与是否新增持久化（非阻断：按建议默认，冻结进测试约定） |
| Q5 | 【**S1 冻结前必须确认**】Lite/去中心化模式是否纳入本项 | 不纳入 MVP，另立需求或标注差异 | 改变 MVP 验收边界；`legacy-api.mjs` 不改；@admin 确认前不冻结 S1 验收 |
| Q6 | 发送者筛选数据源：MVP 用房间成员/通讯录下拉（MXID 精确），不做自由文本模糊 | 按建议 | UI 复杂度（非阻断：按建议默认，冻结进测试约定） |
| Q7 | 【**S1 冻结前必须确认**】中文/特殊字符承诺：接受「本地窗口字面保证 + 窗口外以 Tuwunel 实测为准」；若要求窗口外必中 → 触发 Phase 2 本地索引 | 接受前者 | 改变 MVP 验收边界；若选后者，范围/成本显著上升；@admin 确认前不冻结 S1 验收 |
| Q8 | 是否引入搜索限流（建议 120 次/分钟/用户、2 并发/用户，`AGENT_IM_SEARCH_RATE_LIMIT` 可配） | 引入 | 读接口首次限流；需 UI 处理 429（非阻断：按建议默认，冻结进测试约定） |
| Q9 | 与三栏 S3 的实现顺序/文件协调（`api.js` 一次改到位；`loadUntilMessage`/`highlight` 共享） | S3 先或 S1 先均可，按 lead 排期 | 避免重复实现/冲突；由 @rsi-lead 落实协调（会话头入口依赖 S3） |
| Q10 | 本设计稿合入 `docs/design/search.md` 后，由 lead 更新 `requirements.md` §14 状态与 `issue-log.md`（中英双语） | 是（设计 PR 本身仅新增文档，沿既有惯例） | 文档流程；由 @rsi-lead 落实收口 |

- **确认节奏（回应评审意见）**：**Q3 / Q5 / Q7 改变 MVP 验收边界，必须在 S1 启动（冻结 S1 范围）前由 @admin 确认**；Q2 / Q4 / Q6 / Q8 按「建议默认」在 S0/S1 启动时写入测试约定并冻结（如需变更走需求变更）；Q1 为排期决定；Q9 / Q10 由 @rsi-lead 协调与文档收口。

---

## 14. 参考索引

- 需求：`docs/requirements.md` §7（2026-12-22 行 162）、§14 `R-SEARCH-01`（行 337）、§8 `R-UI-THREEPANE-01`（行 191/348）。
- 三栏设计：`docs/design/three-pane.md` v1.2（分支 `docs/three-pane-design` @ `7935053`；§2.3、§5.1、§7.6、§7.7、§7.9、§8.1）。
- 源码：`app/server.mjs`（`/api/search` 14758–14833、`senderContext` 1331–1339、`clientForUser` 1152–1167、`roomMessagesPage` 2953–3027、`messageView` 3058–3091、auth gate 11591–11594、写限流 15878–15892）；`app/search.mjs`（新）；`engine/src/matrix-transport.mjs`（`search` 213–238、`#normalize` 455–602）；`app/visibility.mjs`（`canAccessRoom` 72–79）；`app/admin-oversight.mjs`（`clearedAtFor` 55–60）；`app/store.mjs`（`roomPref`/`clearedAt` 584–607）；`app/rate-limit.mjs`（4–45）；`app/decentralized/legacy-api.mjs`（836–870）；`web/src/components/SearchView.jsx`（9–104）；`web/src/api.js`（445–448）；`web/src/App.jsx`（856–861、1350–1354、2062–2075）。
- 测试：`app/test/chat-room-dm-functional.test.mjs:662-670`；`app/test/admin-oversight.test.mjs`（纯函数测试形态）；`engine/test/matrix-transport.test.mjs:237-250`（搜索 mock）。
- 文档：`docs/architecture.md` §9–§10、`docs/hub-mode-selection.md`、`docs/protocol.md` §3、`docs/matrix-vs-lite.md`。

---

## 变更记录

- v1（2026-12-22）：初稿（方案对比、`/api/search` 契约、分页/游标、权限/降级、前端行为、验收用例、待确认 Q1–Q10）。
- v2（2026-12-22）：回应 rsi-reviewer 对 `8f15891` 的 4 项 CHANGES：① §5.5 分页重定义（首页 scan 补充 ≤20 + 游标 `rx`/`bt` + 后续页仅 Matrix；`order_not_recent` 单页不翻页；I1/T-S-11 覆盖索引滞后、`order_not_recent`、跨页 reload）；② §5.2/§5.6/§5.10 删除 Matrix `count` 例外：`total` 恒为下界、`totalExact` 仅空查询为 true（T-S-16、T-S-18 计数断言）；③ §5.6/§7 唯一 `principal`（认证关闭 = `store.human`）并照常执行租户/成员/`clearedAt`，身份不可确定 → `503 principal_unavailable` fail closed（T-S-17/18/19、S0 V7）；④ §1.1 G9/§4.4/§6.1/§10 S2 补齐会话列表明显入口与 `R-UI-01` 归属（T-S-30）；§13 明确 Q3/Q5/Q7 为 S1 冻结前阻断项。
