# Agent IM Web

English | [简体中文](README.zh-CN.md)

React 19 + Vite 8 single-page UI: the default home is the workbench (work graph, work items, needs me, Agents/leases), and `#/chat` is the full IM (conversation list, chat bubbles, reply/quote, reactions, thread panel, message deep links, @ mentions, new DM/group chat, image/file messages, history search, SSE real-time output and tool approvals, invite/remove members, delete conversation, Agents management, 21 role templates, create squad, global settings/admin console, etc.).

## Development

Start the backend first (`app/`, default `127.0.0.1:8790`), then:

```bash
npm install
npm run dev       # http://127.0.0.1:5173, /api proxied to 8790
npm run build     # outputs dist/, served directly by app/server.mjs
```

Production only needs the single `app` process: after building, open `http://127.0.0.1:8790`.

## Structure

| File/Directory | Purpose |
|---|---|
| `src/App.jsx` | Routing (hash), data polling, SSE, sending, room/agent/task state |
| `src/api.js` | `/api` wrapper |
| `src/components/` | Sidebar, ChatView, Workbench-related views, AgentsView, tasks/approvals/settings/admin console/profile/search, etc. |
| `src/format.js` | Colors, time, previews, message grouping |
| `src/styles.css` | Design tokens, light/dark themes, responsive layout |

## Conventions

- The browser never holds Matrix tokens; all reads and writes go through `/api`.
- Messages are deduplicated and merged by id; sending inserts optimistically first, and the server is authoritative after polling/SSE.
- Real-time events (turn/text_delta/tool/skip, etc.) come from `GET /api/events` (SSE).
