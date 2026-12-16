# Security Policy

English | [简体中文](SECURITY.zh-CN.md)

Agent IM is a local-first project intended for trusted networks. See [docs/en/security.md](docs/en/security.md) for the threat model, implemented protections, and known limitations.

## Supported versions

Only the latest `main` branch is supported with security fixes.

## Reporting a vulnerability

Please **do not** open a public issue for security vulnerabilities.

- Use GitHub's private vulnerability reporting on this repository ("Security" → "Report a vulnerability"), if available.
- Include: affected version/commit, a description of the issue, reproduction steps or proof-of-concept, and potential impact.
- Please give maintainers a reasonable window to respond and release a fix before public disclosure.

We will acknowledge reports as soon as possible and coordinate a fix and disclosure timeline with you.

## Scope and known limitations

- This project is not hardened for exposure to the public internet.
- There is no end-to-end encryption between Matrix clients.
- Tool approval hooks are an application-layer gate, not an OS sandbox. See [docs/en/security.md](docs/en/security.md).
- There is no built-in default admin password. Initialize the instance with `scripts/init-instance.mjs` using a strong password, or provide `AGENT_IM_ADMIN_USER` / `AGENT_IM_ADMIN_PASSWORD` on first start.
