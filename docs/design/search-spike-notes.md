# R-SEARCH-01 S0 隔离实测记录（V1–V7 gate）

- 任务：`task-mxygeduh-7bcdd4`（R-SEARCH-01 S0 隔离实测，V1–V7 gate；仅产出实测记录，不改产品代码）。
- 角色：architect（@rsi-designer）；执行时间：2026-12-22（UTC 08:44–08:52）。
- 基线：`origin/main` = `ccb702c`；本文件为唯一新增文件（`docs/design/search-spike-notes.md`），无产品代码改动。
- 被测对象：Tuwunel **2.0.0**（隔离实例）与 `GET /api/search` 基线实现（`app/server.mjs` @ `ccb702c`）、`engine/src/matrix-transport.mjs`（`search()` / `#normalize`）。
- 依据：`docs/design/search.md` §11.1（V1–V7）、§3.5（重估条件）、§4.3（常量）、§8（候选目标）、§5.2/§5.4/§5.6/§5.7/§5.9、§11.2（T-S-09/10/11/18/19/28）。

## 0. 结论先行

1. **V1（`/search` 能力）**：可用、稳定。`filter.rooms` / `filter.senders` 生效；`next_batch` 只能经 query 参数传（放 `room_events.next_batch` 被忽略）；**`limit` 只能经 `room_events.filter.limit` 传，query `?limit=` 被忽略（默认每页 10）**；`next_batch` 续翻稳定、`origin_server_ts` 严格倒序（跨页不重不漏、重复运行序列一致）。`order_by` 被忽略（`rank`/`recent`/非法值行为相同，恒为时间倒序）→ **判定 `MATRIX_ORDER_RECENT = true`**（按 V1 判据）。`count` 不可靠：尊重 `filter.rooms`、**忽略 `filter.senders`** → 佐证 §5.2「不使用 raw `count`」。非法 `next_batch` 返回 **500 `M_UNKNOWN`**（非 400）→ S1 须映射 `400 invalid_cursor`。
2. **V2（中文/大小写/特殊字符）**：Tuwunel 是**整词（whole-token）+ AND** 检索：ASCII 整词、大小写不敏感；**中文以标点/空白分段的「整段」为一个 token，段内子串不命中**（`星河漫游` 在「关键词是星河漫游。」漏检，独立成段才命中）；**emoji 不建索引**；纯标点查询全漏；`@ # + - ( ) [ ] * ?` 等作分词符拆掉（含字母数字的混合词仍可命中）。→ **本地窗口扫描是中文子串 / emoji / 纯特殊字符的唯一保证**；窗口外（Matrix 侧）中文子串不可召回 → **命中 §3.5 条件 1 的决策点（见 §8）**。
3. **V3（编辑/撤回形态）**：搜旧文本 → 返回**原事件**（`content.body` 仍旧、无 edit 标记）；搜新文本 → 返回 **edit 事件**（`m.replace` + `m.new_content`；engine normalize → `kind:"edit"` / `targetId` / 新文本）；**撤回后原文 0 命中**；但**目标已撤回的 edit 事件仍被新文本命中**（悬空编辑）→ S1 必须解析 target 并丢弃已撤回目标。
4. **V4（联邦房间覆盖）**：单机隔离环境无法复现真实联邦（`federation.enable=false`、无第二 homeserver、不动生产数据）。已得间接证据：**`/search` 按用户已加入房间过滤**（非成员 alice 搜 `other` 房消息 → 0；成员 bob → 1）；「本机 DB 已同步的远端事件可搜」属代码/规范推理，未在真实联邦环境实测（残余项见 §10）。
5. **V5（延迟与负载）**：远低于 §8 候选目标与 §4.3 预算。隔离 50 房（4×130 + 43×30 = 1810 事件）基线 `/api/search`：`pages=5` 全局 p50 170 ms / p95 198 ms；`pages=1` p50 129 / p95 147 ms；并发 5 时 p95 215 ms（pages=1）/ 289 ms（pages=5）；原生 `/search` p95 2.7–9.9 ms。**§4.3 常量相对实测保守**（样本小、隔离数据量小，见 §6）。
6. **V6（线程回复）**：`/search` 能命中线程回复（2/2），原始事件带 `m.relates_to.rel_type="m.thread"` + root `event_id`；engine normalize → `threadId`=root、`replyTo`=root；普通回复 `threadId="main"`、`replyTo`=root。**基线扫描只读 `chunk.messages`（`threadId==="main"`），不含 `threadMessages`** → 扫描侧收集 `threadMessages` 确有必要（T-S-10 设计成立）。
7. **V7（认证关闭 principal / `clearedAt`）**：`store.human` 存在，`human.id = "@<user>:localhost"`、无 `matrixId` → `matrixId ?? id` 取 `id`；`POST /api/rooms/:id/clear` 写 `roomPrefs[store.human.id].clearedAt`；但**基线 `/api/search` 与 `GET /api/rooms/:id/messages` 在 `AGENT_IM_AUTH=disabled` 下以 `authUser=null` 作 viewer → `clearedAt` 完全不生效**（清空后搜 pageprobe 仍 36/36 条且全部 `createdAt <= clearedAt`；`/messages` 47/47 同样未过滤）→ 基线缺陷，S1 按 §5.6 的 `principal` 统一修复。`store.human` 无 id → 启动即崩（`Error: matrix: userId required`，`ensureHumanSession`）；无 `accessToken` → 启动即抛（`no state found ...`）；**基线不存在 `503 principal_unavailable` 路径**（S1 新增）。
8. **§3.5 判定**：条件 1 **部分成立、需拍板**：中文子串/emoji/纯特殊字符在本地窗口之外不可召回；条件 2/3/4 未触发（延迟远低于预算、不使用 raw `count`、上游可用）。**建议不停方案 B**，由 @rsi-lead / @admin 在 §8 的三选一中拍板（推荐 ①+②：明确「窗口外只保证整词」的覆盖口径，同时为 CJK/emoji 查询提供扫描续页；如要求窗口外中文子串必中 → 触发 `LocalIndexBackend` 重估）。

## 1. 环境与隔离（可复现）

- 隔离 homeserver：用 `app/test/helpers/tuwunel.mjs`（WSL 发行版 `agentim` 内 `/opt/tuwunel/usr/sbin/tuwunel`，**2.0.0**）拉起；`server_name=localhost`、随机 loopback 端口、`/tmp/agentim-hub-tuwunel-*` 独立新库、`federation.enable=false`、registration token 随机。
- 隔离控制面：在任务 worktree（`ccb702c`）上以独立 `AGENT_IM_DATA_DIR`（`<WORKSPACE>/s0-spike/appdata*`）启动 `node app/server.mjs`，`AGENT_IM_AUTH=disabled`、`AGENT_IM_SECRETS=disabled`、随机 loopback 端口；子进程 env 白名单构造，**不继承**生产 `AGENT_IM_*`。
- 生产未触碰：未读写 `app/data` 状态、未请求 8790/8791/8008；隔离 Tuwunel 与临时目录用后已停止并删除（`ps` 仅余生产 Tuwunel；8790/8008 监听进程未变）。
- 夹具：用户 `alice`（human/principal）、`bob`、`carol`（+ `dave/erin/frank` 备用）；房间 `main`（alice+bob+carol）、`two`（alice+bob）、`other`（carol+bob，**alice 非成员**）、`bulk01..bulk47`（alice+bob；前 4 房各 130 条、其余各 30 条，共 1810 条 bulk 消息）；另有 V1/V2/V3/V6 专项消息约 90 条。
- 复现方式：探针脚本在 `<WORKSPACE>/s0-spike/`（`01-setup.mjs` → `02-fixtures.mjs` → `03-probes.mjs` → `04-probes-extra.mjs` → `05-app.mjs` → `06-latency50.mjs`），原始 JSON 结果同目录；**脚本与结果未入库**（按任务要求只新增本记录文件）。探针间 Tuwunel 被外部终止过一次，用同库重启后继续（`04-probes-extra.mjs` 起的数据来自重启后实例，DB 同一份）。
- 请求形状（V1/V2/V3/V6 直连 `/search`）：`POST /_matrix/client/v3/search?limit=<n>&next_batch=<bs>`，body `{"search_categories":{"room_events":{"search_term":"…","event_types":["m.room.message"],"order_by":"recent","filter":{"rooms":[…],"senders":[…],"limit":<n>}}}}`。

## 2. V1 — Tuwunel `/search` 能力

| 探测 | 结果（200 除非注明） | 结论 |
| --- | --- | --- |
| 基本查询 `cap-alpha`（alice） | `count=2`、2 条：`main`/`two` 各 1；按 `origin_server_ts` 倒序 | 可用；返回结果含 `content/event_id/origin_server_ts/room_id/sender/type/unsigned` |
| 自定 `?limit=1` | **返回 10 条**，`next_batch="331"` | **query `limit` 被忽略**（默认每页 10） |
| `filter.limit=1/3/10/20/50/100/101/500` | 1/3/10/20/36/36/36/36 条 | **`room_events.filter.limit` 生效**；≥50 与 100/101/500 不报错（被夹取/全量） |
| `filter.rooms=[two]`（`cap-alpha`） | 仅 `two` 1 条 | 生效 |
| `filter.rooms=[main]` / `[other]` | 1 条 / 0 条 | 生效（`other` 非成员 → 0） |
| `filter.senders=[bob]`（`pageprobe`） | n=10（默认页）、全是 bob；**`count=36`** | senders 生效；**`count` 未按 senders 过滤** |
| `filter.senders=[carol]`（`pageprobe`） | n=8、全是 carol；**`count=36`** | 同上 |
| `rooms=[two]` + `senders=[alice]`（`pageprobe`） | n=6（two 内 alice 的 6 条）、`count=12` | `count` 反映 rooms（two 共 12）但不反映 senders → **raw `count` 不可当精确 total** |
| `filter.types=["m.room.message"]` | n=10 | 生效（缺省 event_types 时也只返回 `m.room.message`） |
| `order_by:"recent"` / `"rank"` / `"bogus"` | 三者顺序相同：严格 `origin_server_ts` 倒序 | **`order_by` 被忽略，恒为时间倒序**（不提供 rank 相关性排序） |
| 分页 `order_by:"recent"`、每页 10、`?next_batch=` | 10/10/10/6 = 36 条；页内和跨页均严格倒序；无重复；两次运行序列完全一致 | **`next_batch` 稳定续翻** |
| 分页 + `filter.rooms=[main]`（`pageprobe`，24 条） | 10/10/4 = 24 条，仅 main，跨页倒序 | 过滤 + 分页组合稳定 |
| `room_events.next_batch` 放 body | 每页重复返回同一批 10 条、`next_batch` 不变 | **body 的 `next_batch` 被忽略；必须走 query 参数** |
| 非法 `next_batch="not-a-real-token-xyz"` | **500** `{"errcode":"M_UNKNOWN","error":"invalid digit found in string"}` | 上游对坏游标抛 500 → 应用层须校验/映射 `400 invalid_cursor` |
| 空 `search_term` / 纯空白 | 200：`{count:0, results:[]}`（空白时 `highlights` 为 3 个空串） | 空/空白不返回结果 |
| 非法 `order_by:"bogus"` | 200，同 recent | 不校验参数 |

**`MATRIX_ORDER_RECENT` 判定：`true`**（按 §11.1 V1 判据：返回按时间倒序 + `next_batch` 可稳定续翻）。注：这是「`order_by:"recent"` 下成立」；因 `order_by` 被忽略，无法用 rank 语义区分，但 `recent` 明确可用。
**给 S1 的直接结论**：`engine/src/matrix-transport.mjs:213-238` 的 `search()` 目前把 `limit` 放 query（被忽略 → 实际每页 10）、未传 `filter`/`order_by`；S1 需改为 `room_events.filter.limit = 剩余所需条数`（+ `rooms/senders`、`order_by:"recent"`），`next_batch` 保持 query 参数；`next_batch` 取回值形如 `"331"`（短数字串，不透明处理即可）。

## 3. V2 — 中文 / 大小写 / 特殊字符（75 次查询：42 命中 / 33 漏检）

夹具（`main`，alice 发送，除注明外）与结果（全文命中见 `<WORKSPACE>/s0-spike/probe-results.json` 的 `v2`）：

| 夹具文本 | 命中 | 漏检 |
| --- | --- | --- |
| `今天我们来测试中文搜索功能，关键词是星河漫游。` | — | `星河漫游`、`中文搜索`、`星河`、`漫游`、`搜索功能`、`关键词 星河漫游`、`星`；仅 `关键词是星河漫游`（整段）命中 |
| `测试单字：龙。` | `龙` | `单字`（单字属于「测试单字」整段） |
| `中文搜索功能在这里出现一次` | — | `中文搜索功能`、`搜索功能` |
| `中文标点：你好，世界！测试结束。` | `你好，世界`、`世界！`、`测试结束`、`你好,世界` | —（标点分段后整段命中） |
| `HelloWorld CamelCase MiXeD` | `HelloWorld`/`helloworld`/`HELLOWORLD`/`CamelCase`/`camelcase`/`MiXeD`/`mixed` | —（ASCII 整词、大小写不敏感） |
| `emoji 😀🚀 表情符号 test` | `表情符号`、`emoji`、`emoji 表情符号` | `😀`、`🚀`、`😀🚀`（**emoji 不建索引**） |
| `符号 + - " ( ) @ # : / * ? 测试` | `符号` | `+`、`-`、`"`、`(`、`)`、`@`、`#`、`:`、`/`、`*`、`?`、`+ -`、`( )`、`@ #`、`: /`、`* ?`、`# : / * ?`、`( ) @ # : / * ?`（纯标点/全分词符查询 0 命中） |
| `P@ssw0rd#1 + foo-bar (beta) [x] *y* ?z` | `P@ssw0rd#1`、`P@ssw0rd`、`ssw0rd`、`foo-bar`、`(beta)`、`[x]`、`*y*`、`?z`、`foo-bar (beta)` | —（分词符拆开后 AND 命中：`P@ssw0rd#1` → `p`+`ssw0rd`+`1`） |
| `supercalifragilisticexpialidocious` | 整词 | `califragilistic`、`supercali`（**无子串/前缀匹配**） |
| `SEARCHTERM lowerUPPER mixEd123` | `SEARCHTERM`、`searchterm`、`lowerUPPER`、`mixEd123` | `mix`、`UPPER`（整词） |
| `quote "double" and single 'apos'` | `"double"`、`double`、`'apos'`、`apos`、`quote` | — |
| `path <DRIVE>:\Users\demo and 100% 50_50 a&b a=b`（原文含盘符路径） | `<DRIVE>:\Users\demo`、`100%`、`50_50`、`a&b`、`a=b`、`Users`、`demo` | — |
| 另一房间 `two`：`星河漫游 在另一个房间` | `星河漫游`（仅命中该条；`main` 的「关键词是星河漫游」不命中） | — |

补充验证：**AND 语义**（消息含 `rankprobe`+`alphaonly`）：`alphaonly betaonly` → 0、`andprobe betaonly` → 0、`alphaonly rankprobe` → 1、`你好 不存在` → 0、`你好 世界` → 1。
**判定**：Matrix 侧对中文是「标点/空白分段的整段」匹配，**不是子串**；emoji、纯标点不索引；ASCII 整词大小写不敏感、无子串。与 §5.4 的「本地窗口字面保证 + Matrix best-effort」设计一致；**但窗口外中文子串/emoji/纯特殊字符会漏**（见 §8）。
另：基线 `/api/search?q=星河漫游&pages=5` 返回 n=2（Matrix 1 条 `two` 房 + 本地扫描 1 条 `main` 房）——扫描补住了 Matrix 漏掉的中文子串，证明窗口内兜底有效。

## 4. V3 — 编辑 / 撤回返回形态

| 查询 | 原始 `/search` 返回 | engine `#normalize` / `MatrixClient.search` | 对 S1 的含义 |
| --- | --- | --- | --- |
| `apple-oldterm`（编辑前原文） | 原事件 `$GC6K…`，`content.body` 仍是旧文本；无 edit 信息 | `kind:null`、`text` 旧文本 | **旧文本仍可命中且正文是旧的**：若 edit 事件不在扫描窗口/未解析，直接展示会用旧文本 → 需按 §5.7 解析最新文本或降级标注 |
| `edited-newterm` / `banana-new`（编辑后新文本） | edit 事件 `$BVJt…`：`content.body="* edited-newterm banana-new"`、`m.new_content.body="edited-newterm banana-new"`、`m.relates_to={rel_type:"m.replace", event_id:$GC6K…}` | `kind:"edit"`、`targetId:$GC6K…`、`text:"edited-newterm banana-new"`（取 `m.new_content.body`） | `kind:"edit"` 不可作为独立结果展示；解析 target；去重（同一 target 的旧文本命中与 edit 命中） |
| `kiwi-redact-secret` / `kiwis`（已撤回消息原文） | 0 条（撤回后从索引移除） | `events: []` | 撤回消息不出现（符合 §5.7） |
| `mango-old`（编辑后被撤回） | 0 条 | `events: []` | — |
| `papaya-new`（编辑后被撤回的新文本） | **edit 事件 `$qL8…` 仍命中**，其 `targetId=$-QV6…` 已撤回、`unsigned.redacted_because` 不在 edit 上 | `kind:"edit"`、`targetId` 指向已撤回目标 | **悬空编辑**：S1 解析 target 发现已撤回 → 丢弃（不得展示）；建议计入 `warnings` 或静默丢弃（T-S-14） |

补充：被撤回的原始事件在 `/search` 中不出现，也没有「tombstone」条目；`unsigned` 字段存在（结果不含 `m.relations` 等额外结构，仅 `content/event_id/origin_server_ts/room_id/sender/type/unsigned`）。

## 5. V6 — 线程回复

| 查询 | 原始 `/search` | engine normalize |
| --- | --- | --- |
| `threadreply-zebra`（2 条线程回复：`main` 与 `two`） | 2/2 命中；`content["m.relates_to"]={rel_type:"m.thread", event_id:<root>, is_falling_back:true, m.in_reply_to:{event_id:<root>}}` | `threadId`=<root>（非 `"main"`）、`replyTo`=<root>；`text` 正常 |
| `threadroot-threadroot`（根消息） | 1 条 | `threadId:"main"`、`replyTo:null` |
| `plainreply-yak`（普通引用回复） | 1 条，`m.relates_to={"m.in_reply_to":{event_id:<root>}}` | `threadId:"main"`、`replyTo`=<root> |

**扫描侧必要性**：基线扫描循环只遍历 `roomMessagesPage(...).messages`，而该函数返回的 `messages` 已过滤 `threadId === "main"`（`app/server.mjs:3030` 附近），线程回复在 `threadMessages` 中；即**基线扫描不覆盖线程回复**，只能靠 Matrix。按 V2 语义，线程回复里的中文子串在 Matrix 同样漏检 → T-S-10 要求「扫描覆盖 `messages + threadMessages`」成立且必要。

## 6. V5 — 延迟与负载

**原生 Tuwunel `POST /search`**（隔离 loopback，`order_by:"recent"`，`filter.limit`）：

| 场景 | n | p50 (ms) | p95 (ms) | 备注 |
| --- | --- | --- | --- | --- |
| 全局 `filter.limit=20`（20 房/≈1000 事件） | 15 | 6.8 | 7.8 | `count=910`，`next_batch` 正常 |
| 全局 `filter.limit=50` | 10 | 8.6 | 9.6 | 只返回 36（语料上限） |
| 全局第 2 页（`?next_batch=`） | 10 | 6.7 | 8.5 | 与首页耗时相当 |
| 全局 `filter.limit=20` 并发 5（3 轮） | 15 | 7.6 | 9.9 | 15/15 成功 |
| 单房 `filter.rooms=[main]`（`pageprobe`，50 房语料） | 15 | 2.0 | 4.9 | n=20、`count=24` |
| 单房 `filter.rooms=[bulk01]`（130 条） | 15 | 1.7 | 3.1 | n=20、`count=130` |
| 单房 `filter.rooms=[bulk20]`（30 条） | 15 | 1.6 | 2.7 | n=20、`count=30` |

**基线 `GET /api/search`**（auth disabled，`source` 恒为 `matrix+scan`）：

| 场景（语料） | n | p50 (ms) | p95 (ms) | 返回摘要 |
| --- | --- | --- | --- | --- |
| 20 房：全局 `pages=1` `limit=20` | 15 | 60.4 | 70.6 | n=790、total=910、hasMore=true |
| 20 房：全局 `pages=5` | 10 | 85.1 | 97.6 | n=910（未按 limit 截断） |
| 20 房：稀疏 `needleextra` `pages=1` | 10 | 44.3 | 46.5 | n=79、total=91 |
| 20 房：无命中 `pages=5` | 10 | 58.3 | 80.1 | n=0 |
| 20 房：中文 `星河漫游` `pages=5` | 8 | 64.5 | 71.7 | n=2（Matrix 1 + scan 1） |
| 20 房：全局 `pages=1` 并发 5（3 轮） | 15 | 99.2 | 116.7 | 15/15 成功 |
| 50 房：全局 `pages=1` | 15 | 129.4 | 146.7 | n=1690、total=1810 |
| 50 房：全局 `pages=5` | 10 | 170.3 | 198.3 | n=1810（未截断） |
| 50 房：稀疏 `pages=1` | 10 | 103.2 | 110.2 | n=169、total=181 |
| 50 房：无命中 `pages=5` | 10 | 136.1 | 159.3 | n=0 |
| 50 房：`pages=1` 并发 5（3 轮） | 15 | 178.9 | 214.6 | 15/15 成功 |
| 50 房：`pages=5` 并发 5（3 轮） | 15 | 252.9 | 289.1 | 15/15 成功 |

**对照 §8 候选目标**（单房 ≤800 ms、全局 ≤2 s、稀疏 ≤2 s、降级 ≤1.8 s）：全部远低于目标。**对照 §4.3 常量**：`MATRIX_DEADLINE_MS=2000`、`SCAN_DEADLINE_MS=1500`、`MATRIX_UPSTREAM_MAX_CALLS=4`、`SCAN_ROOMS_MAX=50`、`SCAN_PAGES_MAX=5` 在隔离环境有充分余量（50 房 pages=5 单请求 p95 ≈198 ms，并发 5 下 ≈289 ms）。**注意**：样本量 10–15、隔离数据量约 1800 事件、WSL loopback；生产数据量/磁盘/多实例负载未覆盖，实测非承诺。**另**：基线 `results` 不按 `limit` 截断（pages=5 返回 1810 条）→ S1 的 `HARD_RESULTS_MAX=100` 与 `limit` 语义会显著减少响应体（T-S-11/16 需按 S1 定义验收）。并发 5 时 p95 约为单请求 1.3–1.6 倍，未见错误；S1 的 `SEARCH_CONCURRENCY=2/用户 → 429` 未在本基线（基线无限流）验证。

## 7. V7 — 认证关闭实例的 principal / `clearedAt`

隔离实例 `AGENT_IM_AUTH=disabled`、state 按 `scripts/init-instance.mjs` 形态构造（`human.id=@alice:localhost`，M-XID 作 id，无 `matrixId` 字段；`accessToken` 内联于 state，`AGENT_IM_SECRETS=disabled`）：

| 检查 | 结果 |
| --- | --- |
| `store.human` / principal | `human.id="@alice:localhost"`、`matrixId` 缺省 → `matrixId ?? id` = `@alice:localhost`；有 accessToken |
| 房间成员覆盖 | V7 行为在 20 房实例测得（`s0-other` 故意构造为非成员房 → `memberIds` 不含 principal，20 房中 19 房含）；50 房延迟实例同构（49/50 含 principal） |
| `POST /api/rooms/:id/clear` | 200 `{ok:true, clearedAt:1797929376025}`；`state.json.roomPrefs["@alice:localhost"][<room>].clearedAt` 已写入 → **clear 用 `store.human.id`** |
| 清空前 `/api/search?q=pageprobe` | n=36、total=36、source=matrix+scan |
| 清空后 `/api/search?q=pageprobe` | **n=36、total=36，36/36 条 `createdAt <= clearedAt`** → **`clearedAt` 未生效** |
| 清空后 `GET /api/rooms/:id/messages` | n=47，47/47 条 `createdAt <= clearedAt` → 同样未过滤 |
| 非成员房 `s0-other` | `q=cap-charlie-other-1` → n=0（Matrix 拒绝；scan 因 alice 无法读该房被 `catch{break}` 静默吞掉）→ 无泄漏，但错误被吞 |
| `store.human` 缺 `accessToken` | 进程启动即退（`store.mjs:219`：`no state found ...`），exit 1；无 503 路径 |
| `store.human` 缺 `id` | 进程启动即崩：`Error: matrix: userId required`（`matrix-transport.mjs:47` ← `ensureHumanSession` `server.mjs:1342`）；无 503 路径 |

**根因（基线代码）**：`/api/search` 的 `viewerId = authUser?.matrixId ?? authUser?.id ?? null`（`app/server.mjs:14783` 附近）、扫描调用 `roomMessagesPage(..., { viewer: authUser })`（`:14803`）、`/messages` 路由 `viewer: authUser`（`:14878`）→ 认证关闭时全为 `null`，`clearedAtFor` 得 0；而 `/clear` 用 `store.human.id`（`:14937`）。认证开启时两处都用 `authUser`（静态推断一致，未在认证开启实例实测）。
**对 S1 的直接结论**：① `principal = authUser?.matrixId ?? authUser?.id ?? store.human?.matrixId ?? store.human?.id`；`/api/search`（Matrix 过滤 + 扫描）与 `roomMessagesPage` 的 `viewer` 都传 principal（不可传 `null`），并**无条件**执行 `canAccessRoom` + `clearedAt`（T-S-17/18）。② 基线 `503 principal_unavailable` 不存在且「human 无 id」会在启动期崩 → S1 需明确定义：启动期校验（拒绝启动或补全）vs 运行期 503；至少 `/api/search` 在 principal 不可解析时须 `503`、不调 Matrix/不扫描（T-S-19）。③ `/messages` 与 `/api/search` 在认证关闭下的 `clearedAt` 是同一个 viewer 键缺陷，建议 S1 一并统一或在 PR 中显式列出边界（交 lead 决定归属）。

## 8. 是否触发 §3.5 重估（kill criteria）与建议

| §3.5 条件 | 实测 | 判定 |
| --- | --- | --- |
| 1. `/search` 对 `m.room.message` 不可用/极不稳定，或中文与特殊字符在**本地窗口之外**的召回无法满足验收用例，且无法通过放宽扫描窗口/预算在可接受延迟内兜底 | `/search` 稳定可用；**中文子串/emoji/纯标点/ASCII 子串在 Matrix 侧漏检**（§2/§3）；窗口内由 scan 兜底；50 房 pages=5 p95≈198 ms，余量显示可放宽扫描窗口 | **成立/需拍板**：若验收/需求要求「历史里任意中文子串可搜」→ 窗口外无法满足 → 触发；若接受 T-S-09「窗口内字面保证」口径 → 不触发，但需改需求/空态文案 |
| 2. 带筛选的稀疏分页频繁耗尽 refill 预算（p95 > §8 候选 2 倍）且调参无效 | 未测 S1 refill（S1 未实现）；上游延迟 p95 ≤10 ms、filter.limit 生效（可一次取 `limit=剩余`）；稀疏 `needleextra` 在 `filter.limit` 下无需多轮 | **未触发**（待 S1 实现后 T-S-12/28 复测） |
| 3. 需求方要求全量历史必中/精确总数/跨 homeserver 回源 | 需求未提出；`count` 不可用已由设计排除 | 未触发 |
| 4. homeserver 搜索不可用成为常态 | 未观察到；隔离实例 15/15、并发 5 均成功 | 未触发 |

**建议给 @rsi-lead / @admin 的选项**（推荐 ①+②）：
- ① **接受覆盖口径**：保持 MVP 范围，明确「中文子串/emoji/纯特殊字符仅在本地窗口（每房最近 ≤ `pages×100` 事件，首页合并 ≤ `SCAN_SUPPLEMENT_MAX`=20 条）内保证；窗口外为整词匹配（中文需与标点/空白分段的整段一致）」，同步 T-S-09 措辞、空态文案与 `requirements.md` 表述。
- ② **CJK/emoji 查询增强**：检测查询含 CJK/emoji/纯特殊字符时，允许 scan 结果续页（`mode:"s"` 游标或扫描优先）并适度提高 `SCAN_PAGES_MAX`（实测余量支持：50 房 pages=5 p95≈198 ms，§8 候选 ≤2 s）——需 S1 设计小改（扫描补充目前仅首页 ≤20 条、后续页只翻 Matrix）。
- ③ **触发重估**：若要求窗口外中文子串必中 → 按 §3.5 启动 `LocalIndexBackend` 评估（方案 C hybrid）或重划 MVP 口径。

## 9. 给 S1 的其它实现提示（来自实测）

1. `MatrixClient.search` 扩展：`filter`（`rooms`/`senders`/`limit`/`types`）+ `order_by:"recent"`；`limit` 必须进 `filter.limit`（query `?limit=` 被忽略，现状实际每页 10）。
2. 游标 `bs`：取 `next_batch` 原样（query 参数传回）；上游对坏 `bs` 返回 500 → S1 自行校验并映射 `400 invalid_cursor`。
3. 不使用 raw `count`（含 senders 时不准）；`total` 只能由过滤后的结果计算。
4. edit 悬空：`kind:"edit"` 的 target 已撤回时丢弃；旧文本命中返回的原事件正文可能过时（§5.7/T-S-14）。
5. 线程回复：Matrix 命中保留 `threadId`；扫描必须合并 `chunk.messages` + `chunk.threadMessages`（现状 `roomMessagesPage` 已分列返回）。
6. 权限：scan 与 Matrix 路径都必须在应用层执行 `canAccessRoom(principal)`（认证关闭也不能省）；scan 的 `catch { break; }` 不宜静默吞错误（至少记 `warnings`）。
7. `principal` 统一键与 `clearedAt` 双路径过滤（见 §7）；`/clear` 已用 `store.human.id`，保持一致。
8. 空/纯空白 `q` 走应用层短路（与现状一致）；上游空白查询返回 `count:0` 但 `highlights` 为 3 个空串（无意义）。
9. 基线 `/api/search` 响应未按 `limit` 截断（一次可返 1810 条）→ S1 的 `limit`/`HARD_RESULTS_MAX`/`SCAN_SUPPLEMENT_MAX` 会改变返回量，属预期（旧客户端无回归风险，T-S-01/11/16 按 S1 定义验收）。

## 10. 残余风险 / 未覆盖项

- **真实联邦**：V4 只做了成员可见性间接验证；「已同步到本机的远端用户事件可被 `/search` 命中、未回填的远端历史不可搜」未在真实联邦环境实测（需第二 homeserver；不动生产数据）。建议在 S1 后的功能验证或由 reviewer/lead 决定是否补一次受控联邦验证。
- **生产规模/负载**：延迟数据来自隔离 loopback、约 1800 事件、单进程；生产 DB 规模、磁盘、多个并发用户下的 `/search` 与扫描耗时未覆盖（S1 后 T-S-28 需在隔离实例复测）。
- **认证开启路径**：V7 仅在 `AGENT_IM_AUTH=disabled` 实例实测；`authEnabled=true` 的 `clearedAt`/principal 行为为静态推断，需 S1 单测/路由测试覆盖（T-S-17/18）。
- **S1 refill / 游标**：T-S-11/12/13 的 mock 场景未在 S0 覆盖（S1 实现后验证）。
- 隔离 Tuwunel 中途被外部终止一次（非方案问题；同库重启后数据一致，结果不受影响）。

## 11. 原始证据（本机工作空间，未入库）

- `<WORKSPACE>/s0-spike/probe-results.json`：V1（22 项）、V2（75 查询）、V3/V6 原始+engine 归一化、V4 成员可见性。
- `<WORKSPACE>/s0-spike/probe-extra.json`：rank/recent/order 对比、AND 语义、`filter.limit` 边界、CJK 边界、非法 `next_batch`。
- `<WORKSPACE>/s0-spike/app-results.json`：20 房基线 `/api/search` 延迟、V7（principal/clear/clearedAt）、V7b/V7c 启动失败日志摘要。
- `<WORKSPACE>/s0-spike/latency50-results.json`：50 房延迟、并发 5、单房原生 `/search`。
- `<WORKSPACE>/s0-spike/app-server*.log`：隔离控制面启动/运行日志（含 `userId required`、`no state found` 原始错误）。

## 变更记录

- 2026-12-22：新增本文件（S0 隔离实测记录 V1–V7；基线 `ccb702c`）。未改产品代码与 `docs/design/search.md`；§8 的 §3.5 决策点待 @rsi-lead / @admin 拍板。

