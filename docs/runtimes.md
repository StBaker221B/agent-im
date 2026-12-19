# Runtime Adapter

简体中文 | [English](en/runtimes.md)

Agent IM 不拥有 prompt/上下文/session，只通过薄 adapter 把 agent 的 turn 交给外部 CLI runtime 执行。`script` runtime 是内置的确定性测试 participant（不调用模型）。

## 1. 支持的 runtime

| runtime id | 名称             | 适配器                            | 默认命令   | 说明                                                         |
| ---------- | ---------------- | --------------------------------- | ---------- | ------------------------------------------------------------ |
| `claude`   | Claude Code      | `engine/src/claude-adapter.mjs`   | `claude`   | stream-json，长活会话/续跑，工具审批 hook                    |
| `codex`    | Codex            | `CliAdapter` + `cli-runtimes.mjs` | `codex`    | `codex exec --json`，每轮一个进程，按 thread 持久 session id |
| `hermes`   | Hermes           | `CliAdapter`                      | `hermes`   | `hermes chat --query-file - --oneshot --format stream-json`  |
| `openclaw` | OpenClaw         | `CliAdapter`                      | `openclaw` | 非流式 `--json` 输出，`--timeout 240`                        |
| `dsh`      | DeepSeek Harness | `CliAdapter`                      | `dsh`      | `--json` 流式事件，支持 read-only/workspace-write 权限模式   |
| `script`   | Script Peer      | `engine/src/script-peer.mjs`      | —          | 确定性测试用（reviewer 等），无 LLM 成本                     |

## 2. 配置

### PATH 与显式路径

- `claude`：默认调用 PATH 上的 `claude`；可用 `AGENT_IM_CLAUDE_BIN` 覆盖。
- `codex`：默认调用 PATH 上的 `codex`；可用 `AGENT_IM_CODEX_BIN` 覆盖。
- `hermes`：默认调用 PATH 上的 `hermes`；可用 `AGENT_IM_HERMES_BIN` 指定可执行文件；`HERMES_HOME` 由环境变量传入（不设置时由 Hermes 使用自身默认位置）。每个 Agent 可通过 `hermesProfile` 绑定一个 Hermes profile（如 `consultant`；留空/`default` 使用默认 profile），适配器以 `hermes -p <profile> chat ...` 调用；该 profile 需在执行节点上已创建（`hermes profile create <name>`），peer 执行时使用对方节点上的同名 profile。
- `openclaw`：默认调用 PATH 上的 `openclaw`；可用 `AGENT_IM_OPENCLAW_BIN` 覆盖。
- `dsh`：默认调用 PATH 上的 `dsh`；可用 `AGENT_IM_DSH_BIN` 覆盖。Desktop 安装可以把 `AGENT_IM_DSH_EXE` 指向 Electron 可执行文件，并把 `AGENT_IM_DSH_CLI` 指向 `app.asar` 内的 `@deepseek-ai/dsh-desktop-host/lib/cli.js`；适配器会以 `ELECTRON_RUN_AS_NODE=1` + `--expose-internals` 方式启动。设置模型时写入的 provider 默认 `deepseek-official`，可用 `AGENT_IM_DSH_PROVIDER` 覆盖。
- `orca`：默认调用 PATH 上的 `orca`；可用 `AGENT_IM_ORCA_CLI` 覆盖（不再假设固定的安装目录）。

以上所有值也可以写在 `agent-im.config.json` 的 `runtimes` 段（见 [部署文档](deployment.md)）。环境变量优先于配置文件。

非 Claude runtime 未设置 `model` 时不再硬编码某个默认模型；可用 `AGENT_IM_DEFAULT_MODEL`（或配置 `runtimes.defaultModel`）指定。成本估算表见 `app/model-pricing.mjs`。

### 常用 agent 设置

- `runtime`：`claude | codex | hermes | openclaw | dsh | script`
- `model`：传给 runtime 的模型（可选；Claude 默认按配置）。
- `cwd`：工作目录（默认 agent home 的 `workspace/`；任务 claim 为 rw 时使用租约工作区）。
- `sessionScope`：`room`（默认，每房间/线程独立 session）或 `agent`（跨房间共享同一 session）。
- `toolsMode`：`template | full | off`；`off` 硬拒绝工具（`--tools ""` 等）。
- `fullAccess`：默认 true（新 agent）；开启时 Codex/DSH 使用 `danger-full-access`，Claude 放开全部工具，跳过 toolGate。关闭后按角色/只读角色收紧。
- `role` / `roles` / 角色模板：决定提示、工具策略与只读倾向。

## 3. 每个 runtime 的能力差异

| 能力                 | claude                        | codex                                                         | hermes                             | openclaw                      | dsh                                                                |
| -------------------- | ----------------------------- | ------------------------------------------------------------- | ---------------------------------- | ----------------------------- | ------------------------------------------------------------------ |
| 流式文本             | 是（partial `text_delta`）    | message 事件（非逐字）                                        | `text` 事件                        | 否（整段 JSON）               | `text` 事件                                                        |
| 工具进度事件         | `tool_use` / `tool_result`    | `tool_use`（`item.started`）                                  | `tool_use` / `tool_result`         | 无                            | `tool_use` / `tool_result`                                         |
| 推理/心跳 `progress` | `thinking_delta`              | item 更新                                                     | —                                  | —                             | `thinking`                                                         |
| session 续跑         | `--resume` + 持久 session     | thread id                                                     | `--resume`                         | session-key                   | `--session-id`                                                     |
| 执行前审批 hook      | 支持（PreToolUse，opt-in）    | 支持（PreToolUse，auto-wire）                                 | 需要手动 wiring（`pre_tool_call`） | 不支持（依赖 host exec 策略） | 不支持（仅权限模式）                                               |
| 权限模式             | `--allowedTools` / 只读工具集 | `sandbox_mode=read-only\|workspace-write\|danger-full-access` | 由 Hermes 配置决定                 | 由 OpenClaw 配置决定          | `--permission-mode read-only\|workspace-write\|danger-full-access` |

### 进度事件与看门狗

所有 adapter 把可观察的活动翻译为平台事件：`text_delta`、`tool_use`、`tool_result`、`progress`。这些事件刷新 stuck-turn watchdog 的最后活动时间（默认 6 分钟），避免长时间只跑工具的 turn 被误判卡死；`progress` 不会展示给用户，也不写入回复文本。OpenClaw 当前是非流式输出，回合中途没有进度事件，由 CLI 自身的 `--timeout 240` 限时（低于 6 分钟看门狗阈值）。

### 审批与工具门禁（ToolGate）

ToolGate 是针对运行时**执行前**的应用层门禁：CLI 在真正执行工具前调用控制面的 `/api/agent-tools/gate`，返回 allow/deny/等待审批。仅 `claude`/`codex` 支持自动接线；`fullAccess=true`（新 agent 默认）会跳过门禁；`workspaceOnly` 会额外拒绝工作区外路径与 shell；`mode=off|high_risk|all`、`highRiskApprover`、`timeoutAction=pause|deny`、`alwaysAllowTtlMs` 在设置页「审批」中配置。审批 UI 位于待办/告警（允许/拒绝/暂停/本次房间内总是允许）与房间内待确认卡片。

- **Claude Code**：agent 设置 `toolGate`（且 `fullAccess=false`）后，`gateway-host` 为该 agent 写入 `tool-gate-settings.json`（PreToolUse hook），通过 `--settings` 注入。hook 配置采用**结构化 exec 形式** `command: process.execPath, args: [<module-relative scripts/claude-tool-gate.mjs>]`，不依赖 Git Bash/shell，且脚本路径相对 `gateway-host.mjs` 模块位置解析（不依赖 dataDir 相对布局）。hook 调用 `/api/agent-tools/gate`；创建/命中 pending 审批后会保持当前回合并轮询同一 `approvalId`，直到批准、拒绝、暂停、stale/取消或超时。批准时 `consumeApproved` 精确消费该审批并只放行一次，不因回合提前结束而丢失；拒绝/stale/超时返回 `permissionDecision=deny`，取消或 epoch 变化仍由控制面返回 `409 approval_stale`。只有非等待式旧调用才由控制面发送“已批准工具 …”唤醒消息，避免与正在等待的 hook 形成重复回合；always-allow 按 agent+room+tool 持久化并可撤销。
- **Codex**：`CliAdapter` 在 `promptDir` 生成 `approval-hook.mjs` 桥接脚本，通过 `-c hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command=...,timeout=N}]}]` 与 `--dangerously-bypass-hook-trust` 注入（Codex 0.175 使用 `timeout` 字段，单位为秒；旧的 `timeoutSec` 会被拒绝为未知配置字段）。hook 回调载荷与 Claude 共用 `/api/agent-tools/gate`。**Windows**：`codex` 常是 npm 的 `codex.cmd` shim，`CliAdapter` 会解析 `%dp0%\...js` 入口并用 `node.exe` + argv 数组直接启动，避免 `cmd.exe` 二次解析破坏含引号的 hook 配置；非 JS 的 `.cmd/.bat` 仍回退 cmd.exe。
- **shell 工具别名**：Claude 在 Windows 暴露的工具名是 `PowerShell`，Codex hook 在所有平台报告 `Bash`，部分 CLI 可能报 `Shell`。工具策略/审批/只读检查把 `Bash`/`PowerShell`/`Shell` 视为同一 shell 能力：角色模板按平台归一化（Windows PowerShell / 其他 Bash），gate 放行判断按别名匹配；其他工具（Read/Glob/Grep/Edit/Write 等）按原名匹配。
- **只读模板**：reviewer/verifier 等只读角色在非 full 模式下只允许简单只读 shell 命令（PowerShell cmdlet 白名单；非 Windows Bash 只读命令白名单）；`fullAccess` 才能解锁写工具/完整 shell。
- **Hermes**：支持 `pre_tool_call` shell hook，但需要操作者在 `HERMES_HOME/config.yaml` 中手动把 hook 命令指向生成的桥接脚本并接受 hook 信任；适配器不改写 `HERMES_HOME`。
- **OpenClaw / DSH**：没有可阻断的逐工具回调；以各自权限模式/执行策略为准，平台审批只是合作式约束。
- **远程/peer**：远程 Runtime Host 暂不支持 toolGate；`peer:` hosted agent 的 claude/codex toolGate 回调控制面 gate（需控制面 `/api/agent-tools/gate` 对执行节点可达）。
  - 组织节点（`hostId=org:<hostId>`）同样通过签名 `/api/net/exec/turn` 在执行节点本地运行 runtime，暂不支持 toolGate（创建/编辑时拒绝开启），执行节点离线时 turn 报错。
- **限制**：这些 hook 是应用层门禁，不是 OS 沙箱；hook token 在子进程环境中，被批准执行任意 shell 的 agent 理论上可以读取并伪造请求；Claude non-bare 会加载用户配置/插件。详见 [security.md](security.md)。

## 4. 会话生命周期

- 每个 adapter 维护内存 session 表并用 `agents/<name>/sessions/<runtime>.json` 持久化 native session id，gateway 重启后可续跑。
- `POST /api/agents/:id/session/reset`：清 native session（下次从新会话开始）。
- `POST /api/agents/:id/session/compact`：确定性 compact —— 把最近消息/任务摘要写入 `knowledge/handoff-latest.md` 后重启会话；不是 provider 原生 compact。
- 自动 handoff：turn 使用量达到 `autoHandoffPercent`（默认 0.9）且开启 `autoHandoff` 时自动执行同样的摘要 + 重启，默认 30 分钟冷却。
- `contextWindow` 默认 0（关闭 app 侧上下文告警/自动 handoff）；显式设为正数后启用上下文百分比与告警。

## 5. 进程与清理

- 非 Claude 的 CLI runtime 每轮启动一个进程（stdin 传入 prompt，stdout 解析 JSON/JSONL），结束即退出；中断/超时会 kill 进程树（Windows 使用 `taskkill /T`）。
- Claude adapter 使用长活进程模式，按需 resume；中断通过 kill 子进程实现。
- Agent home 的 `workspace/`、`knowledge/` 与 `sessions/` 在首次创建 agent 时初始化；`knowledge/` 内的 markdown（及身份文件）在 runtime 构建时拼入 system prompt（精确规则见 [knowledge-management.md](knowledge-management.md)）。
- **在线配置更新**：保存影响 runtime 的字段会触发 `host.updateAgent` → 新 runtime 构建 → `Gateway.replaceRuntime(agentId, runtime, oldRuntime)`；不会重启进程，且必须避免误关新 runtime（见 [architecture.md](architecture.md) §11）。
- **交接/压缩**：`handoff`/`compact`/自动 handoff 写入 `knowledge/handoff-latest.md`、清空 native session 并重建 runtime，使下一轮系统提示包含交接摘要。

## 6. 测试与 mock

- `engine/test/cli-runtimes.test.mjs` 覆盖 codex/hermes/openclaw/dsh profile 的参数构造、事件解析、审批桥接与权限模式。
- `script` runtime（`engine/src/script-peer.mjs`）提供确定性 reviewer/responder，适合演示和集成测试，不产生模型费用。
