import assert from "node:assert/strict";
import test from "node:test";

import { normalizeManifestForComparison, selectProofCanvasId } from "../src/prove.js";

test("normalizeManifestForComparison compares exported and desired manifest shapes consistently", () => {
  const desired = {
    _metadata: { major_version: 1, minor_version: 1 },
    display_information: {
      name: "tmux-slack-hero",
      description: "desc",
      long_description: "long text long text long text long text long text",
      background_color: "#124559"
    },
    features: {
      bot_user: {
        display_name: "tmux Hero",
        always_online: true
      },
      slash_commands: [
        {
          command: "/hero",
          description: "Manage tmux-backed runtime sessions from Slack",
          usage_hint: "register | start codex <cwd> [title] | status",
          should_escape: true
        }
      ]
    },
    oauth_config: {
      scopes: {
        bot: ["chat:write", "commands", "app_mentions:read"]
      }
    },
    settings: {
      event_subscriptions: {
        bot_events: ["message.channels", "app_mention"]
      },
      interactivity: {
        is_enabled: true
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false
    }
  };

  const exported = {
    display_information: {
      name: "tmux-slack-hero",
      description: "desc",
      long_description: "long text long text long text long text long text",
      background_color: "#124559"
    },
    features: {
      bot_user: {
        display_name: "tmux Hero",
        always_online: true
      },
      slash_commands: [
        {
          command: "/hero",
          description: "Manage tmux-backed runtime sessions from Slack",
          usage_hint: "register | start codex <cwd> [title] | status",
          should_escape: true
        }
      ]
    },
    oauth_config: {
      scopes: {
        bot: ["app_mentions:read", "commands", "chat:write"]
      },
      pkce_enabled: false
    },
    settings: {
      event_subscriptions: {
        bot_events: ["app_mention", "message.channels"]
      },
      interactivity: {
        is_enabled: true
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false
    }
  };

  assert.deepEqual(normalizeManifestForComparison(desired), normalizeManifestForComparison(exported));
});

test("selectProofCanvasId prefers an explicit canvas id and otherwise picks the first active bound canvas", () => {
  assert.equal(
    selectProofCanvasId({
      explicitCanvasId: "F_EXPLICIT",
      sessions: []
    }),
    "F_EXPLICIT"
  );

  assert.equal(
    selectProofCanvasId({
      sessions: [
        { status: "closed", slackCanvas: { canvasId: "F_CLOSED", channelUrl: "", lastSyncedAt: null, lastSyncError: null } },
        { status: "running", slackCanvas: null },
        { status: "running", slackCanvas: { canvasId: "F_ACTIVE", channelUrl: "", lastSyncedAt: null, lastSyncError: null } }
      ]
    }),
    "F_ACTIVE"
  );

  assert.equal(
    selectProofCanvasId({
      sessions: [{ status: "archived", slackCanvas: { canvasId: "F_OLD", channelUrl: "", lastSyncedAt: null, lastSyncError: null } }]
    }),
    null
  );
});

test("selectProofCanvasId falls back to the bound registered board id", () => {
  assert.equal(
    selectProofCanvasId({
      sessions: [
        {
          status: "running",
          slackCanvas: { canvasId: "", channelUrl: "", lastSyncedAt: null, lastSyncError: null },
          taskSource: {
            kind: "registered_board",
            provider: "mcp",
            registration: "session_instantiation",
            board: {
              kind: "canvas",
              id: "F_BOUND",
              label: "Hero Tasks"
            }
          }
        }
      ]
    }),
    "F_BOUND"
  );
});
