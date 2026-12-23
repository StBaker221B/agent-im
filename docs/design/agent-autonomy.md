# 全角色事件驱动与 Agent 自主协作（R-ROLE-AUTONOMY-01，2026-12-23）

## 现状结论
- “只有 project-lead 才会派发任务”不是代码硬限制：`reply.mjs` 对所有 agent 的提示词都含 `TASK:` / `ASSIGN:` / `CLAIM:` / `RELEASE:` 说明，服务端也允许任意 agent 在建档房间与权限范围内派发/领取任务；历史中 rsi-lead 派发多是模板职责、提示词引导与模型习惯，claude-general 直到 2026-12-23 才改用 ASSIGN。
- 但不同角色模板（project-lead/generic/reviewer/coder 等）系统提示词与职责强调不同，容易产生“只有 lead 才能推进/派发”的隐性行为；需要统一保证所有 agent 都能被事件/指令驱动并自主协作。

## 要求
1. 所有角色/agent 均可被事件驱动：人类 @/消息/回复、房间/DM、任务到期/派发/依赖就绪、自动化规则（schedule/task/webhook/room.message）、自检/L1/L2、外部 Agent 事件、系统通知；按房间 speakingMode/wakePolicy/权限约束。
2. 所有角色/agent 均可在权限与房间策略允许时自主创建/认领/派发/释放/完成/阻塞任务（TASK/ASSIGN/CLAIM/RELEASE/DONE/BLOCK/FAIL），project-lead 仅是“拆解与协调”的职责侧重，不是唯一派发者；被派发者与人类仍可通过普通消息/任务系统协作。
3. 提示词/模板一致性：所有角色都携带任务协作协议与当前任务/房间上下文；不因模板差异隐藏能力；避免误导性“默认只对话、不要用工具”压制明确任务请求（明确任务仍需执行）。
4. 特殊设计可发现/可配置：盘点并文档化 self-check L0/L1/L2、auto-handoff/session rotation、共享记忆/知识、decision/ask_human/invalidate、并行 lane/lease、toolGate、automation、external driver、hub、project-lead/team templates 等；在帮助/设置/提示词中可发现对应开关与触发条件。
5. 验收：对每种角色模板做最小回归（收到人类 @ 能回复；收到任务可 CLAIM/完成；明确指令时可 TASK/ASSIGN）；claude-general 类 generic agent 能稳定使用 ASSIGN/TASK；人类可查看/审计所有任务来源；不破坏 room 权限和发言策略。
