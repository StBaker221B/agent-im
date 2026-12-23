# Agent IM Desktop App Packaging Readiness Design

Date: 2026-12-18  
Status: requirements and preparation guidance; packaging is not implemented.

## 1. Goals and non-goals

Goals:

- Installing one node provides both the backend service and a desktop UI App, launched
  from the normal OS application entry.
- Desktop and Web share one backend API, one `web/dist`, one data directory, and one
  permission model.
- Web remains a first-class deployment and is maintained from the same source; the
  desktop build must not fork into a second product.
- First-run, port conflicts, upgrades, offline behavior, background operation,
  notifications, and uninstall semantics are explicit.

Non-goals at this stage:

- Selecting Electron versus Tauri, writing packaging scripts, or changing the frontend.
- Treating the desktop shell as a permission boundary; server checks remain authoritative.
- Changing current `npm run start`, reverse-proxy, or Matrix/Tuwunel deployments.

A deployment decision still required: in Matrix mode, whether the desktop node bundles
Matrix/Tuwunel and its database sidecar, or packages only the Agent IM backend and connects
to an existing Matrix server. Lite/decentralized mode is the simpler first candidate for
the “one installer node” pilot.

## 2. Recommended runtime model

Use a desktop shell plus local backend plus the existing Web UI:

1. The shell starts the local Agent IM service on loopback `127.0.0.1:<port>` only; it
   must not bind `0.0.0.0` by default.
2. The backend serves the existing Web build. The desktop window loads
   `http://127.0.0.1:<port>/`, not `file://`, preserving same-origin cookies, CORS, CSP,
   SSE, uploads, and media `Range` behavior.
3. The shell owns windows, tray, notifications, single-instance behavior, updates, and
   lifecycle; business pages remain the shared `web/dist`.
4. Data defaults to the per-user OS data directory (Windows `%APPDATA%`, macOS Application
   Support, Linux XDG data), overridable with `AGENT_IM_DATA_DIR`; upgrades never overwrite
   user data.
5. Explicit “Quit” stops the backend. Closing the main window may hide to tray only when
   configured and communicated; the app must not appear exited while silently running.

If a future design uses an `app://` UI protocol, cross-origin authentication, CSRF,
cookies, and API origin allowlists must be redesigned first; do not assume a packaged page
can call `http://127.0.0.1` unchanged.

## 3. Service discovery, ports, and single instance

- Support `AGENT_IM_PORT` and automatic port selection (`0` or first free port). Prefer the
  configured port, record a conflict, then fall back to an ephemeral loopback port.
- After startup write a user-data `runtime.json` with `pid`, `port`, `baseUrl`, `version`,
  `instanceId`, and `startedAt`, protected by current-user file permissions.
- Before launch the shell checks the single-instance lock and `runtime.json`:
  - matching healthy instance: reuse it and focus the existing window;
  - stale file/dead PID: clean and restart;
  - occupied port with a different `instanceId`: choose a new port and never attach to the
    wrong service.
- `/api/health` must expose comparable `version`, `instanceId`, and runtime mode. The shell
  validates them before loading UI to prevent frontend/backend version mismatch.
- Never scan the LAN for the “first Agent IM”; connect only to a service started by this
  shell or explicitly configured by the user.

## 4. Login and sessions

- Prefer the server-issued same-origin HttpOnly session cookie. Never put passwords in
  localStorage, command-line arguments, logs, or update packages.
- For persistent device login, store a revocable session token in the OS credential vault
  (Windows Credential Manager, macOS Keychain, Linux Secret Service/libsecret). It is
  exchanged only by trusted local shell/backend code, never exposed to arbitrary web pages.
- A one-time launch nonce may be exchanged for a normal session and must be invalidated
  immediately.
- Logout or revoking a device session clears the OS credential and revokes the server
  session.
- Keep Web password login, invite registration, and restricted local mode; desktop adds no
  tenant/permission bypass.

## 5. Web/API compatibility

- Frontend API calls use relative `/api/...` URLs, never a hardcoded `localhost:8790`.
  Configurable base URLs come from read-only preload data; tokens are not placed in URLs.
- Preserve `fetch`, `EventSource`/SSE, upload init/chunk/complete/cancel, and
  `/api/media` `Range`. Shell proxying and CSP must not buffer or truncate streams.
- CSP continues restricting script/connect/embed sources. A local protocol allowlists only
  explicit loopback origins; never use `connect-src *`.
- Map file pickers, drag/drop, pasted images, downloads, and external links in the shell.
  External links open in the system browser and must validate `http/https`.
- Keep the responsive Web UI; do not create desktop-only pages. Define minimum window size,
  scaling, and fullscreen using the existing breakpoints.

## 6. Native capabilities

- **Notifications**: adapt Web Notification and native notifications through one layer;
  notification clicks route to the target room/message only after visibility checks.
- **Tray**: show online/offline/attention summary; destructive server actions still require
  confirmation and the tray cannot bypass authentication.
- **Single instance**: focus the existing app; forward launch/deep-link arguments through
  restricted IPC and never execute arbitrary URLs or scripts.
- **Deep links**: e.g. `agentim://room/<id>/message/<id>`; normalize, length-limit, decode,
  authenticate, and enforce room access before navigating. Missing/unauthorized targets
  show an error without leaking data.
- **Auto-update**: HTTPS transport, signed packages, stable/canary channels, and rollback;
  back up and migrate data before switching, retaining a recoverable prior version.
- **Logs/crash reports**: separate shell and service logs and redact before upload; never
  include access tokens, cookies, message bodies, or uploaded file contents.

## 7. First-run, offline, and recovery

- First-run setup covers data directory/Matrix mode if needed, administrator bootstrap,
  port/start-at-login/tray behavior, and never silently creates a weak password.
- Startup states distinguish service starting, port conflict, migration, version mismatch,
  and backend crash, each with retry/logs/quit actions rather than a blank window.
- Offline mode clearly states the service is unavailable and does not pretend a message was
  sent. A future read-only cache must never overwrite server state.
- Check UI/service protocol version before loading; reject old-shell/new-backend and
  new-shell/old-backend combinations instead of guessing compatibility.
- Uninstall keeps user data by default and asks before deletion; explain Matrix/Lite data,
  uploaded media, and backups separately.

## 8. Security boundary

- The backend binds loopback by default. Any LAN/public listener remains explicit opt-in
  under existing host/origin allowlists, TLS, and authentication.
- Start the backend with a clean, minimal environment; do not inherit debugger, proxy, or
  sensitive parent variables.
- Expose only allowlisted IPC methods. Disable renderer Node integration and remote debugging,
  enable sandbox/context isolation, block arbitrary windows, and prevent download-path escape
  as mapped to the selected shell framework.
- The local service still enforces CSRF/origin, tenant, room visibility, approval, and write
  rate limits; loopback is not implicit trust.
- Sign installers, update packages, and update metadata. Protect credentials, avatars, and
  media in per-user data directories.

## 9. Phased preparation

1. **Service handshake**: add `version/instanceId/mode` to `/api/health`; support port 0 and
   `runtime.json`; test startup, shutdown, and single-instance behavior.
2. **Decouple Web base URL**: audit absolute API/WebSocket/SSE/download/upload URLs and CSP
   for same-origin loopback; add no desktop-only page.
3. **Shell prototype**: evaluate Electron or Tauri; start backend, load same-origin UI, and
   implement tray, single instance, external links, and quit ordering.
4. **Authentication/system integration**: OS credential vault, native notifications, deep
   links, file pickers, permissions, and explicit failure states.
5. **Distribution**: Windows/macOS/Linux targets, install/uninstall/upgrade, signing, update
   rollback, redacted crash reporting, and the Matrix/Tuwunel bundling decision.
6. **Acceptance**: offline start, port conflict, version mismatch, upgrade migration, two
   instances, token revocation, unauthorized deep link, SSE/long poll, chunk upload,
   audio/video Range, tray quit, and Web regression all pass.

## 10. Review checklist

- [ ] Can the installer start backend and UI on a machine without global Node?
- [ ] Do Web and desktop use the same build output and API?
- [ ] Are random/conflicting ports, stale `runtime.json`, and wrong instances handled safely?
- [ ] Are passwords/tokens absent from plaintext files, URLs, logs, and localStorage?
- [ ] Do SSE, chunk upload, Range, downloads, notifications, and deep links retain semantics?
- [ ] Can upgrades roll back while preserving data and Matrix/Tuwunel configuration?
- [ ] Are arbitrary navigation, IPC, and local ports still constrained by origin/permissions?
- [ ] Are single instance, tray, explicit quit, and uninstall data retention predictable?

## 11. 2026-12-23 Android/mobile and Linux desktop addendum (R-APP-01)

- This stage requires design and app-readiness audit first, no implementation; full design/gap checklist in `docs/design/app-client-readiness.md`. Android: PWA first then Capacitor shell loading the same Web UI against a remote host/hub; phones do not run Tuwunel/agent runtimes. Windows/Linux desktop: Electron/Tauri shell reusing local service and same-origin UI; Windows launcher must first fix extra console/WSL windows and add exit script/button (R-LAUNCHER-01).
