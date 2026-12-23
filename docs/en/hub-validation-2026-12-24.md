# Hub Benefit Validation & Design Conclusions (2026-12-24)

## Measured evidence

- Control plane (real hub process, loopback): 10/50/100/200/500/1000 edges. At 500 edges (2 events/edge): push ~35s / pull ~122s, p50 56.4ms / p99 112.2ms, RSS 693MB. At 1000 edges (1 event/edge): push ~110s / pull ~371s, p50 87.4ms / p95 150ms / p99 168.8ms, RSS 1218MB, state 3.9MB. Hub reduces per-edge connections N-1→1, requests N(N-1)→2N, edge ledger N²E→NE, but total payload remains O(N²) concentrated at the hub.
- S/F room prototype (real in-process HTTP, not full Tuwunel/Matrix federation): 10/50/100/200/500 edges. At 500 edges: S 532ms, 1 copy/message; F 56.8s, 500 copies/message, 250,000 fanout requests, 33.9MB edge bytes; S fails writes when hub is offline, F local writes continue.
- Real Tuwunel/Matrix federation micro-test (2 real homeservers, Windows+Ubuntu LAN): 20/20 delivered; local send p50 16ms; cross-host delivery including 50ms poll granularity p50 74ms / p95 177ms / max 232ms; same-homeserver local control p50 16ms.

Reports: `docs/design/hub-scale-verify-2026-12-23.md`, `docs/design/hub-room-mode-verify-2026-12-24.md`, `docs/design/hub-real-tuwunel-verify-2026-12-24.md`.

## Conclusions

1. ≤50 edges: mesh is simple and acceptable; forcing a hub adds a single point without clear benefit.
2. 50–500 edges: hub control plane gives clear connection/request/storage savings; 500 edges measured manageable; recommend hub control plane by default.
3. Room mode: S advantage grows sharply with scale (N× storage and avoiding O(N²) federation copies), 500 edges S 532ms vs F 56.8s; default S for large low-sensitivity rooms; F for sensitive/offline/autonomous rooms; mixed per-room is practical.
4. 1000–5000: 1000 edges measured real (push ~110s/pull ~371s, RSS 1218MB) but single hub still carries O(N²) aggregate payload/egress; 5000 remains modeled extrapolation; need multi-level hubs/shards/room scoping, not production SLA from model.
5. Real federation works at 2-host LAN scale with ~50–60ms median added latency; not yet a 1000/5000-host or failure-recovery validation.
6. Reliability boundary: evidence is sufficient for architecture direction and default-mode choice, not for claiming production 500–5000 full S/F; before default auto-adoption/migration, run real multi-host failure-recovery, backup/restore, S/F migration and auto-adoption acceptance.

## Design constraints

- Keep mesh for ≤50 edges; use hub control plane above that; large org rooms default S, sensitive/offline rooms choose F, mixed per room allowed.
- Do not treat single-level hub above 500 edges as final topology; design multi-level hub/sharding and cap per-hub room fanout.
- S requires hub shared-homeserver backup/HA; clearly surface write unavailability when hub is offline.
- F must account copies/fanout by homeserver count; warn/guide large rooms to S or scoped rooms.
- Keep auto-adoption/migration behind controlled/manual switch until real failure-recovery and migration acceptance passes.
