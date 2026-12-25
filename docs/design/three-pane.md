# 会话三栏布局与右侧面板（R-UI-THREEPANE-01）设计稿

- 状态：**设计评审稿 v1.1（2026-12-22，评审 CHANGES 修订）**；**实现状态（2026-12-22 同步）**：设计已合入 main（PR #51 @ `0b5e283`），S1 面板宿主/讨论与活动迁移/拖拽折叠/响应式/快捷键（PR #61 @ `e29d7aa`）、S3 会话内搜索面板与跳转（PR #73 @ `37f1bdc`）、S2 消息详情与文件预览（PR #75 @ `05212ad`）均已实现并合入 main，R-UI-THREEPANE-01 完成（五类内容完整：会话内搜索结果次级「详情」快照入口、搜索面板内跳转提示/根消息缺失提示已补齐，测试通过）。
- 角色与任务：architect（@rsi-designer）；任务 `task-mxy8lcds-70066e`；需求/评审 @rsi-lead；独立复核 @rsi-reviewer；拍板 @admin。
- 基线：以评审时最新 `origin/main` 为准（2026-12-22 12:45 领航播报 `main` = `ed6c5be`）；设计分支 `docs/three-pane-design`，**仅新增本文件**（一份设计稿一个 PR）。
- 依据：`docs/requirements.md` §8 `R-UI-THREEPANE-01`（会话界面三栏布局：右侧面板扩展设计）、§14 排期总表、§4.8 界面与交互、§7 界面信息架构路线；`docs/design/ui-redesign-v0.md`（默认风格 S1「经典 IM 优先」、§7 旧入口对照、§9.19 阶段 3 决定）；以及 §2 列出的源码事实。
- 标记约定：`【事实】`＝当前仓库可核验（附文件/行号）；`【设计】`＝本文取舍；`【待确认】`＝需 @rsi-lead / @admin 拍板（汇总 §12）。
- 术语：
  - **右侧面板（right panel）**：会话视图（chat view）第三栏的停靠区域，承载可切换的内容页签。
  - **面板宿主（RightPanel host）**：唯一渲染面板外框、页签条、分隔拖拽条与响应式行为的组件。
  - **内容页签（tab）**：面板内的一种内容实例（讨论 / 活动 / 消息详情 / 文件预览 / 会话内搜索）；每种内容每房间单实例。
  - **停靠（docked）/ 覆盖（overlay）/ 全屏抽屉（sheet）**：面板在宽屏 / 中屏 / 移动端的三种呈现模式。

---

## 0. 结论先行

1. **三栏 = 现有侧栏 + 主聊天区 + 统一右侧面板**：宽屏（≥1120px）并排停靠；右侧面板宽 **320–560px、默认 380px**、可拖拽、可折叠；主聊天区保持最小可用宽度（≥380px）。面板只在会话视图（`view === "chat"` 且有 `activeRoom`）出现，其他视图与移动端主导航结构不变（§4）。
2. **推荐方案 A「单一右面板宿主 + 内容页签注册」**：`App` 持有按房间的 `rightPanel` 状态，`RightPanel` 只负责外框/页签/拖拽/响应式，五类内容以纯组件挂入；否决 B「继续把 ThreadPanel 改成多分支抽屉容器」和 C「浮动 overlay / 多面板并排」（§3）。
3. **右面板是会话视图唯一的右侧停靠区**：现有 `ThreadPanel` 迁入为「讨论」页签；现有浮层 `agent-activity-panel` 迁入为「活动」页签，不再有第二个右侧浮层与层次冲突（§4.4、§7.2–7.3）。
4. **MVP 五类内容**：讨论（线程）、活动、消息详情、文件预览、会话内搜索；**每种每房间单实例**（再次打开同类型只更新 payload 并激活），页签条仅在 ≥2 个内容时出现；打开、切换、关闭、折叠语义见 §6–§7。
5. **入口不删旧路径、只加新入口**：会话头新增「搜索」与「面板」图标按钮；消息右键菜单（及行内 hover「详情」）新增「查看详情」；`m.file` 文件卡片对可预览类型改为点击打开「文件预览」并保留独立「下载」；「讨论」「活动」沿用现有入口并改为打开右面板页签；不改变消息点击/选择/复制、图片 lightbox、音视频内联（§7）。
6. **响应式**：≥1120px 停靠并排（拖拽范围 320–`effectiveMax`，`effectiveMax` 随视口收紧：1120px 视口为 406px，≥1274px 才到 560px）；861–1119px 右覆盖抽屉（宽 `min(420px, 100%)`，不挤压聊天，从搜索结果/定位跳转时先折叠面板再高亮）；≤860px 全屏 sheet（覆盖聊天区、隐藏底栏、头带「返回会话」与「×」、焦点陷阱；复用现有移动抽屉的焦点/归还模式）；`×` 在三种模式下统一为关闭当前页签，「折叠/返回会话」才保留状态（§4.1–4.4、§7.10）。
7. **状态持久化**：仅宽度写入 `localStorage`（`agentim.rightPanel.width`，全局用户偏好，校验失败回落 380）；页签集合、激活项、搜索词、预览文件、消息快照**只在内存中按房间保存**，切房/刷新即清空（避免敏感内容落盘与跨房间串数据）（§6.3）。
8. **会话内搜索契约**：扩展 `GET /api/search` 支持可选 `roomId`（服务端强制同房间 + 成员/租户校验 + `clearedAt` 过滤 + 去重排序，响应形状不变、向后兼容；本地回退扫描同时覆盖主时间线与线程回复，§8.1）；结果点击跳转主聊天区并高亮，目标不在已加载窗口时**有界回填（≤10 页 / 1000 条）**后定位，失败/撤回/超限给明确提示；命中线程回复时打开「讨论」页签定位（§7.6、§7.7、§8.1）。与 `R-SEARCH-01` 的边界：本面板是搜索能力的一个消费端，MVP 只加 `roomId` 作用域，不建索引、不做筛选器；`R-SEARCH-01` 落地的筛选/跨会话能力由同一 `RoomSearchPanel` 复用（§7.9）。
9. **文件预览只针对 `m.file` 文档**：文本类（≤512 KiB）经 `/api/media` 拉取后以 `<pre>` 文本节点展示；PDF 用 iframe 指向 `/api/media?uri=...`（加下载/新标签兜底）；**HTML/SVG 永不内联**（仅下载）；其他二进制/超大给元数据卡 + 下载。不新增服务端端点、不改 `/api/media` 安全头、不写审计/状态；文本与 URL 不落盘（§7.5、§8.2、§8.3）。
10. **消息详情**：基于已加载消息 + 传入快照，显示发送者/时间/正文/附件/回复引用/线程/任务卡/已读明细/回应，操作复用现有「回复/定位/讨论/查看过程/复制链接」；「查看过程」仍用现有 `TurnTraceModal`；不在已加载窗口的消息用快照模式 + 「加载并定位」升级；不新增按 id 拉取端点（P1 候选）（§7.4）。
11. **焦点与键盘**：打开搜索聚焦输入，打开其他内容聚焦面板标题；关闭页签/面板按规则归还焦点（触发点或会话头「面板」按钮）；拖拽条为可聚焦 `separator`（←/→ ±16px、Shift ±48px、Home=320、End=当前 `effectiveMax`、双击重置 380；仅 docked 渲染）；快捷键 `Ctrl/Cmd+Shift+F`（会话内搜索）与 `Ctrl/Cmd+Shift+\`（有页签时折叠/展开），有 modal/lightbox/命令栏时不触发；Esc 在面板内按「先清空/退出输入态、再关闭」处理（§7.11）。
12. **拆分与风险**：三片串行交付（同一批文件：`App.jsx`/`ChatView.jsx`/`styles.css`）：**S1** 宿主 + 讨论/活动迁移 + 拖拽折叠/持久化 + 响应式 + 焦点键盘（无新 API）；**S2** 消息详情 + 文件预览；**S3** 会话内搜索 + 跳转回填 + `/api/search?roomId`。S1 是纯重构迁移（既有 `browser-functional` 全量回归），S2 无服务端变更，S3 含一个向后兼容的服务端参数扩展；每片独立 PR、独立验收、可独立回退，不做数据迁移（§11）。

---

## 1. 目标、需求拆解与非目标

### 1.1 目标

- 把会话视图从「侧栏 + 聊天」两块扩展为「侧栏 + 聊天 + 可折叠右侧面板」三块，同时**不挤压/破坏现有聊天核心能力**（消息、线程、决策托盘、输入框/草稿、附件、lightbox、音视频、消息菜单）。
- 右侧面板承载：**文档内容/预览**、**消息/房间/任务等详情**（MVP 先做消息详情 + 任务卡链接）、**会话内聊天记录搜索与历史结果**；并提供可持续扩展的内容注册机制（后续可加任务详情、房间信息等，不重写外框）。
- 明确与现有**线程**、**活动面板**、**`R-UI-01` 信息架构重设计**、**`R-SEARCH-01` 搜索补全**的边界与联动。
- 提供可验收的交互规格：布局线框、组件拆分、状态与交互、响应式、空/加载/错误态、焦点与键盘、验收用例、开放问题与 MVP 拆分。

### 1.2 需求拆解与设计落点

| # | 来源/口径（`docs/requirements.md` §8 `R-UI-THREEPANE-01`、§14） | 设计落点 |
| --- | --- | --- |
| R1 | 与现有侧边栏/聊天区/线程/活动面板的布局与层次 | 三栏网格 + 断点；线程/活动迁入为页签；层次/z-index 表（§4、§7.2–7.3） |
| R2 | 右侧面板的内容类型与切换方式 | 五类内容 + 每类单实例 + 页签条（≥2 时）+ 触发入口表（§5、§7.1） |
| R3 | 默认宽度、可拖拽/折叠 | 320–560px、默认 380px、6px `separator` 拖拽（指针 + 键盘）、折叠/展开语义（§4.5、§6、§7.11） |
| R4 | 状态持久化 | 宽度 → `localStorage`（全局）；页签/内容/开合 → 按房间内存；切房/刷新清空（§6.3） |
| R5 | 快捷键与焦点管理 | 两个全局快捷键 + 面板内 Esc 规则 + 焦点进入/归还/Tab 陷阱（§7.11） |
| R6 | 空态/加载/错误态 | 通用规范 + 每类内容的状态矩阵（§7.12） |
| R7 | 桌面与窄屏/移动端适配（移动端可全屏抽屉） | docked ≥1120 / overlay 861–1119（含 1100–1119）/ sheet ≤860；sheet 复用移动抽屉的焦点与关闭模式（§4.1–4.4、§7.10） |
| R8 | 与 `R-UI-01` 的边界与联动 | 不改侧栏分组/⌘K/工作台/收件箱；面板只在 chat 视图；主题/皮肤沿用现有 tokens；页签入口与未来 S1 分组不冲突（§7.9） |
| R9 | 与 `R-SEARCH-01` 的边界与联动 | 面板内搜索 = `R-SEARCH-01` 的一个 UI 消费端；MVP 只加 `GET /api/search?roomId` 作用域，不建索引/筛选器（§7.6、§8.1、§7.9） |
| R10 | 场景：右侧打开会话内搜索并跳转定位消息 | 搜索面板 + 跳转/有界回填/线程回复定位（§7.6–7.7，T-TP-19..22） |
| R11 | 场景：点击文档附件在右侧预览 | `m.file` 点击/「预览」→ 文件预览页签；类型判定与安全约束（§7.5，T-TP-26..29） |
| R12 | 场景：点击消息查看详情 | 右键菜单「查看详情」+ 行内 hover/focus「详情」按钮（§7.4，T-TP-23..25） |
| R13 | 场景：折叠/展开后布局与焦点正常 | 折叠保留页签与内容状态；焦点归还与会话头切换按钮（§6、§7.11，T-TP-05/30/31） |
| R14 | 场景：移动端可完整使用 | 全屏 sheet + 焦点陷阱 + 返回/关闭 + 触控目标 ≥44px（§4.3、§7.10，T-TP-14/33） |
| R15 | 输出：布局线框/组件拆分/状态与交互/响应式/验收用例/开放问题/MVP 拆分 | §4–§7、§9、§10、§11、§12 |

### 1.3 非目标（本设计不做）

- **不改 `R-UI-01` 信息架构重设计**：侧栏分组、⌘K 命令栏、工作台 tabs、收件箱合并、设置页分组、S2/S3 风格等仍由 `R-UI-01` 负责；本设计遵循 admin 2026-12-18 选定的默认 S1 骨架（左侧栏 + 会话列表 + 聊天主区）只扩展聊天区第三栏。
- **不实现 `R-SEARCH-01` 全量搜索**：不做跨会话历史检索、发送者/时间/类型筛选、消息类型过滤、搜索历史、独立索引或向量检索；本设计只定义会话内搜索面板与其最小 `roomId` 作用域参数，筛选/跨会话能力以后由同一面板复用共享搜索能力扩展。
- **不改聊天核心行为**：消息渲染/Markdown、决策托盘 F1–F4、草稿 `room-drafts.mjs`、附件上传/分片/上限、图片 lightbox、音视频内联、消息右键菜单既有项、房间设置 modal、`TurnTraceModal`、`Ctrl+K` 命令栏语义保持不变；「讨论」「活动」迁移后交互等价。
- **不做多面板并排 / 浮动工作台式面板 / 非会话视图面板**：工作台、设置、管理台、活动与审计、组织网络等页面布局不变。
- **不把现有弹窗迁入面板**：任务详情、房间设置、Goal、个人资料、登录会话等仍走现有 modal/视图（MVP 不做；仅在 §11 留扩展点）。
- **不新增服务端数据模型/持久化/索引**：不写 `state.json`、不写审计（搜索/预览都是只读 GET，沿用现有 GET 不写审计的行为）；不新增 `/api/media` 语义；唯一服务端变更是 `/api/search` 增加可选 `roomId` 参数（S3，向后兼容）。
- **不做跨刷新恢复面板内容**：不持久化搜索词、消息快照、预览文件名或页签集合（隐私 + 避免过期数据）；仅持久化宽度。
- **不做 i18n**：沿用现有中文文案；新增文案沿用现有术语，未来 i18n 统一资源化。
- **不改移动端底栏/抽屉结构**（除 sheet 覆盖关系外）；不新增依赖库；不使用 `dangerouslySetInnerHTML` / `innerHTML` 渲染附件内容。

---

## 2. 现状与约束【事实】

### 2.1 现有两栏骨架与唯一右列（线程）

- 应用外壳 `.app` 为两列网格 `328px + minmax(0,1fr)`（`web/src/styles.css:254-259`）；≤860px 变单列：`mobilePane` 切换会话列表↔主区，侧栏变抽屉、底部 4 项导航（`web/src/App.jsx:145`、`1747-1748`、`2137-2189`；`styles.css:6230-6592`）。
- 会话视图渲染在 `view === "chat"` 分支：`<div className={"chat-wrap" + (threadRoot ? " has-thread" : "")}><ChatView .../>{threadRoot && <ThreadPanel .../>}</div>`（`web/src/App.jsx:2068-2131`）。
- `.chat-wrap` 当前只有单列；`.has-thread` 时变成 `minmax(0,1fr) minmax(320px,380px)`（`styles.css:782-792`）——**右列已经存在，但只服务线程**。
- 线程状态是 `App` 的 `threadRoot`（`App.jsx:114`），切房时在 `useEffect([activeRoomId])` 中清空（`App.jsx:116-118`）；由消息菜单「讨论」→ `openThread(message)` 打开（`ChatView.jsx:2172-2184`、`App.jsx:1331-1333`）；`ThreadPanel` 是 `<aside className="thread-panel">`，自带头部/列表/回复框，2s 轮询 `api.thread`，支持加载更早、空态、发回复（`web/src/components/ThreadPanel.jsx:11-136`）。
- 窄屏已有线程降级先例：≤900px 时 `.chat-wrap.has-thread` 回到单列，`.thread-panel` 绝对定位铺满（`styles.css:992-1005`）；≤860px 时 `.app.chat-view .chat-wrap.has-thread .thread { display:none }`（`styles.css:6405-6407`，注意 `.thread` 是主消息滚动容器类名，与 `.thread-panel` 不同名）。移动端头部的返回按钮走 `onBack`（`ChatView.jsx:1160-1162`）。

### 2.2 活动面板是浮层

- `ChatView` 本地 `activityOpen` 状态（`ChatView.jsx:276`）控制一个绝对定位浮层 `.agent-activity-panel`（`ChatView.jsx:1286-1348`；`styles.css:802-815`：`position:absolute; top:56px; right:16px; width:min(380px, calc(100vw - 32px)); max-height:60vh`）。
- 入口是会话头「活动 N」按钮（`ChatView.jsx:1199-1208`）；触发按钮与浮层同在 `.chat` 内，浮层会盖在消息区右上角。
- 行数据来自 `agentOverview`（`ChatView.jsx:444-456`：成员 × `agentsById` × `activity.states` × `live` × `messages`），`workingCount` 用于头部计数（`464-466`）；每行有「停止」按钮（`onInterruptAgent`），头部还有「停止」全部（`stopAllActive`）。若右面板同时存在，浮层与右面板会争用同一片右侧空间与 z 轴。

### 2.3 搜索与会话内定位

- 全局搜索：`SearchView` 用 `api.search(q, { limit, cursor })`（`web/src/components/SearchView.jsx:63-104`、`web/src/api.js:443-446`）→ `GET /api/search`（`app/server.mjs:14531-14606`）：Matrix 全文搜索（`sender.client.search({term, limit, nextBatch})`）+ 每次最多 `pages`（1–5）页 × 100 条的本地有界扫描；按 `canAccessRoom` 过滤、跳过 viewer `clearedAt` 之前消息、`room|id` 去重、`createdAt` 倒序；响应 `{query, results:[{room:{id,kind,name}, message}], total, visible, nextCursor, hasMore, pages, source, limit}`。**当前没有 `roomId` 参数、没有会话内搜索、没有筛选**。
- 跳转：`openSearchResult(roomId, messageId)` 打开房间并设置 `focusMessageId` + hash `#/room/:id/message/:id`（`App.jsx:1347-1351`，hash 解析 `App.jsx:697-706`）；`ChatView` 的焦点 effect 只在目标 `[data-id]` **已渲染**时滚动 + `.focus` 高亮 2.5s（`ChatView.jsx:495-503`），找不到就静默无动作。
- 消息加载窗口：进入房间先拉最新一页（`api.messages(activeRoomId)`，服务端默认 100 条，`app/server.mjs:14646-14667`），每 1.5s 轮询合并（`App.jsx:628-662`）；「加载更早」用 `from: historyNext` 每次 100 条（`App.jsx:664-679`）。**没有按 messageId 取单条消息的端点**，也不能跳转到未加载窗口内的消息。
- 高亮：`ChatView` 的 `jumpToMessage` 复用 `[data-id]` + `.focus`（`ChatView.jsx:965-971`）；`focusId` 变化才触发 effect（同一条消息再次点击不会重新高亮）。
- 现有 `highlight()` 关键词高亮纯函数在 `SearchView.jsx:9-28` 内联，未共享。

### 2.4 附件与预览能力

- 媒体地址统一 `mediaSrc(url) = /api/media?uri=...`（`ChatView.jsx:29-31`）；`/api/media` 已带鉴权、Range、`Content-Type`、`Cache-Control: private max-age=3600`、`X-Content-Type-Options: nosniff`、`CSP default-src 'none'; sandbox`（`docs/requirements.md` §4.1）；上传上限默认 25MB（可配 1–200MB）。
- 渲染分支（`ChatView.jsx:160-208`）：`m.image` 点缩略图开 `ImageLightbox`（modal，`ChatView.jsx:2240-2253`）；`m.audio`/`m.video` 内联 `<audio>/<video controls>` + 下载；`m.file` 是 `<a class="file-card" href=mediaSrc download target="_blank">`，**当前点击即下载/新标签打开，没有预览**；caption 在卡片下方。
- 消息 `fileInfo` 有 `name`/`size`/`mimetype`（`renderContent` 内 `fileName`/`formatSize` 使用）。

### 2.5 消息详情与「查看过程」现状

- 消息行只渲染头像、发送者/时间/已编辑/已读回执（`已读 x/y` 与 `@ 已读 x/y`，title 里逐成员状态，`ChatView.jsx:1476-1495`）、回复引用、正文/媒体、任务卡、reaction、房间/工具审批按钮；`replyTo` 父消息从 `messageById` 取（`ChatView.jsx:1396-1504`）。
- 消息菜单（`ChatView.jsx:2092-2238`）提供：复制文本、回复、点赞/取消赞、表情回应…、讨论 N、复制链接、查看过程（有 `turnId` 时，打开 `TurnTraceModal`）、编辑（自己的文本）、撤回（自己的）。菜单由右键/长按 520ms/键盘 `ContextMenu`/`Shift+F10` 触发，带焦点与位置夹取（`ChatView.jsx:555-598`）。
- `TurnTraceModal` 独立拉 `api.turn` + `api.turnEvents`，modal 展示 Prompt 快照/文本/工具 IN/OUT/关联审计（`web/src/components/TurnTraceModal.jsx:22-135`）；当前持有者是 `ChatView` 本地 `traceTurnId`（`ChatView.jsx:287`、`2257`）。

### 2.6 响应式、焦点与持久化先例

- 断点：JS `useMediaQuery("(max-width: 860px)")`（`App.jsx:38-57`、`145`）；CSS 另有 900/1100/700/640 等既有断点。
- 焦点管理先例：移动抽屉在 `App.jsx:211-266` 实现「记录触发元素 → 打开时聚焦首个控件 → Tab 循环 → Esc 关闭 → 关闭后 rAF 归还焦点 → 锁 body 滚动」；`Ctrl+K` 打开命令栏前检测 `[role="dialog"], .modal-backdrop, .image-lightbox, .room-settings-backdrop, .command-backdrop` 是否打开（`App.jsx:268-294`）。
- 持久化先例：`localStorage` 用于外观 `appearance.mjs`、通知开关、`agentim.removedRoomIds`（`App.jsx:137-144`）；`room-drafts.mjs` 按房间保存输入草稿（`ChatView.jsx:19`、`267`、`677-680`）；全部带 `try/catch` 降级。
- 主题/皮肤：CSS 变量 tokens（`styles.css:1-144`：light/dark/warm + cyan/rose/compact 皮肤）；`ui-redesign-v0.md` §8.2 要求对比度 ≥4.5:1、最小字号 ≥12px、触屏目标 ≥44px（`styles.css:6604-6638`）。
- 图标：`Icon.jsx` 现有 `plus/search/send/back/org/users/agent/close/paperclip/at/alert/tasks/activity/settings/pause/play/pin/trash`（`web/src/components/Icon.jsx:13-140`）——**没有 panel/file/info 图标**，需新增。

### 2.7 关键约束（实现不可破坏）

| 约束 | 依据 |
| --- | --- |
| 会话视图现有入口全部保留：房间头操作（活动/停止/暂停/邀请/设置/成员/退出）、消息菜单全部项、决策托盘、输入框/附件/草稿、图片 lightbox、音视频内联、任务卡、线程 | `docs/design/ui-redesign-v0.md` §7.14 C1–C3；`ChatView.jsx` 现状 |
| 服务端权限硬校验（房间成员/租户）不变；前端不用于隐藏越权数据 | `docs/requirements.md` §1 原则 3 |
| 不破坏 `R-UI-01` 默认 S1 侧栏骨架与既有 `browser-functional` 走查项 | `ui-redesign-v0.md` §7.17、§8.4、§9.19 |
| 主题/皮肤（light/dark/warm × cyan/rose/compact）下面板可用，不新增硬编码颜色 | `styles.css:1-144`；`ui-redesign-v0.md` §8.2 |
| 移动端 390×844 不横向溢出、触控目标 ≥44px、聊天沉浸时隐藏底栏 | `ui-redesign-v0.md` §10.1；`styles.css:6230-6638` |
| 不改变消息/线程/预览的服务端权限边界；附件内容视为不可信数据 | 核心隐私与安全规范；`docs/requirements.md` §5 安全 |
| 单进程/单写者/无新依赖/不新增持久化 | `docs/requirements.md` §5 性能/规模；ADR-004 |

---

## 3. 方案对比与取舍

### 3.1 候选方案

**方案 A（推荐）：单一右面板宿主 + 内容页签注册。**
- `App` 持有按房间的 `rightPanel = { open, tabs:[{type, payload}], activeTabId }`，把现有 `threadRoot`、`activityOpen` 收编为 `tabs` 中的 `thread` / `activity`；新增 `message` / `file` / `search` 三类内容。
- `RightPanel` 负责外框、页签条、关闭/折叠、拖拽条、断点模式（docked/overlay/sheet）与焦点陷阱；内容组件只接收 props 与回调，不感知布局。
- `.chat-wrap` 承载「主聊天 + 可选定宽右面板」。

**方案 B：把现有 `ThreadPanel` 改造成「抽屉容器」，内部按类型硬编码分支。**
- 复用现有 `.has-thread` 右列与 `threadRoot` 状态，塞入 `panelType` 分支；改动文件少。
- 问题：线程状态（root、轮询、发送）与面板容器耦合，关掉线程会连带清空其他内容；每加一类内容都要改容器；`ThreadPanel` 的 `aside`/头部/轮询难以复用给消息详情/搜索；响应式与焦点逻辑散落；后续迁移成本高。

**方案 C：浮动 overlay 抽屉 / 多面板并排（不占布局列）。**
- 面板绝对定位于聊天右侧上方，不改变 `.chat-wrap` 列；或允许 thread + 新面板同时并排。
- 问题：遮挡消息区（与活动浮层同病），会与消息菜单（z 80）、lightbox、modal 层次冲突；多面板并排挤压聊天且无法保证最小可读宽度；移动端与中屏行为要写两套；「三栏布局」目标名不副实。

### 3.2 对比表

| 维度 | A：统一宿主 + 页签（推荐） | B：ThreadPanel 多分支 | C：浮动/多面板 |
| --- | --- | --- | --- |
| 布局目标（三栏、可拖拽、折叠） | ✅ 原生网格列，宽/窄屏规则集中 | ⚠️ 借用 `.has-thread`，扩展后规则分叉 | ❌ 不占列；多面板不可控 |
| 与现有线程/活动的关系 | ✅ 迁入为页签，一个右侧区域 | ⚠️ 线程可留；活动仍浮层，层次冲突 | ❌ 浮层 + 浮层/多列 |
| 扩展新内容（任务/房间详情…） | ✅ 加一个内容组件 + 一个注册项 | ❌ 每类都改容器分支 | ⚠️ 每类独立浮层 |
| 迁移成本 | 中：`ThreadPanel` 拆壳、活动迁出、`App`/`ChatView` 接线 | 低起步、高后续 | 低起步、高维护 |
| 回归风险 | 中（S1 集中回归线程/活动/布局） | 中高（状态耦合易回归） | 高（遮挡/层次/焦点难测） |
| 焦点/键盘/ARIA/响应式 | ✅ 一处实现、一处测试 | ⚠️ 分散 | ❌ 多处重复 |
| 可回退性 | ✅ 每片独立；无数据变更 | ⚠️ 状态耦合回退难 | ⚠️ |
| 代码量（估算） | S1≈400–600 行改动（含 CSS/测试） | S1≈300，S2/S3 递增且重复 | 分散且难复用 |

### 3.3 决定与重估条件

- **采用方案 A**。理由：与需求「三栏 + 可折叠右侧面板 + 多内容类型」一一对应；把层次冲突（线程 vs 活动 vs 新内容）一次性收敛到单一宿主；每类内容可独立测试/替换。
- **否决 B/C** 的理由如 §3.2；B 只作为「S1 实现时的最小改动路径」参考（S1 初始可直接复用 `.has-thread` 的网格思路，但状态与容器必须按 A 拆分）。
- **重估条件**：若 admin 明确要求「活动浮层保持原样、不动」，则 S1 只收编线程 + 新内容，右面板与浮层的层次规则按 §4.4 的 fallback 行处理（活动浮层浮在聊天区右上，不与停靠面板重叠）；若评审认为中屏覆盖模式体验差，可把 docked 阈值下调到 1000px（需同时把主聊天最小宽降到 360px）并重跑 T-TP-13/15。

---

## 4. 布局、线框与层次

### 4.1 桌面宽屏（≥1120px）：三栏停靠（docked）

```
┌────────────────────┬────────────────────────────────────────────┬──┬──────────────────────────────┐
│ 侧栏 328px（不变）  │ 聊天主区（flex，≥380px）                    │6 │ 右侧面板（320–560px，默认 380）│
│ ┌────────────────┐ │ ┌────────────────────────────────────────┐ │p │ ┌──────────────────────────┐ │
│ │ 会话 / 工作 /   │ │ │ chat-head                              │ │x │ │ [icon] 标题   [折叠 ▸] [×]│ │
│ │ 协作 / 管理     │ │ │ 头像 房间名   [🔍][▤] [活动 2] [暂停] … │ │  │ ├──────────────────────────┤ │
│ │ 会话列表        │ │ ├────────────────────────────────────────┤ │分 │ │ 页签条（≥2 内容时）       │ │
│ │                │ │ │                                        │ │隔 │ │ [讨论] [活动] [详情] [文件]│ │
│ │ 底部：设置/我  │ │ │ 消息滚动区（.log / .thread）             │ │条 │ ├──────────────────────────┤ │
│ │                │ │ │                                        │ │可 │ │ 内容区（各自滚动）         │ │
│ │                │ │ │                                        │ │拖 │ │                          │ │
│ │                │ │ ├────────────────────────────────────────┤ │拽 │ │                          │ │
│ │                │ │ │ 决策托盘 / 输入框 / 附件 / 发送          │ │  │ │                          │ │
│ │                │ │ └────────────────────────────────────────┘ │  │ ├──────────────────────────┤ │
│ │                │ │                                            │  │ │ 底部区（仅讨论回复框等）  │ │
│ └────────────────┘ │                                            │  │ └──────────────────────────┘ │
└────────────────────┴────────────────────────────────────────────┴──┴──────────────────────────────┘
```

- 网格：`.chat-wrap.has-panel.docked { grid-template-columns: minmax(0, 1fr) 6px var(--rp-width); }`；无面板/折叠时回到 `minmax(0,1fr)`。
- `--rp-width` 由有效宽度决定：`effectiveMax = clamp(viewportWidth − 328 − 6 − 380, 320, 560)`（1120px 视口 = 406px；≥1274px = 560px），`effectiveWidth = clamp(storedWidth, 320, effectiveMax)`（§6.2）；拖拽/键盘/持久化都不得越过当前 `effectiveMax`；主聊天区因此始终 ≥380px，不出现横向滚动。
- 面板内部三行：header（44–48px）/ 可选 tab 条 / 内容区（`minmax(0,1fr)`，各自滚动）；需要底部输入的内容（讨论）用 `auto minmax(0,1fr) auto`。

### 4.2 中屏（861–1119px，含 1100–1119px）：右覆盖抽屉（overlay）

```
┌────────────────────┬───────────────────────────────────────────────┐
│ 侧栏 328px          │ 聊天主区（不重排，仍为全宽）                     │
│                    │ ┌───────────────────────────────┬─────────────┐│
│                    │ │ chat-head                     │             ││
│                    │ │ 消息区（左侧仍可见/可操作）     │ 右侧面板     ││
│                    │ │                               │ 覆盖在聊天区 ││
│                    │ │                               │ 右侧（min   ││
│                    │ │                               │ 420px,100%）││
│                    │ │ 输入框                         │ 阴影+左边界  ││
│                    │ └───────────────────────────────┴─────────────┘│
└────────────────────┴───────────────────────────────────────────────┘
```

- 面板 `position:absolute; top:0; right:0; bottom:0; width:min(420px, 100%); z-index:12`（相对 `.chat-wrap`），**不设遮罩**（左侧聊天仍可见，可继续阅读/滚动）。关闭语义与全局一致：「折叠」（header chevron）= 收起覆盖呈现并保留页签/内容状态（可从会话头「面板」按钮重开）；`×` 与 Esc = 关闭当前页签（最后一个页签关闭 → 面板收起回聊天）；本模式无拖拽条（宽度固定 `min(420px, 100%)`）。
- 在该模式下**所有「跳转/定位」动作（搜索结果点击、消息详情「在会话中定位」）先折叠面板、再滚动并高亮主聊天消息**（面板保持页签与内容状态，可从会话头「面板」按钮重新展开）；这样用户一定能看到高亮，不需要在覆盖层下面猜位置。

### 4.3 移动端（≤860px）：全屏抽屉 sheet

```
┌─────────────────────────────┐
│ ← 返回会话   标题   [×]      │  ← 全屏 sheet 头部（44px+ 安全区）
├─────────────────────────────┤
│ 页签条（≥2 内容时，可横滑）   │
├─────────────────────────────┤
│                             │
│ 内容区（独立滚动）            │
│                             │
├─────────────────────────────┤
│ 底部区（如讨论回复框）        │
└─────────────────────────────┘
（覆盖整个聊天区；底栏在 chat-view 下本就隐藏，不出现）
```

- `.right-panel` 相对 `.chat-wrap` 绝对定位铺满：`inset:0; z-index:8; width:100%; border-left:0`；聊天区（`.chat`）在 sheet 打开时加 `inert`（不支持时退化为焦点陷阱 + `aria-hidden`），滚动锁不变。
- 头部左侧是「返回会话」按钮（复用 `icon back`，`aria-label="返回会话"`）= 收起 sheet 并**保留**页签、`activeTabId` 与内容状态（会话头「面板」按钮可重开）；右侧 `×` = 关闭当前页签（多页签时只关当前页签、激活邻居、sheet 保持打开；最后一个页签关闭 → sheet 关闭回到聊天并归还焦点）；Esc 规则同 `×`（搜索输入非空先清空；§7.11）。两者关闭后都按 §7.1 归还焦点。
- 不改变 `mobilePane`（仍为 `chat`）、不改变底部 4 项导航结构（`showMobileBottomNav` 在 `chat-view` 下已为 false）。
- 原有 `≤900px` 线程覆盖规则（`styles.css:992-1005`）与 `.app.chat-view .chat-wrap.has-thread .thread { display:none }`（`styles.css:6405-6407`）由本统一的 sheet 规则替换（§11 迁移清单）。

### 4.4 面板解剖与层次

**面板 header（固定 44–48px）**：`[内容 icon] 标题 [n] … [折叠] [关闭]`
- 标题随激活页签：讨论（"讨论" + 根消息作者）、活动（"Agent 活动" + "N 个在跑 / 全部空闲"）、消息详情（"消息详情"）、文件预览（文件名，溢出省略 + `title`）、会话内搜索（"会话内搜索" + 房间名副标题）。
- 「折叠/收起」+「关闭」（×）。docked/overlay 是 header chevron 折叠；sheet 是左侧「← 返回会话」。三者语义统一：**折叠/返回 = 收起当前呈现并保留** `tabs`/`activeTabId` 与内容状态（docked 隐藏面板、聊天占满；overlay/sheet 收起回聊天，可由会话头「面板」按钮重开）；**`×` = 关闭当前页签**（三种模式一致；其它页签保留并激活邻居；最后一个页签关闭 → 面板/覆盖/sheet 一并关闭并回到聊天）。Esc 在 panel 内按 §7.11 规则（搜索输入非空先清空，否则同 `×`）。

**页签条**：仅当 `tabs.length >= 2` 时出现；`role="tablist"`，每项 `role="tab" aria-selected aria-controls`，`<button>` 支持 ←/→/Home/End；每项 `[icon] 短标题`（讨论 / 活动 / 详情 / 文件 / 搜索），可选小徽标（活动运行数）。隐藏的非激活页签用 `hidden` 保持挂载（保留搜索词/结果滚动/线程状态），`role="tabpanel"`。

**层次/Z-index 表**（新增/相关）：

| 层 | 元素 | 位置/z-index | 规则 |
| --- | --- | --- | --- |
| 1 | 主聊天 / docked 面板 | 普通文档流 | 并排不重叠 |
| 2 | 活动 tab（原浮层） | 面板内容内 | 不再绝对定位；旧 `.agent-activity-panel` 样式随 S1 删除 |
| 3 | overlay 面板 | `.chat-wrap` 内 `z-index:12` | 仅覆盖聊天区；低于消息菜单 |
| 4 | sheet 面板 | `.chat-wrap` 内 `z-index:8` | 铺满聊天区；底栏本就隐藏；`inert` 背景聊天 |
| 5 | 消息右键菜单 `.msg-ctx-menu` | `z-index:80`（现状） | 浮在面板之上；面板关闭后无变化 |
| 6 | 图片 lightbox / 房间设置 / TurnTrace / 其它 modal | 现有 z-index | 始终在面板之上 |
| 7 | 命令栏 `.command-backdrop` | `z-index:1400`（现状） | 最高；快捷键不叠加 |
| 8 | 移动抽屉 / 底栏 | 60/70/50（现状） | 与 sheet 互斥：sheet 打开时不打开抽屉 |

- fallback（若活动浮层保留，见 §3.3 重估条件）：`活动` 浮层仍为 `position:absolute; top:56px; right:16px` 且在 `.chat` 内——面板打开时 `.chat` 变窄，浮层 `width:min(380px, calc(100vw - 32px))` 会压住面板边界；此时须把浮层限制在 `.chat` 内（`right:8px; width:min(360px, calc(100% - 16px))`）并允许点击「活动」时若面板已开则先折叠/切换，避免双右区同时出现。**推荐仍按 S1 迁入页签。**

### 4.5 尺寸与 token

| 项 | 值 | 说明 |
| --- | --- | --- |
| 侧栏 | 328px（不变） | `styles.css:256` |
| docked 阈值 | ≥1120px | 1120 − 328 − 6 − 380 = 406px 是面板上限（此时聊天仍为 380px）；861–1119（含 1119）为 overlay |
| 主聊天最小宽（docked） | 380px | 拖拽/键盘上限 `effectiveMax = clamp(viewport − 328 − 6 − 380, 320, 560)`（1120px→406；≥1274px→560） |
| 面板宽 | 默认 380，min 320，max 560 | 仅宽度写 `localStorage`；实际显示宽 = `clamp(stored, 320, effectiveMax)` |
| 拖拽条 | 6px（视觉 1px 线 + 6px 命中区） | `role="separator"`；hover/focus 高亮 `--accent-text`；仅 docked 渲染 |
| overlay 阈值 | 861–1119px（含 1100–1119px） | 面板 `min(420px, 100%)`；无拖拽条 |
| sheet 阈值 | ≤860px | 与现有 `isMobile` 一致 |
| 颜色/圆角/阴影 | 只用现有 tokens：`--panel/--chat-bg/--bg/--line/--line-strong/--ink/--muted/--faint/--hover/--active/--accent-text/--shadow` | 不新增硬编码色值；三套主题 + 四套皮肤（含 compact）自动适配 |
| 字号/对比度 | 正文 ≥12px、次要文字 `--muted`（≥4.5:1）、分组标题 ≥12px | 按 `ui-redesign-v0.md` §8.2 |
| 移动触控目标 | ≥44px（`.app button` 现有全局规则） | `styles.css:6604-6638` |

---

## 5. 组件拆分与数据流

### 5.1 组件/模块清单

| 文件（新增/修改） | 职责 | 关键接口/状态 | 备注 |
| --- | --- | --- | --- |
| `web/src/components/RightPanel.jsx`（新） | 面板外框：header、页签条、拖拽条、内容容器、模式样式与 ARIA | props：`mode`（docked/overlay/sheet）、`width`、`tabs`、`activeTabId`、`room`、`onSelectTab`、`onCloseTab`、`onClosePanel`、`onCollapse`、`onWidthChange`、`panelRef`；children/内容由注册表按 `tab.type` 渲染 | 不直接调 API；不持有业务内容状态（搜索词等在各内容组件内） |
| `web/src/components/RightPanelResizer.jsx`（新，或并入宿主） | 6px 拖拽条 + 键盘调整 | props：`width`、`min`、`max`、`onChange`、`onCommit`（松手/键盘步进后持久化） | `role="separator" aria-orientation="vertical"` |
| `web/src/components/panel/ThreadPanelContent.jsx`（由 `ThreadPanel.jsx` 重构） | 「讨论」内容：根消息 + 回复列表 + 加载更早 + 回复框 + 2s 轮询 | props：`room`、`root`（或 `rootId` + `rootSnapshot`）、`human`、`focusMessageId?`、`onClose`、`onSend`、`onOpenMessageDetail?` | 拆掉原 `<aside>`/`.thread-head`/关闭按钮（由宿主 header 提供）；类名改 `.rp-thread-*` 或保留 `.thread-*` 内部类并去掉外框类 |
| `web/src/components/panel/AgentActivityContent.jsx`（新） | 「活动」内容：成员活动行、状态、工具、停止按钮 | props：`rows`（由 `deriveAgentOverview` 生成）、`workingCount`、`onInterruptAgent` | 从 `ChatView.jsx:1286-1348` 的逻辑迁出，DOM/文案保持等价 |
| `web/src/components/panel/MessageDetailPanel.jsx`（新） | 「消息详情」内容 | props：`room`、`message`（已加载对象，可空）、`snapshot`（快照，可空）、`human`、`agentsById`、`reactions`、`onJump`、`onReply`、`onOpenThread`、`onOpenFilePreview`、`onCopyLink`、`onLoadAndJump`、`canReply` | 内部持 `traceTurnId` 并渲染 `<TurnTraceModal>`；只读展示 + 复用回调 |
| `web/src/components/panel/FilePreviewPanel.jsx`（新） | 「文件预览」内容 | props：`messageId`、`attachment:{url,name,mimetype,size}`、`downloadName` | 自己拉 `/api/media`（仅 text 类）；AbortController；无服务端写入 |
| `web/src/components/panel/RoomSearchPanel.jsx`（新） | 「会话内搜索」内容 | props：`roomId`、`roomName`、`onJumpResult(result)`、`onOpenDetail(result)`、`autoFocus?`；本地状态 `query/results/nextCursor/loading/error/activeId` | 复用 `api.search(q,{roomId,cursor,limit})`；`highlight` 从 `SearchView` 抽到 `lib/highlight.js` 共享 |
| `web/src/lib/right-panel.mjs`（新） | 纯函数：宽度夹取/读写、页签增删选、开合、布局模式、有效宽度、预览类型判定 | 见 §6.2、§7.5 | 可被 `app/test/right-panel.test.mjs` 直接 `import`（与 `decisions.js`/`appearance.mjs` 同模式） |
| `web/src/lib/room-activity.mjs`（新） | `deriveAgentOverview({room, agentsById, activity, live, messages})` | 纯函数，等价 `ChatView.jsx:444-456` | `ChatView` 与 `App` 共用，保证头部计数与面板内容一致 |
| `web/src/lib/highlight.js`（新，可选） | 抽出 `SearchView` 的 `highlight(text, query)` | 纯函数 | `SearchView` 改 import，避免两份高亮实现漂移 |
| `web/src/App.jsx`（改） | 持有 `rightPanel` 状态与动作；渲染 `<RightPanel>`；`focusRequest`/`replyRequest` 转发；跨房间重置；快捷键 | `openPanelTab/closePanelTab/selectPanelTab/togglePanelCollapsed/openInRoomSearch/openThreadTab/openMessageDetail/openFilePreview`；`loadUntilMessage`（S3） | 删除 `threadRoot` 状态；`useEffect([activeRoomId])` 重置为 `emptyPanelState()` |
| `web/src/components/ChatView.jsx`（改） | 新入口：会话头「搜索」「面板」按钮；消息菜单「查看详情」+ 行内「详情」按钮；`m.file` 卡片预览入口；移除 `activityOpen` 与浮层；响应 `focusRequest/replyRequest`；新增 props | 新 props：`panelState`（open/activeTabId/tabs 数量）、`onOpenInRoomSearch`、`onOpenMessageDetail`、`onOpenFilePreview`、`onTogglePanel`、`focusRequest`、`replyRequest`、`onOpenActivityTab` | 保留 `onOpenThread` 语义（改为开页签） |
| `web/src/components/ThreadPanel.jsx`（改为重导出或删除） | 兼容旧导入 | 新文件为 `panel/ThreadPanelContent.jsx`；`ThreadPanel.jsx` 保留一个薄包装或直接改 import（推荐直接改，删除旧文件） | 检查所有 import：仅 `App.jsx:5` 使用 |
| `web/src/components/Icon.jsx`（改） | 新增图标：`panel`（右侧栏）、`file`、`info`；可选 `chevron-right` | 保持 `aria-hidden` 与 1.8 线宽风格 | 不用 emoji 做图标 |
| `web/src/styles.css`（改） | `.chat-wrap.has-panel.*`、`.right-panel*`、`.rp-*`、resizer、overlay/sheet 媒体查询；删除旧 `.agent-activity-panel*` 与 `.thread-panel` 外框/旧 900px 覆盖规则（保留内部类或迁移） | 断点 1120/860；tokens 只用现有变量 | 注意 `.thread` 是主消息容器类名，避免冲突 |
| `web/src/api.js`（改，S3） | `search(q, { cursor, limit, roomId })` 透传 | 仅加可选参数 | 向后兼容 |
| `app/server.mjs`（改，S3） | `/api/search` 支持可选 `roomId` 作用域 | 见 §8.1 | 向后兼容；无 `roomId` 时行为不变 |
| 测试：`app/test/right-panel.test.mjs`（新）、`app/test/search-room-scope.test.mjs`（新，S3）、`scripts/browser-functional.mjs`（扩展） | 纯函数单测 + 路由测试 + CDP 走查 | 见 §10 | 既有 `npm run verify` 全绿 |

### 5.2 数据流

```
触发（ChatView 头部/菜单/文件卡片） ──回调──▶ App.open*（right-panel.mjs 纯函数更新 rightPanel 状态）
                                                   │
                                                   ▼
                                   <RightPanel mode tabs activeTabId width />
                                     │ header / tablist / resizer / body
                                     ├─ thread  → ThreadPanelContent（api.thread 轮询；onSend → App.sendThreadMessage）
                                     ├─ activity→ AgentActivityContent（deriveAgentOverview(room, agentsById, activity, live, messages)）
                                     ├─ message → MessageDetailPanel（messageById.get(id) ?? snapshot；TurnTraceModal 本地）
                                     ├─ file    → FilePreviewPanel（fetch /api/media?uri=…；纯文本/iframe PDF）
                                     └─ search  → RoomSearchPanel（api.search(q,{roomId,cursor})）
                                                   │ onJumpResult(result)
                                                   ▼
                                   App.jumpToRoomMessage(result) ──▶ 主聊天：加载回填（如需）+ 滚动/高亮（ChatView focusRequest）
```

- 单向数据流：内容组件不直接改 `App` 的业务状态；动作通过回调交给 `App`（复用 `handleSend`、`editMessageById`、`deleteMessageById`、`openTaskFromChat`、`interruptAgent`、`copyMessageLink` 等既有函数）。
- 「回复」跨组件：`MessageDetailPanel` 不直接操作 `ChatView` 的 `replyTarget`；`App` 设 `replyRequest = { messageId, nonce }`，`ChatView` 的 effect 在消息已加载时设置 `replyTarget` 并聚焦输入框（未加载时先回填/提示）。

### 5.3 登录/权限

- 面板所有内容都基于当前会话（用户已是房间成员/可访问）；服务端仍按现有 `canAccessRoom`/`tenantId` 硬校验；前端不发起跨房间请求（`RoomSearchPanel` 固定 `roomId=activeRoom.id`；切换/关闭时 abort 并忽略迟到响应）。

---

## 6. 状态模型与持久化

### 6.1 `rightPanel` 状态（`App`，按当前房间，仅内存）

```js
rightPanel = {
  open: true,                       // 展开状态；折叠时 open=false，保留 tabs 与 activeTabId
  tabs: [ { type, payload } ],      // 顺序 = 打开顺序；type ∈ thread|activity|message|file|search；每种单实例
  activeTabId: type | null,         // 当前激活页签（= 该 tab 的 type）
}
// tab payload 形态：
// thread:  { rootMessageId, rootSnapshot? , focusMessageId? }
// activity:{}
// message: { messageId, snapshot? }
// file:    { messageId, attachment: { url, name, mimetype, size } }
// search:  { focus?: boolean }       // 每次通过头部「搜索」打开时 focus=true（聚焦输入）
```

**不变量**
1. 每种 `type` 在 `tabs` 中最多一个；再次 `openContent(type, payload)` 时**替换该 tab 的 payload 并激活**，不新增第二个。
2. `tabs.length === 0` ⇒ `open === false`、`activeTabId === null`。
3. `open === true` ⇒ `tabs.length > 0` 且 `activeTabId` 指向存在的 tab。
4. 页签 id 就是 `type`（因为单实例）；页签顺序稳定（新内容追加到末尾；关闭不改变其余顺序）。
5. 切房/刷新 ⇒ 重置为 `emptyPanelState()`；`width` 不清。
6. 同一次用户动作只产生一次状态迁移；连续打开 A→B 以最后一次为准（无异步竞态，状态迁移是同步纯函数）。

### 6.2 纯函数 API（`web/src/lib/right-panel.mjs`）

```js
export const PANEL_TYPES = ["thread", "activity", "message", "file", "search"];
export const PANEL_DEFAULTS = { width: 380, minWidth: 320, maxWidth: 560 };
export const PANEL_STORAGE_KEY = "agentim.rightPanel.width";
export const PANEL_BREAKPOINTS = { docked: 1120, sheet: 860 };

export function emptyPanelState() // { open:false, tabs:[], activeTabId:null }
export function openPanelTab(state, type, payload = {}) // 同类型替换 payload 并激活；否则追加；open=true
export function closePanelTab(state, type)  // 移除；激活项被关时取原顺序的右邻，否则左邻；空则 { ...state, open:false, activeTabId:null }
export function selectPanelTab(state, type) // 仅切 activeTabId；不改变 open
export function collapsePanel(state) // { ...state, open:false }
export function expandPanel(state)   // tabs.length ? { ...state, open:true, activeTabId: state.activeTabId ?? state.tabs[0].type } : state
export function clampPanelWidth(value, { minWidth=320, maxWidth=560, fallback=380 } = {})
export function loadPanelWidth(storage = globalThis.localStorage) // try/catch；Number.isFinite 后 clamp；否则 fallback
export function savePanelWidth(width, storage = globalThis.localStorage) // try/catch；写字符串
export function effectiveMaxWidth(viewportWidth, { sidebarWidth=328, resizerWidth=6, minChatWidth=380, minWidth=320, maxWidth=560 } = {})
  // max(minWidth, min(maxWidth, viewportWidth - sidebarWidth - resizerWidth - minChatWidth))；1120→406，≥1274→560
export function effectivePanelWidth(storedWidth, viewportWidth, opts = {}) // clamp(storedWidth, minWidth, effectiveMaxWidth(viewportWidth, opts))
export function stepPanelWidth(currentWidth, delta, viewportWidth, opts = {}) // clamp(currentWidth + delta, minWidth, effectiveMaxWidth(...))；拖拽与键盘共用上界
export function panelLayoutMode(viewportWidth) // >=1120 docked；861–1119 overlay（>860）；<=860 sheet
export function resolvePreviewKind({ mimetype, name, size, maxTextBytes=512*1024 }) // "text"|"pdf"|"download-only"|"blocked"（§7.5）
```

- 宽度状态：`App` 内存 `panelWidth = loadPanelWidth()`；拖拽/键盘过程中更新（不写盘），`onCommit` 时 `savePanelWidth`；窗口 resize 时用 `effectivePanelWidth` 计算 CSS 宽度（不改写已存值，回到宽屏恢复用户原宽度）。
- 单测（`app/test/right-panel.test.mjs`）覆盖：空状态、打开/替换/追加、激活邻居选择、关闭最后一项、折叠/展开（无页签不展开）、宽度夹取/非法输入、`effectiveMaxWidth`/`effectivePanelWidth`/`stepPanelWidth` 边界（1120/1119/1100/861/860/1273/1274 视口；1120 视口上限 406，`End`/`→`/拖拽不越过 `effectiveMax`）、`panelLayoutMode`（1119=overlay、1120=docked、861=overlay、860=sheet）、`resolvePreviewKind` 全表（§10 T-TP-35）。

### 6.3 持久化矩阵

| 状态 | 存放 | 生命周期 | 说明 |
| --- | --- | --- | --- |
| 面板宽度 | `localStorage["agentim.rightPanel.width"]` | 全局、跨刷新/跨房间 | 校验：`Number.isFinite` 后夹到 320–560；非法/缺失 → 380；读写 `try/catch`（隐私模式/配额失败时本次会话用内存值） |
| `open` / `tabs` / `activeTabId` | `App` 内存（按当前房间） | 切房/退出会话/刷新清空 | 不落盘；替换现有 `threadRoot` 的切房清空语义（`App.jsx:116-118`） |
| 搜索词/结果/滚动位置、消息详情目标、预览文件名与内容、线程 root | 各内容组件本地 state（页签隐藏时保留、关闭/切房卸载） | 页签关闭/切房/刷新清空 | 隐私：不把搜索词、消息摘要、文件名写进 `localStorage`/URL（除既有 `#/room/:id/message/:id` 深链行为不变） |
| 布局模式 | 派生（`panelLayoutMode(window.innerWidth)` + `useMediaQuery`） | 随视口变化 | 不持久化；跨断点时保留页签/内容 |
| `threadCounts`/`threadUnread`/`messages` 等聊天状态 | 现有 `App` 状态 | 不变 | 不被面板状态影响 |

- 「折叠/收起」语义：`collapsePanel` 仅置 `open=false`，**保留** `tabs`/`activeTabId` 与内容组件本地状态（搜索词、结果、线程列表）。实现统一为：折叠时 `RightPanel` 仍挂载并加 `hidden`（CSS `display:none`），不卸载内容组件——重新展开可恢复原状态；同时避免后台空转：`ThreadPanelContent` 接收 `active` prop（仅当「面板展开且该页签激活」时为 true），非激活/折叠时停止轮询，恢复时立即拉取一次；搜索/预览的进行中请求在折叠时 abort，已得结果保留。overlay 的折叠按钮与 sheet 的「返回会话」都等价 `collapsePanel`（收起当前呈现、保留状态），重新展开由会话头「面板」按钮或对应内容入口触发。`×` 是 `closePanelTab`（关闭当前页签并卸载该内容状态；最后一个页签关闭时 `open=false` 且 sheet/overlay 一并收起）——与折叠是两条不同迁移，不混用。
- 页签切换时非激活内容用 `hidden` 保留挂载（线程轮询仅在「激活且面板展开」时开启）；关闭页签即卸载，释放轮询与状态。

### 6.4 与现有状态的迁移

- 删除 `App.threadRoot`/`setThreadRoot`；`openThread(message)` 改为 `openPanelTab(state, "thread", { rootMessageId: message.id, rootSnapshot: message })`；`ThreadPanelContent` 的 root 取 `messageById.get(rootMessageId) ?? rootSnapshot`（轮询更新后以最新对象为准）。`sendThreadMessage` 改为从当前激活 thread tab 的 payload 取 root id（或把 root 传给回调）。
- 删除 `ChatView.activityOpen` 与 `.agent-activity-panel` 渲染；会话头「活动」按钮回调 `onOpenActivityTab()`；`App` 的 `onOpenActivityTab` 若当前激活即 activity → `closePanelTab(state,"activity")`，否则 `openPanelTab(state,"activity")`；`workingCount` 仍由 `ChatView` 计算（复用 `deriveAgentOverview`）显示在按钮文本。
- `focusId` 当前只依赖 `[focusId, lastId]`：改为 `focusRequest = { id, nonce }`（或保留 `focusMessageId` + 新增 `focusNonce`），`ChatView` effect 依赖 `[focusId, lastId, focusNonce]`，使同一条消息可被反复定位；`openSearchResult` 保持写 hash（现有行为）。
- `replyRequest = { messageId, nonce }`：`ChatView` effect 在 `messageById` 有该消息时 `setReplyTarget(message)` 并 `inputRef.current?.focus()`；没有则忽略（由面板提示先回填）。

---

## 7. 内容类型、交互与状态

### 7.1 面板通用行为与入口

**打开/激活动作（`App` 暴露给 `ChatView` 与内容组件）**

| 入口（位置） | 调用 | 结果 |
| --- | --- | --- |
| 会话头「搜索」图标按钮（新） | `openInRoomSearch({focus:true})` | 打开/激活 `search` 页签并聚焦输入；若当前已激活 search 且面板展开 → 仅聚焦输入 |
| 会话头「活动 N」按钮（现有，改语义） | `onOpenActivityTab()` | 未激活 activity → 打开/激活；已激活且面板展开 → 关闭 activity 页签（§6.4） |
| 会话头「面板」图标按钮（新，仅 `tabs.length>0` 时渲染） | `togglePanelCollapsed()` | `open`↔折叠；展开后恢复 `activeTabId`；`aria-expanded` 同步 |
| 消息菜单「讨论 N」/ 线程根（现有） | `onOpenThread(message)` | `openPanelTab("thread", {rootMessageId, rootSnapshot})` |
| 消息菜单「查看详情」/ 消息行 hover「详情」按钮（新） | `onOpenMessageDetail(message)` | `openPanelTab("message", {messageId, snapshot: message})` |
| `m.file` 文件卡片点击（可预览类型）/ 消息详情附件「预览」（新） | `onOpenFilePreview(message, {url,name,mimetype,size})` | `openPanelTab("file", {messageId, attachment})` |
| 搜索结果「详情」次级按钮（S3） | `onOpenMessageDetail(result.message)` | 打开/替换 `message` 页签（快照） |
| 快捷键 `Ctrl/Cmd+Shift+F` | 同「搜索」入口 | 见 §7.11 |
| 快捷键 `Ctrl/Cmd+Shift+\` | 同「面板」按钮（有页签时） | 见 §7.11 |

- **打开时焦点规则**：`search` → 聚焦搜索输入框；`message`/`file`/`thread`/`activity` → 聚焦面板标题（`<h2 tabIndex={-1}>`，屏幕阅读器读出上下文）并让 `aside` 可用 `aria-labelledby` 关联；从折叠/关闭状态打开时才移动焦点，重复点击已激活页签的入口不抢焦点（搜索按钮除外，它聚焦输入）。
- **关闭/切换**：`×` = 关闭当前页签（docked/overlay/sheet 统一）；`tabs` 为空 → 面板关闭并恢复聊天区整宽（overlay/sheet 收起回聊天）；关闭后焦点优先级：触发元素（若仍在 DOM）→ 会话头「面板」按钮（若仍在）→ 会话头「搜索」按钮 → 主聊天区（`#main`）。关闭非激活页签不移动焦点。折叠/收起（docked/overlay chevron、sheet「返回会话」、会话头「面板」/快捷键）保留页签与状态；`×` 与面板内 Esc 才关闭页签（§4.4、§7.11）。
- **页签切换**：点击/键盘（←/→/Home/End）仅改 `activeTabId`；DOM 中所有打开的页签内容保持挂载、非激活 `hidden`；`aria-selected`/`aria-controls`/`aria-labelledby` 正确对应。
- **会话头按钮状态**：`搜索` 在 `open && activeTabId==="search"` 时加 `on` 类与 `aria-expanded="true"`（其余 false）；`面板` 按钮 `aria-expanded={open}`；`活动` 按钮 `aria-expanded={open && activeTabId==="activity"}`。
- **响应式行为**：见 §4.2/§4.3 与 §7.10。

### 7.2 「讨论」页签（Thread 迁移）

- 内容 = 现有 `ThreadPanel` 的列表/根消息/「加载更早」/空态（「还没有回复，开始讨论。」）/回复输入框 + 发送（`ThreadPanel.jsx:48-133`），原 `<aside class="thread-panel">` 与自带头部/关闭按钮由宿主 header 接管；轮询 2s 保留，但仅在「面板展开且该页签激活」时运行（折叠/切走时暂停，返回时立即拉一次）。
- 头部标题「讨论」，副标题/根消息标签显示根消息作者（原 `.thread-root-label`）；`×` 关闭即卸载并停止轮询（等价原 `onClose`）。
- 新增可选 `focusMessageId`（S3 搜索命中线程回复时）：拉取到该回复后滚动并高亮 2.5s（复用 `.focus` 样式）。
- 失败/错误：加载失败显示 inline error + 重试（保留原 `form-error` 位置语义）；发送失败保留输入并可重试（保持原 `ThreadPanel.submit` 行为；发送中禁用按钮）。
- 移动端：sheet 全屏显示；「返回会话」收起 sheet 并保留讨论页签与状态（可从会话头「面板」重开）；`×` 关闭当前页签（最后一个 → 关闭 sheet 回聊天）；根消息较长时在 sheet 内自然滚动。

### 7.3 「活动」页签（Agent 活动迁移）

- 内容与旧浮层等价：标题「Agent 活动」+ 计数（「N 个在跑」/「全部空闲」）+ 行（头像、显示名、状态：执行中/思考中/异常/空闲、工具详情、每行「停止」按钮）；数据由 `deriveAgentOverview` 产出（与旧 `agentOverview` 完全同源：`room.members` × `agentsById` × `activity.states` × `live` × `messages`）。
- 头部「活动 N」计数与页签徽标共用 `workingCount`；无在跑 agent 时仍可打开（显示「全部空闲」与每人的上次消息摘要/「等待消息」）。
- 面板标题可由宿主显示为「Agent 活动」+ 「N 个在跑」；页签短标题「活动」。
- 不再渲染旧 `.agent-activity-panel` 浮层；`ChatView` 的「停止」全部按钮（`workingCount>0 && onInterruptAgent` 时的头部「停止」）保留原样。
- 与线程/搜索共存：同一房间可同时有 `activity` + `search` 页签，切换不中断轮询/数据刷新（`deriveAgentOverview` 随 `App` props 更新）。

### 7.4 「消息详情」页签

**数据来源**：`message = messageById.get(messageId)`（已加载消息，实时更新：已读/回应/编辑/撤回都随 `messages`/`reactions` props 刷新）；若不可得，退到 `snapshot`（打开时传入的 `messageView`，来自搜索结果等），并标注「该消息不在当前已加载窗口，部分详情（已读/回应）可能不完整」。

**展示区块**（无则省略）：
1. 头部信息：头像、显示名、`@name`、角色/运行位置（如在 `agentsById` 中）、完整时间（本地 `toLocaleString`）。
2. 正文：复用消息渲染（文本 Markdown/emoji-only/媒体；`redacted` 显示「消息已撤回」占位；`m.file` 显示文件名/大小 + 「预览」「下载」；图片显示缩略图可点击打开现有 lightbox 或「在聊天中查看」）。
3. 状态：已编辑、`replyTo` 父消息摘要（按钮 → 定位/打开其详情）、`threadId`/线程回复数（按钮「打开讨论」）、`taskId` 任务卡（按钮 → `onOpenTask`，跳工作台，现有行为）、`turnId` 存在时「查看过程」按钮（打开 `TurnTraceModal`）。
4. 已读回执明细：当 `message.delivery` 存在，列出 `已读 x/y` 与每个成员的 `read/unread` 状态（来自 `delivery.statuses`；`targeted` 同理）；无 delivery 不显示。
5. 回应：当前 room 的 `reactions[message.id]` 列表（emoji + 计数 + 谁）；可复用现有 `onReact`/`onUnreact` 切换自己的回应（保持与聊天一致，可选 MVP 可只读展示；推荐可切换）。
6. 操作行：`复制文本`、`复制链接`、`回复`（→ `replyRequest`，dock 下聚焦主输入框并带入引用；overlay/sheet 下先折叠面板再聚焦）、`在会话中定位`（→ `onJump` 规则同 §7.7）、`讨论`（→ thread 页签，root=该消息）、`查看过程`（有 `turnId`）。**不在此重复「编辑/撤回」**（保留在消息菜单，避免两处确认框/权限重复；P1 可加）。
7. 快照模式操作：仅显示快照可得字段 + 「加载并定位」（触发 §7.7 有界回填；成功后 `messageById` 有值自动升级为完整详情）+ 「复制文本」「复制链接」。

**空/错误态**：目标消息不存在且无快照 → 空态「消息不可用或已被清理」+ 关闭按钮；`redacted` → 撤回占位 + 元信息；回填失败 → 提示（不留在加载中）。

### 7.5 「文件预览」页签

**触发**：`m.file` 文件卡片（`ChatView.jsx:191-208`）对可预览类型（`text`/`pdf`）：主点击打开文件预览；卡片右侧增加独立「下载」链接（保持 `download` + `target=_blank`，带 `rel="noreferrer"`）。对 `blocked`/`download-only` 类型保持原整卡 `<a download>` 行为（不提供预览入口）。消息详情附件行提供「预览」「下载」两个按钮（可预览类型才显示「预览」）。图片/音频/视频**不进**文件预览（保持 lightbox / 内联播放）。

**类型判定**（`resolvePreviewKind`，纯函数，表驱动）：

| 判定顺序 | 条件 | kind | 行为 |
| --- | --- | --- | --- |
| 1 | MIME 为 `text/html`、`application/xhtml+xml`、`image/svg+xml` 或扩展名 `.html/.htm/.xhtml/.svg` | `blocked` | **不内联**；显示「出于安全考虑不预览 HTML/SVG」+ 元数据 + 下载 |
| 2 | MIME `application/pdf` 或扩展名 `.pdf` | `pdf` | iframe 指向 `/api/media?uri=…`（`title=文件名`）+「新标签打开」「下载」兜底 |
| 3 | `size > 512 KiB`（或未知大小且无 `Content-Length` 时按读取上限处理） | `download-only` | 「文件过大（>512KB），请下载查看」+ 元数据 + 下载 |
| 4 | MIME `text/*`（除上）或 `application/json`/`application/xml`/`application/yaml` 或扩展名 `.md/.markdown/.txt/.log/.json/.csv/.tsv/.yaml/.yml/.xml/.ini/.conf/.js/.mjs/.cjs/.ts/.tsx/.jsx/.py/.sh/.ps1/.sql/.css/.toml` | `text` | `fetch(/api/media?uri=…)` → 检查 `content-type`/大小 → `res.text()`（UTF-8）→ `<pre class="rp-file-text">`；含复制按钮 |
| 5 | 其他（二进制/未知） | `download-only` | 元数据卡（名称/大小/类型）+ 下载 |

**抓取与状态**：
- `text`：`AbortController`；超时 15s；HTTP 失败映射（401 触发全局登出由 `api` 层处理；403/404 →「无权访问或文件不存在」；413 →「文件过大，请下载」；网络 →「加载失败，请重试」）；`res.text()` 后用长度再校一次上限（>512 KiB 转为「过大，请下载」但不显示截断内容）；渲染为 React 文本节点（`<pre>{text}</pre>`），保留换行、`overflow-wrap:anywhere`、`white-space:pre-wrap`、最高 `max-height:none` 由面板内容区滚动。
- `pdf`：`<iframe class="rp-file-pdf" title={name} src={mediaSrc(url)} />` 占满内容区；加载失败无法可靠探测 → 始终显示顶部条「若无法显示，请使用 新标签打开 / 下载」；`sandbox` 属性不设置（Chrome/Firefox 内置 PDF 查看器在 sandbox 下可能拒绝渲染；内容由 `/api/media` 的 `Content-Type`/`nosniff`/CSP `default-src 'none'; sandbox` 约束；PDF 不作为同源 HTML 执行）。
- `download-only`/`blocked`：静态卡片（`Icon file`、文件名、大小、类型、原因说明、`下载` 链接 `<a href=mediaSrc download=name>`）。
- loading：骨架条 + 文件名（`aria-busy="true"`，`role="status"` 文案「正在加载文件…」）。
- 错误：inline error + 「重试」按钮（重新发起 fetch；不重新打开页签）。
- 竞态：同一 `file` 页签打开新文件时，旧请求 abort；仅在 `attachment.url === 当前 payload.url` 时写入结果。
- 关闭/切换/切房：abort 进行中的 fetch；不缓存文件内容到 localStorage。

**安全**：内容一律视为不可信数据；不用 `dangerouslySetInnerHTML`/`innerHTML`/`srcdoc`/`blob:` HTML；`/api/media` 既是数据源也是权限边界（同源 cookie 鉴权 + 房间成员检查在服务端）；预览只读 GET，不写审计、不改消息。`blocked` 不允许「在 iframe 中渲染」的旁路。

### 7.6 「会话内搜索」页签（S3）

**界面**：
- 顶部搜索行：`<input type="search" aria-label="在会话内搜索">` + 「搜索」按钮（`Enter` 提交）；清空（×）按钮；下方一行说明「仅搜索当前会话的可见历史（最多每次 20 条）」。
- 状态：`idle`（空查询：提示文案 + 示例）、`loading`（保留输入可编辑；结果区显示骨架/「搜索中…」）、`success`（结果列表 + `服务端命中 total · 已显示 n` + 「加载更多」）、`empty`（「没有找到包含「q」的消息」+ 提示换关键词；说明「结果来自 Matrix 搜索与最近消息扫描」）、`error`（inline error + 重试；保留查询）。
- 结果行：头像 + 发送者显示名 + 时间（`timeShort`）+ 1–3 行片段（命中词 `<mark class="search-hit">` 高亮；长文本截断；含附件的结果显示 `[文件] 名称` 等既有 `previewLabel` 语义）+ 线程标记（`threadId` 非 `main` 时显示「讨论」小徽标）+ 右侧两个操作：主点击整行=「跳转定位」，次级小按钮「详情」= 打开消息详情（快照）；当前已定位结果行加 `.active`/`aria-current="true"`。
- 分页：「加载更多」用 `nextCursor`（仅 Matrix 搜索提供的游标）；无游标时按钮不出现，底部提示「已显示最近 N 条匹配；更早历史由服务端搜索索引覆盖」。
- 请求规则：不在输入时逐键请求（Enter/按钮/加载更多触发）；新查询/切房/关闭页签时 `AbortController.abort()` 并忽略迟到响应（用请求序号比较）；重复提交同 query 不并发；`limit` 固定 20（`deep` 开关不做，留给 `R-SEARCH-01`）。
- 无新状态：`RoomSearchPanel` 状态只在组件内；切房/关闭/刷新清空。
- **接口**：`api.search(q, { roomId, cursor, limit })` → `GET /api/search?q=…&roomId=…&limit=…[&cursor=…]`（§8.1）。

**跳转规则**（`App.onJumpToSearchResult(result)`）：
1. 若 `result.message.id` 在已加载 `messages` 中 → 触发 `focusRequest` 滚动 + 高亮；docked 保持面板打开；**overlay/sheet 先折叠面板**（§4.2/§4.3）再高亮；结果行设为 active。
2. 否则若 `result.message.threadId` 存在且非 `"main"`（线程回复）→ 走 §7.7 线程定位：先确保根消息可用（在已加载消息或回填找到），打开/激活 `thread` 页签并带 `focusMessageId = result.message.id`；`ThreadPanelContent` 轮询拿到回复后滚动高亮；根消息找不到 → 在搜索面板内提示「无法打开讨论：原消息不在当前可见历史」。
3. 否则（主时间线但不在已加载窗口）→ 有界回填（§7.7）→ 找到则滚动高亮；找不到/达到上限 → 搜索面板内 inline 提示（不弹全局错误，不丢结果列表）。

### 7.7 跳转定位与历史回填（S3）

- **`loadUntilMessage(roomId, messageId, { maxPages = 10 })`（App 内）**：循环调用现有「加载更早」等价接口 `api.messages(roomId, { from: historyNext, limit: 100 })` 并 `mergeMessages` 合并；每页后检查 `messages` 是否含目标（以刷新后 ref 为准）；命中即停；`next` 为空或达到 `maxPages` 即停；返回 `{ found, pages, exhausted }`。
- 约束：仅在当前 `activeRoomId === roomId` 时应用结果；切换房间/关闭/新查询通过一个 `jumpSeq` 取消（每次新跳转递增；异步返回后若序号过期或房间已变则丢弃）；加载期间按钮/结果行显示「正在定位…」且禁用重复触发；不影响常规 1.5s 轮询与已有 `historyNext` 语义（回填会推进 `historyNext`，等价多次点「加载更早」——这是预期副作用，记录在验收）。
- 成功后：设置 `focusRequest={id, nonce:nonce+1}` → `ChatView` effect 滚动到 `[data-id]` 并加 `.focus` 2.5s（同一条可反复触发）；`block:"center"`；若消息行被其他浮层遮挡（dock 下无覆盖；消息菜单已关闭）正常可见。
- 失败提示：`exhausted` → 「消息不在已加载历史中（可能更早或已被清理）」；404/错误 → 「定位失败：<原因>」+ 重试（重试重跑一次，最多一次）。
- 线程回复定位：`ThreadPanelContent` 接受 `focusMessageId`，在 `messages`（回复列表）加载后查找并滚动高亮；若首次轮询未含（分页只取最近 100 条）→ 支持「加载更早」或提示「该回复在更早的讨论记录中」；根消息回填耗尽/找不到时在搜索面板内明确提示，不静默；验收按 T-TP-21。

### 7.8 与现有交互的关系（不改变的行为）

- **决策托盘**：仍在主聊天 composer 上方，不在面板内；搜索/详情/预览不改变 tray 计数与交互（`ChatView.jsx:1745-1825`）。
- **图片 lightbox / 房间设置 / TurnTrace**：仍是 modal（在面板之上）；面板在 modal 打开时保持不动；`Ctrl/Cmd+Shift+F`/`Ctrl/Cmd+Shift+\` 在这些层打开时不触发（复用 `App.jsx:277-287` 的 `dialogOpen` 检测，`.right-panel` 不参与该检测）。
- **消息菜单**：保留全部既有项与顺序语义；「查看详情」放在「讨论」之后/「复制链接」之前（顺序可调，验收只要求存在且可键盘到达）；菜单关闭后焦点回触发处（现有逻辑）。
- **键盘菜单**：消息行 `role="group"` + `ContextMenu`/`Shift+F10` 仍触发；「详情」行内按钮为独立 `<button>`，`Tab` 可达，不影响行 `onKeyDown`（`event.target === event.currentTarget` 守卫）。
- **`m.image`/`m.audio`/`m.video`**：完全不变；`m.file` 仅对可预览类型的点击行为改变 + 增加下载按钮（见 §7.5、§12 Q9）。
- **输入框/草稿/附件**：完全不变；回复请求仅复用 `setReplyTarget`。

### 7.9 与 `R-UI-01` / `R-SEARCH-01` 的边界与联动

| 主题 | 归属 | 本设计的关系 |
| --- | --- | --- |
| 侧栏分组（会话/工作/协作/管理/设置）、⌘K 命令栏、工作台 tabs、收件箱、设置分组、S2/S3 风格 | `R-UI-01` | 不改；右面板只存在于会话视图；新增按钮在 `chat-head-right` 内，不与侧栏/顶部命令栏冲突 |
| 主题/皮肤 tokens | `R-UI-01` 阶段 1（已实现） | 面板只用现有 tokens，自动适配 light/dark/warm × cyan/rose/compact |
| 全量搜索 API（筛选/跨会话/分页/历史） | `R-SEARCH-01` | 会话内搜索是搜索能力的一个 UI 消费端；MVP 仅扩展 `roomId` 作用域；`RoomSearchPanel` 后续接 `R-SEARCH-01` 的筛选/跨会话接口时保持同一布局与状态机；不另建索引/独立搜索实现 |
| 搜索结果跳转与消息定位 | 本设计提供 `focusRequest` + 有界回填 | `SearchView`/`MentionsView`/`InboxView` 可复用同一 `focusRequest`（P1；不改变现有 `openSearchResult` 外部行为） |
| 移动端底栏/抽屉 | `R-UI-01` 阶段 4 / 现有实现 | sheet 覆盖聊天区；不改底栏项目；抽屉与 sheet 互斥 |
| 主题与外观设置入口 | `R-UI-01` | 不在面板内新增主题控件 |

### 7.10 响应式与移动端细则

| 视口 | 模式 | 面板呈现 | 主聊天 | 跳转行为 | 焦点/关闭 |
| --- | --- | --- | --- | --- | --- |
| ≥1120px | docked | 网格第 3 轨，宽 `var(--rp-width)`；6px 拖拽条 | 保持 ≥380px | 保持面板打开；滚动+高亮 | `role="complementary"`（或 `region`）；非模态，不锁焦点 |
| 861–1119px（含 1100–1119） | overlay | 绝对定位覆盖聊天右侧，`min(420px, 100%)`，阴影+左边界，无遮罩 | 布局不变（全宽） | 先折叠面板（保留状态） → 滚动+高亮 | 非模态；折叠（chevron）= 收起并保留页签/状态；Esc 与 `×` = 关闭当前页签（最后一个 → 收起面板）；焦点回触发点 |
| ≤860px | sheet | 绝对定位铺满聊天区，`z-index:8`；`role="dialog" aria-modal="true"` + `aria-labelledby` | 被覆盖；`.chat` 加 `inert`（不支持则焦点陷阱）；轮询继续 | 先收起 sheet（保留状态）→ 回到聊天并滚动+高亮 | 复用 `App.jsx:211-266` 模式：记录触发、Tab 陷阱；「返回会话」收起并保留页签/状态；Esc 与 `×` = 关闭当前页签（最后一个 → 关闭 sheet）；关闭后归还焦点；底栏保持隐藏 |

- 跨断点：`useMediaQuery("(min-width: 1120px)")` 与现有 `isMobile` 决定 `mode`；视口变化时仅切换呈现，`tabs/activeTabId/宽度` 保留；从 docked 切到 overlay/sheet 时若面板打开不丢内容；从 overlay/sheet 切到 docked 面板以停靠形态显示。
- 移动端头部拥挤：会话头新增 2 个图标按钮（搜索、面板[有页签时]）。实现时在 390×844 走查 chat-head 是否横向溢出：若溢出，优先隐藏 `.head-action-label` 文本（仅图标，保留 `title`/`aria-label`）但不得删除按钮；若现有浏览器验收断言依赖文本，则改为把「搜索/面板」收进一个 `⋯` 溢出菜单。两种都不改变桌面行为。

### 7.11 键盘与焦点

| 场景 | 行为 |
| --- | --- |
| `Ctrl/Cmd+Shift+F`（全局，仅 chat 视图有 `activeRoom` 时；`dialogOpen` 时不触发；`isComposing`/`repeat` 忽略） | 打开/激活会话内搜索并聚焦输入；`preventDefault` |
| `Ctrl/Cmd+Shift+\`（同上；仅当 `tabs.length>0`） | 折叠/展开面板；`preventDefault` |
| 拖拽条键盘（仅 docked 渲染；聚焦 `role="separator"`, `tabIndex=0`） | `←`/`→` 减/增 16px；`Shift+←/→` 48px；`Home` 320；`End` = 当前 `effectiveMax`（1120px 视口 = 406px，≥1274px = 560px）；`Enter`/`dblclick` 重置 380；每次步进/End/重置都夹到 `[320, effectiveMax]`（聊天区始终 ≥380px）；`aria-valuemin=320`、`aria-valuemax=effectiveMax`、`aria-valuenow` 实时更新；`onCommit` 把当前有效宽度（夹到 320–560）写为 `storedWidth` 并落盘（键盘步进后立即）；窗口 resize 只重算 `effectiveWidth`，不改写已存值 |
| 页签条（`role=tablist`） | `←/→` 移动并激活（自动激活）；`Home/End` 首尾；`Tab` 进入激活 tabpanel 内容 |
| 面板内 `Esc` | 焦点在搜索输入且查询非空 → 清空查询（保持面板）；在搜索输入且为空 → 关闭当前页签/面板；其他位置 → 关闭当前页签（docked/overlay/sheet 同；最后一个页签 → 面板/覆盖/sheet 关闭回聊天）；事件不冒泡到全局（`onKeyDown` 在面板根节点处理，`stopPropagation`），不影响 modal/菜单的 Esc |
| 折叠 | 焦点移到会话头「面板」按钮（若不可用则「搜索」按钮） |
| 关闭页签（×） | 激活项被关 → 焦点移到新激活页签（`tab`）或面板标题；最后一个 → 归还规则（§7.1） |
| 打开面板 | 搜索 → 输入框；其他 → 面板标题 `tabIndex=-1`；不把焦点移出面板之外的其余聊天 |
| sheet 打开 | 焦点进入 sheet 标题/第一个控件；Tab 循环；关闭后 rAF 归还触发元素 |
| 触发元素已卸载（如从消息菜单打开后菜单关闭） | 关闭时回退到会话头「面板」→「搜索」→ `#main` |

### 7.12 空/加载/错误态矩阵

| 内容 | 空态 | 加载态 | 错误态与重试 | 不可用/降级 |
| --- | --- | --- | --- | --- |
| 面板（无页签） | 不渲染 | — | — | — |
| 讨论 | 「还没有回复，开始讨论。」（现有） | 首次拉取「加载中…」/「加载更早」按钮 loading | 拉取/发送失败提示（现 `form-error` 语义）+ 重试/重发保留输入 | 根消息不可得 → 提示并允许关闭 |
| 活动 | 无在跑：「全部空闲」+ 每行空闲态/等待消息 | 随现有 bootstrap（无额外 loading） | 无（数据由 App 驱动） | 成员列表为空 → 「暂无 agent 成员」 |
| 消息详情 | 无目标/无快照 → 「消息不可用或已被清理」+ 关闭 | 回填中「正在定位…」 | 回填失败提示 + 重试（一次） | 快照模式标注部分详情不可得；redacted 占位 |
| 文件预览 | —（总是有目标） | 骨架 + 「正在加载文件…」（`aria-busy`） | 403/404/413/网络 → 映射文案 + 重试 | 过大/二进制/HTML/SVG/PDF 失败 → 下载兜底卡 |
| 会话内搜索 | 空查询引导 | 「搜索中…」骨架/条 | 搜索失败 inline error + 重试（保留 query） | 无结果空态；无 cursor 提示；Matrix 不可用时服务端 `source:"scan"` 仍返回本地结果（扫描窗口内的主时间线 + 线程回复，§8.1） |
| 跳转/回填 | — | 结果行/按钮「正在定位…」 | 定位失败提示 + 重试（一次） | 超 10 页/无更多 → 「不在已加载历史中」 |
| 整个面板请求失败（如房间被删） | — | — | toast（现有 `notify`）+ 关闭面板 | 切房/房间消失时 effect 自动重置 |

## 8. 接口契约与数据来源

### 8.1 `GET /api/search` 扩展：可选 `roomId` 作用域（S3，唯一服务端变更）

**请求**（`web/src/api.js` 的 `search(q, { roomId, cursor, limit })` 透传）：

```
GET /api/search?q=<term>[&roomId=<roomId>][&limit=<1..100>][&cursor=<opaque>][&pages=<1..5>]
```

| 参数 | 说明 |
| --- | --- |
| `q` | 必填关键词（trim 后为空：若 `roomId` 合法则返回空结果集 `{query:"",results:[],total:0,hasMore:false}`；若同时带非法/无权 `roomId` 仍先按房间校验返回 404） |
| `roomId` | 可选；存在时限定只搜索该房间。向后兼容：缺省时行为与当前完全一致 |
| `limit` | 1–100；默认沿用现状 50（面板传 20） |
| `cursor` | 不透明游标（现有 Matrix `nextBatch`）；客户端在换查询/换房间/刷新时丢弃，不跨作用域复用 |
| `pages` | 本地有界扫描页数 1–5（默认 1；面板传 5 即最多最近 500 个房间事件，同时覆盖主时间线与线程回复）；`roomId` 存在时只扫描该房间 |

**权限与作用域（服务端硬校验，不能只靠前端）**：

1. 带 `roomId` 时先查 `store.room(roomId)`；房间不存在、跨租户或 `authEnabled && !canAccessRoom(authUser, room)` → 统一 `404 {error:"room not found"}`（与“不存在”不可区分，不泄露存在性）。
2. Matrix 搜索结果：**始终用 `m.roomId === roomId` 后过滤**（即使向 Matrix 搜索传 `room_id` 过滤，也不依赖服务端支持）；`canAccessRoom` 与 viewer `clearedAt` 过滤沿用现状。
3. 本地扫描：`roomId` 存在时只调用 `roomMessagesPage(roomId, { limit: 100, from, viewer: authUser })` 循环 `pages` 页；**每页同时收集 `chunk.messages`（主时间线）与 `chunk.threadMessages`（该页事件窗口内的线程回复，`threadId !== "main"`）**——现有 `roomMessagesPage()`（`app/server.mjs:2882-2889`）把线程回复与主时间线分开放；两者都过 `clearedAt` 过滤（`visibleMessages`），线程回复再经 `messageView(m)` 输出（保留 `threadId`，供面板「讨论」标记与 §7.6/§7.7 跳转规则使用）；同一 `room|id` 只收一次（与 Matrix 结果共用 `seen` 去重）。不需要额外 `getThread` 请求，代价是只覆盖本次扫描窗口（最近 `pages×100` 个房间事件）；窗口外的更早线程回复在 Matrix 不可用时不可见（已知边界，见下方「限制」）。**不存在 `roomId` 时保持现状**：只扫描主时间线、行为逐字段不变（全局搜索的线程回复覆盖留给 `R-SEARCH-01`）。
4. 响应形状不变：`{ query, results: [{ room: {id, kind, name}, message }], total, visible, nextCursor, hasMore, pages, source, limit }`；线程回复以 `message.threadId !== "main"` 区分（不新增字段）；去重键仍 `room|id`，按 `message.createdAt` 倒序。
5. `total`：带 `roomId` 时必须是作用域内口径——仅当 Matrix 侧确实按房间过滤（`room_id` 生效）时采用其房间内 `count`；否则 `total = visible`（`combined.length`），避免把全站命中数当成本房间命中数。
6. `source`：`"matrix+scan"` 或 `"scan"`（Matrix 失败时扫描兜底，现有语义）。
7. 不写审计、不改状态、无持久化（沿用 `GET` 语义）。
8. 回归：不带 `roomId` 的既有响应与过滤逐字段不变（现有全局搜索测试 + 新增对照测试）。

**限制与已知取舍**：仍不建索引；Matrix 索引有延迟（由本地有界扫描补最近窗口，现状语义）；`nextCursor` 只覆盖 Matrix 结果，本地扫描结果在首次加载即返回；更早历史（含更早的线程回复）依赖 Matrix 搜索可用性——Matrix 不可用时，线程回复只在最近 `pages×100` 个房间事件窗口内可见（默认 `pages=5` 即最近 500 个事件；面板不承诺全量历史，空态/说明行按 §7.6 文案）。筛选（发送者/时间/类型）与跨会话由 `R-SEARCH-01` 后续通过向后兼容的新参数扩展，本面板先预留 `RoomSearchPanel` 的查询适配层（`api.search` 单一入口，未来替换/扩展不牵动布局）。

### 8.2 `GET /api/media`（不变）

- 文件预览复用现有 `/api/media?uri=<mxc>`：鉴权、房间成员/租户校验、Range、`Content-Type`、`Cache-Control`、`X-Content-Type-Options: nosniff`、`CSP default-src 'none'; sandbox` 均保持现状；不新增参数、不改响应头、不增加代理端点。
- 客户端约束：仅 `text` 类用 `fetch` + `res.text()`（≤512 KiB，超时 15s，`AbortController`）；PDF 用 `<iframe src>`；不把媒体 URL 写入 `localStorage`。

### 8.3 无新增持久化 / 审计 / 配置

- 不新增 `state.json` 字段、`localStorage` 键（除 `agentim.rightPanel.width`）、服务端环境变量、feature flag 或审计事件；不写消息、不触发 turn/唤醒。
- 前端唯一新增持久化：`localStorage["agentim.rightPanel.width"]`（数值字符串，校验+夹取；失败静默降级为内存值）。

### 8.4 数据来源与刷新

| 内容 | 数据源 | 刷新/一致性 |
| --- | --- | --- |
| 讨论 | `api.thread(roomId, rootId, {limit,from})`（现有接口）；回复发送走 `api.send(..., threadRoot.id)`（现有） | 页签激活且面板展开时 2s 轮询（现状）；折叠/切走暂停，返回立即拉一次 |
| 活动 | `App` 现有 `data`/`messages`/`live`/`activity` + `deriveAgentOverview` | 随 `App` 的 2.5s bootstrap、1.5s 消息轮询、SSE `live` 更新；无新请求 |
| 消息详情 | `messageById`（`App.messages`）优先，`snapshot` 兜底；`reactions[roomId][messageId]`（现有）；`TurnTraceModal` 自取 `api.turn`/`api.turnEvents` | 随 `messages`/`reactions` 实时更新；无新轮询 |
| 文件预览 | `GET /api/media?uri=`（现有） | 打开/切换文件时拉取；无轮询；关闭/切换 abort |
| 会话内搜索 | `GET /api/search?q=&roomId=&limit=&cursor=&pages=`（S3 扩展） | 仅提交/加载更多时请求；无轮询；新查询/关闭/切房 abort |

### 8.5 P1 候选端点（不在本设计范围）

- `GET /api/rooms/:roomId/messages/:messageId`（成员/租户校验，返回 `messageView` + delivery + reactions）：用于「消息详情」在不加载整页历史的情况下取完整单条详情、以及深链定位；MVP 用已加载消息 + 快照兜底，不实现。若 `R-SEARCH-01` 先落地可复用。

---

## 9. 失败模式、边界与降级

| # | 场景 | 预期行为 | 验证 |
| --- | --- | --- | --- |
| F1 | 面板打开时切房 | `useEffect([activeRoomId])` 重置 `rightPanel` 为空；上一个房间的请求（搜索/预览/线程轮询）abort/卸载；不闪现旧房间内容 | T-TP-08 |
| F2 | 面板打开时房间被删/退出/隐藏/清理历史（`clearRoomHistory`） | 现有路径把 `activeRoomId` 置空并清 `messages`；面板随 `activeRoomId` 变化重置或关闭；清空历史时若面板内容是搜索/详情，结果失效 → 关闭相关页签或提示「聊天记录已清空」不崩溃 | T-TP-09/25 |
| F3 | 搜索结果目标不在已加载窗口 | 有界回填（≤10 页）→ 命中定位；耗尽/超限 → 明确提示，按钮恢复可用，不无限加载 | T-TP-20 |
| F4 | 搜索结果目标已被撤回/清理/不可见 | 回填后找不到或 redacted → 提示「消息不可用」；不报错、不卡「正在定位…」 | T-TP-22/25 |
| F5 | 回填期间用户切房/新查询/关闭面板 | `jumpSeq` 递增或页面切换后丢弃迟到响应；已合并的旧消息不串到新房间（`App.messages` 本就按 `activeRoomId` 重置） | T-TP-20 |
| F6 | 搜索 API 失败 / Matrix 不可用 | 服务端已有 scan 兜底（`source:"scan"`），`roomId` 作用域下同时扫描主时间线与窗口内线程回复；窗口外线程回复不可见属已知边界（§8.1）；客户端 error 态 + 重试；换查询 abort 旧请求；迟到响应不覆盖新查询 | T-TP-16/17/21/37 |
| F7 | `cursor` 失效/跨查询复用 | 客户端在换查询/换房间重置 cursor；服务端对无效 cursor 的现有错误/空结果行为不导致崩溃，展示错误+重试 | T-TP-18 |
| F8 | 预览文件 403/404/413/网络失败/超时 | 对应文案 + 重试；不显示半截错误 HTML；不把失败内容写入 DOM | T-TP-26 |
| F9 | 预览 HTML/SVG/可执行内容 | `blocked`：不内联、不 `srcdoc`、不 blob 渲染；仅下载 | T-TP-27/28 |
| F10 | 预览文本超 512 KiB 或二进制伪装文本 | 大小上限检查（fileInfo.size 与读取后长度）+ `content-type` 判定；超限/解码失败 → 下载兜底卡（不展示乱码） | T-TP-26/27 |
| F11 | 同一文件页签连续切换文件（慢请求后返回） | 旧请求 abort + 校验当前 payload url 才写入；不会旧文件覆盖新文件 | T-TP-29 |
| F12 | 线程轮询与折叠/切页签 | 仅激活且展开时轮询；折叠/切走暂停、返回立即拉一次；关闭卸载；不泄漏 interval | T-TP-10/05/36 |
| F13 | 视口跨断点（docked↔overlay↔sheet；边界 1119/1120、860/861） | 模式切换即时生效（861–1119 为 overlay，≤860 为 sheet）；页签/内容/宽度保留，宽度按 `effectiveMax` 重算但不改写已存值；sheet 打开时焦点陷阱与 `inert` 生效、关闭后归还；无白屏/横向滚动 | T-TP-15/14 |
| F14 | `localStorage` 不可用/写入失败/值损坏 | `try/catch`；值非数字/越界 → 默认 380 或夹取；本次会话用内存宽度，不抛错、不阻塞面板 | T-TP-04 |
| F15 | 连续快速打开不同内容 | 纯函数状态迁移同步；最后一次动作生效；页签顺序稳定；无重复页签 | T-TP-07 |
| F16 | 关闭页签后焦点丢失（触发元素已卸载） | 按 §7.11 回退到「面板」→「搜索」→ `#main`；不落到 `body` | T-TP-05/30 |
| F17 | 移动端 390px 头部溢出 / 键盘弹出 | 走查确认无横向溢出；输入聚焦时 sheet 采用 `100dvh`/`grid` 布局，回复框仍可见；溢出按 §7.10 兜底 | T-TP-33 |
| F18 | 模态/lightbox/命令栏与面板并存 | 模态在面板之上；快捷键在 modal 打开时不触发；面板内容不因打开 modal 被卸载 | T-TP-30/34 |
| F19 | 服务端现有全局搜索/媒体兼容 | 不带 `roomId` 行为不变；`/api/media` 未改；现有搜索/附件/线程测试与 `browser-functional` 全过 | T-TP-34/37 |
| F20 | 兼容旧房间/旧消息（无 `delivery`、无 `turnId`、无 `fileInfo`） | 消息详情缺字段就省略区块；文件预览缺 mimetype 时按扩展名判定，缺 size 时尝试 fetch 后在长度上限内处理；不报错 | T-TP-25/27 |

---

## 10. 验收矩阵

> 方式说明：**U** = `app/test/right-panel.test.mjs` 纯函数单测（node 自带 test runner，直接 import `web/src/lib/*.mjs`，与 `app/test/decisions.test.mjs` 同模式）；**R** = `app/test/search-room-scope.test.mjs` 路由/服务端测试（S3）；**B** = `scripts/browser-functional.mjs` CDP 走查（在现有断言上新增，不改旧断言语义）；**V** = `npm run verify`（app+engine+ESLint+Prettier+web build）。全部必选；评审接受后才拆分实现。

| ID | 场景与断言 | 方式 |
| --- | --- | --- |
| T-TP-01 | docked（≥1120）：打开任一内容后 `.chat-wrap` 三轨（chat / 6px resizer / panel）；面板宽 = 有效宽度；聊天 ≥380px；无横向滚动条 | B |
| T-TP-02 | 拖拽 resizer：宽度在 `[320, effectiveMax]` 内实时变化（1120px 视口上限 406px；≥1274px 上限 560px）；聊天不被挤到 <380；松手写入 `agentim.rightPanel.width`（夹到 320–560）；拖拽中不触发消息列表重排 | B + U |
| T-TP-03 | resizer 键盘：`→/←` ±16、`Shift` ±48、`Home`=320、`End`=当前 `effectiveMax`（1120px 视口断言 406、聊天仍 ≥380；1274px 起断言 560）、双击/`Enter`=380；步进/End 不越过 `effectiveMax`；`aria-valuenow`/`aria-valuemax` 同步；`role="separator"` 可 Tab 聚焦；overlay/sheet 无 resizer | B |
| T-TP-04 | 宽度持久化与容错：刷新恢复；`"abc"/-1/9999/空/缺失` → 380 或夹取到边界；`localStorage` 抛错不崩；不同视口下有效宽度不超上限且不改写已存值 | U + B |
| T-TP-05 | 折叠/展开：面板头折叠 → 面板隐藏、聊天占满、焦点到会话头「面板」按钮；再点/快捷键恢复同一页签与内容状态（搜索词、结果、线程） | B |
| T-TP-06 | 页签与关闭：≥2 内容出现 tablist（`role=tab/tabpanel`、`aria-selected`）；切换保留非激活内容状态；× 关当前页签（docked/overlay/sheet 一致；多页签时激活邻居，最后页签关闭后归还焦点：触发点→面板按钮→搜索→`#main`） | B |
| T-TP-07 | 单实例：依次打开消息 B、C 仍只有 1 个「详情」页签且内容为 C；依次打开两个讨论仍 1 个「讨论」页签且新 root 生效；无重复页签 | U + B |
| T-TP-08 | 切房重置：打开面板（搜索词/详情/预览）→ 切另一房间 → 面板关闭、无旧房间内容闪现、无旧请求写回 | B |
| T-TP-09 | 房间删除/退出/隐藏/清空历史时面板不崩溃并关闭或给出提示 | B |
| T-TP-10 | 讨论迁移：消息菜单「讨论」→ 右面板「讨论」；根消息/回复/2s 轮询/加载更早/空态/发送回复/关闭等价旧 `ThreadPanel`；折叠或切页签时轮询暂停、返回立即刷新一次；旧 `.thread-panel` 外框/`.has-thread` 残留清理 | B |
| T-TP-11 | 活动迁移：会话头「活动 N」→「活动」页签；行内容/状态/工具/停止按钮与旧浮层等价；DOM 不再出现 `.agent-activity-panel` 浮层；无在跑时可开且显示「全部空闲」；每行停止与头部「停止」仍生效 | B |
| T-TP-12 | 活动切换语义：活动已激活时再点「活动」→ 关闭该页签（其他页签保留，否则面板关闭）；从其他页签点「活动」→ 切回活动 | B |
| T-TP-13 | overlay（861–1119，含 1100–1119）：面板覆盖聊天右侧 `min(420px,100%)`、无遮罩、有阴影/左边界；主聊天不重排仍全宽；折叠/Esc/× 语义同 §4.2（折叠保留状态、×/Esc 关当前页签）；搜索/定位点击先折叠面板并在主聊天高亮目标 | B |
| T-TP-14 | sheet（≤860）：全屏覆盖聊天区；底栏保持隐藏；焦点陷阱 + 背景 `inert`/`aria-hidden`，背景聊天不进入 Tab 序；「返回会话」收起 sheet 并保留页签与内容状态（会话头「面板」可重开且状态一致）；`×` 只关当前页签（多页签时 sheet 保持打开并激活邻居；最后页签 → sheet 关闭、焦点归还）；Esc 同 ×（搜索输入非空先清空） | B |
| T-TP-15 | 跨断点：面板打开时拖窗口跨 1119/1120 与 860/861（含 1100–1119 归 overlay）→ docked↔overlay↔sheet 即时切换，页签/内容/宽度保留（宽度按 `effectiveMax` 重算），无白屏/横向滚动，焦点不丢 | B |
| T-TP-16 | 搜索状态机：空查询引导；提交 loading→结果/空/错误重试；仅 Enter/按钮/加载更多触发请求（非逐键）；新查询 abort 旧请求；关闭/切房后迟到响应不写回 | B + U |
| T-TP-17 | 搜索作用域与权限：`roomId` 只返回该房间（含其线程回复）；非成员/不存在/跨租户统一 404；`clearedAt` 之前不返回（主时间线与线程回复同）；去重、倒序；无其他房间泄漏；不带 `roomId` 的既有行为回归不变 | R |
| T-TP-18 | 搜索分页：>limit 时有「加载更多」，`nextCursor` 追加去重；换查询/换房间重置 cursor；失败可重试且不丢已有结果 | R + B |
| T-TP-19 | 搜索跳转（已加载）：docked 点击结果 → 主聊天滚动到目标并高亮 ≥2.5s、面板保持；结果行 active；同一条再次点击仍重新高亮（nonce） | B |
| T-TP-20 | 搜索跳转（未加载回填）：显示「正在定位…」→ ≤10 页回填 → 命中定位；切房/新查询/关闭可取消（迟到结果丢弃）；耗尽/超限提示且按钮恢复；不无限加载 | B + U |
| T-TP-21 | 搜索命中线程回复：`roomId` 扫描（含 Matrix 不可用 `source:"scan"`）返回窗口内线程回复，`message.threadId !== "main"`、结果带「讨论」标记；点击 → 打开「讨论」页签并定位到该回复（根消息不在窗口时先有界回填）；根消息回填耗尽/找不到 → 面板内明确提示，不静默 | R + B |
| T-TP-22 | 定位目标已撤回或被清理：不崩溃，提示「消息不可用」；定位状态结束 | B |
| T-TP-23 | 消息详情（已加载）：右键菜单/长按/键盘菜单「查看详情」与行内「详情」按钮均可打开；显示发送者/时间/正文/回复引用/线程/任务卡/已读明细/回应；「查看过程」打开 `TurnTraceModal`；「回复」聚焦输入并带入引用；「定位」滚动高亮 | B |
| T-TP-24 | 消息详情（快照）：从搜索结果次级「详情」打开未加载消息 → 快照字段 + 标注部分详情；「加载并定位」成功后升级为完整详情并滚动高亮；失败提示 | B |
| T-TP-25 | 消息详情（不可用）：redacted 显示撤回占位；删除/清理目标给空态；缺 `delivery`/`turnId`/`fileInfo` 不报错、区块省略 | B + U |
| T-TP-26 | 文件预览（文本）：可预览 `.md/.txt/.json/.csv/.log` 点击/「预览」→ loading → `<pre>` 文本（保留换行、可滚动、可复制）；403/404/413/网络错误映射 + 重试；>512 KiB → 过大提示 + 下载 | B + U |
| T-TP-27 | 预览类型判定：`resolvePreviewKind` 表驱动（text/pdf/blocked/download-only；MIME 缺失按扩展名；图片/音视频不进预览）；`blocked` 的 HTML/SVG 永不内联 | U + B |
| T-TP-28 | 预览安全：无 `dangerouslySetInnerHTML`/`innerHTML`/`srcdoc`/blob HTML；PDF 仅 iframe `/api/media` + 下载兜底；预览不写库/审计/消息；不写 localStorage；文本按 React 文本节点渲染 | B + 代码评审 |
| T-TP-29 | 预览切换与竞态：文件页签内切换附件替换 payload；旧慢请求不覆盖新文件（abort + url 校验）；关闭重开重新拉取 | B + U |
| T-TP-30 | 快捷键与 Esc：`Ctrl/Cmd+Shift+F` 打开/聚焦搜索；`Ctrl/Cmd+Shift+\` 折叠/展开（有页签时）；modal/lightbox/命令栏打开时不触发；面板内 Esc 规则（搜索非空先清空→空再关；非输入区关闭）；关闭后焦点回触发点/面板按钮 | B |
| T-TP-31 | 语义/ARIA：docked/overlay `role="complementary"` 或 region + `aria-label`；sheet `role="dialog" aria-modal="true"` + `aria-labelledby`；`tablist/tab/tabpanel` 关联正确；触发按钮 `aria-expanded`/`aria-controls`；resizer `separator` + valuemin=320 / valuemax=effectiveMax / valuenow（动态）；loading `aria-busy`、error `role=alert`/`status` | B |
| T-TP-32 | 主题/皮肤：light/dark/warm × default/cyan/rose/compact 下面板文本对比度 ≥4.5:1、字号 ≥12px、无新增硬编码颜色；compact 下不破布局 | B（截图核对 + 样式检查） |
| T-TP-33 | 移动端 390×844：五类内容打开/切换/关闭均可用；无横向溢出；触控目标 ≥44px；sheet 覆盖聊天且底栏不出现；chat-head 不溢出（兜底见 §7.10） | B |
| T-TP-34 | 回归：决策托盘、输入草稿、附件上传（含分片）、图片 lightbox、音视频内联、消息菜单/键盘菜单/焦点归还、房间设置、`TurnTraceModal`、`Ctrl+K` 命令栏、线程既有行为；既有 `browser-functional` 全部检查保持通过 | B + V |
| T-TP-35 | 纯函数单测：`right-panel.mjs` 全 API 分支（含 `effectiveMaxWidth`/`stepPanelWidth` 与 `panelLayoutMode` 的 1119/1120、861/860、1100 边界）；`deriveAgentOverview` 与旧逻辑等价；`highlight` 抽出后 `SearchView` 行为不变 | U + V |
| T-TP-36 | 性能/资源：无新增轮询；非激活/折叠页签不轮询；关闭/切房 abort 请求、卸载 interval；拖拽用 rAF/仅改 CSS 变量，不使消息列表整体重渲染 | B（Performance/代码评审） |
| T-TP-37 | 服务端回归（S3）：`/api/search?roomId` 的 401/404/无权/clearedAt/分页/`total` 口径/`source`；Matrix 不可用时 `source:"scan"` 返回扫描窗口内的主时间线 + 线程回复且 `room|id` 去重；无 `roomId` 时既有全局搜索逐字段不变（仍只扫主时间线） | R + V |

---

## 11. MVP 拆分、实施顺序与迁移

### 11.1 切片（建议按序串行；同一批文件避免并行冲突）

| 切片 | 范围 | 文件（估） | 依赖 | 验收子集 |
| --- | --- | --- | --- | --- |
| **S1 面板宿主 + 讨论/活动迁移 + 布局** | `right-panel.mjs` 纯函数 + 单测；`RightPanel` + resizer；`App` 状态与动作；`ChatView` 去浮层 + 新头部按钮（搜索/面板）；`ThreadPanelContent` 重构 + `AgentActivityContent`；CSS（docked/overlay/sheet、resizer、主题 tokens）；焦点/键盘（含两个快捷键） | `lib/right-panel.mjs`（新）、`lib/room-activity.mjs`（新）、`RightPanel.jsx`（新）、`panel/*`（新）、`App.jsx`、`ChatView.jsx`、`ThreadPanel.jsx`→重构、`Icon.jsx`、`styles.css`、`app/test/right-panel.test.mjs`、`scripts/browser-functional.mjs` | 无服务端变更 | T-TP-01..12、14、15、30..36 中与 S1 相关项 |
| **S2 消息详情 + 文件预览** | `MessageDetailPanel`、`FilePreviewPanel`；消息菜单/行内「详情」入口；`m.file` 卡片预览 + 下载；`replyRequest`/`focusRequest` 转发；`resolvePreviewKind` 与预览测试 | `panel/MessageDetailPanel.jsx`、`panel/FilePreviewPanel.jsx`、`ChatView.jsx`、`App.jsx`、`styles.css`、`lib/right-panel.mjs`（preview 函数）、`app/test/right-panel.test.mjs`、`browser-functional.mjs` | S1 | T-TP-23..29、32、34..36 |
| **S3 会话内搜索 + 跳转回填** | `RoomSearchPanel`；`api.search` roomId；`/api/search` 作用域（server）；`loadUntilMessage` + `focusRequest` nonce；线程回复定位；搜索测试 | `panel/RoomSearchPanel.jsx`、`lib/highlight.js`、`api.js`、`app/server.mjs`、`App.jsx`、`ChatView.jsx`、`panel/ThreadPanelContent.jsx`、`app/test/search-room-scope.test.mjs`、`browser-functional.mjs` | S1（S2 的 `focusRequest` 可同片先落） | T-TP-13、16..22、34、36、37 |

- **MVP 定义**：三片合起来为 `R-UI-THREEPANE-01` 的 MVP（覆盖需求给的三类候选：会话内搜索、消息详情、文档预览 + 线程/活动收编与折叠/拖拽/响应式）。若排期需要先交付价值，**S1 可单独合并**（纯结构改进，零新 API）；S2 其次；S3 需 `R-SEARCH-01` 归属确认（§12 Q3）。
- **每片独立分支/PR**（分支命名按团队规范：`feat/three-pane-s1` / `feat/three-pane-s2` / `feat/three-pane-s3` 或按任务 scope 命名；基于最新 `origin/main`，一任务一分支）；由 rsi-coder 实现、rsi-reviewer 独立复核、admin 合并；前一片合并后再开下一片（同一批文件串行，避免冲突，与当前 UI 三项串行原则一致）。
- **回退**：无数据/配置迁移；每片可单独 `git revert`。S1 回退恢复旧 `.has-thread` 线程列与活动浮层；S2/S3 回退只移除对应入口与组件；`/api/search` 的 `roomId` 参数向后兼容、无 `roomId` 行为不变。不设 feature flag（不做半开状态，减少组合回归面）；若 admin 要求灰度，可把 S2/S3 的入口按钮分 PR 隐藏，但组件与测试同 PR 交付。

### 11.2 迁移清单与成本

- **线程**：`ThreadPanel.jsx` 拆成 `panel/ThreadPanelContent.jsx`（去外框/头部/关闭）；`App.jsx` 唯一 import 改为新组件；保留 `api.thread`、轮询、发送、加载更早逻辑；旧 CSS `.thread-panel`/`.thread-head`/`.thread-root-label`/`.thread-composer` 等按内部类迁移或重命名（前缀 `rp-`），检查 `browser-functional` 中对线程的断言/选择器并同步更新（仅更新选择器，不改验收语义）。
- **活动**：删除 `ChatView` 的 `activityOpen`、`.agent-activity-panel` 渲染与对应 CSS；`agentOverview` 计算抽到 `lib/room-activity.mjs`（`ChatView` 与 `App` 共用）；文案与 DOM 结构保持等价，便于现有走查定位。
- **CSS**：`.chat-wrap.has-thread` 与 `@media (max-width:900px)` 线程覆盖规则替换为 `.has-panel` 三模式；注意 `.thread`（主消息容器）与 `.thread-panel` 的类名区分；不删任何现有消息/托盘/输入框规则。
- **测试**：`app/test/right-panel.test.mjs` 新增；`browser-functional.mjs` 扩充 T-TP 场景并保持既有检查；S3 增加服务端搜索测试。
- **文档**：实现 PR 按仓库规则更新 `docs/requirements.md` §14 状态与 `docs/issue-log.md`（由 lead/committer 流程确认；本设计 PR 只加本文件）。
- **估算**（仅供排期参考，非承诺）：S1 约 0.5–1 人日实现 + 0.5 人日走查；S2 约 0.5–1 人日；S3 约 1 人日（含服务端搜索扩展与测试）。主要不确定性在移动端走查与 `browser-functional` 既有断言适配。

### 11.3 扩展点（P1+，不做）

- 新内容类型：任务详情（`task`）、房间信息/成员（`room`）、Goal/Goal checkpoint、Agent 资料、知识/文档页——只需实现一个内容组件并加入 `PANEL_TYPES`＋入口，不改宿主。
- 消息详情内嵌「工作过程」（替代 modal）、按 id 取消息端点（§8.5）、Markdown 渲染预览、发送者/时间/类型筛选（接 `R-SEARCH-01`）、按房间记住上次激活内容类型（`sessionStorage`，不含 payload）、面板宽度/快捷键用户自定义、面板内从搜索结果直接引用消息到输入框。

---

## 12. 开放问题（待 @rsi-lead / @rsi-reviewer 评审，@admin 拍板）

| # | 问题 | 默认口径（推荐） | 备选/影响 |
| --- | --- | --- | --- |
| Q1 | 「活动」是否在 S1 就迁入右面板页签（删除浮层）？ | **是**：一个右侧区域，消除浮层层次冲突；DOM/行为等价 | 保留浮层 + 按 §4.4 fallback 限制宽度；S1 仍可先收编线程 |
| Q2 | 中屏（861–1119px）用「覆盖抽屉 + 跳转先折叠」还是「挤压并排」？ | **覆盖抽屉**：主聊天保持全宽可读，不出现 200px 窄列 | 挤压并排需把 docked 阈值降到 1000 并把聊天最小宽降到 360（偏离「最小可用」） |
| Q3 | 是否接受在 `/api/search` 增加可选 `roomId`（S3）？接口归属本任务还是 `R-SEARCH-01`？ | **接受**；作为 `R-SEARCH-01` 的前置/子集，参数向后兼容；若 `R-SEARCH-01` 提前启动，由其统一设计筛选参数、本面板消适配层 | 若归属 `R-SEARCH-01`，S3 等其接口；S1/S2 可先合 |
| Q4 | 文件预览 MVP 类型范围与 HTML/SVG 处理？ | **文本（≤512KiB）+ PDF + 其余下载兜底；HTML/SVG 永不内联** | 可去掉 PDF（仅文本）降低首版复杂度；不建议放开 HTML/SVG 内联 |
| Q5 | 会话内搜索是否覆盖线程回复（点击打开讨论并定位）？ | **覆盖**（已定）：服务端 `roomId` 扫描同时收集 `messages` + `threadMessages`（§8.1），Matrix 不可用时窗口内线程回复仍可检索；点击打开讨论页签定位，根消息不在窗口时先回填 | 仅当实现确需缩范围时才由评审正式改口径（结果过滤非 main 回复并同步改 §8.1/T-TP-21）；窗口外更早线程回复依赖 Matrix 索引（已知边界） |
| Q6 | 默认宽度 380px、范围 320–560px、宽度全局持久化是否认可？ | **认可**；仅宽度跨会话/刷新持久化（单浏览器 `localStorage`，不跨设备、不同步服务端） | 可改默认 400/范围 320–600；需重跑 T-TP-01/02/04 |
| Q7 | 消息详情里的「查看过程」保持 `TurnTraceModal` 还是迁入面板内子视图？ | **保持 modal**（改动最小、现有测试不变）；P1 可内嵌 | 迁入面板需处理面板内加载/错误/层级，增加 S2 范围 |
| Q8 | 会话头新增「搜索」「面板」图标按钮；移动端若 390px 溢出怎么办？ | **桌面保留图标按钮；390px 走查溢出时隐藏既有 `.head-action-label` 文本（仅图标）或把新入口收进 header 溢出菜单** | 若现有浏览器断言依赖文本，选溢出菜单方案；不减少任何功能 |
| Q9 | `m.file` 文件卡片点击行为：可预览类型改为「预览 + 独立下载按钮」，还是保留「点击=下载 + 新增预览按钮」？ | **可预览类型点击=预览、下载为独立按钮**（贴合场景「点击文档附件在右侧预览」）；不可预览类型保持整卡下载 | 保留点击=下载则场景需改为点「预览」按钮；需评审确认 |
| Q10 | 快捷键 `Ctrl/Cmd+Shift+F`（会话内搜索）与 `Ctrl/Cmd+Shift+\`（面板开合）是否可接受？ | **接受**；均可通过按钮完成，快捷键只是加速器 | 可改键位或提供设置项（P1） |

---

## 13. 变更记录

- 2026-12-22：v1 设计评审稿（@rsi-designer）。基于 `docs/requirements.md` §8 `R-UI-THREEPANE-01` / §14 排期（rsi-lead 2026-12-22 派发，任务 `task-mxy8lcds-70066e`）与 `docs/design/ui-redesign-v0.md`（S1 默认风格）输出：现状源码核对、方案 A/B/C 对比、三断点线框、组件拆分与状态模型、五类内容交互与状态、`/api/search?roomId` 契约、失败模式、T-TP-01..37 验收矩阵、S1–S3 切片、开放问题 Q1–Q10。
- 2026-12-22：v1.1 修订（@rsi-designer，响应评审 CHANGES，绑定 `c8b5e71`）：① §8.1 本地扫描明确同时收集 `roomMessagesPage()` 的 `messages` 与 `threadMessages`（线程回复，`clearedAt` 过滤、`room|id` 去重），补 `R` 测试 T-TP-17/21/37 与已知边界；② 新增 `effectiveMaxWidth`/`stepPanelWidth`，§4.1/§4.5/§6.2/§7.11 与 T-TP-02/03/31/35 统一键盘/拖拽上限为当前 `effectiveMax`（1120px→406、≥1274px→560）；③ 断点统一为 docked ≥1120 / overlay 861–1119（含 1100–1119）/ sheet ≤860，覆盖 §1.2/§4.2/§4.5/§6.2/§7.10/T-TP-13/15/35/Q2；④ 统一关闭语义：`×` 在 docked/overlay/sheet 均为关闭当前页签，折叠/「返回会话」为收起并保留状态；Esc 同 `×`，更新 §4.2–§4.4/§6.3/§7.1/§7.2/§7.11 与 T-TP-06/14/21。
- 2026-12-25：**admin 口径澄清（重要，后续按此执行）**：三栏 = 左侧会话/导航栏 + 中间聊天区 + **右侧可直接呈现内容的内容窗口**（类似 DSH 右侧工作区/开始面板），用于聊天记录查询、文件速览、内嵌浏览器、终端（桌面 app）等；**不是**在现有界面最左侧再加一列功能分区按钮/功能列（现有 S2/S3 的 `AppRail` 左侧功能列用途不大，**暂时保留、后续可能删除**，不再扩展）。当前已实现的右侧内容面板（讨论/活动/消息详情/文件预览/会话内搜索）方向正确并保留；后续右侧面板新增「工作区文件速览」「内嵌终端/浏览器（桌面 app，依赖 R-APP-01）」内容页签，优先保证右侧面板真正“能直接呈现内容”，而不是增加导航栏功能列。

