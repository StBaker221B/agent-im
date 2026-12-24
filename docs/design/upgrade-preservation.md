# Windows 安装包与数据保留升级设计（R-UPDATE-01）

- 日期：2026-12-24
- 目标：快速迭代发布新安装包/升级包时，不得清空用户数据（Agent 配置、设置、任务/目标/自动化、消息/Matrix DB、备份/工作空间）；升级保持原安装目录/数据目录与 WSL 私有发行版数据。

## 1. 数据分类

| 类别 | 位置 | 升级策略 |
|---|---|---|
| 程序文件（可覆盖） | `{app}\app`（server/launcher 脚本）、`{app}\runtime`、`{app}\web\dist`、`{app}\scripts`、start/stop 脚本 | 新版本覆盖；不包含用户数据 |
| 用户数据（必须保留） | `{app}\app\data`（state/tasks/goals/automations/auth/secrets/org/hub-settings/backups 等） | 不打包进安装包（打包脚本禁止 package 含 `app\data`）；安装器 `uninsneveruninstall`；升级不删除 |
| Tuwunel/Matrix 数据 | 私有 WSL 发行版 `AgentIM-Tuwunel` 的 ext4.vhdx；新版默认放 `{app}\app\data\tuwunel-wsl`（旧安装兼容 `{app}\wsl`） | 不在升级/卸载自动 `wsl --unregister` 或删除；新路径位于保留的数据目录；旧路径识别存在则继续使用，不触发 re-import/wipe |
| 外部工作区/备份 | 用户指定路径或 data/workspaces、data/backups | 不触碰 |

## 2. 已实施修复

- `packaging/agent-im-matrix.iss`：
  - 移除 `[UninstallRun] wsl --unregister` 和 `[UninstallDelete] {app}\wsl`（原先升级/卸载会删除 Matrix DB）；
  - 卸载仅 `wsl --terminate` 停止运行；`app\data` 保持 `uninsneveruninstall`；
  - `CloseApplications=yes` + `RestartApplications=no` 便于升级前关闭正在运行的 server/launcher，避免文件占用。
- `scripts/matrix-launcher.mjs`：新版 WSL 磁盘默认 `app\data\tuwunel-wsl`；若检测到旧 `{app}\wsl\ext4.vhdx` 存在则继续使用旧路径（不迁移/不 unregister，避免升级丢数据）；新装用户使用数据目录内路径。
- 打包脚本 `package-matrix-installer.ps1` 仍拒绝从含 `app\data` 的 package 构建，确保安装包永不带用户数据；`[Files]` 只覆盖程序文件不带 `app\data`。
- 提供显式清理脚本 `purge.cmd`（包内）：`stop.cmd` + `wsl --terminate/--unregister AgentIM-Tuwunel` + 提示/删除 `app\data` 需用户显式确认；仅用户主动运行才彻底清空，不随卸载/升级自动执行。

## 3. 升级流程（目标）

1. 新安装包保持同一 `AppId`/`UsePreviousAppDir=yes`，覆盖程序文件；
2. 若旧服务运行，先执行 `stop.cmd`/launcher stop 或安装器 CloseApplications；
3. 保留 `app\data` 与 WSL distro；启动后 launcher 运行数据迁移/字段兼容（向后兼容旧 state，不删未知字段）；
4. 版本回滚：安装旧包同样保留数据；文档提醒重要数据定期 `backup`。

## 4. 待补/约束

- 从**旧安装器**（已发布过自动 unregister 的版本）升级到新安装器时，旧卸载器可能仍会先执行 unregister；发布前需在测试机验证旧→新升级路径，必要时在安装器 `PrepareToInstall` 备份/恢复或文档提示先备份。后续推广前必须完成升级实机验收。
- 未来更新机制（内置检查更新/增量下载/签名校验）在 R-UPDATE-01 后续扩展；Gitee Go/签名证书待排期。
