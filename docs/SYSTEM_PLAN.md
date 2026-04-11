# System Plan

## Scope

Design a persistent Slack-to-tmux bridge for `claude-code` and Codex sessions that behaves like an operator-grade session platform rather than a chat bot.

## High-Level Components

1. `slack-api`
   - receives Slack commands and thread messages
   - posts status and transcript excerpts

2. `session-api`
   - source of truth for session state
   - queue ownership and permissions

3. `tmux-manager`
   - creates, probes, and destroys tmux sessions
   - manages pane capture cursors

4. `runtime-adapters`
   - runtime-specific start/send/capture/stop logic

5. `transcript-store`
   - raw and normalized transcript persistence

6. `supervisor`
   - heartbeats, recovery, cleanup, archival

7. `sandbox-launcher`
   - validates and launches restricted process trees

8. `task-orchestrator`
   - uses an MCP server as the canonical task interface
   - maintains a native task list for autonomous agent progress
   - exposes task state to Slack canvas and other integration surfaces
   - tracks completed, active, and newly discovered work across a session

## Data Flow

1. user sends Slack message in managed thread
2. session-api checks lock, state, and policy
3. input is enqueued
4. runtime-adapter writes command into tmux pane
5. tmux-manager captures new pane output
6. transcript-store saves raw and normalized chunks
7. slack-api posts summarized output back to thread

## Roadmap TODOs

1. Add a native task-management layer that the agent can update as work evolves.
2. Expose that task list as a Slack canvas view so operators can see current, next, and completed tasks without reading the full thread.
3. During `/hero` onboarding, choose the task home for the session. Default it to `canvas`, reuse an existing canvas when available, and create the default canvas when it does not exist.
4. Keep the task model integration-agnostic so the same capability can later back the website and other chat or control surfaces.
5. Let the runtime use the task list as an execution scaffold for autonomous follow-up work, while preserving operator override.

## Failure Domains

- Slack API unavailable
- tmux session missing
- runtime process hung
- transcript cursor drift
- sandbox wrapper misconfiguration
- token expiry

Each domain needs:

- detection
- operator-visible state
- retry or recovery policy
- hard stop condition
