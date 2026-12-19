# P4 run2 管理员操作时间线（脱敏）

- 初始实例：`p4-isolated-start.ps1 -RunId p4-run2 -Port 18991 -Homeserver http://127.0.0.1:18008 -ServerName localhost -Execute`，初始 PID **80080**；隔离 dataDir `%TEMP%\agent-im-p4-p4-run2\data`；生产 8791 保持 `p0_config_only` / PID 51956，未触碰。
- 2026-12-19 02:25 本地：hermes 在实例中置入 M5 忙碌态并向 admin 请求停/启；长任务在 admin 操作前已完成（后证为干净重启）。
- 2026-12-19 09:49–09:52 本地：admin 用 `scripts/p4-isolated-stop.ps1 -RunId p4-run2 -Execute` 停止旧 PID 80080（6 进程）；以同一 dataDir、production env 重启，新 PID **77408**；health `ok=true/running=true`、`p3_production`、`effectiveParallelism=2`、`nodeParallelism=2`；8791 未动。结果：M5 干净重启验证（`post-clean-restart.json`）。
- 2026-12-19 09:53 本地：hermes 重新置入忙碌态（`activeTurns=2 / activeLanes=2 / waiting=1 / coalesced=2`，`m5-busy2.json`），请求同配置重启。
- 2026-12-19 09:56 本地：admin 停止旧 PID 77408、同 dataDir 重启，新 PID **5516**；启动日志 `1 turn receipt(s) marked unknown after restart`、`inbox reconciled: 1`；health `p3_production` / `effectiveParallelism=2`。结果：M5 忙碌重启验证（`post2.json`、`m5-post2.json`）。
- 2026-12-19 09:58 本地：hermes 置入 rollback 前置并调用 `POST /api/admin/parallelism/rollback`（reason `p4-t2-rollback-p4run2`）→ `drained=true, cancelled=2, waiting=1, coalesced=2, pendingInbox=3, featureState=rollback, effectiveParallelism=1, nextMode=rollback`；备份 `backups/p4-rollback-pre`。
- 2026-12-19 10:02–10:03 本地：admin 停止旧 PID 5516（4 进程），仅把 `AGENT_IM_LANE_SCHEDULER` 改为 `rollback`，同 dataDir 重启，新 PID **7412**；health `featureState=rollback`、`laneScheduler.configuredMode=rollback`、`effectiveMode=off`、`effectiveParallelism=1`、`blockedReason=rollback_requested`、`fallbackDraining=false`；8791 仍 PID 51956 / `p0_config_only`。结果：`rollback.json` 13 pass / 0 fail。
- 执行环境：admin 清洗 shell（`AGENT_IM_AUTH=enabled`、`AGENT_IM_SECRETS=enabled`；口令/token 未记录）。
- **IM-87 检查**：admin 回复仅含 PID/health/进程停止结果，未提供重启后的 PowerShell/工具清单检查记录 → 本时间线标记为“未记录/待补”，不视为通过。
- 未清理：隔离实例（PID 7412，rollback 配置）、P4_ROOT、隔离 homeserver 18008、p4-* 账号/房间仍保留，等 admin 统一决定清理。
