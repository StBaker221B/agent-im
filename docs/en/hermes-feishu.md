# Hermes Feishu Integration (native platform plugin + bridge mode)

- Date: 2026-12-24

## Modes
1. **Hermes native Feishu plugin** (`feishu-platform`, bundled and enabled): connects via lark-oapi WebSocket/webhook, supports text, images, video, voice, files, threads, DM pairing, group @mention gating, drive comment events and meeting invites. Configure `FEISHU_APP_ID` / `FEISHU_APP_SECRET` (plus optional `FEISHU_DOMAIN`, `FEISHU_CONNECTION_MODE`, `FEISHU_ENCRYPT_KEY`, `FEISHU_VERIFICATION_TOKEN`, `FEISHU_HOME_CHANNEL`) in `HERMES_HOME/.env` via `scripts/setup-hermes-feishu.mjs` (secrets read from stdin and never printed).
2. **Agent IM Feishu bridge** (`scripts/feishu-bridge.mjs`): event callback with AES decrypt + `X-Lark-Signature` verification, chat_id→Agent IM room mapping, inbound text/post and image/file/audio/media upload to Agent IM media API, optional group require-mention gating, outbound long-message chunking and first-poll watermark skipping. Map multiple Feishu chats to multiple Agent IM rooms via `FEISHU_ROOM_MAP`, so one Feishu bot can serve many agents (Hermes/Codex/DSH) via rooms.

## Permissions
`scripts/feishu-hermes-scopes.json` contains a broad self-service/non-review-oriented scope manifest across IM, contact, docs/drive, wiki/sheets/base/slides, calendar/task/approval, attendance/VC/minutes/OKR/mail, search/events. Approval classification varies by tenant/time; confirm the "no review" label in the Feishu developer console when applying, then publish an app version.

## Multiple Hermes agents
One Feishu app (`app_id`/`app_secret`) = one bot identity; the native Hermes plugin runs one adapter per app (scoped lock). To share one bot across multiple Hermes/other agents use the Agent IM bridge with `FEISHU_ROOM_MAP` routing chats to different rooms; for independent bot identities create one Feishu app + Hermes profile per agent.
