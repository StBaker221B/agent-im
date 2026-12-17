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

### Fixed

- Remote-host configuration, agent-created workspace and `AGENT_IM_ALLOWED_ORIGINS` Host validation issues.
- Peer runtime cache now invalidates on agent config/toolGate changes.
- CI triggers on pushes to `main`, pull_requests against any base branch, and manual dispatch, without duplicate push+PR runs; concurrency cancellation stops superseded runs.
- Agent replies apply all line-leading action markers instead of truncating after 5 markers.
- CliAdapter now forwards the configured profile name, and remote/peer runtime configs carry DSH/Hermes profile names.
