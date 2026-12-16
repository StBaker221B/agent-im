# 工作台（工作图 · 任务 · 工作区 · 租约）

简体中文 | [English](en/workbench.md)

工作台是默认首页（`#/workbench`），把 IM 里的协作变成可追踪的工作项；`#/chat` 仍是完整 IM 界面。

## 1. 实体关系

- **工作项（Work Item）** = `tasks.json` 中的 `Task`：标题、描述、状态、owner、房间、依赖、父子关系、到期/重复、优先级、验收标准 `acceptance`、checkpoint、claim（租约）、needsAttention、验证状态等。
- **工作图（Work Graph）**：任务之间的父子/依赖/派发关系投影；`app/task-graph.mjs` 提供纯函数规划器（拆解、依赖、重排等），`app/tasks.mjs` 持久化，`app/task-projection.mjs` 负责任务与房间/工作区投影。
- **工作区（Workspace）**：`state.json.workspaces` 中的记录，`provider` 取 `local | git | folder | orca`：
  - `folder` / `local`：指向已存在的绝对目录；
  - `git`：由 git 仓库派生 worktree（每任务/线程独立分支与目录）；
  - `orca`：通过 Orca CLI 管理 worktree（需本机可运行 `orca`，可用 `AGENT_IM_ORCA_CLI` 覆盖）。
- **租约（Lease）**：`task.claim = { agentId, workspaceId, mode, epoch, leaseUntil }`。
  - `rw` 独占、`ro` 共享；认领/派发时获取，DONE/BLOCK/FAIL/cancel/中断/暂停时释放；
  - 30 秒 tick 回收过期租约；`claimEpoch` 用于 fence 迟到的写入/renew；
  - 只有任务 claimant 获得租约工作区；旁观 turn 使用 agent 默认 `cwd`。

## 2. 工作项生命周期

- 状态：`pending` / `active` / `awaiting` / `blocked` / `failed` / `cancelled` / `done`（`active`/`failed` 由 agent 回调或调度设置，人工通过 API 可重试/取消/派发）。
- 创建来源：
  - 工作台/API 人工创建（可带验收标准、工作区、dueAt、依赖）；
  - agent 回复中的 `TASK:` 标记（owner=自己，pending）；
  - 另一 agent 的 `ASSIGN:` 标记（创建任务并立即派发，可带 `dependsOn`）；
  - 任务拆解/计划器生成的子任务（parentId / decompositionKeys 幂等）。
- 到期派发：启动后 5 秒与之后每 30 秒扫描 `pending` 且到期的任务，向 owner 发派发消息；`intervalMinutes`/`cron` 任务派发后回到 `pending` 排下一次；重启时已 active 的任务不重发，pending 补发。
- 完成与失败：
  - owner 回复 `DONE:` 自动关单（有验收/verify 要求的任务走验证流程）；
  - `BLOCK:` → blocked，`FAIL:` → failed；owner paused 或派发失败也会阻塞；
  - `FAIL`/发送失败按 5/10/20… 分钟退避重试，耗尽后 failed/blocked + needsAttention；启动时 active 超过 30 分钟标 needsAttention。
- 取消/删除：工作台可取消（软取消）或删除（`DELETE /api/tasks/:id` 硬移除，写 `task_delete` 审计，`?cascade=1` 级联子任务；active/claimed/被依赖时 409；取消/完成任务也可删除）。
- 人工验证：工作项支持验收结果、人工确认与验证记录（`verified*` 字段）；`kind=verify` 任务作为独立验收检查。
- 任务专属房间：`roomProvisioned`/`roomId` 记录投影到房间；工作项卡片与聊天消息互联（`#/workbench/task/<id>`）。

## 3. 工作区与执行上下文

执行上下文由 `app/execution-context.mjs` 解析为 `{cwd, mode, readOnly, fullAccess, claimEpoch, extraArgs}` 传给 adapter：

- `fullAccess=true`（新 agent 默认）：覆盖只读约束，Codex/DSH 使用 `danger-full-access`，Claude 放开全部工具，跳过 toolGate；
- 否则按角色/租约只读：Claude 使用只读工具集，Codex/DSH 使用原生只读模式；ro 租约保持只读；
- `TASK: ... mode=ro` 只能收紧继承的工作区（父 ro 不能变 rw）；
- 进程模式 gateway 子进程通过 IPC 调用父进程的 `resolveExecution/renewLease/releaseLease`。

工作区能力：

- 节点级 workspace root：设置 `AGENT_IM_WORKSPACE_ROOT`（配置 `paths.workspaceRoot`）后，本节点 agent 默认 cwd 为 `<root>/agents/<agent>/`，HTTP/TASK/ASSIGN 创建的非重复任务自动创建 `<root>/tasks/<taskId>/` folder 工作区；显式 `agent.cwd`/任务 workspace 仍优先，`fullAccess=true` 仍可访问根目录之外（设计见 [node-network-design.md](node-network-design.md)）；
- 注册/列表/更新（`GET/POST /api/workspaces`、`PATCH /api/workspaces/:id`），配额 `quotaBytes`（0=不限），用量统计 `GET /api/workspaces/usage`；
- 快照 `POST /api/workspaces/:id/snapshot`：有界复制到 `workspace-snapshots/`，超限失败不留半成品，可登记为 artifact；
- `app/workspace-cleanup.mjs` 提供清理规划（干跑、未自动接线）；`workspace-boundary.mjs` 做路径边界检查。

## 4. 工作台 UI

- **工作图 / 驾驶舱**：按项目/房间筛选的工作项列表与关系；状态、owner、到期、租约、优先级。
- **需要我**：待人工决策、待审批、失败/阻塞、待验证、unknown turn 等聚合队列。
- **Agents / 租约**：agent 状态与当前租约视图。
- **新建工作项**：标题、描述、验收标准、工作区（本地目录 / git / folder / Orca worktree，可选 ro/rw）、到期/重复、依赖。
- **任务详情**：checkpoints、审计时间线、产物、验证记录、派发/重试/取消/删除操作。
- 聊天中任务消息显示任务卡；点击跳转 `#/workbench/task/<id>`。

## 5. 与其他模块的关系

- **审批**：`ApprovalStore` 管执行前工具审批；工作台任务不替代审批。
- **产物**：`app/artifacts.mjs` 记录文件/快照/验证证据，关联任务。
- **租约与停止**：人类停止某 agent / 全员停止 / 房间暂停会中断当前 turn 并释放相应租约；迟到结果被 `claimEpoch`/floor fence 拒绝。
- **已知限制**：per-attempt worktree、gate spec、review round 尚未实现；清理模块未自动调度；远端 host 的工作区/租约能力有限。
