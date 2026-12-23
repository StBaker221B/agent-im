# Agent 子 Agent / CLI 嵌套执行调查（R-SUBAGENT-01，2026-12-23）

## 实测/代码检查结果
- **Claude Code CLI（Agent IM claude adapter）**：adapter 通过 `--tools <allowlist>` + `--allowedTools` 显式限制工具集；`app/tool-policy.mjs` 的 `FULL_TOOL_LIST` 只有 Read/Glob/Grep/Bash/PowerShell/Edit/Write，未包含 Claude 的 `Task`（原生子 agent 工具）。因此默认/当前 `fullAccess` 也不会向 Claude 暴露原生 subagent 能力；需要显式把 `Task` 纳入政策并决定子 agent 的工具/权限/审计/成本归属。
- **Codex CLI 0.175.0**：`codex --help` 有 `codex agents`（agent command center）但当前 adapter 使用 `codex exec` 单轮进程，未配置/传递子 agent；本轮未验证 `codex agents` 能否非交互嵌套执行。
- **Hermes v0.23.3**：有 `chat`/`acp`/`moa` 子命令；当前 adapter 走 `hermes chat --oneshot --format stream-json`，未启用子 agent/并行多 agent；是否能在单次 query 内起 subagent 需实测。
- **DSH 0.2.2-rc.5**：当前 adapter 走 headless JSON 模式，未发现显式 subagent 开关；需后续实测。
- **Agent IM 侧**：Gateway 已有并行 lane、任务拆分/ASSIGN/CLAIM、workspace worktree；本可让 agent 通过 `ASSIGN`/子任务实现“协作子 agent”，但与 CLI 原生 subagent（同会话内嵌套推理/工具循环）不同，需要明确两者边界。

## 建议方案
1. 先做运行时能力矩阵与安全边界：逐个验证原生 subagent 在 headless/JSON 模式是否可用、是否继承 cwd/权限、是否产生独立 session/费用/日志。
2. Claude 可选开启 `Task` 工具（默认关闭；仅对允许 fullAccess/显式批准的 agent；toolGate 需覆盖 Task 启动的子工具或禁止其绕过门禁）；子 agent 继承只读收紧/workspace/cwd 限制，禁止递归深度 >1 与无限并发；费用/事件写入父 turn trace。
3. Codex/Hermes/DSH 如支持服务端 subagent，则在 adapter 增加受控参数；不支持则用 Agent IM 任务/ASSIGN 子任务作为统一替代，并在角色知识包说明。
4. 验收：各 runtime 能否起 subagent 的实测表；子 agent 不越权（workspace/toolGate/secret）、审计/成本可见；失败/超时可回收；默认关闭不改变现有行为。
