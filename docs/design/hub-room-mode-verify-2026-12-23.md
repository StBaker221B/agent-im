# Hub Room Message Mode Verification (minimal S/F prototype)

- generatedAt: 2026-12-23T11:49:55.111Z
- real measured up to: 100 edges; larger scales labeled modeled

| edges | kind | S total ms | S storage copies | S hub bytes | F total ms | F storage copies | F edge bytes | F requests | F/S storage |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | real | 38.01 | 10 | 1171 | 57.86 | 100 | 13375 | 100 | 10 |
| 50 | real | 56.06 | 50 | 5931 | 804.82 | 2500 | 336332 | 2500 | 50 |
| 100 | real | 80 | 100 | 11882 | 2751.59 | 10000 | 1346310 | 10000 | 100 |
| 200 | modeled | 160 | 200 | 23764 | 11061.95 | 40000 | 2692620 | 40000 | 200 |
| 500 | modeled | 400 | 500 | 59410 | 69345.63 | 250000 | 6731550 | 250000 | 500 |
| 1000 | modeled | 800 | 1000 | 118820 | 277660.45 | 1000000 | 13463100 | 1000000 | 1000 |
| 5000 | modeled | 4000 | 5000 | 594100 | 6947069.9 | 25000000 | 67315500 | 25000000 | 5000 |

## Conclusion

- S: S stores one authoritative copy per message on the hub shared homeserver and serves all clients from the hub (2 HTTP ops/message per sender/receiver pair in this minimal model); latency grows linearly with hub request count and hub is a single point (offline send fails).
- F: F stores N copies per message (one per participant homeserver) and performs N(N-1) federated fanout HTTP requests for N senders; local writes keep working when the hub is offline, but edge storage/network/fanout grow as O(N²).
- Tradeoff: For large low-sensitivity orgs S reduces storage by N× and avoids per-edge fanout/Tuwunel processes, but centralizes CPU/disk/plaintext and depends on hub availability; F preserves edge autonomy/offline local writes but has N× storage and O(N²) federation fanout at full-room scale. Mixed S/F per group is the likely practical middle ground.
- Caveat: Minimal in-process HTTP room store model (not full Tuwunel/Matrix federation); scales above realMax are topology-extrapolated and labeled modeled. Use as directional evidence before building full S/F prototypes.
