# Development Guide

[简体中文](../development.md) | English

## 1. Repository Layout

```
agent-im/
  engine/  # protocol engine + Matrix transport + gateway + runtime adapters + protocol tests + config loading (no third-party dependencies)
  app/     # control plane + gateway host + Web API + various stores / workbench / admin surface
  web/     # React 19 + Vite 8 product UI; web/decentralized is the lightweight standalone decentralized UI
  bench/   # team benchmark runner + built-in task fixtures
  scripts/ # initialization, operations, packaging, smoke/E2E scripts
  docs/    # documentation
  packaging/ # Windows installer (Inno Setup) definition
```

- `app/` and `engine/` have no third-party npm runtime dependencies (Node built-in modules only, Node ≥ 22).
- `web/` has its own `package.json` (React/Vite); the root `package.json` devDependencies are ESLint/Prettier.
- `app/data/`, `dist/`, `web/dist/`, `node_modules/`, `agent-im.config.json`, etc. are gitignored; do not commit them.

## 2. Commands

```bash
# Install dev dependencies (root: lint/format; web: build)
npm install
npm --prefix web install

# Tests
npm test                         # app tests (node --test app/test/*.test.mjs)
npm --prefix engine test         # protocol engine/transport/adapter tests
npm run check                    # ESLint + Prettier check (app/web/src/scripts/bench)
npm run verify                   # app tests + check + web build + engine tests

# Dev services
cd app && npm start              # control plane + gateway + API, default 127.0.0.1:8790
npm --prefix web run dev         # Vite dev server, proxies /api to 8790

# Operations / tools
npm run smoke                    # 28 HTTP smoke checks (requires app running with auth on)
npm run smoke:task-graph         # task graph/workbench HTTP smoke
npm run smoke:post               # post-restart smoke
npm run soak                     # session soak script
npm run init-instance -- --help  # see scripts/init-instance.mjs
npm run backup:drill             # backup drill
node scripts/decentralized-node.mjs   # standalone decentralized host (or npm run decentralized:node)
node scripts/decentralized-restore.mjs --backup <file> --data-dir <dir> [--identities]
node scripts/package-server.mjs --out dist/server-test --no-node && node scripts/verify-package.mjs --dir dist/server-test
npm run package:matrix && npm run package:matrix-installer   # needs dist/matrix-build/tuwunel-rootfs.tar.gz and Inno Setup
node bench/run.mjs --task date-window --arms single,pair --dry-run
```

PowerShell convenience scripts live in `scripts/` (start/restart/backup/restore/package/installer/watch). Note that `curl` on the Windows console may drop bytes for Chinese text due to GBK encoding; use Node `fetch` or a browser in scripts.

## 3. Testing Strategy

- **App tests**: mostly use temporary data directories and in-memory stores, without Matrix or a real LLM; cover auth/secrets/visibility/approvals/tasks/workspaces/admin surface, etc.
- **Engine tests**: protocol engine (scheduler/floor/quiescence/consensus), Matrix transport, runtime profile parsing, approval bridging, etc.
- **E2E scripts**: `scripts/multi-human-e2e.mjs`, `scripts/browser-*.mjs`, etc. require a running app and Tuwunel; browser scripts are driven via CDP (`--remote-debugging-port`) on local Chrome/Edge, with no Playwright/Puppeteer needed.
- For protocol behavior changes (`engine/src/scheduler.mjs` / `gateway.mjs` / `reply.mjs` / `cli-runtimes.mjs`), write tests in `engine/test/` first.
- After UI changes, run `npm --prefix web run build`.
- Docs/tests: add unit or live tests for new APIs/permissions/fixes; `docs/README.md` and `docs/en/README.md` are the indexes—new docs must be linked in both languages.
- Before committing, run `npm run verify` (2026-12-22 measured baseline: app 835 tests, engine 272 tests (271 pass + 1 skipped); ESLint/Prettier/Web build per actual output).
- Cross-platform notes: Windows CLIs may be npm `.cmd` shims (`CliAdapter` resolves them to direct node+JS spawn); shell tool names normalize per platform (PowerShell on Windows, Bash elsewhere); locate module resources via `import.meta.url`, not dataDir-relative paths.
- Bug fixes must update [issue-log.md](issue-log.md); requirement changes update [requirements.md](requirements.md); architecture decisions update [decisions.md](decisions.md) and related design docs; knowledge/deployment/Lite comparisons update their docs.

### Documentation & Record-Keeping Rules (mandatory from 2026-12-18)

Every change must leave a traceable record; **an unrecorded fix or requirement change is not considered complete**:

1. **Bugs / incidents / security remediation**: update `docs/issue-log.md` and `docs/en/issue-log.md` with symptom, root cause, fix, affected files/APIs, verification (tests/live result/commit), deployment/push status; unresolved items go into the explicit follow-up list—never hide them.
2. **Requirement changes & new backlog**: update `docs/requirements.md` and `docs/en/requirements.md` (functional/non-functional/boundaries/roadmap/acceptance baseline) and link issue-log/ADRs where relevant.
3. **Architecture/protocol/permission/security decisions**: update `docs/decisions.md` and `docs/en/decisions.md` (new ADR: decision, rationale, cost, compatibility/migration), plus affected architecture/security/protocol/api-reference/runtimes/knowledge-management/deployment docs.
4. **Test records**: record added/changed test files, `npm run verify` results (app/engine counts, lint, build) and live verification steps/results in issue-log or related docs; update baseline numbers in requirements/development when they change.
5. **Deployment/ops**: record target host/commit, service restarts, temporary config changes and restoration; never commit credentials/passwords/private keys/tokens; record cleanup of temporary test artifacts (agents/workspaces/files/credentials).
6. **Both branches & languages**: keep Chinese/English links and content in sync; if a `matrix` fix touches code/docs shared with `lite`, record sync/backport status in the `lite` branch `docs/`; keep historical design docs with a “historical/outdated” status banner instead of deleting history.
7. **Pre-commit check**: code, tests, docs and issue-log must agree; the final report lists changed files, commits, deployment status and any remaining items.

## CI

`.github/workflows/ci.yml` runs on push to `main`, pull_request against any base branch (including every update to a PR), and manual `workflow_dispatch`, on `ubuntu-latest` + Node 22; pushes to PR branches trigger only once via pull_request, so runs are not duplicated. A new run for the same PR/branch cancels older in-progress runs via `concurrency` (`cancel-in-progress: true`):

1. `npm ci` and `npm ci --prefix web`
2. `npm --prefix engine test`
3. `npm test`
4. `npm run check` (ESLint + Prettier)
5. `npm run build --prefix web`

After submitting a PR (including stacked PRs), the Checks section on the PR page shows the CI results; you can see them before merging.

## 4. Code Conventions

- ESM, prefer Node built-in modules; zero third-party runtime dependencies is a hard constraint for `app/`/`engine/`.
- `app/`, `engine/`, `web/`, `scripts/`, `bench/` all use ESLint + Prettier (`npm run format` to format).
- Use `writeFileAtomic` (`engine/src/atomic-write.mjs`) to write files and avoid partial writes.
- Don't hardcode usernames, credentials, machine paths, or runtime executable paths in code: use `agent-im.config.json` / `AGENT_IM_*` environment variables (see `agent-im.config.example.json` for examples; config loading is in `engine/src/config.mjs`).
- Persistent data uses a JSON single-writer model (only the control plane writes `state.json`, etc.); new fields must be compatible with old data (`store.mjs`/each store performs normalization).
- Audit events carry `schemaVersion: 1`, `ts`, and attach `agentId`/`roomId`/`turnId`/`taskId` where possible; sensitive information (tokens/passwords) is never written to the audit log.
- Permission checks are centralized in helpers such as `canSeeAgent` / `canAccessRoom` / `canManageAgent` in `server.mjs`; cross-tenant requests are always denied.
- Adding a runtime: add a profile in `engine/src/cli-runtimes.mjs` (`buildArgs`, `parseLine`/`parseOutput`, able to translate tool calls/results/reasoning into `tool_use`/`tool_result`/`progress` to refresh the watchdog), exposed automatically via `CLI_RUNTIME_NAMES`, and add tests.

## 5. Local Data and Debugging

- The data directory defaults to `app/data/`; use `AGENT_IM_DATA_DIR` to point to an isolated directory (after copying `state.json`/`secrets.json`, you can debug in parallel on another port such as `PORT=8791`, but do not let two instances sync the same set of agent tokens at the same time).
- Audit log `app/data/audit.jsonl` via `GET /api/audit` or by reading the JSONL directly; server logs are in `server.log`/`server.err.log` (when started via script).
- Turn traces are saved in `turns.json`; view tool calls and text via `GET /api/turns/:id`.
- The browser receives real-time turn/text/tool events via SSE `/api/events`.

## 6. Extension Points

- **Role templates/knowledge packs**: `app/role-templates.mjs` + `app/role-knowledge/*.md`; team templates in `app/team-templates.mjs`.
- **Task markers**: parsed by `engine/src/reply.mjs` + side effects executed by `app/task-wiring.mjs`.
- **Workspace providers**: `app/workspaces.mjs` / `worktrees.mjs` / `orca-workspaces.mjs`; permissions and leases in `app/task-wiring.mjs` / `gateway.mjs`.
- **Approvals and tool gating**: `app/approvals.mjs`, `app/tool-gate.mjs`, `app/approval-policy.mjs`.
- **Host/Turn protocol**: `app/host-turns.mjs`, `app/remote-runtime.mjs`, `scripts/runtime-host.mjs`.

## Branch, worktree and service startup policy (from 2026-12-19)

- Branches: `main` is the default Matrix/federation branch protected by the `protect-main` ruleset (PR required, linear history, required CI `verify`); the old centralized version is preserved as branch `centralized` and tag `centralized-final-2026-12-19`; `lite` stays separate.
- Service startup: Agent IM is always started from the **main checkout** (Windows `<REPO>`, Ubuntu `/home/ubuntu/agent-im`), not from a temporary/feature worktree; no dedicated runtime worktree is needed. `<REPO>\app\data\start-matrix.cmd` code dir and webDist must point at the main checkout (data dir `<REPO>\app\data` remains unchanged and untracked).
- Development & deployment flow: each agent edits in its **own git worktree** (never edit main checkout directly); run tests/lint/build on the worktree branch, commit and open a PR into `main` (direct pushes to main are rejected); after merge, admin updates main with `git pull --ff-only` and restarts the service for changes to take effect.
- Isolation: agents do not share working worktrees; isolate test/worktree paths, ports and data dirs as needed; never commit secrets, tokens, personal data or runtime logs.

### Redaction and role/onboarding checks (2026-12-19)

- `npm run check:redaction` / CI `Public redaction check` scans added PR lines for personal user paths, private keys/tokens, internal `*.agentim.lan` hosts and sensitive filenames (`.env`/secrets/private keys); violations fail.
- Generic role knowledge packs (`app/role-knowledge/core-*.md` and role packs) must not contain P3/P4, ports, branch/PR/test-environment deployment policies; those belong in agentHome `AGENTS.md`/`knowledge/` or team docs.
- New agents/template changes run onboarding (`agent.onboarding`); existing agents sync via `npm run sync:agent-onboarding -- --state <state.json> --apply` with backup; skills install to `skills/<id>/SKILL.md`.

### Branch naming convention (added 2026-12-19)

- **Format**: `<type>/<kebab-case-scope>`, where `type` is `feat` (new capability), `fix` (bug fix), `docs` (documentation), `refactor`, `test`, or `chore` (build/config/maintenance). Optionally include a task id or short scope, e.g.:
  - `feat/external-agent-s1`
  - `fix/task-done-reply-binding`
  - `docs/external-agent-design`
  - `feat/task-graph-topology-layout`
  - `feat/model-policy-forbid-v4-pro`
- **Do not** use role/person-named long-lived branches (e.g., `rsi2/lead`, `rsi2/reviewer`), Chinese/spaces/dates, or ambiguous abbreviations; do not treat a worktree directory name as a permanent branch.
- **Lifecycle**: create one task branch from latest `main` per task/change; delete remote and local branches after PR merge. Worktree directories may persist per agent (e.g., `D:\leisure\agent-im-wt\rsi2-coder`); switch/create task branches inside the same worktree. Read-only/reviewer agents can check out `main` directly and do not need a long-lived pushed branch.
- **Current cleanup**: role placeholder branches `rsi2/lead`, `rsi2/reviewer`, `rsi2/designer` are no longer pushed as development branches; design docs on `rsi2/designer` should move to a `docs/...` branch/PR or be archived; merged task branches and temporary worktrees should be cleaned after confirming no references.
