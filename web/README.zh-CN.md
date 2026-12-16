# Agent IM Web

[English](README.md) | 简体中文

React 19 + Vite 8 单页界面：默认首页工作台（工作图、工作项、需要我、Agents/租约），`#/chat` 为完整 IM（会话列表、聊天气泡、回复/引用、reaction、thread 面板、消息深链、@ 提及、新建私聊/群聊、图片/文件消息、历史搜索、SSE 实时输出与工具批准、邀请/移除成员、删除会话、Agents 管理、21 个角色模板、创建小队、全局设置/管理台等）。

## 开发

先启动后端（`app/`，默认 `127.0.0.1:8790`），然后：

```bash
npm install
npm run dev       # http://127.0.0.1:5173，/api 代理到 8790
npm run build     # 输出 dist/，由 app/server.mjs 直接托管
```

生产形态只需要 `app` 这一个进程：构建后打开 `http://127.0.0.1:8790`。

## 结构

| 文件/目录 | 作用 |
|---|---|
| `src/App.jsx` | 路由（hash）、数据轮询、SSE、发送、房间/agent/任务状态 |
| `src/api.js` | `/api` 封装 |
| `src/components/` | Sidebar、ChatView、Workbench 相关视图、AgentsView、任务/审批/设置/管理台/资料/搜索等 |
| `src/format.js` | 颜色、时间、预览、消息分组 |
| `src/styles.css` | 设计 token、深浅色、响应式 |

## 约定

- 浏览器不持有 Matrix token；所有读写走 `/api`。
- 消息按 id 去重合并；发送先乐观插入，轮询/SSE 后以服务端为准。
- 实时事件（turn/text_delta/tool/skip 等）来自 `GET /api/events`（SSE）。
