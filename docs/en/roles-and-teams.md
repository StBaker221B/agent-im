# Role Templates, Knowledge Packs & Team Templates

[简体中文](../roles-and-teams.md) | English

When an agent is created, a role template is selected; the template determines the role card in the system prompt (responsibilities, boundaries, decision authority, communication style) and the recommended tool set, and can supplement the methodology through knowledge packs.

## 1. Built-in Role Templates (21)

Defined in `app/role-templates.mjs`; knowledge packs live in `app/role-knowledge/*.md`:

- General/Coordination: `generic`, `facilitator`
- Software & Product: `product-manager`, `business-analyst`, `architect`, `coder`, `reviewer`, `qa`, `security`, `tech-writer`, `committer`, `doc-keeper`
- Delivery & Verification: `project-lead`, `functional-verifier`, `verifier`
- Research & Insight: `researcher`, `insight-scout` (plus an `insight-frameworks.md` knowledge pack)
- Operations & Governance: `operations`, `ops`, `steward`, `toolsmith`

Each template includes: name/role/mission, responsibilities and authority boundaries, decision authority, communication style, recommended tool list (`tools.allow`), read-only tendency (`readOnly`, e.g. reviewer/verifier/committer), and the corresponding knowledge pack.

## 2. Role Knowledge Packs

`app/role-knowledge/<id>.md` files are markdown methodology/checklists injected via template `knowledgePacks`; `role-routing.md` is shared by all agents. Files in an agent's own `app/data/agents/<name>/knowledge/` (`.md`/`.txt`, sorted by filename, ~12,000-char budget) and identity files (`AGENTS.md`/`SOUL.md`/`IDENTITY.md`/`USER.md`/`MEMORY.md`, 4,000 chars each / 10,000 total) are also injected when the runtime's system prompt is built; the handoff snapshot `handoff-latest.md` is part of private knowledge.

> See [knowledge-management.md](knowledge-management.md) for sources, assembly order, reload/rebuild semantics, backup and roadmap. Editing knowledge files requires rebuilding the runtime (restart or save runtime-affecting agent settings; handoff/compact rebuild automatically).

## 3. Tool Modes and Permissions

- `toolsMode`: `template` (recommended by role), `full` (retained for compatibility), `off` (explicitly disables tools, hard deny).
- `fullAccess` (default true): when enabled, skips role read-only restrictions and tool gating; Claude gets all tools, and Codex/DSH get `danger-full-access`. When disabled, access is tightened to read-only according to role/lease.
- Tool approval: `REQUEST_TOOL:` marker / approval state machine / PreToolUse hooks in Claude and Codex (see [runtimes.md](runtimes.md) and [security.md](security.md)).
- The tool allowlist is merged in `app/tool-policy.mjs`: role recommendations + per-tool persistent grants (`approvedTools` / grants).

## 4. Team Templates (5)

Defined in `app/team-templates.mjs`; `POST /api/team-templates/:id/create` creates a set of role agents and a room in one call:

| id               | Name                  | Roles                                                                                                             |
| ---------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `software-squad` | Software Squad        | product-manager, business-analyst, architect, coder, reviewer, qa                                                 |
| `review-squad`   | Solution Review Squad | architect, reviewer, security                                                                                     |
| `research-squad` | Research Squad        | researcher, tech-writer                                                                                           |
| `idea-squad`     | Direction Squad       | insight-scout, project-lead, doc-keeper                                                                           |
| `delivery-squad` | Delivery Squad        | project-lead, coder, verifier, committer, doc-keeper (shared team workspace: `app/data/teams/<prefix>/workspace`) |

> For template details, `app/team-templates.mjs` is authoritative; creation registers Matrix users, creates agents, creates the room, and invites them.

## 5. Intake Advisor and Triage

- `POST /api/intake`: has the `@intake` intake advisor restate goals/constraints in conversation, recommend single/pair/squad, and output cost, risk, and minimal verification; does not create a team automatically.
- Rule-based triage (`app/role-templates.mjs`/gateway): before creating a full turn, skips ambient messages based on cooldown, hourly caps, etc., and writes a `triage_skip` audit entry.
- `dailyBudgetUsd` (0 = unlimited): when over budget, the turn is skipped up front and `budget_skip` is written.
- Each agent can be configured with `model`, `dailyBudgetUsd`, `contextWindow`, `autoHandoff`, `autoHandoffPercent`, `sessionScope`, `wakePolicy`, `visibility`, `allowPeerDm`, etc.

## 6. Local Tenant vs Federated Organization (concepts, permissions, multi-org membership)

| Concept               | Data / ID                                   | Scope                                                                                        | Roles                                                                                                       |
| --------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Local Tenant          | `tenantId` (default `default`)              | Account/agent/room isolation on one host                                                     | Local `admin` (shown as tenant admin) / `member`; one user belongs to one tenant                            |
| Federated Org Network | `orgId` (e.g. `lan-org`), signed org ledger | Cross-host directory/contacts, Matrix federation trust, guest scope, cross-host agents/tasks | Federated-org admins (`admins`, multi-admin requires co-sign) / org members; ordinary members are read-only |

- **Is my org `default` or `lan-org`?** Different layers: `default` is the local tenant; `lan-org` is a federated organization joined by this host. Tenant info lives in Settings → Local Tenant; federated orgs live on the dedicated Org Network page.
- **Multiple orgs**: one account belongs to one local tenant, but **a host can join multiple federated orgs**, so its users can appear in several orgs' directories/collaboration scopes; guests are authorized per host with scope/expiry.
- **Who can change identities**: local tenant user roles can only be changed by local `admin` (`PATCH /api/users/:id` returns 403 for members); federated-org admin/member roles can only be changed by federated-org admins (`POST /api/dec/orgs/:id/admins`, co-signed across hosts when multiple admins); ordinary members cannot change anyone's identity.

- **Origin of the tenant concept**: Matrix-mode V1 modeled “organization” directly as a deployment-level tenant (`state.tenants`: `id`/`name`/`kind`/`registrationPolicy`; accounts carry `tenantId`; users/agents/rooms/audit/contacts filter by `tenantId`), with the intent that one deployment could serve and isolate multiple companies/organizations (like a centralized communication service giving each company its own domain); the early decentralized design also called a company organization a tenant. After the cross-host signed org ledger (Org Network) was introduced, both layers being called “organization” caused confusion, hence the split into local tenant vs federated org. There is no full multi-tenant hub provisioning/management yet; in practice it is usually one tenant per deployment.
- **Is the local tenant useful today or legacy?** In a single-host, single-tenant deployment `default` is barely visible day-to-day; it serves as the **local data isolation key and permission boundary**: users/agents/rooms/tasks/audit are filtered by `tenantId`, cross-tenant access returns 403/404, admin lists are tenant-scoped, and role/privacy/team visibility checks depend on it. There is no full multi-tenant SaaS UI yet (only display/rename of the default tenant), so it can feel like legacy, but it is still load-bearing: **federated orgs handle cross-host collaboration/trust; the local tenant handles local data/account isolation—they are not substitutes**. If single-tenant forever is confirmed, the UI can be simplified (or the tenant area hidden), while keeping the `tenantId` isolation key underneath.
