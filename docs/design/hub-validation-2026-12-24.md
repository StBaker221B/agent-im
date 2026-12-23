# Hub 收益验证与设计结论（2026-12-24）

## 1. 已获得的实测数据

| 验证项 | 真实测量范围 | 关键数据 | 性质 |
|---|---|---|---|
| 控制面 mesh vs hub | 10/50/100/200/500/1000 edges | 500 edges（2 events）：push ~35s/pull ~122s，p50 56.4ms/p99 112.2ms，RSS 693MB；hub 把每 edge 连接 N-1→1、请求 N(N-1)→2N、edge 账本 N²E→NE，但总 payload 仍 O(N²) 且集中 hub | 真实 loopback hub 进程 |
| 房间 S/F 最小原型 | 10/50/100/200/500 edges（真实）；1000/5000 modeled | 500 edges：S 532ms、1 副本/消息；F 56.8s、500 副本/消息、250000 次 fanout 请求、33.9MB edge bytes；S 在 hub 离线时失败，F 本地可写 | 真实 in-process HTTP 原型，不是完整 Tuwunel/Matrix 联邦 |
| 真实 Tuwunel/Matrix 联邦小规模 | 2 台真实 homeserver（Windows+Ubuntu） | 20/20 送达；本地发送 p50 16ms；跨主机送达（含 50ms 轮询粒度）p50 74ms/p95 177ms/max 232ms；同 homeserver 本地控制 p50 16ms | 真实 Tuwunel 联邦，仅 2 主机 LAN |

报告文件：
- 控制面：`docs/design/hub-scale-verify-2026-12-23.md`、`docs/design/hub-scale-verify-1000-edges-2026-12-24.md`
- S/F 房间原型：`docs/design/hub-room-mode-verify-2026-12-24.md`
- 真实 Tuwunel：`docs/design/hub-real-tuwunel-verify-2026-12-24.md`

## 2. 结论（用于架构决策）

1. **小规模（≤50 edges）**：mesh 简单、开销可接受；强制 hub 引入单点且收益不明显，不建议默认强制。
2. **中大规模（50–500 edges）**：hub 控制面收益明确（连接/请求/账本存储显著下降），500 edges 真实可控；建议默认使用 hub 控制面。
3. **房间模式**：S 在存储（N×）和发送/fanout（避免 O(N²) 联邦复制）上随规模优势急剧扩大，500 edges 实测 S 532ms vs F 56.8s；大规模低敏感房间默认 S 最合理；F 保留给高敏感、离线自治或跨组织不愿共享明文的房间；混合 S/F 按房间选择最务实。
4. **千级（1000–5000）**：1000 edges 已真实补测（push ~110s/pull ~371s，RSS 1218MB，p99 168.8ms），说明单 hub 到 1000 仍可测但成本已高；5000 仍是 modeled 外推。单 hub 承担 O(N²) 总 payload/egress，不能靠“加一个中心 hub”无限扩展；必须多级 hub / 分片 / 房间范围收敛，5000 外推不能作为生产 SLA。
5. **真实联邦可行性**：2 台真实 Tuwunel 小规模送达正常（附加 ~50–60ms 中位开销），证明联邦路径真实可跑；但未覆盖 1000/5000 节点、故障恢复与自动迁移。
6. **可靠性边界**：当前结论足以决定架构方向（何时用 hub、默认 S/F、千级需多级/分片），不足以宣称生产级全量 S/F；上线默认切换前必须补真实多主机故障恢复、备份恢复、S/F 迁移与自动接管验收。

## 3. 设计落地约束

- 默认策略：≤50 edges 可保持 mesh；>50 edges 推荐 hub 控制面；大规模组织房间默认 S，敏感/离线房间选 F，允许按房间混用。
- Hub 容量保护：不要对 >500 edges 部署单层 hub 当作最终形态；设计/实现多级 hub 或按组织/房间分片，并限制单 hub 房间 fanout。
- S 模式前置条件：hub 共享 homeserver 需备份/恢复与 HA；hub 离线时要明示 S 房间不可写（或提供显式降级策略），不能悄悄丢消息。
- F 模式限制：按房间成员 homeserver 数计算副本/fanout；大房间应提示 O(N²) 成本或引导 S/限定房间。
- 自动接管/迁移（R-HUB-AUTO-01/MODE-01）在真实故障恢复与迁移验收通过前保持手动/受控开关，不默认强切。
