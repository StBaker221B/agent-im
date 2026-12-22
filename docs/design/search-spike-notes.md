# R-SEARCH-01 S0 隔离实测记录（V1–V7 gate）

- 日期：2026-12-22
- 角色：rsi-coder（工程师）
- 基线：`origin/main` `ccb702cd`（`docs/design/search.md` 已合入）
- 分支：`docs/search-spike`（仅新增本记录，不改产品代码）
- 范围：执行 `docs/design/search.md` §11.1 V1–V7 的隔离实测，记录方法、命令、结果、对设计/实现的影响与是否触发 §3.5 重估。

## 0. 结论摘要

| 项 | 结论 | 是否触发 §3.5 |
| --- | --- | --- |
| V1 Tuwunel `/search` 能力 | 可用；`filter.rooms` / `filter.senders` / `filter.types` 对结果生效；`next_batch` 可稳定翻页、不重不漏、按时间倒序；**查询参数 `limit` 被忽略（默认页大小 10），必须用 `filter.limit` 控制页大小（实测 5/10/20/50/100 生效）**；`count` 不可靠（按 rooms 过滤但忽略 senders/types），实现必须忽略 raw `count`；`order_by` 参数被忽略（`rank`/`recent`/缺省都按时间倒序），但实际排序即 recent 且可续翻 → **`MATRIX_ORDER_RECENT=true`（Tuwunel 2.0.0）**，仍保留 `order_not_recent` 降级分支 | 否 |
| V2 中文/大小写/特殊字符 | Tuwunel 为**整词 token 匹配**：拉丁词大小写不敏感整词命中；CJK 只有整段连续 token 命中，子串/子词不命中；标点/连字符/下划线/点号切分 token；emoji 与单字符特殊符号不索引；窗口内本地 scan 的字面子串可兜底 | **条件性**：见 §3.5 判定 |
| V3 编辑/撤回 | 编辑后：搜旧文本仍命中原始事件（旧文本），搜新文本命中 **edit 事件**（`body` 以 `* ` 开头，带 `m.relates_to.rel_type=m.replace` 指向原事件）；`getEvent(原事件)` 仍返回旧文本（不自动合并）；撤回后原文本搜不到（0 命中），搜索不返回 tombstone；`getEvent` 返回 `content:{}` + `unsigned.redacted_because` | 否 |
| V4 联邦房间覆盖 | 两个隔离 homeserver 组成联邦房间：本机 `/search` 能搜到已同步到本机的远端用户消息（join 后的新消息），搜不到未同步/未回填的 join 前远端历史（本机 `getEvent` 为 404）；与 §5.9 口径一致 | 否 |
| V5 延迟与负载 | 800 条消息/5 房间（4 个可见）：单房搜索 p95 4.08ms、全局 p95 7.91ms、5 页翻页 p95 32.6ms、并发 5（50 请求）0 错误且请求 p95 15.73ms；4 房本地 `/messages` 窗口扫描 pages=1 p95 24.74ms、pages=5 p95 62.51ms；远低于 §8 候选目标 | 否 |
| V6 线程回复 | `/search` 能命中线程回复，结果保留 `m.relates_to`（`rel_type=m.thread`、`event_id=根事件`）；现有 `MatrixClient.#normalize` 可据此得到 `threadId`；Tuwunel 2.0.0 的 `/rooms/:id/relations/:root/m.thread` 返回 `404 M_UNRECOGNIZED` | 否 |
| V7 认证关闭 principal/clearedAt | 隔离实例 `store.human` 存在、无 `matrixId`、principal ID 出现在目标房间 `memberIds`；房间记录缺 principal 时搜索不会返回该房；但**当前实现在 `AGENT_IM_AUTH=disabled` 下 `/api/search` 用 `viewer=null` 且跳过 `canAccessRoom`/`clearedAt`，`/clear` 却把 `clearedAt` 写在 `store.human.id` 键下 → 清空后搜索与消息仍返回已清空消息**；设计 v2 的 `principal=store.human` 修复需在 S1 落地；`503 principal_unavailable` 为 S1 新增要求 | 否（S1 必改项） |

**§3.5 重估判定（建议 lead/admin 确认）**：

- V1/V3/V4/V5/V6/V7 均未触发 §3.5 条件。
- **V2 为条件性触发**：Tuwunel `/search` 对中文子串、emoji、单字符特殊符号在本地窗口外完全无召回。本地窗口扫描是有界的（`SCAN_PAGES_MAX=5` × 100 事件/房、`SCAN_ROOMS_MAX=50`），能保证“窗口内字面命中”，但无法保证全量历史中文/特殊字符必中。
  - 若 MVP 验收口径按设计稿 §5.4/T-S-09 理解为“**本地窗口内字面保证 + 窗口外 Matrix best-effort**”，则当前方案可继续，不触发 §3.5；但需在空态文案与验收说明中明确该边界。
  - 若需求方要求“**窗口外/全量历史中文/特殊字符也必中**”，则命中 §3.5 第 1 条（“中文与特殊字符在本地窗口之外的召回无法满足验收用例，且无法通过放宽扫描窗口/预算在可接受延迟内兜底”），应启动方案 C（`LocalIndexBackend`）评估，或由 lead/admin 明确收窄 MVP 覆盖口径；**不静默降低验收标准**。

## 1. 环境与方法

- homeserver：Tuwunel **2.0.0**（WSL `agentim` 发行版内的二进制）。
- 隔离方式：
  - V1/V2/V3/V5/V6：使用仓库既有隔离 helper `app/test/helpers/tuwunel.mjs` 启动全新临时数据库/配置、随机 loopback 端口、独立注册 token 的 Tuwunel 实例；结束后清理临时目录并停进程。
  - V4：在同一 WSL 内启动 **两个**隔离 Tuwunel 2.0.0 实例（`a.spike.test` / `b.spike.test`，各自临时 DB/端口/自签 CA 证书与 SAN），配临时 dnsmasq 提供 A/SRV 记录，开启隔离配置的联邦（允许 loopback、清空 outbound `ip_range_denylist`）；测试后停进程并删除临时目录。
  - V7：启动隔离 Tuwunel + 隔离 Agent IM server（临时 `AGENT_IM_DATA_DIR`、随机端口、`AGENT_IM_AUTH=disabled`、`AGENT_IM_SECRETS=disabled`），state 由测试脚本写入（human + 一个含 human 的房、一个不含 human 的房）；另对主实例 `state.json` 做**只读**结构核对（未写入/未修改任何生产数据）。
- 测试用户与消息均为合成数据（`admin`/`alice`/`bob`、固定测试令牌与合成消息文本）；不复制生产消息、token 或凭据。
- 客户端调用：Node 内置 `fetch` 直连 Matrix Client-Server API；V1/V2/V3/V5/V6 的 `/search` 请求体形态按设计稿 §5.5（`search_categories.room_events` 下 `search_term` / `filter` / `order_by`），并在 query 传 `limit` / `next_batch`。
- 复现脚本与原始 JSON 结果位于 `<workspace>/spike/`（未提交，仅作证据）：
  - `s0-matrix-core.mjs` → `s0-matrix-core-results.json`（V1/V2/V3/V6）
  - `s0-matrix-probe.mjs` → `s0-matrix-probe-results.json`（排序/limit/tokenizer 补充探针）
  - `s0-matrix-load.mjs` → `s0-matrix-load-results.json`（V5）
  - `s0-matrix-federation.mjs` → `s0-matrix-federation-results.json`（V4）
  - `s0-v7-principal.mjs` → `s0-v7-principal-results.json`（V7）
- 代表性运行命令（在 `<worktree>/app` 可用的 Node 环境）：
  - `node <workspace>/spike/s0-matrix-core.mjs`
  - `node <workspace>/spike/s0-matrix-load.mjs`
  - `node <workspace>/spike/s0-matrix-federation.mjs`
  - `node <workspace>/spike/s0-v7-principal.mjs`

## 2. V1 — Tuwunel `/search` 能力

**夹具**：3 个房间；`alice` 是 A（30 条，24 条含 `v1needle`）与 B（12 条，9 条含 `v1needle`）成员，不是 C（8 条 `v1needle`）成员。

| 检查 | 观察 |
| --- | --- |
| 过滤 `filter.rooms` | 生效：`rooms=[A]` 返回仅 A（count=24、结果 10 条/页）；`rooms=[C]` 对 `alice`（非成员）返回 200/0 条；对 `bob`（成员）返回 8 条。 |
| 过滤 `filter.senders` | 对结果生效：`senders=[bob]` 结果 9 条且全部为 bob；**但 `count` 仍为 33（未按 senders 过滤）**。 |
| 组合 `rooms` + `senders` | 结果同时满足（9 条均在 A 且 sender=bob）；`count=24`（只应用了 rooms 过滤，忽略 senders）。 |
| 过滤 `filter.types` | 对结果生效：`types=["m.room.message"]` → 10 条；`types=["m.reaction"]` → 结果 0 条；`count` 仍为 33。 |
| `order_by` | 缺省、`"rank"`、`"recent"` 三种返回顺序完全一致（按 `origin_server_ts` 倒序）；构造“旧消息高频命中 vs 新消息低频命中”后仍按时间倒序 → **`order_by` 参数被忽略，实际排序为 recent**。 |
| `limit`（query） | **被忽略**：`limit=3` / `10` / `20` / `100` / 省略均返回 **10 条**；`next_batch` 相同。 |
| `filter.limit`（body） | **生效**：`filter.limit=3` → 3 条；负载夹具上 `filter.limit=5/10/20/50/100` → 分别返回 5/10/20/50/100 条。 |
| `next_batch` 翻页 | 生效且稳定：`limit=10` 首页 10 条，后续页 10/10/3 条，共 33 条唯一事件、无重复、时间戳严格递减，末页 `next_batch=null`；带 `filter.senders` 的翻页也仅返回该 sender 的结果且无重复。 |
| 响应字段 | `search_categories.room_events` 含 `count`、`results[].result`、`results[].rank`（部分）、`highlights`、`next_batch`；未返回 `event_context`（未测/未要求）。 |

**判定**：`MATRIX_ORDER_RECENT = true`（条件满足：结果按时间倒序 + `next_batch` 可稳定续翻 + 无重复）。但需注意：

1. Tuwunel 2.0.0 忽略 query `limit`，S1 的 `MatrixClient.search` 必须把期望页大小放进 **`filter.limit`**（query `limit` 可保留作为旧兼容，但不能依赖），否则 refill 每次只能拿 10 条，`limit=50/100` 会被 4 次调用预算截断。
2. Matrix 原始 `count` 在 senders/types 过滤下未同步过滤、语义不稳定 → 设计“`total = results.length`、忽略 raw `count`”是必要的（实测也印证）。
3. `order_by` 参数虽被忽略，但返回顺序即 recent；`order_not_recent` 降级检测在其他 homeserver 上仍有意义，建议保留。

## 3. V2 — 中文 / 大小写 / 特殊字符

**夹具消息**（同一房间，合成）：中文短语 `中文搜索测试：项目进度更新`、`单字测试：龙`、英文混合大小写 `CaseVariant MixedCase AbCdEf`、`emoji test 🚀🔥🎉`、各类单字符特殊符号消息、`special plus + end`、`mix + - " ( ) @ # : / * ? end`、`hello-world foo_bar baz.qux`。

| 查询 | 命中 | 观察 |
| --- | --- | --- |
| 中文整段 token：`中文搜索测试`、`项目进度更新`、`单字测试`、`龙` | 1 / 1 / 1 / 1 | 以标点/空白为边界的**完整 CJK token** 可命中 |
| 中文子串/子词：`中文`、`中文搜索`、`搜索测试`、`测试`、`项目`、`项目进度`、`进度`、`更新`、`单字` | 全部 0 | **无 CJK 分词/子串匹配** |
| 拉丁整词：`CaseVariant`、`casevariant`、`MixedCase`、`mixedcase`、`AbCdEf`、`AbcDef` | 1（各） | 拉丁 token **大小写不敏感整词**匹配 |
| 拉丁子词：`Case`、`case`、`Variant`、`variant`、`mixed`、`abcd`、`def` | 0 | 不做子串/子词/前缀匹配 |
| emoji：`🚀`、`🎉` | 0 | emoji 不进入全文索引（含 emoji 的消息可被其文字词 `emoji`/`test` 命中） |
| 特殊字符单查：`+ - " ( ) @ # : / * ?` | 全部 0 | 运算符/单字符特殊符号不索引；带这些字符的消息可被其他文字词命中（`mix`、`special`、`end`、`special plus` 命中） |
| 标点切分：`hello-world` / `hello` / `world`、`foo_bar` / `foo`、`baz.qux` / `baz` / `qux`、`hello world` | 均命中 | `- _ .` 等标点作为 token 分隔符；整串查询与分词查询都可命中 |
| 中文短消息 `单字测试：龙` 查 `龙` | 1 | 全角冒号切分后的单字 token 命中 |

**影响**：

- 矩阵 `/search` 只能保证“**完整 token**”召回；中文子串、emoji、特殊字符在窗口外均不可召回。设计 §5.4 的“本地窗口字面 `includes` 保证 + 窗口外 Matrix best-effort”与实测一致。
- 空态/帮助文案需明确“搜索覆盖当前可访问房间中已同步到本服务的历史消息；最近窗口内支持字面子串（含中文/特殊字符），更早历史取决于服务端分词/索引，可能只按整词命中”。
- S1 本地扫描必须保持现有 `text.toLowerCase().includes(q.toLowerCase())` 字面口径（T-S-09），并覆盖 `threadMessages`（见 V6）。

## 4. V3 — 编辑 / 撤回返回形态

**夹具**：发送 `v3oldkeyword original text` → 通过 `m.replace` 编辑为 `v3newkeyword edited text`；另发 `v3redactsecret visible text` 后 redact。

| 操作 | 结果 |
| --- | --- |
| 搜 `v3oldkeyword` | 命中 **1 条原始事件**（`event_id=原事件`，`body="v3oldkeyword original text"`，无 `m.relates_to`） |
| 搜 `v3newkeyword` | 命中 **1 条 edit 事件**（`event_id=编辑事件`，`body="* v3newkeyword edited text"`，`content["m.relates_to"]={rel_type:"m.replace", event_id:原事件}`，带 `m.new_content`） |
| 搜 `v3old` / `v3new` / `v3redact` | 0 命中（整词匹配，非子串） |
| 搜 `v3redactsecret` | 0 命中（撤回后内容从搜索索引移除；未返回 tombstone） |
| `getEvent(原事件)` | 200，`content.body` 仍为旧文本（未合并 edit；`unsigned.age` 等普通字段） |
| `getEvent(编辑事件)` | 200，含 `m.new_content` 与 `m.relates_to.rel_type=m.replace` |
| `getEvent(撤回事件)` | 200，`content:{}`、`unsigned.redacted_because` 带 redaction 事件信息 |
| `GET /rooms/:id/event/:redactionEventId` | 200，`type:"m.room.redaction"`、`redacts` 指向原事件 |

**影响**：

- 设计 §5.7 分支与实测一致：`kind=edit` 不能作为独立结果展示，应使用其 `targetId` 与编辑文本；`getEvent(目标)` 不会返回新文本，不能以目标正文当新文本。
- 搜旧文本仍可命中原始事件（展示旧文本）；若该消息在本地窗口内，scan 版本已合并 edit 文本，可覆盖展示（设计已有此说明）。
- 撤回消息不进搜索结果；无需额外 tombstone 过滤（但 normalize 的 `redacted` 仍应丢弃以防 `getEvent` 等路径返回）。
- Tuwunel 2.0.0 的 `m.replace` 关系查询不可用（见 V6 的 `/relations` 404），维持 §5.7 降级方案。

## 5. V4 — 联邦房间覆盖

**夹具**：隔离 homeserver A（`a.spike.test`）与 B（`b.spike.test`）互相联邦；B 上 `bob` 创建联邦房（`m.federate:true`），先发 5 条 pre-join 消息（`fedpre1..5`），邀请 A 上 `alice`，`alice` 加入（`join` 首次即 200），随后 B 上 `bob` 再发 3 条 post-join 消息（`fedpost1..3`）。

| 检查 | 结果 |
| --- | --- |
| A 上 `alice` 的消息列表 | 收到 `fedpost1..3`（sender `@bob:b.spike.test`），不含 `fedpre1..5` |
| A 上 `getEvent(fedpre1..5)` | 全部 **404 M_NOT_FOUND**（未同步/未回填到本机） |
| A 上 `/search` | `fedpre1` / `fedpre5` → 0 命中；`fedpost1` / `fedpost3` → 各 1 命中（远端发送者）；`fed` → 0（整词不匹配 `fedpost1`） |
| B 上 `/search`（源 homeserver） | `fedpre1` / `fedpre5` / `fedpost1` / `fedpost3` → 各 1 命中（B 持有全部事件） |

**结论**：本机 homeserver 的 `/search` 覆盖 **本机持有（本地产生 + 联邦已同步/已回填）且可访问**的事件；远端未回填的 join 前历史不可搜；不存在跨 homeserver 搜索扇出。与设计 §5.9 口径一致，**无需修改口径**；空态文案沿用“已同步到本服务的历史消息；更早或未同步的远端历史可能不在结果中”。

## 6. V5 — 延迟与负载

**夹具**：隔离 Tuwunel 上 5 个房间（4 个对 `alice` 可见：400 + 200 + 100 + 50 = 750 条可见；1 个 `bob` 私有 50 条），共 800 条消息（发送 2317ms，无错误）。查询词 `loadneedle` 命中全部 750 条可见消息；`sparseword` 仅命中 1 条。

| 场景 | 统计（ms） | 错误 |
| --- | --- | --- |
| 单房搜索（`filter.rooms`，`filter.limit=20`，25 次） | p50 3.34 / p95 4.08 / max 4.37 | 0 |
| 全局搜索（`filter.limit=20`，25 次） | p50 6.59 / p95 7.91 / max 8.24 | 0 |
| 稀疏词搜索（`sparseword`，25 次） | p50 1.79 / p95 2.66 / max 2.87 | 0 |
| Matrix 翻页 1 页 vs 5 页（`filter.limit=20`，8 轮） | 1 页 p50 6.21 / p95 7.80；5 页 p50 29.51 / p95 32.60；5 页取到 100 条唯一事件、无重复 | 0 |
| 并发 5（10 轮 × 5 = 50 请求） | 单请求 p50 9.11 / p95 15.73 / max 16.40 | 0 |
| 本地 `/messages` 窗口扫描（4 个可见房间，100 事件/页） | pages=1：p50 22.11 / p95 24.74（359 事件）；pages=5：p50 52.27 / p95 62.51（786 事件） | 0 |

**对照 §8 候选目标**：单房 ≤800ms、全局 ≤2s、稀疏筛选 ≤2s、降级 ≤1.8s 均远未接近；当前预算（Matrix 4 次/2s、扫描 1.5s）在本地隔离小规模夹具上非常宽松。**注意**：数据规模较小（750 条/4 房、单机 loopback、隔离 WSL）；50 房 × 5 页（25,000 事件）的全局扫描未在 S0 压测，S1 仍应按 §8 的量测项（`scanned`、上游调用数）在隔离实例补测；必要时下调 `SCAN_ROOMS_MAX`/页数或并发。

## 7. V6 — 线程回复

**夹具**：发根消息 `v6root thread anchor`，再发带 `m.relates_to={rel_type:"m.thread", event_id:根, is_falling_back:true, m.in_reply_to:{event_id:根}}` 的回复 `v6threadneedle reply inside thread`。

| 检查 | 结果 |
| --- | --- |
| 搜回复词 `v6threadneedle` | 1 命中：返回回复事件，`content["m.relates_to"].rel_type="m.thread"`、`event_id=根`、`m.in_reply_to.event_id=根` |
| 搜根词 `v6root` | 1 命中：根事件 `unsigned.m.relations.m.thread` 带 `count=1` 与 `latest_event`（回复内容） |
| `MatrixClient.#normalize` 兼容性 | 现有 #normalize 对 `rel_type==="m.thread"` 设 `threadId=rel.event_id`、`replyTo=m.in_reply_to.event_id` → 搜索结果无需新增协议即可归一化 `threadId` |
| `GET /rooms/:id/relations/:root/m.thread` | **404 `M_UNRECOGNIZED`**（Tuwunel 2.0.0 不支持该 relations 端点） |

**结论**：`/search` 能命中线程回复并保留 `m.relates_to`，归一化可带出 `threadId`，设计“扫描侧同时收集 `threadMessages`”仍必要（本地窗口内线程回复即使 Matrix 未命中/降级也能搜到，T-S-10）；不要依赖 `/relations/.../m.thread` 或 `m.replace` 关系查询（Tuwunel 2.0.0 返回 404），维持 §5.7 降级分支。

## 8. V7 — 认证关闭实例的 principal 覆盖

**隔离实例**：`AGENT_IM_AUTH=disabled`、临时 dataDir、state 中 `human.id=@human:localhost`（无 `matrixId`）、房间 1 `memberIds` 含 human、房间 2 仅含 `bob`；隔离 Tuwunel 中 human 已加入房间 1（3 条 `v7needle` 消息），房间 2 为 bob 私有。

| 检查 | 结果 |
| --- | --- |
| `store.human` 与 principal | 存在；`store.human.matrixId` 不存在 → `principalId = store.human.matrixId ?? store.human.id = @human:localhost`；目标房间 1 的 `memberIds` 包含该 ID；房间 2 不包含 |
| `store.human` 成员覆盖不足的房间 | 清空前 `/api/search?q=v7needle` 返回 3 条，仅来自房间 1；房间 2（bob 私有 / 缺 human）未返回 |
| `/clear` 写入键 | `POST /api/rooms/:id/clear` 200；`state.json.roomPrefs` 顶层键为 `store.human.id`（`prefMatchesHumanId=true`），`clearedAt` 写入该键下 |
| 清空前后 `/api/search` | 清空前 3 条 → 清空后仍 **3 条**（未按 `clearedAt` 过滤） |
| 清空前后 `/api/rooms/:id/messages` | 清空前 3 条 → 清空后仍 **3 条**（`viewer: authUser=null`，同样未按 `clearedAt` 过滤） |
| 代码事实（`app/server.mjs`） | `authUser = authEnabled ? auth.verify(...) : null`；`/api/search`：`viewerId = authUser?.matrixId ?? authUser?.id ?? null`，`roomMessagesPage(..., { viewer: authUser })`，`canAccessRoom` 只在 `authEnabled &&` 时检查；`/clear`：`viewerId = authUser?.matrixId ?? authUser?.id ?? store.human.id`；`/api/rooms/:id/messages`：`roomMessagesPage(..., { viewer: authUser })` |
| 主实例 state **只读**核对 | `store.human` 存在、无 `matrixId`、`id` 为 Matrix ID；6/6 个房间的 `memberIds` 均包含 principal ID；`roomPrefs` 顶层键即 `store.human.id` → **当前主实例数据无成员覆盖缺口，无需修数据** |

**结论**：

- 认证关闭时 `store.human` 身份与成员覆盖满足设计前提（隔离实例与主实例只读核对均通过）。
- **发现当前实现缺口（S1 必须落地设计 v2）**：`/api/search` 在 `AGENT_IM_AUTH=disabled` 时使用 `viewer=null`，既未执行 `canAccessRoom(principal, room)` 也未应用 `clearedAt`；而 `/clear` 把 `clearedAt` 写在 `store.human.id` 下 → 清空历史后搜索结果与消息列表仍返回已清空消息（实测）。（`/api/rooms/:id/messages` 当前也存在同一 viewer=null 问题，S1 改动搜索时应统一 principal 解析，避免两处键不一致。）
- S1 要求：认证关闭时 `principal=store.human`，`principalId=principal.matrixId ?? principal.id`，`/api/search` 的 Matrix 路径、扫描路径、`/clear` 与 `roomMessagesPage`/`clearedAt` 键均使用同一 `principalId`；`canAccessRoom` 在两种认证模式下无条件执行；`principal` 缺失/无 id → `503 {error:"principal_unavailable"}` 且不调用 Matrix/扫描（当前实现无此 fail-closed 分支，需 S1 新增并补测试 T-S-17/18/19）。
- 房间 `memberIds` 缺 principal 时按设计应搜不到（实测当前实现因 homeserver 成员校验也不会返回，但非应用层显式保证；S1 加 `canAccessRoom` 后由应用层显式拒绝）。

## 9. 对设计稿/ S1 的实现建议（非产品代码改动）

1. **页大小**：`MatrixClient.search` 增加 `filter.limit`（以及 `rooms`/`senders`/`types`），不要依赖 query `limit`；`query.limit` 保留兼容。`filter.limit` 上限实测可到 100，可支撑 `limit` 默认 50/100 时 1 次调用取满。
2. **计数**：忽略 Matrix 原始 `count`（senders/types 过滤下不准确）；`total === results.length === visible`、`totalExact:false`（空 `q` 除外）按设计执行。
3. **排序/分页**：Tuwunel 2.0.0 返回时间倒序且 `next_batch` 稳定不重 → `MATRIX_ORDER_RECENT=true`；`order_by` 参数本身不保证被遵守，保留 `order_not_recent` 检测作为其他 homeserver 的防御。
4. **编辑/撤回**：按 §5.7 处理 edit 事件（不独立展示、取编辑文本、`id=targetId`）；不要假设 `getEvent(target)` 已合并编辑文本；撤回结果不返回（实测索引已移除）；Tuwunel 2.0.0 无 `/relations`（`m.thread` 404），不依赖该端点。
5. **线程回复**：搜索结果保留 `m.relates_to`，现有 normalize 可映射 `threadId`；扫描侧收集 `threadMessages` 保持必要（T-S-10）。
6. **principal/clearedAt**：认证关闭统一 `principal=store.human`、`principalId=principal.matrixId ?? principal.id`；`/api/search`、`/clear`、消息读取、扫描的 `clearedAt` 键一致；`canAccessRoom` 无条件；缺 principal → 503 fail closed。
7. **匹配/空态文案**：Tuwunel 全文检索是整词匹配（CJK 整段 token、拉丁大小写不敏感整词、标点切分、emoji/特殊字符不索引；无子串/前缀）；本地窗口内提供字面 `includes` 保证。空态/帮助文案需说明“覆盖已同步历史；窗口内支持中文/特殊字符字面子串，更早历史按服务端整词检索”。
8. **§3.5 决策**：请 @rsi-lead / @admin 确认 V2 的验收口径——按设计稿“窗口内保证 + 窗口外 best-effort”继续 S1，还是要求窗口外中文/特殊字符必中（后者触发方案 C 重估）。

## 10. 未覆盖 / 限制

- 仅在 Tuwunel **2.0.0**、单机 WSL 隔离实例上实测；其他 homeserver 版本/实现的 `/search` 行为（排序、`filter.limit`、tokenizer）可能不同 → 实现需保留 `order_not_recent`/`matrix_failed` 降级与 `filter.limit` 缺失兜底。
- V5 规模为 800 条消息/4 可见房；未压测 50 房 × 5 页（25,000 事件）的全局扫描与 100+ 次/分钟限流；S1 需按 §8/T-S-28 在隔离实例补测。
- V4 验证的是“本机 `/search` 是否覆盖本机已持有事件”，未包含跨主机网络延迟/大历史回填、E2EE（明确不在 MVP）。
- V7 的“503 principal_unavailable”为 S1 设计新增行为，S0 阶段仅记录当前无 fail-closed 分支；未在隔离实例上破坏 `store.human` 触发启动失败（避免伪造无效状态）。
- 未运行 UI/browser-functional（S0 仅后端实测；S2/S3 验收时另行覆盖 T-S-22..30）。
