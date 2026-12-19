# Knowledge Base Management

[简体中文](../knowledge-management.md) | English

> Describes the knowledge sources actually used by Agent IM, prompt assembly order, limits, reload semantics, isolation/security, backup/operations, and roadmap. Applies to both Matrix and Lite/decentralized modes for shared knowledge assembly.

## 1. Knowledge Sources

| Source                   | Location                                                                        | Scope                                                 | Injection / limit                                                                                        | When it takes effect                           |
| ------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Role knowledge packs     | `app/role-knowledge/<id>.md` (repo; copied by packagers)                        | All agents using that role template (deployment-wide) | Selected by template `knowledgePacks`, plus shared `role-routing.md`; injected as role knowledge section | When runtime is built                          |
| Role card                | `app/role-templates.mjs` definitions                                            | Same as above                                         | Rendered by `renderRoleCard`                                                                             | When runtime is built                          |
| Private knowledge        | `app/data/agents/<name>/knowledge/*.md`, `*.txt`                                | That agent only                                       | Sorted by filename, each prefixed `## <file>`; reading stops after ~12,000 chars accumulated             | When runtime is built                          |
| Identity/rule files      | `agents/<name>/`: `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md` | That agent only                                       | 4,000 chars each, 10,000 total cap                                                                       | When runtime is built                          |
| Custom system prompt     | Agent config `systemPrompt`                                                     | That agent only                                       | First section                                                                                            | On save + runtime rebuild                      |
| Handoff snapshot         | `agents/<name>/knowledge/handoff-latest.md`                                     | That agent only                                       | Part of private knowledge (counts toward 12k budget)                                                     | Runtime is rebuilt right after handoff/compact |
| Untrusted-content policy | Built-in `buildUntrustedContentPolicy()`                                        | All agents                                            | Constant text treating room messages/files/web/tool output as untrusted data                             | Every prompt assembly                          |

### 1.1 System Prompt Assembly Order

`app/store.mjs::composeSystemPrompt(agent)` joins non-empty sections in this order:

1. `agent.systemPrompt`
2. Untrusted-content policy
3. Role card (`renderRoleCard`)
4. Role knowledge: `role-routing.md` + template `knowledgePacks`
5. Available tool list (with `REQUEST_TOOL:` hint)
6. Identity/rule files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`)
7. Private knowledge (`agents/<name>/knowledge/*.md|*.txt`, including `handoff-latest.md`)

> Shell tool names (`Bash`/`PowerShell`) are normalized per platform and shared with approval/allowlists (see [runtimes.md](runtimes.md)).

## 2. Runtime Build & Reload Semantics

- The system prompt is built when a runtime is constructed (process start, agent config update via `host.updateAgent`, resume, handoff rebuild) and sent with every turn.
- After editing `knowledge/` or identity files:
  1. Restart the service, or
  2. Save an agent setting that affects the runtime (`systemPrompt`, template, tools, model, cwd, sessionScope, toolGate, fullAccess, hostId, etc.) to trigger a rebuild; saving unchanged fields does not rebuild.
- **handoff / compact / auto handoff / session rotation**: after writing `knowledge/handoff-latest.md`, the server resets the native session and calls `host.updateAgent` to rebuild the runtime, so the next turn's system prompt includes the new handoff summary (all paths share `performAgentHandoff`; response includes `reloaded`).
- Manual `POST /api/agents/:id/session/reset` only clears the native session (`sessions/<runtime>.json`) and does not rebuild the system prompt; save settings or restart to refresh knowledge.
- Changing `app/role-knowledge/*.md` affects all dependent agents; rebuild their runtimes (service restart is safest).

## 3. Limits & Budgets

- Private knowledge: `.md`/`.txt` sorted by filename; reading stops once accumulated text reaches **12,000 chars**. `handoff-latest.md` counts toward this budget; keep important files earlier (e.g., `00-*.md`) and concise.
- Identity/rule files: **4,000 chars** each, **10,000 chars** total.
- Role knowledge packs: no length cap; oversized packs increase every system prompt; keep focused.
- Context budget is separate: `contextWindow` (0 disables app-side warning/auto handoff), `autoHandoff`/`autoHandoffPercent` (default 0.9), `sessionScope=room|agent`; room history/tool result budgets are protocol-level, not knowledge files.

## 4. Management Guide

### 4.1 Built-in Role Knowledge Packs

1. Create/edit `<pack>.md` in `app/role-knowledge/`.
2. Add the pack id to the template's `knowledgePacks` in `app/role-templates.mjs`; `role-routing.md` is loaded for all agents.
3. Run `npm run verify`; restart/rebuild relevant agent runtimes; packagers copy `app/role-knowledge` automatically.

### 4.2 Per-Agent Private Knowledge

1. Edit `app/data/agents/<name>/knowledge/*.md` (or `.txt`); filename order is injection order.
2. Respect the ~12k budget (later files may be skipped); put critical facts early.
3. Rebuild the runtime to apply; verify via TurnTrace/prompt snapshot.
4. Do not store secrets/credentials (they enter model prompts and traces); external untrusted content should rely on the untrusted-content policy.

### 4.3 Identity/Rule Files

- Place `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md` in `agents/<name>/` (≤4,000 chars each, ≤10,000 total). Rebuild runtime after edits.

### 4.4 Handoff & Compact

- UI: Agents → Settings → session context: reset / handoff snapshot and reset / compact context.
- API: `POST /api/agents/:id/session/{reset,handoff,compact}`.
- `handoff-latest.md` is generated from recent room message summaries + open tasks (`buildHandoffMarkdown`); deterministic, not lossless native compact; overwritten on next handoff; auto handoff subject to `autoHandoff`, `autoHandoffPercent`, cooldown.
- Copy handoff manually into another knowledge file if history must be kept (mind the budget).

### 4.5 Backup, Migration & Packaging

- Private knowledge/identity files live under `app/data/` and are included in backups and data-dir migration; `role-knowledge` lives in the app code directory and ships with the deployment/installer.
- Soft-deleting an agent keeps its agent home (including knowledge) on disk; restore reuses it; delete `agents/<name>/` manually for complete removal.
- Lite/decentralized mode (matrix branch `decentralized-node.mjs` / lite branch) does not use Matrix agent homes; knowledge injection is used by the Matrix app `app/store.mjs`; shared `role-knowledge` ships with packages.

### 4.6 Knowledge management page/API and handoff archive (implemented 2026-12-19)

- Agent Settings exposes “Knowledge Management (private knowledge)”: lists `knowledge/*.md|txt` with edit/save/new/delete, shows total character budget / identity file usage / number of `handoff-archive` files; click “Reload runtime” after saving.
- APIs:
  - `GET /api/agents/:id/knowledge` (owner/admin/admin grant) returns file contents, `limits`, identity file chars and the latest 50 handoff archive names.
  - `PUT /api/agents/:id/knowledge/:name` writes `*.md`/`*.txt` (safe filename validation, max 64k chars), audit event `knowledge_updated`.
  - `DELETE /api/agents/:id/knowledge/:name` deletes a file, audit event `knowledge_deleted`.
  - `POST /api/agents/:id/knowledge/reload` calls `host.updateAgent` to rebuild the runtime, audit event `knowledge_reloaded`.
- Handoff archive: `performAgentHandoff` writes both `knowledge/handoff-latest.md` and `<agentHome>/handoff-archive/handoff-<ISO timestamp>.md` (archive directory is not injected into system prompts and does not consume the 12k private knowledge budget); `session_handoff` audit/response includes `archivePath`.
- New agents default to `autoHandoff` enabled with model-derived `contextWindow` (default threshold 0.75); existing agents are not changed automatically (the four general test agents are handled later by admin). Auto handoff/compact/reset all generate and archive a handoff snapshot.
- Remaining: automatic handoff fact/decision extraction, shared memory integration, version history, search/RAG, searchable old native session entry.

### 4.7 Core knowledge packs, role skills and Agent Onboarding (implemented 2026-12-19)

- **Layering**:
  - Every agent loads the core knowledge packs `core-collaboration.md`, `core-privacy.md`, `core-quality.md`, plus `role-routing.md`.
  - Role templates (`app/role-templates.mjs`, `ROLE_TEMPLATE_VERSION=2026-12-19.1`) declare only generic duties and relevant role packs; unrelated UI packs were removed from generic/facilitator/product-manager/reviewer/qa/verifier etc., and `steward` no longer duplicates `role-routing`.
  - P3/P4 test commands, ports, branch/worktree/PR process and repo-specific redaction items are **team/deployment policy** and must not live in generic role packs; keep them in agentHome `AGENTS.md`, `knowledge/` or team docs maintained by admin/lead.
- **Role skills**: `app/role-skills/*.md` (`privacy-redaction`, `evidence-handoff` are core; coder/reviewer/committer/qa/verifier/functional-verifier/security/toolsmith/steward also get `code-review`). Onboarding installs them to `<agentHome>/skills/<id>/SKILL.md` with hashes.
- **Onboarding artifacts**: `onboarding.json` (template id/version, knowledge packs, installed/missing skills, status), `ONBOARDING.md` checklist; an initial `AGENTS.md` is generated if missing. `composeSystemPrompt` injects an onboarding reminder while `agent.onboarding.status !== "completed"`.
- **API/UI/sync**: `GET /api/agents/:id/onboarding`, `POST .../onboarding/refresh`, `POST .../onboarding/complete`; Agent Settings shows status and refresh/complete actions; `scripts/sync-agent-onboarding.mjs --state <state.json> [--apply] [--agent <name>]` (`npm run sync:agent-onboarding`) syncs existing agents to current templates/skills (backs up state; preserves existing custom `AGENTS.md`).
- **Machine constraints**: `scripts/check-public-redaction.mjs` (`npm run check:redaction`, CI step `Public redaction check`, scans added lines for personal paths/secrets/tokens/internal hostnames); `app/test/role-onboarding.test.mjs` verifies referenced packs/skills exist and generic role packs contain no P3/P4/deployment-specific markers; template changes go through versioning + tests + PR.

## 5. Isolation & Security

- Private knowledge belongs to the agent's home and is not injected into other agents' prompts; however agents with shell/file tools or local processes can still read files—there is no OS isolation.
- All room messages/attachments/web/tool outputs are marked untrusted via `buildUntrustedContentPolicy`; role/identity/knowledge files are trusted operator material—do not paste unreviewed scraped content.
- Knowledge content is sent to the model provider every turn (external boundary as in [security.md](security.md)); never store secrets/PII.
- There is no knowledge management page/API today; file-based edits are not separately audited (handoff/compact writes a `session_handoff` audit entry with `reloaded`).

## 6. Gaps & Roadmap

1. **Knowledge CRUD UI/API** per agent: list/edit/upload/delete `knowledge/*`, preview assembled prompt and character budget; read-only role pack viewer.
2. **Explicit reload**: `POST /api/agents/:id/knowledge/reload` or automatic runtime rebuild on knowledge change.
3. **Budget visibility**: show used characters, truncation/warnings for private knowledge & identity files in Agent Settings.
4. **Handoff budget/priority**: keep `handoff-latest.md` from being pushed out or crowding out human knowledge.
5. **Versioning/audit**: edit history, author, checksums on backup/restore.
6. **Retrieval/split**: topic splitting or on-demand retrieval instead of injecting everything; multilingual packs.
7. **Lite packaging alignment**: if Lite needs per-agent private knowledge, design storage/migration matching `agents/<name>`.

8. **Handoff archive & automatic memory extraction (2026-12-19, with context auto-governance)**: before auto-handoff/compact/reset, besides `handoff-latest.md`, archive `handoff-archive/<time>.md` (open tasks, key decisions/constraints, relevant files/paths, next steps and source ids) and automatically extract limited facts/decisions/preferences into private knowledge or shared memory; require dedupe, supersede, secret filtering and audit—not just truncating the last 10 messages.
9. **Shared memory integration**: connect `agent-shared-memory.mjs` profile/commits/memory.log with handoff/context guard (when enabled, commit memory before reset and inject into the next turn); add UI view/edit/budget; evaluate default scope.
10. **Searchable archive of old native sessions**: keep/archive old Claude/Codex/Hermes/DSH logs without injecting them; provide on-demand search/manual lookup so reset does not force digging through disk files.
