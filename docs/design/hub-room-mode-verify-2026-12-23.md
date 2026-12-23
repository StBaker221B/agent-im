# Hub Room Message Mode Verification (minimal S/F prototype)

- generatedAt: 2026-12-23T12:22:08.716Z
- real measured up to: 200 edges; larger scales labeled modeled

| edges | kind | S total ms | S storage copies | S hub bytes | F total ms | F storage copies | F edge bytes | F requests | F/S storage |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | real | 38.42 | 10 | 1171 | 60.43 | 100 | 13373 | 100 | 10 |
| 50 | real | 57.83 | 50 | 5931 | 733.13 | 2500 | 336307 | 2500 | 50 |
| 100 | real | 73.2 | 100 | 11882 | 2480.24 | 10000 | 1346261 | 10000 | 100 |
| 200 | real | 153.23 | 200 | 23982 | 9268.91 | 40000 | 5407191 | 40000 | 200 |
| 500 | modeled | 383.08 | 500 | 59955 | 58105.35 | 250000 | 13517978 | 250000 | 500 |
| 1000 | modeled | 766.15 | 1000 | 119910 | 232654.3 | 1000000 | 27035955 | 1000000 | 1000 |
| 5000 | modeled | 3830.75 | 5000 | 599550 | 5821015.21 | 25000000 | 135179775 | 25000000 | 5000 |

## Conclusion

- S: S stores one authoritative copy per message on the hub shared homeserver and serves all clients from the hub (2 HTTP ops/message per sender/receiver pair in this minimal model); latency grows linearly with hub request count and hub is a single point (offline send fails).
- F: F stores N copies per message (one per participant homeserver) and performs N(N-1) federated fanout HTTP requests for N senders; local writes keep working when the hub is offline, but edge storage/network/fanout grow as O(N²).
- Tradeoff: For large low-sensitivity orgs S reduces storage by N× and avoids per-edge fanout/Tuwunel processes, but centralizes CPU/disk/plaintext and depends on hub availability; F preserves edge autonomy/offline local writes but has N× storage and O(N²) federation fanout at full-room scale. Mixed S/F per group is the likely practical middle ground.
- Caveat: Minimal in-process HTTP room store model (not full Tuwunel/Matrix federation); scales above realMax are topology-extrapolated and labeled modeled. Use as directional evidence before building full S/F prototypes.
