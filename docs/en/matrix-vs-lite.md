# Matrix Mode vs Lite (Decentralized) Mode

[简体中文](../matrix-vs-lite.md) | English

> For users/maintainers choosing a deployment mode or working across branches. The repository contains two directions: **Matrix mode** on the `matrix` branch (main line of this worktree) and the **Lite/decentralized portable edition** on the `lite` branch. The matrix branch also ships a standalone decentralized host launcher and the lightweight `web/decentralized` UI for verification/temporary use.

## 1. One-line Comparison

| Mode                     | Summary                                                                                                                                                                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Matrix mode**          | Matrix/Tuwunel is the chat history and identity transport; embedded org ledger/federation management; multi-human, cross-host Matrix federation, guests, full workbench, peer/runtime-host; main React UI in `web/src`.                                    |
| **Lite / decentralized** | No Matrix/Tuwunel; single-process `DecentralizedHost` with signed org ledger, room/task DAGs, LAN sync, backup export/restore; run via `npm run decentralized:node`; the `lite` branch adds a dedicated portable UI and decentralized packaging/installer. |

## 2. Capability Matrix

| Capability          | Matrix mode                                                                                                                             | Lite / decentralized                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chat/identity base  | Matrix (Tuwunel) C-S API; every human/agent is a Matrix user                                                                            | Self-signed identities (`user_`/`agent_`/`host_`) + signed event logs (org/room/task DAGs); no homeserver                                              |
| Dependencies        | Node ≥22 + external/bundled Tuwunel; federation needs DNS/TLS                                                                           | Node ≥22 only; no external DB/service                                                                                                                  |
| Web UI              | Full React UI (`web/src`): chat/workbench/Agents/tasks/alerts/settings/admin/org network                                                | matrix branch: `web/decentralized` static admin UI (orgs/rooms/tasks/agents/approvals/guests/audit/backup); lite branch: adapted `web/src` portable UI |
| Multi-human/tenant  | Full auth, multi-user, tenant isolation, sessions, registration/invite codes                                                            | Usually single operator/master; org members sync via ledger hosts (no unified login/tenant system)                                                     |
| Rooms/threads       | Matrix rooms, threads, edit/redact, reactions, media upload/federation                                                                  | Room event DAG: messages, replies, edit/redact, reactions, receipts, members, settings, tasks; approvals/artifacts/task events                         |
| Cross-host          | Multiple Tuwunel Matrix federation (private CA/DNS/8448) + embedded org ledger/directory/remote tasks                                   | LAN UDP discovery + signed HTTP sync/snapshots, org invite/join, blob replication                                                                      |
| Real agent runtimes | Claude/Codex/Hermes/OpenClaw/DSH/script + peer-hosted + runtime host                                                                    | Same runtime adapters (`createLocalRuntime`), local execution; no Matrix token flow                                                                    |
| ToolGate approvals  | Full (Claude/Codex; alert UI/approvals/always-allow; see [runtimes.md](runtimes.md))                                                    | Approval store/API/UI present; same hook path (Lite portable package includes `claude-tool-gate.mjs`)                                                  |
| Tasks/workbench     | Full workbench (graph, deps/decompose/verify/artifacts/workspaces/leases/recurrence) + UI                                               | Task DAG + dispatch/claim/artifact/verify APIs and task tab in `web/decentralized`; no full React workbench                                            |
| Org network         | Embedded org-network ledger + UI (co-signed admins, guests, host/member mgmt, CA/DNS automation)                                        | Org ledger is the core: create/invite/join/hosts/members/teams/policy/guest challenge/login/backup export-import                                       |
| Guest               | Supported (`/api/dec/guest/*` + Guest login UI)                                                                                         | Product API supports guest grant/challenge/login; static UI documents mechanism only                                                                   |
| Ops/notifications   | Operator room + webhook (generic/feishu) + SMTP (STARTTLS/implicit TLS/plain relay), backups, audit, issues/log patrol, admin Oversight | Audit/backup export-import, guest, approvals; no SMTP/webhook/admin console                                                                            |
| Peer node network   | Supported (UDP discovery/pairing/peer execution/event mirroring/`hostId=peer:`)                                                         | LAN discovery/sync present; no Matrix-control-plane peer runtime                                                                                       |
| Packaging           | `package-server`, `package-matrix` (bundled Tuwunel WSL rootfs), `package-matrix-installer` (Inno Setup EXE)                            | lite branch: `package-decentralized` + `package-decentralized-installer`; matrix branch includes `decentralized-node.mjs`/restore scripts              |
| Data dir            | `app/data/` (state/auth/secrets/tasks/turns/approvals/gateway-state/agents/media/backups)                                               | `<dataDir>/decentralized/` (master/host identities, state.json, org/room/task events, blobs, audit)                                                    |
| Default ports       | app 8790; Tuwunel 8008 (federation 8448)                                                                                                | decentralized-node `PORT`/`AGENT_IM_PORT` default 8790                                                                                                 |
| Public security     | Add TLS/reverse proxy/isolation yourself; no E2E                                                                                        | Add TLS (`AGENT_IM_TLS_KEY/CERT`)/isolation yourself; no E2E; protect signed HTTP                                                                      |

## 3. Launching & Scripts

### Matrix mode (`matrix` branch)

```bash
# 1) Tuwunel (see deployment.md / federation-setup.mjs)
# 2) Initialize admin and data dir
node scripts/init-instance.mjs --homeserver http://127.0.0.1:8008 --server-name localhost \
  --username admin --password '<strong>' --registration-token '<token>' --out app/data
# 3) Start
cd app && PORT=8790 AGENT_IM_BUS=1 node server.mjs
```

Cross-host federation: `node scripts/federation-setup.mjs ...` generates CA/certs/Tuwunel config and DNS records; each host uses a unique `server_name` and `AGENT_IM_ORG_NETWORK=1`; create an org in settings and invite the other host. See [deployment.md](deployment.md).

### Lite / standalone decentralized

```bash
node scripts/decentralized-node.mjs      # or npm run decentralized:node
# Env: AGENT_IM_DATA_DIR / AGENT_IM_PORT / AGENT_IM_BIND / AGENT_IM_NODE_ENDPOINT /
# AGENT_IM_NODE_NAME / AGENT_IM_WORKSPACE_ROOT / AGENT_IM_SYNC_MS / AGENT_IM_DISCOVERY=0 /
# AGENT_IM_TLS_KEY+AGENT_IM_TLS_CERT / AGENT_IM_KEY_PASSPHRASE / AGENT_IM_DECENTRALIZED_WEB
```

- Serves `web/decentralized` by default; override with `AGENT_IM_DECENTRALIZED_WEB`.
- Backup export: `GET /api/dec/export?identities=1`; restore: `scripts/decentralized-restore.mjs --backup <file> --data-dir <dir> [--identities]`.
- The `lite` branch additionally provides `package:decentralized` / `package:decentralized-installer` and an adapted React `web/dist` portable UI.

## 4. Choosing

- **Multi-human/roles, full IM UI, workbench/tasks, org management UI, guests, Matrix federation, peer/runtime hosts, ops notifications/backups/admin** → **Matrix mode**.
- **Lightweight single-host/small-team node, no external dependencies (no WSL/Tuwunel), portable double-click package, org ledger + room/task DAG** → **Lite/decentralized mode** (use `lite` branch for the portable release UI/packaging).
- Identity/data models differ (Matrix homeserver vs `decentralized/` event logs). **Do not mix data directories**; migrate using the mode's backup export/restore scripts and verify target version.
- Standalone mode embedded in the matrix branch is for verification/temporary use; use the `lite` branch packaging for formal Lite releases.

## 5. Maintenance Notes

- `matrix` branch: Matrix federation, org-network, full React UI, admin console, ops/notifications, peer/runtime hosts, Matrix/Lite packaging scripts; `docs/` describes this branch by default.
- `lite` branch: decentralized portable UI, `package-decentralized*`, `packaging/agent-im-decentralized.iss`; no Matrix federation or full org-network admin UI. Shared protocol/knowledge/runtime changes should be synced and verified on both branches.
- Shared parts: `engine/`, `app/store.mjs`, `app/role-knowledge/`, `app/tool-gate.mjs`, `app/approvals.mjs`, `app/smtp.mjs` (if email is used), `web/decentralized/`, `scripts/decentralized-node.mjs`, `scripts/decentralized-restore.mjs`.
- Documentation: update [requirements.md](requirements.md), [issue-log.md](issue-log.md), and this table when adding capabilities/fixes; note branch-specific behavior.
