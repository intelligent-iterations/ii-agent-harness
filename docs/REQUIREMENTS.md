# Requirements And Acceptance Criteria

## Goal

`ii-agent-harness` must provide a tmux-backed session framework that can host persistent interactive `claude-code`, Codex, and operator-shell sessions with explicit policy, recoverability, and auditability.

## Functional Requirements

### Session Management

1. The system must create a durable logical session record before creating tmux resources.
2. The system must map one logical session to one tmux session name.
3. The system must support session states:
   - `creating`
   - `ready`
   - `running`
   - `idle`
   - `paused`
   - `degraded`
   - `recovering`
   - `error`
   - `closing`
   - `closed`
   - `archived`
4. The system must persist session metadata to disk.
5. The system must support pause, resume, close, and archive transitions.

### Tmux Control

1. The system must create tmux sessions with a deterministic name.
2. The system must be able to verify whether a tmux session exists.
3. The system must be able to inject input into a tmux target.
4. The system must be able to capture pane output.
5. The system must be able to destroy tmux sessions idempotently.

### Runtime Adapters

1. The system must support runtime adapters for:
   - `claude-code`
   - `codex`
   - `operator-shell`
2. Each runtime adapter must declare a startup command and environment.
3. The runtime adapter interface must support:
   - start
   - send input
   - heartbeat
   - stop
   - destroy

### Task Management

1. The system must treat an MCP server as the canonical task-management interface for agent work.
2. The MCP task layer must support:
   - fetch current tasks
   - create tasks
   - update task status and detail
   - expose queued, active, blocked, and completed work
3. Task storage location must be chosen during onboarding and persisted on the session.
4. The default task home for Slack onboarding must be `canvas`.
5. If the configured canvas already exists, the integration must select it; if it does not exist, the integration must create it by default.
6. The task model must remain reusable by non-Slack integrations instead of being Slack-specific.

### Sandboxing

1. The system must enforce repo allowlisting.
2. The system must support sandbox profiles:
   - `read_only`
   - `repo_write`
   - `repo_write_with_shell`
   - `operator`
3. The system must scrub or override risky environment variables before launch.
4. The system must restrict the effective `PATH` for launched runtimes.
5. The system must make admin-only elevation explicit.

### Supervision

1. The system must track heartbeat metadata for each session.
2. The system must detect missing tmux sessions.
3. The system must mark stale sessions as `degraded`.
4. The system must be able to reconcile logical state with tmux reality in one supervisor pass.
5. The system must support transcript retention and archival metadata.

### CLI

1. The system must provide a CLI entrypoint.
2. The CLI must support at least:
   - `doctor`
   - `session-create`
   - `session-status`
   - `session-send`
   - `session-stop`
   - `session-destroy`
   - `supervisor-once`

## Non-Functional Requirements

1. All core modules must be unit tested.
2. Test files must be part of the TypeScript compile gate.
3. Tmux execution must be abstracted so tests do not require a real tmux daemon.
4. File persistence must be atomic.
5. Failures must be explicit and actionable.

## Acceptance Criteria

### Core

- Creating a session writes a persisted record and creates a deterministic tmux session target.
- Sending input to a session resolves through the runtime adapter and tmux layer.
- Destroying a session removes tmux resources and marks logical state closed.

### Safety

- Attempting to create a session outside the allowed repo roots fails.
- Attempting to use a disallowed sandbox profile fails.
- Launch environments do not leak arbitrary inherited shell state by default.

### Supervision

- A supervisor pass marks a missing tmux session as `degraded`.
- A supervisor pass updates heartbeat timestamps for healthy sessions.
- A supervisor pass can close a session after retention expiry if configured.

### Verification

- `npm run check` passes.
- `npm test` passes.
- `ii-agent-harness` tests cover state store, sandbox policy, tmux command generation, runtime adapter behavior, and supervisor reconciliation.
