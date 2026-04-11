# Security Model

## Threat Model

Main risks:

- Slack users obtaining broader shell access than intended
- secrets leaking into Slack output
- runtime sessions escaping allowed repos
- stale tmux sessions surviving after logical session close
- unsafe operator overrides

## Required Controls

- repo allowlist
- sandbox profiles
- environment filtering
- transcript redaction
- admin-only escalation
- session TTLs
- immutable audit entries

## Non-Goals

- tmux as the only isolation mechanism
- unrestricted multi-user shell collaboration
- direct raw keystroke relay from Slack to shell

## Minimum Safe Posture

- Slack command layer only accepts approved verbs
- freeform prompts go only to approved agent panes
- shell passthrough disabled by default
- admin actions logged with actor identity and timestamp
