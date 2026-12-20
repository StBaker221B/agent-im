# Matrix Hub Mode Selection and P1 Hub Role Notes (Draft)

This is the P1 companion mode-selection draft for the approved design `docs/design/matrix-hub.md`. It documents `AGENT_IM_ROLE`, when to choose mesh / Mode S / Mode F / multi-level hubs, and the minimal P1 implemented path and its boundaries. P1 is a feasibility slice only; P2/P3 snapshots, offline queues, hierarchy, CA and federation gateway are not complete.

## 1. Roles and Default Compatibility

`AGENT_IM_ROLE` accepts `mesh | edge | hub`; unset/empty defaults to `mesh` and keeps existing behavior unchanged. Invalid values fail fast at startup (non-zero exit).

| Role | Purpose | Startup contents | Execution capability |
| --- | --- | --- | --- |
| `mesh` (default) | Existing mesh node | Existing control plane + gateway/runtime/workspace + local Tuwunel | All existing capabilities; no hub behavior |
| `edge` | Branch/employee edge; keeps local execution/workspace and attaches to a hub in Mode S or F | Existing control plane + gateway/runtime/workspace; in Mode S `state.json.homeserver` points to the hub shared homeserver, no local Tuwunel | Local agent execution, local mesh; never acts as a hub |
| `hub` | Communication hub (separate process/host/data dir) | P1 hub HTTP server only (config/info/invite/attach/signed sync skeleton) + optional shared Tuwunel homeserver; **never creates Store, gateway host, runtime, turn, workspace, peer/exec or toolGate paths** | Communication relay/skeleton only; all Agent creation, turns, exec, peer, workspace paths are forbidden |

`edge` points at the hub via `AGENT_IM_HUB_ENDPOINT`; the Mode S shared homeserver URL comes from hub `info/attach` (`AGENT_IM_HUB_HOMESERVER`). P1 edge uses the existing Agent IM server with a shared homeserver and does not start a local Matrix server; P1 adds a persistent room-message outbox for edge mode, while automatic attach consumption remains P2/P3.

## 2. Hub Environment (P1)

- `AGENT_IM_ROLE=hub`
- `AGENT_IM_HUB_ID`: hub identifier (defaults to the persisted `hub-<hash>` key identity)
- `AGENT_IM_ORG_ID`: single-org id (default `default`; P1 hub serves one org)
- `AGENT_IM_HUB_EPOCH`: positive integer (default 1)
- `AGENT_IM_HUB_PARENT`: optional parent hub endpoint
- `AGENT_IM_HUB_ENDPOINT`: advertised endpoint (default `http://<host>:<port>`)
- `AGENT_IM_HUB_SERVER_NAME`: Mode S hub server_name (default `hub.local`)
- `AGENT_IM_HUB_HOMESERVER`: Mode S shared homeserver base URL (unconfigured → mode S attach returns `mode_s_unavailable`)
- `AGENT_IM_HUB_CERT_FINGERPRINT`: optional advertised cert fingerprint (normalized lowercase without colons; real pinning is P2/P3)
- `AGENT_IM_HUB_ADMIN_TOKEN`: Bearer token for admin invite; when unset, only an isolated `AGENT_IM_AUTH=disabled` instance permits invite
- Binding still uses `AGENT_IM_HOST`/`PORT` (or `--port`)

The hub persists its key in `<dataDir>/hub-identity.json` (0600 best effort), state/invites/attached hosts/sync skeleton in `<dataDir>/hub-state.json` (atomic write), and audit in `<dataDir>/audit.jsonl`. A hub data dir has no `state.json`, `agents/`, `gateway.lock` or other execution-state paths.

## 3. Choosing a Mode

| Scenario | Recommended | Why |
| --- | --- | --- |
| Existing small team / single host / no branch needs | `mesh` (default) | Zero migration, behavior unchanged |
| Ordinary branches accepting hub-visible room plaintext and wanting no local Tuwunel | Mode S: `hub` + `edge` sharing hub homeserver | Lightest edge; shared HS DB holds room plaintext and Matrix tokens, explicitly delegated to the trusted hub |
| Sensitive branches needing own `server_name` and local work/federation while hub is down | Mode F: `edge` own homeserver + hub federation/delegated CA/L4 relay | Confidentiality and sovereignty stay at edge; CA/fed gateway/relay land in P3, P1 only keeps role/design boundaries |
| HQ → branch → team hierarchy | Multi-level `hub` chain (P3) | P1 is single-hub skeleton only; parent/child forwarding/loop prevention/anchors are P2/P3 |
| Existing deployments | Leave `AGENT_IM_ROLE` unset | Identical to current behavior; existing nodes never silently become hubs |

**Confidentiality note**: Mode S delegates branch room confidentiality to the hub homeserver (v1 has no E2EE); sensitive branches must use Mode F or stay mesh. The hub is a semi-trusted communication component: it holds no admin/root/delegated CA keys and does not rewrite ledger events. P2/P3 anchoring/fork detection/CA pinning are not implemented in P1, so use is limited to managed private networks and a knowingly trusted hub.

## 4. P1 Implemented Endpoints and Acceptance

- Redline guard (T-HUB-1): `role=hub` logs `redline guard active: runtime/gateway/turn/exec/workspace/peer disabled`; no Store/gateway/runtime/turn/workspace/peer paths are created; every API outside `/api/health` and `/api/hub/v1/*` returns `403 {"code":"hub_role_forbidden"}` and writes `hub_redline_denied` audit (method/path/code only, no body/credentials). `info` has `executable:false`, `hostId:null`; a hub is never an execution target.
- `GET /api/hub/v1/info` (public read discovery): returns `hubId/orgId/epoch/parent/serverName/listen/endpoint/homeserver/certFingerprint/publicKey/streams/capabilities/redline/hubHead`; `hubHead` carries an Ed25519 `frontSig` verifiable with `publicKey`.
- `POST /api/hub/v1/invite` (admin): `AGENT_IM_HUB_ADMIN_TOKEN` Bearer (only auth-disabled isolated instances allow it when unset); body `{orgId?, inviteId?, code?, expiresAt?|ttlMs?, certFingerprint?, serverName?}`; default 24h, max 30 days; stores only the invite code hash, returns code once, audit contains no code. Errors: `hub_admin_required`(401), `org_mismatch`(403), `invalid_invite_id`/`invalid_invite_code`/`invalid_invite_expiry`/`invalid_cert_fingerprint`/`invalid_server_name`(400), `invite_exists`(409).
- `POST /api/hub/v1/attach` (signed): uses the `/api/net/*` signature envelope headers `X-AgentIM-Host/Ts/Nonce/Sig` (10-minute window, nonce replay protection); the signed payload binds hostId and requires `X-AgentIM-Host === body.hostId === hostIdForPublicKey(body.publicKey)` (mismatch returns `invalid_hub_signature` 401 or `host_id_mismatch` 403); body carries `publicKey` (Ed25519) and host info; validates invite hash, expiry, single use, pinned cert fingerprint/change (`cert_fingerprint_mismatch`), `serverName` uniqueness after DNS-style trim, lowercase and single trailing-dot normalization (`server_name_conflict`) and duplicate host (`host_already_attached`); consumes invite and persists host, returning hub config, `uplink`, `config`, `modeS:{homeserver,serverName}`. Other errors: `signed_request_required`/`invalid_hub_signature`/`stale_hub_request`/`replayed_hub_request`(401), `host_not_attached`(403), `invite_invalid`/`invite_expired`(403), `invite_used`(409), `mode_s_unavailable`(409).
- Signed sync skeleton: `POST /api/hub/v1/push` (attached host signed; idempotent accepted/duplicates/rejected, per-event `hubSeq`, `headHash` chain and signed `hubHead`, audit counts/cursor only), `POST /api/hub/v1/pull` (`sinceHubSeq`/`knownHead` validation; non-extending/rollback head returns 409 `hub_head_mismatch`), `POST /api/hub/v1/heartbeat`, `GET /api/hub/v1/presence`. P1 keeps a small-capacity skeleton (default 1000 events); full snapshots/compression/offline queues/multi-stream/presence TTL are P2.
- Mode S send/receive (T-HUB-3): isolated hub + edge (`AGENT_IM_ROLE=edge`) + real isolated Tuwunel (temporary DB/config, random loopback port, no local Tuwunel on edge); edge sends/receives room messages and media through the shared homeserver with `txnId` idempotent dedupe; control-hub restart keeps identity/state/attached hosts/head and communication continues; when the hub shared homeserver (Tuwunel) is down, edge persists an outbox (`<dataDir>/hub-outbox/<hash>.json`, local payloads only, no tokens) and retries with a stable `txnId`, delivering in order without duplicates after recovery; the outbox also drains after an edge process restart. P1 outbox covers `m.room.message` sends only (including messages carrying an already-uploaded media URL); media upload itself, reaction/edit/redact and full P2 offline queues/backpressure/priority/ledger-task queues are outside P1, and real TLS/cert pinning remains P2/P3.
- Audit/log redaction: audit contains only orgId/hubId/hostId/inviteId/serverName/mode/count/cursor/result/error code metadata, never invite codes, tokens, request bodies, event payloads or private keys; logs and `npm run check:redaction` pass.

## 5. Isolated Demo Steps (Never Touch 8790/8791/18991)

Automated demo (temp data dirs + random ports; the T-HUB-3 case uses real isolated Tuwunel):

```bash
node --test app/test/hub-p1.test.mjs
```

The isolated Tuwunel case prefers a native binary from `AGENT_IM_TUWUNEL_BIN` or `tuwunel` in PATH; on Windows it uses the default `/opt/tuwunel/usr/sbin/tuwunel` in the `agentim` WSL distro when present (`AGENT_IM_TUWUNEL_WSL_DISTRO` overrides). If neither exists the case is explicitly skipped rather than silently substituting a mock for real Tuwunel. The mock Matrix Mode S test remains as a fast CI regression when Tuwunel is unavailable.

Manual minimal check:

```bash
# 1) Start hub with an isolated temporary data dir and port
AGENT_IM_ROLE=hub AGENT_IM_HUB_ID=hub-demo AGENT_IM_ORG_ID=org-demo \
AGENT_IM_HUB_SERVER_NAME=localhost AGENT_IM_HUB_HOMESERVER=http://127.0.0.1:18008 \
AGENT_IM_HUB_ENDPOINT=http://127.0.0.1:18000 AGENT_IM_DATA_DIR=/tmp/hub-demo \
PORT=18000 node app/server.mjs

# 2) In another terminal read hub info and verify redline/forbidden API
curl http://127.0.0.1:18000/api/hub/v1/info
curl -i http://127.0.0.1:18000/api/agents   # expect 403 hub_role_forbidden
```

A Mode S edge points its `state.json.homeserver` at the hub's `AGENT_IM_HUB_HOMESERVER` (shared homeserver) and runs with `AGENT_IM_ROLE=edge` to send/receive through the same homeserver; real Tuwunel and full attach consumption are P2 integration.

## 6. Known Boundaries / Not Covered (P1 Timebox)

- Not implemented (P2/P3): ledger snapshots/compression/batch pull/full relay, P2 offline queues (ledger/task/directory/presence streams, backpressure/priority), real presence TTL, anchor/checkpoint, head fork/omission detection, multi-level hubs, Mode F delegated CA/DNS/L4 relay/`agentim-fed-gateway`, real hub-link TLS pinning, SSRF allowlists and backup/restore drills. The Mode S P1 outbox covers room-message send retry/dedupe only; media upload pre-send failures and reaction/edit/redact are not yet queued in the outbox.
- Mode S shared homeserver plaintext boundary: hub DB/admins can see room plaintext and tokens; v1 has no E2EE.
- P1 hub state is a single-org, small JSON skeleton (event cap 1000, suitable for feasibility); production capacity/persistence format and load tests are P4.
- `info`/`presence` are public read discovery endpoints; `invite` uses admin token or local auth-disabled isolation; `attach/push/pull/heartbeat` require the signed envelope. Production admin auth and hub-link TLS pinning follow in later phases.
