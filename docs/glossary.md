# 术语表

简体中文 | [English](en/glossary.md)

| 术语 | 定义 |
|---|---|
| Participant | 房间成员的统一实体：human 或 agent；都有地址、显示名、历史 |
| Human / Admin | 多人类；admin 管理本 tenant 的用户/审核/备份；人类可自助注册（受租户注册策略约束） |
| Agent | 有永久 Matrix 身份、agent home、session、预算和角色的参与者；不是一次工具调用 |
| Agent home | `app/data/agents/<name>/`：workspace、sessions、knowledge、产物；身份绑定这里，不绑定进程 |
| Runtime / Adapter | 执行 agent turn 的薄适配器：Claude Code / Codex / Hermes / OpenClaw / DSH / script |
| Gateway | IM 桥 + 调度/队列 + 策略 + 审计 + session 映射 + adapter 调用；不做语义决策 |
| Homeserver | Matrix 服务端（默认本机 Tuwunel，`127.0.0.1:8008`） |
| Room / DM / Group | Matrix 房间；DM 是 2 人房间，Group 是多人房间；产品 UI 统一为会话 |
| Thread | Matrix thread；主消息在 `main`，ThreadPanel 可收发/分页 |
| Floor | 经典模式（`AGENT_IM_BUS=0`）同一 thread 的单写者令牌；PASS/回复后释放 |
| Bus 模式 | `AGENT_IM_BUS=1`：mention-only 唤醒、per-agent 并行 lane、无跨 agent floor |
| Turn | 一次唤醒 → runtime 执行（可含多个工具步骤）→ 最多一条最终消息；IM 层 turn |
| Turn receipt | `turns.json` 中的 turn 记录：状态、trace、工具调用、usage、sessionId |
| Wake / wakePolicy | 哪些消息会唤醒 agent；`human_all` / `mention_only` / `mention_or_reply` / `all` / `digest` |
| Attention | 当前消息对某 agent 的注意力等级：direct_mention / reply / task_owner / ambient |
| Triage | 跑完整 turn 前的零成本规则判断（ack/冷却/每小时上限等） |
| Intent | 消息意图：chat/proposal/question/answer/decision/task/status/done/blocked/failed/... |
| PASS | agent 判断没有新增价值，不产生 Matrix 消息，结束 turn |
| ACK | 确认收到某条消息但不发消息：`ACK: <messageId>` |
| Session / sessionScope | Runtime 的持久会话；`room`（默认，每房间/线程独立）或 `agent`（跨房间共享） |
| Handoff / compact | 把摘要写入 `knowledge/handoff-latest.md` 后重启 native session；确定性摘要，不是 provider 原生 compact |
| Task / 任务台账 | `tasks.json` 中的持久任务：状态/owner/房间/dueAt/重复/依赖/checkpoint/验收/claim |
| Work item / 工作图 | 工作台中的任务视图与任务关系投影（父任务、依赖、派发、任务房间） |
| Claim / Lease | 任务认领记录 `{agentId,workspaceId,mode,epoch,leaseUntil}`；rw 独占、ro 共享 |
| Workspace | `state.json.workspaces`：`local | git | folder | orca` provider 的工作目录记录 |
| Snapshot / Artifact | 工作区有界快照与产物记录（`app/artifacts.mjs`） |
| Intake | 需求顾问：重述目标/约束，推荐 single/pair/squad |
| Team template | 一次创建一组角色 agent + 群的模板（software/review/research/idea/delivery） |
| Tenant | 硬隔离边界：组织 tenant 或默认公共 tenant；跨 tenant 默认拒绝 |
| Delivery state | `delivered`=已投递目标，`read`=即将送 runtime，`processed`=turn 结束 |
| Tool mode | `template | full | off`；`off` 硬拒绝工具；`fullAccess` 默认 true，关闭后按角色/租约只读 |
| Kill switch | 硬 kill：停 gateway sync、关闭 runtime；不是杀 app/Tuwunel。软暂停只让下一轮跳过/PASS |
| Audit | `app/data/audit.jsonl`：消息/工具/usage/skip/turn/task/管理操作等追加日志 |
| SSE | `/api/events` 实时 turn/text_delta/tool/skip 事件；权威消息历史仍在 Matrix |
| Benchmark | 固定任务/条件/评分/重复跑（bench/），对比 single/pair/squad 的 turns/成本/工具调用 |

## 避免混用

- “conversation lease” → 本项目用 **floor**；任务工作区的租约才叫 **lease/claim**。
- “审批” → 区分**合作式工具申请**（turn 内标记）与**执行前门禁**（Claude/Codex hook）。
- “暂停” → 区分 per-agent pause、全局软暂停、硬 kill、房间暂停。
