# Matrix/Tuwunel Decentralized Route Research

[简体中文](../matrix-federation-research.md) | English

> **Historical research/decision record (branch and some gap statements are outdated).** The implementation now lives on the `matrix` mainline; authoritative current status/limits are in [requirements.md](requirements.md), [issue-log.md](issue-log.md), and [decisions.md](decisions.md) (M2 Matrix federation complete; org management lives on the dedicated Org Network page; Guest is experimental signature-login only with scope not wired; standalone decentralized mode defaults to loopback + API token; org remote execution is disabled by default and requires target-host authorization).

## 1. Goal

Evaluate embedding/connecting Tuwunel per personal host, using Matrix federation for rooms/messages, with custom organization ledger/task/agent policy layers, and compare against the lightweight custom protocol.

## 2. What Matrix/Tuwunel Provides

- Mature room event DAG, membership/permissions, history sync, reconnect, receipts, media (mxc), E2EE (Megolm);
- Native homeserver federation: events replicate only to homeservers of room members;
- Standard client/server APIs with lower long-term room/sync maintenance cost;
- `scripts/setup-node-federation.mjs` already generates config/cert plans; two-node LAN federation was validated.

## 3. Still Custom Layers

- Organization/tenant ledger, admin quorum signatures, invite/join/leave/dissolve;
- UDP host discovery, host auth, member directory, public/team agent directory and visibility/grants;
- Liquid-org task DAG, authority, claim/lease, approvals, workspace root;
- Guest grants, host sovereignty boundaries, audit/usage summaries.

## 4. Key Engineering Issues

1. **Immutable `server_name`**: existing single-node instances use `localhost` stored in DB; new nodes must choose a stable server_name from first boot.
2. **LAN DNS**: Tuwunel has its own resolver and ignores `/etc/hosts`; requires controllable DNS (local DNS/overlay DNS).
3. **TLS/certs**: federation requires HTTPS/8448 (or configured port) with a private CA distributed/rotated through the org.
4. **Discovery to federation address**: map host/node server_name to routable IP/port; handle multiple NICs (192/172/bridged VM) and DHCP changes.
5. **Offline/sleeping hosts**: laptop homeservers are unreachable while offline; personal-host reliability differs from servers.
6. **Resource/ops**: each employee PC runs a homeserver (CPU/RAM/disk/upgrade/backup/firewall/certs); public deployment needs VPN/overlay/relay.
7. **Legacy migration**: old `localhost` rooms/accounts cannot be renamed in place; need export/import or bridge/dual identity transition.

## 5. Candidate Architecture

Each host: Web UI + control plane (org ledger/directory/tasks/agent runtime) + embedded Tuwunel (stable server_name on overlay/LAN) + custom host network (UDP discovery, org ledger, task/event sync). Rooms/messages/media use local Tuwunel + Matrix federation; org/tenant/task/agent directory keep custom sync.

## 6. First Spike Checklist

- [ ] Generate independent server_name, private CA and TLS config for two hosts via `scripts/setup-node-federation.mjs`;
- [ ] Validate discovery → host cert trust → federated room invite/two-way messages/offline catch-up;
- [ ] Validate DNS mapping and firewall under multi-NIC / bridged VM;
- [ ] Measure idle RAM/disk/startup and certificate rotation;
- [ ] Validate export from legacy `localhost` instance to new host;
- [ ] Define interface boundary with custom org ledger/task DAG.

## 7. Current Leaning (pending spike data)

- Long-term production IM with full room/E2EE/multi-device capabilities: Matrix/Tuwunel as messaging substrate is stronger, accepting homeserver + DNS/TLS/overlay operations.
- Zero-infrastructure, install-and-run personal LAN self-organizing hosts: the custom lightweight protocol is simpler, but still needs incremental sync, auth, E2EE and fault-recovery hardening.
- Continue both branches and decide based on spike results.

## 8. Can the Lite Protocol Interoperate Directly with Matrix?

Not directly. Lite hosts are not Matrix homeservers or clients: identities are `user_...` Ed25519 keys, events are custom JSON DAGs and sync uses `/api/net/*`. Matrix needs `@localpart:server_name`, Matrix event formats, room DAGs and federation APIs. Bridging options (extra components) are an Application Service bridge mapping lite rooms/messages to Matrix rooms, or a lite adapter speaking Matrix Client-Server API to a homeserver; both add operational complexity and do not replace native Matrix federation/E2EE. Native Matrix capabilities require actually running Matrix.

## 9. Full Target Architecture (Matrix Branch)

- Per host: web UI + control plane (Agent runtime, org ledger/directory/task DAG, UDP discovery, host sync) + embedded Tuwunel with immutable server_name bound to LAN/overlay address.
- Organization ledger, admin quorum, invite/join/leave/dissolve reused; human identities map to local Matrix users; agents run as per-host Matrix users.
- Discovery beacons/host records carry `matrixServerName`, `matrixEndpoint`, cert fingerprint; LAN DNS/overlay resolves server names; private org CA distributes/rotates node TLS certs; IP changes only update endpoints.
- Rooms/messages/media/E2EE use federated Matrix rooms; business metadata (room↔task, visibility) stays in control plane/custom state events.
- Task DAG, approvals, workspace policy remain custom signed events (not dependent on room membership) using the lite ledger design.
- Contacts: active org members from ledger + public/team agents from directory snapshots; private excluded; tenant isolation; Team UI deferred since tenant is the main boundary.
- Migration: legacy `localhost` and lite data exported into new Matrix host; no in-place server_name rename.

## 10. Milestones

M0 federation scripts/spike plan; M1 embedded Tuwunel lifecycle + UI messaging; M2 dual-host discovery → trust → private CA/DNS → federated rooms + offline catch-up; M3 org/directory/task/contacts/agents integration; M4 migration, installer, upgrade/backup, stress and security review.

## 11. Mainline Recommendation

For production-grade company IM (multi-device, mature room semantics, E2EE, long-term maintenance), make `matrix` the mainline with shared control-plane modules; keep `lite` as zero-infrastructure fallback/trial reference. Both branches should share the org/contacts/task protocol design.

## 12. Organization (Tenant) in Matrix Mode (V1 Implemented)

In Matrix mode the organization is the tenant, implemented at deployment scope consistently with lite semantics:

- **Model**: organization record in `state.tenants` (`id` = org ID/tenantId; single organization per deployment, internal default id `default`; `name` editable); `kind` and `registrationPolicy` kept.
- **Members**: auth users whose `tenantId` matches; active/disabled; roles `admin` (org admin) or `member`.
- **Permissions**: admins can rename the org, create/disable/reset members via User Management, and toggle member roles; the last active admin cannot be demoted.
- **Isolation**: rooms, agents, user lists, audit/usage and contacts filter by tenantId.
- **Contacts**: active org members + visible public/team agents generated automatically via bootstrap humans/agents and the Contacts view; private agents excluded.
- **API/UI**: `GET /api/org`, `PATCH /api/org` (rename, admin), `PATCH /api/users/:id` supports `role`, `status`, `password`; Settings adds an Organization (Tenant) card showing org info/members/public agents with rename and role actions.
- **Relation to signed org ledger**: Matrix V1 uses local tenant registry + account roles for single-deployment org management; multi-host org/host federation still follows the signed org ledger design (host certs, server_name, endpoints mapped to ledger records; Matrix rooms federate across org members). Multi-tenant federation is out of V1 scope.

## 13. Feature Parity (Matrix package vs lite)

Matrix keeps full original features (multi-user auth, Teams, Workspaces/worktree, intake, backups/audit, operations/approvals); adds Contacts, Organization management, bundled Tuwunel via WSL2, and the shared decentralized control plane (UDP LAN discovery, signed org ledger, cross-host host invites via embedded DecentralizedHost — see section 14); the remaining difference is room transport: lite uses its own room event sync with immediate kick, while Matrix uses local Tuwunel and cross-host Matrix room federation is M2.

## 14. Embedded Self-Organizing Org Network in Matrix Mode (Implemented)

To close the Matrix-mode gap for organization + LAN self-organizing, the Matrix server embeds the shared `DecentralizedHost` (same signed org ledger and host network as lite; Matrix sessions still use Matrix/Tuwunel):

- **Identity**: host/master Ed25519 identities generated under `<dataDir>/org-network/decentralized/`; master profile mirrors the Matrix admin;
- **Discovery**: UDP 47890 multicast advertises `http://<LAN-IP>:8790` endpoints; legacy Matrix node discovery is disabled to avoid duplicate beacons;
- **Protocol**: Matrix server proxies `/api/net/*` (signed host requests) and `/api/dec/*` (local product API) to the embedded host; `/api/dec/*` requires a Matrix login session;
- **Org features**: create signed org, discover LAN hosts, one-click invite, invitee notification banner with accept/decline, org member/host lists, sync, dissolve/leave/remove-local;
- **UI**: Settings adds "Self-organizing network / Org ledger (Matrix host)" section; global invitation banner; existing Organization (Tenant) card remains for Matrix account tenant;
- **Matrix rooms**: still one local Tuwunel (`localhost`, federation disabled); cross-host Matrix room federation remains M2 (DNS/private CA/overlay);
- **Data**: `app/data/org-network/` alongside Matrix data and WSL Tuwunel DB; back up the org-network directory too.
