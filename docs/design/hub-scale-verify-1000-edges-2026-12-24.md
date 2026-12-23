# Hub control-plane real measurement at 1000 edges (2026-12-24)

- run: real hub process loopback, 1000 edges, 1 event/edge (1000 total events)
- elapsed: ~? (run completed; see report timestamp)
- push total: 110041.74 ms; pull total: 370990.79 ms
- latency: p50 87.43 ms / p95 149.95 ms / p99 168.78 ms / max 213.4 ms (samples 5000)
- memory RSS: 1218 MB; heapUsed: 928.1 MB; hub state: 3895914 bytes
- raw JSON: `docs/design/hub-scale-verify-1000-edges-2026-12-24.json`
- caveat: 1000 edges loopback hub, 1 event/edge; not full Tuwunel/Matrix room federation; 5000 remains modeled extrapolation.
