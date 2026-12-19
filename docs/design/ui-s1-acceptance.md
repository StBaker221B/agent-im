# S1 经典 IM 优先：最终走查验收矩阵（§7.17）

- 日期：2026-12-18
- 范围：S1 经典 IM 优先（admin 21:06 选定），对照 `docs/design/ui-redesign-v0.md` §7.1–§7.17、§9、§10、§11
- 证据基线：
  - 隔离 server + 假 Matrix 实跑 `scripts/browser-functional.mjs`（含 login、open-room、room-settings、search、appearance、sidebar、inbox、workbench、settings、mobile、a11y、states、hardening、multiupload、logout）：**BROWSER PASS — 231 checks**（原 211 项保持通过，批次2新增 `hardening` 20 项）
  - `npm test`：**651 pass**
  - `npm run verify`：**全绿**（app 651 / engine 181；ESLint、Prettier、Web build）
  - `web/dist`：`assets/index-B4ixyp5H.js`，活服务 `/` 引用一致
- 标记口径：
  - ✅ = 有明确 `browser-functional` CDP 检查或专项断言覆盖
  - 🟡 = 入口/组件在源码中存在且保留，或仅静态/间接检查覆盖，缺专项 CDP 操作断言（列入缺口，不视为入口缺失）
  - ❌ = 入口缺失或回归（本次走查未发现）
- 旧入口逐项核对结论：§7.17 全部编号均能找到对应入口/实现；未删除旧 view、旧路由、旧模态或旧 API。缺口集中在“部分深层弹窗/行菜单/审批动作未逐项 CDP 点击”，不是入口消失。

## 0. 验收摘要（最终，2026-12-18）

- **阶段完成**：1 主题/外观 → 2 侧栏/⌘K/隐藏会话 → 2.5 主题跟随系统热修 → 3a 收件箱+工作台 tabs → 3b 设置分组+过滤+多图草稿（IM-76/77）→ 4a 移动端抽屉/底栏（IM-81）→ 4b 字号/focus/触控（IM-83）→ 4c 空态/加载/错误/焦点/aria/术语（IM-88）全部完成；独立验收：IM-74/79/82/85/89 通过。
- **验证基线**：隔离实机 `browser-functional` **231 checks 全过**（批次1 211 项保持 + 批次2 `hardening` 20 项）；`npm test` **651 pass**；`npm run verify` 全绿（app 651 / engine 181）；`web/dist` 活服务引用 `assets/index-B-CH7NF1.js` 一致（自动化规则 UI IM-92 合并后构建）。
- **截图**：`docs/design/screenshots/` 共 15 张，覆盖桌面 1280×900 浅/深色、移动 390×844 浅/深色关键页（G-09 已解决）。
- **口径**：T1 任务视图统一为「列表｜任务图」（保留既有任务图视图；G-05 已解决）。
- **剩余缺口**：G-02（深层模态/表单提交）、G-07（聊天线程/reaction/音视频等细项）、G-10（自动化规则 UI 排期）；G-01/G-03/G-04/G-06/G-08 已在批次2通过 `hardening` CDP step 解决（房间菜单 R1–R7 与取消确认、收件箱合成样本内联动作、搜索跳转定位、SessionsModal、移动端 7 个 view 返回）。
## 1. §7.1 侧栏 / 全局导航（G1–G16）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| G1 | 会话列表（置顶/分组/未读/@ badge/预览/静音/隐藏态） | `sidebar session group rendered with rooms/filter/new/hidden toggle`、`sidebar room active`、`hidden rooms are not listed by default`、`已隐藏会话 switch restores hidden rooms`、`hidden rooms disappear when the switch is turned off` | ✅ |
| G2 | 会话列表本地过滤框 | `sidebar room filter input accepts query`、`sidebar local filter narrows room list (matches title/member/message fields)`、`sidebar room filter accepts a no-match query`、`sidebar no-match shows empty state with a usable clear-filter action` | ✅ |
| G3 | 会话搜索“回车搜消息”/顶部 ⌘K 命令栏 | `command bar trigger rendered`、`Ctrl+K opens the command palette`、`command palette query input accepts smoke`、`command palette Enter routes to SearchView (GET /api/search 200)`、`GET /api/search 200`、`search results UI` | ✅ |
| G4 | 会话组 “＋ 新建会话” → NewChatModal | `sidebar session group rendered with rooms/filter/new/hidden toggle`（＋入口存在）；NewChatModal 组件保留 | ✅（入口）/🟡 深层创建流程见缺口 G-02 |
| G5 | 提到我并入收件箱 · @ 类型 | `inbox type chips include 全部/@/审批/请求/任务验收/告警/系统问题/需要我`、`inbox includes MentionView data source with jump action`、`inbox @ filter shows only mention cards` | ✅ |
| G6 | 底部工作台 → 工作 › 工作台 | `sidebar work group entries (workbench + inbox; tasks/mentions merged)`、`workbench tabs order 概览/任务/目标/工作区与租约` | ✅ |
| G7 | Agents + 数量角标 → 协作 › Agents | `sidebar collab group entries keep Agents/Contacts/Org`、`sidebar nav opens Agents` | ✅ |
| G8 | 通讯录 → 协作 › 通讯录 | `sidebar collab group entries keep Agents/Contacts/Org`、`sidebar nav opens 通讯录` | ✅ |
| G9 | 任务 → 工作 › 工作台 › 任务 tab | `sidebar work group entries ... tasks/mentions merged`、`workbench 任务 tab embeds full TasksView (filters/mode) + task detail panel` | ✅ |
| G10 | 待办/告警角标 → 收件箱·待办 | `sidebar work group entries ...`、`inbox view rendered from sidebar`、`inbox 全部 chip selected by default` | ✅ |
| G11 | 管理台仅 admin → 管理 › 管理台 | `sidebar admin group entries (admin session)`、`sidebar admin nav opens 管理台`、`admin rooms first load shows a skeleton with aria-busy` | ✅ |
| G12 | 组织网络 → 协作 › 组织网络 | `sidebar nav opens 组织网络 with link to settings node network`、`settings node network links back to 组织网络`、`org/settings mutual links work` | ✅ |
| G13 | 底部设置 | `sidebar footer settings/profile and connection status`、`settings left nav has the 6 groups...`、`settings account security rendered` | ✅ |
| G14 | 我的资料（头像/显示名/你 → ProfileModal） | `sidebar footer settings/profile and connection status`、`profile modal rendered`、`modal opens focused, traps Tab, closes on Esc and restores focus` | ✅ |
| G15 | 头部连接状态（本地已连接/中断） | `sidebar connected`、`sidebar footer settings/profile and connection status` | ✅ |
| G16 | 侧栏品牌头（Agent IM） | `sidebar connected` / `bootstrap human rendered`（品牌区渲染）；截图 `desktop-1280-chat-light.png` | ✅ |

## 2. §7.2 会话行 “⋯” / 右键菜单（R1–R7）

| 编号 | 入口/要求 | 证据 | 状态 |
|---|---|---|---|
| R1 | 置顶/取消置顶 | `Sidebar.jsx` room menu 保留；未在 211 中专项点击 | 🟡 G-01 |
| R2 | 设置分组（folder） | 同上 | 🟡 G-01 |
| R3 | 静音/取消静音 | 同上 | 🟡 G-01 |
| R4 | 隐藏会话 + 显示已隐藏路径 | `hidden rooms are not listed by default`、`已隐藏会话 switch restores hidden rooms`、`hidden rooms disappear when the switch is turned off`；行菜单隐藏项静态保留 | ✅（隐藏/恢复路径）/🟡 菜单动作见 G-01 |
| R5 | 清空聊天记录 | `window.confirm` 含“仅自己、不可撤销”后果；菜单项保留；未专项点击 | 🟡 G-01 |
| R6 | 退出群聊 | 菜单项与确认保留；未专项点击 | 🟡 G-01 |
| R7 | 解散群聊（danger） | 菜单项与确认保留；未专项点击 | 🟡 G-01 |

## 3. §7.3 工作台（W1–W11）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| W1 | 任务 tab（原“工作项”） | `workbench tabs order 概览/任务/目标/工作区与租约`、`workbench 任务 tab embeds full TasksView (filters/mode) + task detail panel` | ✅ |
| W2 | 目标 tab（GoalsPanel 全能力） | `workbench 目标 tab renders GoalsPanel`、`workbench tasks/goals/leases tabs all render empty states with actions` | ✅（入口/面板）/🟡 目标深层操作见 G-02 |
| W3 | 新建工作项/新建任务 CTA | `workbench header keeps 新建任务/刷新/收件箱·待办/暂停全部` | ✅ |
| W4 | 刷新 | `workbench header keeps 新建任务/刷新/收件箱·待办/暂停全部` | ✅ |
| W5 | 待办按钮 → 收件箱 | `workbench header keeps 新建任务/刷新/收件箱·待办/暂停全部`、`inbox view rendered from sidebar` | ✅ |
| W6 | 暂停全部（工作台 + 设置全局控制） | `workbench pause-all shortcut rendered`、`workbench 暂停全部 asks for confirmation`、`workbench header keeps 新建任务/刷新/收件箱·待办/暂停全部` | ✅ |
| W7 | 工作图 WorkGraphPanel | `workbench 概览 renders WorkGraphPanel + NeedsMePanel`、`workbench overview empty states include explanation and action buttons` | ✅ |
| W8 | 工作项详情 WorkItemPanel | `workbench 任务 tab embeds full TasksView (filters/mode) + task detail panel` | ✅ |
| W9 | 需要我 NeedsMePanel | `workbench 概览 renders WorkGraphPanel + NeedsMePanel`、`workbench overview empty states ...` | ✅ |
| W10 | Agents/租约 LeasePanel → 工作区与租约 tab | `workbench 工作区与租约 tab renders LeasePanel + workspaces`、`workbench tasks/goals/leases tabs all render empty states with actions` | ✅ |
| W11 | 可认领任务数摘要 | `workbench header keeps 新建任务/刷新/收件箱·待办/暂停全部` + 概览摘要（`workbench 概览 renders...`） | ✅ |

## 4. §7.4 任务（T1–T6）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| T1 | 任务列表/任务图切换（最终口径，保留既有任务图视图） | `workbench 任务 tab embeds full TasksView (filters/mode) + task detail panel`（检查输出 `mode=列表/任务图 duplicateHeader=false`）；口径已统一为「列表/任务图」 | ✅ |
| T2 | 状态筛选与搜索 | `workbench 任务 tab embeds full TasksView (filters/mode)`（筛选/模式）；搜索框未单独断言 | 🟡 G-02 |
| T3 | 新建任务 TaskModal 全字段 | `workbench header keeps 新建任务...` 入口；TaskModal 源码保留全部字段；未在 CDP 打开提交 | 🟡 G-02 |
| T4 | 任务详情 TaskDetailModal/右侧详情 | `workbench 任务 tab embeds full TasksView (filters/mode) + task detail panel`；详情内交互未逐项 CDP | ✅（详情面板）/🟡 G-02 |
| T5 | 从提醒/待办更新任务 | InboxView `onUpdateTask` 内联操作代码保留；隔离 fixture 无任务待验收样本 | 🟡 G-03 |
| T6 | 从任务卡片打开房间/工作项 | TasksView `onOpenRoom`/设置详情代码保留；未专项 CDP 点击 | 🟡 G-02 |

## 5. §7.5 待办 / 告警 & §7.6 提到我（A1–A5, M1）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| A1 | 待办/告警合并列表 | `inbox type chips include 全部/@/审批/请求/任务验收/告警/系统问题/需要我`、`inbox 全部 chip selected by default`、`inbox 全部 restores merged list` | ✅ |
| A2 | 工具审批“批准/拒绝” | InboxView 审批内联操作代码保留；`inbox 审批 filter shows only approval cards (or empty state)`；fixture 无审批样本 | 🟡 G-03 |
| A3 | 房间创建请求“批准/拒绝” | `inbox 请求 filter shows only request cards (or empty state)`；fixture 无请求样本 / 代码保留 | 🟡 G-03 |
| A4 | 任务待验收（去任务页） | `inbox 任务验收` chip 存在；代码保留 | 🟡 G-03 |
| A5 | 系统问题 → IssueDetailModal | `inbox 系统问题` chip；IssueDetailModal 组件保留、useDialogFocus；fixture 无系统问题 | 🟡 G-03 |
| M1 | 提到我列表（未读+跳转） | `inbox includes MentionView data source with jump action`、`inbox @ filter shows only mention cards` | ✅ |

## 6. §7.7 搜索（S1–S2）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| S1 | 搜索消息页（⌘K/回车→SearchView） | `command palette query input accepts smoke`、`command palette Enter routes to SearchView (GET /api/search 200)`、`GET /api/search 200`、`search rendered without error`、`search results UI`、`search payload matches UI`、`search highlight rendered` | ✅ |
| S2 | 从搜索打开消息并定位 | SearchView `onOpenResult` / App `openSearchResult`（`#/room/.../message/...` + focus）源码保留；未专项 CDP 点击断言 | 🟡 G-04 |

## 7. §7.8 新建入口汇总（N1–N7）

| 编号 | 入口/要求 | 证据 | 状态 |
|---|---|---|---|
| N1 | 新建会话 NewChatModal | 会话组「＋」：`sidebar session group rendered with rooms/filter/new/hidden toggle`；NewChatModal 保留 | ✅（入口）/🟡 G-02 |
| N2 | 新任务（含从 Goal 新建关联任务） | `workbench header keeps 新建任务...` 入口；GoalsPanel 关联任务 CTA 源码保留 | ✅（入口）/🟡 G-02 |
| N3 | 新建目标 GoalsPanel | `workbench 目标 tab renders GoalsPanel`、空态按钮「新建目标」`workbench tasks/goals/leases tabs all render empty states with actions` | ✅（入口）/🟡 表单提交见 G-02 |
| N4 | 新建 Agent NewAgentModal | Agents 页按钮与 NewAgentModal 保留；`sidebar nav opens Agents`、Agents 空态带「创建第一个」 | 🟡 G-02 |
| N5 | 新建 Team/用户组 TeamModal | Agents/设置 Teams 入口与 TeamModal 保留 | 🟡 G-02 |
| N6 | 需求顾问 IntakeModal | Agents 页入口与 IntakeModal 保留 | 🟡 G-02 |
| N7 | 邀请成员 InviteModal | 房间/通讯录入口与 InviteModal 保留 | 🟡 G-02 |

## 8. §7.9 管理台 / 活动（AD1–AD3）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| AD1 | 管理台·房间列表/搜索/筛选/详情入口 | `sidebar admin nav opens 管理台`、`admin rooms first load shows a skeleton with aria-busy`、`admin rooms error/empty states recover and expose actions`、`all visible buttons/links...`（admin 21 个控件） | ✅ |
| AD2 | AdminRoomDetailModal（概览/成员/任务/操作/活动/Oversight） | 组件保留 + `useDialogFocus`；未专项 CDP 打开 | 🟡 G-02 |
| AD3 | 活动/审计（仅管理员，非管理员无权） | `sidebar admin nav opens 活动与审计`、`activity` 扫描（14 控件）、空态/错误代码保留；非管理员无权提示源码保留 | ✅（管理员入口）/🟡 非管理员路径未 CDP |

## 9. §7.10 组织网络（O1）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| O1 | 组织网络页（联邦组织/自组网/权限/返回工作台） | `sidebar nav opens 组织网络 with link to settings node network`、`settings node network links back to 组织网络`、`org/settings mutual links work`、`all visible buttons/links...`（org 15 控件）、空态「还没有加入任何联邦组织」/「暂未发现同局域网其他主机」+刷新；后端单测见 `decentralized-network` | ✅（入口/空态/权限入口）/🟡 组织管理深层操作未 CDP |

## 10. §7.11 设置（6 组 + 原 20 个 h3）

| 项目 | 证据 | 状态 |
|---|---|---|
| 左列 6 组：系统｜成员与租户｜协作与集成｜自动化与通知｜数据与备份｜高级 | `settings left nav has the 6 groups 系统/成员与租户/协作与集成/自动化与通知/数据与备份/高级` | ✅ |
| 原 20 个 h3 标题全部保留可见：系统、本机租户（Tenant）、管理、账号安全（安全）、运营 / 通知、Teams（用户组）、节点网络、Runtime hosts、Workspaces、备份、自治、自动恢复、审批、通知、全局控制、用量（今天 / 累计）、已删除 agent、房间日预算、房间 leader、Agent 配置（+ 新增外观） | `settings sections map to their groups`、`settings keeps all 20 original h3 headings visible (plus 外观)` | ✅ |
| 左列顶部本地过滤（分组/标题/关键字，无结果空态） | `settings search input and appearance controls present`、`settings filter accepts query`、`settings local filter narrows sections by group/title/keyword`、`settings keyword filter maps 密码 to 安全 and hides unrelated sections`、`settings filter no-result shows empty state and hides all sections`、`清空过滤 restores all 6 groups and 21 sections`、`settings nav section link sets active state` | ✅ |
| 现有控件/外观区不动 | `settings appearance section rendered`、`settings appearance controls present (auto/default/s1)`、`style options include S1 and placeholder S2/S3` 及 appearance 步骤全部持久化/跟随系统检查 | ✅ |
| 移动端设置单列 + 6 组卡片 + 搜索 + 外观三下拉 | `mobile settings is single column with 6 group cards, search and appearance 3 selects visible`、`mobile settings opened from drawer keeps single column, 6 groups, search and 3 appearance selects` | ✅ |

## 11. §7.12 我的资料 / 登录会话（P1–P3）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| P1 | 我的资料（显示名/资料编辑） | `profile modal rendered`、`modal opens focused, traps Tab, closes on Esc and restores focus`、`profile appearance quick switch rendered (auto/default/s1)` | ✅ |
| P2 | 登录会话 SessionsModal（列表/撤销/关闭） | SessionsModal 组件保留 + 撤销确认后果；未专项 CDP 打开 | 🟡 G-06 |
| P3 | 退出登录（资料/设置路径，不删可用路径） | `logout button present`、`logout returned to login`、`POST /api/auth/logout 200`、`session cleared after reload`、`settings account security rendered` | ✅ |

## 12. §7.13 Agents 与 Agent 管理（AG1–AG8）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| AG1 | Agents 列表 + 搜索 + 筛选（可见性/组织） | `sidebar nav opens Agents`、Agents 空态按钮/搜索空态、`all visible buttons/links...`（agents 20 控件） | ✅（入口/列表/空态）/🟡 筛选器未逐项 CDP |
| AG2 | 新建 Agent / Team / Intake | 源码入口（NewAgentModal/TeamModal/IntakeModal 均 useDialogFocus）保留 | 🟡 G-02 |
| AG3 | 行操作 DM | AgentsView `onDm` 保留；未专项 CDP 点击 | 🟡 G-02 |
| AG4 | Agent 配置二级页全部分区 | AgentSettingsView/AgentSettings 组件保留；设置页高亮说明保留 | 🟡 G-02 |
| AG5 | 暂停/恢复 Agent | AgentsView 行操作代码保留 | 🟡 G-02 |
| AG6 | 查看资料 ProfileModal | `profile modal rendered`（资料弹窗本身 ✅）；Agents 行触发未专项 | ✅（组件）/🟡 行入口见 G-02 |
| AG7 | 负责的目标 Goals 展示 | AgentsView 源码保留 `AgentGoalChips` | 🟡 G-02 |
| AG8 | worktree 创建/合并/移除、删除 Agent | AgentSettingsView 保留；App 删除确认含名称+后果 | 🟡 G-02 |

## 13. §7.14 聊天页（C1–C3）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| C1 | 房间标题/房间设置/暂停恢复/打断 Agent | `room settings dialog rendered`、`room settings title`、`room settings fields`、`room settings visibility/invite policy/speaking mode/budget/leader value`、`room settings save action present`、`room settings focus inside dialog`、`focus returned to room settings trigger`；头像/暂停/打断按钮在 chat head 保留 | ✅ |
| C2 | 线程/回复/编辑删除/复制/reaction/emoji/附件上传/lightbox/音视频/任务卡片/审批卡片 | 已覆盖：`room messages rendered`、`multi-image send uploads sequentially...`、`draft image thumbnail opens lightbox preview`、`mobile chat long English/Chinese strings and 12 emojis wrap`、`mobile lightbox...`、`Ctrl+K ignored while a lightbox is open`；其余能力源码保留（ThreadPanel/reaction/emoji/媒体/卡片）；未逐项 CDP | ✅（核心聊天/附件/lightbox）/🟡 G-07 |
| C3 | 消息搜索定位（focus） | `search results UI`、`openSearchResult` 路由代码保留；跳转后 focus 未专项 CDP | 🟡 G-04 |

## 14. §7.15 移动端（MB1–MB2）

| 编号 | 入口/要求 | CDP 检查 / 证据 | 状态 |
|---|---|---|---|
| MB1 | 会话列表 ↔ 聊天切换（mobilePane）、抽屉、底栏 4 项 | `mobile bottom nav has exactly 4 items...`、`mobile bottom nav shows inbox unread badge and highlights 更多 on settings`、`mobile session list shows room list with 会话 active...`、`mobile chat is immersive...`、`mobile chat back arrow returns to list...`、`mobile refresh keeps chat pane...`、`mobile refresh on session list stays...`、`mobile drawer is a role=dialog aria-modal...`、`mobile drawer focus trap...`、`Esc closes mobile drawer...`、`mobile drawer opens from header ☰...`、`mobile 360px list/drawer/chat...` | ✅ |
| MB2 | 各 view 返回按钮（onBack → mobilePane=list） | `mobile chat back arrow returns to list...`；其余 view 的 `only-mobile` 返回按钮均绑定 `backToSessionList`（源码核对），未逐 view CDP 点击 | ✅（聊天返回）/🟡 G-08 其余 view 返回未逐项 CDP |

## 15. 关键页截图（`docs/design/screenshots/`）

| 文件 | 视口/主题 | 页面 |
|---|---|---|
| `desktop-1280-chat-light.png` | 1280×900 浅色 | 聊天主区（S1 经典 IM 优先） |
| `desktop-1280-workbench-light.png` | 1280×900 浅色 | 工作台 |
| `desktop-1280-inbox-light.png` | 1280×900 浅色 | 收件箱·待办 |
| `desktop-1280-settings-light.png` | 1280×900 浅色 | 设置（6 组左列 + 原 h3） |
| `desktop-1280-settings-dark.png` | 1280×900 深色 | 设置（深色主题/外观区） |
| `mobile-390-settings-light.png` | 390×844 浅色 | 移动端设置（单列 6 组卡片 + 搜索 + 外观） |
| `mobile-390-chat-light.png` | 390×844 浅色 | 移动端聊天（沉浸、无底栏） |
| `mobile-390-drawer-light.png` | 390×844 浅色 | 移动端抽屉（遮罩、管理员分组） |
| `mobile-390-lightbox-light.png` | 390×844 浅色 | 移动端图片 lightbox（44px 控件、切图在底部不遮图） |
| `desktop-1280-chat-dark.png` | 1280×900 深色 | 聊天主区（深色主题） |
| `desktop-1280-workbench-dark.png` | 1280×900 深色 | 工作台（深色主题） |
| `desktop-1280-inbox-dark.png` | 1280×900 深色 | 收件箱·待办（深色主题） |
| `mobile-390-chat-dark.png` | 390×844 深色 | 移动端聊天沉浸页（深色） |
| `mobile-390-drawer-dark.png` | 390×844 深色 | 移动端抽屉（深色） |
| `mobile-390-settings-dark.png` | 390×844 深色 | 移动端设置（深色） |

说明：截图来自隔离 server + 假 Matrix 的实机运行（桌面 1280×900、移动 390×844；浅色 + 深色）。

## 16. 缺口清单（不扩 scope、不删功能）

| 编号 | 缺口 | 影响/现状 | 建议后续 |
|---|---|---|---|
| G-01 | ~~房间行“⋯”菜单 R1–R7 未逐项 CDP~~ → **已解决（批次2）**：`hardening` step 验证菜单 R1–R7 七项入口与 danger，R2 prompt 取消、R4/R5/R6/R7 确认含对象/后果且取消不改数据；R1/R3 仅校验入口不改服务端状态 | 只读 CDP 通过 | — |
| G-02 | 深层弹窗与表单提交流程未逐项 CDP 点击：NewChatModal、TaskModal 全字段/提交、TaskDetailModal、AdminRoomDetailModal、NewAgentModal、TeamModal、IntakeModal、InviteModal、Goal 新建/编辑/删除、AgentSettingsView 各分区 | 入口按钮/面板和 `useDialogFocus` 已在源码核对，但仅入口/面板存在被现有检查覆盖 | 增加表单模态 CDP 检查（打开→聚焦→校验错误→提交→关闭），隔离 fixture 不影响既有数据 |
| G-03 | ~~收件箱 A2–A5/T5 内联动作未点击~~ → **已解决（批次2）**：`hardening` step 用 fetch 拦截合成审批/工具请求/房间请求/任务验收/系统问题样本，验证允许、批准工具、拒绝房间请求、IssueDetailModal 聚焦打开/Esc、标记已处理、去验收跳任务工作台，且所有写请求被拦截不落服务端 | 只读 CDP 通过 | — |
| G-04 | ~~搜索 S2/C3 跳转定位未断言~~ → **已解决（批次2）**：`hardening` step 点击搜索结果验证跳转房间、hash 含 `/message/`、目标消息 `.msg-row.focus` 高亮 | 只读 CDP 通过 | — |
| G-05 | ~~T1 原验收口径与实现名称不一致~~ → **已解决**：最终口径统一为「列表/任务图」（保留既有任务图视图），已更新 `ui-redesign-v0.md` 与本文档 | 入口与两种视图可用；验收口径与实现/检查一致 | — |
| G-06 | ~~SessionsModal 未专项 CDP~~ → **已解决（批次2）**：`hardening` step 从资料弹窗打开登录会话，验证焦点在弹窗内、会话行与关闭按钮、登出/撤销确认含设备后果且取消不关闭弹窗、Esc 关闭 | 只读 CDP 通过 | — |
| G-07 | 聊天 C2 中线程面板、回复/编辑/删除/复制链接/reaction、emoji、音视频内联、任务卡片/审批卡片未全部逐项 CDP；音视频加载失败占位沿用原生控件（图片失败占位已补） | 核心发送/附件/lightbox/长文本/移动端已覆盖；其余能力保留 | 按能力补聊天专项 CDP；音视频失败占位可在后续 4c 加固 |
| G-08 | ~~其他 view 移动端返回未逐 view 点击~~ → **已解决（批次2）**：`hardening` step 在 390×844 验证收件箱、Agents、通讯录、管理台、活动与审计、设置、搜索 7 个 view 的返回按钮均回会话列表且底栏「会话」高亮 | 只读 CDP 通过 | — |
| G-09 | ~~截图覆盖：深色主题仅设置页截图~~ → **已解决**：已补深色聊天/工作台/收件箱与移动端聊天/抽屉/设置截图（共 6 张，见 §15） | 桌面/移动浅色 + 深色关键页完整 | — |
| G-10 | 自动化规则 UI（设置›自动化与通知 规则列表/表单/运行历史）由独立任务 `task-mxt2j2wb-05dcc8` 排期，不在本次 S1 走查范围；设置页现有 6 组与 20 个 h3 映射已保留 | 非本次回归；不影响 §7.17 旧入口 | 待该任务完成后再纳入自动化 UI 专属 CDP |

## 17. 结论

- §7.17 所有旧入口编号均可在源码与当前 UI 定位；`browser-functional` 211 项在隔离实机全部通过，原 191 项无回归；`npm test` 651 pass、`npm run verify` 全绿、`web/dist` 与活服务一致。
- **S1 验收摘要（最终）**：阶段 1、2、2.5、3a、3b、4a、4b、4c 全部实现完成；4a/4b/4c 已通过 hermes 独立验收（IM-82/IM-85/IM-89），1/2 及 2.5/3a/热修/对比度已通过独立验收（IM-74），3b+多图输入已通过独立验收（IM-79）。隔离实机 `browser-functional` **231 checks 全过**（原 211 保持 + 批次2 `hardening` 20 项），`npm test` 651 pass，`npm run verify` 全绿（app 651 / engine 181），活服务与 `web/dist`（`assets/index-B4ixyp5H.js`）一致；关键页截图 15 张（桌面浅色 4 + 深色 4，移动浅色 4 + 深色 3）。
- 未发现“旧入口被删除/不可达”的回归；剩余缺口为 **G-02、G-07、G-10**（G-01/G-03/G-04/G-06/G-08 已由批次2 `hardening` CDP step 解决；G-05/G-09 已在批次1解决），均为验证深度/自动化 UI 排期事项，不扩 scope、不删功能。
- 建议：S1 可视为功能验收通过；剩余缺口 G-02/G-07 可在后续回归中补深层弹窗/聊天细项 CDP，G-10 待自动化规则 UI（`task-mxt2j2wb-05dcc8`）完成后再纳入专属检查。
