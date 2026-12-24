# Hermes 接入飞书（原生 platform 插件 + 桥接模式）

- 日期：2026-12-24
- 目标：Hermes 使用飞书原生 platform 插件直连飞书消息，同时保留 Agent IM 飞书桥接用于多 Agent 房间协作。

## 1. 两种接入模式

### 1.1 Hermes 原生飞书插件（推荐单 Hermes ↔ 飞书）
- Hermes 已内置启用 `feishu-platform`（`C:/Install/hermes/hermes-agent/plugins/platforms/feishu`），通过 `lark-oapi` WebSocket 或 webhook 连接飞书，支持文本、图片、视频、语音、文件、话题、DM 配对、群 @、云文档评论事件、会议邀请等。
- 需要的核心环境变量（写入 `HERMES_HOME/.env`，`scripts/setup-hermes-feishu.mjs` 可安全写入且不打印 secret）：
  - 必填：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`
  - 可选：`FEISHU_DOMAIN=feishu|lark`、`FEISHU_CONNECTION_MODE=websocket|webhook`、`FEISHU_ENCRYPT_KEY`、`FEISHU_VERIFICATION_TOKEN`、`FEISHU_HOME_CHANNEL`
  - 权限策略：`FEISHU_GROUP_POLICY`、`FEISHU_REQUIRE_MENTION`、`FEISHU_ALLOW_BOTS`、`FEISHU_REACTIONS`；`ALLOWED_USERS`/`ALLOW_ALL_USERS` 按需。
- 启动 Hermes gateway/desktop，Hermes 即可在飞书群/DM 中直接回复；图片/文件/语音/视频等由原生插件处理。

### 1.2 Agent IM 飞书桥接（一个飞书机器人 ↔ 多个 Agent IM 房间/Agent）
- `scripts/feishu-bridge.mjs`：飞书事件回调/加密解密/签名校验 → `chat_id → Agent IM room` 映射 → external agent API；反向轮询房间消息回写飞书。
- 增强功能：文本/post 富文本解析、图片/文件/语音/视频附件下载并上传 Agent IM 媒体、群聊 require_mention 门控、加密事件解密、`X-Lark-Signature` 校验、长消息分段、幂等去重、首次轮询水位线跳过历史。
- 通过 `FEISHU_ROOM_MAP` 可将不同飞书群映射到不同 Agent IM 房间，一个飞书机器人即可服务多个 Agent（Codex/Hermes/DSH 等）；桥接进程本身是一个 external agent 身份（用于发言/审计）。

## 2. 飞书权限（不需要审核 / 可自助开通的权限清单）

`scripts/feishu-hermes-scopes.json` 提供了覆盖 IM、通讯录、云文档/Drive、Wiki/Sheets/Base/Slides、日历/任务/审批、考勤/VC/妙记/OKR/邮件、搜索/事件等域名的宽权限清单。飞书开发者后台权限审核分类会随租户/时间变化，应用前以控制台显示的“免审/需审核”为准；建议把清单中免审权限全部勾选，需审核的按实际需要提交。

权限添加流程（需飞书开放平台该应用的 admin 权限）：
1. 打开开发者后台 → 应用 → 权限管理；
2. 按 `scripts/feishu-hermes-scopes.json` 域名分组勾选/导入免审权限；
3. 发布应用版本使权限生效（企业自建应用通常仅管理员审核/无需审核，免审权限直接生效）；
4. 将 `FEISHU_APP_ID`/`FEISHU_APP_SECRET` 写入 Hermes `.env`：
   `node scripts/setup-hermes-feishu.mjs --app-id <id> --app-secret-stdin --hermes-home C:/Install/hermes --domain feishu --connection-mode websocket --enable-full-features`
5. （可选）绑定 lark-cli 给 Hermes skills 使用：
   `lark-cli config bind --source hermes --identity user-default`（或 `bot-only`，按是否需要访问个人资源选择）；
6. 重启 Hermes gateway/Desktop，在飞书与机器人对话验证。

## 3. 多个 Hermes Agent 与飞书身份

- 一个飞书应用（`app_id/app_secret`）= 一个机器人身份（bot open_id/名称/权限）；原生 Hermes 插件一个 app 同时只运行一个 adapter 实例（有 app 锁）。
- 多个 Hermes/其他 Agent 共用同一个飞书机器人：使用模式 1.2 的飞书桥接，通过 `FEISHU_ROOM_MAP` 把不同群/DM 路由到不同 Agent IM 房间（房间里可有不同 Hermes/Codex/DSH agent），由桥接统一收发。
- 若每个 Hermes 需要独立飞书机器人身份/头像/权限：需要为每个 Hermes 创建独立的飞书应用（不同 app_id/app_secret）和独立 Hermes profile/home。
