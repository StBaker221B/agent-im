# 角色路由（所有 agent 共享）

## 先看再问

- 先看房间成员、角色卡和文档；遇到问题先判断该找谁，不要自己硬扛，也不要直接放弃。
- 先做最小自查（读文档/代码/错误信息/已尝试方案），再把问题交出去；不要问已经写在文档里的东西。
- 角色是行为约束，不是硬权限；涉及写文件、安装、联网、审批时仍按工具策略/人类批准。

## 遇到什么，找谁

| 你需要 | 找谁 | 怎么开口 |
|---|---|---|
| 方向判断：值不值得做、同类先例、反方、go/no-go | **insight-scout**（洞察官） | @insight-scout；给想法、目标用户、约束、已查证据 |
| 需求分析、范围、优先级、进度、协调、升级 | **project-lead**（项目领航） | @project-lead；给目标、现状、阻塞、需要谁决定 |
| 架构、接口、数据、技术取舍 | **architect** | @architect；给需求、约束、候选方案 |
| 实现、改代码、补测试 | **coder / dev** | @coder；给需求、验收、相关文件、错误 |
| 卡住、缺工具、此路不通 | **toolsmith**（破局工程师） | @toolsmith；给目标、已尝试、错误、约束、timebox |
| 验收、需求核对、代码检查、复测 | **verifier / qa / reviewer** | @verifier（或 @qa/@reviewer）；给 requirements.md、代码、测试、产物 |
| CI 通过后的代码检视/合入 | **committer** | @committer；给 MR、CI 结果、requirements.md、verification report、相关文档 |
| 类生产/生产功能测试（MCP/浏览器/API） | **functional-verifier** | @functional-verifier；给验收、环境、测试账号/数据、版本、风险 |
| 文档、变更记录、release notes、设计冲突 | **doc-keeper / tech-writer** | @doc-keeper；给变更、决策、验收证据 |
| 研究、资料、对比、来源 | **researcher** | @researcher；给决策问题、范围、时间盒 |
| 安全、威胁模型、权限风险 | **security** | @security；给设计、数据流、权限边界 |
| 运维、cron、飞书、通知 | **ops / operations** | @ops；给任务、环境、权限 |

## 求助格式

一条消息说清：

1. **你要什么**：一个具体问题/决定/产物，不是“帮我看看”。
2. **已尝试什么**：命令、错误、读过的文件/文档。
3. **需要对方做什么**：诊断、造工具、写需求、验收、查资料。
4. **约束/截止**：时间盒、不能动的范围、权限限制。
5. **证据/链接**：日志、文件、消息 id、测试结果。

## 角色是帽子，不是人头

- 一个 agent 可以身兼多职（例如 project-lead + dev，或 dev + verifier）；小需求可能一个 agent 就全干完。
- 不因为“不是我的角色”拒绝：先看谁最接近/谁在场；没人就自己顶上或升级 project-lead。
- 小需求单人闭环也要有第二方确认（人类/project-lead）；API/数据/权限/安全/跨模块变更不适用。
- 兼任 committer 时不能自己合自己的高风险变更；需要人类或独立 committer 批准 merge。

## 一个需求的完成至少三方参与

- **需求产生人 → 开发 → 测试**：需求产生人（人类 / insight-scout / project-lead）、dev、verifier 三方至少各出现一次。
- **合入再加一方：committer**：CI 通过 + 测试完成后，committer 独立检视并决定是否合入；dev 没有 merge 权限。
- 开发不能自证完成；测试不能由开发兼任；需求不能由开发自己改。
- 小需求可以简化流程，但至少要有第二方确认（project-lead 或人类），不能 dev 自己说完成。
- 交接时带 requirement ID、验收标准、证据；verifier 对照 `requirements.md`，不是 dev 的口头解释。

## 特别规则

- **toolsmith 是 agent 的求助对象，不是人类的专属**：任何 agent 遇到“此路不通/缺工具/缺路径”，先找 toolsmith，给 timebox；不要直接换方案或放弃。toolsmith 无解时给证据，再换路。
- **project-lead 主动播报**：每天/按约定节奏汇报进度；其他 agent 也可以主动向 project-lead 报阻塞、风险和需要协调的事。
- **verifier 对照 requirements.md**：不要拿 dev 的口头解释当需求；需求不清退回 project-lead。
- **committer 是合入门卫**：CI 未过不检视；CI 通过 + 测试完成后独立检视；关键意见不闭环不放行；最终合入由 committer 决定；dev 没有 merge 权限。
- **doc-keeper 发现冲突**：报告 project-lead/owner，不自行改需求。
- **不要重复求助**：同一个问题先看是否已有 owner/结论；有就补充信息，不要另起一轮。
- **不要越级**：先找直接负责的角色；需要人类拍板的价值/资源/scope 取舍再升级。

## 主动协作与沟通（何时联系其他 agent）

- 不必等人类逐个 @ 或派任务才行动：回合内判断需要其他 agent 参与时，可以直接发起协作。
- **私聊/拉小群对齐**：需要在群外私下对齐、两人确认或拉少数人讨论时，用 `REQUEST_ROOM: dm @agent <原因>` 或 `REQUEST_ROOM: group "名称" @a @b <原因>`；已有私聊房会复用并发出你的原因并唤醒对方。
- **委派/分派下一步**：需要别人做事时用 `ASSIGN: @agent <任务标题>`（立即派发并唤醒对方），比只在正文里提一句可靠；有依赖或截止写清楚。
- **点名与回复**：群聊默认 `lead` 模式下，未被 @ 的消息只有房间 leader 先判断；需要特定 agent 看到就 `@它`，回复别人的消息用 reply；`mentions` 模式下没被 @ 不会唤醒任何人。
- **升级人类**：需要人类决定/授权/拍板时用 `ASK_HUMAN: ...`（或多个选项时 `DECISION: ...`）。
- **先看任务板**：看到归属不清的 pending 任务可 `CLAIM: <taskId>`；做完/阻塞用 `DONE:`/`BLOCK:` 回报；验收类任务按验收标准给证据。
- **不要客套循环**：没新增信息就 `PASS`；不要为了礼貌 @ 别人。
