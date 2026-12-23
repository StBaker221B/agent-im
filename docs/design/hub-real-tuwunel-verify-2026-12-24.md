# Hub / Matrix real Tuwunel federation micro-verification (2026-12-24)

- environment: real Tuwunel homeservers on Windows local host (`wdpc00066.agentim.lan`) and Ubuntu host (`ubuntu-server.agentim.lan`), already federated in test-org.
- method: send 20 Matrix room messages via local Agent IM API as jack into a cross-host group containing remote human `@ubuntu:ubuntu-server.agentim.lan`; a poller on Ubuntu logs arrival via its Agent IM API every 50ms; clocks aligned by SSH PING/PONG (~1015ms offset).
- result: **20/20 delivered**.
  - local send latency: p50 16ms, p95 35ms, max 36ms.
  - remote end-to-end delivery (includes 50ms poll granularity): p50 74ms, p95 177ms, max 232ms, avg 90ms.
  - local same-homeserver control send: p50 16ms, p95 23ms.
- interpretation: real Tuwunel/Matrix federation adds roughly 50–60ms median delivery overhead over local shared-homeserver writes in this LAN/2-host setup; this confirms the F-path cost direction (each remote homeserver needs its copy/fanout) and that S-style shared-homeserver path is the lowest-latency storage path, but **does not** replace a full 500–5000 host or failure-recovery experiment.
- caveats: only 2 homeservers; S measured as local loopback control; no hub outage/auto-adoption test.

- **Offline remote host local-write probe**: a group containing offline remote host member `@yc-test:wdpc00061.agentim.lan` accepted 5 local messages in 16–17ms each; local writes continue (federation delivery to offline host not verified). Supports F-mode local autonomy/queueing behavior.
