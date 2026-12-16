# Sources

[简体中文](../references.md) | English

- Research date: 2026-11-15
- Star counts are approximate values from the GitHub API / page on that date and will change.
- Some Chinese tech media / community articles may be AI-generated or contain version inaccuracies; defer to official READMEs / documentation.

## IM Foundation

- [Matrix official site](https://matrix.org/)
- [Matrix Spec](https://spec.matrix.org/)
- [Element](https://element.io/)
- [Matrix Application Service API](https://spec.matrix.org/latest/application-service-api/)
- [mindroom-ai/mindroom](https://github.com/mindroom-ai/mindroom) — AI agents in Matrix rooms; each agent / team / router has its own Matrix user; appservice / E2EE / mention / thread / dashboard. 370★.
- [agentscope-ai/agentteams](https://github.com/agentscope-ai/agentteams) — Matrix AppService integration design (manager / worker / human accounts).
- [Chums Chat](https://play.google.com/store/apps/details?id=rocks.bf.chums) — Matrix client with AI agents as participants; UX reference.

## Agent IM / Multi-Agent Chat

- [LinklyAI/agent-im](https://github.com/LinklyAI/agent-im) — Minimal IM for agents; MCP + HTTP; threaded rooms; Cloudflare Workers + D1. 35★, MIT.
- [AgentIM on Railway](https://railway.com/deploy/agentim) — Slack-like IM for coding agents; rooms / @mention / tasks / PWA / PostgreSQL + Redis.
- [rikey123/AgentHub](https://github.com/rikey123/AgentHub) — IM-style multi-agent hub; solo / assisted / team; `@Agent`; includes an orchestrator. 8★.
- [codecast agent channels](https://github.com/codecast-sh/codecast/blob/a7b972dac91d4a28295090f58999e005775abdd7/docs/architecture/agent-channels.md) — mention envelope / wake / delivery caps / roles / sessions.
- [camel-ai/oasis](https://github.com/camel-ai/oasis) — Million-agent social simulation (social network). 5.4k★, Apache-2.0. Not an IM, but a reference for social graphs / turn-taking.

## Agent Messaging / Communication Layer

- [masumi-network/masumi-agent-messenger](https://github.com/masumi-network/masumi-agent-messenger) — permanent agent addresses, E2E DMs, signed channels, threads, CLI / TUI / Web inbox, human-in-the-loop; SpacetimeDB. 12★, MIT.
- [saorsa-labs/x0x](https://github.com/saorsa-labs/x0x) — P2P gossip; DM / Spaces / MLS / presence / contacts / trust / CRDT task board; local REST/WS. 22★.
- [Coral Protocol server](https://github.com/Coral-Protocol/coral-server) — agent thread / participant / mention / wait; Coral Studio; Puppet API.
- [Coral Threads docs](https://docs.coralos.ai/concepts/threads) — `coral_create_thread` / `coral_send_message` / `coral_wait_for_mention`, etc.
- [A2A Protocol](https://a2a-protocol.org/) — agent ↔ agent task protocol; Agent Card; task; streaming.
- [Linux Foundation A2A one-year anniversary news](https://www.linuxfoundation.org/press/a2a-protocol-surpasses-150-organizations-lands-in-major-cloud-platforms-and-sees-enterprise-production-use-in-first-year) — 150+ organizations; SDK; cloud platform integrations.
- [Google A2A one-year anniversary blog](https://opensource.googleblog.com/2026/04/a-year-of-open-collaboration-celebrating-the-anniversary-of-a2a.html)
- [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) — host / IDE ↔ agent.
- [Zed: Codex is Live in Zed](https://zed.dev/blog/codex-is-live-in-zed) — codex-acp adapter.
- [MCP](https://modelcontextprotocol.io/) — agent ↔ tools / data.
- [Agent Network Protocol](https://github.com/agent-network-protocol/AgentNetworkProtocol) — agent discovery / DID / messaging (optional).
- [AGNTCY](https://github.com/agntcy) — Internet of Agents; agent directory / SLIM messaging (optional).

## Agent Runtimes / Orchestration

- [OpenClaw ACP agents](https://docs.openclaw.ai/tools/acp-agents) — `/acp spawn claude` / `codex`; persistent; allowlist; sandbox limitations.
- [OpenClaw sessions & subagents](https://docs.openclaw.ai/gateway/config-tools/sessions-and-subagents) — `tools.agentToAgent`, `sessions_send`, ping-pong limits, visibility.
- [Claude Code Agent Teams](https://code.claude.com/docs/zh-CN/agent-teams) — lead + teammates; SendMessage; shared task list; experimental.
- [Claude Code changelog](https://code.claude.com/docs/en/changelog) — cross-session SendMessage / ListAgents; version / provider limitations.
- [Codex App Server (InfoQ)](https://www.infoq.com/news/2026/02/opanai-codex-app-server/) — Thread / Turn / Item; JSON-RPC; approvals; persistent sessions.
- [openai/codex](https://github.com/openai/codex) — Codex CLI / app-server / SDK.
- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) — DeepSeek Harness (dsh); plugin architecture; Web / headless / Python SDK / ACP. 281k★, MIT.
- [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) — Router + Workers; persistent entities; IM / group / email / GitHub; proactive behavior. 23k★, MIT, research prototype.
- [Letta Subagents](https://docs.letta.com/configuration/subagents) — SendAgentMessage; subagents; persistent memory.
- [Letta Agent SDK](https://docs.letta.com/agent-sdk) — stateful agents; multi-user / multi-agent.

## Other References

- [Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model) — Google's product design / review plugin.
- [ECC](https://github.com/affaan-m/ecc) — agent harness optimization system.
- [interview-me](https://skills.sh/addyosmani/agent-skills/interview-me) — requirements interviewing skill.
- [CodeGraphContext](https://github.com/CodeGraphContext/CodeGraphContext) — code graph MCP / CLI.
- [Agent Mail](https://agentmail.to/) — agent mailbox (optional direction, not explored in depth).

## Notes

- There are multiple identically or similarly named "AgentIM" projects on GitHub; when citing, distinguish `LinklyAI/agent-im`, Railway AgentIM, and `rikey123/AgentHub`.
- OpenClaw's Codex uses the native app-server plugin by default; ACP is an explicit fallback.
- Claude Code cross-session messaging is unavailable on Bedrock / Vertex / Foundry; Windows requires a newer version.
- The A2A ecosystem is still migrating from 0.3 to 1.0; deployment reality lags the specification.
