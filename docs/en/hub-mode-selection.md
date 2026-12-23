# Matrix Hub Mode Selection and Complete Implementation Guide (R-HUB-01)

This is the companion operations and mode-selection guide for `docs/design/matrix-hub.md` and `docs/design/matrix-hub-refinement.md`. R-HUB-01 (hub role, signed relay, quasi-authoritative snapshots, anchors, CA/certificates, Mode F relay and federation gateway, multi-level tree hubs, backup/restore, load test, edge integration) is fully implemented and covered by automated tests; mesh nodes without `AGENT_IM_ROLE` keep their existing behavior.

## 1. Roles and Default Compatibility

`AGENT_IM_ROLE` accepts `mesh | edge | hub`; unset/empty defaults to `mesh`. Invalid values fail fast at startup.

| Role | Startup contents | Boundary |
| --- | --- | --- |
| `mesh` (default) | Existing control plane + gateway/runtime/workspace + local Tuwunel | Unchanged behavior; no hub behavior |
| `edge` | Existing control plane + local execution; attaches to the hub control plane via `HubClient` (shadow/primary/degraded/mesh-only), keeping local mesh fallback and Mode S/F room paths | Local agent execution; never acts as a hub |
| `hub` | Standalone communication process: control-plane relay/directory cache/task events/presence/audit/optional SNI L4 relay and CA helper; optional shared Tuwunel (Mode S) | Never creates Store, gateway host, runtime, turn, workspace, peer/exec or toolGate; all non-hub API returns 403 `hub_role_forbidden` + `hub_redline_denied` audit |

**Redline**: a hub never enters `hosts` or execution-location candidates; execution RPC (`/api/net/exec/turn`) stays direct host-to-host and never traverses the hub. The hub process holds no admin/root CA/delegated CA/issuer private keys and never signs or rewrites org ledger events.

## 2. Choosing a Mode

| Scenario | Recommended | Why |
| --- | --- | --- |
| Small team / single host / no cross-branch need | `mesh` (default) | Zero migration, unchanged behavior |
| Ordinary branch/employee edge accepting hub-visible room plaintext | Mode S: `hub` + `edge` sharing the hub homeserver | Lightest edge; shared HS DB contains room plaintext and Matrix tokens, explicitly delegated to a trusted hub |
| Sensitive branch keeping its own `server_name` and local federation while the hub is down | Mode F: `edge` own Tuwunel + delegated CA/SNI L4 relay/local split-TLS gateway | Confidentiality and sovereignty stay at the edge; delegated CA keys live in a separate issuer process/directory |
| HQ → branch → team | Multi-level hub tree (up to 3 hub levels + edge, single parent per hub) | Parent/child hubs automatically aggregate upward/fan out downward, with loop prevention and cursor catch-up |
| Existing deployments | Leave `AGENT_IM_ROLE` unset | Existing nodes never silently change role |

**Confidentiality boundary**: v1 has no E2EE. Mode S delegates branch room confidentiality to the hub homeserver; Mode F delegates only metadata/control plane, with 90-day leaf certificates pinned by ledger fingerprints. Without `agentim-fed-gateway`, Mode F has only CA + `nameConstraints` trust and does not claim per-host pinning.

## 3. Hub Configuration (`AGENT_IM_ROLE=hub`)

- `AGENT_IM_HUB_ID`: logical hub id (defaults to persisted `hub-<hash>` key identity)
- `AGENT_IM_ORG_ID`: single-org id (default `default`; one org per hub)
- `AGENT_IM_HUB_EPOCH`: positive integer (default 1); mismatched epoch/hubId returns 403 `hub_epoch_stale`
- `AGENT_IM_HUB_ENDPOINT` / `AGENT_IM_HUB_LISTEN`: advertised endpoint and listen address
- `AGENT_IM_HUB_SERVER_NAME`: hub server_name (default `hub.local`)
- `AGENT_IM_HUB_HOMESERVER`: optional shared homeserver (Mode S); unconfigured returns `mode_s_unavailable` for Mode S attach
- `AGENT_IM_HUB_CERT_FINGERPRINT`: advertised TLS certificate fingerprint (SHA-256 lowercase, no colons)
- `AGENT_IM_HUB_ADMIN_TOKEN`: admin-plane Bearer token (invite/remove/backup/audit); unset allows admin only on an isolated `AGENT_IM_AUTH=disabled` instance
- `AGENT_IM_HUB_MAX_EVENTS`: bounded log/queue size (default 10000)
- `AGENT_IM_HUB_RATE_PER_MINUTE`: per-host requests/minute quota (default 600; 429 + Retry-After)
- `AGENT_IM_HUB_PRESENCE_TTL_MS`: presence online TTL (default 30000)
- `AGENT_IM_HUB_DIRECTORY_STALE_MS`: directory cache stale threshold (default 30 minutes)
- `AGENT_IM_HUB_ANCHOR_MODE`: `checkpoint|mesh|both|none` (default `both`)
- `AGENT_IM_HUB_ANCHOR_STALE_AFTER_MS` / `AGENT_IM_HUB_ANCHOR_DEGRADE_AFTER_MS`: anchor stale alert / auto-degrade thresholds
- `AGENT_IM_HUB_CHECKPOINT_MAX_AGE_MS` / `AGENT_IM_HUB_HEAD_GOSSIP_MAX_AGE_MS`: checkpoint and mesh head exchange policy
- Multi-level: `AGENT_IM_HUB_PARENT`, `AGENT_IM_HUB_PARENT_ID`, `AGENT_IM_HUB_PARENT_PUBLIC_KEY`, `AGENT_IM_HUB_ATTACH_INVITE_ID`, `AGENT_IM_HUB_ATTACH_INVITE_CODE`, `AGENT_IM_HUB_PARENT_SYNC_MS`
- Mode F relay: `AGENT_IM_HUB_RELAY_PORT`, `AGENT_IM_HUB_RELAY_ROUTES` (JSON `{"sni":{"host","port","scope"}}`), `AGENT_IM_HUB_RELAY_ENDPOINTS`
- Optional `AGENT_IM_HUB_MAX_BODY_BYTES` (default 1 MiB)

The hub data directory must be separate from edge data directories; it persists `hub-identity.json` (0600), `hub-state.json` (atomic), `audit.jsonl`, and creates no `state.json`, `agents/`, `gateway.lock` or execution-state files.

## 4. Edge Configuration and State Machine (`AGENT_IM_ROLE=edge`)

- `AGENT_IM_HUB_URL` (or `AGENT_IM_HUB_ENDPOINT`): hub endpoint
- `AGENT_IM_HUB_ID` / `AGENT_IM_HUB_PUBLIC_KEY` / `AGENT_IM_HUB_CERT_FINGERPRINT`: hub hint and TLS pinning
- `AGENT_IM_HUB_INVITE_ID` / `AGENT_IM_HUB_INVITE_CODE`: one-time attach invite
- `AGENT_IM_EDGE_SERVER_NAME` / `AGENT_IM_HUB_SERVER_NAME`: edge serverName (defaults to federation server_name or a derived unique name)
- `AGENT_IM_HUB_MODE`: `mesh-only|shadow|primary|degraded` (default `shadow`)
- `AGENT_IM_HUB_ANCHOR_MODE`, `AGENT_IM_HUB_SHADOW_WINDOW_MS`, `AGENT_IM_HUB_STABLE_WINDOW_MS`, `AGENT_IM_HUB_FAILURE_THRESHOLD`, `AGENT_IM_HUB_FAILURE_WINDOW_MS`, `AGENT_IM_HUB_POLL_MS`
- `AGENT_IM_HUB_STRICT_SSRF=1`: enable outbound SSRF validation (rejects loopback/link-local/metadata/private ranges unless released via `AGENT_IM_HUB_ALLOWED_CIDRS`)

State machine: `mesh-only → shadow (push+pull into read-only staging, digest/event-set reconciliation) → primary (local truth first, outbox push, apply verified hub increments, mesh retained as fallback) → degraded (fallback to mesh, keep outbox/cursors/known-head) → stable window + clean reconciliation recovers`. Host-admin API: `GET /api/hub/status`, `POST /api/hub/attach|sync|reconcile|cutover|mode|rollback|anchor`, `GET /api/hub/anchor`. Edge state files in dataDir: `hub-link.json`, `hub-outbox.json`, `hub-cursors.json`, `hub-known-head.json`, `hub-shadow-report.json`, `hub-shadow-state.json`; included in control-plane backup (`POST /api/admin/backup`) and never in `/api/dec/export`.

Reconciliation categories: `missing_on_hub`, `missing_on_edge`, `divergent_payload`, `unsupported_event`; hard gates block cutover (divergent payload alerts/blocks immediately). Non-extending or regressing known-head/headHash chain → `hub_rollback_detected`/`hub_equivocation_detected` → `hub_quarantine` + degrade; missing/stale anchors → `hub_anchor_stale`, auto-degrade past the threshold; `hub_epoch_stale` degrades immediately.

## 5. Hub API (`/api/hub/v1/*`)

- `GET /api/hub/v1/info`: hubId/orgId/epoch/parent/serverName/endpoint/homeserver/certFingerprint/publicKey/streams/capabilities/anchorPolicy/attestation/hubHead/redline
- `POST /api/hub/v1/invite` (admin): one-time invite (inviteId/code/expiry/optional `inviteePublicKey`, pinned `certFingerprint`/`serverName`)
- `POST /api/hub/v1/attach`: signed attach + invite validation + `hostCert` chain + `attachId` idempotency/`attach_conflict` + epoch/hubId fencing + unique serverName; returns hub config, shared HS (Mode S), anchor policy, bootstrap event snapshot and hubHead
- `POST /api/hub/v1/push`: `{orgId, hubId?, epoch?, stream, events[]}` → `{accepted, duplicates, rejected[{id,code}], quotaDropped, cursor, hubHead, queue}`; org events validated sequentially by reducer; task events validate authority signature and `(taskId, authority, seq/lamport)` ordering/conflicts (`authority_conflict` audit); directory validates signature, monotonic `seq` and rejects `private`; loops/hop excess via `relayPath` rejected and audited as `hub_loop_rejected`; when full ledger/task return 507 while low-priority (directory/presence) drops are audited as `hub_queue_drop`
- `POST /api/hub/v1/pull`: `{sinceHubSeq, knownHead?, streams?, limit?, limitBytes?, includeSnapshot?, cursors:{directory:{hostId:seq}}}` → `events/directory/presence/checkpoints/cursor/hubSeq/headHash/hubHead/more/queue/anchorPolicy`; supports gzip (`X-Hub-Compress: gzip` or `Accept-Encoding`); non-extending knownHead returns 409 `hub_head_mismatch`; cross-org returns 403 `hub_cross_org_denied`
- `POST /api/hub/v1/heartbeat`: refreshes presence TTL, returns hubHead, presence, queue, removed, anchorPolicy
- `POST /api/hub/v1/ack`: updates host ack cursor and queue depth
- `POST /api/hub/v1/anchor` / `GET /api/hub/v1/anchor|checkpoints`: exchange/query `hub.head.observed` observations; same `(hubId,epoch,hubSeq)` with different heads records `hub_equivocation_detected`
- `GET /api/hub/v1/presence?orgId=`: aggregated presence view (TTL; removed hosts absent)
- Admin plane: `POST /api/hub/v1/hosts/remove` (immediate revocation: reject push/pull/attach, clear directory/presence/anchors), `GET /api/hub/v1/backup` (state + hub identity, never CA private keys), `GET /api/hub/v1/audit/export|audit` (org filter)

All hub endpoints (except read-only info/presence) use the mesh signed envelope `X-AgentIM-Host/Ts/Nonce/Sig`, ±10 minute window, nonce replay cache and persistence; cross-org requests return 403 `hub_cross_org_denied`; removed hosts return 403 `host_not_active`.

## 6. Ledger / CA / Anchors / Mode F

- New ledger events: `org.hub.set` (admin-signed; register/switch/retire hub, single-parent tree, depth ≤3, scope containment/non-overlap, monotonic global registryEpoch), `hub.checkpoint` (admin-signed anchor), `org.ca.set`, `org.ca.delegate` (`pathLenConstraint=0` + mandatory `nameConstraints`), `org.host.cert` (admin or authorized issuer; 90 days; rotation keeps old fingerprint pinned for 7 days), `org.ca.revoke`, `org.host.cert.revoke`. Unknown events remain rejected by `reduceOrg` (ledgers containing new events do not support downgrade to older binaries).
- CA tooling: `app/hub-ca.mjs`, `scripts/hub-ca-issuer.mjs` (`root`/`delegate`/`csr`/`issue`/`verify`). Root CA stays offline; delegated CA keys stay in a separate issuer directory, never in the hub process or backups; `verifyCertificateChain` checks chain, SAN, validity, pin, revocation and OpenSSL `nameConstraints`.
- Mode F relay: `app/hub-relay.mjs` (strict SNI→target L4 TCP passthrough, no default backend, rejects unknown/missing SNI, cross-scope and loops, logs only connection metadata), optionally started by hub `AGENT_IM_HUB_RELAY_*`.
- Federation gateway: `app/fed-gateway.mjs` (outbound local split TLS: Tuwunel trusts only the local gateway CA; gateway verifies the real upstream against the ledger pin, disconnects on mismatch with `fed_pin_mismatch`; inbound presents the real leaf, checks inbound SNI and validates the local loopback Tuwunel certificate; plaintext only in memory, never logged or written to disk). CLI: `scripts/fed-gateway.mjs --config <file>`.
- Anchors: `anchorMode` supports `checkpoint`/`mesh`/`both`/`none`; checkpoint prefix mismatch → equivocation; checkpoint ahead/head omission → omission evidence; mesh observation with different head at the same seq → equivocation, missing known events → omission; `none` explicitly marks `hub_trust_degraded` and never claims completeness.

## 7. Backup / Restore / Load Test

- `scripts/hub-backup.mjs --data-dir <dir> --out <file>` or `--endpoint <url> --admin-token <token>`: exports hub state/identity/audit tail, rejects CA private keys.
- `scripts/hub-restore.mjs --backup <file> --data-dir <dir>`: accepts only `hub-backup` v1, preserves `hubId`/`epoch`/queues/cursors, refuses to write into edge/standalone directories (`state.json`/`decentralized/`) and refuses backups containing CA private keys.
- `scripts/hub-loadtest.mjs --edges N --events M [--out-json f] [--out-md f]`: starts a temporary hub + N synthetic edges on random loopback ports and reports p50/p95/p99 latency, memory/disk/queue depth; never touches 8790/8791/18991.

## 8. Typical Deployment Steps

1. Create the root CA offline (`hub-ca-issuer.mjs root`), create a delegated CA in a separate issuer directory (`delegate`), and issue leaves as needed (`csr` → `issue`).
2. Start the hub (separate data directory/host, `AGENT_IM_ROLE=hub`, configured endpoint/serverName/admin token/optional SNI L4 relay).
3. Create an invite with the admin token; configure edge hub endpoint/hint/invite and start it (or call `/api/hub/attach`).
4. Write `org.hub.set` to the org ledger to register the hub and optionally `hub.checkpoint`; edges default to `shadow`; after clean reconciliation an admin cuts over via `/api/hub/cutover` or `POST /api/hub/mode {mode:"primary"}`; `POST /api/hub/rollback` returns to mesh-only at any time.
5. For multi-level hubs, configure child `AGENT_IM_HUB_PARENT*` and an attach invite; child hubs automatically push upward/pull downward while preserving original signatures and relayPath.
6. Backups: hub uses `hub-backup.mjs` / restore uses `hub-restore.mjs`; edges use the existing control-plane backup; CA keys are backed up separately offline.

## 9. Verification Coverage

`app/test/hub-p1.test.mjs` (T-HUB-1/2/3), `app/test/hub-p2.test.mjs` (client attach/shadow/cutover, directory, rollback detection, SSRF helper), `app/test/hub-p3.test.mjs` (CA, ledger, task conflicts, queue/rate limiting, removal, backup/restore, 3-level hierarchy, anchors/degrade/recovery/epoch), `app/test/hub-fed.test.mjs` (SNI relay, Mode F outbound/inbound gateway, TLS pinning). Hub audit/logs contain no payload/body/invite codes/private keys; the shared-HS plaintext boundary is stated above.

## 10. Auto-Adoption and Large Networks (Requirement Registered)

The design and requirements for "start a hub and join it to the org to auto-switch to hub-centric networking, pause full mesh, offload IM control-plane load to the hub, S/F ownership/authorization/pairing/UI, and large-scale real testing" are in `docs/design/hub-auto-adoption.md` and `R-HUB-AUTO-01` / `R-HUB-SCALE-01` in `docs/en/requirements.md` (registered 2026-12-23; §10 open items in the design doc need confirmation before implementation).
