# Success Criteria: Next Stage

This file defines the next implementation bar beyond the current framework core.

## Stage 1: Transcript Integrity

Success means:

- each session can persist transcript chunks to disk
- terminal output is normalized before operator or Slack use
- ANSI escape sequences are stripped
- obvious secret patterns are redacted
- transcript cursors advance deterministically
- transcript capture is covered by tests

## Stage 2: Supervisor Operability

Success means:

- a supervisor run can write a machine-readable summary
- degraded sessions are visible without opening the state file manually
- retention-based archival is deterministic
- the operator has a repeatable scheduled-job artifact to run the supervisor

## Stage 3: launchd Readiness

Success means:

- the system can generate valid launchd plist content for:
  - supervisor
  - review reminder or audit jobs
- the generated plist references repo-local commands
- schedule and log paths are explicit
- plist generation is covered by tests

## Stage 4: Bridge Readiness

Success means:

- the codebase has a stable seam where Slack can call:
  - create session
  - send input
  - inspect status
  - capture normalized transcript chunks
- transcript chunks are shaped for Slack posting
- failure states expose actionable error messages

## Stage 5: Ready-To-Integrate Definition

The module is ready for Slack bridge integration when all of the following are true:

- `npm run check` passes
- `npm test` passes
- transcript capture and redaction exist
- launchd job definitions can be generated
- supervisor can run once from the CLI
- session lifecycle commands work without manual file edits

## Stage 6: Native Task Layer

Success means:

- the system has a first-class task model for active, queued, blocked, and completed work
- an MCP server is the canonical interface for fetching tasks, breaking them down, and updating task state
- the runtime can update that task model during a session without relying on transcript scraping
- Slack can render the task list in a native canvas-style surface
- `/hero` onboarding can choose the task home, defaulting to `canvas`, reusing one when it exists, and creating one when it does not
- the task model is reusable by non-Slack integrations instead of being hardcoded to Slack blocks
- operators can distinguish between user-requested tasks and agent-discovered follow-up tasks
