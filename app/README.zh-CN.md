# Agent IM 服务端（控制面 + gateway 宿主）

[English](README.md) | 简体中文

一个 Node 进程同时承担：HTTP API、SSE 实时事件、静态 Web、认证/租户/权限、房间与消息、任务/工作区/审批/审计、以及 gateway 宿主（Matrix sync + runtime adapter 调度）。

- [架构](../docs/architecture.md) · [协议](../docs/protocol.md) · [API](../docs/api-reference.md) · [部署](../docs/deployment.md) · [Runtimes](../docs/runtimes.md)

## 运行

前置：

1. Node.js ≥ 22；
2. Matrix homeserver（默认 `127.0.0.1:8008`，如 Tuwunel，见 [部署](../docs/deployment.md)）；
3. 已运行 `scripts/init-instance.mjs`（或存在可用的 `app/data/state.json`）。

```bash
cd app
AGENT_IM_BUS=1 npm start                  # http://127.0.0.1:8790
npm start -- --port 8890                  # 端口冲突时
```

也可以从仓库根使用 `scripts/start-agent-im.ps1`（Windows + WSL Tuwunel）或 `scripts/init-instance.mjs` 初始化全新数据目录。

**不要同时运行两个 app**：同一个 agent token 只能有一个 sync 客户端，否则会重复回复。

配置可以通过 `agent-im.config.json` 或 `AGENT_IM_*` 环境变量提供（示例：`agent-im.config.example.json`，加载器：`engine/src/config.mjs`）。没有内置的用户名/密码或 runtime 路径。

## 数据目录

默认 `app/data/`（可用 `AGENT_IM_DATA_DIR` 覆盖），已 gitignored，包含敏感信息，不要提交：

| 文件/目录 | 内容 |
|---|---|
| `state.json` | human/agent（token 只存引用）、rooms、policy、workspaces、teams |
| `secrets.json` | Matrix token、密码等（文件权限保护） |
| `auth.json` | 应用用户（密码哈希）、session、角色、租户 |
| `tasks.json` | 持久任务台账与工作图投影 |
| `turns.json` | turn receipt：状态、trace、工具调用、usage |
| `approvals.json` / `hosts.json` / `issues.json` / `artifacts.json` | 审批、远端 host、issue、产物 |
| `gateway-state.json` | 每 agent 的 sync since、已处理事件、lastTs |
| `audit.jsonl` | 审计追加日志（轮转保留 3 份） |
| `agents/<name>/` | agent home：workspace、sessions、knowledge、产物 |
| `media/` | 房间图片/文件缓存 |
| `backups/` | 自动/手动备份 |

换库/重来：停服务，清空数据目录后重新运行 `node scripts/init-instance.mjs ... --out app/data --force`（或删除 `state.json` 等文件）。Matrix 侧已注册的用户/房间不会自动删除。

## 关键环境变量

| 变量 | 说明 |
|---|---|
| `PORT` / `--port` | 监听端口（默认 8790） |
| `AGENT_IM_DATA_DIR` | 数据目录（默认 `app/data`） |
| `AGENT_IM_AGENTS_DIR` / `AGENT_IM_WORKTREES_DIR` / `AGENT_IM_TEAMS_DIR` / `AGENT_IM_SNAPSHOTS_DIR` | agent home / worktree / 团队工作区 / 快照根目录 |
| `AGENT_IM_CLAUDE_BIN` / `AGENT_IM_CODEX_BIN` / `AGENT_IM_HERMES_BIN` / `AGENT_IM_OPENCLAW_BIN` / `AGENT_IM_DSH_BIN` | runtime 可执行文件路径/命令 |
| `AGENT_IM_HOST` / `PORT` / `AGENT_IM_WEB_DIST` | 监听地址 / 端口 / Web 构建目录 |
| `AGENT_IM_BUS=1` | 启用 bus 模式（mention-only、per-agent 并行；启动脚本默认） |
| `AGENT_IM_AUTH` | 默认启用；`disabled` 关闭认证（仅本地实验） |
| `AGENT_IM_SECRETS` | 默认启用文件 secret store；`disabled` 关闭 |
| `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD` | auth 启用且无用户时首次创建 admin 的用户名/密码（必填，无默认值） |
| `AGENT_IM_REGISTRATION` / `AGENT_IM_REGISTRATION_CODE` | 注册策略：`open` / `invite` / `closed` |
| `AGENT_IM_STUCK_MS` | 卡死看门狗（无进度）阈值，默认 360000ms |
| `AGENT_IM_BACKUP_KEY` | 64 位 hex，启用备份 AES-256-GCM 加密 |
| `AGENT_IM_DSH_EXE` / `AGENT_IM_DSH_CLI` / `AGENT_IM_DEFAULT_MODEL` | DSH Desktop 路径 / 默认模型（见 [runtimes](../docs/runtimes.md)） |

完整列表与运维说明见 [部署文档](../docs/deployment.md)。

## 模块速览

- `server.mjs` — HTTP 路由、SSE、权限/租户、房间/消息、任务/审批/管理台/审计、静态托管
- `gateway-host.mjs` — 装配 Engine/Gateway/MatrixClient/runtime adapters，turn 事件桥接
- `store.mjs` / `secrets.mjs` / `auth.mjs` / `tenants.mjs` — 持久状态、secret store、认证、租户
- `tasks.mjs` / `task-graph.mjs` / `task-wiring.mjs` / `task-projection.mjs` — 任务台账与工作图
- `workspaces.mjs` / `worktrees.mjs` / `orca-workspaces.mjs` / `execution-context.mjs` — 工作区与执行上下文
- `approvals.mjs` / `tool-gate.mjs` / `approval-policy.mjs` — 审批状态机与工具门禁
- `role-templates.mjs` / `team-templates.mjs` / `role-knowledge/` — 角色与团队模板
- `admin-*.mjs` — 管理台（房间列表/详情/成员/暂停/解散、Oversight）
- `backups.mjs` / `audit-log.mjs` / `issues.mjs` / `log-patrol.mjs` / `notify.mjs` — 运维与可观测
- `host-turns.mjs` / `remote-runtime.mjs` / `hosts.mjs` — 远端 runtime host 协议
- `test/` — 单元/集成测试（Node test runner）
