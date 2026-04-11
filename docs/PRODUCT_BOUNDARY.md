# Product Boundary

## Product A: Slack Claude Wrapper

Purpose:

- wrap the current Claude Code non-tmux Slack flow
- give Claude Code a Slack control plane similar in spirit to OpenClaw
- preserve thread-to-session routing for Claude CLI print/resume mode

Characteristics:

- command surface is `/claude`
- runtime is Claude-specific
- does not require tmux
- uses the existing root `src/` server and manifest flow

## Product B: ii-agent-harness

Purpose:

- provide a general Slack-to-tmux framework
- support multiple runtime providers through a common bridge
- start with Codex as the first-class runtime target for hero

Characteristics:

- command surface is `/hero`
- tmux is the process/session host
- supports multiple runtimes like Codex, Claude Code, operator shell, and future providers
- has its own Slack app manifest/setup path
- has its own server entrypoint and host website

## Repository Rule

These products may share low-level utilities and repository infrastructure, but:

- they must have separate Slack app manifests
- they must have separate startup entrypoints
- they must have separate environment variables for Slack credentials
- they must have separate user-facing documentation
- the Claude wrapper must not become the hero framework accidentally
