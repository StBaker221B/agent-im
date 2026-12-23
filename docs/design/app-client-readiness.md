# 桌面/移动 App 设计与现有实现适配审计（R-APP-01，2026-12-23）

> 本阶段只设计/审计，不实现。桌面准备设计见 `docs/app-packaging-design.md` / `docs/en/app-packaging-design.md`。

## 1. 现状审计摘要
- Web 前端 React/Vite，已有相对 `/api` 调用、SSE `/api/events`、上传/媒体 Range、响应式断点与主题；适合作为 WebView/PWA 共享 UI。
- 现有 `app-packaging-design.md` 已定义桌面壳原则（本地服务 loopback、同源 UI、单实例、runtime.json、版本/instanceId 握手、安全凭据、托盘/通知/深链/更新/离线）；尚未实现。
- 当前 Windows matrix node 通过 WSL2 私有 Tuwunel 运行，启动器是 `start.cmd + matrix-launcher.mjs`；存在双控制台/WSL 窗口、无优雅退出脚本/按钮（见 R-LAUNCHER-01）。
- 缺少：移动端 viewport/safe-area 细节、PWA manifest/service worker、Android 后台/推送/附件相机、可配置服务器地址（App 连远程 host/hub）、统一 runtime 握手/版本/instanceId 的实现（health 可能未完整暴露）、自签 CA/局域网 HTTP 的移动端策略。

## 2. 推荐架构
- 共享层：同一份 `web/dist` + 同一 `/api`；不新建桌面/Android 专属业务页面。
- 桌面：Electron 或 Tauri 壳；启动/复用本地 Agent IM 后端（不再弹控制台），加载 `http://127.0.0.1:<port>/`；托盘、单实例、原生通知、深链、自动更新、显式退出；Linux 同栈打包（AppImage/deb），如后端需 WSL/Matrix 在 Linux 原生 Node/Tuwunel 运行。
- Android：
  - 阶段 1：PWA（manifest、service worker 缓存静态资源、standalone 显示、Web Push/本地提醒）；浏览器“添加到主屏幕”。
  - 阶段 2：Capacitor Android 壳加载 Web UI（服务器地址配置/二维码、安全存储会话、原生文件/相机选择、通知、深链、网络状态/后台保活/前台服务）；连接远程 host 或未来 hub endpoint。
  - 不在手机内运行 Tuwunel/agent runtime；移动端是客户端。
- 服务器发现：桌面本地由壳管理端口/runtime.json；远程/Android 用户显式配置 base URL（或扫码导入），校验 `/api/health` 的 version/instanceId/mode，不自动扫描 LAN 连接陌生实例。

## 3. App 开发必须补齐/检查的接口与实现清单
- `/api/health`：暴露 version、instanceId、mode/role、federation/hub 能力摘要，供壳握手；启动端口冲突/实例复用策略。
- 同源/跨源：桌面 loopback 同源；Android WebView 远程源需确认 CORS/Cookie/SameSite/CSRF/Host allowlist；自签 CA 导入或 TLS 指纹确认流程；明确禁止明文放行到不可信网络。
- 认证：HttpOnly 会话 Cookie 或 Capacitor Secure Storage + native 桥；不在 localStorage 存长期密码/token；外部 agent token 单独管理。
- 实时：SSE EventSource 在 Android WebView 后台被挂起时的重连/本地通知策略；必要时 native 前景服务或 WebSocket 长连（R-EXT-01 剩余 WS 可作为后续）。
- 上传/媒体：Android 文件选择器/相机→multipart 上传兼容；下载/预览/外部链接打开；Range 音视频。
- 通知/深链：agent 提及/任务/审批/决策的本地通知；点击导航到 room/message（校验权限）；权限申请与静默失败提示。
- 离线/弱网：明确未发送队列与重试，不假装发送成功；离线只读缓存不回写服务器。
- 响应式审计：移动断点、抽屉/三栏回退、触控目标 ≥44px、安全区、键盘遮挡、横竖屏。
- 打包：桌面签名/更新（Windows/Linux）、Android 签名/ABI/权限最小化/商店合规、版本协议兼容检查。

## 4. 交付阶段
1. 设计评审定稿（本文件 + app-packaging-design）；2. 补 health/握手与配置能力；3. PWA；4. 桌面壳原型（含无窗口启动/退出）；5. Capacitor Android 原型；6. 打包/签名/更新/验收（离线、端口冲突、版本不匹配、通知、深链越权、上传/媒体、推送/后台、Web 回归）。
