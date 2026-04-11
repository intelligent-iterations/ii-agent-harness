# Runbook

## Operational Checks

### Check session state

- verify logical state in store
- verify tmux session exists
- verify child process exists
- compare heartbeat timestamps

### Recover degraded session

1. inspect last transcript chunk
2. inspect tmux pane capture
3. if shell exists but prompt stalled, send interrupt and resume banner
4. if tmux exists but shell is dead, restart runtime in same session
5. if both are dead, mark session `error` and notify Slack

### Reap zombie session

1. list tmux sessions
2. compare against live state rows
3. for unknown sessions older than grace window, archive transcript if any
4. kill session

### Rotate credentials

1. rotate Slack config tokens
2. verify bot auth
3. restart supervisor if env injection changed
