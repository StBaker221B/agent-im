# 任务图拓扑布局修复 · 一页设计

- 状态：设计提案（待 @rsi-lead 拆任务 / @rsi-coder 实现 / @rsi-reviewer 验收）
- 触发：@Admin 16:00 截图反馈；lead 归纳四点：`dependsOn` 参与分层、孤立节点收紧、可读缩放/边可见、布局单测。
- 范围：`web/src/task-graph-layout.mjs` 纯布局、`TaskGraph.jsx` 渲染 / LOD / 缩放、`styles.css`、布局单测与 browser-functional 断言更新。
- 不做：不引入布局库或新依赖；不改任务数据模型与 API；不改任务详情/列表；不加节点拖拽或边编辑。

## 1. 结论

推荐 **方案 A**：在现有纯函数里做「Sugiyama-lite 分层 + 分量行打包 + 孤立节点紧凑网格 + 回边分流」，配合 SVG `non-scaling-stroke`、按缩放的 LOD 与最小缩放下限，一起修掉三件事：依赖不参与分层导致长弧乱穿、孤立节点散开占空白、缩小后边和文字不可见。

## 2. 现状定位（`eb5673d`）

- `web/src/task-graph-layout.mjs`：只按 `parentId` 建树（L38-63）；`dependsOn` 只生成边（L180-191），不参与 `y/depth`；根树按行打包（L118-134）；孤立节点各自成树占整行高，行距 `rowGap=40`、列距 `24`（L105-134）。
- `web/src/components/TaskGraph.jsx`：`fitView` 最小缩放 `0.02`（L67-83）；滚轮/按钮下限 `0.02`（L106-131）；`edgePath` 只按 y 坐标判断上下/同行（L15-43）；无 LOD；`data-zoom / data-pan / data-node-depth` 等属性被 browser-functional 依赖。
- `web/src/styles.css`：`.task-graph-edge` 1.8px、opacity .78、随 transform 缩小；`.task-graph-svg-box` 1.4px 同样缩放（L7416-7468）。
- 测试：`app/test/task-graph-layout.test.mjs`（3 个用例；用例 1 的 `root.y === other.y` 与新语义冲突，需更新）；`scripts/browser-functional.mjs` L6244-6281 断言 4 个根同排与坐标顺序（fixture 中 t5 dependsOn t4、t6 dependsOn t2，会变化，需同步更新）。

## 3. 方案对比

| 维度 | A 自研分层（推荐） | B 引入 dagre/elkjs | C 只修可视不改布局 |
|---|---|---|---|
| 解决的问题 | 分层 + 孤立收紧 + 可视三者 | 分层/交叉最小化更成熟 | 只解决边不可见 |
| 成本/风险 | 中：纯函数重写 ~200 行 + 单测；无新依赖 | 新增包体（dagre 100KB+ / elkjs 更大），输出难单测，需适配 parent+depends 双语义与 SVG 路由 | 低：CSS/JSX 小改 |
| 确定性/可测 | 高：固定输入固定输出 | 中：库行为随版本，测试只能测性质 | 高 |
| 结论 | **采用** | 否（≤100 节点收益不抵复杂度） | 作为 A 的一部分采纳 |

## 4. 布局规范（`layoutTaskGraph(tasks, options)`，纯函数，返回结构向后兼容）

### 4.1 图与分层（rank）

- 边集 = parent（parent→child）+ depends（dep→task）；去重、去自环、跳过隐藏端点（保持现状）。
- 破环：按输入顺序 DFS，先遍历 parent 出边再 depends 出边；指向栈内节点的边记为回边，只排除出 rank 计算，仍保留在 `edges` 渲染（`route:"back"`）。确定性、不丢节点。
- 分层：在剩余 DAG 上取最长路径 `rank(v) = 1 + max(rank(pred))`，无前驱为 0；rank 即纵轴层（父/被依赖在上，子/依赖方在下）。

### 4.2 分量内顺序与坐标

- 按无向边（parent+depends）求连通分量；无任何可见边的节点为孤立节点。
- 分量内同层初始按输入序；自上而下、自下而上各 1 轮 barycenter 排序（邻居平均位置，平局保持原序）。
- x 坐标：按层居中——有前驱的节点对齐前驱中心均值；无前驱或冲突时向右顺延 `nodeWidth + gapX`。单前驱时子节点与父节点 x 相等（保留 `t2.x === t3.x` 这类观感）。
- 超宽层：若该层节点数超 `perRow` 或居中后超出 `maxRowWidth`，该层折成多 band（同 rank，band 间 `bandGap`），band 内顺序排列；后续层整体下移。
- 默认常量：`nodeWidth 196 / nodeHeight 68 / gapX 24 / gapY 56 / padding 28 / maxRowWidth 1600 / rowGap 36 / bandGap 20 / isolatedGapX 12 / isolatedGapY 12`；options 键名沿用（`nodeWidth` 等），不得读取 `graph` 对象里的其它字段。

### 4.3 分量打包与孤立节点收紧

- 分量按首个节点的输入序，从左到右贪心打包成行：行内 `gapX`，超 `maxRowWidth` 换行，行间 `rowGap`；行内顶部对齐。
- 孤立节点合成一个紧凑网格块，作为最后一个“分量”参与行打包（放不下自动换行；只有它时从 padding 开始）：
  - 保持输入序；`cols = floor((maxRowWidth - nodeWidth + isolatedGapX)/(nodeWidth + isolatedGapX)) + 1`（默认 7）；
  - 列距 `isolatedGapX=12`、行距 `isolatedGapY=12`（旧：行距 40 且与高分量同排时整行取最高树，散且松）。

### 4.4 返回结构

- `nodes`：保留 `{id, task, x, y, depth, width, height}`，新增 `rank`；`depth` 语义不变（沿 parent 链深度，`depthViolations` 与旧断言继续有效）。
- `edges`：`{id, from, to, kind}` 新增 `route: "down" | "same" | "back"`：`rank[to] > rank[from]` → down；相等 → same；小于 → back。
- `width/height/nodeWidth/nodeHeight` 不变；空输入/单节点结果与旧值一致。

## 5. 渲染与可读性（`TaskGraph.jsx` + `styles.css`）

- `edgePath` 改按 `edge.route`（不再只看 y）：
  - down：源底中 → 目标顶中，竖向三次贝塞尔；跨层 `span > 1` 时控制点向外侧偏移 ≥32px，绕开中间层节点。
  - same：同行左右弧（沿用现有逻辑）。
  - back：从节点外侧（右侧，`max(from.x, to.x) + nodeWidth + 28`）绕回的弧，虚线 + 箭头。
  - 保留 `data-edge-kind / data-edge-from / data-edge-to`。
- 线宽不随缩放消失：`.task-graph-edge` 与 `.task-graph-svg-box` 加 `vector-effect: non-scaling-stroke`；edge 2px、opacity 0.9（parent 用 `--line-strong`，depends 用 `--accent-text` 虚线）；箭头 `markerWidth/Height=10`、`markerUnits="userSpaceOnUse"`。
- LOD（`svg` 新增 `data-lod`，由 `view.scale` 计算；`data-zoom` 保留）：
  - `near`（≥0.75）：完整。
  - `mid`（0.45–0.75）：隐藏徽标（`.task-graph-svg-badge`），保留状态与标题。
  - `far`（<0.45）：隐藏标题/状态/徽标文本，只留状态色 box 边 + accent 条；`aria-label`、`role`、`<title>` tooltip 不变（键盘/读屏不受影响）。
- 缩放与 fit：
  - `MIN_ZOOM = 0.2`（fit/滚轮/按钮共用，原 0.02 会让整图缩到不可见），`MAX_ZOOM = 3`；`fitView` scale clamp 到 `[0.2, 1.05]`，内容仍超出时按内容中心居中、拖动平移查看。
  - 可选后继（本轮不做）：「定位活跃」按钮居中 active/awaiting/ready 节点。
- hover 高亮/dim、点击开详情、键盘 Enter/Space、drag pan、wheel zoom 保持；browser-functional 现有交互断言除拓扑坐标外应全部保持通过。

## 6. 兼容、风险与失败模式

| 项 | 影响 / 对策 |
|---|---|
| 旧单测用例 1 | `other`（dependsOn root）现在 rank 1，与 child 同层：`root.y === other.y` 失败；更新为 rank 断言并补分层断言（T-G1） |
| 旧单测用例 3（40 依赖链） | 变为 40 层单列（高约 5.0k、宽 252）；旧断言仍成立，改名为“长链分层”；折行覆盖移到 T-G4/T-G6 |
| browser-functional 拓扑断言 | fixture t1..t7 新 rank：t1/t7=0、t2/t4=1、t3/t5/t6=2；t7 是孤立块（与分量同行右侧）或单独一行；按 rank/y/不重叠重写断言；节点/边数量（7/5）不变 |
| 混合环（parent+depends） | DFS 破环，回边仅布局忽略、渲染为 back；不丢节点、不溢出 |
| 超宽层 / 长链 | 折 band 限宽 ≤ maxRowWidth；长链纵向可平移，fit 夹下限 |
| 隐藏依赖（open 筛选） | 边只连可见节点；依赖被筛掉的节点按孤立块处理（与现状口径一致） |
| 性能 | O(V+E) + 2 轮 barycenter；≤500 节点毫秒级；无 DOM 依赖 |
| 无障碍 | `role/aria-label/<title>` 保留；LOD 只隐藏装饰文本 |
| 依赖/安全 | 不新增依赖；纯前端计算，无网络与外部资源 |

## 7. 验收与测试点

- T-G1 dependsOn 分层：t1..t7 fixture → rank = `{t1:0,t7:0,t2:1,t4:1,t3:2,t5:2,t6:2}`；`t5.y > t4.y`、`t6.y > t2.y`；depends 边 route=down；边数 3 parent + 2 depends。
- T-G2 parent+depends 最长路径：a→b（parent）、a→c（parent）、b→c（depends）→ rank a0、b1、c2；c 在 b 下方。
- T-G3 环安全：depends 2 环、parent+depends 混合环、自依赖 → 有限返回、节点不丢、坐标唯一、存在 `route:"back"`。
- T-G4 分量打包：10 个不相连的 2 节点分量 → 多行；行内不重叠；`layout.width ≤ maxRowWidth + 2*padding`。
- T-G5 孤立收紧：40 孤立节点（+1 个小分量）→ 7 列 × 6 行网格；行距 = 68+12、列距 = 196+12；不与分量重叠；位于分量之后或同行右侧。
- T-G6 超宽层折 band：1 父 + 30 子 → 5 band（7/7/7/7/2）；子 x ∈ `[padding, padding+maxRowWidth]`；不重叠；边 route=down。
- T-G7 长链：20 节点 depends 链 → rank 0..19 严格递增、同列居中、无 back 边。
- T-G8 隐藏/重复/自依赖：行为保持；被筛掉的依赖不生成边、节点进孤立块。
- T-G9 确定性：同输入两次 deepEqual；节点数 = 任务数；坐标唯一。
- T-G10 兼容：空输入/单节点 width/height 同旧；`depth` 仍为 parent 深度；`truncateGraphTitle` 不变。
- 可视验收（admin 隔离环境跑 browser-functional 或截图）：`data-lod` 随缩放切换；`vector-effect` 生效且 fit 后 scale≈0.2–0.3 时边线宽 ≥1.5px、实/虚可辨、箭头可见；fit zoom ≥ 0.2；hover/pan/zoom/点节点仍通过。
- 命令：`node --test app/test/task-graph-layout.test.mjs`、相关定向测试、`npm run check`、`npm run check:redaction -- --base origin/main`、`git diff --check`。

## 8. 切片与文件

- 一个 PR 即可（纯前端，与后端不冲突）：
  - G1 纯布局 + 单测：`web/src/task-graph-layout.mjs`、`app/test/task-graph-layout.test.mjs`。
  - G2 渲染/LOD/缩放 + 断言更新：`web/src/components/TaskGraph.jsx`、`web/src/styles.css`、`scripts/browser-functional.mjs` 拓扑断言。
- 可选：若 `edgePath` 提为纯函数成本低，可放 `task-graph-layout.mjs` 一并用单测覆盖路由（不强制）。

## 9. 假设与待确认

- 假设 A：布局只看可见任务（口径不变）；常量微调无需 admin 决策，以可视验收为准。
- 假设 B：LOD 阈值 0.45/0.75、最小缩放 0.2、孤立间距 12 为默认值，可在实现中微调。
- 待确认：节点拖拽、「定位活跃」按钮放后继；如 lead 认为本轮需要「定位活跃」，约 20 行即可加，建议不阻塞本 PR。

## 10. 增补：孤立节点折叠（回应 164 孤立节点截图，纳入 G2）

**结论**：只有「紧凑网格」不够。164 个无关联任务仍会铺成 7×24 大网格并主导 fit，主拓扑（真正有边的那部分）依旧被压到不可读。G2 内加一个轻量入口：默认折叠孤立区 + 常显视口徽标。不动布局算法、数据模型和 API，约 +60 行 JSX/CSS + 3 条断言。

- **孤立节点定义**：在当前筛选后的可见图中，parent（作父或作子）与 depends（两端）均不涉及的节点（即度 = 0）。被筛选隐藏的依赖方仍按孤立处理（与 §6 口径一致）。
- **默认折叠判定**：`isolatedCount >= 8` → 默认折叠；`< 8` → 展开（现有 browser-functional fixture 只有 t7 一个孤立节点 → 默认展开，拓扑断言不受影响）。常量 `ISOLATED_COLLAPSE_THRESHOLD = 8`。
- **折叠态**（推荐做法：布局纯函数保持无状态）：
  - 调用方只把「有关联」节点传给 `layoutTaskGraph`；孤立节点不进入布局、不进入 fit bounds、不出现在 SVG 节点集。
  - 画布一角（不与 zoom 控件重叠）渲染视口徽标 overlay，不随 pan/zoom 移动：`N 个无关联任务 · 展开`。点击 → 展开为 §4.3 全量布局（孤立块作最后分量）并重新 `fitView`。
  - 0 条边（筛选结果全为孤立）时：折叠态画布为空，居中空态文案「当前筛选下没有有关联的任务」，徽标仍显示计数。
- **状态**：`collapsed = override ?? (isolatedCount >= 8)`；用户点徽标写 `override`（toggle）；筛选条件变化时清空 override 回到 auto。不做持久化（刷新回默认）。
- **不做单独「仅显示有关联任务」筛选**：与折叠是同一状态的两个控件；徽标已表达「有多少被收起、可展开」，多一个控件只会让用户猜哪个生效。
- **fit 下限提高**：`fitView` 的 scale 夹到 `[0.35, 1.05]`（原 `[0.2, 1.05]`），仍超出就居中 + 拖拽平移；滚轮/按钮下限仍是 `MIN_ZOOM = 0.2`。理由：0.2–0.35 在 LOD 里已是 far（只剩色块），fit 停在那里没有信息量；折叠后主拓扑通常能停在 ≥0.45（near/mid），文字可见。
- **DOM 钩子**（供 browser-functional）：画布 `data-isolated-collapsed="true|false"`、`data-isolated-count="N"`；徽标 `data-testid="task-graph-isolated-toggle"`。
- **风险**：默认折叠是有 8+ 孤立节点用户的首次观感变化，可能误以为任务「消失」。对策：徽标常显、文案写明「无关联任务」，不做成折叠菜单或隐藏入口。

**验收增补**

- T-G11 折叠判定：孤立 = 可见度 0；`isolatedCount ≥ 8` 折叠、`≤ 7` 展开。
- T-G12 折叠态：折叠时孤立节点不在 SVG、不进 layout/fit bounds、徽标计数正确；点击展开后节点数恢复且布局与 §4.3 全量调用 deepEqual。
- T-G13 全孤立：0 边 → 折叠态空画布 + 空态文案 + 徽标；展开后 7 列紧凑网格。
- T-G14 fit 下限：`fitView` 结果 scale ∈ `[0.35, 1.05]`；滚轮/按钮仍可到 0.2；`data-lod` 按实际 scale。
- T-G15 筛选变化清空 override 并重算 auto；现有 fixture（孤立 = t7）默认展开，browser-functional 既有拓扑断言不因折叠改变；若新增折叠用例，用 ≥8 个孤立节点的 fixture 断言徽标与展开。
- 切片：与 G1/G2 同一 PR；紧急时可作 G2b 单独 commit，但建议随 G2 一起（和 fit/LOD 同文件同段代码）。
