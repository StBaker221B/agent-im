# 开发指南

简体中文 | [English](en/development.md)

## 1. 仓库布局

```
agent-im/
  engine/  # 协议引擎 + Matrix 传输 + gateway + runtime adapter + 协议测试 + 配置加载（无第三方依赖）
  app/     # 控制面 + gateway 宿主 + Web API + 各类 store / 工作台 / 管理面
  web/     # React 19 + Vite 8 产品 UI；web/decentralized 为 standalone 去中心化轻量 UI
  bench/   # 团队 benchmark runner + 内置任务 fixture
  scripts/ # 初始化、运维、打包、冒烟/E2E 脚本
  docs/    # 文档
  packaging/ # Windows 安装器（Inno Setup）定义
```

- `app/` 和 `engine/` 运行时不依赖第三方 npm 包（只用 Node 内置模块，Node ≥ 22）。
- `web/` 有自己的 `package.json`（React/Vite）；根 `package.json` 的 devDependencies 是 ESLint/Prettier。
- `app/data/`、`dist/`、`web/dist/`、`node_modules/`、`agent-im.config.json` 等已 gitignored，不要提交。

## 2. 命令

```bash
# 安装 dev 依赖（根：lint/format；web：构建）
npm install
npm --prefix web install

# 测试
npm test                         # app 测试（node --test app/test/*.test.mjs）
npm --prefix engine test         # 协议引擎/传输/adapter 测试
npm run check                    # ESLint + Prettier check（app/web/src/scripts/bench）
npm run verify                   # app 测试 + check + web build + engine 测试

# 开发服务
cd app && npm start              # 控制面 + gateway + API，默认 127.0.0.1:8790
npm --prefix web run dev         # Vite dev server，代理 /api 到 8790

# 运维 / 工具
npm run smoke                    # 28 项 HTTP 冒烟（需 app 在跑且 auth on）
npm run smoke:task-graph         # 任务图/工作台 HTTP 冒烟
npm run smoke:post               # 重启后冒烟
npm run soak                     # 会话 soak 脚本
npm run init-instance -- --help  # 见 scripts/init-instance.mjs
npm run backup:drill             # 备份演练
node scripts/decentralized-node.mjs   # standalone 去中心化 host（或 npm run decentralized:node）
node scripts/decentralized-restore.mjs --backup <file> --data-dir <dir> [--identities]
node scripts/package-server.mjs --out dist/server-test --no-node && node scripts/verify-package.mjs --dir dist/server-test
npm run package:matrix && npm run package:matrix-installer   # 需 dist/matrix-build/tuwunel-rootfs.tar.gz 与 Inno Setup
node bench/run.mjs --task date-window --arms single,pair --dry-run
```

PowerShell 便捷脚本位于 `scripts/`（启动/重启/备份/恢复/打包/安装器/守护）。Windows 控制台的 `curl` 发中文可能按 GBK 丢字节；脚本里请用 Node `fetch` 或浏览器。

## 3. 测试策略

- **app 测试**：以临时数据目录与内存 store 为主，不依赖 Matrix 或真实 LLM；覆盖 auth/secrets/visibility/审批/任务/工作区/管理面等。
- **engine 测试**：协议引擎（调度/floor/quiescence/consensus）、Matrix transport、runtime profile 解析、审批桥接等。
- **E2E 脚本**：`scripts/multi-human-e2e.mjs`、`scripts/browser-*.mjs` 等需要运行中的 app 和 Tuwunel；浏览器脚本通过本机 Chrome/Edge 的 CDP（`--remote-debugging-port`）驱动，无需 Playwright/Puppeteer。
- 改动协议行为（`engine/src/scheduler.mjs` / `gateway.mjs` / `reply.mjs` / `cli-runtimes.mjs`）先在 `engine/test/` 写测试。
- 改动 UI 后跑 `npm --prefix web run build`。
- 文档与测试：新增接口/权限/修复优先补单测或实机脚本；`docs/README.md` 与 `docs/en/README.md` 是索引入口，新增文档需同时补齐中英文链接。
- 提交前跑 `npm run verify`（2026-12-22 实测基线：app 835 用例、engine 272 用例（271 pass + 1 skipped）；ESLint/Prettier/Web build 以实际输出为准）。
- 跨平台注意：Windows CLI 可能通过 npm `.cmd` shim 启动（`CliAdapter` 会解析为 node+JS 直接启动）；shell 工具名按平台归一（Windows PowerShell / 其他 Bash）；hook/路径相关代码用 `import.meta.url` 定位模块资源，不要依赖 dataDir 相对布局。
- 问题修复必须同步更新 [issue-log.md](issue-log.md)；需求变化更新 [requirements.md](requirements.md)；架构决策更新 [decisions.md](decisions.md) 与相关设计文档；知识库/部署/Lite 对照更新对应文档。

### 文档记录规则（强制，2026-12-18 起）

以后任何改动都要留下可追溯记录，**没有记录的修复/需求变更视为未完成**：

1. **缺陷/异常/安全整改**：更新 `docs/issue-log.md` 与 `docs/en/issue-log.md`——记录现象、根因、处理方式、涉及文件/接口、验证方式与结论（测试名/实机结果/提交号）、是否已部署/已推送；未完全解决的写入“后续/未完成”清单，不隐瞒。
2. **需求变化与新 backlog**：更新 `docs/requirements.md` 与 `docs/en/requirements.md`（功能/非功能/边界/路线/验收基线），并在需要时关联 issue-log/ADR。
3. **架构/协议/权限/安全决策**：更新 `docs/decisions.md` 与 `docs/en/decisions.md`（新增 ADR：决策、原因、代价、兼容/迁移影响），并同步 architecture/security/protocol/api-reference/runtimes/knowledge-management/deployment 等受影响文档。
4. **测试记录**：新增/修改的测试文件、`npm run verify` 结果（app/engine 数量与 lint/build）、实机验证步骤与结果写入 issue-log 或对应文档；数字变化时同步更新 requirements/development 的基线说明。
5. **部署/环境操作**：记录部署的目标主机/提交、重启服务、临时配置改动及恢复情况；凭据/密码/私钥/token 一律不写入仓库文档或提交信息；临时测试数据（Agent/工作区/文件/凭据）清理情况也要记录。
6. **双分支与双语**：新增/修改文档同时补齐中英文链接与对应英文内容；`matrix` 分支的修复若涉及 `lite` 分支共享代码或文档，须在 `lite` 分支 `docs/` 记录同步/待回移说明；历史设计文档保留并在顶部加“历史/已过时”状态横幅，不直接删除历史记录。
7. **提交前检查**：代码、测试、文档与 issue-log 一致；最终回复列出改动文件/提交/部署与未完成项。

## CI

`.github/workflows/ci.yml` 在 push 到 `main`、任意 base 分支的 pull_request（包括 PR 的每次更新）以及手动 `workflow_dispatch` 时运行，环境为 `ubuntu-latest` + Node 22；PR 分支的 push 只通过 pull_request 事件触发一次，不会重复跑两遍。同一 PR / 分支发起新运行时通过 `concurrency`（`cancel-in-progress: true`）自动取消旧的在途运行：

1. `npm ci` 与 `npm ci --prefix web`
2. `npm --prefix engine test`
3. `npm test`
4. `npm run check`（ESLint + Prettier）
5. `npm run build --prefix web`

提交 PR（包括 stacked PR）后，PR 页面的 Checks 会显示本次 CI 结果；不合并也可以先看到。

## 4. 代码约定

- ESM、Node 内置模块优先；零第三方运行时依赖是 `app/`/`engine/` 的硬约束。
- `app/`、`engine/`、`web/`、`scripts/`、`bench/` 统一使用 ESLint + Prettier（`npm run format` 格式化）。
- 写文件使用 `writeFileAtomic`（`engine/src/atomic-write.mjs`）避免半写状态。
- 不把用户名、凭据、机器路径或 runtime 可执行文件路径写死在代码中：使用 `agent-im.config.json` / `AGENT_IM_*` 环境变量（示例见 `agent-im.config.example.json`，配置加载在 `engine/src/config.mjs`）。
- 持久数据用 JSON 单写者模型（控制面唯一写 `state.json` 等）；新增字段需兼容旧数据（`store.mjs`/各 store 做归一化）。
- 审计事件带 `schemaVersion: 1`、`ts`，尽量附加 `agentId`/`roomId`/`turnId`/`taskId`；敏感信息（token/密码）不写审计。
- 权限检查集中在 `server.mjs` 的 `canSeeAgent` / `canAccessRoom` / `canManageAgent` 等 helper，跨租户一律拒绝。
- 新增 runtime：在 `engine/src/cli-runtimes.mjs` 添加 profile（`buildArgs`、`parseLine`/`parseOutput`，能把工具调用/结果/推理翻译为 `tool_use`/`tool_result`/`progress` 以刷新看门狗），在 `CLI_RUNTIME_NAMES` 自动暴露并补测试。

## 5. 本地数据与调试

- 数据目录默认 `app/data/`，可用 `AGENT_IM_DATA_DIR` 指向隔离目录（复制 `state.json`/`secrets.json` 后可在另一个端口如 `PORT=8791` 并行调试，但不要同时让两个实例 sync 同一批 agent token）。
- 审计日志 `app/data/audit.jsonl` 用 `GET /api/audit` 或直接读 JSONL；server 日志在 `server.log`/`server.err.log`（通过脚本启动时）。
- turn trace 保存在 `turns.json`，可通过 `GET /api/turns/:id` 查看工具调用与文本。
- 浏览器端通过 SSE `/api/events` 接收实时 turn/文本/工具事件。

## 6. 扩展点

- **角色模板/知识包**：`app/role-templates.mjs` + `app/role-knowledge/*.md`；团队模板在 `app/team-templates.mjs`。
- **任务标记**：`engine/src/reply.mjs` 解析 + `app/task-wiring.mjs` 执行副作用。
- **工作区 provider**：`app/workspaces.mjs` / `worktrees.mjs` / `orca-workspaces.mjs`，权限与租约在 `app/task-wiring.mjs` / `gateway.mjs`。
- **审批与工具门禁**：`app/approvals.mjs`、`app/tool-gate.mjs`、`app/approval-policy.mjs`。
- **Host/Turn 协议**：`app/host-turns.mjs`、`app/remote-runtime.mjs`、`scripts/runtime-host.mjs`。

## 分支、worktree 与服务启动规范（2026-12-19 起）

- 分支：`main` 为 Matrix/联邦默认主线并受 `protect-main` ruleset 保护（必须 PR、线性历史、必需 CI `verify`）；旧中心化版本保留为 `centralized` 分支与 tag `centralized-final-2026-12-19`；`lite` 保持独立。
- 服务启动：Agent IM 服务固定从 **main 工作区**启动（Windows `<REPO>` / Ubuntu `/home/ubuntu/agent-im`），不再从临时/功能 worktree 启动或维护专用运行 worktree；`<REPO>\app\data\start-matrix.cmd` 的代码目录与 webDist 需指向 main 工作区（历史数据目录 `<REPO>\app\data` 保持不变，不纳入 git）。
- 开发与上线流程：各 Agent 使用**各自独立的 git worktree** 修改（不要直接改 main checkout）；在 worktree 分支运行测试/lint/build 后提交，开 PR 合入 `main`（禁止直接 push main）；合并后由 admin 在 main 工作区 `git pull --ff-only`（或 fast-forward）并重启服务，改动才生效。
- 隔离：不同 Agent 不共用工作 worktree；测试/worktree 路径、端口、数据目录按需隔离；不要提交密钥、token、个人数据或运行日志。

### 脱敏与角色/Onboarding 检查（2026-12-19）

- `npm run check:redaction` / CI `Public redaction check` 扫描 PR 新增行：个人用户路径、私钥/token、内部 `*.agentim.lan` 主机名、敏感文件名（`.env`/secrets/私钥等），违反即失败。
- 通用角色知识包（`app/role-knowledge/core-*.md` 与角色包）禁止包含 P3/P4、端口、分支/PR/测试环境等团队部署策略；这些写在 agentHome `AGENTS.md`/`knowledge/` 或团队文档。
- 新 Agent/模板变更执行 onboarding（`agent.onboarding`）；存量 Agent 用 `npm run sync:agent-onboarding -- --state <state.json> --apply` 同步并备份；技能安装到 `skills/<id>/SKILL.md`。

### 分支命名规范（2026-12-19 补充）

- **格式**：`<type>/<kebab-case-scope>`；`type` 取 `feat`（新功能/能力）、`fix`（缺陷修复）、`docs`（文档）、`refactor`（重构）、`test`（测试）、`chore`（构建/配置/维护）。可选带任务号或短 scope，例如：
  - `feat/external-agent-s1`
  - `fix/task-done-reply-binding`
  - `docs/external-agent-design`
  - `feat/task-graph-topology-layout`
  - `feat/model-policy-forbid-v4-pro`
- **不要**：按角色/人名命名长期分支（如 `rsi2/lead`、`rsi2/reviewer`）；不要用中文、空格、日期或含义不明的缩写；不要把 worktree 目录名当成永久分支名。
- **生命周期**：一个任务/改动从最新 `main` 建一个任务分支；PR 合并后删除远端与本地分支。worktree 目录可按 Agent 长期保留（如 `D:\leisure\agent-im-wt\rsi2-coder`），同一 worktree 内切换/新建任务分支即可；只读/审核 Agent 可直接检出 `main`，不需要长期推送分支。
- **当前整改**：角色占位分支 `rsi2/lead`、`rsi2/reviewer`、`rsi2/designer` 不再作为开发分支推送；`rsi2/designer` 上的设计文档改到 `docs/...` 分支走 PR 或归档；已合并的任务分支与临时 worktree 在确认无引用后清理。
