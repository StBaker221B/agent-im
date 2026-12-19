# 全站视觉 / 对齐只读走查（ui-implementation 基线）

- 日期：2026-12-18
- 走查：dsh-general（只读审计；不改实现、不改 `web/dist`、不重启 8791）
- 口径：`app/role-knowledge/ui-implementation.md` §1–§6
- 环境：隔离 server + 假 Matrix（4 个公开 Agent、3 个任务含父子/依赖、1 条自动化规则、smoke-room / hidden-room），Edge headless CDP；1280×900 浅/深色 + 390×844 量测
- 截图证据：`docs/design/screenshots/sweep-*`（36 张：18 个页面/视图 × 浅/深色，全部 1280×900）
- 已用 Read 检查全部截图（6 张 2×3 拼图逐组看，另放大核对 workbench-overview / settings-automation / sidebar-menu / avatar-modal / org-network 关键页）
- issue-log：IM-126

## 1. 结论摘要

- **P0：0 项**
- **P1：2 项**
  - **SW-01** 组织网络页 header 与内容容器左右错位 33px（`.view-head` 886px 居中 vs `.settings-section` 820px 居中）
  - **SW-02** 会话侧栏 ⋯ 菜单宽度异常（实测 370px，菜单项只占左侧约 100px，大片空白并覆盖聊天区）
- **P2：4 项**
  - **SW-03** 工作台头部操作区在 1280 宽下换行，「暂停全部」掉到第二行成为孤儿按钮
  - **SW-04** 工作台概览双列卡片高度不一致（左 235 vs 右 336）
  - **SW-05** 工作台「工作区与租约」双列卡片高度不一致（左 243 vs 右 271）
  - **SW-06** 设置跳转到「自动化规则」后内容顶到视口 0px，而 sticky 导航顶在 22px，顶部不对齐且标题贴边
- **通过项（量测）**：
  - 36 个 1280×900 截图与 12 个 390×844 移动端页面：**0 横向溢出**（`documentElement.scrollWidth === innerWidth`）；**0 个 <12px 字号**；**0 个可见无名称按钮/输入/链接**（`aria-label`/`title`/label/文本至少其一）。
  - 工作台（overview / tasks / task graph / goals / leases）header 与内容左边界均为 `l=350`；任务卡 3 张等宽等高（514×109）。
  - 设置页 header / `.settings-layout` 同 `l=356/r=1242`；`.settings-section` 全部位于 `.settings-content`（`l=592/r=1242/w=650`）。
  - 管理台、活动与审计、搜索、Agents、命令栏、聊天页、头像设置弹窗：header 与内容边界一致，无横向溢出。
  - 通讯录 / 收件箱回归抽查：左边界均为 `l=356/r=1252/w=896`（通讯录 header/toolbar/group/grid 全对齐；收件箱 shell 内 head/KPI/chips/list 全对齐）。
  - 移动 390×844：工作台三视图、管理台、活动、Agents、组织网络、设置、收件箱、通讯录、聊天、头像弹窗均无横向滚动、无 <12px 字号、无无名称控件。
  - 浅/深色页面布局尺寸一致（同一页面的盒子宽度/高度/left 在 light vs dark 完全相同），仅 token 配色变化。

## 2. 问题清单（按优先级）

| 编号 | 严重度 | 页面 / 视图 | 定位（文件 / 选择器） | 证据与量测 | 验收口径 | 建议修复 |
|---|---|---|---|---|---|---|
| SW-01 | **P1** | 组织网络 | `web/src/components/OrgNetworkView.jsx`（`.org-network-view > .view-head` + `OrgNetworkSection` 的 `.settings-section`）；`styles.css` `.settings-view > .view-head{max-width:1120px}`、`.settings-section` 居中 820px | 1280 浅/深：`.view-head` `l=356 r=1242 w=886`；`.settings-section` `l=389 r=1209 w=820`，左右各缩进 33px。截图 `sweep-org-network-light.png` / `-dark.png` 可见正文比标题右移 | header 与首个内容块 `offsetLeft`/`offsetWidth` 一致（误差 ≤1px）；内容区可与 header 同宽或显式同容器 | 给 `OrgNetworkView` 加统一内容容器（如 `.org-shell` max-width 与 header 一致，或把 header 收进与 `.settings-section` 同宽的容器）；不要只依赖全局 `.view-head` 的 820/1120 默认值 |
| SW-02 | **P1** | 会话侧栏 ⋯ 菜单 | `web/src/components/Sidebar.jsx` `.ctx-menu`；`styles.css` `.ctx-menu`（仅 `min-width:150px`，按钮 `width:100%` 造成 shrink-to-fit 撑宽） | 1280 实测 `.ctx-menu` `l=140 r=510 w=370 h=250`；7 个菜单项左对齐只占约 100px，右侧约 250px 空白并覆盖聊天区。截图 `sweep-sidebar-menu-light.png` / `-dark.png` | 菜单宽度贴合菜单项（建议 180–220px，`max-width:calc(100vw - 16px)`）；不遮挡/不吃掉大面积聊天区；7 项仍可点击 | 给 `.ctx-menu` 明确 `width:max-content; min-width:180px; max-width:220px`（或固定 `width:190px`）并限制按钮文本不撑宽；沿用现有 viewport clamp |
| SW-03 | **P2** | 工作台（全部 tab 共用 header） | `web/src/components/WorkbenchView.jsx` `.workbench-head-actions` / `.workbench-pause-all` | 1280 浅/深：`.workbench-head` 高 73px，tabs 高 30px；「暂停全部」被挤到 tabs 下方第二行（x697 起），与第一行按钮不成组。截图 `sweep-workbench-overview-light.png` 等 | 1280 宽下 header 操作区不出现单按钮孤儿换行：所有操作同一行，或整组右对齐整齐换行且与标题基线一致 | 将 tabs 与动作按钮分为两行明确布局（tabs 一行、动作按钮一行）或减少/收拢非主操作到「更多」；给 `.workbench-head` 设定稳定两列宽度与 `flex-wrap` 规则 |
| SW-04 | **P2** | 工作台 · 概览 | `web/src/styles.css` `.workbench-overview-grid` / `.workbench-col` | 1280：左侧「工作图」 `.workbench-col` 514×235，右侧「需要我」 `.workbench-col` 380×336；两列顶对齐但底边差 101px。截图 `sweep-workbench-overview-light.png` | 同一 grid 内卡片等高（同排底边差 ≤1px），内容不足时用空态/占位撑齐；`scrollWidth<=innerWidth` | `.workbench-overview-grid { align-items: stretch; }` + `.workbench-col` 内 flex 布局撑高，或让右侧需要我面板匹配左列高度 |
| SW-05 | **P2** | 工作台 · 工作区与租约 | `web/src/styles.css` `.workbench-leases-layout` / `.workbench-col` | 1280：两列均 447 宽，左「Agents / 租约」高 243，右「工作区」高 271，底边差 28px。截图 `sweep-workbench-leases-light.png` | 双列卡片等高（底边差 ≤1px）；空态卡片同高 | `align-items: stretch` + 空态容器 `flex:1`/统一 min-height |
| SW-06 | **P2** | 设置 › 自动化规则（锚点跳转后） | `web/src/components/SettingsView.jsx` `jumpToSection` / `#settings-automations`；`styles.css` `.settings-view` 顶部 padding 22px | 跳转到 `#settings-automations` 后：`.settings-nav` `top=22`，`#settings-automations` `top=0`（内容贴视口顶），`.settings-view > .view-head` 已滚出（`top=-1697`）。截图 `sweep-settings-automation-light.png` / `-dark.png` 顶部标题贴边 | 锚点跳转后 section 顶部与 sticky 导航顶部留白一致（至少 16–22px，标题不贴边/不裁切）；`scroll-margin-top` 或程序化滚动带偏移 | 给 `.settings-section` 加 `scroll-margin-top: 22px`（或 `jumpToSection` 滚动时减偏移），保证 sticky nav 与 section 顶部同基线 |

## 3. 逐页走查记录

### 工作台（`#/workbench`）
- 截图：`sweep-workbench-overview-{light,dark}.png`、`sweep-workbench-tasks-*`、`sweep-task-graph-*`、`sweep-workbench-goals-*`、`sweep-workbench-leases-*`
- 对齐：`.workbench-head` `l=350 r=1258 w=908`；overview grid / tasks layout / goals view / leases grid 均 `l=350 r=1258 w=908`；无错位。
- 元素：tasks 3 卡等宽 514、等高 109；task graph 图例/控件在 514 宽列内自动换行可读；goals 两列空态可读；未发现溢出/小字/无名称控件。
- 问题：SW-03（头部换行）、SW-04（概览双列不等高）、SW-05（租约双列不等高）。
- 观测：任务图在 514px 嵌入列内图例分两行、控件落第二行属于响应式折行，不单独列为缺陷；如需更强可读性可后续把任务图扩展为全宽弹层/面板。

### 设置（`#/settings`）与自动化规则
- 截图：`sweep-settings-{light,dark}.png`、`sweep-settings-automation-{light,dark}.png`
- 对齐：`.settings-view > .view-head` 与 `.settings-layout` 均 `l=356 r=1242 w=886`；`.settings-nav` 216 宽；`.settings-content` / `.settings-section` 650 宽且左边界统一 592；采样 12 个 section 宽度/left 一致。
- 自动化：`#settings-automations` 650 宽，规则卡/标题/表单同一左边界；规则列表显示已启用规则「任务完成通知」。
- 问题：SW-06（锚点跳转后内容 top=0 vs nav top=22）。
- 深/浅：布局尺寸一致；无横向溢出、无 <12px 字号、无无名称控件。

### 管理台 · 房间（`#/admin/rooms`）
- 截图：`sweep-admin-rooms-{light,dark}.png`
- 对齐：`.view-head`、`.tasks-filters`、`.task-list` 均 `l=356 r=1252 w=896`；2 个房间卡片 896×109 等宽等高。
- 无问题；无溢出/小字/无名称控件。

### 活动与审计（`#/activity`）
- 截图：`sweep-activity-{light,dark}.png`
- 对齐：header / filters / list 均 `l=356 r=1252 w=896`；表格头与 6 行数据列对齐，行高 33 一致；`activity-updated` / `导出 JSONL` 右对齐。
- 无问题；无溢出/小字/无名称控件。

### 搜索 / 命令栏（`#/search?q=smoke` 与 Ctrl+K 面板）
- 截图：`sweep-search-{light,dark}.png`、`sweep-command-palette-{light,dark}.png`
- 搜索页：header / search-bar / search-results / result 均 `l=394 r=1214 w=820`，无错位。
- 命令栏：面板 620×202 居中（l330 r950）；输入/行/footer 对齐；footer 显示 `↑↓ 选择 · Enter 打开 · Esc 关闭 · Ctrl+K 随时打开`（单次，无重复）。
- 无问题；无溢出/小字/无名称控件。

### 聊天页（`#/room/...`）
- 截图：`sweep-chat-{light,dark}.png`
- 对齐：侧栏 328 宽；chat-head / log / composer 均 `l=328 r=1280`；消息行 `l=366 r=1242` 一致；消息头像/气泡/表情图正常；无横向滚动。
- 无问题；无溢出/小字/无名称控件。

### 会话侧栏与 ⋯ 菜单
- 截图：`sweep-sidebar-menu-{light,dark}.png`
- 侧栏分组/底部固定正常；菜单项 7 项（置顶/设置分组/静音/隐藏/清空/退出/解散）齐全、深色可读。
- 问题：SW-02（菜单实测 370 宽，布局松散并覆盖聊天区）。

### 头像设置弹窗（ProfileModal）
- 截图：`sweep-avatar-modal-{light,dark}.png`
- 对齐：modal 480×774 居中（l400 r880），`.profile-body`/sections 内边距一致（l423 r857 w434）；头像区/显示名/账号/外观分区等宽；无溢出、无小字、无无名称控件；深色可读。
- 无问题（弹窗内容长于视口时按既有 modal body 滚动，非本次缺陷）。

### Agents（`#/agents`）
- 截图：`sweep-agents-{light,dark}.png`
- 对齐：`.view-head` 与 `.agent-list` 均 `l=394 r=1214 w=820`；4 张 agent 卡 820×76 等宽等高；actions 同一基线。
- 无问题；无溢出/小字/无名称控件。

### 组织网络（`#/org`）
- 截图：`sweep-org-network-{light,dark}.png`
- 问题：SW-01（header 886 vs 内容 820，左右各错位 33px）。
- 其余：内容卡片/按钮/深色可读；无溢出、无小字、无无名称控件。

### 回归抽查：通讯录 / 收件箱
- 截图：`sweep-contacts-spot-{light,dark}.png`、`sweep-inbox-spot-{light,dark}.png`
- 通讯录：`.contacts-head` / `.contacts-toolbar` / `.contacts-grid` / `.contacts-group-head` 均 `l=356 r=1252 w=896`；无溢出/小字/无名称控件。
- 收件箱：`.inbox-shell` / `.inbox-head` / `.inbox-kpis` / `.inbox-chips` / `.inbox-list` / `.inbox-card` 均 `l=356 r=1252 w=896`；无溢出/小字/无名称控件。
- 无新增问题。

### 移动端 390×844 量测（无截图归档要求；均只读）

覆盖：workbench-overview / workbench-tasks / task-graph / admin-rooms / activity / agents / org-network / settings / inbox-spot / contacts-spot / chat / avatar-modal。
- 全部：`documentElement.scrollWidth = 390`（无横向溢出）、`smallFontCount = 0`、`unlabeledCount = 0`、`overflowers = 0`。
- 结论：移动端 390 基线通过；SW-01/SW-02 等桌面问题按桌面证据记录（SW-02 菜单在移动端同样需 clamp 宽度）。

## 4. ui-implementation §6 自查清单

- [ ] 左边界：除 **SW-01**（组织网络 33px）与 **SW-06**（设置锚点跳转 22px 顶部差）外，各页 header/内容/列表边界一致；证据见 §3 量测。
- [ ] 卡片：Agents / 管理台 / 任务列表等宽等高通过；**SW-04 / SW-05** 工作台概览与租约双列不等高。
- [x] 列表行：任务卡三列/活动表列/收件箱三列模板对齐；标题/摘要截断正常（`overflow: hidden`/line-clamp 生效）；时间与操作同基线。
- [x] 口径同源：收件箱 KPI/chips 同 counts 源（此前 IM-114 修复回归通过）；本次走查未发现新口径问题。
- [ ] 溢出：桌面/移动均 `scrollWidth<=innerWidth`（通过）；长文本截断抽查通过；**SW-02** 为菜单宽度过大而非文档溢出。
- [x] 状态：工作台/设置/管理台/活动/聊天/弹窗空态与加载态可见；无新增塌陷。
- [x] 主题：浅/深截图均检查，无写死颜色问题；无 <12px 字号；无无名称控件；焦点/键盘沿用既有 276 checks 基线。
- [x] 移动：390 单列/无横向滚动/弹层可关；12 个页面量测通过。
- [x] 工程：**本次只读走查未改代码、未改 dist、未重启**；截图归档 36 张 `sweep-*`；issue-log IM-126。

## 5. 建议修复顺序

1. **P1**：SW-01（组织网络容器对齐）→ SW-02（侧栏菜单宽度约束）。
2. **P2**：SW-03（工作台头部换行）→ SW-04/SW-05（工作台双列等高）→ SW-06（设置锚点 scroll-margin）。
3. 修复后建议同样按 `ui-implementation` §6 复验并补 CDP 断言（组织网络 header/内容边界、侧栏菜单宽度、工作台双列等高、设置锚点顶部偏移），再重建 `web/dist`。

## 6. 截图清单（`docs/design/screenshots/`）

- `sweep-workbench-overview-{light,dark}.png`
- `sweep-workbench-tasks-{light,dark}.png`
- `sweep-task-graph-{light,dark}.png`
- `sweep-workbench-goals-{light,dark}.png`
- `sweep-workbench-leases-{light,dark}.png`
- `sweep-settings-{light,dark}.png`
- `sweep-settings-automation-{light,dark}.png`
- `sweep-admin-rooms-{light,dark}.png`
- `sweep-activity-{light,dark}.png`
- `sweep-command-palette-{light,dark}.png`
- `sweep-search-{light,dark}.png`
- `sweep-chat-{light,dark}.png`
- `sweep-sidebar-menu-{light,dark}.png`
- `sweep-avatar-modal-{light,dark}.png`
- `sweep-agents-{light,dark}.png`
- `sweep-org-network-{light,dark}.png`
- `sweep-contacts-spot-{light,dark}.png`
- `sweep-inbox-spot-{light,dark}.png`

## 7. 修复复验（2026-12-18，dsh-general，IM-129）

按本清单修复 SW-01–SW-06 后重建 `web/dist`、隔离重跑 `browser-functional`（**285 checks 全过**，原 279 + 新增 6 项断言），并重新生成全部 36 张 `sweep-*` 截图（现为修复后状态）；已用 Read 重新核对 workbench-overview / org-network / sidebar-menu / settings-automation 浅色关键截图及 6 张修复页深色拼图。

| 编号 | 修复内容 | 修复后实测 |
|---|---|---|
| SW-01 | `OrgNetworkView` 包 `.org-network-content`（max-width 1120 居中）；内部 `.settings-section` 取消 820 限制 | header `l=356 r=1242 w=886`；首个 `.settings-section` `l=356 r=1242 w=886`（Δleft=0 / Δwidth=0） |
| SW-02 | `.ctx-menu` 明确 `width:190px; min-width:180px; max-width:min(220px, calc(100vw - 16px))`；保持既有 viewport clamp 与 IM-119 键盘/焦点逻辑 | `.ctx-menu` `l=140 r=330 w=190 h=250`（≤220 且视口内）；7 项可点，键盘/Esc/焦点归还测试通过 |
| SW-03 | 工作台头部分为 tabs 行 + `.workbench-head-buttons` 操作行，操作行右对齐且单行 | tabs 一行；新建任务/1 个可认领/刷新/收件箱·待办/暂停全部同一行同中心基线（中心差 ≤1px），无孤儿「暂停全部」 |
| SW-04 | `.workbench-overview-grid { align-items: stretch; }` | 左 514×336 / 右 380×336，底边差 0 |
| SW-05 | `.workbench-leases-layout { align-items: stretch; }` | 左 447×271 / 右 447×271，底边差 0 |
| SW-06 | `.settings-section { scroll-margin-top: 22px; }` | 跳转 `#settings-automations` 后 `.settings-nav` top=22，`#settings-automations` top=22（Δ=0） |

新增 CDP 断言（`scripts/browser-functional.mjs`）：org network header/content 边界差 ≤1px、room ⋯ menu 宽度 180–220 且视口内、workbench header 操作行无孤儿换行、overview/leases 双列等高差 ≤1px、settings 锚点与 sticky nav 顶差 ≤2px；总通过数 279 → 285。修复后仍为桌面/390 无横向溢出、无 <12px 字号、无无名称控件；本次只改前端，未重启 8791，活服务 bundle `assets/index-p2rMId2p.js` 与 `web/dist` 一致。
