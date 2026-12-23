# Hub Room Message Mode Verification (minimal S/F prototype)

- generatedAt: 2026-12-23T14:28:47.123Z
- real measured up to: 500 edges; larger scales labeled modeled

| edges | kind | S total ms | S storage copies | S hub bytes | F total ms | F storage copies | F edge bytes | F requests | F/S storage |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | real | 39.85 | 10 | 1171 | 61.59 | 100 | 13381 | 100 | 10 |
| 50 | real | 58.56 | 50 | 5931 | 772.35 | 2500 | 336309 | 2500 | 50 |
| 100 | real | 82.51 | 100 | 11882 | 2520.53 | 10000 | 1346209 | 10000 | 100 |
| 200 | real | 157.29 | 200 | 23982 | 9263.94 | 40000 | 5407122 | 40000 | 200 |
| 500 | real | 531.83 | 500 | 60282 | 56767.33 | 250000 | 33876971 | 250000 | 500 |
| 1000 | modeled | 1063.66 | 1000 | 120564 | 227296.84 | 1000000 | 67753942 | 1000000 | 1000 |
| 5000 | modeled | 5318.3 | 5000 | 602820 | 5686971.6 | 25000000 | 338769710 | 25000000 | 5000 |

## Conclusion

- S: S stores one authoritative copy per message on the hub shared homeserver and serves all clients from the hub (2 HTTP ops/message per sender/receiver pair in this minimal model); latency grows linearly with hub request count and hub is a single point (offline send fails).
- F: F stores N copies per message (one per participant homeserver) and performs N(N-1) federated fanout HTTP requests for N senders; local writes keep working when the hub is offline, but edge storage/network/fanout grow as O(N²).
- Tradeoff: For large low-sensitivity orgs S reduces storage by N× and avoids per-edge fanout/Tuwunel processes, but centralizes CPU/disk/plaintext and depends on hub availability; F preserves edge autonomy/offline local writes but has N× storage and O(N²) federation fanout at full-room scale. Mixed S/F per group is the likely practical middle ground.
- Caveat: Minimal in-process HTTP room store model (not full Tuwunel/Matrix federation); scales above realMax are topology-extrapolated and labeled modeled. Use as directional evidence before building full S/F prototypes.
