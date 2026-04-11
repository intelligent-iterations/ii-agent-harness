# User Flows

Concise catalog of every user-facing interaction in ii-agent-harness.

---

## 1. Slack Slash Commands

### `/hero` (bare)
- No session: opens registration modal
- Active session: opens continue-loop management modal
- Modal fallback: posts text-based summary if Slack rejects modal open

### `/hero register`
- Opens registration modal with repo, runtime, sandbox, and canvas selection
- Defaults to previously used repo for the channel
- Offers existing Slack canvases for reuse
- Caps and truncates option lists to stay within Slack limits

### `/hero start <runtime> <repo> [--board <name>]`
- Creates a fresh session inline without modal
- Reuses an existing Slack canvas when the label matches
- Primes runtime with task-board context and repo-local instructions

### `/hero status`
- Returns session health, runtime, cwd, sandbox, and failing checks
- Shows "no active session" when none exists

### `/hero sessions`
- Lists all active sessions in the channel: thread_ts, runtime, status, session_id, execution_url

### `/hero continue [message] [flags]`
- Bare: opens continue-loop modal (create or manage)
- With text: queues prompt directly
- `--hours N`: total loop duration
- `--interval-minutes N` / `--interval-hours N`: repeat interval
- `--inspect` / `--status`: show current loop state
- `--extend-hours N` / `--shorten-hours N`: modify active loop
- `--cancel`: stop the loop

### `/hero clear`
- Resets local thread state (transcript cursor, pending replies)
- Sends `/clear` through tmux to the runtime

### `/hero doctor` / `/hero health`
- System-wide diagnostics when no session active
- Session-specific diagnostics when session exists
- Reports missing prerequisites, degraded checks, canvas scope issues

### `/hero capture`
- Returns current normalized transcript from the active session
- Strips ANSI, redacts secrets

### `/hero stop`
- Pauses the active session

### `/hero end`
- Closes and archives the session

### `/hero host` (admin only)
- Shows website configuration and session access URLs

---

## 2. Modal Submissions

### Registration Modal
- Validates runtime and sandbox profile
- Binds or creates Slack canvas for task board
- Tolerates missing `files:read` (binds without reading)
- Tolerates channel types that don't support join
- Primes runtime with task-board context
- Records session in state store

### Continue Loop Modal
- Accepts saved prompt selection or custom text
- Validates hours > 0, interval > 0
- Saves prompt to history for future reuse
- Returns before long-running queue work finishes
- Truncates oversized saved prompts for Slack

---

## 3. Thread Message Routing

### User message in active session thread
1. Route to active channel session
2. Wrap with Slack context metadata
3. Inject into tmux pane via runtime adapter
4. Poll transcript for output
5. Normalize output (ANSI strip, secret redaction)
6. Post reply to Slack thread
7. Record dispatch in audit log

### Top-level channel message
- Routes to active channel session
- Falls back to active session when thread points at closed session

### Image/file attachments
- Accepts `file_share` image messages
- Traces attachment metadata
- Injects attachment context into runtime prompt

---

## 4. Side-Channel Events (Runtime -> Slack)

### Progress updates
- Structured JSON: `{"kind":"progress","text":"...","images":[]}`
- Throttled to 20s minimum interval
- Updates only the newest Slack message
- Drops oldest entries to fit Slack block limits
- Runtime-agnostic labels (no hardcoded "Codex" copy)

### Final replies
- Structured JSON: `{"kind":"final","text":"...","images":[],"videos":[]}`
- Uploads local images/videos to Slack
- Strips boilerplate footers
- Summarizes oversized replies
- Delivers orphan finals (late-arriving after primary reply)
- Falls back to unthreaded post on `invalid_thread_ts`
- Falls back gracefully on `channel_not_found`

### No-reply detection
- Detects missing structured reply after runtime turn
- Queues one recovery prompt automatically
- Falls back to transcript scraping

---

## 5. Runtime Adapters

### Codex
- Launches with `codex --no-alt-screen` in tmux
- Mounts hero-task MCP server
- Input via literal paste + Escape Enter
- Detects placeholder prompts (e.g., `@filename`)
- Auto-answers placeholder prompts after final event

### Claude Code
- Launches with configured command and permission mapping
- Narrower permission mode for `repo_write` sessions
- Input via API rather than tmux injection

### Operator Shell
- Plain tmux shell, no agent integration
- Input via tmux injection

---

## 6. Website / Host UI

### Session page (`/sessions/<id>`)
- Renders session metadata, transcript history, audit trail
- Reply composer for direct input
- Continue prompt interface
- Runtime-agnostic (no Codex-specific copy)

### Canvas page (`/canvas`)
- Renders bound Slack canvas task board
- Shows tasks by status: active, queued, blocked, completed

### Viewer token access (`?viewer=<token>`)
- Tokenized session access without full auth
- Read and write through viewer token
- Falls back to raw session routes when no token

---

## 7. Task Management

### Task board initialization
- Creates or reuses Slack canvas on session start
- Seeds new canvas with managed empty template
- Binds canvas ID to session

### MCP server integration
- Exposes task CRUD to running runtime via JSON-RPC
- Syncs state with bound Slack canvas
- Supports fetch, create, update, complete operations

### Canvas sync
- Bidirectional sync with Slack canvas HTML
- Preserves freeform content outside managed sections
- Stable multiline detail across parse/render cycles
- No duplication on repeated syncs

### Planning artifacts
- Draft -> in_review -> approved/changes_requested
- Managed block inserted into canvas without disturbing freeform content
- Slack approval actions mapped back to tmux input

---

## 8. Continue Loop Scheduling

### Loop lifecycle
1. User queues prompt with duration and interval
2. System persists loop state on session
3. Timer fires at interval, injects prompt
4. Loop ends when duration expires or user cancels
5. Final summary posted to thread

### Persistence & recovery
- Loop state persisted to session store
- Restored on server restart
- Warns when schedule canvas format is invalid
- Delivers loop-ended summary on natural expiry

---

## 9. Supervisor

### Heartbeat check (runs on schedule or CLI)
- Probes each active session's tmux and process liveness
- Marks missing sessions as `degraded`
- Clears degraded state when session recovers
- Archives sessions past retention expiry
- Returns summary: `{healthy, degraded, archived}`

### Restart reconciliation
- Notifies active sessions of restart
- Restores active session canvas per channel
- Reports degraded state when doctor checks fail
- Tolerates `channel_not_found` during restart posts

---

## 10. Sandbox Enforcement

### Profiles
| Profile | Write | Shell | Network | PATH |
|---------|-------|-------|---------|------|
| `read_only` | No | No | Denied | System tools only |
| `repo_write` | Yes | No | Inherited | + node, npm, dev tools |
| `repo_write_with_shell` | Yes | Yes | Inherited | Broader access |
| `operator` | Yes | Yes | Full | Unrestricted (admin only) |

### Enforcement points
- Repo allowlist checked at every session boundary
- Environment scrubbed per profile before launch
- PATH restricted per profile
- Admin-only escalation logged

---

## 11. Audit & Logging

### Recorded events
- `session.create`, `session.clear`, `session.stop`
- `message.user` (input), `message.system` (output), `message.error`
- `runtime.crash_notified`
- `approval.submitted`, `choice.submitted`, `plan_review.submitted`
- `plan.created`, `plan.updated`

### Each record contains
- session_id, timestamp, event kind, direction, role
- Body text
- Actor identity
- Attributes (tmux target, transport action, dispatch details)

### Transcript normalization
- ANSI escape stripping
- Secret pattern redaction (API keys, bearer tokens)
- Incremental cursor-based capture

---

## 12. Configuration

### Environment variables (HERO_* namespace)
- `HERO_SLACK_BOT_TOKEN` / `HERO_SLACK_APP_TOKEN` — Slack credentials
- `HERO_ALLOWED_REPO_ROOTS` — allowed repo paths
- `HERO_ADMIN_USER_IDS` — admin user IDs (`*` for wildcard)
- `HERO_RUNTIMES` — runtime command configuration
- `HERO_WEBSITE_PORT` — website port
- `HERO_CONTINUE_PROMPTS_FILE` — saved prompt store location
- `HERO_SLACK_POLICY_FILE` — Slack policy configuration file

### Config files
- `config/hero-slack-policy.yml` — Slack interaction policy
- `config/hero-continue-prompts.json` — saved continue prompts (empty in source, populated in ops)

---

## 13. CLI Commands

- `doctor` — system health check
- `session-create` — create a new session
- `session-status` — check session state
- `session-send` — inject input
- `session-stop` — pause session
- `session-destroy` — close and clean up
- `supervisor-once` — run one supervisor pass
- `launchd-print` — generate launchd plist
- `host` — start website server
