# Agent IM Documentation Index

[简体中文](../README.md) | English

Public documentation for users, operators, and contributors. **Every change/fix/requirement update/review remediation must be recorded per the Documentation & Record-Keeping Rules in [development.md](development.md) (issue-log/requirements/decisions and related docs, bilingual).** Chinese versions live in `docs/` (see [中文索引](../README.md)). Suggested reading order: requirements & versions → architecture/protocol/runtimes → deployment/operations/troubleshooting.

## Requirements & Traceability

| Document                           | Contents                                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [requirements.md](requirements.md) | **Current requirements baseline**: goals/principles, deployment modes, roles/permissions, functional & non-functional requirements, verification baseline, known boundaries & roadmap |
| [issue-log.md](issue-log.md)       | **Issue & fix log**: federation/IM/runtime ToolGate/tasks/ops/packaging issues with root causes, fixes, verification, maintenance lessons                                             |
| [decisions.md](decisions.md)       | Architecture Decision Records (ADRs)                                                                                                                                                  |
| [glossary.md](glossary.md)         | Glossary (agent home, floor/bus, handoff, peer, guest, org…)                                                                                                                          |
| [references.md](references.md)     | External research and links                                                                                                                                                           |

## Core Design

| Document                                           | Contents                                                                                                                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [architecture.md](architecture.md)                 | Components/process model, code layout, data model, message/agent flows, scheduling, long-running operation, multi-tenancy, workbench, security posture, runtime modes & lifecycle |
| [protocol.md](protocol.md)                         | Message envelope, delivery/wake-up, floor/bus, reply markers, task protocol, watchdog                                                                                             |
| [runtimes.md](runtimes.md)                         | Runtime adapters (Claude/Codex/Hermes/OpenClaw/DSH/script), configuration, capability matrix, ToolGate approvals, session lifecycle                                               |
| [security.md](security.md)                         | Threat model, auth/tenant/visibility, org/guest/peer permissions, tool & execution safety, privacy/retention, explicit non-goals                                                  |
| [workbench.md](workbench.md)                       | Workbench: work graph, task lifecycle, workspaces/leases, artifacts/acceptance/verification                                                                                       |
| [roles-and-teams.md](roles-and-teams.md)           | 21 role templates, knowledge packs, tool modes, 5 team templates                                                                                                                  |
| [knowledge-management.md](knowledge-management.md) | **Knowledge base management**: role packs, private knowledge, identity/rule files, handoff snapshot, assembly order, budgets, reload, backup & roadmap                            |
| [agent-concurrency-design.md](agent-concurrency-design.md) | **Cross-conversation parallel execution + shared memory for one Agent**: lanes, concurrency, memory, lifecycle, migration, and tests (v0.4 design gate passed) |
| [p0-impl-notes.md](../p0-impl-notes.md)            | **Read-only P0 implementation research** (Chinese): current code contract, file/function changes, slot/session lifecycle, risks, and migration |
| [agent-concurrency-review-checklist.md](../agent-concurrency-review-checklist.md) | **Bilingual v0.4 review gate**: M1–M8 blockers, S01–S10 scenarios, evidence mapping, and pass verdict |
| [agent-concurrency-impl-plan.md](../agent-concurrency-impl-plan.md) | **v0.4 implementation split** (Chinese + English summary): P0–P4 tasks, owners, dependencies, acceptance, feature gates, rollback, and restart relations |
| [app-packaging-design.md](app-packaging-design.md) | **Desktop App packaging readiness**: single-node install, local discovery, authentication, native capabilities, update security, and Web coexistence |

## Deployment, Network & Versions

| Document                                                       | Contents                                                                                                                                                                                                         |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [matrix-vs-lite.md](matrix-vs-lite.md)                         | **Matrix mode vs Lite (decentralized) mode**: capability matrix, launch/packaging, data differences, selection & branch maintenance                                                                              |
| [deployment.md](deployment.md)                                 | Deployment & ops: Matrix/Tuwunel, init, env vars, auth/secrets, backup/restore, audit, troubleshooting, remote runtime hosts, LAN node network, Matrix LAN federation, Lite/standalone, packaging, notifications |
| [node-network-design.md](node-network-design.md)               | Node network design: single-installer nodes, discovery/pairing, peer execution, event mirroring, node workspace root                                                                                             |
| [decentralized-org-design.md](decentralized-org-design.md)     | Decentralized org network design: org ledger, members/multi-sig, room/task DAGs, guests, backup/restore, Matrix mapping                                                                                          |
| [matrix-federation-research.md](matrix-federation-research.md) | Matrix/Tuwunel research and milestones (M1–M4 status)                                                                                                                                                            |

## API & Development

| Document                             | Contents                                                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| [api-reference.md](api-reference.md) | HTTP API, auth, permissions, general limits, recent corrected/added endpoints                              |
| [development.md](development.md)     | Repository layout, commands, test strategy, CI, conventions, debugging, extension points, docs maintenance |
