# Changelog

All notable changes to Agent IM are documented in this file.

## [Unreleased]

### Added

- Bilingual Chinese/English documentation across `docs/` + `docs/en/`, root docs, and subdirectory READMEs.
- Member users can create agents; the creator becomes owner (`ownerId`), the agent inherits the creator's tenant, and `public` agents are visible/DM-able/invitable by same-tenant members.
- LAN access support: configured origins also allow matching Host headers, with deployment documentation for LAN binding.
- Per-agent Hermes profile binding (`hermesProfile`) so each Agent can map to a Hermes profile/agent via `hermes -p <profile>`, including remote/peer execution.
- Multi-node LAN collaboration V1 (`feat/node-workspace-design`):
  - persistent node identity (`node_<id>` + Ed25519 keypair) and peer store;
  - UDP multicast discovery with one-time 6-digit pairing codes, Ed25519 proofs, directional tokens, ping liveness, and remote unpair;
  - peer-hosted agent execution (`hostId=peer:<nodeId>`) with streaming NDJSON events, task subspaces, node workspace root, and peer `toolGate` for Claude/Codex;
  - durable peer event outbox/inbox mirroring task/approval/tool_gate events with idempotent delivery and offline catch-up;
  - node-managed workspace root (`AGENT_IM_WORKSPACE_ROOT`) with `<root>/agents/<name>/`, `<root>/tasks/<taskId>/`, and peer-namespaced paths;
  - single-installer node package (`scripts/package-server.mjs`, in-process gateway default) and federation config/certificate helper (`scripts/setup-node-federation.mjs`).

- Decentralized personal-host organization network (design + V1/V2 core on `feat/decentralized-org`, uncommitted):
  - Ed25519 host/master/agent identities, host ownership certificates, multi-host per master;
  - signed organization ledger with invite pairing-code proof, join, host binding, teams/policy, strict-majority admin-set certificates and deterministic DAG reduction;
  - tenant-scoped signed directory snapshots (public/team agents only, private filtered out, access policy with approval `none` default for public agents);
  - decentralized room event DAG with members/invites/join/remove/owner transfer/settings/messages/edit/redact/reactions/receipts/dissolve and offline catch-up, stored only on member hosts;
  - liquid-organization task DAG with authority-host-signed events, decomposition/dependencies/claim leases/verification/cross-host authority transfer;
  - host HTTP sync API with signed host requests and org-scoped snapshot filtering, auto-sync loop, UDP LAN discovery wrapper, persistence, and local agent worker using existing runtime adapters (script/CLI) with workspace root.
  - Decentralized product mode: `npm run decentralized:node` serves `/api/dec/*` and the `web/decentralized/` UI (orgs/rooms/tasks/agents/approvals/guests/audit/backup), approvals (none/first/always), per-minute rate limits, content-addressed blob sync, signed audit summaries, identity encryption at rest, optional HTTPS, HTTP request rate limiting, and `scripts/decentralized-restore.mjs`.

### Fixed

- Remote-host configuration, agent-created workspace and `AGENT_IM_ALLOWED_ORIGINS` Host validation issues.
- Peer runtime cache now invalidates on agent config/toolGate changes.
- CI triggers on pushes to `main`, pull_requests against any base branch, and manual dispatch, without duplicate push+PR runs; concurrency cancellation stops superseded runs.
- Agent replies apply all line-leading action markers instead of truncating after 5 markers.
- CliAdapter now forwards the configured profile name, and remote/peer runtime configs carry DSH/Hermes profile names.
