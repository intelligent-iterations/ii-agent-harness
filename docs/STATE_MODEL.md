# State Model

## Session Record

```json
{
  "session_id": "sess_123",
  "team_id": "T123",
  "channel_id": "C123",
  "thread_ts": "1712345678.000100",
  "runtime": "claude-code",
  "tmux_session": "hero_T123_C123_1712345678_000100",
  "tmux_target": "hero_T123_C123_1712345678_000100:agent.0",
  "cwd": "/srv/workspaces/repo-a",
  "sandbox_profile": "repo_write",
  "status": "idle",
  "owner_user_id": "U123",
  "collaborators": ["U234"],
  "last_input_at": "2026-03-21T00:00:00.000Z",
  "last_output_at": "2026-03-21T00:00:10.000Z",
  "last_tmux_seen_at": "2026-03-21T00:00:15.000Z",
  "last_process_seen_at": "2026-03-21T00:00:15.000Z",
  "heartbeat_fail_count": 0,
  "recovery_count": 0,
  "transcript_cursor": {
    "pane_line": 1840
  }
}
```

## Audit Record

Store:

- actor
- action
- session_id
- before_state
- after_state
- metadata
- timestamp
