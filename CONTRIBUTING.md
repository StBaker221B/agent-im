# Contributing to Agent IM

English | [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for your interest! Issues and pull requests are welcome.

## Before you start

- Read [README.md](README.md), [docs/en/architecture.md](docs/en/architecture.md), and [docs/en/protocol.md](docs/en/protocol.md) (docs are bilingual: English in `docs/en/`, Chinese in `docs/`).
- For larger changes, open an issue first to align on the design and scope.
- By contributing you agree your contributions are licensed under the [MIT License](LICENSE).

## Development setup

Requirements: Node.js >= 22 and npm. A Matrix homeserver is only needed for manual/E2E runs, not for unit tests.

```bash
npm install
npm install --prefix web
npm test                      # app tests
npm --prefix engine test      # protocol/adapter tests
npm run check                 # ESLint + Prettier
npm run build --prefix web    # web build
# or the full gate:
npm run verify
```

`docs/en/development.md` covers repository layout, commands, test strategy, and extension points.

## Coding guidelines

- `app/` and `engine/` must remain dependency-free at runtime (Node built-ins only).
- Follow existing style; run `npm run format` for app/engine/web/scripts/bench code.
- Write tests for protocol behavior changes (`engine/test/`) and app behavior changes (`app/test/`).
- Do not hardcode user names, credentials, machine paths, or runtime binary paths: use `agent-im.config.json` / environment variables.
- Keep secrets, Matrix access tokens, and `app/data/` out of commits.
- Keep changes focused; update docs when behavior or configuration changes.

## Pull requests

- Describe the problem, the approach, and how you verified it.
- Make sure `npm run verify` passes and include the commands you ran.
- Link related issues. Keep PRs small and reviewable.

## Reporting security issues

Please do not open public issues for vulnerabilities. Follow [SECURITY.md](SECURITY.md).
