# Hub Scale Benefit Verification

- generatedAt: 2026-12-23T11:27:22.287Z
- events/edge: 10, real measured up to: 200 edges

## Real hub control-plane measurements

| edges | events | push ms | pull ms | p50/p95/p99 ms | RSS MB | hub state KB | source |
| ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |
| 10 | 10 | 231.59 | 658.55 | 16.64/23.96/26.48 | 101.1 | 145.1 | real |
| 50 | 10 | 1489.37 | 4597.02 | 22.55/33.88/39.93 | 185.7 | 726.7 | real |
| 100 | 10 | 4727.69 | 14746.36 | 33.99/66.51/73.93 | 264.8 | 1461.9 | real |
| 200 | 10 | 19646 | 56040.22 | 57.07/173.29/189.39 | 516.3 | 2965.4 | real |
| 500 | 10 | 49115 | 140100.55 | 66.94/203.26/222.14 | 826.1 | 7413.6 | modeled-from-largest-real |
| 1000 | 10 | 98230 | 280201.1 | 74.41/225.93/246.92 | 1342.4 | 14827.1 | modeled-from-largest-real |
| 5000 | 10 | 491150 | 1401005.5 | 91.74/278.57/304.45 | 5472.8 | 74135.7 | modeled-from-largest-real |

## Topology comparison (per sync cycle, N hosts, E events/host)

| edges | mesh requests | hub requests | mesh/hub requests | mesh edge conns | hub edge conns | mesh/hub storage copies | S room storage | F room storage | F/S storage |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 90 | 20 | 4.5 | 9 | 1 | 100 | 100 | 1000 | 10 |
| 50 | 2450 | 100 | 24.5 | 49 | 1 | 500 | 500 | 25000 | 50 |
| 100 | 9900 | 200 | 49.5 | 99 | 1 | 1000 | 1000 | 100000 | 100 |
| 200 | 39800 | 400 | 99.5 | 199 | 1 | 2000 | 2000 | 400000 | 200 |
| 500 | 249500 | 1000 | 249.5 | 499 | 1 | 5000 | 5000 | 2500000 | 500 |
| 1000 | 999000 | 2000 | 499.5 | 999 | 1 | 10000 | 10000 | 10000000 | 1000 |
| 5000 | 24995000 | 10000 | 2499.5 | 4999 | 1 | 50000 | 50000 | 250000000 | 5000 |

## Conclusion

- Control plane: Hub reduces per-edge sync connections from N-1 to 1, sync requests from N(N-1) to 2N and per-edge ledger storage from N*E to 1 copy; total delivered payload to all nodes stays O(N²) because every node still receives every event, so hub moves bandwidth/CPU to a central server and requires hub capacity/HA at large N.
- Small scale: At 10–50 nodes mesh is simple and avoids the extra hop; hub overhead is modest and already reduces edge connections/requests/storage.
- Large scale: At 500–5000 nodes mesh full sync becomes O(N²) requests/connections/storage per node; hub control plane is necessary, but a single hub still serves O(N²) payload/egress and becomes the bottleneck. At thousands of nodes use multi-level hubs/shards or scope-limited rooms.
- S vs F: S reduces edge storage/Tuwunel footprint by ~N²/N = N× vs F (one shared HS copy vs every participant homeserver storing a copy) and removes N local Tuwunel processes, at the cost of central hub storage/CPU/plaintext and hub-offline room dependency; F distributes storage/CPU and preserves local autonomy but costs N local Tuwunel instances and N× room storage. For large low-sensitivity orgs S is the lower-edge-cost default candidate; for small/high-sovereignty/offline branches F is preferable.
- Caveat: Real numbers are measured for hub control-plane only on loopback up to realUpTo edges; scales above are modeled topology extrapolation, not full-stack Tuwunel/Matrix room federation tests. Validate final S/F with real homeservers before fixing defaults.

## Supplemental real measurement at 500 edges

- Real hub control-plane (500 edges, 2 events/edge, 166s elapsed): push 35035.39ms, pull 122288.69ms, latency p50 56.37 / p95 98.55 / p99 112.15ms, RSS 693MB, hub state 2,565,364 bytes. Scales above 500 remain topology-extrapolated/modeled.
