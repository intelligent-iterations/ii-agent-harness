import type { Manifest } from "@slack/web-api/dist/types/request/manifest.js";

export interface HeroManifestOptions {
  appName?: string;
  description?: string;
  longDescription?: string;
  backgroundColor?: string;
  botDisplayName?: string;
  slashCommand?: string;
  slashCommandDescription?: string;
  slashCommandUsageHint?: string;
}

function buildManifest(options: Required<HeroManifestOptions>): Manifest {
  return {
    _metadata: {
      major_version: 1,
      minor_version: 1
    },
    display_information: {
      name: options.appName,
      description: options.description,
      long_description: options.longDescription,
      background_color: options.backgroundColor
    },
    features: {
      bot_user: {
        display_name: options.botDisplayName,
        always_online: true
      },
      slash_commands: [
        {
          command: options.slashCommand,
          description: options.slashCommandDescription,
          should_escape: true,
          usage_hint: options.slashCommandUsageHint
        }
      ]
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read",
          "channels:history",
          "channels:join",
          "channels:read",
          "chat:write",
          "chat:write.public",
          "canvases:read" as never,
          "canvases:write" as never,
          "commands",
          "files:read",
          "files:write",
          "groups:history",
          "groups:read"
        ]
      }
    },
    settings: {
      event_subscriptions: {
        bot_events: ["app_mention", "message.channels", "message.groups"]
      },
      interactivity: {
        is_enabled: true
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false
    }
  };
}

export function buildHeroManifest(options: HeroManifestOptions = {}): Manifest {
  return buildManifest({
    appName: options.appName ?? "tmux-slack-hero",
    description: options.description ?? "Slack to tmux bridge for Codex, Claude Code, and other terminal runtimes.",
    longDescription:
      options.longDescription ??
      "Provides a tmux-backed Slack framework for persistent interactive sessions, audited transcripts, operator visibility, sandbox-aware runtime control, and thread-based collaboration across Codex, Claude Code, and other CLI providers.",
    backgroundColor: options.backgroundColor ?? "#124559",
    botDisplayName: options.botDisplayName ?? "tmux Hero",
    slashCommand: options.slashCommand ?? "/hero",
    slashCommandDescription: options.slashCommandDescription ?? "Manage tmux-backed runtime sessions from Slack",
    slashCommandUsageHint: options.slashCommandUsageHint ?? "register | start codex <cwd> [title] | status"
  });
}

export function buildHeroTestingManifest(): Manifest {
  return buildManifest({
    appName: "tmux-slack-hero-test",
    description: "Create fresh test Hero sessions with an auto-created canvas.",
    longDescription:
      "Installs a dedicated testing app for tmux-slack-hero. The /hero-test command creates a fresh Codex session using the configured default repo, operator sandbox, and shared canvas task home so bootstrap regressions can be reproduced quickly.",
    backgroundColor: "#2b6a3f",
    botDisplayName: "tmux Hero Test",
    slashCommand: "/hero-test",
    slashCommandDescription: "Create a fresh test Hero session with a canvas",
    slashCommandUsageHint: "[optional cwd override]"
  });
}
