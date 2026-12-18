# Agent IM Node Network Design (Draft / Spike)

[简体中文](../node-network-design.md) | English

> Status: Multi-node collaboration V1 implemented (node identity, LAN discovery/pairing, peer execution and liveness, peer toolGate, cross-node task/approval event mirroring with offline outbox/inbox, node workspace root, single-installer node packaging, federation config/certificate helper script; verified with two real app instances + Tuwunel: pair → peer-hosted agent → group reply and workspace creation on the peer node; two-Tuwunel LAN bidirectional federation verified). V1 uses "shared control-plane Matrix rooms/tasks + paired-node runtime execution"; cross-homeserver room/task replication with one homeserver per node is out of V1 scope (see ADR-014).

## 1. Goals and Non-goals

**Goals**

- **One installer = one node**: bundles the Web UI, local control plane, local runtime adapters (Claude/Codex/Hermes/OpenClaw/DSH/script), local workspaces, and an optional embedded Matrix homeserver. There is no server/client split; the browser is the client.
- **Each node owns its resources**: an agent belongs to its home node from creation; its session, cwd, tool processes, and workspace always run there. When a node is offline its agents are unavailable, and each node backs up its own data independently.
- **LAN discovery**: nodes discover peers in the same broadcast domain and extend via peer-list gossip / manual seeds to routable subnets; no blind subnet scanning.
- **Replicate by membership**: room events are only replicated to nodes whose users/agents participate in the room; a node with no member in a room keeps nothing for that room.
- **Node-managed workspaces**: a node configures one workspace root; default agent workspaces and task workspaces for agents handled by that node are created as subspaces under it. `fullAccess` can still reach outside the root.

**Non-goals (V1)**

- Full replication / multi-writer CRDT / offline edit merging.
- Cross-node single sign-on (users log into accounts local to each node first).
- Global search across offline nodes' data.
- Automatic cross-homeserver room/task replication between independent Matrix homeservers per control plane (V1 uses shared control-plane Matrix + peer execution; `scripts/setup-node-federation.mjs` assists federation config/certificate setup, cross-homeserver replication remains a later extension).

## 2. Node Composition

Each node is the same process/installer:

1. Web UI (static assets hosted by the local node);
2. Local control plane/API (Matrix client, room/task/approval/audit projections);
3. Local runtime adapters and agent execution environment;
4. Local homeserver (Tuwunel, embeddable; MXIDs of this node's users/agents use its `server_name`);
5. Node-level workspace root.

"Server is also client": nodes form a peer federation; the local browser only talks to its local node's UI, and nodes interact via Matrix federation / peer protocols.

## 3. Discovery, Identity, and Trust

- **Discovery**: mDNS (e.g. `_agentim._tcp.local`) or per-interface UDP broadcast finds nodes in the same broadcast domain; nodes exchange known peer lists (gossip); manual `host:port` / QR seeds are supported. Cross-VLAN/subnet discovery depends on seeds/routing; no default subnet scanning.
- **Node identity**: a persistent keypair and stable Node ID generated on first start (IP is not identity; handles DHCP and multiple NICs); nodes display fingerprints.
- **Trust**: discovery does not mean trust. Joining needs a pairing code/admin confirmation (TOFU + fingerprint check); peer requests are signed with node TLS. Each agent has a sharing policy (private / team / network); other nodes can see/call it only after explicit authorization.
- **Security boundary**: a remote agent can run local commands on its own node; unpaired nodes cannot call it. Shared agent capabilities, tool mode, and `fullAccess` are controlled by the home node.
- **Discovery packet draft** (to implement): UDP broadcast/multicast port default `47890` (configurable), periodic JSON `{v:1, nodeId, name, endpoint, version, fingerprint, ts, sig}`; broadcast every 5–10s, offline after 30s without heartbeat; after pairing, exchange known peer lists (gossip). Signed packets prevent spoofing; discovery only advertises public metadata, never agent configs/keys.
- **Pairing draft**: admin on node A enters node B's address/NodeId or scans a QR code → one-time 6-digit pairing code (valid 2 minutes) → node B admin confirms → both save each other's NodeId public-key fingerprint and TLS certificate fingerprint → later peer RPCs use signed requests/short-lived peer tokens; unpaired nodes are denied by default.
- **Discovery prototype**: `engine/src/node-discovery.mjs` implements UDP multicast beacons (default `239.255.42.99:47890`, JSON encode/decode validation, TTL expiry, self nodeId ignored); `engine/test/node-discovery.test.mjs` verifies two instances discover each other on loopback. Real LANs need multicast allowed and the UDP port open in firewalls (broadcast/manual seeds are fallbacks).

## 4. Rooms and Messages: Matrix Federation

- Each node runs a homeserver with a unique `server_name`; rooms, membership, and history replicate between participating homeservers via Matrix federation.
- Matrix only sends room events to homeservers whose users are room members; if node B has no user/agent in room A, B receives nothing for room A, matching "unrelated means no data".
- Inviting a remote agent/user to a room establishes federation sync; `history_visibility` controls how much pre-join history a new member sees.
- **LAN federation engineering notes (spike findings)**:
  - Current Tuwunel enables federation by default; `[global.network.http].ip_range_denylist` rejects private/loopback/link-local addresses by default, so LAN federation must allow the relevant ranges;
  - Tuwunel uses its own DNS resolver and does not read `/etc/hosts`; LAN needs controllable DNS (local DNS/mDNS/SRV/well-known) resolving each node's `server_name`;
  - Federation uses HTTPS/8448 TLS paths; certificate trust (private CA) or a TLS reverse proxy is needed. The spike verified that the current Tuwunel 2.0.0 supports direct `[global.tls]` cert/key configuration and starts a second isolated instance (own `server_name`/database/port with a self-signed cert); actual cross-instance federation handshakes, invites, and history sync still need DNS, `ip_range_denylist`, and certificate trust validation;
  - Therefore continue the two-Tuwunel LAN federation spike to validate certificates/discovery/invites/history sync before choosing Matrix federation vs a lighter custom room-event peer protocol.

### 4.1 Verified LAN federation setup (Spike results)

Verified with two local Tuwunel 2.0.0 instances (`node-a.agentim.test` / `node-b.agentim.test`):

1. Ran a local UDP DNS server (A records: `node-a.agentim.test → instance A address`, `node-b.agentim.test → instance B address`); Tuwunel configured with `[global.network.dns] servers = ["<dns>:5353"]`.
2. A private CA signed leaf certs with `subjectAltName=DNS:node-*.agentim.test`; the CA was installed in the system trust store (`/usr/local/share/ca-certificates` + `update-ca-certificates`); both instances used `[global.tls] certs/key` direct TLS and listened on `8448` (different IPs in the test; separate machines in a real LAN).
3. `[global.network.http] ip_range_denylist = []` (in production remove only the actual LAN CIDR and keep loopback/other entries).
4. Registration with a token is two-step UIAA: first `POST /register?kind=user&token=...` returns 401 + `flows:[m.login.registration_token]` + `session`; second request includes `auth:{type:"m.login.registration_token", token, session}` and succeeds.
5. A registered `@alice:node-a.agentim.test` and created a room inviting `@bob:node-b.agentim.test`; B's bob called `POST /join/{roomId}` and joined over federation; after A sent a message B `/sync` received it, and after B replied A `/sync` received it (both directions succeeded).
6. Logs showed `matrix.org` notary timeout warnings (offline environment), which did not block local federation join or message delivery; ignore or configure notary later.

**Conclusion**: Tuwunel 2.0.0 can act as the embedded node homeserver for LAN Matrix federation without changing the binary; node install/startup must manage DNS names, TLS trust, and firewall port 8448. Not covered by this spike: history visibility policy (pre/post-join history), offline node reconnect catch-up, multi-room/multi-user scale, and automatic certificate generation/rotation UX.

## 5. Ownership and Consistency Model

> V1 implementation note: current code uses "shared control-plane Matrix rooms/tasks/approvals + paired-node runtime execution + peer event mirroring" (ADR-014). The entries below about per-node independent homeservers / multi-control-plane authority / room event streams are targets for a later federation extension; what V1 implements is the control-plane task ledger + peer execution + durable outbox/inbox event mirroring with offline catch-up.

Ownership is not a central server; every object type has a clear home/authority node:

| Object                             | Home/authority node                                         | Replication                                   |
| ---------------------------------- | ----------------------------------------------------------- | --------------------------------------------- |
| User account                       | Node where the user registered                              | Only Matrix identity/membership crosses nodes |
| Agent identity, runtime, session   | Agent's home node                                           | Other nodes only see agent card/status        |
| Workspace, cwd, lease              | Executing agent's home node                                 | Only logical workspace info is exposed        |
| Room messages, membership, history | Homeservers of room participants                            | Matrix federation per room membership         |
| Task ledger and state              | Unassigned: creator node; assigned: owner agent's home node | Room event stream + node projections          |
| Claim / Lease                      | Executing node (task authority)                             | Authoritative events written to room/peer     |
| Approvals                          | Requesting/executing node                                   | Routed via room events/peer RPC               |
| Audit                              | Each acting node locally + room-visible key events          | No full aggregation                           |

- When a task is dispatched to an agent on another node, task authority follows the owner agent's home node; reassignment emits an authority-transfer event and the old node stops writing.
- Matrix federation is an eventually consistent DAG, not a global linear lock; task state mutations and claim/lease validation are serialized by the authority node and fenced with `claimEpoch`; other nodes only project.
- Offline node: its agents are unavailable; tasks/approvals it owns stay pending without fake completion; on reconnect it catches up from Matrix events.

Room task event content draft (event types use the `agentim.*` namespace; fields are versioned):

```json
{
  "type": "agentim.task",
  "content": {
    "schemaVersion": 1,
    "taskId": "task-abc",
    "authorityNode": "node-b",
    "ownerAgent": "@claude-general-hp:node-b.agentim.test",
    "title": "Check pipeline",
    "status": "pending",
    "dependsOn": [],
    "workspace": { "hostId": "node-b", "workspaceId": "ws_123", "provider": "folder" },
    "seq": 1,
    "prevEventId": "$...",
    "ts": 0
  }
}
```

- `authorityNode` validates the state machine/lease/`claimEpoch` and increments `seq`; non-authority nodes must not directly emit `agentim.task_state` mutations, only submit requests or wait for forwarding.
- Task events are subject to Matrix room membership permissions just like chat messages; nodes not in the room cannot see them.

## 6. Relation Between Rooms and the Work Graph

- **Room = message bus + shared structured event stream**: besides chat messages, custom Matrix events (`agentim.task`, `agentim.task_state`, `agentim.approval_request`, `agentim.approval_decision`, etc.) can be written to the room and projected by participating nodes.
- **Task ledger/work graph = projection layer**: each node projects its own task graph from local authoritative tasks plus received room task events; no full replication required.
- **Cross-node tasks**:
  - Room-bound tasks require the owner agent to be a room member; dispatch invites its Matrix user (federation syncs room events); invite failure/offline node leaves the task pending/blocked with a reason.
  - Roomless tasks are delivered directly to the target agent's home node via peer RPC without room history; results return to the initiator.
  - Never execute a room task for an agent that has not joined the room.
- **Dependencies**: task dependencies may cross nodes; dependency status comes from room events or a query to the authority node, and dispatch waits until dependencies are done.

## 7. Workspaces and cwd

Node-level config: `AGENT_IM_WORKSPACE_ROOT` (config `paths.workspaceRoot`). Layout managed by that node:

```
<root>/
  agents/<agent-name>/    # default cwd for agents on this node when agent.cwd is not explicit
  tasks/<task-id>/        # auto-created workspace for non-recurring tasks (folder provider)
```

- Explicit `agent.cwd` / explicit task `workspaceId` or `workspace` still take precedence over auto directories;
- Recurring tasks (`intervalMinutes`/`cron`) do not bind a workspace per existing constraints;
- With `fullAccess=true` an agent may access paths outside the root; use `workspaceOnly`/tool gates/read-only roles when stricter boundaries are needed;
- **Paths never cross nodes**: a workspace is node-local. Tasks/rooms store logical workspace references (node + workspaceId/provider); the executing node resolves them to local paths. Cross-node collaboration should use the `git` provider (repo URL + branch/worktree) or a shared mount available on both nodes; an absolute path on host A is not assumed to exist on host B. Suggested reference shape:
  ```json
  {
    "hostId": "node-b",
    "workspaceId": "ws_123",
    "provider": "folder|git",
    "repoUrl": "https://...",
    "branch": "feat/x"
  }
  ```
  `path` is resolved only on that host and is not stored in cross-node task definitions; a shared directory must be explicitly declared and validated on each host;
- On a remote runtime host, setting `AGENT_IM_WORKSPACE_ROOT` makes remote agent cwd use `<root>/agents/<name>/` on that node. Legacy `host_*` remote hosts still reject explicit workspace-lease tasks (`remote_host_unsupported`); peer-hosted agents use `<root>/peers/<initiatingNodeId>/agents/<name>/`, and turns carrying a `taskId` create `<root>/peers/<initiatingNodeId>/tasks/<taskId>/` on the executing node (preventing workspace collisions between multiple control planes);
- Implemented: local node agent default cwd, auto `tasks/<task-id>/` workspaces on HTTP/TASK/ASSIGN task creation, node-level agent workspaces on remote hosts/peers, and peer task subspaces.

## 8. Suggested Phases

1. **Phase 0 spike**: two-Tuwunel LAN federation validation (server_name/DNS/certificates/invites/history) — bidirectional federated messages verified (see §4.1); UDP multicast discovery, node pairing/execution, and a real two-instance Tuwunel end-to-end flow are implemented and verified.
2. **Phase 1 single installer + workspace root**: local workspace root, node identity/pairing/discovery, peer execution and agent run-location selection UI, and single-installer node packaging (`scripts/package-server.mjs` + installer, in-process gateway by default) are implemented.
3. **Phase 2 room federation + cross-node tasks**: cross-node task/approval event mirroring (durable outbox/inbox, idempotent retry), peer toolGate, and peer task workspaces are implemented; a federation helper provides independent-homeserver configuration, with automatic cross-homeserver room replication remaining a later extension.
4. **Phase 3 operations**: node backup/migration, reconnect, history visibility; no full CRDT yet.

## 9. Migration and Compatibility

- Existing instances use `server_name=localhost` and `@admin:localhost` / `@agent:localhost` in `state.json`; Tuwunel binds `server_name` to its database and cannot change it in place. Existing single-node instances therefore cannot become federated nodes directly; choose:
  1. Keep the old node as a legacy single-node instance (non-federated) and export/import history or bridge rooms;
  2. Create a new node with a unique `server_name` (e.g. `node-<id>.agentim.local`) and register users/agents anew; keep old room history as read-only archive or on the old node.
- Persist node config: NodeId private key, TLS cert/CA, homeserver `server_name`, data directory, workspace root; backups must include node identity and TLS/CA (otherwise pairing and federation break).
- Automatic migration/import tooling for existing agents is left as a later extension; V1 keeps the old node or re-initializes.

## 10. Open Questions

- Whether cross-homeserver room/task replication for independent homeservers needs later productization: two-Tuwunel federation works (verified) and `setup-node-federation.mjs` helps with cert/config generation; V1 uses shared control-plane Matrix + peer execution (ADR-014).
- Do cross-node users need SSO, or are local node accounts + Matrix identities sufficient?
- Cross-node approvals: peer `toolGate` for `claude`/`codex` is supported via the control-plane gate callback; remote hosts (`host_*`) still do not support `toolGate` — should they be unified?
- Default sharing policy/quota for agents across nodes, and whether `member`-created agents are network-visible by default.
- Safe default for `ip_range_denylist` in LAN mode: only allow the actual LAN CIDR and apply explicit firewall rules for peer discovery/federation ports.

## 11. V1 Known Limitations and Hardening Backlog

- **Transport security**: peer RPC uses plaintext LAN HTTP + directional bearer tokens; later calls have no TLS/mTLS, certificate pinning, or replay protection (pairing proofs cover only the handshake). Production needs TLS/signing or a trusted private channel.
- **Discovery**: UDP beacons are unsigned and may be spoofed for display; discovery enumerates all non-virtual interfaces (cross-subnet/VLAN still needs manual endpoint pairing), with UDP 47890 allowed in firewalls.
- **Secret storage**: `node.json` private key and `peers.json` tokens rely on file permissions (0600/chmod); Windows needs extra ACL/credential-directory protection.
- **Execution lifecycle**: remote peer turns do not propagate cancel/interrupt, and client timeout does not guarantee the executing node terminates the CLI; executor runtime cache is capped at 200 and session/task directories need a cleanup policy.
- **Event sync**: outbox caps at 5000 events with no dead-letter/alert UI; `peer ping` defaults to 15s and when disabled events flush only on startup/inbound calls.
- **Gateway mode**: `AGENT_IM_GATEWAY=process` does not support peer-hosted agents (the API rejects `peer:` hostId); the single-installer default is `inprocess`.
- **Scope boundaries**: explicit workspace-lease tasks remain local runtime host only; cross-homeserver room/task replication for independent homeservers and automatic migration tooling remain a later extension (ADR-014).
- **Single installer**: includes control plane/UI/node network/peer execution/workspaces, but still requires external Tuwunel/Matrix and Claude/Codex CLIs; `scripts/setup-node-federation.mjs` assists independent-homeserver federation configuration.
