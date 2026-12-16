# Agent IM Engine

English | [简体中文](README.zh-CN.md)

`engine/` is the runtime engine library for Agent IM: pure Node ESM with no third-party dependencies. `app/` references it via `../engine/src/*.mjs`. It contains the protocol engine, Matrix transport, gateway, reply marker parsing, runtime adapters, and foundational modules such as atomic writes/audit.

- [Protocol](../docs/en/protocol.md) · [Architecture](../docs/en/architecture.md) · [Runtimes](../docs/en/runtimes.md)

## Modules

| File | Responsibility |
|---|---|
| `src/scheduler.mjs` | Protocol engine: delivery/wake-up, floor, quiescence, consensus, `human_all`, agent chain limits |
| `src/gateway.mjs` | Matrix ↔ Engine ↔ runtime bridge; turn lifecycle, task markers, approval/progress events |
| `src/matrix-transport.mjs` | Matrix client-server API: sync, send, m.mentions, m.thread, txn id |
| `src/reply.mjs` | Reply marker parsing (`PASS`/`ACK`/`DONE`/`TASK`/`ASSIGN`/`ASK_HUMAN`/`DECISION`, etc.) |
| `src/claude-adapter.mjs` | Claude Code CLI runtime; stream-json parsing, session persistence, streaming text/tool events |
| `src/cli-adapter.mjs` + `src/cli-runtimes.mjs` | Generic CLI runtime (Codex / Hermes / OpenClaw / DSH) profiles, command parsing, and output parsing |
| `src/script-peer.mjs` | Deterministic test participant (`script` runtime) |
| `src/atomic-write.mjs` / `src/audit.mjs` | Atomic file writes, audit log |
| `src/config.mjs` | Centralized config loading (JSON config file + environment variables, see [Deployment documentation](../docs/en/deployment.md)) |
| `src/node-discovery.mjs` | LAN node discovery spike: UDP multicast beacon encode/decode + peer TTL tracking (not wired into the control plane yet; see node network design draft) |

## Tests

```bash
npm test        # or from the repo root: npm --prefix engine test
```

Tests use Node's built-in test runner; `engine/test/helpers/` provides `FakeBus`, `MockRuntime`, and test supervisor wiring.
