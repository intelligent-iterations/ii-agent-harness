# Contributing

Thanks for contributing to `ii-agent-harness`.

## Before Opening A PR

1. Read [README.md](./README.md) and [SYSTEM_PLAN.md](./SYSTEM_PLAN.md).
2. Keep the tracked repo generic. Do not commit secrets, user-specific paths, or runtime state.
3. Preserve the session-first model. New features should work through the tmux session lifecycle, not bypass it.
4. Respect the product boundary. This repo is the agent harness — it is not tied to any specific AI provider.
5. Update docs when you change the system contract, commands, or session lifecycle.

## Development

```bash
npm install
cp .env.example .env

# Typecheck
npm run check

# Run tests
npm test

# Run proof harness
npm run prove
```

## Pull Request Expectations

- Keep changes focused — one concern per PR.
- Add or update tests when behavior changes.
- Include doc updates for user-facing or operator-facing changes.
- Do not introduce provider-specific logic into the core bridge or session manager.
- Do not commit runtime artifacts (logs, state DBs, transcripts).
- Ensure `npm run check` and `npm test` pass before opening.

## Audit and Security

- Every Slack-to-tmux dispatch must be audit-logged.
- Do not infer dispatched input from pane output when a direct audit entry can be recorded.
- New sandbox profiles or policy changes require review from a maintainer.
- Report security issues via [SECURITY.md](./SECURITY.md), not public issues.

## Code Style

- TypeScript, strict mode, ESM modules.
- Prefer explicit naming over abbreviations.
- Keep functions focused — one responsibility each.
- Use Node.js built-in modules where possible over third-party dependencies.
