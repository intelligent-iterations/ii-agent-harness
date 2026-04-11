import path from "node:path";

import dotenv from "dotenv";

import { createDefaultSandboxProfiles } from "./sandbox.js";
import type { HeroConfig } from "./types.js";

dotenv.config({ override: true });

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseAliases(input: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const part of input.split(",").map((item) => item.trim()).filter(Boolean)) {
    const idx = part.indexOf("=");
    if (idx === -1) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key && value) {
      aliases.set(key, path.resolve(value));
    }
  }
  return aliases;
}

function parseCsv(input: string | undefined): Set<string> {
  return new Set((input ?? "").split(",").map((item) => item.trim()).filter(Boolean));
}

function parseCommandArgs(input: string | undefined): string[] {
  return (input ?? "")
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export interface HeroServerConfig {
  hero: HeroConfig;
  slackBotToken: string;
  slackAppToken: string;
  port: number;
  adminUserIds: Set<string>;
  continuePromptsFile: string;
  slackPolicyFile: string;
}

export function loadHeroServerConfig(): HeroServerConfig {
  const baseDir = process.cwd();
  const defaultShell = "/bin/zsh";
  return {
    hero: {
      stateFile: path.resolve(process.env.HERO_STATE_FILE ?? path.join(baseDir, "data", "hero-state.json")),
      auditDbFile: path.resolve(process.env.HERO_AUDIT_DB_FILE ?? path.join(baseDir, "data", "hero-audit.sqlite")),
      repoRoots: parseAliases(process.env.HERO_ALLOWED_REPO_ROOTS ?? `workspace=${baseDir}`),
      sandboxProfiles: createDefaultSandboxProfiles(defaultShell),
      heartbeatTimeoutMs: Number(process.env.HERO_HEARTBEAT_TIMEOUT_MS ?? "60000"),
      retentionGraceMs: Number(process.env.HERO_RETENTION_GRACE_MS ?? "60000"),
      defaultShell,
      websitePort: Number(process.env.HERO_WEBSITE_PORT ?? "4318"),
      runtimeProviders: {
        codex: {
          command: process.env.HERO_CODEX_COMMAND?.trim() || "codex",
          args: parseCommandArgs(process.env.HERO_CODEX_ARGS)
        },
        claudeCode: {
          command: process.env.HERO_CLAUDE_CODE_COMMAND?.trim() || "claude-private-codex",
          args: parseCommandArgs(process.env.HERO_CLAUDE_CODE_ARGS)
        },
        operatorShell: {
          command: process.env.HERO_OPERATOR_SHELL_COMMAND?.trim() || defaultShell,
          args: parseCommandArgs(process.env.HERO_OPERATOR_SHELL_ARGS ?? "-l")
        }
      }
    },
    slackBotToken: requireEnv("HERO_SLACK_BOT_TOKEN"),
    slackAppToken: requireEnv("HERO_SLACK_APP_TOKEN"),
    port: Number(process.env.HERO_PORT ?? "3015"),
    adminUserIds: parseCsv(process.env.HERO_ADMIN_USER_IDS),
    continuePromptsFile: path.resolve(process.env.HERO_CONTINUE_PROMPTS_FILE ?? path.join(baseDir, "data", "continue-prompts.json")),
    slackPolicyFile: path.resolve(process.env.HERO_SLACK_POLICY_FILE ?? path.join(baseDir, "config", "hero-slack-policy.yml"))
  };
}
