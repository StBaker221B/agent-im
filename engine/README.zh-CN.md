# Agent IM Engine

[English](README.md) | 简体中文

`engine/` 是 Agent IM 的运行时引擎库：纯 Node ESM、无第三方依赖。`app/` 通过 `../engine/src/*.mjs` 引用它。它包含协议引擎、Matrix 传输、gateway、回复标记解析、runtime adapter 与原子写/审计等基础模块。

- [协议](../docs/protocol.md) · [架构](../docs/architecture.md) · [Runtimes](../docs/runtimes.md)

## 模块

| 文件 | 职责 |
|---|---|
| `src/scheduler.mjs` | 协议引擎：投递/唤醒、floor、quiescence、consensus、`human_all`、agent 链上限 |
| `src/gateway.mjs` | Matrix ↔ Engine ↔ runtime 桥；turn 生命周期、任务标记、审批/进度事件 |
| `src/matrix-transport.mjs` | Matrix client-server API：sync、send、m.mentions、m.thread、txn id |
| `src/reply.mjs` | 回复标记解析（`PASS`/`ACK`/`DONE`/`TASK`/`ASSIGN`/`ASK_HUMAN`/`DECISION` 等） |
| `src/claude-adapter.mjs` | Claude Code CLI runtime；stream-json 解析、session 持久化、流式文本/工具事件 |
| `src/cli-adapter.mjs` + `src/cli-runtimes.mjs` | 通用 CLI runtime（Codex / Hermes / OpenClaw / DSH）profile、命令解析与输出解析 |
| `src/script-peer.mjs` | 确定性测试 participant（`script` runtime） |
| `src/atomic-write.mjs` / `src/audit.mjs` | 原子写文件、审计日志 |
| `src/config.mjs` | 集中配置加载（JSON 配置文件 + 环境变量，见 [部署文档](../docs/deployment.md)） |
| `src/node-discovery.mjs` | LAN 节点发现：UDP 组播 beacon 编解码与 peer TTL 跟踪，已接入 `app/server.mjs`（`AGENT_IM_NODE_DISCOVERY`） |

## 测试

```bash
npm test        # 或在仓库根：npm --prefix engine test
```

测试使用 Node 内置 test runner；`engine/test/helpers/` 提供 `FakeBus`、`MockRuntime` 与测试用 supervisor 装配。
